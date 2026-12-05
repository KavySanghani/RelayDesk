import { randomBytes, randomUUID } from "node:crypto";
import {
  apiErrorSchema, completeWorkspaceProjectionSchema, expectedOwnerHeader, expectedSessionHeader,
  pullResponseSchema, pushResponseSchema, rebootstrapResponseSchema, reviewerCommandAckSchema,
  reviewerListSchema, reviewerWorkspaceSchema, successResponseSchema, workspaceListSchema,
} from "@relaydesk/contracts";
import { afterAll, expect, test } from "vitest";
import { buildApi } from "../src/app.js";
import { installIdentity } from "../src/auth/identity.js";
import { createPgPool, databaseUrl } from "../src/db/connection.js";
import { installActionRoutes } from "../src/routes/actions.js";
import { installReviewerRoutes } from "../src/routes/reviewers.js";
import { installSyncRoutes } from "../src/routes/sync.js";
import { installWorkspaceRoutes } from "../src/routes/workspaces.js";
import { createSyncTokens } from "../src/sync/tokens.js";

const database = databaseUrl();
if (!["relaydesk-m13-check", "relaydesk-m20-sync-check"].includes(process.env.RELAYDESK_DB_TEST_PROJECT ?? "") || new URL(database).hostname !== "postgres") {
  throw new Error("Run this suite in the isolated M13 project.");
}
const pool = createPgPool(database);
const origin = "http://127.0.0.1:18090";
const api = buildApi({ checkReadiness: async () => true });
const identity = installIdentity(api, pool, {
  trustedOrigin: origin, allowInsecureLoopback: true, csrfSecret: randomBytes(32).toString("hex"),
});
installWorkspaceRoutes(api, pool, identity);
installReviewerRoutes(api, pool, identity);
installSyncRoutes(api, pool, identity, createSyncTokens(randomBytes(32).toString("hex")));
installActionRoutes(api, pool, identity);
afterAll(async () => { await api.close(); await pool.end(); });

class BrowserSession {
  readonly email = `reviewer-${randomUUID()}@example.invalid`;
  readonly device = randomUUID();
  private cookies = new Map<string, string>();
  id = "";
  instance = "";

