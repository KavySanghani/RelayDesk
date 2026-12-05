import { randomUUID } from "node:crypto";
import type { Mutation } from "@relaydesk/contracts";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createPgPool, databaseUrl, withTransaction } from "../src/db/connection.js";
import { applyMigrations, readMigrations } from "../src/db/migrations.js";
import { patchWorkspace } from "../src/domain/patches.js";
import type { CommandPrincipal } from "../src/domain/types.js";
import { createWorkspace } from "../src/domain/workspaces.js";
import { retainOwnerSyncHistory } from "../src/sync/retention.js";

const connectionString = databaseUrl();
const endpoint = new URL(connectionString);
const project = process.env.RELAYDESK_DB_TEST_PROJECT;
if (
  !(["relaydesk-m04-check", "relaydesk-m20-db-check"].includes(project ?? "") && endpoint.hostname === "postgres" && endpoint.pathname === "/relaydesk")
  && !(project === "relaydesk-m13-retention-check" && endpoint.hostname === "127.0.0.1"
    && /^\/relaydesk_m13_retention_[a-z0-9]+$/.test(endpoint.pathname))
) {
  throw new Error("Run retention integration against an isolated local test database.");
}
const pool = createPgPool(connectionString);
beforeAll(async () => {
  if (project === "relaydesk-m13-retention-check") await applyMigrations(pool, await readMigrations());
});
afterAll(() => pool.end());

async function principalFixture(): Promise<CommandPrincipal> {
  const userId = randomUUID();
  const sessionId = randomUUID();
  await withTransaction(pool, async (client) => {
    await client.query("INSERT INTO users (id, email_normalized, password_hash) VALUES ($1, $2, 'fixture')", [
      userId, `fixture-${userId}@example.invalid`,
    ]);
    await client.query("INSERT INTO user_sync_counters (owner_id) VALUES ($1)", [userId]);
    await client.query(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')",
      [sessionId, userId, randomUUID().replaceAll("-", "").repeat(2)],
    );
  });
  return { userId, sessionId };
}

async function workspaceFixture(principal: CommandPrincipal) {
  const mutationId = randomUUID();
  const result = await createWorkspace(pool, principal, {
    mutationId, datasetVersion: 1, name: "Checkout", objective: "Diagnose the synthetic incident", rationale: "Test",
  });
  if (result.kind !== "result" || result.result.outcome !== "applied") {
    throw new Error("Workspace fixture failed.");
  }
  return { workspaceId: result.result.projection.workspace.id, mutationId };
}

async function minimum(ownerId: string) {
  const result = await pool.query<{ min_retained_seq: string }>(
    "SELECT min_retained_seq::text FROM user_sync_counters WHERE owner_id = $1", [ownerId],
  );
  return result.rows[0]?.min_retained_seq;
}

test("plans by default and advances the minimum only over contiguous, fully expired groups", async () => {
  const { userId } = await principalFixture();
  const other = await principalFixture();
  await workspaceFixture(other);
  const workspaceId = randomUUID();
  await withTransaction(pool, async (client) => {
    await client.query(
      "INSERT INTO workspaces (id, owner_id, name, dataset_version) VALUES ($1, $2, 'Fixture', 1)",
      [workspaceId, userId],
    );
    await client.query("UPDATE user_sync_counters SET last_seq = 1004 WHERE owner_id = $1", [userId]);
    await client.query(
      `INSERT INTO change_log (owner_id, workspace_id, seq, command_id, entity_id, entity_type, revision, operation, changed_at)
       SELECT $1, $2, seq,
         CASE WHEN seq IN (1000, 1001) THEN $3::uuid WHEN seq IN (1002, 1003) THEN $4::uuid ELSE gen_random_uuid() END,
         $2, 'document', 1, 'tombstone', now() - CASE WHEN seq = 1003 THEN interval '29 days' ELSE interval '31 days' END
       FROM generate_series(1, 1004) AS seq`,
      [userId, workspaceId, randomUUID(), randomUUID()],
    );
  });

  expect(await retainOwnerSyncHistory(pool, userId)).toEqual({
    applied: false, previousMinRetainedSeq: "1", nextMinRetainedSeq: "1000", changes: 999, mutations: 0, conflicts: 0,
  });
  expect(await minimum(userId)).toBe("1");
  expect(await retainOwnerSyncHistory(pool, userId, { apply: true })).toMatchObject({
    applied: true, previousMinRetainedSeq: "1", nextMinRetainedSeq: "1000", changes: 999,
  });
  expect(await retainOwnerSyncHistory(pool, userId, { apply: true })).toMatchObject({
    previousMinRetainedSeq: "1000", nextMinRetainedSeq: "1002", changes: 2,
  });
  expect(await retainOwnerSyncHistory(pool, userId, { apply: true })).toMatchObject({ changes: 0 });
  expect((await pool.query("SELECT seq::text FROM change_log WHERE owner_id = $1 ORDER BY change_log.seq", [userId])).rows)
    .toEqual([{ seq: "1002" }, { seq: "1003" }, { seq: "1004" }]);
  await pool.query("UPDATE change_log SET changed_at = now() - interval '31 days' WHERE owner_id = $1", [userId]);
  expect(await retainOwnerSyncHistory(pool, userId, { apply: true })).toMatchObject({
    previousMinRetainedSeq: "1002", nextMinRetainedSeq: "1005", changes: 3,
  });
  expect(await minimum(other.userId)).toBe("1");
  expect(await minimum(userId)).toBe("1005");
  expect(await retainOwnerSyncHistory(pool, userId, { apply: true })).toMatchObject({ changes: 0 });
});

