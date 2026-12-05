import { createHash } from "node:crypto";
import {
  canonicalJson, type ReviewerCommand, reviewerListSchema, reviewerPageSize, reviewerWorkspaceSchema,
  semanticHashVersion, workspaceInfoSchema, workspaceListSchema,
} from "@relaydesk/contracts";
import type { Pool, PoolClient } from "pg";
import { withTransaction } from "../db/connection.js";
import { listOwnedWorkspaces, readWorkspaceEntities } from "../db/repository.js";
import { executeOwnerCommand } from "./executor.js";
import type { CommandPrincipal } from "./types.js";

export async function hasLiveSession(client: PoolClient, { sessionId, userId }: CommandPrincipal) {
  const { rowCount } = await client.query(
    "SELECT 1 FROM auth_sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > clock_timestamp()",
    [sessionId, userId],
  );
  return rowCount === 1;
}

export function readWorkspaceList(pool: Pool, principal: CommandPrincipal, after: string | null) {
  return withTransaction(pool, async (client) => {
    if (!await hasLiveSession(client, principal)) return null;
    const workspaces = await listOwnedWorkspaces(client, principal.userId);
    const { rows } = await client.query<{ id: string; name: string; status: string }>(
      `SELECT w.id, w.name, w.status FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.reviewer_id = $1 AND ($2::uuid IS NULL OR m.workspace_id > $2)
       ORDER BY m.workspace_id LIMIT $3`,
      [principal.userId, after, reviewerPageSize + 1],
    );
    const shared = rows.slice(0, reviewerPageSize).map((row) => ({ ...row, role: "reviewer" }));
    return workspaceListSchema.parse({
      workspaces,
      shared,
      nextSharedCursor: rows.length > reviewerPageSize ? shared.at(-1)?.id : null,
    });
  }, "repeatable read");
}

export function readReviewerList(pool: Pool, principal: CommandPrincipal, workspaceId: string, after: string | null) {
  return withTransaction(pool, async (client) => {
    if (!await hasLiveSession(client, principal)) return { kind: "signed-out" } as const;
    const owned = await client.query("SELECT 1 FROM workspaces WHERE id = $1 AND owner_id = $2", [workspaceId, principal.userId]);
    if (owned.rowCount !== 1) return { kind: "missing" } as const;
    const { rows } = await client.query<{ reviewer_id: string; email: string; granted_at: Date }>(
      `SELECT m.reviewer_id, u.email_normalized AS email, m.granted_at
       FROM workspace_members m JOIN users u ON u.id = m.reviewer_id
       WHERE m.workspace_id = $1 AND ($2::uuid IS NULL OR m.reviewer_id > $2)
       ORDER BY m.reviewer_id LIMIT $3`,
      [workspaceId, after, reviewerPageSize + 1],
    );
    const reviewers = rows.slice(0, reviewerPageSize).map(({ email, granted_at }) => ({ email, grantedAt: granted_at.toISOString() }));
    return { kind: "ok", data: reviewerListSchema.parse({
      reviewers,
      nextCursor: rows.length > reviewerPageSize ? rows[reviewerPageSize - 1]?.reviewer_id : null,
    }) } as const;
  }, "repeatable read");
}

export function readReviewerWorkspace(pool: Pool, principal: CommandPrincipal, workspaceId: string) {
  return withTransaction(pool, async (client) => {
    if (!await hasLiveSession(client, principal)) return { kind: "signed-out" } as const;
    const { rows } = await client.query<{ id: string; name: string; status: string }>(
      `SELECT w.id, w.name, w.status FROM workspaces w JOIN workspace_members m ON w.id = m.workspace_id
       WHERE w.id = $1 AND m.reviewer_id = $2`,
      [workspaceId, principal.userId],
    );
    const workspace = rows[0];
    if (!workspace) return { kind: "missing" } as const;

    const entities = await readWorkspaceEntities(client, workspaceId);
    const context = entities.find((row) => row.entityType === "context")?.state;
    if (!context) throw new Error("The workspace context is missing.");
    const { objective, rationale, observation, hypothesis } = context;
    return { kind: "ok", data: reviewerWorkspaceSchema.parse({
      workspace: { ...workspace, role: "reviewer" },
      context: { objective, rationale, observation, hypothesis },
      document: entities.find((row) => row.entityType === "document")?.state,
      charts: entities.filter((row) => row.entityType === "chart")
        .map(({ kind, state }) => ({ kind, configuration: state })),
      scenario: entities.find((row) => row.entityType === "scenario")?.state,
      workflow: entities.find((row) => row.entityType === "workflow")?.state,
      decision: entities.find((row) => row.entityType === "decision")?.state,
    }) } as const;
  }, "repeatable read");
}

type ReviewerCommandResult = { outcome: "applied" } | { outcome: "invalid_account" };

export function changeReviewer(pool: Pool, principal: CommandPrincipal, workspaceId: string, input: ReviewerCommand) {
  const hash = createHash("sha256").update(canonicalJson({
    version: semanticHashVersion, operation: "changeReviewer", workspaceId, input,
  }), "utf8").digest("hex");
  return executeOwnerCommand<ReviewerCommandResult>(pool, principal, {
    mutationId: input.mutationId, workspaceId, hash,
  }, async ({ client, ownerId, workspace, appendChanges }) => {
    if (!workspace) throw new Error("An authorized workspace is required.");
    const { rows } = await client.query<{ id: string }>("SELECT id FROM users WHERE email_normalized = $1", [input.email]);
    const reviewerId = rows[0]?.id;
    if (reviewerId === ownerId || (input.operation === "grant" && reviewerId === undefined)) {
      return { terminal: true, result: { outcome: "invalid_account" } };
    }
    if (reviewerId === undefined) return { terminal: true, result: { outcome: "applied" } };
    const change = input.operation === "grant"
      ? await client.query(
        "INSERT INTO workspace_members (workspace_id, reviewer_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [workspaceId, reviewerId],
      )
      : await client.query("DELETE FROM workspace_members WHERE workspace_id = $1 AND reviewer_id = $2", [workspaceId, reviewerId]);
    if (change.rowCount === 1) {
      const updated = await client.query<{ revision: string; updated_at: Date }>(
        `UPDATE workspaces SET revision = revision + 1, updated_at = clock_timestamp()
         WHERE id = $1 AND owner_id = $2 RETURNING revision::text, updated_at`,
        [workspaceId, ownerId],
      );
      const row = updated.rows[0];
      if (!row) throw new Error("The workspace revision could not be advanced.");
      const { ownerId: _owner, ...prior } = workspace;
      const projection = workspaceInfoSchema.parse({ ...prior, revision: row.revision, updatedAt: row.updated_at.toISOString() });
      await appendChanges(workspaceId, [{ operation: "workspace", entityId: workspaceId, revision: projection.revision, projection }]);
    }
    return { terminal: true, result: { outcome: "applied" } };
  });
}
