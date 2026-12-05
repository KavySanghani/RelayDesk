import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, request as forwardHttp } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  type ActionSubmission, type CanonicalEntity, committedActionSchema, type ConflictDetail, conflictDetailSchema,
  conflictListSchema, conflictResolutionAckSchema, evaluateWorkflowTransition,
  expectedOwnerHeader, expectedSessionHeader, limits, type PullResponse, type PushResponse, pushResponseSchema, rebootstrapResponseSchema,
  resumeResponseSchema, submissionRevisionVector, submittedReportSchema, successResponseSchema, type WorkspaceProjection,
} from "@relaydesk/contracts";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createPgPool, databaseUrl } from "../src/db/connection.js";
import { updateCanonicalEntity } from "../src/db/repository.js";
import { executeOwnerCommand } from "../src/domain/executor.js";
import { checkoutDatasetV1 } from "../src/domain/workspaces.js";
import { retainOwnerSyncHistory } from "../src/sync/retention.js";
import { replayGrantTtlMs } from "../src/sync/retention-policy.js";
import { createSyncTokens } from "../src/sync/tokens.js";

const database = databaseUrl();
if (!["relaydesk-m13-check", "relaydesk-m20-sync-check"].includes(process.env.RELAYDESK_DB_TEST_PROJECT ?? "") || new URL(database).hostname !== "postgres") {
  throw new Error("Run this suite in the isolated M13 project.");
}
const pool = createPgPool(database);
const signing = randomBytes(32).toString("hex");
const csrfKey = randomBytes(32).toString("hex");
const tokens = createSyncTokens(signing);
const browserOrigin = "http://127.0.0.1:18090";
const servers = [3101, 3102].map((port) => ({ port, base: `http://127.0.0.1:${port}/api/v1` }));
const children: ChildProcess[] = [];

beforeAll(async () => {
  for (const { port, base } of servers) {
    const node = spawn(process.execPath, [fileURLToPath(new URL("../dist/server.js", import.meta.url))], {
      env: {
        ...process.env, HOST: "127.0.0.1", PORT: String(port), AUTH_ORIGIN: browserOrigin,
        ALLOW_INSECURE_LOOPBACK: "true", AUTH_CSRF_SECRET: csrfKey, SYNC_SIGNING_SECRET: signing,
      },
      stdio: "ignore",
    });
    children.push(node);
    let ready = false;
    for (let attempt = 0; attempt < 60 && !ready; attempt += 1) {
      if (node.exitCode !== null) throw new Error("An isolated API process exited before readiness.");
      ready = (await fetch(`${base}/health/ready`, { signal: AbortSignal.timeout(500) }).catch(() => null))?.ok === true;
      if (!ready) await delay(100);
    }
    expect(ready).toBe(true);
  }
}, 20_000);

afterAll(async () => {
  await Promise.all(children.map((child) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  })));
  await pool.end();
});

class Owner {
  readonly device = randomUUID();
  readonly cookies = new Map<string, string>();
  id = "";
  sessionId = "";

  constructor(private readonly credentials = { email: `sync-${randomUUID()}@example.invalid`, password: randomUUID() }) {}

