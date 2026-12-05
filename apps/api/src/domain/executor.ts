import { randomUUID } from "node:crypto";
import {
  type Change,
  changeSchema,
  jsonWithinBytes,
  limits,
  resumeActivitySourceTypes,
  utcTimestampSchema,
  uuidSchema,
} from "@relaydesk/contracts";
import type { Pool, PoolClient } from "pg";
import { withTransaction } from "../db/connection.js";
import { readWorkspace } from "../db/repository.js";
import { replayGrantTtlMs } from "../sync/retention-policy.js";
import type {
  ChangeDraft,
  CommandDecision,
  CommandExecution,
  CommandGrant,
  CommandPrincipal,
  CommandRejection,
  CommandRequest,
  OwnerCommandContext,
  ResumeActivity,
} from "./types.js";

interface StoredReceipt<Outcome> {
  workspace_id: string | null;
  request_hash: string;
  terminal_result: Outcome;
  device_id: string | null;
  grant_id: string | null;
  grant_epoch: string | null;
  grant_expires_at: Date | null;
}

const sha256Hex = /^[0-9a-f]{64}$/;
// Leave space for both signed tokens and the response envelope on a pull page.
const changeGroupBytes = limits.pullBytes - 8 * 1024;

function reject(code: CommandRejection): { kind: "rejected"; code: CommandRejection } {
  return { kind: "rejected", code };
}

function isPrincipal(principal: CommandPrincipal): boolean {
  return uuidSchema.safeParse(principal.userId).success
    && uuidSchema.safeParse(principal.sessionId).success;
}

async function lockOwnerCounter(client: PoolClient, ownerId: string): Promise<string | null> {
  const { rows } = await client.query<{ epoch: string }>(
    "SELECT epoch FROM user_sync_counters WHERE owner_id = $1 FOR UPDATE",
    [ownerId],
  );
  return rows[0]?.epoch ?? null;
}

async function lockLiveSession(client: PoolClient, { userId, sessionId }: CommandPrincipal): Promise<boolean> {
  // Check expiry after the row is locked, using the database clock.
  const { rowCount } = await client.query(
    `WITH locked AS MATERIALIZED (
       SELECT revoked_at, expires_at FROM auth_sessions
       WHERE id = $1 AND user_id = $2 FOR UPDATE
     )
     SELECT 1 FROM locked WHERE revoked_at IS NULL AND expires_at > clock_timestamp()`,
    [sessionId, userId],
  );
  return rowCount === 1;
}

async function lockWorkspace(client: PoolClient, ownerId: string, workspaceId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    "SELECT id FROM workspaces WHERE id = $1 AND owner_id = $2 FOR UPDATE",
    [workspaceId, ownerId],
  );
  return rowCount === 1;
}

function isGrant(grant: CommandGrant): boolean {
  return uuidSchema.safeParse(grant.deviceId).success
    && uuidSchema.safeParse(grant.grantId).success
    && uuidSchema.safeParse(grant.epoch).success
    && utcTimestampSchema.safeParse(grant.expiresAt).success;
}

function receiptMatchesGrant<Outcome>(receipt: StoredReceipt<Outcome>, grant?: CommandGrant): boolean {
  if (!grant) return receipt.grant_id === null;
  return receipt.device_id === grant.deviceId
    && receipt.grant_id === grant.grantId
    && receipt.grant_epoch === grant.epoch
    && receipt.grant_expires_at?.getTime() === Date.parse(grant.expiresAt);
}

function changeRecord(change: Change) {
  const common = {
    seq: change.sequence,
    workspace_id: change.workspaceId,
    entity_id: change.entityId,
    revision: change.revision,
    operation: change.operation,
    changed_at: change.changedAt,
  };
  switch (change.operation) {
    case "upsert":
      return { ...common, entity_type: change.entityType, projection: change.projection };
    case "workspace":
      return { ...common, entity_type: "workspace", projection: change.projection };
    case "tombstone":
      return { ...common, entity_type: change.entityType, projection: null };
    case "conflictResolved":
      return { ...common, entity_type: "conflict", projection: {
        conflictId: change.conflictId, sourceMutationId: change.sourceMutationId,
      } };
    case "actionCommitted":
      return { ...common, entity_type: "action", projection: { actionId: change.actionId } };
  }
}

