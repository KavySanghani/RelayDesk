import {
  type ApiError, expectedOwnerHeader, expectedSessionHeader, mutationSchema, pullDeviceIdSchema, pullQuerySchema,
  pushRequestEnvelopeSchema, type PushResponse, pushResponseSchema, rebootstrapRequestSchema,
  syncDeviceIdHeader, terminalMutationOutcomeSchema, uuidSchema,
} from "@relaydesk/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { type installIdentity, matchesExpectedSession } from "../auth/identity.js";
import { patchWorkspace } from "../domain/patches.js";
import type { CommandGrant, CommandPrincipal, CommandRejection } from "../domain/types.js";
import { pullChanges } from "../sync/pull.js";
import { rebootstrapOwner } from "../sync/rebootstrap.js";
import type { SyncTokens } from "../sync/tokens.js";
import { installConflictRoutes } from "./conflicts.js";

type Item = PushResponse["results"][number];

const errors = {
  FORBIDDEN: { status: 403, message: "The signed-in account has changed." },
  AUTH_REQUIRED: { status: 401, message: "Sign in to continue." },
  RESYNC_REQUIRED: { status: 410, message: "A fresh synchronization snapshot is required." },
  EPOCH_MISMATCH: { status: 410, message: "The synchronization epoch has changed." },
  VALIDATION_ERROR: { status: 422, message: "Invalid synchronization request." },
  PAYLOAD_TOO_LARGE: { status: 413, message: "The synchronization snapshot exceeds the byte or workspace limit." },
  UNAVAILABLE: { status: 503, message: "Synchronization is unavailable." },
} as const;

function sendError(request: FastifyRequest, reply: FastifyReply, code: keyof typeof errors) {
  const error = errors[code];
  return reply.code(error.status).send({ error: { code, message: error.message, requestId: request.id } } satisfies ApiError);
}

function rejectedItem(code: CommandRejection): Item["result"] {
  switch (code) {
    case "NOT_FOUND": return { outcome: "forbidden", code };
    case "MUTATION_HASH_MISMATCH": return { outcome: "validation_error", code };
    default: return { outcome: "retryable", code };
  }
}

async function pushItem(pool: Pool, principal: CommandPrincipal, raw: unknown, grant: CommandGrant): Promise<Item> {
  const parsed = mutationSchema.safeParse(raw);
  if (!parsed.success) {
    const suppliedId = raw !== null && typeof raw === "object" && "mutationId" in raw ? raw.mutationId : undefined;
    return {
      mutationId: uuidSchema.safeParse(suppliedId).data ?? null,
      result: { outcome: "validation_error", code: "VALIDATION_ERROR" },
    };
  }
  const mutationId = parsed.data.mutationId;
  const response = await patchWorkspace(pool, principal, parsed.data, grant);
  if (response.kind === "rejected") return { mutationId, result: rejectedItem(response.code) };
  if (response.kind === "duplicate") {
    return { mutationId, result: { outcome: "duplicate", original: terminalMutationOutcomeSchema.parse(response.result) } };
  }
  return { mutationId, result: response.result };
}

export function installSyncRoutes(api: FastifyInstance, pool: Pool, identity: ReturnType<typeof installIdentity>, tokens: SyncTokens) {
  installConflictRoutes(api, pool, identity, tokens);
  api.post("/api/v1/sync/rebootstrap", { bodyLimit: 1024 }, async (request, reply) => {
    const principal = await identity.requireSession(request, reply, true);
    if (!principal) return reply;
    if (request.headers[expectedOwnerHeader] !== principal.userId
      || request.headers[expectedSessionHeader] !== principal.sessionId) {
      return sendError(request, reply, "FORBIDDEN");
    }
    const input = rebootstrapRequestSchema.safeParse(request.body);
    if (!input.success) return sendError(request, reply, "VALIDATION_ERROR");
    const result = await rebootstrapOwner(pool, principal, tokens, input.data.deviceId, request.id);
    if (result.kind === "rejected") return sendError(request, reply, result.code);
    return { data: result.data, meta: { requestId: request.id } };
  });

  api.post("/api/v1/sync/push", async (request, reply) => {
    const startedAt = performance.now();
    const principal = await identity.requireSession(request, reply, true);
    if (!principal) return reply;
    if (!matchesExpectedSession(request, principal)) return sendError(request, reply, "FORBIDDEN");
    const input = pushRequestEnvelopeSchema.safeParse(request.body);
    if (!input.success) return sendError(request, reply, "VALIDATION_ERROR");
    const grant = tokens.verifyReplayGrant(input.data.replayGrant, principal.userId, input.data.deviceId);
    if (!grant) return sendError(request, reply, "RESYNC_REQUIRED");

    const results: Item[] = [];
    for (const raw of input.data.mutations) results.push(await pushItem(pool, principal, raw, grant));
    const data = pushResponseSchema.parse({ results });
    request.log.info({ requestId: request.id, durationMs: Math.round(performance.now() - startedAt), mutations: results.length }, "Sync push");
    return { data, meta: { requestId: request.id } };
  });

  api.get("/api/v1/sync/pull", async (request, reply) => {
    const startedAt = performance.now();
    const principal = await identity.requireSession(request, reply);
    if (!principal) return reply;
    if (!matchesExpectedSession(request, principal)) return sendError(request, reply, "FORBIDDEN");
    const device = pullDeviceIdSchema.safeParse(request.headers[syncDeviceIdHeader]);
    if (!device.success) return sendError(request, reply, "VALIDATION_ERROR");
    const query = pullQuerySchema.safeParse(request.query);
    if (!query.success) {
      return sendError(request, reply, query.error.issues.some(({ path }) => path[0] === "cursor") ? "RESYNC_REQUIRED" : "VALIDATION_ERROR");
    }
    const { cursor, limit } = query.data;
    const result = await pullChanges(pool, principal, tokens, {
      deviceId: device.data, requestId: request.id,
      ...(cursor === undefined ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit }),
    });
    if (result.kind === "rejected") return sendError(request, reply, result.code);
    request.log.info({
      requestId: request.id, durationMs: Math.round(performance.now() - startedAt), changes: result.data.changes.length,
      hasMore: result.data.hasMore,
    }, "Sync pull");
    return { data: result.data, meta: { requestId: request.id } };
  });
}
