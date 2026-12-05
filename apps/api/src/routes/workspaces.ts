import {
  type ApiError,
  completeWorkspaceProjectionSchema,
  uuidSchema,
  workspaceInfoSchema,
  workspaceEnrichmentSchema,
} from "@relaydesk/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { type installIdentity, matchesExpectedSession } from "../auth/identity.js";
import { withTransaction } from "../db/connection.js";
import { readWorkspace, readWorkspaceEntities } from "../db/repository.js";
import { loadCheckoutDataset } from "../domain/dataset.js";
import { readOwnerResume } from "../domain/resume.js";
import { readWorkspaceList } from "../domain/reviewers.js";
import type { createIntelligenceClient } from "../integrations/intelligence.js";
import type { CommandExecution } from "../domain/types.js";
import {
  archiveWorkspace, createWorkspace, createWorkspaceSchema,
  restoreWorkspace, workspaceLifecycleSchema,
} from "../domain/workspaces.js";

type Identity = ReturnType<typeof installIdentity>;
type ErrorCode = ApiError["error"]["code"];

function errorResponse(reply: FastifyReply, request: FastifyRequest, status: number, code: ErrorCode, message: string) {
  return reply.code(status).send({ error: { code, message, requestId: request.id } } satisfies ApiError);
}

function success(reply: FastifyReply, request: FastifyRequest, status: number, data: unknown) {
  return reply.code(status).send({ data, meta: { requestId: request.id } });
}

function rejected(reply: FastifyReply, request: FastifyRequest, result: CommandExecution<unknown>) {
  if (result.kind !== "rejected") throw new Error("Expected a rejected command.");
  switch (result.code) {
    case "AUTH_REQUIRED":
      return errorResponse(reply, request, 401, result.code, "Sign in to continue.");
    case "NOT_FOUND":
      return errorResponse(reply, request, 404, result.code, "Workspace not found.");
    case "MUTATION_HASH_MISMATCH":
      return errorResponse(reply, request, 409, result.code, "The action was already used with different input.");
    case "RESYNC_REQUIRED":
    case "GRANT_EXPIRED_UNAPPLIED":
    case "EPOCH_MISMATCH":
      return errorResponse(reply, request, 410, result.code, "Reload the workspace before trying again.");
    case "UNAVAILABLE":
      return errorResponse(reply, request, 503, result.code, "The command outcome is unavailable.");
  }
}

