import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { evaluateWorkflowTransition, type Mutation, type RevisionReference } from "@relaydesk/contracts";
import { afterAll, expect, test } from "vitest";
import { createPgPool, databaseUrl } from "../src/db/connection.js";
import { readCanonicalEntity, readWorkspaceEntities } from "../src/db/repository.js";
import { executeOwnerCommand, revokeOwnerSession } from "../src/domain/executor.js";
import { patchWorkspace } from "../src/domain/patches.js";
import { canonicalizeLegacyScenario } from "../src/domain/state-migration.js";
import type { CommandPrincipal } from "../src/domain/types.js";
import { archiveWorkspace, checkoutDatasetV1, createWorkspace, restoreWorkspace } from "../src/domain/workspaces.js";

const connectionString = databaseUrl();
const endpoint = new URL(connectionString);
if (
  !["relaydesk-m05-check", "relaydesk-m20-commands-check"].includes(process.env.RELAYDESK_DB_TEST_PROJECT ?? "")
  || endpoint.hostname !== "postgres"
  || endpoint.pathname !== "/relaydesk"
) {
  throw new Error("Run command integration tests through the isolated M05 Compose project.");
}
const pool = createPgPool(connectionString);
afterAll(() => pool.end());

async function createPrincipal(): Promise<CommandPrincipal> {
  const userId = randomUUID();
  const sessionId = randomUUID();
  await pool.query("INSERT INTO users (id, email_normalized, password_hash) VALUES ($1, $2, 'fixture')", [
    userId, `fixture-${userId}@example.invalid`,
  ]);
  await pool.query("INSERT INTO user_sync_counters (owner_id) VALUES ($1)", [userId]);
  await pool.query(
    "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ($1,$2,$3,now() + interval '1 hour')",
    [sessionId, userId, randomUUID().replaceAll("-", "").repeat(2)],
  );
  return { userId, sessionId };
}

function createInput() {
  return {
    mutationId: randomUUID(), datasetVersion: 1, name: "Checkout",
    objective: "Diagnose the synthetic incident", rationale: "Compare mitigations",
  } as const;
}

async function createFixture(principal: CommandPrincipal) {
  const result = await createWorkspace(pool, principal, createInput());
  if (result.kind !== "result" || result.result.outcome !== "applied") {
    throw new Error("Workspace fixture failed.");
  }
  return result.result.projection;
}

function documentPatch(
  workspaceId: string,
  baseRevision: string,
  body: string,
): Extract<Mutation, { entityType: "document" }> {
  return {
    mutationId: randomUUID(), workspaceId, entityId: workspaceId, entityType: "document",
    operation: "patch", baseRevision, baseWorkspaceRevision: "1", payload: { body },
  };
}

