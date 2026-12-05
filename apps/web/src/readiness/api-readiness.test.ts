import { describe, expect, it, vi } from "vitest";
import { checkApiReadiness } from "./api-readiness";

describe("API readiness", () => {
  const signal = new AbortController().signal;

  it("requires a successful readiness response and bypasses cached responses", async () => {
    const request = vi.fn<typeof fetch>(async () =>
      Response.json({ status: "ok", service: "api" }),
    );

    await expect(checkApiReadiness(signal, request)).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith(
      "/api/v1/health/ready",
      expect.objectContaining({ cache: "no-store", signal }),
    );
  });

  it("reports an HTTP error as unavailable even when the body says ok", async () => {
    const request: typeof fetch = async () =>
      Response.json({ status: "ok", service: "api" }, { status: 503 });
    await expect(checkApiReadiness(signal, request)).resolves.toBe(false);
  });

  it("rejects a successful response from a different service", async () => {
    const request: typeof fetch = async () =>
      Response.json({ status: "ok", service: "intelligence" });
    await expect(checkApiReadiness(signal, request)).resolves.toBe(false);
  });

  it("requires the API itself to report being ready", async () => {
    const request: typeof fetch = async () =>
      Response.json({ status: "unavailable", service: "api" });
    await expect(checkApiReadiness(signal, request)).resolves.toBe(false);
  });
});