export function installWorkspaceRoutes(api: FastifyInstance, pool: Pool, identity: Identity, intelligence?: ReturnType<typeof createIntelligenceClient>) {
  const dataset = loadCheckoutDataset();
  const workspacePath = z.strictObject({ id: uuidSchema });
  const workspaceListQuery = z.strictObject({ after: uuidSchema.optional() });

  api.get("/api/v1/workspaces/:id/enrichment", async (request, reply) => {
    const session = await identity.requireSession(request, reply);
    if (!session) return reply;
    if (!matchesExpectedSession(request, session)) return errorResponse(reply, request, 403, "FORBIDDEN", "The signed-in account has changed.");
    const path = workspacePath.safeParse(request.params);
    if (!path.success) return errorResponse(reply, request, 404, "NOT_FOUND", "Workspace not found.");
    const result = await readOwnerResume(pool, session, path.data.id, dataset);
    if (result.kind === "rejected") {
      const statuses = { AUTH_REQUIRED: 401, NOT_FOUND: 404, UNAVAILABLE: 503, PAYLOAD_TOO_LARGE: 413 } as const;
      return errorResponse(reply, request, statuses[result.code], result.code, "Workspace analysis is unavailable.");
    }
    const enrichment = await intelligence?.enrich(result.data, dataset, request.id)
      ?? { workspaceId: path.data.id, digest: "fallback", scenario: "fallback" };
    return success(reply, request, 200, workspaceEnrichmentSchema.parse(enrichment));
  });

  api.get("/api/v1/workspaces", async (request, reply) => {
    const session = await identity.requireSession(request, reply);
    if (!session) return reply;
    if (!matchesExpectedSession(request, session)) {
      return errorResponse(reply, request, 403, "FORBIDDEN", "The signed-in account has changed.");
    }
    const query = workspaceListQuery.safeParse(request.query);
    if (!query.success) return errorResponse(reply, request, 422, "VALIDATION_ERROR", "Invalid workspace page.");
    const data = await readWorkspaceList(pool, session, query.data.after ?? null);
    if (data === null) return errorResponse(reply, request, 401, "AUTH_REQUIRED", "Sign in to continue.");
    return success(reply, request, 200, data);
  });

  api.post("/api/v1/workspaces", async (request, reply) => {
    const session = await identity.requireSession(request, reply, true);
    if (!session) return reply;
    const input = createWorkspaceSchema.safeParse(request.body);
    if (!input.success) return errorResponse(reply, request, 422, "VALIDATION_ERROR", "Invalid investigation details.");
    const result = await createWorkspace(pool, session, input.data);
    if (result.kind === "rejected") return rejected(reply, request, result);
    if (result.result.outcome !== "applied") {
      return errorResponse(reply, request, 409, "WORKSPACE_LIMIT", "The account has reached its workspace limit.");
    }
    return success(reply, request, result.kind === "duplicate" ? 200 : 201, result.result.projection);
  });

  api.get("/api/v1/workspaces/:id", async (request, reply) => {
    const session = await identity.requireSession(request, reply);
    if (!session) return reply;
    if (!matchesExpectedSession(request, session)) {
      return errorResponse(reply, request, 403, "FORBIDDEN", "The signed-in account has changed.");
    }
    const path = workspacePath.safeParse(request.params);
    if (!path.success) return errorResponse(reply, request, 404, "NOT_FOUND", "Workspace not found.");
    const value = await withTransaction(pool, async (client) => {
      const activeSession = await client.query(
        "SELECT 1 FROM auth_sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()",
        [session.sessionId, session.userId],
      );
      if (activeSession.rowCount !== 1) return { status: "signed-out" } as const;
      const workspace = await readWorkspace(client, path.data.id);
      if (workspace?.ownerId !== session.userId) return { status: "missing" } as const;
      const { ownerId: _owner, ...wireWorkspace } = workspace;
      return {
        status: "ok",
        data: completeWorkspaceProjectionSchema.parse({
          workspace: wireWorkspace, entities: await readWorkspaceEntities(client, path.data.id),
        }),
      } as const;
    }, "repeatable read");
    if (value.status === "signed-out") return errorResponse(reply, request, 401, "AUTH_REQUIRED", "Sign in to continue.");
    if (value.status === "missing") return errorResponse(reply, request, 404, "NOT_FOUND", "Workspace not found.");
    return success(reply, request, 200, value.data);
  });

  api.get("/api/v1/workspaces/:id/resume", async (request, reply) => {
    const session = await identity.requireSession(request, reply);
    if (!session) return reply;
    if (!matchesExpectedSession(request, session)) {
      return errorResponse(reply, request, 403, "FORBIDDEN", "The signed-in account has changed.");
    }
    const path = workspacePath.safeParse(request.params);
    if (!path.success) return errorResponse(reply, request, 404, "NOT_FOUND", "Workspace not found.");
    const result = await readOwnerResume(pool, session, path.data.id, dataset);
    if (result.kind === "ok") return success(reply, request, 200, result.data);
    switch (result.code) {
      case "AUTH_REQUIRED":
        return errorResponse(reply, request, 401, result.code, "Sign in to continue.");
      case "NOT_FOUND":
        return errorResponse(reply, request, 404, result.code, "Workspace not found.");
      case "UNAVAILABLE":
        return errorResponse(reply, request, 503, result.code, "The workspace recovery data is unavailable.");
      case "PAYLOAD_TOO_LARGE":
        return errorResponse(reply, request, 413, result.code, "The workspace exceeds the recovery byte limit.");
    }
  });

  for (const [action, run] of [["archive", archiveWorkspace], ["restore", restoreWorkspace]] as const) {
    api.post(`/api/v1/workspaces/:id/${action}`, async (request, reply) => {
      const session = await identity.requireSession(request, reply, true);
      if (!session) return reply;
      const path = workspacePath.safeParse(request.params);
      if (!path.success) return errorResponse(reply, request, 404, "NOT_FOUND", "Workspace not found.");
      const input = workspaceLifecycleSchema.safeParse(request.body);
      if (!input.success) return errorResponse(reply, request, 422, "VALIDATION_ERROR", "Invalid lifecycle command.");
      const result = await run(pool, session, path.data.id, input.data);
      if (result.kind === "rejected") return rejected(reply, request, result);
      if (result.result.outcome !== "applied") {
        return errorResponse(reply, request, 409, "REVISION_CONFLICT", "The workspace changed. Reload and review it.");
      }
      return success(reply, request, 200, { workspace: workspaceInfoSchema.parse(result.result.projection) });
    });
  }

  api.get("/api/v1/datasets/:version", async (request, reply) => {
    if (!await identity.requireSession(request, reply)) return reply;
    const parsed = z.strictObject({ version: z.literal("1") }).safeParse(request.params);
    if (!parsed.success) return errorResponse(reply, request, 404, "NOT_FOUND", "Dataset version not found.");
    return success(reply, request, 200, { dataset });
  });
}