test("prunes expired terminal receipts and resolved history while protecting open conflicts and action receipts", async () => {
  const principal = await principalFixture();
  const { workspaceId, mutationId: onlineId } = await workspaceFixture(principal);
  const old = randomUUID();
  const open = randomUUID();
  const recentResolution = randomUUID();
  const actionId = randomUUID();
  const young = randomUUID();
  const live = randomUUID();
  await withTransaction(pool, async (client) => {
    await client.query("UPDATE sync_mutations SET committed_at = now() - interval '40 days' WHERE owner_id = $1", [
      principal.userId,
    ]);
    await client.query(
      `INSERT INTO sync_mutations (owner_id, workspace_id, mutation_id, request_hash, terminal_result,
         device_id, grant_id, grant_epoch, grant_expires_at, committed_at)
       SELECT $1, $2, id, repeat('0', 64), '{"outcome":"validation_error","code":"VALIDATION_ERROR"}',
         gen_random_uuid(), gen_random_uuid(), counter.epoch,
         now() + CASE WHEN id = $4 THEN interval '1 minute' ELSE interval '-34 days' END,
         now() - CASE WHEN id = $5 THEN interval '29 days' ELSE interval '40 days' END
       FROM unnest($3::uuid[]) AS id CROSS JOIN user_sync_counters AS counter WHERE counter.owner_id = $1`,
      [principal.userId, workspaceId, [old, open, recentResolution, actionId, young, live], live, young],
    );
    await client.query(
      `INSERT INTO sync_conflicts (owner_id, workspace_id, source_mutation_id, entity_type, entity_id,
         local_value, target, status, resolution_id, created_at, resolved_at)
       SELECT $1, $2, id, 'document', $2, '{}', 'active',
         CASE WHEN id = $4 THEN 'open' ELSE 'resolved' END,
         CASE WHEN id = $4 THEN NULL ELSE gen_random_uuid() END, now() - interval '40 days',
         CASE WHEN id = $4 THEN NULL WHEN id = $5 THEN now() - interval '29 days' ELSE now() - interval '31 days' END
       FROM unnest($3::uuid[]) AS id`,
      [principal.userId, workspaceId, [old, open, recentResolution], open, recentResolution],
    );
    await client.query(
      `INSERT INTO action_receipts (owner_id, workspace_id, action_id, epoch, request_hash, expected_refs, report, committed_at)
       SELECT $1, $2, $3, epoch, repeat('0', 64), '[{}]', '{}', now() - interval '40 days'
       FROM user_sync_counters WHERE owner_id = $1`,
      [principal.userId, workspaceId, actionId],
    );
  });

  expect(await retainOwnerSyncHistory(pool, principal.userId)).toMatchObject({ applied: false, mutations: 1, conflicts: 1 });
  expect((await pool.query("SELECT mutation_id FROM retired_sync_mutations WHERE owner_id = $1", [principal.userId])).rows)
    .toEqual([]);
  expect(await retainOwnerSyncHistory(pool, principal.userId, { apply: true })).toMatchObject({ mutations: 1, conflicts: 1 });
  expect((await pool.query("SELECT mutation_id FROM retired_sync_mutations WHERE owner_id = $1", [principal.userId])).rows)
    .toEqual([{ mutation_id: old }]);
  const retained = await pool.query<{ mutation_id: string }>("SELECT mutation_id FROM sync_mutations WHERE owner_id = $1", [
    principal.userId,
  ]);
  expect(new Set(retained.rows.map(({ mutation_id }) => mutation_id)))
    .toEqual(new Set([onlineId, open, recentResolution, actionId, young, live]));
  const conflicts = await pool.query<{ source_mutation_id: string }>(
    "SELECT source_mutation_id FROM sync_conflicts WHERE owner_id = $1", [principal.userId],
  );
  expect(new Set(conflicts.rows.map(({ source_mutation_id }) => source_mutation_id))).toEqual(new Set([open, recentResolution]));
  expect((await pool.query("SELECT action_id FROM action_receipts WHERE owner_id = $1", [principal.userId])).rows)
    .toEqual([{ action_id: actionId }]);
});