function runWorker(principal: CommandPrincipal, mutation: Mutation): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
    const child = spawn(process.execPath, [worker], { stdio: ["pipe", "pipe", "pipe"] });
    child.once("error", reject);
    child.stdin.once("error", reject);
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => { stdout += text; });
    child.stderr.resume();
    child.once("close", (status) => {
      if (status !== 0) {
        reject(new Error(`Command worker exited ${status}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify({ principal, mutation }));
  });
}

test("serializes same-owner workers and replays a lost result without duplicate state or changes", async () => {
  const principal = await createPrincipal();
  const fixture = await createFixture(principal);
  const id = fixture.workspace.id;
  const first = documentPatch(id, "1", "Owner draft");
  const context: Mutation = {
    mutationId: randomUUID(), workspaceId: id, entityId: id, entityType: "context",
    operation: "patch", baseRevision: "1", baseWorkspaceRevision: "1", payload: { observation: "Observed an increase" },
  };
  const [firstWorker, duplicateWorker, otherWorker] = await Promise.all([
    runWorker(principal, first), runWorker(principal, first), runWorker(principal, context),
  ]);
  expect([firstWorker, duplicateWorker]).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "result", result: expect.objectContaining({ outcome: "applied", revision: "2" }) }),
    expect.objectContaining({ kind: "duplicate", result: expect.objectContaining({ outcome: "applied", revision: "2" }) }),
  ]));
  expect(otherWorker).toMatchObject({ kind: "result", result: { outcome: "applied", revision: "2" } });
  expect(await runWorker(principal, first)).toMatchObject({
    kind: "duplicate", result: { outcome: "applied", revision: "2" },
  });
  expect(await runWorker(principal, { ...first, payload: { body: "Different bytes" } })).toMatchObject({
    kind: "rejected", code: "MUTATION_HASH_MISMATCH",
  });
  const changes = await pool.query<{ seq: string; command_id: string }>(
    "SELECT seq::text AS seq, command_id FROM change_log WHERE owner_id = $1 ORDER BY change_log.seq",
    [principal.userId],
  );
  expect(changes.rows.map(({ seq }) => seq)).toEqual(Array.from({ length: 12 }, (_, index) => String(index + 1)));
  expect(new Set(changes.rows.slice(0, 10).map(({ command_id }) => command_id)).size).toBe(1);
  expect(new Set(changes.rows.map(({ command_id }) => command_id)).size).toBe(3);
  expect(await readCanonicalEntity(pool, id, "document", id)).toMatchObject({
    revision: "2", state: { body: "Owner draft" },
  });
});

test("merges only proven independent chart fields and keeps durable conflicts for archived work", async () => {
  const principal = await createPrincipal();
  const fixture = await createFixture(principal);
  const chart = fixture.entities.find((row) => row.entityType === "chart");
  if (!chart) throw new Error("Missing chart fixture.");
  const workspaceId = fixture.workspace.id;
  const input = {
    workspaceId, entityId: chart.entityId, entityType: "chart", operation: "patch", baseRevision: "1", baseWorkspaceRevision: "1",
  } as const;
  const first = await patchWorkspace(pool, principal, { ...input, mutationId: randomUUID(), payload: { title: "A new title" } });
  const noOp = await patchWorkspace(pool, principal, { ...input, mutationId: randomUUID(), payload: { color: chart.state.color } });
  const second = await patchWorkspace(pool, principal, { ...input, mutationId: randomUUID(), payload: { color: "rose" } });
  const overlapping = await patchWorkspace(pool, principal, { ...input, mutationId: randomUUID(), payload: { title: "Alternative" } });
  expect(first).toMatchObject({ kind: "result", result: { outcome: "applied", revision: "2" } });
  expect(noOp).toMatchObject({
    kind: "result", result: { outcome: "applied", revision: "2", changes: [], acknowledgedEntity: { state: { title: "A new title" } } },
  });
  expect(second).toMatchObject({ kind: "result", result: { outcome: "applied", revision: "3" } });
  expect(overlapping).toMatchObject({ kind: "result", result: { outcome: "conflict" } });
  expect(await readCanonicalEntity(pool, workspaceId, "chart", chart.entityId)).toMatchObject({
    titleChangedRevision: "2", colorChangedRevision: "3", state: { title: "A new title", color: "rose" },
  });
  const foreign = await createFixture(await createPrincipal());
  const foreignChart = foreign.entities.find((row) => row.entityType === "chart");
  expect(foreignChart).toBeDefined();
  expect(await patchWorkspace(pool, principal, {
    mutationId: randomUUID(), workspaceId, entityId: workspaceId,
    entityType: "operational", operation: "patch", baseRevision: "1", baseWorkspaceRevision: "1",
    payload: { selectedChartId: foreignChart?.entityId ?? null },
  })).toMatchObject({ kind: "result", result: { outcome: "validation_error" } });

  expect(await archiveWorkspace(pool, principal, workspaceId, {
    mutationId: randomUUID(), baseRevision: "1", confirmed: true,
  })).toMatchObject({ kind: "result", result: { outcome: "applied", projection: { status: "archived" } } });
  const pending = documentPatch(workspaceId, "1", "Unsent draft");
  expect(await patchWorkspace(pool, principal, pending)).toMatchObject({ kind: "result", result: { outcome: "conflict" } });
  const conflicts = await pool.query(
    "SELECT target, local_value FROM sync_conflicts WHERE owner_id = $1 AND source_mutation_id = $2",
    [principal.userId, pending.mutationId],
  );
  expect(conflicts.rows).toEqual([{ target: "archived", local_value: { kind: "patch", patch: { body: "Unsent draft" } } }]);
  expect(await restoreWorkspace(pool, principal, workspaceId, {
    mutationId: randomUUID(), baseRevision: "2", confirmed: true,
  })).toMatchObject({ kind: "result", result: { outcome: "applied", projection: { status: "active" } } });
  expect(await patchWorkspace(pool, principal, documentPatch(workspaceId, "1", "Pre-archive edit")))
    .toMatchObject({ kind: "result", result: { outcome: "conflict" } });
});

test("validates workflow stages and exact dependency revisions within the owner transaction", async () => {
  const principal = await createPrincipal();
  const fixture = await createFixture(principal);
  const { workspace } = fixture;
  const workspaceId = workspace.id;
  const envelope = { workspaceId, entityId: workspaceId, operation: "patch", baseWorkspaceRevision: "1" } as const;
  const stageChange = (
    stage: Extract<Mutation, { entityType: "workflow" }>["payload"]["stage"],
    baseRevision: string,
    expectedRefs?: RevisionReference[],
  ): Extract<Mutation, { entityType: "workflow" }> => ({
    ...envelope, mutationId: randomUUID(), entityType: "workflow", baseRevision, payload: { stage },
    ...(expectedRefs ? { expectedRefs } : {}),
  });
  const patch = (mutation: Mutation) => patchWorkspace(pool, principal, mutation);
  const snapshot = async () => ({ workspace, entities: await readWorkspaceEntities(pool, workspaceId) });
  const refsFor = async (stage: string) =>
    evaluateWorkflowTransition(await snapshot(), checkoutDatasetV1, stage).requiredRefs;

  expect(await patch(stageChange("analyze", "1", await refsFor("analyze"))))
    .toMatchObject({ kind: "result", result: { outcome: "validation_error" } });
  expect(await patch(stageChange("review", "1")))
    .toMatchObject({ kind: "result", result: { outcome: "validation_error" } });
  await expect(patchWorkspace(pool, principal, {
    ...stageChange("review", "1"), payload: { stage: "submitted" },
  } as unknown as Mutation)).rejects.toThrow();

  const stale = await refsFor("analyze");
  expect(await patch({
    ...envelope, mutationId: randomUUID(), entityType: "context", baseRevision: "1",
    payload: { evidenceReviewed: true, observation: "Checkout failures increased during the incident" },
  })).toMatchObject({ kind: "result", result: { outcome: "applied", revision: "2" } });
  expect(await patch(stageChange("analyze", "1")))
    .toMatchObject({ kind: "result", result: { outcome: "validation_error" } });
  expect(await patch(stageChange("analyze", "1", stale)))
    .toMatchObject({ kind: "result", result: { outcome: "conflict" } });

  const first = stageChange("analyze", "1", await refsFor("analyze"));
  const advanced = await patch(first);
  expect(advanced).toMatchObject({
    kind: "result", result: { outcome: "applied", revision: "2", changes: [
      { entityType: "workflow", revision: "2", projection: { state: { stage: "analyze" } } },
      { entityType: "context", revision: "3", projection: { state: {
        lastCompleted: "collect", lastEvent: { type: "workflow_advanced", sourceRevision: "2" },
      } } },
    ] },
  });
  expect(await patch(first)).toEqual({ ...advanced, kind: "duplicate" });
  const group = await pool.query<{ command_id: string }>(
    "SELECT command_id FROM change_log WHERE owner_id = $1 ORDER BY seq DESC LIMIT 2", [principal.userId],
  );
  expect(group.rows).toHaveLength(2);
  expect(new Set(group.rows.map(({ command_id }) => command_id)).size).toBe(1);

  const compareRefs = await refsFor("compare");
  expect(compareRefs.map(({ entityType }) => entityType)).toEqual(["context", "operational", "chart"]);
  expect(await patch(stageChange("compare", "2", compareRefs.slice(0, 2))))
    .toMatchObject({ kind: "result", result: { outcome: "validation_error" } });
  expect(await patch(stageChange("compare", "2", compareRefs)))
    .toMatchObject({ kind: "result", result: { outcome: "applied", revision: "3" } });

  expect(await patch({
    ...envelope, mutationId: randomUUID(), entityType: "operational", baseRevision: "1",
    payload: { activePanel: "decision" },
  })).toMatchObject({ kind: "result", result: { outcome: "applied", changes: [{ entityType: "operational" }] } });
  expect(await patch({
    ...envelope, mutationId: randomUUID(), entityType: "context", baseRevision: "4",
    payload: { observation: "A different time interval was observed" },
  })).toMatchObject({ kind: "result", result: { outcome: "applied", changes: [
    { entityType: "context", revision: "5" },
    { entityType: "workflow", revision: "4", projection: { state: { stage: "compare", reviewRequired: true } } },
  ] } });

  expect(await patch({
    ...envelope, mutationId: randomUUID(), entityType: "scenario", baseRevision: "1",
    payload: {
      raw: { requests: "24000", currentRateBps: "840", rollbackRateBps: "200", targetedMitigationRateBps: "450" },
      selectedOption: "rollback", assumptions: "Model the synthetic incident slice",
    },
  })).toMatchObject({ kind: "result", result: { outcome: "applied" } });
  expect(await patch(stageChange("decide", "4", await refsFor("decide"))))
    .toMatchObject({ kind: "result", result: { outcome: "applied", revision: "5" } });
  expect(await patch({
    ...envelope, mutationId: randomUUID(), entityType: "decision", baseRevision: "1",
    payload: { option: "rollback", recommendation: "Prefer rollback", rationale: "Fewer failures", risks: "Reintroduction risk" },
  })).toMatchObject({ kind: "result", result: { outcome: "applied", revision: "2" } });
  expect(await patch(stageChange("review", "5", await refsFor("review"))))
    .toMatchObject({ kind: "result", result: { outcome: "applied", revision: "6" } });
  expect(await patch(stageChange("review", "6", await refsFor("review"))))
    .toMatchObject({ kind: "result", result: { outcome: "validation_error" } });
  expect(await patch({
    ...envelope, mutationId: randomUUID(), entityType: "decision", baseRevision: "2", payload: { reviewed: true },
  })).toMatchObject({ kind: "result", result: { outcome: "applied", changes: [{ entityType: "decision" }] } });
  expect(await patch(stageChange("review", "6", await refsFor("review"))))
    .toMatchObject({ kind: "result", result: { outcome: "applied", revision: "7", changes: [
      { entityType: "workflow", projection: { state: { stage: "review", reviewRequired: false } } },
    ] } });
  expect(await patch(stageChange("collect", "7")))
    .toMatchObject({ kind: "result", result: { outcome: "applied", revision: "8", changes: [
      { entityType: "workflow", projection: { state: { stage: "collect", reviewRequired: true } } },
    ] } });
  expect(await readCanonicalEntity(pool, workspaceId, "context", workspaceId)).toMatchObject({
    revision: "7", state: { lastCompleted: "decide", observation: "A different time interval was observed" },
  });
  expect(await readCanonicalEntity(pool, workspaceId, "decision", workspaceId)).toMatchObject({
    revision: "3", state: { reviewed: true, rationale: "Fewer failures", risks: "Reintroduction risk" },
  });
  expect((await pool.query("SELECT 1 FROM action_receipts WHERE workspace_id = $1", [workspaceId])).rowCount).toBe(0);
});

test("captures no pre-commit ACK and keeps session revocation ordered with commands", async () => {
  const principal = await createPrincipal();
  const { workspace } = await createFixture(principal);
  const mutationId = randomUUID();
  const request = { mutationId, workspaceId: workspace.id, hash: "a".repeat(64) };
  const outcome = await executeOwnerCommand(pool, principal, request, async (context) => {
    await context.client.query(
      "UPDATE documents SET state = jsonb_set(state, '{body}', to_jsonb($2::text)) WHERE workspace_id = $1",
      [workspace.id, "partial"],
    );
    const row = await readCanonicalEntity(context.client, workspace.id, "document", workspace.id);
    if (!row) throw new Error("Fixture document missing.");
    await context.appendChanges(workspace.id, [{
      operation: "upsert", entityType: row.entityType, entityId: row.entityId, revision: row.revision, projection: row,
    }]);
    throw new Error("Inject rollback before commit");
  });
  expect(outcome).toEqual({ kind: "rejected", code: "UNAVAILABLE" });
  expect(await readCanonicalEntity(pool, workspace.id, "document", workspace.id)).toMatchObject({ state: { body: "" } });
  expect((await pool.query("SELECT last_seq::text AS seq FROM user_sync_counters WHERE owner_id = $1", [principal.userId])).rows).toEqual([{ seq: "10" }]);
  expect((await pool.query("SELECT 1 FROM sync_mutations WHERE owner_id = $1 AND mutation_id = $2", [
    principal.userId, mutationId,
  ])).rowCount).toBe(0);

  let acquired: () => void = () => {};
  const entered = new Promise<void>((resolve) => { acquired = resolve; });
  const writer = executeOwnerCommand(pool, principal, request, async (context) => {
    acquired();
    await context.client.query("SELECT pg_sleep(0.1)");
    return { terminal: true, result: { recorded: true } };
  });
  await entered;
  const revoked = revokeOwnerSession(pool, principal);
  expect(await writer).toMatchObject({ kind: "result" });
  expect(await revoked).toBe("revoked");
  expect(await executeOwnerCommand(pool, principal, request, async () => {
    throw new Error("Revoked handler must be unreachable.");
  })).toEqual({ kind: "rejected", code: "AUTH_REQUIRED" });
});

test("enforces the cap under concurrent creates and rewrites a known legacy scenario atomically", async () => {
  const principal = await createPrincipal();
  const results = await Promise.all(Array.from({ length: 9 }, () => createWorkspace(pool, principal, createInput())));
  const successes = results.flatMap((result) =>
    result.kind === "result" && result.result.outcome === "applied" ? [result.result.projection] : []);
  expect(successes).toHaveLength(8);
  expect(results).toContainEqual({ kind: "result", result: { outcome: "validation_error", code: "WORKSPACE_LIMIT" } });
  const workspaceId = successes[0]?.workspace.id;
  if (!workspaceId) throw new Error("Missing workspace fixture.");
  await pool.query(
    "UPDATE scenarios SET state = jsonb_set(state, '{raw,requests}', '35'::jsonb) WHERE workspace_id = $1",
    [workspaceId],
  );
  const migrated = await canonicalizeLegacyScenario(pool, principal, workspaceId, randomUUID());
  expect(migrated).toMatchObject({ kind: "result", result: { outcome: "applied", revision: "2" } });
  expect(await readCanonicalEntity(pool, workspaceId, "scenario", workspaceId)).toMatchObject({
    revision: "2", state: { raw: { requests: "35" } },
  });
  expect((await pool.query("SELECT seq::text AS seq, revision::text AS revision FROM change_log WHERE owner_id = $1 AND seq = 81", [
    principal.userId,
  ])).rows).toEqual([{ seq: "81", revision: "2" }]);
});

test("blocks missing predecessors and fences replay grants by their original identity and epoch", async () => {
  const principal = await createPrincipal();
  const { workspace } = await createFixture(principal);
  const workspaceId = workspace.id;
  const epochRow = await pool.query<{ epoch: string }>(
    "SELECT epoch FROM user_sync_counters WHERE owner_id = $1", [principal.userId],
  );
  const epoch = epochRow.rows[0]?.epoch;
  if (!epoch) throw new Error("Owner epoch is unavailable.");
  const grant = {
    epoch, deviceId: randomUUID(), grantId: randomUUID(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const first = documentPatch(workspaceId, "1", "First draft");
  const second = { ...documentPatch(workspaceId, "2", "Dependent draft"), dependsOn: first.mutationId };
  expect(await patchWorkspace(pool, principal, second, grant)).toMatchObject({
    kind: "result", result: { outcome: "blocked_dependency" },
  });
  expect((await pool.query("SELECT 1 FROM sync_mutations WHERE owner_id = $1 AND mutation_id = $2", [
    principal.userId, second.mutationId,
  ])).rowCount).toBe(0);
  expect(await patchWorkspace(pool, principal, first, grant)).toMatchObject({
    kind: "result", result: { outcome: "applied", revision: "2" },
  });
  expect(await patchWorkspace(pool, principal, first, { ...grant, grantId: randomUUID() }))
    .toEqual({ kind: "rejected", code: "RESYNC_REQUIRED" });
  expect(await patchWorkspace(pool, principal, second, grant)).toMatchObject({
    kind: "result", result: { outcome: "applied", revision: "3" },
  });
  const third = documentPatch(workspaceId, "3", "Later draft");
  expect(await patchWorkspace(pool, principal, third, { ...grant, epoch: randomUUID() }))
    .toEqual({ kind: "rejected", code: "EPOCH_MISMATCH" });
  expect(await patchWorkspace(pool, principal, third, { ...grant, expiresAt: "2026-10-01T00:00:00.000Z" }))
    .toEqual({ kind: "rejected", code: "GRANT_EXPIRED_UNAPPLIED" });
});
