import { createConnection, Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalApiRateLimiter, ownerWindowMs, signInWindowMs } from "../src/auth/rate-limit.js";
import { createRateLimiter } from "../src/integrations/redis-rate-limit.js";

vi.mock("node:net", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:net")>(),
  createConnection: vi.fn(),
}));

const url = "redis://127.0.0.1:6379";

function respondToRedis(write: (command: string, socket: Socket) => void) {
  vi.mocked(createConnection).mockImplementation(() => {
    const socket = new Socket();
    vi.spyOn(socket, "write").mockImplementation((command) => {
      write(String(command), socket);
      return true;
    });
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("bounded rate limiting fallback", () => {
  it("enforces fixed login and authenticated request windows", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const limiter = createLocalApiRateLimiter();
    for (let i = 0; i < 10; i++) expect(limiter.retryAfter("192.0.2.1", "account")).toBeNull();
    expect(limiter.retryAfter("192.0.2.1", "account")).toBe(900);
    expect(limiter.retryAfter("192.0.2.2", "account")).toBe(900);
    expect(limiter.retryAfter("192.0.2.1", "another-account")).toBeNull();
    for (let i = 0; i < 120; i++) expect(limiter.ownerRetryAfter("owner")).toBeNull();
    expect(limiter.ownerRetryAfter("owner")).toBe(60);
    expect(limiter.ownerRetryAfter("other-owner")).toBeNull();
    vi.advanceTimersByTime(ownerWindowMs - 1);
    expect(limiter.ownerRetryAfter("owner")).toBe(1);
    vi.advanceTimersByTime(1);
    expect(limiter.ownerRetryAfter("owner")).toBeNull();
    vi.advanceTimersByTime(signInWindowMs - ownerWindowMs);
    expect(limiter.retryAfter("192.0.2.1", "account")).toBeNull();
  });

  it("keeps login exhaustion separate from authenticated API traffic", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const limiter = createLocalApiRateLimiter();
    for (let i = 0; i < 1_365; i++) expect(limiter.retryAfter(`ip-${i}`, `account-${i}`)).toBeNull();
    expect(limiter.retryAfter("new-ip", "new-account")).toBe(900);
    expect(limiter.ownerRetryAfter("owner")).toBeNull();
    vi.advanceTimersByTime(signInWindowMs);
    expect(limiter.retryAfter("new-ip", "new-account")).toBeNull();
  });
});

describe("Redis limiter transport and degradation", () => {
  it("uses namespaced request keys and accepts a fragmented Redis retry response", async () => {
    const seen: string[] = [];
    respondToRedis((command, socket) => {
      seen.push(command);
      socket.emit("data", Buffer.from(":57\r"));
      socket.emit("data", Buffer.from("\n"));
    });
    const limiter = createRateLimiter({ url, namespace: "relaydesk:test" });
    expect(await limiter.ownerRetryAfter("owner-id")).toBe(57);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("$4\r\nEVAL\r\n");
    expect(seen[0]).toContain("relaydesk:test:owner:owner-id\r\n$5\r\n60000\r\n$3\r\n120\r\n");
  });

  it("times out stalled requests, falls back and probes after the cooldown", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const stalledSockets: Socket[] = [];
    let healthy = false;
    respondToRedis((_command, socket) => {
      if (healthy) socket.emit("data", Buffer.from(":0\r\n"));
      else stalledSockets.push(socket);
    });
    const limiter = createRateLimiter({ url, namespace: "relaydesk:test" });
    for (let i = 0; i < 2; i++) {
      const request = limiter.retryAfter("192.0.2.1", "account");
      await vi.advanceTimersByTimeAsync(89);
      expect(stalledSockets[i]?.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await request).toBeNull();
      expect(stalledSockets[i]?.destroyed).toBe(true);
    }
    expect(await limiter.status()).toBe("degraded");
    for (let i = 0; i < 8; i++) expect(await limiter.retryAfter("192.0.2.1", "account")).toBeNull();
    expect(await limiter.retryAfter("192.0.2.1", "account")).toBe(900);
    expect(createConnection).toHaveBeenCalledTimes(2);
    healthy = true;
    vi.advanceTimersByTime(3_000);
    expect(await limiter.status()).toBe("available");
    expect(createConnection).toHaveBeenCalledTimes(3);
  });
});