function createChangeGroup(
  client: PoolClient,
  ownerId: string,
  requestedWorkspaceId: string | null,
) {
  const commandId = randomUUID();
  const appended: Change[] = [];
  let workspaceId = requestedWorkspaceId;

  return {
    workspaceId: () => workspaceId,
    async append(target: string, drafts: ChangeDraft[], activity?: ResumeActivity): Promise<Change[]> {
      if (drafts.length === 0) return [];
      if (workspaceId !== null && workspaceId !== target) {
        throw new Error("A command can append changes for only its workspace.");
      }
      if (appended.length + drafts.length > limits.pullItems) {
        throw new Error("A command has too many changes for one pull page.");
      }
      workspaceId = target;

      const { rows } = await client.query<{ last_seq: string; changed_at: Date }>(
        `UPDATE user_sync_counters SET last_seq = last_seq + $2::bigint
         WHERE owner_id = $1 RETURNING last_seq::text, clock_timestamp() AS changed_at`,
        [ownerId, drafts.length],
      );
      const allocation = rows[0];
      if (!allocation) throw new Error("Owner counter was not available for allocation.");
      const first = BigInt(allocation.last_seq) - BigInt(drafts.length) + 1n;
      const changedAt = allocation.changed_at.toISOString();
      const changes = drafts.map((draft, index) => changeSchema.parse({
        ...draft,
        sequence: (first + BigInt(index)).toString(),
        workspaceId: target,
        changedAt,
      }));
      appended.push(...changes);
      if (appended.length > limits.pullItems || !jsonWithinBytes(appended, changeGroupBytes)) {
        throw new Error("A command change group exceeds the pull page bounds.");
      }

      await client.query(
        `INSERT INTO change_log (owner_id, seq, workspace_id, command_id,
           entity_type, entity_id, revision, operation, projection, changed_at)
         SELECT $1, entry.seq, entry.workspace_id, $2, entry.entity_type, entry.entity_id,
           entry.revision, entry.operation, entry.projection, entry.changed_at
         FROM jsonb_to_recordset($3::jsonb) AS entry(seq bigint, workspace_id uuid,
           entity_type text, entity_id uuid, revision bigint, operation text,
           projection jsonb, changed_at timestamptz)
         ORDER BY entry.seq`,
        [ownerId, commandId, JSON.stringify(changes.map(changeRecord))],
      );
      if (activity) {
        const sourceType = resumeActivitySourceTypes[activity];
        const source = changes.find((change) => change.operation === "workspace"
          ? sourceType === "workspace"
          : change.operation === "upsert" && change.entityType === sourceType);
        if (!source) throw new Error("The meaningful activity must identify a canonical change in the command.");
        await client.query(
          `INSERT INTO workspace_resume_activity (workspace_id, sequence, action, source_entity_id, source_revision, occurred_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (workspace_id) DO UPDATE SET
             sequence = EXCLUDED.sequence, action = EXCLUDED.action, source_entity_id = EXCLUDED.source_entity_id,
             source_revision = EXCLUDED.source_revision, occurred_at = EXCLUDED.occurred_at
           WHERE workspace_resume_activity.sequence < EXCLUDED.sequence`,
          [target, source.sequence, activity, source.entityId, source.revision, source.changedAt],
        );
      }
      return changes;
    },
  };
}

async function lockOwnerScope(client: PoolClient, principal: CommandPrincipal, workspaceId: string | null) {
  // All owner writers take counter, then session, then owned workspace.
  const epoch = await lockOwnerCounter(client, principal.userId);
  if (epoch === null || !await lockLiveSession(client, principal)) return { code: "AUTH_REQUIRED" } as const;
  if (workspaceId !== null && !await lockWorkspace(client, principal.userId, workspaceId)) {
    return { code: "NOT_FOUND" } as const;
  }
  return { epoch };
}

/** Workspace commands whose durable receipt has a dedicated table still share the owner lock and stream. */
export async function executeReceiptBackedWorkspaceCommand<Outcome>(
  pool: Pool,
  principal: CommandPrincipal,
  workspaceId: string,
  apply: (context: OwnerCommandContext & { workspace: NonNullable<OwnerCommandContext["workspace"]> }) => Promise<Outcome>,
): Promise<CommandExecution<Outcome>> {
  if (!isPrincipal(principal)) return reject("AUTH_REQUIRED");
  if (!uuidSchema.safeParse(workspaceId).success) return reject("NOT_FOUND");
  const ownerId = principal.userId;
  try {
    return await withTransaction(pool, async (client) => {
      const scope = await lockOwnerScope(client, principal, workspaceId);
      if ("code" in scope) return reject(scope.code);
      const workspace = await readWorkspace(client, workspaceId);
      if (!workspace) return reject("NOT_FOUND");
      const changes = createChangeGroup(client, ownerId, workspaceId);
      const result = await apply({ client, ownerId, epoch: scope.epoch, workspace, appendChanges: changes.append });
      return { kind: "result", result };
    });
  } catch {
    return reject("UNAVAILABLE");
  }
}

