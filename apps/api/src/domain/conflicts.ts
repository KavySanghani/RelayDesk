import { createHash } from "node:crypto";
import {
  canonicalJson, type ConflictDetail, conflictDetailSchema, type conflictListQuerySchema,
  conflictListSchema, type ConflictResolution, type ConflictResolutionAck,
  conflictResolutionAckSchema, entityTypeSchema, type Mutation,
} from "@relaydesk/contracts";
import type { Pool, PoolClient } from "pg";
import type { z } from "zod";
import { withTransaction } from "../db/connection.js";
import { readCanonicalEntity, readWorkspace, readWorkspaceEntities } from "../db/repository.js";
import type { SyncTokens } from "../sync/tokens.js";
import { executeOwnerCommand } from "./executor.js";
import { lockWorkspaceEntities, writeCanonicalPatch } from "./patches.js";
import type { CommandPrincipal, ResumeActivity } from "./types.js";

type ConflictList = z.output<typeof conflictListSchema>;
type ConflictListQuery = z.output<typeof conflictListQuerySchema>;
type ReadError = "AUTH_REQUIRED" | "NOT_FOUND" | "RESYNC_REQUIRED" | "UNAVAILABLE";
type ReadResult<Data> = { data: Data } | { code: ReadError };

interface ConflictSummaryRow {
  id: string;
  workspace_id: string;
  source_mutation_id: string;
  entity_id: string;
  entity_type: string;
  reviewed_revision: string | null;
  created_at: string;
  target: string;
  status: string;
  resolution_id: string | null;
}

interface ConflictRow extends ConflictSummaryRow {
  base_value: unknown;
  local_value: unknown;
  server_value: unknown;
}

const summaryColumns = `c.id, c.workspace_id, c.source_mutation_id, c.entity_id, c.entity_type,
  c.reviewed_revision::text,
  to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
  c.target, c.status, c.resolution_id`;

function summary(row: ConflictSummaryRow) {
  return {
    conflictId: row.id, workspaceId: row.workspace_id, sourceMutationId: row.source_mutation_id,
    entityId: row.entity_id, entityType: row.entity_type, reviewedRevision: row.reviewed_revision,
    createdAt: row.created_at, target: row.target, status: row.status, resolutionId: row.resolution_id,
  };
}

async function liveOwner(client: PoolClient, principal: CommandPrincipal) {
  const { rows } = await client.query<{ epoch: string | null; now: Date }>(
    `SELECT counter.epoch, clock_timestamp() AS now
     FROM auth_sessions AS session
     LEFT JOIN user_sync_counters AS counter ON counter.owner_id = session.user_id
     WHERE session.id = $1 AND session.user_id = $2 AND session.revoked_at IS NULL
       AND session.expires_at > clock_timestamp()`,
    [principal.sessionId, principal.userId],
  );
  return rows[0];
}

export function listOpenConflicts(pool: Pool, principal: CommandPrincipal, tokens: SyncTokens, query: ConflictListQuery) {
  const limit = query.limit ?? 50;
  const ownerId = principal.userId;
  return withTransaction(pool, async (client): Promise<ReadResult<ConflictList>> => {
    const owner = await liveOwner(client, principal);
    if (!owner) return { code: "AUTH_REQUIRED" };
    const { epoch, now } = owner;
    if (epoch === null) return { code: "UNAVAILABLE" };
    const position = query.cursor === undefined ? null : tokens.verifyConflictCursor(query.cursor, ownerId, epoch, now);
    if (query.cursor !== undefined && position === null) return { code: "RESYNC_REQUIRED" };

    const { rows } = await client.query<ConflictSummaryRow>(
      `SELECT ${summaryColumns} FROM sync_conflicts AS c
       JOIN workspaces AS w ON w.owner_id = c.owner_id AND w.id = c.workspace_id
       WHERE c.owner_id = $1 AND c.status = 'open'
         AND ($2::timestamptz IS NULL OR (c.created_at, c.id) < ($2::timestamptz, $3::uuid))
       ORDER BY c.created_at DESC, c.id DESC LIMIT $4`,
      [ownerId, position?.createdAt ?? null, position?.conflictId ?? null, limit + 1],
    );
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return { data: conflictListSchema.parse({
      conflicts: rows.slice(0, limit).map(summary),
      nextCursor: last ? tokens.issueConflictCursor({ ownerId, epoch, createdAt: last.created_at, conflictId: last.id }, now)
        : null,
    }) };
  }, "repeatable read");
}

async function readConflict(client: PoolClient, ownerId: string, id: string) {
  const { rows } = await client.query<ConflictRow>(
    `SELECT ${summaryColumns}, c.base_value, c.local_value, c.server_value
     FROM sync_conflicts AS c JOIN workspaces AS w ON w.owner_id = c.owner_id AND w.id = c.workspace_id
     WHERE c.owner_id = $1 AND c.id = $2`,
    [ownerId, id],
  );
  return rows[0];
}

