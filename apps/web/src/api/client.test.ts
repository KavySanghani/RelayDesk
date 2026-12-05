import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionLoader } from "../auth/accounts";
import { newWorkspaceAction } from "../workspaces/workspace-routes";
import { relayApi } from "./client";

const user = { id: "00000000-0000-4000-8000-000000000001", email: "owner@example.test" };
const sessionInstance = "00000000-0000-4000-8000-000000000002";
const requestId = "test-request-id";

const ok = (data: unknown) => Response.json({ data, meta: { requestId } });
const csrf = () => ok({ csrfToken: "test-csrf" });

function mockFetch() {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", request);
  return request;
}

afterEach(() => vi.unstubAllGlobals());

describe("browser session transport", () => {
  it("uses same-origin cookies and an in-memory CSRF token for sign-in and sign-out", async () => {
    const request = mockFetch()
      .mockResolvedValueOnce(csrf())
      .mockResolvedValueOnce(ok({ user }))
      .mockResolvedValueOnce(ok({ csrfToken: "new-session-csrf" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const signal = new AbortController().signal;
    const credentials = { email: user.email, password: "synthetic-password" };
    await expect(relayApi.authenticate("login", credentials, signal)).resolves.toEqual(user);
    await expect(relayApi.logout(signal)).resolves.toBeUndefined();

    expect(request).toHaveBeenNthCalledWith(
      1, "/api/v1/auth/csrf", expect.objectContaining({ cache: "no-store", credentials: "same-origin" }),
    );
    expect(request).toHaveBeenNthCalledWith(
      2, "/api/v1/auth/login", expect.objectContaining({
        method: "POST", body: JSON.stringify(credentials), credentials: "same-origin",
        headers: expect.objectContaining({ "X-CSRF-Token": "test-csrf" }),
      }),
    );
    expect(request).toHaveBeenNthCalledWith(
      4, "/api/v1/auth/logout", expect.objectContaining({
        method: "POST", headers: expect.objectContaining({ "X-CSRF-Token": "new-session-csrf" }),
      }),
    );
  });

  it("redirects unauthenticated app navigation without exposing session data", async () => {
    mockFetch().mockResolvedValueOnce(Response.json(
      { error: { code: "AUTH_REQUIRED", message: "Sign in required", requestId } },
      { status: 401 },
    ));

    const result = await sessionLoader({
      request: new Request("http://relaydesk.test/app"),
      params: {},
      context: undefined,
      unstable_pattern: "/app",
    }).catch((error: unknown) => error);
    if (!(result instanceof Response)) throw new Error("Expected a redirect response.");
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toBe("/login");
  });

  it("binds a pending sign-out to the verified account and session instance", async () => {
    const request = mockFetch()
      .mockResolvedValueOnce(ok({ user, sessionInstance }))
      .mockResolvedValueOnce(csrf())
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const signal = new AbortController().signal;
    const verified = await relayApi.session(signal);
    expect(verified).toEqual({ ...user, sessionInstance });
    await relayApi.logout(signal, { ownerId: verified.id, sessionInstance: verified.sessionInstance });
    expect(request).toHaveBeenNthCalledWith(
      3, "/api/v1/auth/logout", expect.objectContaining({
        headers: expect.objectContaining({
          "x-relaydesk-expected-owner": user.id,
          "x-relaydesk-expected-session": sessionInstance,
        }),
      }),
    );
  });
});

describe("workspace creation", () => {
  it("reuses the same mutation ID and body after an ambiguous write and CSRF outage", async () => {
    const request = mockFetch()
      .mockResolvedValueOnce(csrf())
      .mockRejectedValueOnce(new TypeError("Connection interrupted."))
      .mockRejectedValueOnce(new TypeError("CSRF could not be fetched."))
      .mockResolvedValueOnce(csrf())
      .mockRejectedValueOnce(new TypeError("Connection interrupted."));
    const values = { name: "Checkout investigation", objective: "Identify failures", rationale: "" };
    function submit(values: Record<string, string>) {
      return newWorkspaceAction({
        request: new Request("http://relaydesk.test/app?index", {
          method: "POST", body: new URLSearchParams(values),
        }),
        params: {},
        context: undefined,
        unstable_pattern: "/app",
      });
    }

    const first = await submit(values);
    if (!("intent" in first) || !first.intent) throw new Error("Expected a retained creation request.");
    const retry = { ...values, mutationId: first.intent.mutationId };
    const interruptedRetry = await submit(retry);
    expect(interruptedRetry).toMatchObject({ intent: first.intent });
    await submit(retry);
    expect(request).toHaveBeenNthCalledWith(2, "/api/v1/workspaces",
      expect.objectContaining({ method: "POST", body: JSON.stringify(first.intent) }));
    expect(request).toHaveBeenNthCalledWith(5, "/api/v1/workspaces",
      expect.objectContaining({ method: "POST", body: JSON.stringify(first.intent) }));
  });
});

describe("owner sync transport", () => {
  const expected = { ownerId: user.id, sessionInstance };
  const headers = {
    "x-relaydesk-expected-owner": user.id,
    "x-relaydesk-expected-session": sessionInstance,
  };

  it("fences every request and sends the persisted push bytes verbatim", async () => {
    const deviceId = "00000000-0000-4000-8000-000000000003";
    const mutationId = "00000000-0000-4000-8000-000000000004";
    const page = { changes: [], nextCursor: "signed.cursor", hasMore: false, epoch: deviceId, replayGrant: "signed.grant" };
    const result = { results: [{ mutationId, result: { outcome: "validation_error", code: "VALIDATION_ERROR" } }] };
    const request = mockFetch()
      .mockResolvedValueOnce(ok({ user, sessionInstance }))
      .mockResolvedValueOnce(ok(page))
      .mockResolvedValueOnce(csrf())
      .mockResolvedValueOnce(ok(result));
    const signal = new AbortController().signal;
    const body = `{ "deviceId": "${deviceId}", "mutations": [{ "mutationId": "${mutationId}" }], "replayGrant": "signed.grant" }`;
    const assertCurrent = vi.fn(async () => undefined);

    await expect(relayApi.session(signal, expected)).resolves.toEqual({ ...user, sessionInstance });
    await expect(relayApi.syncPull({ deviceId, cursor: null, limit: 100 }, signal, expected)).resolves.toEqual(page);
    await expect(relayApi.syncPush(body, signal, expected, assertCurrent)).resolves.toEqual(result);
    expect(assertCurrent).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenNthCalledWith(1, "/api/v1/auth/me", expect.objectContaining({ headers: expect.objectContaining(headers) }));
    expect(request).toHaveBeenNthCalledWith(2, "/api/v1/sync/pull?limit=100", expect.objectContaining({
      headers: expect.objectContaining({ ...headers, "x-relaydesk-device-id": deviceId }),
    }));
    expect(request).toHaveBeenNthCalledWith(3, "/api/v1/auth/csrf", expect.objectContaining({ headers: expect.objectContaining(headers) }));
    expect(request).toHaveBeenNthCalledWith(4, "/api/v1/sync/push", expect.objectContaining({
      method: "POST", body, headers: expect.objectContaining({ ...headers, "X-CSRF-Token": "test-csrf" }),
    }));
  });

  it("stops a sealed push if the local account changes during CSRF fetch", async () => {
    const request = mockFetch().mockResolvedValueOnce(csrf());
    const changed = new Error("Owner fence changed.");
    const signal = new AbortController().signal;
    await expect(relayApi.syncPush("{}", signal, expected, () => Promise.reject(changed))).rejects.toBe(changed);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("passes Retry-After through and rejects malformed success envelopes", async () => {
    mockFetch()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "7" } }))
      .mockResolvedValueOnce(ok({ changes: [] }));
    const signal = new AbortController().signal;
    const input = { deviceId: user.id, cursor: null, limit: 100 };
    await expect(relayApi.syncPull(input, signal, expected)).rejects.toMatchObject({ status: 429, retryAfterMs: 7_000 });
    await expect(relayApi.syncPull(input, signal, expected)).rejects.toMatchObject({ status: 200, code: undefined });
  });
});
