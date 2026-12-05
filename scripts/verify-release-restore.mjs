import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, closeSync, mkdtempSync, openSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const project = "relaydesk-m21-restore";
const home = "http://127.0.0.1:18122";
const deviceId = randomUUID();
const artifacts = mkdtempSync(join(tmpdir(), "relaydesk-m21-restore-"));
const archive = join(artifacts, "relaydesk.dump");
const networks = join(artifacts, "networks.compose.json");
const override = join(artifacts, "restore.compose.json");
const database = `relaydesk_restore_${randomUUID().replaceAll("-", "")}`;
const env = { ...process.env, RELAYDESK_PORT: "18122",
  RELAYDESK_APP_SUBNET: "10.88.241.0/24", RELAYDESK_INGRESS_IP: "10.88.241.10" };
let cookie;
let csrf;
let restoredApi = false;

function compose(args, { restored = restoredApi, ...options } = {}) {
  return execFileSync("docker", [
    "compose", "--project-name", project, "-f", "compose.yaml", "-f", networks, ...(restored ? ["-f", override] : []), ...args,
  ], { encoding: "utf8", env, ...options });
}

function postgres(args, options) {
  return compose(["exec", "-T", "postgres", ...args], options);
}

function sql(db, command) {
  return postgres(["psql", "-X", "-Atq", "-v", "ON_ERROR_STOP=1", "-U", "relaydesk", "-d", db, "-c", command]).trim();
}

