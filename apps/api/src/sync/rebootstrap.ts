import { randomUUID } from "node:crypto";
import {
  completeWorkspaceProjectionSchema, limits, type RebootstrapResponse, rebootstrapResponseSchema,
} from "@relaydesk/contracts";
import type { Pool } from "pg";
import { withTransaction } from "../db/connection.js";
import { listOwnedWorkspaces, readWorkspaceEntities } from "../db/repository.js";
import { canonicalizeLegacyScenario, findLegacyScenarioWorkspaces } from "../domain/state-migration.js";
import type { CommandPrincipal } from "../domain/types.js";
import type { SyncTokens } from "./tokens.js";

interface OwnerSnapshot {
  epoch: string | null;
  last_seq: string | null;
  now: Date;
}

type SnapshotResult =
  | { kind: "snapshot"; data: RebootstrapResponse }
  | { kind: "rejected"; code: "AUTH_REQUIRED" | "PAYLOAD_TOO_LARGE" | "UNAVAILABLE" };

type SnapshotRead = SnapshotResult | { kind: "migration"; workspaceIds: string[] };

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

export async function rebootstrapOwner(
  pool: Pool, principal: CommandPrincipal, tokens: SyncTokens, deviceId: string, requestId: string,
): Promise<SnapshotResult> {
  const { userId: ownerId, sessionId } = principal;
  const read = (checkLegacy: boolean) => withTransaction(pool, async (client): Promise<SnapshotRead> => {
    const { rows: [owner] } = await client.query<OwnerSnapshot>(
      `SELECT counter.epoch, counter.last_seq::text, clock_timestamp() AS now
       FROM auth_sessions AS session
       LEFT JOIN user_sync_counters AS counter ON counter.owner_id = session.user_id
       WHERE session.id = $1 AND session.user_id = $2
         AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()`,
      [sessionId, ownerId],
    );
    if (!owner) return { kind: "rejected", code: "AUTH_REQUIRED" };
    const { epoch, last_seq: highWater, now } = owner;
    if (epoch === null || highWater === null) return { kind: "rejected", code: "UNAVAILABLE" };

    const workspaces = await listOwnedWorkspaces(client, ownerId, limits.ownedWorkspaces + 1);
    if (workspaces.length > limits.ownedWorkspaces) return { kind: "rejected", code: "PAYLOAD_TOO_LARGE" };
    if (checkLegacy) {
      const workspaceIds = await findLegacyScenarioWorkspaces(client, workspaces.map(({ id }) => id));
      if (workspaceIds.length > 0) return { kind: "migration", workspaceIds };
    }

    const projections: RebootstrapResponse["workspaces"] = [];
    for (const workspace of workspaces) {
      const projection = { workspace, entities: await readWorkspaceEntities(client, workspace.id) };
      if (serializedBytes(projection) > limits.workspaceBytes) {
        return { kind: "rejected", code: "PAYLOAD_TOO_LARGE" };
      }
      projections.push(completeWorkspaceProjectionSchema.parse(projection));
    }
    const data = {
      workspaces: projections,
      highWater,
      nextCursor: tokens.issueCursor({ ownerId, epoch, sequence: highWater }, now),
      replayGrant: tokens.issueReplayGrant({ ownerId, epoch, deviceId }, now),
      epoch,
    };
    if (serializedBytes({ data, meta: { requestId } }) > limits.rebootstrapBytes) {
      return { kind: "rejected", code: "PAYLOAD_TOO_LARGE" };
    }
    return { kind: "snapshot", data: rebootstrapResponseSchema.parse(data) };
  }, "repeatable read");

  const first = await read(true);
  if (first.kind !== "migration") return first;

  // The writer commits each known conversion before a fresh snapshot.
  // Unknown documents are left intact and fail canonical validation.
  for (const workspaceId of first.workspaceIds) {
    const migrated = await canonicalizeLegacyScenario(pool, principal, workspaceId, randomUUID());
    if (migrated.kind === "rejected" && migrated.code === "AUTH_REQUIRED") {
      return { kind: "rejected", code: "AUTH_REQUIRED" };
    }
    if (migrated.kind === "rejected" || migrated.result.outcome !== "applied") {
      return { kind: "rejected", code: "UNAVAILABLE" };
    }
  }
  const final = await read(false);
  if (final.kind === "migration") throw new Error("Unexpected migration after canonicalization.");
  return final;
}
