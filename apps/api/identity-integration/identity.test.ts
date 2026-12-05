import { createHash, randomUUID } from "node:crypto";
import { afterAll, expect, test } from "vitest";
import { buildApi } from "../src/app.js";
import { installIdentity } from "../src/auth/identity.js";
import { createPgPool, databaseUrl } from "../src/db/connection.js";

const connection = databaseUrl();
if (!["relaydesk-m06-check", "relaydesk-m20-identity-check"].includes(process.env.RELAYDESK_DB_TEST_PROJECT ?? "") || new URL(connection).hostname !== "postgres") {
  throw new Error("Use the isolated M06 Compose project.");
}
const pool = createPgPool(connection);
afterAll(() => pool.end());
const origin = "http://127.0.0.1:18086";
const base = "http://ingress:8080/api/v1";

function account() {
  return { email: `fixture-${randomUUID()}@example.invalid`, password: randomUUID() };
}

class BrowserSession {
  cookies = new Map<string, string>();

  async request(path: string, method = "GET", body?: unknown, token?: string, requestOrigin = origin, expectedOwner?: string, expectedSession?: string) {
    const headers: Record<string, string> = { origin: requestOrigin, cookie: this.cookieHeader() };
    if (token) headers["x-csrf-token"] = token;
    if (expectedOwner) headers["x-relaydesk-expected-owner"] = expectedOwner;
    if (expectedSession) headers["x-relaydesk-expected-session"] = expectedSession;
    const options: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    const response = await fetch(base + path, options);
    for (const cookie of response.headers.getSetCookie()) {
      const first = cookie.split(";", 1)[0] ?? "";
      const split = first.indexOf("=");
      this.cookies.set(first.slice(0, split), first.slice(split + 1));
    }
    return response;
  }

  cookieHeader() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  async csrf(): Promise<string> {
    const response = await this.request("/auth/csrf");
    expect(response.status).toBe(200);
    return (await response.json()).data.csrfToken;
  }

  async post(path: string, body?: unknown) {
    return this.request(path, "POST", body, await this.csrf());
  }
}

test("verifies HTTP authorization, auth rotation, CSRF, private ownership and deterministic dataset", async () => {
  const a = new BrowserSession();
  const b = new BrowserSession();
  const owner = account();
  const other = account();
  const initialToken = await a.csrf();
  expect((await a.request("/auth/register", "POST", owner, initialToken, "http://different.invalid")).status).toBe(403);
  expect((await a.request("/auth/register", "POST", owner)).status).toBe(403);
  const registered = await a.request("/auth/register", "POST", { ...owner, email: owner.email.toUpperCase() }, initialToken);
  expect(registered.status).toBe(201);
  const user = (await registered.json()).data.user;
  expect(user.email).toBe(owner.email);
  const localCookie = registered.headers.getSetCookie().find((header) => header.startsWith("relaydesk-session="));
  expect(localCookie).toMatch(/HttpOnly/i);
  expect(localCookie).toMatch(/SameSite=Lax/i);
  const oldCookie = a.cookies.get("relaydesk-session") ?? "";
  const oldSession = (await (await a.request("/auth/me")).json()).data.sessionInstance;
  const digest = createHash("sha256").update(oldCookie, "ascii").digest("hex");
  const hashes = await pool.query<{ password_ok: boolean; session_ok: boolean }>(
    "SELECT u.password_hash LIKE '$argon2id$%' AND u.password_hash <> $2 AS password_ok,"
      + " s.token_hash = $3 AND s.token_hash <> $4 AS session_ok"
      + " FROM users u JOIN auth_sessions s ON s.user_id = u.id WHERE u.id = $1",
    [user.id, owner.password, digest, oldCookie],
  );
  expect(hashes.rows).toEqual([{ password_ok: true, session_ok: true }]);
  expect((await a.post("/auth/login", { ...owner, password: randomUUID() })).status).toBe(401);
  expect((await a.post("/auth/login", owner)).status).toBe(200);
  expect(a.cookies.get("relaydesk-session")).not.toBe(oldCookie);
  expect((await a.request("/auth/logout", "POST", undefined, await a.csrf(), origin, user.id, oldSession)).status).toBe(403);
  expect((await a.request("/auth/me")).status).toBe(200);
  const stale = new BrowserSession();
  stale.cookies.set("relaydesk-session", oldCookie);
  expect((await stale.request("/auth/me")).status).toBe(401);

  const input = { mutationId: randomUUID(), name: "Checkout", objective: "Verify continuity", rationale: "", datasetVersion: 1 };
  expect((await a.post("/workspaces", { ...input, ownerId: randomUUID() })).status).toBe(422);
  const created = await a.post("/workspaces", input);
  expect(created.status).toBe(201);
  const { workspace, entities } = (await created.json()).data;
  expect(entities).toHaveLength(9);
  expect((await a.post("/workspaces", input)).status).toBe(200);
  expect((await a.request(`/workspaces/${workspace.id}`)).status).toBe(200);
  expect((await b.post("/auth/register", other)).status).toBe(201);
  expect((await b.request(`/workspaces/${workspace.id}`)).status).toBe(404);
  const suppliedCsrf = await b.csrf();
  expect((await b.request(`/workspaces/${workspace.id}`, "GET", undefined, undefined, origin, user.id)).status).toBe(403);
  expect((await b.request("/workspaces", "GET", undefined, undefined, origin, user.id)).status).toBe(403);
  expect((await b.request("/auth/logout", "POST", undefined, suppliedCsrf, origin, user.id)).status).toBe(403);
  expect((await b.request("/auth/me")).status).toBe(200);
  const lifecycle = { mutationId: randomUUID(), baseRevision: "1", confirmed: true };
  expect((await b.post(`/workspaces/${workspace.id}/archive`, lifecycle)).status).toBe(404);
  expect((await a.post(`/workspaces/${workspace.id}/archive`, lifecycle)).status).toBe(200);
  expect((await a.post(`/workspaces/${workspace.id}/restore`, { ...lifecycle, mutationId: randomUUID() })).status).toBe(409);
  expect((await a.post(`/workspaces/${workspace.id}/restore`, {
    ...lifecycle, mutationId: randomUUID(), baseRevision: "2",
  })).status).toBe(200);
  const dataset = await a.request("/datasets/1");
  expect(dataset.status).toBe(200);
  expect((await dataset.json()).data.dataset).toMatchObject({
    synthetic: true, demoSlice: { requests: 24_000, failures: 2_016 },
  });
  expect((await a.post("/auth/logout")).status).toBe(204);
  expect((await a.request("/auth/me")).status).toBe(401);
  await pool.query(
    "UPDATE auth_sessions SET created_at = now()-interval '8 days', expires_at = now()-interval '1 day'"
      + " WHERE user_id = (SELECT id FROM users WHERE email_normalized = $1)",
    [other.email],
  );
  expect((await b.request("/auth/me")).status).toBe(401);
});

test("sets Secure and host-only cookie attributes in HTTPS mode", async () => {
  const api = buildApi({ checkReadiness: async () => true });
  installIdentity(api, pool, {
    trustedOrigin: "https://relaydesk.example.invalid", allowInsecureLoopback: false, csrfSecret: randomUUID(),
  });
  try {
    const response = await api.inject({ method: "GET", url: "/api/v1/auth/csrf" });
    expect(response.cookies[0]).toMatchObject({
      name: "__Host-relaydesk-pre-csrf", secure: true, httpOnly: true, sameSite: "Lax", path: "/",
    });
  } finally {
    await api.close();
  }
});
