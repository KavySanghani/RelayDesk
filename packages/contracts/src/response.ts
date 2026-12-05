import { z } from "zod";
import { boundedText } from "./scalars.js";

export const healthStatusSchema = z.strictObject({ status: z.enum(["ok", "unavailable"]) });
const optionalServiceStatus = z.enum(["available", "degraded", "disabled"]);
export const apiHealthSchema = healthStatusSchema.extend({
  service: z.literal("api"), optional: z.strictObject({ redis: optionalServiceStatus, intelligence: optionalServiceStatus }).optional(),
});
export const requestIdSchema = z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/);
export const expectedOwnerHeader = "x-relaydesk-expected-owner";
export const expectedSessionHeader = "x-relaydesk-expected-session";

export function successResponseSchema<Data extends z.ZodType>(data: Data) {
  return z.strictObject({ data, meta: z.strictObject({ requestId: requestIdSchema }) });
}

export const errorCodeSchema = z.enum([
  "AUTH_REQUIRED", "FORBIDDEN", "NOT_FOUND", "VALIDATION_ERROR", "REVISION_CONFLICT",
  "MUTATION_HASH_MISMATCH", "ACTION_CONFLICT", "RESYNC_REQUIRED", "RATE_LIMITED",
  "UNAVAILABLE", "WORKSPACE_LIMIT", "PAYLOAD_TOO_LARGE", "DEPENDENCY_BLOCKED",
  "EPOCH_MISMATCH", "GRANT_EXPIRED_UNAPPLIED", "CONFLICT_RESOLVED", "NOT_IMPLEMENTED",
]);

const publicErrorDetailsSchema = z.strictObject({
  field: boundedText(160).optional(),
  reportPath: z.string().regex(/^\/app\/w\/[0-9a-f-]{36}\/report$/).optional(),
  retryAfterSeconds: z.int().min(1).max(86_400).optional(),
});

export const apiErrorSchema = z.strictObject({
  error: z.strictObject({
    code: errorCodeSchema,
    message: boundedText(500, 1),
    details: publicErrorDetailsSchema.optional(),
    requestId: requestIdSchema,
  }),
});

export type ApiError = z.infer<typeof apiErrorSchema>;
