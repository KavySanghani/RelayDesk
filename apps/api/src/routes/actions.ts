import {
  type ActionReceipt,
  type ApiError,
  actionSubmissionSchema,
  committedActionSchema,
  uuidSchema,
} from "@relaydesk/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { type installIdentity, matchesExpectedSession } from "../auth/identity.js";
import { getActionReceipt, getSubmittedReport, submitReport } from "../domain/actions.js";

const workspacePath = z.strictObject({ id: uuidSchema });
const actionPath = workspacePath.extend({ actionId: uuidSchema });
const errors = {
  AUTH_REQUIRED: [401, "Sign in to continue."],
  FORBIDDEN: [403, "The signed-in account has changed."],
  NOT_FOUND: [404, "Report or action not found."],
  ACTION_CONFLICT: [409, "This action or workspace already has a committed submission."],
  MUTATION_HASH_MISMATCH: [409, "The action ID was used with different input."],
  REVISION_CONFLICT: [409, "The workspace changed. Reload it and review the report again."],
  EPOCH_MISMATCH: [410, "The workspace was reinitialized. Reload it before reviewing again."],
  RESYNC_REQUIRED: [410, "Reload the workspace to continue."],
  GRANT_EXPIRED_UNAPPLIED: [410, "Reload the workspace to continue."],
  VALIDATION_ERROR: [422, "Invalid report submission."],
  DEPENDENCY_BLOCKED: [422, "Complete the review and resolve pending conflicts before submitting."],
  UNAVAILABLE: [503, "The submission outcome is unavailable."],
} as const;

function sendError(request: FastifyRequest, reply: FastifyReply, code: keyof typeof errors, reportPath?: string) {
  const [status, message] = errors[code];
  const details = reportPath === undefined ? undefined : { reportPath };
  const result = { error: { code, message, requestId: request.id, details } } satisfies ApiError;
  return reply.code(status).send(result);
}

function committed(request: FastifyRequest, receipt: ActionReceipt) {
  return { data: committedActionSchema.parse({ status: "committed", receipt }), meta: { requestId: request.id } };
}

export function installActionRoutes(api: FastifyInstance, pool: Pool, identity: ReturnType<typeof installIdentity>) {
  api.post("/api/v1/workspaces/:id/submit", { bodyLimit: 8 * 1024 }, async (request, reply) => {
    const principal = await identity.requireSession(request, reply, true);
    if (!principal) return reply;
    if (!matchesExpectedSession(request, principal)) return sendError(request, reply, "FORBIDDEN");
    const path = workspacePath.safeParse(request.params);
    if (!path.success) return sendError(request, reply, "NOT_FOUND");
    const input = actionSubmissionSchema.safeParse(request.body);
    if (!input.success || input.data.workspaceId !== path.data.id) return sendError(request, reply, "VALIDATION_ERROR");
    const execution = await submitReport(pool, principal, input.data);
    if (execution.kind === "rejected") return sendError(request, reply, execution.code);
    const result = execution.result;
    if ("receipt" in result) return committed(request, result.receipt);
    const reportPath = result.code === "ACTION_CONFLICT" ? `/app/w/${result.reportWorkspaceId}/report` : undefined;
    return sendError(request, reply, result.code, reportPath);
  });

  api.get("/api/v1/workspaces/:id/actions/:actionId", async (request, reply) => {
    const principal = await identity.requireSession(request, reply);
    if (!principal) return reply;
    if (!matchesExpectedSession(request, principal)) return sendError(request, reply, "FORBIDDEN");
    const path = actionPath.safeParse(request.params);
    if (!path.success) return sendError(request, reply, "NOT_FOUND");
    const result = await getActionReceipt(pool, principal, path.data.id, path.data.actionId);
    if ("code" in result) return sendError(request, reply, result.code);
    return committed(request, result.receipt);
  });

  api.get("/api/v1/workspaces/:id/report", async (request, reply) => {
    const principal = await identity.requireSession(request, reply);
    if (!principal) return reply;
    if (!matchesExpectedSession(request, principal)) return sendError(request, reply, "FORBIDDEN");
    const path = workspacePath.safeParse(request.params);
    if (!path.success) return sendError(request, reply, "NOT_FOUND");
    const result = await getSubmittedReport(pool, principal, path.data.id);
    if ("code" in result) return sendError(request, reply, result.code);
    return { data: result.report, meta: { requestId: request.id } };
  });
}