async function http(path, { body, headers, ...options } = {}) {
  return fetch(`${home}/api/v1${path}`, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12_000), ...options,
    headers: { ...(cookie && { cookie }), ...(csrf && { "x-csrf-token": csrf }),
      ...(body !== undefined && { origin: home, "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function expectData(path, status, options) {
  const result = await http(path, options);
  const body = await result.json();
  assert.equal(result.status, status, `${path}: ${body.error?.code ?? result.status}`);
  return body.data ?? body.error;
}

const post = (path, body, status = 200, headers) => expectData(path, status, { method: "POST", body, headers });
const pull = (cursor, status = 200) => expectData(`/sync/pull${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, status,
  { headers: { "x-relaydesk-device-id": deviceId } });
const projection = (workspace) => expectData(`${workspace}/resume`, 200);
const push = (grant, mutation) => post("/sync/push", { deviceId, replayGrant: grant.replayGrant, mutations: [mutation] })
  .then(({ results }) => results[0].result);

function updateFrom(canonical, kind, payload, expectedRefs = []) {
  const entity = canonical.entities.find(({ entityType }) => entityType === kind);
  assert.ok(entity, `Fixture entity missing: ${kind}`);
  return { mutationId: randomUUID(), workspaceId: canonical.workspace.id, entityType: kind, entityId: entity.entityId,
    operation: "patch", baseValue: entity.state, baseRevision: entity.revision,
    baseWorkspaceRevision: canonical.workspace.revision, payload, ...(expectedRefs.length && { expectedRefs }) };
}

const refs = (entities) => entities.map(({ entityType, entityId, revision }) => ({ entityType, entityId, revision }));

async function reviewedWorkspace(workspace, grant) {
  async function edit(kind, payload, witnesses = []) {
    const { canonical } = await projection(workspace);
    const operational = canonical.entities.find(({ entityType }) => entityType === "operational");
    const expected = witnesses.map((kind) => canonical.entities.find(({ entityType, entityId }) =>
      entityType === kind && (kind !== "chart" || entityId === operational.state.selectedChartId)));
    assert.equal((await push(grant, updateFrom(canonical, kind, payload, refs(expected)))).outcome, "applied",
      `Fixture edit ${kind} ${payload.stage ?? ""}`);
  }
  await edit("context", { evidenceReviewed: true, observation: "Synthetic checkout data shows a retry spike." });
  await edit("scenario", { selectedOption: "rollback", assumptions: "Fixed request volume",
    raw: { requests: "5", currentRateBps: "1000", rollbackRateBps: "0", targetedMitigationRateBps: "3000" } });
  await edit("decision", { option: "rollback", recommendation: "Roll back", rationale: "Reduce failures", risks: "Monitor retries", reviewed: true });
  const witnesses = ["context"];
  for (const [stage, extra] of [["analyze", []], ["compare", ["operational", "chart"]], ["decide", ["scenario"]], ["review", ["decision"]]]) {
    witnesses.push(...extra);
    await edit("workflow", { stage }, witnesses);
  }
  const reviewed = await projection(workspace);
  return { actionId: randomUUID(), workspaceId: reviewed.canonical.workspace.id, epoch: reviewed.epoch,
    confirmed: true, expectedRefs: refs(reviewed.canonical.entities) };
}

const tables = [
  "schema_migrations", "workspaces", "workspace_members", "contexts", "documents", "chart_configs", "scenarios",
  "workflow_states", "decision_drafts", "operational_states", "user_sync_counters", "change_log", "sync_mutations",
  "retired_sync_mutations", "sync_conflicts", "action_receipts", "workspace_resume_activity",
];

function fingerprints(db) {
  const rows = sql(db, tables.map((table) => `SELECT '${table}', count(*),
    md5(coalesce(string_agg(value, chr(10) ORDER BY value COLLATE "C"), ''))
    FROM (SELECT to_jsonb(row)::text AS value FROM "${table}" AS row) AS encoded`).join(" UNION ALL "));
  return Object.fromEntries(rows.split("\n").map((row) => {
    const [table, count, digest] = row.split("|");
    return [table, { count: Number(count), digest }];
  }));
}

async function captureArchive() {
  const file = openSync(archive, "wx", 0o600);
  try {
    postgres(["pg_dump", "-U", "relaydesk", "-d", "relaydesk", "--format=custom"], { stdio: ["ignore", file, "inherit"] });
  } finally { closeSync(file); }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  return { path: archive, bytes: statSync(archive).size, sha256: hash.digest("hex") };
}

function restoreArchive() {
  postgres(["createdb", "-U", "relaydesk", database]);
  const file = openSync(archive, "r");
  try {
    postgres(["pg_restore", "-U", "relaydesk", "-d", database, "--exit-on-error", "--single-transaction"],
      { stdio: [file, "ignore", "inherit"] });
  } finally { closeSync(file); }
}

function adoptRestoredDatabase() {
  const configuration = JSON.parse(compose(["config", "--format", "json"]));
  const url = new URL(configuration.services.api.environment.DATABASE_URL);
  assert.equal(url.hostname, "postgres");
  url.pathname = `/${database}`;
  env.RELAYDESK_RESTORED_URL = url.toString();
  writeFileSync(override, JSON.stringify({ services: { api: { environment: { DATABASE_URL: "${RELAYDESK_RESTORED_URL:?required}" } } } }),
    { encoding: "utf8", mode: 0o600, flag: "wx" });
  compose(["stop", "--timeout", "10", "ingress", "api"]);
  restoredApi = true;
  // Force the API connection pool onto the restored database, then make ingress resolve the new target.
  compose(["up", "--detach", "--no-deps", "--force-recreate", "api"]);
  compose(["up", "--detach", "--no-deps", "--force-recreate", "ingress"]);
}

async function awaitReady() {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const response = await http("/health/ready").catch(() => undefined);
    if (response?.ok) return;
    await delay(250);
  }
  assert.fail("Restored production API did not become ready.");
}

writeFileSync(networks, JSON.stringify({ networks: {
  ingress: { ipam: { config: [{ subnet: "10.88.244.0/24" }] } },
  data: { ipam: { config: [{ subnet: "10.88.245.0/24" }] } },
} }), { encoding: "utf8", mode: 0o600, flag: "wx" });

try {
  compose(["config", "--quiet"]);
  for (const service of ["ingress", "api", "intelligence"]) compose(["build", service]);
  compose(["up", "--detach", "--wait", "--wait-timeout", "150", "ingress", "postgres", "redis", "intelligence"]);
  const challenge = await http("/auth/csrf");
  assert.equal(challenge.status, 200);
  cookie = challenge.headers.getSetCookie()[0].split(";")[0];
  csrf = (await challenge.json()).data.csrfToken;
  const signup = await http("/auth/register", { method: "POST", body: {
    email: `release-restore-${randomUUID()}@example.invalid`, password: randomUUID(),
  } });
  assert.equal(signup.status, 201);
  cookie = signup.headers.getSetCookie()[0].split(";")[0];
  csrf = (await expectData("/auth/csrf", 200)).csrfToken;
  const { user, sessionInstance } = await expectData("/auth/me", 200);
  assert.match(user.id, /^[a-f0-9-]{36}$/u);
  const session = { "x-relaydesk-expected-owner": user.id, "x-relaydesk-expected-session": sessionInstance };
  async function create(name) {
    const fixture = await post("/workspaces", { mutationId: randomUUID(), datasetVersion: 1, name,
      objective: "Synthetic release restore verification", rationale: "" }, 201);
    return { path: `/workspaces/${fixture.workspace.id}`, fixture };
  }
  const retained = await create("Receipt present at backup");
  const rolledBack = await create("Ambiguous action missing from backup");
  const conflicted = await create("Durable conflict in backup");
  const grant = await pull();
  const retainedAction = await reviewedWorkspace(retained.path, grant);
  const retainedReceipt = await post(`${retained.path}/submit`, retainedAction);
  assert.equal(retainedReceipt.status, "committed");
  const pendingAction = await reviewedWorkspace(rolledBack.path, grant);
  const conflictingBase = (await projection(conflicted.path)).canonical;
  const winner = updateFrom(conflictingBase, "document", { body: "Acknowledged synthetic draft before backup" });
  const loser = updateFrom(conflictingBase, "document", { body: "Competing synthetic draft before backup" });
  assert.equal((await push(grant, winner)).outcome, "applied");
  const conflict = await push(grant, loser);
  assert.equal(conflict.outcome, "conflict");
  const barrier = await pull();
  assert.ok(!barrier.hasMore);
  const expected = fingerprints("relaydesk");
  assert.ok(expected.action_receipts.count > 0 && expected.sync_conflicts.count > 0 && expected.sync_mutations.count > 0);
  const backup = await captureArchive();
  assert.ok(backup.bytes > 0);
  console.log(JSON.stringify({ backup }));

  // The original server commits after the backup. Treat the response body as lost and independently prove the server commit.
  const lost = await http(`${rolledBack.path}/submit`, { method: "POST", body: pendingAction });
  assert.equal(lost.status, 200);
  await lost.body.cancel();
  assert.equal((await expectData(`${rolledBack.path}/actions/${pendingAction.actionId}`, 200)).status, "committed");
  const oldBase = (await projection(conflicted.path)).canonical;
  const oldWrite = updateFrom(oldBase, "document", { body: "Old epoch must not overwrite restored data" });

  restoreArchive();
  assert.deepEqual(fingerprints(database), expected);
  console.log(JSON.stringify({ restoredDatabase: database, matchedTables: tables.length,
    rowCounts: Object.fromEntries(Object.entries(expected).map(([table, { count }]) => [table, count])) }));

  // Rotate every owner epoch before any API process receives the restored database connection string.
  const rotated = Number(sql(database, "WITH rotated AS (UPDATE user_sync_counters SET epoch = gen_random_uuid() RETURNING 1) SELECT count(*) FROM rotated"));
  assert.equal(rotated, expected.user_sync_counters.count);
  const epoch = sql(database, `SELECT epoch FROM user_sync_counters WHERE owner_id = '${user.id}'`);
  assert.match(epoch, /^[a-f0-9-]{36}$/u);
  assert.notEqual(epoch, grant.epoch);
  adoptRestoredDatabase();
  await awaitReady();
  csrf = (await expectData("/auth/csrf", 200, { headers: session })).csrfToken;

  assert.equal((await pull(barrier.nextCursor, 410)).code, "EPOCH_MISMATCH");
  assert.deepEqual(await push(grant, oldWrite), { outcome: "retryable", code: "EPOCH_MISMATCH" });
  assert.equal((await expectData(`${rolledBack.path}/actions/${pendingAction.actionId}`, 404)).code, "NOT_FOUND");
  assert.equal((await post(`${rolledBack.path}/submit`, pendingAction, 410)).code, "EPOCH_MISMATCH");
  assert.deepEqual(await post(`${retained.path}/submit`, retainedAction), retainedReceipt);
  assert.deepEqual(await expectData(`${retained.path}/actions/${retainedAction.actionId}`, 200), retainedReceipt);
  assert.equal(fingerprints(database).action_receipts.digest, expected.action_receipts.digest);
  assert.equal((await projection(rolledBack.path)).canonical.entities.find(({ entityType }) => entityType === "workflow").state.stage, "review");
  const restoredConflict = await expectData(`/sync/conflicts/${conflict.conflictId}`, 200);
  assert.equal(restoredConflict.status, "open");

  assert.equal((await post("/sync/rebootstrap", { deviceId }, 403)).code, "FORBIDDEN");
  const snapshot = await post("/sync/rebootstrap", { deviceId }, 200, session);
  assert.equal(snapshot.epoch, epoch);
  assert.equal(snapshot.highWater, sql(database, `SELECT last_seq FROM user_sync_counters WHERE owner_id = '${user.id}'`));
  assert.equal(snapshot.workspaces.filter(({ workspace }) => [retained.fixture.workspace.id, rolledBack.fixture.workspace.id,
    conflicted.fixture.workspace.id].includes(workspace.id)).length, 3);
  assert.equal((await pull(snapshot.nextCursor)).changes.length, 0);
  const current = snapshot.workspaces.find(({ workspace }) => workspace.id === rolledBack.fixture.workspace.id);
  const fresh = updateFrom(current, "document", { body: "Fresh work acknowledged after safe rebootstrap" });
  assert.equal((await push(snapshot, fresh)).outcome, "applied");
  const ordered = await pull(snapshot.nextCursor);
  assert.ok(ordered.changes.length > 0);
  ordered.changes.forEach((change, index) => assert.equal(BigInt(change.sequence), BigInt(snapshot.highWater) + BigInt(index + 1)));
  assert.ok(ordered.changes.some((change) => change.projection?.state?.body === fresh.payload.body));
  console.log(JSON.stringify({ epochRotationOwners: rotated, priorActionReceipt: "exact replay",
    missingActionReceipt: "404 and old seal fenced with 410", priorCursor: "410", priorGrant: "epoch mismatch",
    rebootstrapHighWater: snapshot.highWater, orderedFreshChanges: ordered.changes.length }));
  console.log("M21 isolated PostgreSQL backup, restore, epoch fencing, ambiguous action and rebootstrap passed.");
} finally {
  compose(["stop", "--timeout", "15"], { stdio: "inherit" });
}
