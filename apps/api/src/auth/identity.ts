import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { hash, hashSync, verify } from "@node-rs/argon2";
import { accountEmailSchema, type ApiError, boundedText, expectedOwnerHeader, expectedSessionHeader, uuidSchema } from "@relaydesk/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { withTransaction } from "../db/connection.js";
import { revokeOwnerSession } from "../domain/executor.js";
import {
  activeChallenge,
  challengeTtlSeconds,
  cookieNames,
  csrfToken,
  newChallenge,
  newOpaqueToken,
  serializeCookie,
  sessionToken,
  sessionTtlSeconds,
  validCsrfToken,
} from "./cookies.js";
import { type ApiRateLimiter, createLocalApiRateLimiter } from "./rate-limit.js";

export interface IdentityConfig {
  trustedOrigin: string;
  allowInsecureLoopback: boolean;
  csrfSecret: string;
  rateLimiter?: ApiRateLimiter;
  rateLimitSecret?: string;
}

export interface VerifiedSession {
  userId: string;
  sessionId: string;
  email: string;
}

export function matchesExpectedSession(request: FastifyRequest, session: { userId: string; sessionId: string }): boolean {
  const owner = request.headers[expectedOwnerHeader];
  const instance = request.headers[expectedSessionHeader];
  return (owner === undefined || uuidSchema.safeParse(owner).data === session.userId)
    && (instance === undefined || uuidSchema.safeParse(instance).data === session.sessionId);
}

interface UserRow {
  id: string;
  email_normalized: string;
}

interface PasswordRow extends UserRow {
  password_hash: string;
}

const authPath = "/api/v1/auth";
const loginFailure = "Email or password is incorrect.";
// The pinned implementation defaults to Argon2id and PHC version 19.
const passwordOptions = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};
const credentialsSchema = z.strictObject({
  email: accountEmailSchema,
  password: boundedText(128, 12),
});

function verifyConfig(config: IdentityConfig): boolean {
  let origin: URL;
  try {
    origin = new URL(config.trustedOrigin);
  } catch {
    throw new Error("Identity requires a valid trusted origin.");
  }
  if (origin.origin !== config.trustedOrigin) {
    throw new Error("Trusted origin must be a canonical scheme, host, and port.");
  }
  const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const localHttp = origin.protocol === "http:" && localHosts.has(origin.hostname);
  if (config.allowInsecureLoopback ? !localHttp : origin.protocol !== "https:") {
    throw new Error("Identity requires HTTPS or explicitly configured loopback HTTP.");
  }
  if (Buffer.byteLength(config.csrfSecret, "utf8") < 32 || !config.csrfSecret.trim()) {
    throw new Error("Identity requires a server CSRF secret of at least 32 bytes.");
  }
  return origin.protocol === "https:";
}

function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: ApiError["error"]["code"],
  message: string,
  details?: ApiError["error"]["details"],
): void {
  reply.code(status).send({
    error: {
      code, message, requestId: request.id, ...(details === undefined ? {} : { details }),
    },
  } satisfies ApiError);
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token, "ascii").digest("hex");
}

function epochSeconds(): number {
  return Math.floor(Date.now() / 1_000);
}

async function findSession(pool: Pool, hashedToken: string): Promise<VerifiedSession | null> {
  const { rows } = await pool.query<VerifiedSession>(
    'SELECT u.id AS "userId", s.id AS "sessionId", u.email_normalized AS email'
      + " FROM auth_sessions s JOIN users u ON u.id = s.user_id"
      + " WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()",
    [hashedToken],
  );
  return rows[0] ?? null;
}

async function insertSession(client: PoolClient, userId: string, hashedToken: string): Promise<void> {
  await client.query(
    `INSERT INTO auth_sessions (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + $3::integer * interval '1 second')`,
    [userId, hashedToken, sessionTtlSeconds],
  );
}

function sendUser(reply: FastifyReply, request: FastifyRequest, status: number, id: string, email: string) {
  return reply.code(status).send({ data: { user: { id, email } }, meta: { requestId: request.id } });
}