test("retains a predecessor across grants and rejects the exact expired replay after pruning", async () => {
  const principal = await principalFixture();
  const { workspaceId } = await workspaceFixture(principal);
  const epoch = (await pool.query<{ epoch: string }>("SELECT epoch FROM user_sync_counters WHERE owner_id = $1", [
    principal.userId,
  ])).rows[0]?.epoch;
  if (!epoch) throw new Error("Missing fixture epoch.");
  const day = 86_400_000;
  const originalGrant = {
    epoch, deviceId: randomUUID(), grantId: randomUUID(), expiresAt: new Date(Date.now() + day).toISOString(),
  };
  const first: Mutation = {
    mutationId: randomUUID(), workspaceId, entityId: workspaceId, entityType: "document",
    operation: "patch", baseRevision: "1", baseWorkspaceRevision: "1", payload: { body: "First draft" },
  };
  expect(await patchWorkspace(pool, principal, first, originalGrant)).toMatchObject({
    kind: "result", result: { outcome: "applied", revision: "2" },
  });
  const expired = { ...originalGrant, expiresAt: new Date(Date.now() - 28 * day).toISOString() };
  await pool.query(
    `UPDATE sync_mutations SET committed_at = now() - interval '35 days', grant_expires_at = $3
     WHERE owner_id = $1 AND mutation_id = $2`,
    [principal.userId, first.mutationId, expired.expiresAt],
  );
  expect(await retainOwnerSyncHistory(pool, principal.userId, { apply: true })).toMatchObject({ mutations: 0 });
  const nextGrant = { ...originalGrant, grantId: randomUUID() };
  const second: Mutation = {
    ...first, mutationId: randomUUID(), baseRevision: "2", dependsOn: first.mutationId, payload: { body: "Second draft" },
  };
  expect(await patchWorkspace(pool, principal, second, nextGrant)).toMatchObject({
    kind: "result", result: { outcome: "applied", revision: "3" },
  });
  expect(await patchWorkspace(pool, principal, first, expired)).toMatchObject({ kind: "duplicate" });

  await pool.query("UPDATE sync_mutations SET committed_at = now() - interval '38 days' WHERE owner_id = $1 AND mutation_id = $2", [
    principal.userId, first.mutationId,
  ]);
  expect(await patchWorkspace(pool, principal, { ...second, mutationId: randomUUID() }, nextGrant))
    .toMatchObject({ kind: "result", result: { outcome: "blocked_dependency" } });
  expect(await retainOwnerSyncHistory(pool, principal.userId, { apply: true })).toMatchObject({ mutations: 1 });
  expect(await patchWorkspace(pool, principal, first, expired)).toEqual({ kind: "rejected", code: "RESYNC_REQUIRED" });
  expect((await pool.query("SELECT revision::text FROM documents WHERE workspace_id = $1", [workspaceId])).rows)
    .toEqual([{ revision: "3" }]);
});
