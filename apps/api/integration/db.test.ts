import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, expect, test } from "vitest";
import { createPgPool, databaseUrl, withTransaction } from "../src/db/connection.js";
import { applyMigrations, isDatabaseReady, readMigrations } from "../src/db/migrations.js";
import { readCanonicalEntity, readWorkspace, updateCanonicalEntity } from "../src/db/repository.js";

const connectionString = databaseUrl();
const endpoint = new URL(connectionString);
if (
  !["relaydesk-m04-check", "relaydesk-m20-db-check"].includes(process.env.RELAYDESK_DB_TEST_PROJECT ?? "")
  || endpoint.hostname !== "postgres"
  || endpoint.pathname !== "/relaydesk"
) {
  throw new Error("Run database integration tests through the isolated M04 Compose project.");
}
const pool = createPgPool(connectionString);
afterAll(() => pool.end());

test("applies repeatable migrations to real PostgreSQL and rejects mismatched history", async () => {
  const migrations = await readMigrations();
  expect(await isDatabaseReady(pool, migrations)).toBe(true);
  expect(await applyMigrations(pool, migrations)).toEqual([]);
  const mismatched = migrations.map((migration) => ({ ...migration, checksum: "f".repeat(64) }));
  expect(await isDatabaseReady(pool, mismatched)).toBe(false);
  await expect(applyMigrations(pool, mismatched)).rejects.toThrow("Migration history does not match");

  const types = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
    `SELECT table_name, column_name, data_type
       FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name IN ('state', 'revision')`,
  );
  for (const table of [
    "contexts", "documents", "chart_configs", "scenarios", "workflow_states", "decision_drafts", "operational_states",
  ]) {
    expect(types.rows).toContainEqual({ table_name: table, column_name: "state", data_type: "jsonb" });
    expect(types.rows).toContainEqual({ table_name: table, column_name: "revision", data_type: "bigint" });
  }
});

async function expectRejected(
  client: PoolClient,
  code: string,
  sql: string,
  parameters: unknown[],
) {
  await client.query("SAVEPOINT constraint_probe");
  try {
    await expect(client.query(sql, parameters)).rejects.toMatchObject({ code });
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT constraint_probe");
    await client.query("RELEASE SAVEPOINT constraint_probe");
  }
}

test("round-trips JSONB raw drafts and bigint revisions and rolls back the full write", async () => {
  const ownerId = randomUUID();
  const workspaceId = randomUUID();
  const foreignWorkspaceId = randomUUID();
  const chartId = randomUUID();
  const email = `fixture-${ownerId}@example.invalid`;
  const revision = "9007199254740993";
  const raw = { requests: "001.", currentRateBps: "1e", rollbackRateBps: "", targetedMitigationRateBps: "0" };
  const scenario = {
    raw, labels: { rollback: "", targetedMitigation: "" }, selectedOption: null, formulaVersion: 1, assumptions: "",
  };
  const injected = new Error("Deliberate transaction rollback");

  await expect(withTransaction(pool, async (client) => {
    await client.query("INSERT INTO users (id, email_normalized, password_hash) VALUES ($1, $2, $3)", [
      ownerId, email, "unused-disposable-test-hash",
    ]);
    await client.query(
      "INSERT INTO workspaces (id, owner_id, name, dataset_version) VALUES ($1, $3, 'Checkout', 1), ($2, $3, 'Other', 1)",
      [workspaceId, foreignWorkspaceId, ownerId],
    );
    await client.query(
      "INSERT INTO scenarios (workspace_id, revision, state) VALUES ($1, $2, $3::jsonb)",
      [workspaceId, revision, JSON.stringify(scenario)],
    );

    const workspace = await readWorkspace(client, workspaceId);
    expect(workspace).toMatchObject({ id: workspaceId, ownerId, datasetVersion: 1 });
    const stored = await readCanonicalEntity(client, workspaceId, "scenario", workspaceId);
    if (!stored || stored.entityType !== "scenario") throw new Error("Scenario row was not found.");
    expect(stored.revision).toBe(revision);
    expect(stored.state.raw).toEqual(raw);
    const changed = await updateCanonicalEntity(client, {
      ...stored, revision: "9007199254740994", state: { ...stored.state, assumptions: "Synthetic" },
    }, revision);
    expect(changed).toMatchObject({ revision: "9007199254740994", state: { assumptions: "Synthetic", raw } });

    await expectRejected(client, "23505", "INSERT INTO users (id, email_normalized, password_hash) VALUES ($1, $2, $3)", [
      randomUUID(), email, "unused-disposable-test-hash",
    ]);
    await expectRejected(client, "23514", "UPDATE scenarios SET revision = 0 WHERE workspace_id = $1", [workspaceId]);
    await expectRejected(client, "23514", "UPDATE scenarios SET state = '[]'::jsonb WHERE workspace_id = $1", [workspaceId]);
    await expectRejected(client, "23503", "INSERT INTO scenarios (workspace_id, state) VALUES ($1, '{}'::jsonb)", [randomUUID()]);

    await client.query(
      "INSERT INTO chart_configs (id, workspace_id, kind, state) VALUES ($1, $2, 'errorRate', $3::jsonb)",
      [chartId, foreignWorkspaceId, JSON.stringify({
        title: "Error rate", color: "blue", toggles: { showGrid: true, showLegend: false },
      })],
    );
    await expectRejected(
      client, "23503", "INSERT INTO operational_states (workspace_id, state) VALUES ($1, $2::jsonb)",
      [workspaceId, JSON.stringify({ selectedChartId: chartId })],
    );
    throw injected;
  })).rejects.toBe(injected);
  expect(await readWorkspace(pool, workspaceId)).toBeNull();
  const users = await pool.query("SELECT id FROM users WHERE id = $1", [ownerId]);
  expect(users.rowCount).toBe(0);
});
