import { type Change, changeSchema, limits, type pullQuerySchema, type PullResponse, uuidSchema } from "@relaydesk/contracts";
import type { Pool } from "pg";
import { z } from "zod";
import { withTransaction } from "../db/connection.js";
import type { CommandPrincipal } from "../domain/types.js";
import type { SyncTokens } from "./tokens.js";

type PullOptions = z.output<typeof pullQuerySchema> & {
  deviceId: string;
  requestId: string;
};

interface OwnerSnapshot {
  epoch: string | null;
  last_seq: string | null;
  min_retained_seq: string | null;
  now: Date;
}

interface ChangeRow {
  seq: string;
  workspace_id: string;
  command_id: string;
  entity_type: string;
  entity_id: string;
  revision: string;
  operation: string;
  projection: unknown;
  changed_at: Date;
}

const conflictMarkerSchema = z.strictObject({ conflictId: uuidSchema, sourceMutationId: uuidSchema.optional() });
const actionMarkerSchema = z.strictObject({ actionId: z.uuidv4() });

type PullError = "AUTH_REQUIRED" | "EPOCH_MISMATCH" | "RESYNC_REQUIRED" | "VALIDATION_ERROR" | "UNAVAILABLE";

type PullResult = { kind: "page"; data: PullResponse } | { kind: "rejected"; code: PullError };

function rejected(code: PullError): PullResult {
  return { kind: "rejected", code };
}

function toChange(row: ChangeRow): Change {
  const change = {
    sequence: row.seq,
    workspaceId: row.workspace_id,
    entityId: row.entity_id,
    revision: row.revision,
    operation: row.operation,
    changedAt: row.changed_at.toISOString(),
  };
  switch (row.operation) {
    case "workspace":
      return changeSchema.parse({ ...change, projection: row.projection });
    case "upsert":
      return changeSchema.parse({ ...change, entityType: row.entity_type, projection: row.projection });
    case "tombstone":
      return changeSchema.parse({ ...change, entityType: row.entity_type });
    case "conflictResolved":
      return changeSchema.parse({ ...change, ...conflictMarkerSchema.parse(row.projection) });
    case "actionCommitted":
      return changeSchema.parse({ ...change, ...actionMarkerSchema.parse(row.projection) });
    default:
      throw new Error("Unknown committed change operation.");
  }
}

export async function pullChanges(
  pool: Pool,
  principal: CommandPrincipal,
  tokens: SyncTokens,
  options: PullOptions,
): Promise<PullResult> {
  const { deviceId, requestId, cursor } = options;
  const limit = options.limit ?? limits.pullItems;
  if (!Number.isInteger(limit) || limit < 1 || limit > limits.pullItems) return rejected("VALIDATION_ERROR");

  return withTransaction(pool, async (client): Promise<PullResult> => {
    const { rows: [owner] } = await client.query<OwnerSnapshot>(
      `SELECT counter.epoch, counter.last_seq::text, counter.min_retained_seq::text, clock_timestamp() AS now
       FROM auth_sessions AS session
       LEFT JOIN user_sync_counters AS counter ON counter.owner_id = session.user_id
       WHERE session.id = $1 AND session.user_id = $2
         AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()`,
      [principal.sessionId, principal.userId],
    );
    if (!owner) return rejected("AUTH_REQUIRED");
    const { epoch, last_seq: lastSeq, min_retained_seq: minRetainedSeq, now } = owner;
    if (epoch === null || lastSeq === null || minRetainedSeq === null) return rejected("UNAVAILABLE");

    let sequence = "0";
    if (cursor !== undefined) {
      const verified = tokens.verifyCursor(cursor, principal.userId, now);
      if (verified === null) return rejected("RESYNC_REQUIRED");
      if (verified.epoch !== epoch) return rejected("EPOCH_MISMATCH");
      sequence = verified.sequence;
    }
    const after = BigInt(sequence);
    const highWater = BigInt(lastSeq);
    const firstRetained = BigInt(minRetainedSeq);
    if (after < firstRetained - 1n || after > highWater) return rejected("RESYNC_REQUIRED");

    const ownerId = principal.userId;
    const changes: Change[] = [];
    const replayGrant = tokens.issueReplayGrant({ ownerId, epoch, deviceId }, now);
    const data: PullResponse = {
      changes,
      nextCursor: tokens.issueCursor({ ownerId, epoch, sequence }, now),
      hasMore: false,
      epoch,
      replayGrant,
    };
    if (after === highWater) return { kind: "page", data };

    // The anchor can detect cursors inside a command, while one lookahead row
    // can detect when the requested item cap would split the last command.
    const hasAnchor = after >= firstRetained;
    const firstQueried = hasAnchor ? after : after + 1n;
    const queryLimit = limit + 1 + Number(hasAnchor);
    const { rows } = await client.query<ChangeRow>(
      `SELECT seq::text, workspace_id, command_id, entity_type, entity_id, revision::text,
              operation, projection, changed_at
       FROM change_log
       WHERE owner_id = $1 AND seq >= $2::bigint AND seq <= $3::bigint
       ORDER BY change_log.seq
       LIMIT $4`,
      [ownerId, firstQueried.toString(), lastSeq, queryLimit],
    );
    const expectedRows = highWater - firstQueried + 1n;
    if (rows.length !== (expectedRows > BigInt(queryLimit) ? queryLimit : Number(expectedRows))
      || rows.some((row, index) => BigInt(row.seq) !== firstQueried + BigInt(index))) {
      return rejected("UNAVAILABLE");
    }
    if (hasAnchor) {
      const anchor = rows.shift();
      if (anchor?.command_id === rows[0]?.command_id) return rejected("RESYNC_REQUIRED");
    }

    let changeBytes = 0;
    let index = 0;
    while (index < limit) {
      const first = rows[index];
      if (!first) break;
      const start = index;
      do {
        index += 1;
      } while (rows[index]?.command_id === first.command_id);

      if (index > limit) {
        if (start === 0) return rejected(limit === limits.pullItems ? "UNAVAILABLE" : "VALIDATION_ERROR");
        break;
      }

      const group = rows.slice(start, index).map(toChange);
      const nextSequence = rows[index - 1]?.seq;
      if (nextSequence === undefined) return rejected("UNAVAILABLE");
      const nextCursor = tokens.issueCursor({ ownerId, epoch, sequence: nextSequence }, now);
      const hasMore = nextSequence !== lastSeq;
      // The empty list's brackets are already counted. Add the serialized
      // changes and their commas to the actual public response envelope.
      const overhead = Buffer.byteLength(JSON.stringify({
        data: { ...data, changes: [], nextCursor, hasMore }, meta: { requestId },
      }));
      const groupBytes = group.reduce((bytes, change) => bytes + Buffer.byteLength(JSON.stringify(change)) + 1, 0);
      if (overhead + changeBytes + groupBytes - 1 > limits.pullBytes) {
        if (changes.length === 0) return rejected("UNAVAILABLE");
        break;
      }
      changes.push(...group);
      changeBytes += groupBytes;
      data.nextCursor = nextCursor;
      data.hasMore = hasMore;
    }

    return { kind: "page", data };
  }, "repeatable read");
}
