import { type ApiError, reviewerCommandAckSchema, reviewerCommandSchema, uuidSchema } from "@relaydesk/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { type installIdentity, matchesExpectedSession } from "../auth/identity.js";
import { createLocalIdentityRateLimiter } from "../auth/rate-limit.js";
import { changeReviewer, readReviewerList, readReviewerWorkspace } from "../domain/reviewers.js";

type Identity = ReturnType<typeof installIdentity>;
const workspacePath = z.strictObject({ id: uuidSchema });
const cursorQuery = z.strictObject({ after: uuidSchema.optional() });

function sendError(
  reply: FastifyReply, request: FastifyRequest, status: number, code: ApiError["error"]["code"], message: string,
  details?: ApiError["error"]["details"],
) {
  return reply.code(status).send({ error: { code, message, requestId: request.id, ...(details && { details }) } } satisfies ApiError);
}

function missing(reply: FastifyReply, request: FastifyRequest) {
  return sendError(reply, request, 404, "NOT_FOUND", "Workspace not found.");
}

function sendRead<Data>(reply: FastifyReply, request: FastifyRequest, result:
  { kind: "ok"; data: Data } | { kind: "signed-out" } | { kind: "missing" }) {
  switch (result.kind) {
    case "ok": return reply.send({ data: result.data, meta: { requestId: request.id } });
    case "signed-out": return sendError(reply, request, 401, "AUTH_REQUIRED", "Sign in to continue.");
    case "missing": return missing(reply, request);
  }
}

export function installReviewerRoutes(api: FastifyInstance, pool: Pool, identity: Identity) {
  const grantLimiter = createLocalIdentityRateLimiter();

  for (const endpoint of ["review", "reviewers"] as const) {
    api.get(`/api/v1/workspaces/:id/${endpoint}`, async (request, reply) => {
      const session = await identity.requireSession(request, reply);
      if (!session) return reply;
      if (!matchesExpectedSession(request, session)) {
        return sendError(reply, request, 403, "FORBIDDEN", "The signed-in account has changed.");
      }
      const path = workspacePath.safeParse(request.params);
      if (!path.success) return missing(reply, request);
      if (endpoint === "review") {
        return sendRead(reply, request, await readReviewerWorkspace(pool, session, path.data.id));
      }
      const query = cursorQuery.safeParse(request.query);
      if (!query.success) return sendError(reply, request, 422, "VALIDATION_ERROR", "Invalid reviewer page.");
      return sendRead(reply, request, await readReviewerList(pool, session, path.data.id, query.data.after ?? null));
    });
  }

  api.post("/api/v1/workspaces/:id/reviewers", { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const session = await identity.requireSession(request, reply, true);
    if (!session) return reply;
    if (!matchesExpectedSession(request, session)) {
      return sendError(reply, request, 403, "FORBIDDEN", "The signed-in account has changed.");
    }
    const path = workspacePath.safeParse(request.params);
    if (!path.success) return missing(reply, request);
    const input = reviewerCommandSchema.safeParse(request.body);
    if (!input.success) return sendError(reply, request, 422, "VALIDATION_ERROR", "Invalid reviewer change.");
    if (input.data.operation === "grant") {
      const retryAfterSeconds = await grantLimiter.retryAfter(request.ip, session.userId);
      if (retryAfterSeconds !== null) {
        reply.header("retry-after", String(retryAfterSeconds));
        return sendError(reply, request, 429, "RATE_LIMITED", "Too many sharing attempts.", { retryAfterSeconds });
      }
    }
    const result = await changeReviewer(pool, session, path.data.id, input.data);
    if (result.kind === "rejected") {
      switch (result.code) {
        case "AUTH_REQUIRED": return sendError(reply, request, 401, result.code, "Sign in to continue.");
        case "NOT_FOUND": return missing(reply, request);
        case "MUTATION_HASH_MISMATCH": return sendError(reply, request, 409, result.code, "The sharing request already used different input.");
        case "UNAVAILABLE": return sendError(reply, request, 503, result.code, "The sharing outcome is unavailable.");
        default: return sendError(reply, request, 410, result.code, "Refresh sharing before trying again.");
      }
    }
    if (result.result.outcome === "invalid_account") {
      return sendError(reply, request, 422, "VALIDATION_ERROR", "Use the email of another existing RelayDesk account.");
    }
    const { email, operation } = input.data;
    return reply.send({ data: reviewerCommandAckSchema.parse({ email, operation }), meta: { requestId: request.id } });
  });
}