export async function executeOwnerCommand<Outcome>(
  pool: Pool,
  principal: CommandPrincipal,
  request: CommandRequest,
  apply: (context: OwnerCommandContext) => Promise<CommandDecision<Outcome>>,
): Promise<CommandExecution<Outcome>> {
  if (!isPrincipal(principal)) return reject("AUTH_REQUIRED");
  if (!uuidSchema.safeParse(request.mutationId).success || !sha256Hex.test(request.hash)) {
    return reject("MUTATION_HASH_MISMATCH");
  }
  if (request.workspaceId !== null && !uuidSchema.safeParse(request.workspaceId).success) {
    return reject("NOT_FOUND");
  }
  const { userId: ownerId } = principal;
  const { mutationId, workspaceId, hash, grant } = request;
  if (grant && !isGrant(grant)) return reject("RESYNC_REQUIRED");

  const rollback = new Error("Retryable command did not commit.");
  let retryable: { kind: "result"; result: Outcome } | undefined;

  try {
    return await withTransaction(pool, async (client): Promise<CommandExecution<Outcome>> => {
      const scope = await lockOwnerScope(client, principal, workspaceId);
      if ("code" in scope) return reject(scope.code);
      const { epoch } = scope;
      if (grant && grant.epoch !== epoch) return reject("EPOCH_MISMATCH");

      const { rows } = await client.query<StoredReceipt<Outcome>>(
        `SELECT workspace_id, request_hash, terminal_result, device_id, grant_id,
           grant_epoch, grant_expires_at
         FROM sync_mutations WHERE owner_id = $1 AND mutation_id = $2`,
        [ownerId, mutationId],
      );
      const receipt = rows[0];
      if (receipt) {
        // A workspace-create retry arrives with no workspace ID. Recheck the
        // workspace resulting from the original transaction before disclosure.
        if (receipt.workspace_id !== null && receipt.workspace_id !== workspaceId
          && !await lockWorkspace(client, ownerId, receipt.workspace_id)) {
          return reject("NOT_FOUND");
        }
        if (receipt.request_hash !== hash || (workspaceId !== null && receipt.workspace_id !== workspaceId)) {
          return reject("MUTATION_HASH_MISMATCH");
        }
        if (!receiptMatchesGrant(receipt, grant)) return reject("RESYNC_REQUIRED");
        return { kind: "duplicate", result: receipt.terminal_result };
      }

      const retired = await client.query(
        "SELECT 1 FROM retired_sync_mutations WHERE owner_id = $1 AND mutation_id = $2",
        [ownerId, mutationId],
      );
      if (retired.rowCount !== 0) return reject("RESYNC_REQUIRED");

      if (grant) {
        // The owner lock makes the absent receipt and retired ID conclusive
        // only for this expired request in the current epoch.
        const expiry = await client.query<{ status: "expired" | "active" | "invalid" }>(
          `SELECT CASE WHEN $1::timestamptz <= now.value THEN 'expired'
                       WHEN $1::timestamptz <= now.value + make_interval(secs => $2::int) THEN 'active'
                       ELSE 'invalid' END AS status
           FROM (SELECT clock_timestamp() AS value) AS now`,
          [grant.expiresAt, replayGrantTtlMs / 1_000],
        );
        const status = expiry.rows[0]?.status;
        if (status === "expired") return reject("GRANT_EXPIRED_UNAPPLIED");
        if (status !== "active") return reject("RESYNC_REQUIRED");
      }

      const workspace = workspaceId === null ? null : await readWorkspace(client, workspaceId);
      if (workspaceId !== null && workspace === null) return reject("NOT_FOUND");

      const changes = createChangeGroup(client, ownerId, workspaceId);
      const decision = await apply({
        client, ownerId, epoch, workspace, appendChanges: changes.append,
      });
      if (!decision.terminal) {
        retryable = { kind: "result", result: decision.result };
        throw rollback;
      }
      const receiptWorkspace = decision.receiptWorkspaceId === undefined
        ? workspaceId
        : decision.receiptWorkspaceId;
      const changeWorkspace = changes.workspaceId();
      if (changeWorkspace !== null && receiptWorkspace !== changeWorkspace) {
        throw new Error("A terminal receipt must identify the command's workspace.");
      }
      await client.query(
        `INSERT INTO sync_mutations (owner_id, mutation_id, workspace_id, request_hash,
           terminal_result, device_id, grant_id, grant_epoch, grant_expires_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)`,
        [ownerId, mutationId, receiptWorkspace, hash, JSON.stringify(decision.result),
          grant?.deviceId ?? null, grant?.grantId ?? null, grant?.epoch ?? null, grant?.expiresAt ?? null],
      );
      // withTransaction returns only after Postgres confirms COMMIT.
      return { kind: "result", result: decision.result };
    });
  } catch (error) {
    if (error === rollback && retryable !== undefined) return retryable;
    return reject("UNAVAILABLE");
  }
}

export async function revokeOwnerSession(
  pool: Pool,
  principal: CommandPrincipal,
): Promise<"revoked" | "not_found" | "unavailable"> {
  if (!isPrincipal(principal)) return "not_found";
  try {
    return await withTransaction(pool, async (client) => {
      if (await lockOwnerCounter(client, principal.userId) === null) return "not_found";
      // UPDATE acquires the session row after the owner's counter lock, just as
      // executeOwnerCommand does. A repeated valid logout stays idempotent.
      const { rowCount } = await client.query(
        `UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, clock_timestamp())
         WHERE id = $1 AND user_id = $2`,
        [principal.sessionId, principal.userId],
      );
      return rowCount === 1 ? "revoked" : "not_found";
    });
  } catch {
    return "unavailable";
  }
}