  async request(path: string, options: {
    base?: string; body?: unknown; csrf?: string; device?: string; headers?: Record<string, string>;
  } = {}) {
    const headers = new Headers({
      Origin: browserOrigin,
      Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      ...options.headers,
    });
    if (options.csrf) headers.set("X-CSRF-Token", options.csrf);
    if (options.device) headers.set("X-RelayDesk-Device-Id", options.device);
    if (options.body !== undefined) headers.set("Content-Type", "application/json");
    const response = await fetch((options.base ?? servers[0]?.base) + path, {
      headers, ...(options.body === undefined ? {} : { method: "POST", body: JSON.stringify(options.body) }),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.slice(0, cookie.indexOf(";"));
      const equals = pair.indexOf("=");
      this.cookies.set(pair.slice(0, equals), pair.slice(equals + 1));
    }
    return response;
  }

  async csrf() {
    return (await (await this.request("/auth/csrf")).json()).data.csrfToken as string;
  }

  async register() {
    const response = await this.request("/auth/register", {
      csrf: await this.csrf(), body: this.credentials,
    });
    expect(response.status).toBe(201);
    this.id = (await response.json()).data.user.id;
    this.sessionId = (await (await this.request("/auth/me")).json()).data.sessionInstance;
    return this;
  }

  async secondDevice() {
    const device = new Owner(this.credentials);
    const response = await device.request("/auth/login", { csrf: await device.csrf(), body: this.credentials });
    expect(response.status).toBe(200);
    const me = await (await device.request("/auth/me")).json();
    device.id = me.data.user.id;
    device.sessionId = me.data.sessionInstance;
    expect(device.id).toBe(this.id);
    expect(device.sessionId).not.toBe(this.sessionId);
    return device;
  }

  async workspace(base?: string) {
    const response = await this.request("/workspaces", {
      ...(base ? { base } : {}), csrf: await this.csrf(),
      body: { mutationId: randomUUID(), name: "Synthetic investigation", objective: "Investigate checkout", rationale: "", datasetVersion: 1 },
    });
    expect(response.status).toBe(201);
    return (await response.json()).data as WorkspaceProjection;
  }

  pull(query = "", base?: string) {
    return this.request(`/sync/pull${query}`, { device: this.device, ...(base ? { base } : {}) });
  }

  async push(grant: string, mutations: unknown[], base?: string) {
    return this.request("/sync/push", {
      csrf: await this.csrf(), body: { deviceId: this.device, replayGrant: grant, mutations }, ...(base ? { base } : {}),
    });
  }

  async rebootstrap(overrides?: Record<string, string>) {
    return this.request("/sync/rebootstrap", {
      csrf: await this.csrf(), body: { deviceId: this.device },
      headers: { [expectedOwnerHeader]: this.id, [expectedSessionHeader]: this.sessionId, ...overrides },
    });
  }
}

async function snapshot(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.text();
  const bytes = Buffer.byteLength(body);
  expect(bytes).toBeLessThanOrEqual(limits.rebootstrapBytes);
  return { data: rebootstrapResponseSchema.parse(JSON.parse(body).data), bytes };
}

async function page(owner: Owner, query = "", base?: string) {
  const response = await owner.pull(query, base);
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(Buffer.byteLength(body, "utf8") <= limits.pullBytes).toBe(true);
  return JSON.parse(body).data as PullResponse;
}

async function results(response: Response) {
  expect(response.status).toBe(200);
  return ((await response.json()).data as PushResponse).results.map(({ result }) => result);
}

function patch<Payload>(workspace: WorkspaceProjection, entity: CanonicalEntity, payload: Payload, baseRevision = entity.revision, mutationId = randomUUID()) {
  return {
    workspaceId: workspace.workspace.id, entityId: entity.entityId, entityType: entity.entityType,
    baseWorkspaceRevision: workspace.workspace.revision, baseRevision, mutationId, operation: "patch", payload,
  };
}

function entity<Kind extends CanonicalEntity["entityType"]>(
  workspace: WorkspaceProjection, kind: Kind,
): Extract<CanonicalEntity, { entityType: Kind }> {
  const value = workspace.entities.find(
    (row): row is Extract<CanonicalEntity, { entityType: Kind }> => row.entityType === kind,
  );
  if (!value) throw new Error("Workspace fixture entity is missing.");
  return value;
}

test("owner-authenticated push gates partial results, duplicate effects, chart merges and current ACL", async () => {
  const owner = await new Owner().register();
  const other = await new Owner().register();
  const workspace = await owner.workspace();
  const foreign = await other.workspace();
  const { replayGrant, nextCursor, epoch } = await page(owner);
  expect((await new Owner().pull()).status).toBe(401);
  expect((await other.pull(`?cursor=${nextCursor}`)).status).toBe(410);
  expect((await owner.request("/sync/pull")).status).toBe(422);
  expect((await owner.pull("?limit=101")).status).toBe(422);
  expect((await owner.request("/sync/push", { body: { deviceId: owner.device, replayGrant, mutations: [] } })).status).toBe(403);
  expect((await other.push(replayGrant, [patch(workspace, entity(workspace, "document"), { body: "foreign" })])).status).toBe(410);

  const draft = patch(workspace, entity(workspace, "document"), { body: "Durable baseline" });
  const blocked = { ...patch(workspace, entity(workspace, "document"), { body: "Blocked" }), dependsOn: randomUUID() };
  const forbidden = patch(foreign, entity(foreign, "document"), { body: "Foreign" });
  const mixed = await results(await owner.push(replayGrant, [draft, { forged: true }, blocked, forbidden]));
  expect(mixed.map(({ outcome }) => outcome)).toEqual(["applied", "validation_error", "blocked_dependency", "forbidden"]);

  const chart = entity(workspace, "chart");
  const title = patch(workspace, chart, { title: "Updated chart" });
  const competing = await Promise.all(servers.map(async ({ base }) => (await results(await owner.push(replayGrant, [title], base)))[0]));
  expect(competing.map((result) => result?.outcome).sort()).toEqual(["applied", "duplicate"]);
  const modified = await results(await owner.push(replayGrant, [{ ...title, payload: { title: "Changed replay" } }]));
  expect(modified[0]).toEqual({ outcome: "validation_error", code: "MUTATION_HASH_MISMATCH" });
  const disjoint = await results(await owner.push(replayGrant, [patch(workspace, chart, { color: "teal" })]));
  expect(disjoint[0]?.outcome).toBe("applied");
  const conflict = await results(await owner.push(replayGrant, [patch(workspace, chart, { title: "Competing title" })]));
  expect(conflict[0]?.outcome).toBe("conflict");

  const wrongDevice = await owner.request("/sync/push", {
    csrf: await owner.csrf(), body: { deviceId: randomUUID(), replayGrant, mutations: [title] },
  });
  expect(wrongDevice.status).toBe(410);
  const expired = tokens.issueReplayGrant({ ownerId: owner.id, deviceId: owner.device, epoch }, new Date(Date.now() - replayGrantTtlMs - 1_000));
  const rejected = await results(await owner.push(expired, [patch(workspace, chart, { title: "Expired grant" })]));
  expect(rejected[0]).toEqual({ outcome: "retryable", code: "GRANT_EXPIRED_UNAPPLIED" });
  expect((await results(await owner.push(expired, [forbidden])))[0]).toEqual({ outcome: "forbidden", code: "NOT_FOUND" });
  const futureGrant = tokens.issueReplayGrant({ ownerId: owner.id, deviceId: owner.device, epoch }, new Date(Date.now() + 60_000));
  const fromFuture = await results(await owner.push(futureGrant, [patch(workspace, chart, { title: "Future grant" })]));
  expect(fromFuture[0]).toEqual({ outcome: "retryable", code: "RESYNC_REQUIRED" });
  expect((await owner.push(replayGrant, Array.from({ length: 26 }, () => title))).status).toBe(422);
  const oversized = patch(workspace, entity(workspace, "document"), { body: "x".repeat(limits.pushBytes) });
  expect((await owner.push(replayGrant, [oversized])).status).toBe(413);
}, 20_000);

test("two API processes allocate contiguous committed sequences and pull whole bounded groups", async () => {
  const owner = await new Owner().register();
  const workspaces = await Promise.all([owner.workspace(servers[0]?.base), owner.workspace(servers[1]?.base), owner.workspace()]);
  expect((await owner.pull("?limit=9")).status).toBe(422);
  const first = await page(owner, "?limit=15");
  expect(first.changes).toHaveLength(10);
  expect(first.hasMore).toBe(true);
  const second = await page(owner, `?cursor=${first.nextCursor}&limit=15`, servers[1]?.base);
  expect(second.changes).toHaveLength(10);
  const third = await page(owner, `?cursor=${second.nextCursor}&limit=15`);
  expect(third.changes).toHaveLength(10);
  expect(third.hasMore).toBe(false);
  expect([...first.changes, ...second.changes, ...third.changes].map(({ sequence }) => Number(sequence)))
    .toEqual(Array.from({ length: 30 }, (_, i) => i + 1));

  const future = tokens.issueCursor({ ownerId: owner.id, epoch: third.epoch, sequence: "31" });
  const inside = tokens.issueCursor({ ownerId: owner.id, epoch: third.epoch, sequence: "5" });
  const old = tokens.issueCursor({ ownerId: owner.id, epoch: third.epoch, sequence: "0" }, new Date(Date.now() - 8 * 86_400_000));
  const badSignature = third.nextCursor.replace(/.$/, third.nextCursor.endsWith("A") ? "B" : "A");
  for (const cursor of [future, inside, old, badSignature]) {
    expect((await owner.pull(`?cursor=${cursor}`)).status).toBe(410);
  }

  const workspace = workspaces[0];
  if (!workspace) throw new Error("Workspace for byte bound test is missing.");
  const document = entity(workspace, "document");
  const initialRevision = Number(document.revision);
  for (let start = 0; start < 35; start += 8) {
    const mutations = Array.from({ length: Math.min(8, 35 - start) }, (_, i) => {
      const index = start + i;
      return patch(workspace, document, { body: index + "x".repeat(16_000) }, String(initialRevision + index));
    });
    const processed = await results(await owner.push(third.replayGrant, mutations));
    expect(processed.every(({ outcome }) => outcome === "applied")).toBe(true);
  }
  const large = await page(owner, `?cursor=${third.nextCursor}`);
  expect(large.hasMore).toBe(true);
  const remaining = await page(owner, `?cursor=${large.nextCursor}`);
  expect(remaining.hasMore).toBe(false);
  expect([...large.changes, ...remaining.changes].map(({ sequence }) => Number(sequence)))
    .toEqual(Array.from({ length: 35 }, (_, i) => i + 31));
  for (let start = 0; start < 101; start += limits.pushItems) {
    const mutations = Array.from({ length: Math.min(limits.pushItems, 101 - start) }, (_, i) => {
      const index = start + i;
      return patch(workspace, document, { body: `Small committed draft ${index}` }, String(initialRevision + 35 + index));
    });
    expect((await results(await owner.push(remaining.replayGrant, mutations))).every(({ outcome }) => outcome === "applied")).toBe(true);
  }
  const capped = await page(owner, `?cursor=${remaining.nextCursor}`);
  expect(capped.changes).toHaveLength(100);
  expect(capped.hasMore).toBe(true);
  const final = await page(owner, `?cursor=${capped.nextCursor}`);
  expect(final.changes).toHaveLength(1);
  expect(final.hasMore).toBe(false);
}, 25_000);

async function loseResponseAfterCommit(send: (base: string) => Promise<Response>) {
  const proxy = createServer((incoming, outgoing) => {
    const upstream = forwardHttp(`http://127.0.0.1:${servers[0]?.port}${incoming.url}`, {
      method: incoming.method, headers: incoming.headers,
    }, (committed) => {
      committed.resume();
      committed.once("end", () => outgoing.destroy());
    });
    upstream.once("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Local fault proxy failed.");
    await expect(send(`http://127.0.0.1:${address.port}/api/v1`)).rejects.toThrow();
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
}

async function failCommit(
  table: "sync_mutations" | "action_receipts", id: string, verifyFailure: () => Promise<void>,
) {
  const trigger = `test_${randomUUID().replaceAll("-", "")}`;
  const column = table === "sync_mutations" ? "mutation_id" : "action_id";
  await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'Synthetic deferred commit failure'; END; $$`);
  try {
    await pool.query(`CREATE CONSTRAINT TRIGGER ${trigger} AFTER INSERT ON ${table}
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (NEW.${column} = '${id}'::uuid) EXECUTE FUNCTION ${trigger}()`);
    await verifyFailure();
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
    await pool.query(`DROP FUNCTION ${trigger}()`);
  }
}

test("a lost HTTP response replays once and a failed PostgreSQL commit emits no ACK", async () => {
  const owner = await new Owner().register();
  const workspace = await owner.workspace();
  const { replayGrant } = await page(owner);
  const document = entity(workspace, "document");
  const draft = patch(workspace, document, { body: "Response lost after commit" });
  await loseResponseAfterCommit((base) => owner.push(replayGrant, [draft], base));
  const duplicate = await results(await owner.push(replayGrant, [draft], servers[1]?.base));
  expect(duplicate[0]?.outcome).toBe("duplicate");

  const doomed = patch(workspace, document, { body: "Must roll back at commit" }, String(BigInt(document.revision) + 1n));
  const before = await page(owner);
  await failCommit("sync_mutations", doomed.mutationId, async () => {
    const failed = await results(await owner.push(replayGrant, [doomed]));
    expect(failed[0]).toEqual({ outcome: "retryable", code: "UNAVAILABLE" });
    expect((await page(owner, `?cursor=${before.nextCursor}`)).changes).toEqual([]);
    const rows = await pool.query("SELECT 1 FROM sync_mutations WHERE owner_id = $1 AND mutation_id = $2", [owner.id, doomed.mutationId]);
    expect(rows.rowCount).toBe(0);
  });
  expect((await results(await owner.push(replayGrant, [doomed])))[0]?.outcome).toBe("applied");
}, 20_000);

test("a full reconnect batch commits only its valid chain and replays an ambiguous response in order", async () => {
  const owner = await new Owner().register();
  const workspace = await owner.workspace();
  const document = entity(workspace, "document");
  const { replayGrant, nextCursor } = await page(owner);
  const committed = Array.from({ length: 9 }, (_, index) =>
    patch(workspace, document, { body: `Queued note ${index + 1}` }, String(BigInt(document.revision) + BigInt(index))));
  const batch = committed.flatMap((entry, index) => {
    const predecessor = committed[index - 1];
    const valid = predecessor ? { ...entry, dependsOn: predecessor.mutationId } : entry;
    if (index === committed.length - 1) return [{ mutation: valid, outcome: "duplicate" }];
    const invalid = patch(workspace, document, { body: 42 });
    return [
      { mutation: valid, outcome: "duplicate" },
      { mutation: invalid, outcome: "validation_error" },
      { mutation: { ...patch(workspace, document, { body: "Wait for an invalid predecessor" }),
        dependsOn: invalid.mutationId }, outcome: "blocked_dependency" },
    ];
  });
  const mutations = batch.map(({ mutation }) => mutation);
  expect(mutations).toHaveLength(limits.pushItems);
  await loseResponseAfterCommit((base) => owner.push(replayGrant, mutations, base));

  const receipts = await pool.query<{ mutation_id: string; terminal_result: unknown }>(
    `SELECT mutation_id, terminal_result FROM sync_mutations WHERE owner_id = $1 AND mutation_id = ANY($2::uuid[])`,
    [owner.id, mutations.map(({ mutationId }) => mutationId)],
  );
  const byId = new Map(receipts.rows.map(({ mutation_id, terminal_result }) => [mutation_id, terminal_result]));
  expect([...byId.keys()].sort()).toEqual(committed.map(({ mutationId }) => mutationId).sort());
  for (const entry of committed) expect(byId.get(entry.mutationId)).toMatchObject({ outcome: "applied" });

  const pulled = await page(owner, `?cursor=${nextCursor}`);
  const documentChanges = pulled.changes.filter((change) => change.operation === "upsert" && change.entityType === "document");
  expect(documentChanges.map(({ revision }) => revision)).toEqual(committed.map(({ baseRevision }) =>
    String(BigInt(baseRevision) + 1n)));
  const first = pulled.changes[0];
  const latest = committed.at(-1);
  if (!first || !latest) throw new Error("The committed chain and its change stream must be present.");
  expect(pulled.changes.map(({ sequence }) => BigInt(sequence))).toEqual(pulled.changes.map((_, index) =>
    BigInt(first.sequence) + BigInt(index)));
  const stored = await pool.query("SELECT state ->> 'body' AS body, revision FROM documents WHERE workspace_id = $1",
    [workspace.workspace.id]);
  expect(stored.rows).toEqual([{ body: latest.payload.body, revision: String(BigInt(latest.baseRevision) + 1n) }]);

  const retry = await owner.push(replayGrant, mutations, servers[1]?.base);
  expect(retry.status).toBe(200);
  const replayed = pushResponseSchema.parse((await retry.json()).data).results;
  expect(replayed).toEqual(batch.map(({ mutation, outcome }) => {
    if (outcome === "duplicate") return { mutationId: mutation.mutationId,
      result: { outcome, original: byId.get(mutation.mutationId) } };
    if (outcome === "blocked_dependency") return { mutationId: mutation.mutationId,
      result: { outcome, dependsOn: "dependsOn" in mutation ? mutation.dependsOn : undefined } };
    return { mutationId: mutation.mutationId, result: { outcome, code: "VALIDATION_ERROR" } };
  }));
  expect((await page(owner, `?cursor=${pulled.nextCursor}`)).changes).toEqual([]);
}, 20_000);

test("an expired grant retrieves its exact receipt and a renewed grant cannot reuse a retired identity", async () => {
  const owner = await new Owner().register();
  const workspace = await owner.workspace();
  const { epoch, replayGrant: renewed, nextCursor } = await page(owner);
  const document = entity(workspace, "document");
  const original = tokens.issueReplayGrant({ ownerId: owner.id, deviceId: owner.device, epoch },
    new Date(Date.now() - replayGrantTtlMs + 3_000));
  const mutation = patch(workspace, document, { body: "Retire this test receipt" });
  expect((await results(await owner.push(original, [mutation])))[0]?.outcome).toBe("applied");
  await delay(3_100);
  expect((await results(await owner.push(original, [mutation])))[0]?.outcome).toBe("duplicate");
  expect((await results(await owner.push(renewed, [mutation])))[0]).toEqual({ outcome: "retryable", code: "RESYNC_REQUIRED" });
  await pool.query("UPDATE sync_mutations SET committed_at = now() - interval '40 days' WHERE owner_id = $1 AND mutation_id = $2",
    [owner.id, mutation.mutationId]);
  expect((await retainOwnerSyncHistory(pool, owner.id, { apply: true }))?.mutations).toBe(1);
  expect((await results(await owner.push(original, [mutation])))[0]).toEqual({ outcome: "retryable", code: "RESYNC_REQUIRED" });
  expect((await results(await owner.push(renewed, [mutation])))[0]).toEqual({ outcome: "retryable", code: "RESYNC_REQUIRED" });
  const currentRevision = String(BigInt(document.revision) + 1n);
  const changed = { ...mutation, baseRevision: currentRevision, payload: { body: "Try a new effect under the original ID" } };
  expect((await results(await owner.push(renewed, [changed])))[0]).toEqual({ outcome: "retryable", code: "RESYNC_REQUIRED" });
  expect((await page(owner, `?cursor=${nextCursor}`)).changes).toHaveLength(1);
}, 20_000);

test("has one immutable report after lost submit acknowledgement and fences receipt/report access", async () => {
  const owner = await new Owner().register();
  const reviewer = await new Owner().register();
  const initial = await owner.workspace();
  const workspaceId = initial.workspace.id;
  const path = `/workspaces/${workspaceId}`;
  const { replayGrant, epoch } = await page(owner);
  const seal: ActionSubmission = {
    actionId: randomUUID(), workspaceId, confirmed: true, epoch, expectedRefs: submissionRevisionVector(initial),
  };
  const submit = async (body: unknown = seal, account = owner, base?: string) =>
    account.request(`${path}/submit`, { body, csrf: await account.csrf(), ...(base ? { base } : {}) });
  const receiptPath = `${path}/actions/${seal.actionId}`;
  expect((await owner.request(receiptPath)).status).toBe(404);
  expect((await owner.request(`${path}/submit`, { body: seal })).status).toBe(403);
  expect((await submit({ ...seal, ownerId: owner.id })).status).toBe(422);
  expect((await submit()).status).toBe(422);
  expect((await submit({ ...seal, epoch: randomUUID() })).status).toBe(410);
  expect((await submit(seal, reviewer)).status).toBe(404);

  const literalNotes = '<img src=x onerror="alert(1)">\nSynthetic response summary';
  expect(await results(await owner.push(replayGrant, [
    patch(initial, entity(initial, "context"), { evidenceReviewed: true, observation: "Checkout failures increased" }),
    patch(initial, entity(initial, "document"), { body: literalNotes }),
    patch(initial, entity(initial, "operational"), { documentSelection: { start: 2, end: 7, direction: "forward" } }),
    patch(initial, entity(initial, "scenario"), {
      raw: { requests: "24000", currentRateBps: "840", rollbackRateBps: "200", targetedMitigationRateBps: "450" },
      selectedOption: "rollback", assumptions: "Use the modeled incident slice",
    }),
    patch(initial, entity(initial, "decision"), {
      option: "rollback", recommendation: "Prefer rollback", rationale: "Fewer failures", risks: "Reintroduction risk",
      reviewed: true,
    }),
  ]))).toEqual(Array.from({ length: 5 }, () => expect.objectContaining({ outcome: "applied" })));
  const readWorkspace = async () => (await (await owner.request(path)).json()).data as WorkspaceProjection;
  for (const stage of ["analyze", "compare", "decide", "review"]) {
    const current = await readWorkspace();
    const { requiredRefs } = evaluateWorkflowTransition(current, checkoutDatasetV1, stage);
    const transition = { ...patch(current, entity(current, "workflow"), { stage }), expectedRefs: requiredRefs };
    expect(await results(await owner.push(replayGrant, [transition]))).toEqual([expect.objectContaining({ outcome: "applied" })]);
  }
  const reviewed = await readWorkspace();
  seal.expectedRefs = submissionRevisionVector(reviewed);
  expect((await submit({ ...seal, expectedRefs: seal.expectedRefs.slice(1) })).status).toBe(409);
  expect((await submit({
    ...seal,
    expectedRefs: seal.expectedRefs.map((ref, index) => index === 0 ? { ...ref, revision: "2" } : ref),
  })).status).toBe(409);

  const before = await page(owner);
  await failCommit("action_receipts", seal.actionId, async () => {
    expect((await submit()).status).toBe(503);
    expect((await owner.request(receiptPath)).status).toBe(404);
    expect((await page(owner, `?cursor=${before.nextCursor}`)).changes).toEqual([]);
    expect(entity(await readWorkspace(), "workflow")).toEqual(entity(reviewed, "workflow"));
  });
  const csrf = await owner.csrf();
  await loseResponseAfterCommit((base) => owner.request(`${path}/submit`, { body: seal, csrf, base }));
  const fresh = await owner.secondDevice();
  const secondServer = servers[1];
  if (!secondServer) throw new Error("Second API process missing.");
  const lookup = await fresh.request(receiptPath, { base: secondServer.base });
  expect(lookup.status).toBe(200);
  expect(lookup.headers.get("cache-control")).toBe("no-store");
  const committed = successResponseSchema(committedActionSchema).parse(await lookup.json()).data;
  expect(committed.receipt).toMatchObject({
    actionId: seal.actionId, authorId: owner.id, expectedRefs: seal.expectedRefs, report: {
      document: { body: literalNotes },
      scenario: { results: { currentEstimatedFailures: 2016, rollback: { avoidedFailures: 1536 } } },
    },
  });
  const pull = await page(owner, `?cursor=${before.nextCursor}`);
  expect(pull.changes).toMatchObject([
    { operation: "upsert", entityType: "workflow", projection: { state: { stage: "submitted" } } },
    { operation: "actionCommitted", actionId: seal.actionId },
  ]);
  const resume = successResponseSchema(resumeResponseSchema).parse(await (await fresh.request(`${path}/resume`)).json());
  expect(resume.data.manifest).toMatchObject({ lastMeaningfulAction: "report_submitted" });
  const reportPath = `/app/w/${workspaceId}/report`;
  for (const changed of [{ ...seal, actionId: randomUUID() }, { ...seal, epoch: randomUUID() }]) {
    const result = await submit(changed, fresh);
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ error: { code: "ACTION_CONFLICT", details: { reportPath } } });
  }
  const secondWorkspace = await fresh.workspace();
  const reusedId = await fresh.request(`/workspaces/${secondWorkspace.workspace.id}/submit`, {
    csrf: await fresh.csrf(),
    body: {
      ...seal, workspaceId: secondWorkspace.workspace.id, expectedRefs: submissionRevisionVector(secondWorkspace),
    },
  });
  expect(reusedId.status).toBe(409);
  expect(await reusedId.json()).toMatchObject({ error: { code: "ACTION_CONFLICT", details: { reportPath } } });
  expect((await submit(seal, fresh)).status).toBe(200);
  const submitted = await readWorkspace();
  expect(await results(await owner.push(replayGrant, [patch(submitted, entity(submitted, "workflow"), { stage: "review" })])))
    .toEqual([expect.objectContaining({ outcome: "validation_error" })]);
  expect(await results(await owner.push(replayGrant, [patch(submitted, entity(submitted, "document"), { body: "New draft" })])))
    .toEqual([expect.objectContaining({ outcome: "applied" })]);

  expect((await reviewer.request(`${path}/report`)).status).toBe(404);
  await pool.query("INSERT INTO workspace_members (workspace_id, reviewer_id) VALUES ($1, $2)", [workspaceId, reviewer.id]);
  expect((await reviewer.request(receiptPath)).status).toBe(404);
  expect((await submit(seal, reviewer)).status).toBe(404);
  const authorized = await reviewer.request(`${path}/report`);
  expect(authorized.status).toBe(200);
  expect(authorized.headers.get("cache-control")).toBe("no-store");
  const shared = successResponseSchema(submittedReportSchema).parse(await authorized.json()).data;
  expect(shared.report.document.body).toBe(literalNotes);
  expect(shared.report.evidence).not.toHaveProperty("documentSelection");
  await pool.query("DELETE FROM workspace_members WHERE workspace_id = $1 AND reviewer_id = $2", [workspaceId, reviewer.id]);
  expect((await reviewer.request(`${path}/report`)).status).toBe(404);

  await pool.query("UPDATE user_sync_counters SET epoch = $2 WHERE owner_id = $1", [owner.id, randomUUID()]);
  const replayed = await submit(seal, fresh, secondServer.base);
  expect(replayed.status).toBe(200);
  expect(successResponseSchema(committedActionSchema).parse(await replayed.json()).data).toEqual(committed);
  expect((await pool.query("SELECT 1 FROM action_receipts WHERE workspace_id = $1", [workspaceId])).rowCount).toBe(1);
  expect((await pool.query("SELECT 1 FROM change_log WHERE workspace_id = $1 AND entity_type = 'action'", [workspaceId])).rowCount).toBe(1);
  await expect(pool.query("UPDATE action_receipts SET report = '{}'::jsonb WHERE workspace_id = $1", [workspaceId]))
    .rejects.toMatchObject({ code: "55000" });
  await pool.query(`UPDATE auth_sessions SET revoked_at = now() WHERE id = $1`, [fresh.sessionId]);
  expect((await fresh.request(receiptPath)).status).toBe(401);
}, 25_000);

test("rebootstrap returns only the exact session's owned active and archived workspaces within the response cap", async () => {
  const owner = await new Owner().register();
  const other = await new Owner().register();
  const foreign = await other.workspace();
  const workspaces = [];
  for (let i = 0; i < limits.ownedWorkspaces; i += 1) workspaces.push(await owner.workspace());
  const archived = workspaces[0];
  if (!archived) throw new Error("Missing archive fixture.");
  const { replayGrant } = await page(owner);
  const body = "é".repeat(8_192);
  for (const item of workspaces) {
    expect((await results(await owner.push(replayGrant, [patch(item, entity(item, "document"), { body })])))[0])
      .toMatchObject({ outcome: "applied" });
  }
  expect((await owner.request(`/workspaces/${archived.workspace.id}/archive`, {
    csrf: await owner.csrf(), body: { mutationId: randomUUID(), baseRevision: archived.workspace.revision, confirmed: true },
  })).status).toBe(200);
  await pool.query("INSERT INTO workspace_members (workspace_id, reviewer_id) VALUES ($1, $2)", [foreign.workspace.id, owner.id]);
  await pool.query("UPDATE workspaces SET dataset_version = 2 WHERE id = $1", [archived.workspace.id]);

  expect((await new Owner().request("/sync/rebootstrap", { body: { deviceId: owner.device } })).status).toBe(401);
  expect((await owner.request("/sync/rebootstrap", { body: { deviceId: owner.device } })).status).toBe(403);
  expect((await owner.request("/sync/rebootstrap", { csrf: await owner.csrf(), body: { deviceId: owner.device } })).status).toBe(403);
  expect((await owner.rebootstrap({ Origin: "http://127.0.0.1:18091" })).status).toBe(403);
  expect((await owner.rebootstrap({ [expectedOwnerHeader]: other.id })).status).toBe(403);
  expect((await owner.rebootstrap({ [expectedSessionHeader]: other.sessionId })).status).toBe(403);
  const { data, bytes } = await snapshot(await owner.rebootstrap());
  expect(bytes).toBeGreaterThan(limits.workspaceBytes);
  expect(data.workspaces.map(({ workspace }) => workspace.id).sort()).toEqual(workspaces.map(({ workspace }) => workspace.id).sort());
  expect(data.workspaces.find(({ workspace }) => workspace.id === archived.workspace.id)?.workspace)
    .toMatchObject({ status: "archived", datasetVersion: 2 });
  expect((await owner.request("/datasets/2")).status).toBe(404);
  expect(data.workspaces.map((item) => entity(item, "document").state.body)).toEqual(workspaces.map(() => body));
  expect(data.workspaces.every((item) => item.entities.length === 9)).toBe(true);
  expect(tokens.verifyCursor(data.nextCursor, owner.id)).toEqual({ sequence: data.highWater, epoch: data.epoch });
  expect(tokens.verifyReplayGrant(data.replayGrant, owner.id, owner.device)?.epoch).toBe(data.epoch);
  expect((await page(owner, `?cursor=${data.nextCursor}`)).changes).toEqual([]);

  await pool.query("INSERT INTO workspaces (owner_id, name, dataset_version) VALUES ($1, 'Synthetic overflow', 1)", [owner.id]);
  const overflow = await owner.rebootstrap();
  expect(overflow.status).toBe(413);
  expect((await overflow.json()).error.code).toBe("PAYLOAD_TOO_LARGE");
}, 20_000);

test("commands reject excess serialized workspace bytes before commit and snapshot rejects an oversized stored projection", async () => {
  const owner = await new Owner().register();
  const workspace = await owner.workspace();
  const { replayGrant } = await page(owner);
  // Each field is valid and the raw document fits 16 KiB. JSON escapes each
  // control character into six bytes in the actual uncompressed response.
  const control = String.fromCharCode(1);
  expect(await results(await owner.push(replayGrant, [
    patch(workspace, entity(workspace, "document"), { body: control.repeat(16 * 1024) }),
    patch(workspace, entity(workspace, "context"), {
      objective: control.repeat(300), rationale: control.repeat(1_000), observation: control.repeat(2_000),
      hypothesis: control.repeat(1_000), nextAction: control.repeat(300),
    }),
  ]))).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  const decision = entity(workspace, "decision");
  const payload = { recommendation: control.repeat(1_000), rationale: control.repeat(2_000), risks: control.repeat(1_000) };
  const before = await snapshot(await owner.rebootstrap());
  expect(before.bytes).toBeGreaterThan(125_000);
  expect((await results(await owner.push(replayGrant, [patch(workspace, decision, payload)])))[0])
    .toEqual({ outcome: "validation_error", code: "VALIDATION_ERROR" });
  const after = await snapshot(await owner.rebootstrap());
  expect(after.data.highWater).toBe(before.data.highWater);
  expect(after.data.workspaces[0]?.entities.find(({ entityType }) => entityType === "decision")).toEqual(decision);
  await pool.query("UPDATE decision_drafts SET state = state || $2::jsonb WHERE workspace_id = $1", [
    workspace.workspace.id, JSON.stringify(payload),
  ]);
  const oversized = await owner.rebootstrap();
  expect(oversized.status).toBe(413);
  expect((await oversized.json()).error.code).toBe("PAYLOAD_TOO_LARGE");
}, 20_000);

async function commitDocumentDuringSnapshot(
  owner: Owner, workspace: WorkspaceProjection, read: () => Promise<Response>,
) {
  const workspaceId = workspace.workspace.id;
  const document = entity(workspace, "document");
  let ready!: () => void;
  let commit!: () => void;
  const acquired = new Promise<void>((resolve) => { ready = resolve; });
  const release = new Promise<void>((resolve) => { commit = resolve; });
  const writer = executeOwnerCommand(pool, { userId: owner.id, sessionId: owner.sessionId }, {
    workspaceId, mutationId: randomUUID(), hash: createHash("sha256").update(randomUUID()).digest("hex"),
  }, async ({ client, appendChanges }) => {
    await client.query("LOCK TABLE documents IN ACCESS EXCLUSIVE MODE");
    ready();
    await release;
    const revised = await updateCanonicalEntity(client, {
      ...document, revision: "2", state: { ...document.state, body: "Committed after snapshot high-water" },
    }, document.revision);
    const changes = await appendChanges(workspaceId, [{
      operation: "upsert", entityType: "document", entityId: revised.entityId,
      revision: revised.revision, projection: revised,
    }], "document_updated");
    return { terminal: true, result: { outcome: "applied", changes } };
  });
  await Promise.race([acquired, writer.then(() => { throw new Error("Writer exited before acquiring the test lock."); })]);
  const inFlight = read();
  try {
    let blocked = false;
    for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
      const lock = await pool.query("SELECT 1 FROM pg_locks WHERE relation = 'documents'::regclass AND NOT granted");
      blocked = lock.rowCount === 1;
      if (!blocked) await delay(10);
    }
    expect(blocked).toBe(true);
  } finally {
    commit();
  }
  expect((await writer).kind).toBe("result");
  return inFlight;
}

test("snapshot rows stay at the captured highWater while a locked transaction commits a newer canonical row", async () => {
  const owner = await new Owner().register();
  const workspace = await owner.workspace();
  const document = entity(workspace, "document");
  const { data } = await snapshot(await commitDocumentDuringSnapshot(owner, workspace, () => owner.rebootstrap()));
  expect(data.highWater).toBe("10");
  expect(data.workspaces[0]?.entities.find(({ entityType }) => entityType === "document")).toEqual(document);
  const tail = await page(owner, `?cursor=${data.nextCursor}`);
  expect(tail.changes).toEqual([expect.objectContaining({
    sequence: "11", revision: "2", operation: "upsert",
    projection: expect.objectContaining({ state: { body: "Committed after snapshot high-water", format: "plain-text" } }),
  })]);
}, 20_000);

const resumeResult = successResponseSchema(resumeResponseSchema);

async function readResume(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return resumeResult.parse(await response.json()).data;
}

test("resume returns a consistent manifest during a concurrent write without consuming the owner's pull cursor", async () => {
  const owner = await new Owner().register();
  const workspace = await owner.workspace();
  const otherDevice = await owner.secondDevice();
  const path = `/workspaces/${workspace.workspace.id}/resume`;
  const initial = await page(otherDevice);
  const response = await commitDocumentDuringSnapshot(owner, workspace, () => otherDevice.request(path));
  const original = await readResume(response);
  expect(original).toMatchObject({
    role: "owner",
    epoch: initial.epoch,
    manifest: {
      highWater: tokens.verifyCursor(initial.nextCursor, owner.id)?.sequence,
      source: "server",
      workspaceId: workspace.workspace.id,
      dataset: { id: "checkout-demo", version: 1 },
      refs: { context: "1", document: "1", workflow: "1", scenario: "1", decision: "1", operational: "1" },
      route: entity(workspace, "operational").state.route,
      selectedChartId: entity(workspace, "operational").state.selectedChartId,
      stage: "collect",
      formulaVersion: 1,
      lastMeaningfulAction: "workspace_created",
      lastMeaningfulActionSource: { entityType: "workspace", entityId: workspace.workspace.id, revision: "1" },
      nextAction: "Mark the sample evidence as reviewed",
      receiptId: null,
    },
  });
  expect(original.manifest.chartRefs).toEqual(workspace.entities
    .filter(({ entityType }) => entityType === "chart")
    .map(({ entityId, revision }) => ({ id: entityId, revision }))
    .sort((a, b) => a.id.localeCompare(b.id)));
  expect(entity(original.canonical, "document")).toEqual(entity(workspace, "document"));

  const newer = await readResume(await otherDevice.request(path));
  expect(newer.epoch).toBe(original.epoch);
  expect(newer.manifest.highWater).toBe("11");
  expect(newer.manifest.refs.document).toBe("2");
  expect(newer.manifest).toMatchObject({
    lastMeaningfulAction: "document_updated",
    lastMeaningfulActionSource: { entityType: "document", entityId: workspace.workspace.id, revision: "2" },
  });
  expect(entity(newer.canonical, "document").state.body).toBe("Committed after snapshot high-water");
  const tail = await page(otherDevice, `?cursor=${initial.nextCursor}`);
  expect(tail.changes).toEqual([expect.objectContaining({
    sequence: newer.manifest.highWater, revision: newer.manifest.refs.document, entityType: "document",
  })]);
  expect((await page(otherDevice, `?cursor=${tail.nextCursor}`)).changes).toEqual([]);
}, 20_000);

test("resume attributes real edits to their committed source and retains it after navigation and stream pruning", async () => {
  const owner = await new Owner().register();
  const workspace = await owner.workspace();
  const otherDevice = await owner.secondDevice();
  const { replayGrant } = await page(owner);
  const workspaceId = workspace.workspace.id;
  const path = `/workspaces/${workspaceId}/resume`;
  const commit = async (input: unknown) => {
    const [result] = await results(await owner.push(replayGrant, [input]));
    expect(result).toMatchObject({ outcome: "applied" });
  };
  const read = async () => (await readResume(await otherDevice.request(path))).manifest;

  const scenario = entity(workspace, "scenario");
  await commit(patch(workspace, scenario, { assumptions: "Initial estimate" }));
  expect(await read()).toMatchObject({
    lastMeaningfulAction: "scenario_updated",
    lastMeaningfulActionSource: { entityType: "scenario", entityId: workspaceId, revision: "2" },
  });
  const chart = entity(workspace, "chart");
  await commit(patch(workspace, chart, { title: "Checkout failures" }));
  expect(await read()).toMatchObject({
    lastMeaningfulAction: "chart_updated",
    lastMeaningfulActionSource: { entityType: "chart", entityId: chart.entityId, revision: "2" },
  });
  const decision = entity(workspace, "decision");
  await commit(patch(workspace, decision, { recommendation: "Incomplete recommendation" }));
  const committed = await read();
  expect(committed).toMatchObject({
    refs: { context: "1", decision: "2" },
    lastMeaningfulAction: "decision_updated",
    lastMeaningfulActionSource: { entityType: "decision", entityId: workspaceId, revision: "2" },
  });
  await commit(patch(workspace, scenario, { assumptions: "Initial estimate" }, "2"));
  await commit(patch(workspace, entity(workspace, "operational"), { route: "studio", activePanel: "decision" }));
  expect(await read()).toMatchObject({
    highWater: String(BigInt(committed.highWater) + 1n),
    route: "studio",
    lastMeaningfulAction: committed.lastMeaningfulAction,
    lastMeaningfulActionSource: committed.lastMeaningfulActionSource,
  });

  await pool.query("UPDATE change_log SET changed_at = now() - interval '45 days' WHERE owner_id = $1", [owner.id]);
  expect(await retainOwnerSyncHistory(pool, owner.id, { apply: true })).toMatchObject({ changes: 14 });
  expect(await read()).toMatchObject({
    lastMeaningfulAction: committed.lastMeaningfulAction,
    lastMeaningfulActionSource: committed.lastMeaningfulActionSource,
  });
}, 20_000);

test("resume applies owner and session fences and returns only available supported records", async () => {
  const owner = await new Owner().register();
  const other = await new Owner().register();
  const workspace = await owner.workspace();
  const { id, revision } = workspace.workspace;
  const path = `/workspaces/${id}/resume`;
  expect((await new Owner().request(path)).status).toBe(401);
  expect((await owner.request(path, { headers: { [expectedOwnerHeader]: other.id } })).status).toBe(403);
  expect((await owner.request(path, { headers: { [expectedSessionHeader]: other.sessionId } })).status).toBe(403);
  expect((await other.request(path)).status).toBe(404);
  expect((await owner.request(`/workspaces/${randomUUID()}/resume`)).status).toBe(404);
  expect((await owner.request("/workspaces/invalid/resume")).status).toBe(404);

  expect((await owner.request(`/workspaces/${id}/archive`, {
    csrf: await owner.csrf(), body: { mutationId: randomUUID(), baseRevision: revision, confirmed: true },
  })).status).toBe(200);
  const selectedChartId = entity(workspace, "operational").state.selectedChartId;
  await pool.query("UPDATE chart_configs SET schema_version = 2 WHERE id = $1", [selectedChartId]);
  await pool.query("UPDATE scenarios SET state = state || '{\"formulaVersion\":2}'::jsonb WHERE workspace_id = $1", [id]);
  await pool.query("DELETE FROM documents WHERE workspace_id = $1", [id]);
  await pool.query("UPDATE workspaces SET dataset_version = 2 WHERE id = $1", [id]);
  const partial = await readResume(await owner.request(path));
  expect(partial.canonical.workspace.status).toBe("archived");
  expect(partial.manifest.dataset).toEqual({ id: "checkout-demo", version: 2 });
  expect(partial.manifest.refs).toMatchObject({ document: null, scenario: "1" });
  expect(partial.manifest.formulaVersion).toBeNull();
  expect(partial.manifest.selectedChartId).toBe(selectedChartId);
  expect(partial.manifest.chartRefs).toContainEqual({ id: selectedChartId, revision: "1" });
  expect(partial.canonical.entities).toHaveLength(6);
  expect(partial.canonical.entities.some((row) => row.entityId === selectedChartId)).toBe(false);
  expect(entity(partial.canonical, "operational").state.selectedChartId).toBe(selectedChartId);
  expect((await owner.request("/datasets/2")).status).toBe(404);

  const revoked = await owner.secondDevice();
  await pool.query("UPDATE auth_sessions SET revoked_at = now() WHERE id = $1", [revoked.sessionId]);
  expect((await revoked.request(path)).status).toBe(401);
}, 20_000);

test("rebootstrap revision-migrates known JSONB and keeps uncertain mutations fenced after epoch rotation", async () => {
  const owner = await new Owner().register();
  const workspace = await owner.workspace();
  const workspaceId = workspace.workspace.id;
  const initial = await page(owner);
  await pool.query("UPDATE scenarios SET state = jsonb_set(state, '{raw,requests}', '35') WHERE workspace_id = $1", [workspaceId]);
  const { data } = await snapshot(await owner.rebootstrap());
  expect(data.highWater).toBe("11");
  expect(data.workspaces[0]?.entities.find(({ entityType }) => entityType === "scenario"))
    .toMatchObject({ revision: "2", state: { raw: { requests: "35" } } });
  expect((await page(owner, `?cursor=${initial.nextCursor}`)).changes)
    .toEqual([expect.objectContaining({ sequence: "11", revision: "2", entityType: "scenario" })]);
  expect((await snapshot(await owner.rebootstrap())).data.highWater).toBe("11");

  const expired = tokens.issueReplayGrant({ ownerId: owner.id, deviceId: owner.device, epoch: initial.epoch },
    new Date(Date.now() - replayGrantTtlMs - 1_000));
  const missing = patch(workspace, entity(workspace, "document"), { body: "Unapplied source" });
  expect((await results(await owner.push(expired, [missing])))[0])
    .toEqual({ outcome: "retryable", code: "GRANT_EXPIRED_UNAPPLIED" });
  expect((await page(owner, `?cursor=${data.nextCursor}`)).changes).toEqual([]);
  await pool.query("UPDATE user_sync_counters SET epoch = $1 WHERE owner_id = $2", [randomUUID(), owner.id]);
  const oldCursor = await owner.pull(`?cursor=${data.nextCursor}`);
  expect(oldCursor.status).toBe(410);
  expect((await oldCursor.json()).error.code).toBe("EPOCH_MISMATCH");
  expect((await results(await owner.push(expired, [missing])))[0]).toEqual({ outcome: "retryable", code: "EPOCH_MISMATCH" });
  expect((await snapshot(await owner.rebootstrap())).data.epoch).not.toBe(data.epoch);
}, 20_000);

const conflictPath = "/sync/conflicts";
const conflictDetailResponse = successResponseSchema(conflictDetailSchema);
const conflictListResponse = successResponseSchema(conflictListSchema);
const resolutionResponse = successResponseSchema(conflictResolutionAckSchema);

async function conflictId(response: Response) {
  const [result] = await results(response);
  expect(result?.outcome).toBe("conflict");
  if (result?.outcome !== "conflict") throw new Error("Conflict fixture was not created.");
  return result.conflictId;
}

async function detail(owner: Owner, id: string) {
  const response = await owner.request(`${conflictPath}/${id}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return conflictDetailResponse.parse(await response.json()).data;
}

function resolutionInput(conflict: ConflictDetail, decision: "keepServer" | "useMine" | "manualMerge") {
  return {
    decision, resolutionId: randomUUID(), reviewedRevision: conflict.reviewedRevision,
    reviewedWorkspaceRevision: conflict.workspaceRevision,
  };
}

async function resolve(owner: Owner, id: string, body: unknown, base?: string) {
  return owner.request(`${conflictPath}/${id}/resolve`, { csrf: await owner.csrf(), body, ...(base ? { base } : {}) });
}

async function publicError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect((await response.json()).error.code).toBe(code);
}

test("M16 document review retains the competing copies and converges through immutable resolution acknowledgements", async () => {
  const first = await new Owner().register();
  const second = await first.secondDevice();
  const reviewer = await new Owner().register();
  const workspace = await first.workspace();
  await pool.query("INSERT INTO workspace_members (workspace_id, reviewer_id) VALUES ($1, $2)", [workspace.workspace.id, reviewer.id]);
  const firstPage = await page(first);
  const secondPage = await page(second, "", servers[1]?.base);
  const document = entity(workspace, "document");
  const input = { ...patch(workspace, document, { body: "<img src=x onerror=alert(1)>" }), baseValue: document.state };
  expect((await results(await first.push(firstPage.replayGrant, [patch(workspace, document, { body: "First edit" })])))[0])
    .toMatchObject({ outcome: "applied", revision: "2" });
  const id = await conflictId(await second.push(secondPage.replayGrant, [input], servers[1]?.base));
  const initial = await detail(second, id);
  expect(initial).toMatchObject({
    base: document.state, baseSource: "client-unverified", sourceMutationId: input.mutationId,
    local: { kind: "state", state: { body: input.payload.body } },
    server: { body: "First edit" }, conflictServerRevision: "2", reviewedRevision: "2",
    current: { state: { body: "First edit" } },
  });
  expect((await reviewer.request(conflictPath)).status).toBe(200);
  expect(conflictListResponse.parse(await (await reviewer.request(conflictPath)).json()).data.conflicts).toEqual([]);
  await publicError(await reviewer.request(`${conflictPath}/${id}`), 404, "NOT_FOUND");
  await publicError(await resolve(reviewer, id, resolutionInput(initial, "keepServer")), 404, "NOT_FOUND");
  await publicError(await new Owner().request(`${conflictPath}/${id}`), 401, "AUTH_REQUIRED");
  await publicError(await second.request(`${conflictPath}/${id}/resolve`, {
    body: resolutionInput(initial, "keepServer"),
  }), 403, "FORBIDDEN");

  expect((await results(await first.push(firstPage.replayGrant, [
    patch(workspace, document, { body: "Newer server edit" }, "2"),
  ])))[0]).toMatchObject({ outcome: "applied", revision: "3" });
  const stale = resolutionInput(initial, "useMine");
  await publicError(await resolve(second, id, stale), 409, "REVISION_CONFLICT");
  const current = await detail(second, id);
  expect(current).toMatchObject({
    ...initial, current: { revision: "3", state: { body: "Newer server edit" }, updatedAt: expect.any(String) },
    reviewedRevision: "3",
  });
  const inputAfterReview = resolutionInput(current, "useMine");
  const replies = await Promise.all([
    resolve(first, id, inputAfterReview), resolve(second, id, inputAfterReview, servers[1]?.base),
  ]);
  expect(replies.map(({ status }) => status)).toEqual([200, 200]);
  const acknowledgements = await Promise.all(replies.map(async (reply) => resolutionResponse.parse(await reply.json()).data));
  const [ack] = acknowledgements;
  expect(acknowledgements[1]).toEqual(ack);
  expect(ack).toMatchObject({ conflictId: id, resolutionId: inputAfterReview.resolutionId, changes: [
    { operation: "upsert", revision: "4", projection: { state: { body: input.payload.body } } },
    { operation: "conflictResolved", conflictId: id, sourceMutationId: input.mutationId, revision: "4" },
  ] });
  await publicError(await resolve(second, id, { ...inputAfterReview, decision: "keepServer" }), 409, "MUTATION_HASH_MISMATCH");
  await publicError(await resolve(second, id, resolutionInput(current, "keepServer")), 409, "CONFLICT_RESOLVED");
  expect((await results(await second.push(secondPage.replayGrant, [input])))[0])
    .toEqual({ outcome: "duplicate", original: { outcome: "conflict", conflictId: id } });
  expect(await detail(first, id)).toMatchObject({
    status: "resolved", resolutionId: inputAfterReview.resolutionId, server: initial.server,
    current: { revision: "4", state: { body: input.payload.body } },
  });
  const pulledFirst = await page(first, `?cursor=${firstPage.nextCursor}`);
  const pulledSecond = await page(second, `?cursor=${secondPage.nextCursor}`, servers[1]?.base);
  expect(pulledFirst.changes).toEqual(pulledSecond.changes);
  expect(pulledFirst.changes.slice(-2)).toEqual(ack?.changes);
  expect((await readResume(await first.request(`/workspaces/${workspace.workspace.id}/resume`))).manifest).toMatchObject({
    lastMeaningfulAction: "document_updated",
    lastMeaningfulActionSource: { entityType: "document", entityId: workspace.workspace.id, revision: "4" },
  });
  expect(conflictListResponse.parse(await (await first.request(conflictPath)).json()).data.conflicts).toEqual([]);
}, 20_000);

test("M16 conflict pages and decisions preserve archived, missing, and workflow safety", async () => {
  const owner = await new Owner().register();
  const other = await new Owner().register();
  const workspace = await owner.workspace();
  const { replayGrant, nextCursor } = await page(owner);
  const chart = entity(workspace, "chart");
  const workflow = entity(workspace, "workflow");
  const draft = patch(workspace, chart, { title: "User title" });
  expect((await results(await owner.push(replayGrant, [patch(workspace, chart, { title: "Server title" })])))[0])
    .toMatchObject({ outcome: "applied", revision: "2" });
  const manualId = await conflictId(await owner.push(replayGrant, [draft]));
  const workflowId = await conflictId(await owner.push(replayGrant, [{
    ...patch(workspace, workflow, { stage: "analyze" }),
    expectedRefs: [{ entityType: "document", entityId: workspace.workspace.id, revision: "2" }],
  }]));
  const missingId = await conflictId(await owner.push(replayGrant, [{ ...draft, entityId: randomUUID(), mutationId: randomUUID() }]));
  // Make two conflicts share the same millisecond but sort differently at
  // PostgreSQL precision, independent of their randomly assigned IDs.
  await pool.query("UPDATE sync_conflicts SET created_at = '2026-11-30T01:02:03.000001Z' WHERE id = $1", [workflowId]);
  await pool.query("UPDATE sync_conflicts SET created_at = '2026-11-30T01:02:03.000002Z' WHERE id = $1", [manualId]);
  await pool.query("UPDATE sync_conflicts SET created_at = '2026-11-30T01:02:03.000003Z' WHERE id = $1", [missingId]);
  const firstList = conflictListResponse.parse(await (await owner.request(`${conflictPath}?limit=1`)).json()).data;
  expect(firstList.conflicts.map(({ conflictId: id }) => id)).toEqual([missingId]);
  expect(firstList.conflicts[0]).not.toHaveProperty("local");
  expect(firstList.nextCursor).toBeTruthy();
  await publicError(await other.request(`${conflictPath}?cursor=${firstList.nextCursor}`), 410, "RESYNC_REQUIRED");
  await publicError(await owner.request(`${conflictPath}?cursor=${nextCursor}`), 410, "RESYNC_REQUIRED");
  await publicError(await owner.request(`${conflictPath}?limit=101`), 422, "VALIDATION_ERROR");
  const secondList = conflictListResponse.parse(
    await (await owner.request(`${conflictPath}?limit=2&cursor=${firstList.nextCursor}`)).json(),
  ).data;
  expect(secondList.conflicts.map(({ conflictId: id }) => id)).toEqual([manualId, workflowId]);
  expect(secondList.nextCursor).toBeNull();

  const manual = await detail(owner, manualId);
  const manualInput = resolutionInput(manual, "manualMerge");
  await publicError(await resolve(owner, manualId, {
    ...manualInput, replacement: { entityType: "chart", payload: { title: "Reviewed title", titleChangedRevision: "99" } },
  }), 422, "VALIDATION_ERROR");
  const manualReply = await resolve(owner, manualId, {
    ...manualInput, replacement: { entityType: "chart", payload: { title: "Reviewed title" } },
  });
  expect(manualReply.status).toBe(200);
  expect(resolutionResponse.parse(await manualReply.json()).data.changes[0]).toMatchObject({
    operation: "upsert", projection: { revision: "3", titleChangedRevision: "3", colorChangedRevision: chart.colorChangedRevision,
      state: { ...chart.state, title: "Reviewed title" } },
  });
  const workflowDetail = await detail(owner, workflowId);
  await publicError(await resolve(owner, workflowId, resolutionInput(workflowDetail, "useMine")), 422, "VALIDATION_ERROR");
  const keepWorkflow = await resolve(owner, workflowId, resolutionInput(workflowDetail, "keepServer"));
  expect(keepWorkflow.status).toBe(200);
  expect(resolutionResponse.parse(await keepWorkflow.json()).data.changes).toEqual([
    expect.objectContaining({ operation: "conflictResolved", revision: workflow.revision }),
  ]);
  expect((await detail(owner, workflowId)).current).toEqual(workflow);
  const missing = await detail(owner, missingId);
  expect(missing).toMatchObject({ target: "missing", current: null, reviewedRevision: null, local: { patch: draft.payload } });
  await publicError(await resolve(owner, missingId, resolutionInput(missing, "useMine")), 422, "VALIDATION_ERROR");

  const archive = await owner.request(`/workspaces/${workspace.workspace.id}/archive`, {
    csrf: await owner.csrf(), body: { mutationId: randomUUID(), baseRevision: workspace.workspace.revision, confirmed: true },
  });
  expect(archive.status).toBe(200);
  await publicError(await resolve(owner, missingId, resolutionInput(missing, "keepServer")), 409, "REVISION_CONFLICT");
  const document = entity(workspace, "document");
  const archivedMutation = { ...patch(workspace, document, { body: "Archived local copy" }), baseValue: document.state };
  const archivedId = await conflictId(await owner.push(replayGrant, [archivedMutation]));
  const archived = await detail(owner, archivedId);
  expect(archived).toMatchObject({ target: "archived", current: document,
    local: { kind: "state", state: { body: archivedMutation.payload.body } } });
  await publicError(await resolve(owner, archivedId, resolutionInput(archived, "useMine")), 422, "VALIDATION_ERROR");
  const keepArchive = await resolve(owner, archivedId, resolutionInput(archived, "keepServer"));
  expect(keepArchive.status).toBe(200);
  expect(resolutionResponse.parse(await keepArchive.json()).data.changes).toEqual([
    expect.objectContaining({ operation: "conflictResolved", revision: document.revision }),
  ]);
  expect((await detail(owner, archivedId)).current).toEqual(document);
  const missingAfterArchive = await detail(owner, missingId);
  const keepMissing = await resolve(owner, missingId, resolutionInput(missingAfterArchive, "keepServer"));
  expect(keepMissing.status).toBe(200);
  expect(resolutionResponse.parse(await keepMissing.json()).data.changes).toHaveLength(1);
}, 20_000);
