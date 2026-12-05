import { expect, test } from "vitest";
import { buildApi } from "../src/app.js";

test("serves separate API liveness and readiness probes", async () => {
  const api = buildApi({ checkReadiness: async () => true });
  try {
    for (const path of ["/api/v1/health/live", "/api/v1/health/ready"]) {
      const response = await api.inject({ method: "GET", url: path });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "ok", service: "api" });
    }
    const missing = await api.inject({ method: "GET", url: "/api/v1/workspaces" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Route not found.",
        requestId: missing.headers["x-request-id"],
      },
    });
    expect(missing.headers["cache-control"]).toBe("no-store");
  } finally {
    await api.close();
  }
});

test("reports an over-limit body without exposing parser details", async () => {
  const api = buildApi({ checkReadiness: async () => true });
  api.post("/test/body-limit", () => ({ ok: true }));
  try {
    const response = await api.inject({
      method: "POST",
      url: "/test/body-limit",
      payload: { data: "x".repeat(256 * 1024) },
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request exceeds the byte limit.",
        requestId: response.headers["x-request-id"],
      },
    });
  } finally {
    await api.close();
  }
});

test("preserves process liveness when database readiness fails", async () => {
  const api = buildApi({ checkReadiness: async () => false });
  try {
    const live = await api.inject({ method: "GET", url: "/api/v1/health/live" });
    const ready = await api.inject({ method: "GET", url: "/api/v1/health/ready" });
    expect(live.statusCode).toBe(200);
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ status: "unavailable", service: "api" });
  } finally {
    await api.close();
  }
});