async function conflictDetail(client: PoolClient, row: ConflictRow, workspace: { status: string; revision: string }) {
  const current = await readCanonicalEntity(client, row.workspace_id, entityTypeSchema.parse(row.entity_type), row.entity_id);
  return conflictDetailSchema.parse({
    ...summary(row),
    target: workspace.status === "archived" ? "archived" : current ? "active" : "missing",
    reviewedRevision: current?.revision ?? null,
    workspaceRevision: workspace.revision,
    current,
    conflictServerRevision: row.reviewed_revision,
    base: row.base_value,
    baseSource: "client-unverified",
    local: row.local_value,
    server: row.server_value,
  });
}

export function getConflict(pool: Pool, principal: CommandPrincipal, id: string) {
  return withTransaction(pool, async (client): Promise<ReadResult<ConflictDetail>> => {
    if (!await liveOwner(client, principal)) return { code: "AUTH_REQUIRED" };
    const row = await readConflict(client, principal.userId, id);
    if (!row) return { code: "NOT_FOUND" };
    const workspace = await readWorkspace(client, row.workspace_id);
    if (workspace?.ownerId !== principal.userId) return { code: "NOT_FOUND" };
    return { data: await conflictDetail(client, row, workspace) };
  }, "repeatable read");
}

function useMine(conflict: ConflictDetail): Mutation["payload"] | null {
  if (conflict.entityType === "workflow") return null;
  if (conflict.local.kind === "patch") return conflict.local.patch;
  switch (conflict.entityType) {
    case "context": {
      const { lastCompleted: _stage, lastEvent: _event, ...editable } = conflict.local.state;
      return editable;
    }
    case "document": return { body: conflict.local.state.body };
    case "scenario": {
      const { formulaVersion: _version, ...editable } = conflict.local.state;
      return editable;
    }
    default: return conflict.local.state;
  }
}

type ResolveError = "CONFLICT_RESOLVED" | "NOT_FOUND" | "REVISION_CONFLICT" | "VALIDATION_ERROR";
type ResolveOutcome = { data: ConflictResolutionAck } | { code: ResolveError };
const reject = (code: ResolveError) => ({ terminal: false, result: { code } }) as const;

export async function resolveConflict(pool: Pool, principal: CommandPrincipal, conflictId: string, input: ConflictResolution) {
  // The target workspace is selected before taking locks. The executor locks it
  // and rechecks current ownership before any receipt is disclosed or work done.
  const { rows: [scope] } = await pool.query<{ workspace_id: string }>(
    "SELECT workspace_id FROM sync_conflicts WHERE id = $1 AND owner_id = $2",
    [conflictId, principal.userId],
  );
  if (!scope) return { kind: "rejected", code: "NOT_FOUND" } as const;
  const workspaceId = scope.workspace_id;
  const hash = createHash("sha256").update(canonicalJson({ v: 1, command: "resolve_conflict", conflictId, ...input })).digest("hex");
  return executeOwnerCommand<ResolveOutcome>(pool, principal, {
    mutationId: input.resolutionId, workspaceId, hash,
  }, async (context) => {
    const { client, ownerId, workspace } = context;
    if (!workspace) return reject("NOT_FOUND");
    const row = await readConflict(client, ownerId, conflictId);
    if (!row || row.workspace_id !== workspaceId) return reject("NOT_FOUND");
    if (row.status === "resolved") return reject("CONFLICT_RESOLVED");

    await lockWorkspaceEntities(client, workspaceId);
    const detail = await conflictDetail(client, row, workspace);
    if (detail.reviewedRevision !== input.reviewedRevision || detail.workspaceRevision !== input.reviewedWorkspaceRevision) {
      return reject("REVISION_CONFLICT");
    }
    let revision = detail.reviewedRevision ?? workspace.revision;
    let drafts: Parameters<typeof context.appendChanges>[1] = [];
    let activity: ResumeActivity | undefined;
    if (input.decision !== "keepServer") {
      if (detail.target !== "active" || detail.current === null || detail.entityType === "workflow") {
        return reject("VALIDATION_ERROR");
      }
      const patch = input.decision === "useMine" ? useMine(detail)
        : input.replacement.entityType === detail.entityType ? input.replacement.payload : null;
      if (!patch) return reject("VALIDATION_ERROR");
      const entities = await readWorkspaceEntities(client, workspaceId);
      const written = await writeCanonicalPatch(context, workspace, entities, detail.current, patch);
      if (!written) return reject("VALIDATION_ERROR");
      ({ drafts, activity } = written);
      revision = written.acknowledgement.revision;
    }

    const updated = await client.query(
      `UPDATE sync_conflicts SET status = 'resolved', resolution_id = $3, resolved_at = clock_timestamp()
       WHERE owner_id = $1 AND id = $2 AND status = 'open'`,
      [ownerId, conflictId, input.resolutionId],
    );
    if (updated.rowCount !== 1) throw new Error("The locked conflict changed during resolution.");
    const changes = await context.appendChanges(workspaceId, [...drafts, {
      operation: "conflictResolved", revision, entityId: conflictId, conflictId, sourceMutationId: row.source_mutation_id,
    }], activity);
    return { terminal: true, result: { data: conflictResolutionAckSchema.parse({
      conflictId, resolutionId: input.resolutionId, changes,
    }) } };
  });
}
