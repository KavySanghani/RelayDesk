import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const project = process.env.RELAYDESK_SERVICES_TEST_PROJECT;
assert.ok(project?.startsWith("relaydesk-") && project.endsWith("-check"));
const home = `http://127.0.0.1:${process.env.RELAYDESK_PORT}`;
const api = `${home}/api/v1`;
const password = `fixture-${randomUUID()}`;
const privateDraft = `synthetic private words ${randomUUID()}`;
let cookie;
let csrf;

function compose(...args) {
  return execFileSync("docker", ["compose", "--project-name", project, ...args], { encoding: "utf8" }).trim();
}

async function http(path, options = {}) {
  const { headers, body, ...rest } = options;
  return fetch(`${api}${path}`, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8_000), ...rest,
    headers: { ...(cookie && { cookie }), ...(body && { "content-type": "application/json", origin: home }),
      ...(csrf && { "x-csrf-token": csrf }), ...headers },
    body: body && JSON.stringify(body),
  });
}

async function data(path, expected = 200, options) {
  const result = await http(path, options);
  const payload = await result.json();
  assert.equal(result.status, expected, `${path}: ${payload.error?.code ?? result.status}`);
  return payload.data ?? payload;
}

async function until(test, ms = 12_000) {
  const deadline = performance.now() + ms;
  do {
    const result = await test();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (performance.now() < deadline);
  assert.fail("Condition did not converge before timeout.");
}

const challenge = await http("/auth/csrf");
cookie = challenge.headers.getSetCookie()[0].split(";")[0];
csrf = (await challenge.json()).data.csrfToken;
const registered = await http("/auth/register", {
  method: "POST", body: { email: `services-${randomUUID()}@example.invalid`, password },
});
assert.equal(registered.status, 201);
cookie = registered.headers.getSetCookie()[0].split(";")[0];
const { user } = await registered.json().then((value) => value.data);
csrf = (await data("/auth/csrf")).csrfToken;
const newWorkspace = () => ({ mutationId: randomUUID(), datasetVersion: 1, name: "Services drill", objective: privateDraft, rationale: "" });
const created = await data("/workspaces", 201, { method: "POST", body: newWorkspace() });
const workspace = `/workspaces/${created.workspace.id}`;
const scenario = created.entities.find(({ entityType }) => entityType === "scenario");
const deviceId = randomUUID();
const deviceHeaders = { "x-relaydesk-device-id": deviceId };
const grant = await data("/sync/pull", 200, { headers: deviceHeaders });
const pushBody = {
  deviceId, replayGrant: grant.replayGrant, mutations: [{
    workspaceId: created.workspace.id, entityId: scenario.entityId, entityType: "scenario", mutationId: randomUUID(),
    operation: "patch", baseRevision: scenario.revision, baseWorkspaceRevision: created.workspace.revision, baseValue: scenario.state,
    payload: { raw: { requests: "5", currentRateBps: "1000", rollbackRateBps: "0", targetedMitigationRateBps: "3000" } },
  }],
};
assert.equal((await data("/sync/push", 200, { method: "POST", body: pushBody })).results[0].result.outcome, "applied");
const enriched = await data(`${workspace}/enrichment`);
assert.equal(enriched.digest, "verified");
assert.equal(enriched.scenario, "verified");
assert.equal((await fetch(`${home}/internal/v1/recovery/digest`, { method: "POST" })).status, 404);
console.log("Verified real Node/Python digest and scenario parity, and private ingress denial.");

compose("pause", "intelligence");
try {
  const begin = performance.now();
  const fallback = await data(`${workspace}/enrichment`);
  assert.equal(fallback.digest, "fallback");
  assert.equal(fallback.scenario, "fallback");
  const ms = Math.round(performance.now() - begin);
  assert.ok(ms < 1_500, `Optional compute exceeded local fallback budget: ${ms} ms`);
  assert.equal((await data(`${workspace}/resume`)).manifest.workspaceId, created.workspace.id);
  assert.equal((await data("/health/ready")).optional.intelligence, "degraded");
  const submitted = await data("/workspaces", 201, { method: "POST", body: { ...newWorkspace(), name: "Optional service submission" } });
  const submissionPath = `/workspaces/${submitted.workspace.id}`;
  async function edit(entityType, payload, witnessed = []) {
    const { canonical } = await data(`${submissionPath}/resume`);
    const entity = canonical.entities.find((row) => row.entityType === entityType);
    const operational = canonical.entities.find((row) => row.entityType === "operational");
    const expectedRefs = witnessed.map((kind) => canonical.entities.find((row) => row.entityType === kind
      && (kind !== "chart" || row.entityId === operational.state.selectedChartId)))
      .map(({ entityType, entityId, revision }) => ({ entityType, entityId, revision }));
    const ack = await data("/sync/push", 200, { method: "POST", body: { ...pushBody, mutations: [{
      mutationId: randomUUID(), workspaceId: submitted.workspace.id, entityType, entityId: entity.entityId,
      operation: "patch", baseValue: entity.state, baseRevision: entity.revision, baseWorkspaceRevision: submitted.workspace.revision,
      payload, ...(witnessed.length && { expectedRefs }),
    }] } });
    assert.equal(ack.results[0].result.outcome, "applied", `review fixture ${entityType} ${payload.stage ?? ""}`);
  }
  await edit("context", { evidenceReviewed: true, observation: "The checkout sample shows failures." });
  await edit("scenario", { ...pushBody.mutations[0].payload, selectedOption: "rollback", assumptions: "Fixed request volume" });
  await edit("decision", { option: "rollback", recommendation: "Roll back", rationale: "Lower estimate", risks: "Monitor traffic", reviewed: true });
  const previous = ["context"];
  for (const [stage, added] of [["analyze", []], ["compare", ["operational", "chart"]], ["decide", ["scenario"]], ["review", ["decision"]]]) {
    previous.push(...added);
    await edit("workflow", { stage }, previous);
  }
  const reviewed = await data(`${submissionPath}/resume`);
  const receipt = await data(`${submissionPath}/submit`, 200, { method: "POST", body: {
    actionId: randomUUID(), workspaceId: submitted.workspace.id, epoch: reviewed.epoch, confirmed: true,
    expectedRefs: reviewed.canonical.entities.map(({ entityId, entityType, revision }) => ({ entityId, entityType, revision })),
  } });
  assert.equal(receipt.status, "committed");
  assert.equal(receipt.receipt.report.scenario.results.currentEstimatedFailures, 1);
  console.log(`Verified stalled FastAPI fallback in ${ms} ms with core resume, readiness, formula and submission available.`);
} finally {
  compose("unpause", "intelligence");
}

const login = () => http("/auth/login", { method: "POST", body: { email: `limited-fixture@example.invalid`, password } });
for (let attempt = 0; attempt < 10; attempt += 1) assert.equal((await login()).status, 401);
const limited = await login();
assert.equal(limited.status, 429);
assert.ok(Number(limited.headers.get("retry-after")) > 0);
const keys = compose("exec", "-T", "redis", "redis-cli", "--scan", "--pattern", "relaydesk:local:login*").split("\n").filter(Boolean);
assert.ok(keys.length > 0);
assert.ok(keys.every((key) => Number(compose("exec", "-T", "redis", "redis-cli", "PTTL", key)) > 0));
assert.ok(Number(compose("exec", "-T", "redis", "redis-cli", "PTTL", `relaydesk:local:owner:${user.id}`)) > 0);
for (const key of keys) compose("exec", "-T", "redis", "redis-cli", "PEXPIRE", key, "30");
await new Promise((resolve) => setTimeout(resolve, 75));
assert.equal((await login()).status, 401);
console.log("Verified real Redis login limit, Retry-After, owner counter and expiring counters.");

compose("stop", "--timeout", "8", "redis");
assert.equal((await data("/health/ready")).optional.redis, "degraded");
const next = structuredClone(pushBody);
const currentScenario = (await data(`${workspace}/resume`)).canonical.entities.find(({ entityType }) => entityType === "scenario");
next.mutations[0] = { ...next.mutations[0], mutationId: randomUUID(), baseRevision: currentScenario.revision,
  baseValue: currentScenario.state, payload: { assumptions: "Changed while Redis was down" } };
assert.equal((await data("/sync/push", 200, { method: "POST", body: next })).results[0].result.outcome, "applied");
let denied = false;
for (let attempt = 0; attempt < 11; attempt += 1) {
  const response = await login();
  if (response.status === 429) { denied = true; break; }
  assert.equal(response.status, 401);
}
assert.equal(denied, true);
console.log("Verified Redis outage keeps real PostgreSQL sync available and still bounds login attempts.");

compose("stop", "--timeout", "8", "postgres");
assert.equal((await http("/health/ready")).status, 503);
assert.equal((await http("/health/live")).status, 200);
const newCommand = newWorkspace();
assert.equal((await http("/workspaces", { method: "POST", body: newCommand })).status, 503);
compose("up", "--detach", "--wait", "postgres", "redis");
compose("restart", "api");
await until(async () => (await http("/health/ready").catch(() => null))?.status === 200, 25_000);
csrf = (await data("/auth/csrf")).csrfToken;
const result = await data("/workspaces", 201, { method: "POST", body: newCommand });
const repeated = await data("/workspaces", 200, { method: "POST", body: newCommand });
assert.equal(result.workspace.id, repeated.workspace.id);
const logs = compose("logs", "--no-color", "api", "intelligence");
for (const secret of [password, cookie, csrf, privateDraft]) assert.equal(logs.includes(secret), false);
assert.match(logs, /Optional services degraded/u);
console.log("Verified PostgreSQL outage has no write acknowledgement, API restart safely replays the original ID, and logs omit fixture secrets and draft text.");
