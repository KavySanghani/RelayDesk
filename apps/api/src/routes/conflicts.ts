import {
  type ApiError, conflictListQuerySchema, conflictResolutionSchema, uuidSchema,
} from "@relaydesk/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { type installIdentity, matchesExpectedSession } from "../auth/identity.js";
import { getConflict, listOpenConflicts, resolveConflict } from "../domain/conflicts.js";
import type { SyncTokens } from "../sync/tokens.js";

const conflictPath = z.strictObject({ id: uuidSchema });
const errors = {
  AUTH_REQUIRED: [401, "Sign in to continue."],
  FORBIDDEN: [403, "The signed-in account has changed."],
  NOT_FOUND: [404, "Conflict not found."],
  RESYNC_REQUIRED: [410, "Reload the open conflicts list to continue."],
  GRANT_EXPIRED_UNAPPLIED: [410, "Reload the conflict to continue."],
  EPOCH_MISMATCH: [410, "Reload the conflict to continue."],
  REVISION_CONFLICT: [409, "The server version changed. Reload the conflict and review it again."],
  CONFLICT_RESOLVED: [409, "This conflict has already been resolved."],
  MUTATION_HASH_MISMATCH: [409, "The resolution ID was already used with different input."],
  VALIDATION_ERROR: [422, "Invalid conflict request or unavailable resolution choice."],
  UNAVAILABLE: [503, "Conflict review is unavailable."],
} as const;

function sendError(request: FastifyRequest, reply: FastifyReply, code: keyof typeof errors) {
  const [status, message] = errors[code];
  return reply.code(status).send({ error: { code, message, requestId: request.id } } satisfies ApiError);
}

export function installConflictRoutes(
  api: FastifyInstance, pool: Pool, identity: ReturnType<typeof installIdentity>, tokens: SyncTokens,
) {
  api.get("/api/v1/sync/conflicts", async (request, reply) => {
    const principal = await identity.requireSession(request, reply);
    if (!principal) return reply;
    if (!matchesExpectedSession(request, principal)) return sendError(request, reply, "FORBIDDEN");
    const query = conflictListQuerySchema.safeParse(request.query);
    if (!query.success) return sendError(request, reply, "VALIDATION_ERROR");
    const result = await listOpenConflicts(pool, principal, tokens, query.data);
    if ("code" in result) return sendError(request, reply, result.code);
    return { data: result.data, meta: { requestId: request.id } };
  });

  api.get("/api/v1/sync/conflicts/:id", async (request, reply) => {
    const principal = await identity.requireSession(request, reply);
    if (!principal) return reply;
    if (!matchesExpectedSession(request, principal)) return sendError(request, reply, "FORBIDDEN");
    const path = conflictPath.safeParse(request.params);
    if (!path.success) return sendError(request, reply, "NOT_FOUND");
    const result = await getConflict(pool, principal, path.data.id);
    if ("code" in result) return sendError(request, reply, result.code);
    return { data: result.data, meta: { requestId: request.id } };
  });

  api.post("/api/v1/sync/conflicts/:id/resolve", { bodyLimit: 128 * 1024 }, async (request, reply) => {
    const principal = await identity.requireSession(request, reply, true);
    if (!principal) return reply;
    if (!matchesExpectedSession(request, principal)) return sendError(request, reply, "FORBIDDEN");
    const path = conflictPath.safeParse(request.params);
    if (!path.success) return sendError(request, reply, "NOT_FOUND");
    const input = conflictResolutionSchema.safeParse(request.body);
    if (!input.success) return sendError(request, reply, "VALIDATION_ERROR");
    const result = await resolveConflict(pool, principal, path.data.id, input.data);
    if (result.kind === "rejected") return sendError(request, reply, result.code);
    if ("code" in result.result) return sendError(request, reply, result.result.code);
    return { data: result.result.data, meta: { requestId: request.id } };
  });
}
