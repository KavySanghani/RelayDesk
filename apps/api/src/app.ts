import { randomUUID } from "node:crypto";
import type { ApiError } from "@relaydesk/contracts";
import Fastify, { errorCodes } from "fastify";

type OptionalStatus = "available" | "degraded" | "disabled";
export function buildApi({ checkReadiness, optionalServices, trustedProxy, logDiagnostics = false }: {
  checkReadiness: () => Promise<boolean>;
  optionalServices?: () => Promise<{ redis: OptionalStatus; intelligence: OptionalStatus }>;
  trustedProxy?: string;
  logDiagnostics?: boolean;
}) {
  const api = Fastify({
    bodyLimit: 256 * 1024,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    logger: logDiagnostics,
    trustProxy: trustedProxy || false,
    disableRequestLogging: true,
  });

  api.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id).header("cache-control", "no-store");
  });
  api.addHook("onResponse", async (request, reply) => {
    request.log.info({ route: request.routeOptions.url || "unmatched", requestId: request.id,
      status: reply.statusCode, durationMs: Math.round(reply.elapsedTime) }, "HTTP request completed");
  });
  api.setNotFoundHandler((request, reply) => {
    const result = {
      error: { code: "NOT_FOUND", message: "Route not found.", requestId: request.id },
    } satisfies ApiError;
    return reply.code(404).send(result);
  });
  api.setErrorHandler((error, request, reply) => {
    if (error instanceof errorCodes.FST_ERR_CTP_BODY_TOO_LARGE) {
      const result = {
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Request exceeds the byte limit.",
          requestId: request.id,
        },
      } satisfies ApiError;
      return reply.code(413).send(result);
    }
    const status = error && typeof error === "object" && "statusCode" in error
      ? error.statusCode
      : undefined;
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 500) {
      const result = {
        error: { code: "VALIDATION_ERROR", message: "Invalid request.", requestId: request.id },
      } satisfies ApiError;
      return reply.code(status).send(result);
    }
    const result = {
      error: { code: "UNAVAILABLE", message: "API unavailable.", requestId: request.id },
    } satisfies ApiError;
    return reply.code(503).send(result);
  });

  api.get("/api/v1/health/live", () => ({ status: "ok", service: "api" }));
  api.get("/api/v1/health/ready", async (request, reply) => {
    const [ready, optional] = await Promise.all([
      checkReadiness().catch(() => false), optionalServices?.().catch(() => ({ redis: "degraded", intelligence: "degraded" })),
    ]);
    if (optional && (optional.redis === "degraded" || optional.intelligence === "degraded")) {
      request.log.warn({ requestId: request.id, optional }, "Optional services degraded");
    }
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ok" : "unavailable", service: "api", ...(optional && { optional }) });
  });
  return api;
}
