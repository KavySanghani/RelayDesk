import { epochSchema, revisionSchema, uuidSchema } from "@relaydesk/contracts";
import { z } from "zod";
import { adapterRegistry, restoreAdapterOrder } from "./registry.js";
import type { AdapterFieldResult, RecoveryFieldStatus } from "./types.js";

const fieldKeys = restoreAdapterOrder.flatMap((adapter) =>
  adapterRegistry[adapter].fields.map((field) => `${adapter}.${field}`));
const knownKeys = new Set(fieldKeys);
const statusSchema = z.enum(["exact", "adapted", "failed", "pending", "skipped", "blocked"]);
const sourceSchema = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("server"), revision: revisionSchema }),
  z.strictObject({ source: z.literal("local"), revision: revisionSchema.nullable(), mutationId: uuidSchema.optional() }),
]);

const defaultReasons: Record<RecoveryFieldStatus, string> = {
  exact: "The rendered value matches the captured value.",
  adapted: "The rendered state preserves the captured meaning.",
  failed: "The captured value could not be verified.",
  pending: "Verification is incomplete.",
  skipped: "The field is not applicable to the captured state.",
  blocked: "Workspace access is unavailable.",
};

const knownReasons = new Set([
  ...Object.values(defaultReasons),
  "The corresponding view is not mounted.",
  "The investigation opened in the Studio from its workspace overview.",
  "The original chart was unavailable. A valid chart is selected.",
  "The referenced dataset is unavailable.",
  "The saved time range is outside the referenced dataset.",
  "The saved zoom is outside the available time range.",
  "No relative scroll position was captured.",
  "The section was verified at a different relative scroll position on this layout.",
  "The rendered relative scroll position is within the recovery tolerance.",
  "The restored value could not be read.",
  "The restored view did not render.",
  "The saved target was unavailable. A visible Studio section was verified instead.",
  "The saved value could not be applied.",
  "The saved workspace could not be read.",
  "The UTF-16 selection was clamped to the available document.",
  "The workspace is unavailable.",
  "Invalid adapter data.",
  "Not applicable to the captured state.",
  "Rendered state did not match the recovery plan.",
  "Restore was interrupted before readback.",
  "Restore was interrupted.",
  "Saved state is unavailable.",
  "The selected chart is unavailable.",
  "Unsupported adapter schema version.",
]);

const reportFieldSchema = z.strictObject({
  key: z.string().refine((key) => knownKeys.has(key)),
  status: statusSchema,
  reason: z.string().refine((reason) => knownReasons.has(reason)),
  source: sourceSchema.optional(),
}).refine((field) => field.status !== "blocked" || field.source === undefined);

export const recoveryReportRecordSchema = z.strictObject({
  workspaceId: uuidSchema,
  deviceId: uuidSchema,
  generation: uuidSchema,
  epoch: epochSchema.nullable(),
  visibilityKey: z.string().max(512).optional(),
  savedAt: z.int().nonnegative(),
  fields: z.array(reportFieldSchema).max(knownKeys.size),
}).refine(({ fields }) => new Set(fields.map(({ key }) => key)).size === fields.length);

export type RecoveryReportRecord = z.infer<typeof recoveryReportRecordSchema>;

export function sanitizeRecoveryFields(fields: readonly AdapterFieldResult[]): RecoveryReportRecord["fields"] {
  const byKey = new Map<string, RecoveryReportRecord["fields"][number]>();
  for (const { key, status, reason, source } of fields) {
    if (!knownKeys.has(key) || byKey.has(key) || !statusSchema.safeParse(status).success) continue;
    byKey.set(key, {
      key,
      status,
      reason: status !== "blocked" && reason && knownReasons.has(reason) ? reason : defaultReasons[status],
      ...(status === "blocked" ? {} : safeSource(source)),
    });
  }
  return fieldKeys.flatMap((key) => {
    const field = byKey.get(key);
    return field ? [field] : [];
  });
}

function safeSource(source: AdapterFieldResult["source"]) {
  if (source?.source === "server") {
    const revision = revisionSchema.safeParse(source.revision);
    return revision.success ? { source: { source: "server" as const, revision: revision.data } } : {};
  }
  if (source?.source === "local") {
    const revision = revisionSchema.nullable().safeParse(source.revision);
    const mutationId = uuidSchema.safeParse(source.mutationId);
    return revision.success
      ? { source: { source: "local" as const, revision: revision.data, ...(mutationId.success ? { mutationId: mutationId.data } : {}) } }
      : {};
  }
  return {};
}

export function summarizeRecovery(fields: readonly Pick<AdapterFieldResult, "status">[]) {
  const counts = { exact: 0, adapted: 0, failed: 0, pending: 0, skipped: 0, blocked: 0 };
  for (const { status } of fields) counts[status] += 1;
  const eligible = counts.exact + counts.adapted + counts.failed + counts.pending;
  return {
    ...counts,
    eligible,
    exactRatio: eligible === 0 ? null : counts.exact / eligible,
    recoveredRatio: eligible === 0 ? null : (counts.exact + counts.adapted) / eligible,
  };
}

export type StoredRecoveryReport = RecoveryReportRecord & { counts: ReturnType<typeof summarizeRecovery> };