export function installIdentity(api: FastifyInstance, pool: Pool, config: IdentityConfig) {
  const secure = verifyConfig(config);
  const cookies = cookieNames(secure);
  const limiter = config.rateLimiter ?? createLocalApiRateLimiter();
  const rateLimitSecret = config.rateLimitSecret ?? config.csrfSecret;
  // Verify one synthetic hash for unknown users to keep the login failure path comparable.
  const dummyHash = hashSync(randomBytes(32), passwordOptions);

  function setNewSession(reply: FastifyReply, token: string): void {
    reply.header("set-cookie", [
      serializeCookie(cookies.session, token, sessionTtlSeconds, secure),
      serializeCookie(cookies.preLogin, "", 0, secure),
    ]);
  }

  async function currentSession(request: FastifyRequest): Promise<{
    session: VerifiedSession | null;
    hashedToken: string | null;
  }> {
    const raw = sessionToken(request.headers.cookie, cookies.session);
    if (raw === null) return { session: null, hashedToken: null };
    const hashedToken = tokenHash(raw);
    return { session: await findSession(pool, hashedToken), hashedToken };
  }

  function checkCsrf(
    request: FastifyRequest,
    reply: FastifyReply,
    purpose: "prelogin" | "session",
    value: string | null,
  ): boolean {
    if (request.headers.origin === config.trustedOrigin && value !== null &&
        validCsrfToken(request.headers["x-csrf-token"], csrfToken(config.csrfSecret, purpose, value))) {
      return true;
    }
    sendError(reply, request, 403, "FORBIDDEN", "Origin or CSRF verification failed.");
    return false;
  }

  async function verifySignIn(request: FastifyRequest, reply: FastifyReply) {
    if (request.headers.origin !== config.trustedOrigin) {
      sendError(reply, request, 403, "FORBIDDEN", "Origin or CSRF verification failed.");
      return null;
    }
    const { session, hashedToken } = await currentSession(request);
    const challengeValue = session === null
      ? activeChallenge(request.headers.cookie, cookies.preLogin, epochSeconds())
      : hashedToken;
    if (!checkCsrf(request, reply, session === null ? "prelogin" : "session", challengeValue)) return null;

    const credentials = credentialsSchema.safeParse(request.body);
    if (!credentials.success) {
      sendError(reply, request, 422, "VALIDATION_ERROR", "Enter a valid email and a 12–128 character password.");
      return null;
    }
    const accountHash = createHmac("sha256", rateLimitSecret).update(
      `relaydesk-login-limit-v1:${credentials.data.email}`,
    ).digest("hex");
    const retryAfterSeconds = await limiter.retryAfter(request.ip, accountHash);
    if (retryAfterSeconds !== null) {
      reply.header("retry-after", String(retryAfterSeconds));
      sendError(reply, request, 429, "RATE_LIMITED", "Too many sign-in attempts.", { retryAfterSeconds });
      return null;
    }
    return { ...credentials.data, priorSession: session };
  }

  async function requireSession(
    request: FastifyRequest,
    reply: FastifyReply,
    unsafe = false,
  ): Promise<VerifiedSession | null> {
    const { session, hashedToken } = await currentSession(request);
    if (session === null) {
      sendError(reply, request, 401, "AUTH_REQUIRED", "Sign in to continue.");
      return null;
    }
    if (unsafe && !checkCsrf(request, reply, "session", hashedToken)) return null;
    if (!await allowAccountRequest(request, reply, session.userId)) return null;
    return session;
  }

  async function allowAccountRequest(request: FastifyRequest, reply: FastifyReply, ownerId: string): Promise<boolean> {
    const retryAfterSeconds = await limiter.ownerRetryAfter(ownerId);
    if (retryAfterSeconds === null) return true;
    reply.header("retry-after", String(retryAfterSeconds));
    sendError(reply, request, 429, "RATE_LIMITED", "Too many account requests.", { retryAfterSeconds });
    return false;
  }

  api.get(`${authPath}/csrf`, async (request, reply) => {
    if (request.headers.origin !== undefined && request.headers.origin !== config.trustedOrigin) {
      return sendError(reply, request, 403, "FORBIDDEN", "Origin or CSRF verification failed.");
    }
    const { session, hashedToken } = await currentSession(request);
    if (request.headers[expectedOwnerHeader] !== undefined || request.headers[expectedSessionHeader] !== undefined) {
      if (session === null) return sendError(reply, request, 401, "AUTH_REQUIRED", "Sign in to continue.");
      if (!matchesExpectedSession(request, session)) {
        return sendError(reply, request, 403, "FORBIDDEN", "The signed-in account has changed.");
      }
    }
    if (session !== null && hashedToken !== null) {
      if (!await allowAccountRequest(request, reply, session.userId)) return reply;
      return { data: { csrfToken: csrfToken(config.csrfSecret, "session", hashedToken) }, meta: { requestId: request.id } };
    }
    const now = epochSeconds();
    const existing = activeChallenge(request.headers.cookie, cookies.preLogin, now);
    const value = existing ?? newChallenge(now);
    if (existing === null) {
      reply.header("set-cookie", serializeCookie(cookies.preLogin, value, challengeTtlSeconds, secure));
    }
    return { data: { csrfToken: csrfToken(config.csrfSecret, "prelogin", value) }, meta: { requestId: request.id } };
  });

  api.post(`${authPath}/register`, { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const input = await verifySignIn(request, reply);
    if (!input) return;
    const passwordHash = await hash(input.password, passwordOptions);
    const token = newOpaqueToken();
    const user = await withTransaction(pool, async (client) => {
      const { rows } = await client.query<UserRow>(
        "INSERT INTO users (id, email_normalized, password_hash) VALUES ($1, $2, $3)"
          + " ON CONFLICT (email_normalized) DO NOTHING RETURNING id, email_normalized",
        [randomUUID(), input.email, passwordHash],
      );
      const created = rows[0];
      if (!created) return null;
      await client.query("INSERT INTO user_sync_counters (owner_id) VALUES ($1)", [created.id]);
      await insertSession(client, created.id, tokenHash(token));
      return created;
    });
    if (user === null) {
      return sendError(reply, request, 422, "VALIDATION_ERROR", "Unable to register with those credentials.");
    }
    setNewSession(reply, token);
    return sendUser(reply, request, 201, user.id, user.email_normalized);
  });

  api.post(`${authPath}/login`, { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const input = await verifySignIn(request, reply);
    if (!input) return;
    const { rows } = await pool.query<PasswordRow>(
      "SELECT id, email_normalized, password_hash FROM users WHERE email_normalized = $1",
      [input.email],
    );
    const user = rows[0];
    const valid = await verify(user?.password_hash ?? dummyHash, input.password);
    if (!user || !valid) return sendError(reply, request, 401, "AUTH_REQUIRED", loginFailure);

    const token = newOpaqueToken();
    const sessionCreated = await withTransaction(pool, async (client) => {
      const counter = await client.query(
        "SELECT owner_id FROM user_sync_counters WHERE owner_id = $1 FOR UPDATE",
        [user.id],
      );
      if (counter.rowCount !== 1) return false;
      if (input.priorSession?.userId === user.id) {
        await client.query(
          "UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, clock_timestamp()) WHERE user_id = $1 AND id = $2",
          [user.id, input.priorSession.sessionId],
        );
      }
      await insertSession(client, user.id, tokenHash(token));
      return true;
    });
    if (!sessionCreated) return sendError(reply, request, 503, "UNAVAILABLE", "API unavailable.");
    setNewSession(reply, token);
    return sendUser(reply, request, 200, user.id, user.email_normalized);
  });

  api.get(`${authPath}/me`, async (request, reply) => {
    const session = await requireSession(request, reply);
    if (session !== null) {
      if (!matchesExpectedSession(request, session)) {
        return sendError(reply, request, 403, "FORBIDDEN", "The signed-in account has changed.");
      }
      return reply.send({
        data: { user: { id: session.userId, email: session.email }, sessionInstance: session.sessionId },
        meta: { requestId: request.id },
      });
    }
  });

  api.post(`${authPath}/logout`, async (request, reply) => {
    const session = await requireSession(request, reply, true);
    if (session === null) return;
    if (!matchesExpectedSession(request, session)) {
      return sendError(reply, request, 403, "FORBIDDEN", "The signed-in account has changed.");
    }
    const result = await revokeOwnerSession(pool, session);
    if (result === "unavailable") return sendError(reply, request, 503, "UNAVAILABLE", "API unavailable.");
    if (result === "not_found") return sendError(reply, request, 401, "AUTH_REQUIRED", "Sign in to continue.");
    return reply.header("set-cookie", [
      serializeCookie(cookies.session, "", 0, secure),
      serializeCookie(cookies.preLogin, "", 0, secure),
    ]).code(204).send();
  });

  return { requireSession };
}