  async request(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await api.inject({
      method: body === undefined ? "GET" : "POST",
      url: `/api/v1${path}`,
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      headers: { origin, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      cookies: Object.fromEntries(this.cookies),
    });
    for (const { name, value } of response.cookies) this.cookies.set(name, value);
    return response;
  }

  async post(path: string, body: unknown, headers: Record<string, string> = {}) {
    const csrfResponse = await this.request("/auth/csrf");
    expect(csrfResponse.statusCode).toBe(200);
    return this.request(path, body, { "x-csrf-token": csrfResponse.json<{ data: { csrfToken: string } }>().data.csrfToken, ...headers });
  }

  async register() {
    const registered = await this.post("/auth/register", { email: this.email, password: randomUUID() });
    expect(registered.statusCode).toBe(201);
    const me = (await this.request("/auth/me")).json<{ data: { user: { id: string }; sessionInstance: string } }>().data;
    this.id = me.user.id;
    this.instance = me.sessionInstance;
    return this;
  }
}

test("grant and revoke publish atomic owner metadata and protect committed reviewer reads", async () => {
  const owner = await new BrowserSession().register();
  const reviewer = await new BrowserSession().register();
  const unrelated = await new BrowserSession().register();
  const privateAccount = await new BrowserSession().register();
  const created = await owner.post("/workspaces", {
    name: "Synthetic investigation", objective: "Review checkout evidence", rationale: "", datasetVersion: 1, mutationId: randomUUID(),
  });
  expect(created.statusCode).toBe(201);
  const workspace = successResponseSchema(completeWorkspaceProjectionSchema).parse(created.json()).data.workspace;
  const path = `/workspaces/${workspace.id}`;
  const grant = { email: reviewer.email.toUpperCase(), mutationId: randomUUID(), operation: "grant" };

  expect((await reviewer.request(`${path}/review`)).statusCode).toBe(404);
  expect((await owner.request(`${path}/reviewers`, grant)).statusCode).toBe(403);
  expect((await owner.post(`${path}/reviewers`, grant, { origin: "http://different.invalid" })).statusCode).toBe(403);
  expect((await owner.post(`${path}/reviewers`, { ...grant, ownerId: reviewer.id })).statusCode).toBe(422);
  expect((await owner.post(`${path}/reviewers`, grant, { [expectedSessionHeader]: randomUUID() })).statusCode).toBe(403);
  expect((await unrelated.post(`${path}/reviewers`, grant)).statusCode).toBe(404);
  expect((await owner.post(`${path}/reviewers`, { ...grant, email: owner.email })).statusCode).toBe(422);
  const grantCommand = { ...grant, mutationId: randomUUID() };
  const duplicates = await Promise.all([
    owner.post(`${path}/reviewers`, grantCommand), owner.post(`${path}/reviewers`, grantCommand),
  ]);
  for (const response of duplicates) {
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(successResponseSchema(reviewerCommandAckSchema).parse(response.json()).data).toEqual({ email: reviewer.email, operation: "grant" });
  }
  const changed = await owner.post(`${path}/reviewers`, { ...grantCommand, email: privateAccount.email });
  expect(changed.statusCode).toBe(409);
  expect(apiErrorSchema.parse(changed.json()).error.code).toBe("MUTATION_HASH_MISMATCH");

  const members = successResponseSchema(reviewerListSchema).parse((await owner.request(`${path}/reviewers`)).json()).data;
  expect(members.reviewers.map(({ email }) => email)).toEqual([reviewer.email]);
  const shared = successResponseSchema(workspaceListSchema).parse((await reviewer.request("/workspaces")).json()).data;
  expect(shared).toEqual({ workspaces: [], nextSharedCursor: null, shared: [
    { id: workspace.id, name: workspace.name, status: "active", role: "reviewer" },
  ] });
  const read = await reviewer.request(`${path}/review`);
  expect(read.statusCode).toBe(200);
  expect(read.headers["cache-control"]).toBe("no-store");
  expect(successResponseSchema(reviewerWorkspaceSchema).parse(read.json()).data.context.objective).toBe("Review checkout evidence");
  for (const marker of ["ownerId", "selectedChartId", "lastEvent", "operational", "session", "mutationId", "conflict", "titleChangedRevision"]) {
    expect(read.body).not.toContain(`"${marker}"`);
  }
  expect((await privateAccount.request(`${path}/review`)).statusCode).toBe(404);
  expect((await reviewer.request(`${path}/review`, undefined, { [expectedOwnerHeader]: owner.id })).statusCode).toBe(403);
  for (const protectedPath of [path, `${path}/resume`, `${path}/reviewers`, `${path}/actions/${randomUUID()}`]) {
    expect((await reviewer.request(protectedPath)).statusCode).toBe(404);
  }
  expect((await reviewer.post(`${path}/archive`, { baseRevision: "2", confirmed: true, mutationId: randomUUID() })).statusCode).toBe(404);
  expect((await reviewer.post(`${path}/reviewers`, { ...grant, operation: "revoke" })).statusCode).toBe(404);

  const committedNote = "Synthetic note with literal <b>markup</b> and & characters.";
  const ownerPull = await owner.request("/sync/pull", undefined, { "x-relaydesk-device-id": owner.device });
  const ownerSync = successResponseSchema(pullResponseSchema).parse(ownerPull.json()).data;
  const edit = await owner.post("/sync/push", { deviceId: owner.device, replayGrant: ownerSync.replayGrant, mutations: [{
    workspaceId: workspace.id, entityId: workspace.id, entityType: "document", operation: "patch", mutationId: randomUUID(),
    baseWorkspaceRevision: "2", baseRevision: "1", payload: { body: committedNote },
  }] });
  expect(successResponseSchema(pushResponseSchema).parse(edit.json()).data.results[0]?.result.outcome).toBe("applied");
  const updated = await reviewer.request(`${path}/review`);
  expect(successResponseSchema(reviewerWorkspaceSchema).parse(updated.json()).data.document).toEqual({ body: committedNote, format: "plain-text" });

  const deviceHeaders = { "x-relaydesk-device-id": reviewer.device };
  const pull = await reviewer.request("/sync/pull", undefined, deviceHeaders);
  const { changes, replayGrant } = successResponseSchema(pullResponseSchema).parse(pull.json()).data;
  expect(changes).toEqual([]);
  const snapshot = await reviewer.post("/sync/rebootstrap", { deviceId: reviewer.device }, {
    [expectedOwnerHeader]: reviewer.id, [expectedSessionHeader]: reviewer.instance,
  });
  expect(successResponseSchema(rebootstrapResponseSchema).parse(snapshot.json()).data.workspaces).toEqual([]);
  const deniedWrite = await reviewer.post("/sync/push", { deviceId: reviewer.device, replayGrant, mutations: [{
    workspaceId: workspace.id, entityId: workspace.id, entityType: "document", operation: "patch", mutationId: randomUUID(),
    baseWorkspaceRevision: "2", baseRevision: "1", payload: { body: "Reviewer cannot edit drafts" },
  }] });
  expect(successResponseSchema(pushResponseSchema).parse(deniedWrite.json()).data.results[0]?.result.outcome).toBe("forbidden");

  const revoke = { ...grant, mutationId: randomUUID(), operation: "revoke" };
  expect((await owner.post(`${path}/reviewers`, revoke)).statusCode).toBe(200);
  expect((await reviewer.request(`${path}/review`)).statusCode).toBe(404);
  expect((await owner.post(`${path}/reviewers`, grantCommand)).statusCode).toBe(200);
  expect((await reviewer.request(`${path}/review`)).statusCode).toBe(404);
  expect(successResponseSchema(workspaceListSchema).parse((await reviewer.request("/workspaces")).json()).data.shared).toEqual([]);
  expect((await reviewer.post("/auth/logout", {})).statusCode).toBe(204);
  expect((await reviewer.request(`${path}/review`)).statusCode).toBe(401);

  const metadata = await pool.query(
    `SELECT w.revision::text, count(c.*)::int AS changes FROM workspaces w
     JOIN change_log c ON c.workspace_id = w.id AND c.entity_type = 'workspace'
     WHERE w.id = $1 GROUP BY w.revision`, [workspace.id],
  );
  expect(metadata.rows).toEqual([{ revision: "3", changes: 3 }]);
  const receipts = await pool.query("SELECT mutation_id FROM sync_mutations WHERE owner_id = $1 AND mutation_id IN ($2, $3)",
    [owner.id, grantCommand.mutationId, revoke.mutationId]);
  expect(receipts.rowCount).toBe(2);
});
