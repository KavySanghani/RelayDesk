import { createConnection, isIP } from "node:net";
import { connect as connectTls } from "node:tls";
import {
  type ApiRateLimiter,
  createLocalApiRateLimiter,
  ownerLimits,
  ownerWindowMs,
  signInLimits,
  signInWindowMs,
} from "../auth/rate-limit.js";

const timeoutMs = 90;
const cooldownMs = 3_000;
const maxPending = 32;
const rateLimitScript = `
local retry = 0
local current = {}
for i, key in ipairs(KEYS) do
  local value = redis.call('GET', key)
  if value then
    local ttl = redis.call('PTTL', key)
    local count = tonumber(value)
    if ttl < 0 or not count then return redis.error_reply('Invalid rate window') end
    current[i] = count
    if count >= tonumber(ARGV[i + 1]) then
      retry = math.max(retry, math.max(1, math.ceil(ttl / 1000)))
    end
  end
end
if retry > 0 then return retry end
for i, key in ipairs(KEYS) do
  if current[i] then
    redis.call('INCR', key)
  else
    redis.call('SET', key, 1, 'PX', ARGV[1])
  end
end
return 0
`;

interface RedisEndpoint {
  host: string;
  port: number;
  tls: boolean;
  setup: string[][];
}

function parseEndpoint(value: string): RedisEndpoint | null {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (!host || !["redis:", "rediss:"].includes(url.protocol) || url.search || url.hash) return null;
    if (!/^(?:\/[0-9]+|\/)?$/.test(url.pathname)) return null;
    const username = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    const setup: string[][] = [];
    if (username) setup.push(["AUTH", username, password]);
    else if (password) setup.push(["AUTH", password]);
    if (url.pathname.length > 1) setup.push(["SELECT", url.pathname.slice(1)]);
    return { host, port: Number(url.port || 6379), tls: url.protocol === "rediss:", setup };
  } catch {
    return null;
  }
}

function encodeCommand(args: string[]): string {
  const fields = args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join("");
  return `*${args.length}\r\n${fields}`;
}

// Only status lines for AUTH and SELECT, and an integer for EVAL, are accepted.
// A fresh bounded connection avoids retaining or replaying commands after a timeout.
function runScript(endpoint: RedisEndpoint, args: string[], maxRetrySeconds: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const { host, port, setup } = endpoint;
    const socket = endpoint.tls
      ? connectTls({ host, port, ...(isIP(host) ? {} : { servername: host }) })
      : createConnection({ host, port });
    let index = 0;
    let buffer = "";
    const deadline = setTimeout(fail, timeoutMs);

    function finish(result?: number) {
      clearTimeout(deadline);
      socket.destroy();
      if (result === undefined) reject(new Error("Redis rate limiter unavailable."));
      else resolve(result);
    }
    function fail() {
      finish();
    }
    function send() {
      socket.write(encodeCommand(setup[index] ?? args));
    }

    socket.once("error", fail);
    socket.once("end", fail);
    socket.once(endpoint.tls ? "secureConnect" : "connect", send);
    socket.on("data", (chunk: Buffer) => {
      if (buffer.length + chunk.length > 64) return fail();
      buffer += chunk.toString("latin1");
      if (!buffer.endsWith("\r\n")) return;
      if (index < setup.length) {
        if (buffer !== "+OK\r\n") return fail();
        buffer = "";
        index += 1;
        return send();
      }
      const match = /^:(0|[1-9][0-9]*)\r\n$/.exec(buffer);
      const value = Number(match?.[1]);
      if (!Number.isSafeInteger(value) || value > maxRetrySeconds) return fail();
      finish(value);
    });
  });
}

type RedisStatus = "disabled" | "available" | "degraded";

export function createRateLimiter({ url, namespace }: {
  url?: string | undefined;
  namespace: string;
}): ApiRateLimiter & { status(): Promise<RedisStatus> } {
  const fallback = createLocalApiRateLimiter();
  const configuredEndpoint = url && /^[a-z0-9][a-z0-9:_-]{0,63}$/i.test(namespace) ? parseEndpoint(url) : null;
  if (!configuredEndpoint) return { ...fallback, status: async () => url ? "degraded" : "disabled" };
  const endpoint = configuredEndpoint;

  let state: RedisStatus = "degraded";
  let failures = 0;
  let openUntil = 0;
  let generation = 0;
  let probing = false;
  let pending = 0;
  let healthCheck: Promise<RedisStatus> | undefined;

  async function execute(args: string[], maxRetrySeconds: number): Promise<number | undefined> {
    if (performance.now() < openUntil || probing || pending >= maxPending) return undefined;
    const recovery = openUntil > 0;
    if (recovery) probing = true;
    const previousGeneration = generation;
    pending += 1;
    try {
      const result = await runScript(endpoint, args, maxRetrySeconds);
      if (generation === previousGeneration) {
        state = "available";
        failures = 0;
        openUntil = 0;
      }
      return result;
    } catch {
      if (generation === previousGeneration) {
        state = "degraded";
        failures += 1;
        if (failures >= 2) {
          openUntil = performance.now() + cooldownMs;
          generation += 1;
        }
      }
      return undefined;
    } finally {
      pending -= 1;
      if (recovery) probing = false;
    }
  }

  async function retryAfter(
    limits: ReturnType<typeof ownerLimits>,
    windowMs: number,
    localCheck: () => number | null | Promise<number | null>,
  ): Promise<number | null> {
    const keys = limits.map(({ key }) => `${namespace}:${key}`);
    const result = await execute([
      "EVAL", rateLimitScript, String(keys.length), ...keys,
      String(windowMs), ...limits.map(({ limit }) => String(limit)),
    ], windowMs / 1000);
    if (result === undefined) return localCheck();
    if (result > 0) return result;
    // Retain a bounded local window for requests already admitted by this process.
    await localCheck();
    return null;
  }

  return {
    retryAfter: (ip, hash) =>
      retryAfter(signInLimits(ip, hash), signInWindowMs, () => fallback.retryAfter(ip, hash)),
    ownerRetryAfter: (ownerId) =>
      retryAfter(ownerLimits(ownerId), ownerWindowMs, () => fallback.ownerRetryAfter(ownerId)),
    status() {
      healthCheck ??= execute(["EVAL", rateLimitScript, "0"], 0)
        .then(() => state)
        .finally(() => { healthCheck = undefined; });
      return healthCheck;
    },
  };
}
