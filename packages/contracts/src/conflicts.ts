import { z } from "zod";
import { canonicalEntitySchema, entityRegistry, entityTypeSchema } from "./entities.js";
import { revisionSchema, signedTokenSchema, utcTimestampSchema, uuidSchema } from "./scalars.js";
import { changeSchema } from "./sync.js";

const conflictPageItems = 100;
export const conflictListQuerySchema = z.strictObject({
  cursor: signedTokenSchema.optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.int().max(conflictPageItems)).optional(),
});

const conflictEnvelope = {
  conflictId: uuidSchema,
  workspaceId: uuidSchema,
  sourceMutationId: uuidSchema,
  entityId: uuidSchema,
  reviewedRevision: revisionSchema.nullable(),
  createdAt: utcTimestampSchema,
  target: z.enum(["active", "archived", "missing"]),
  status: z.enum(["open", "resolved"]),
  resolutionId: uuidSchema.nullable(),
};

function entityConflict<Kind extends z.infer<typeof entityTypeSchema>, State extends z.ZodType, Patch extends z.ZodType>(
  kind: Kind,
  schemas: { full: State; patch: Patch },
) {
  return z.strictObject({
    ...conflictEnvelope,
    entityType: z.literal(kind),
    base: schemas.full.nullable(),
    baseSource: z.literal("client-unverified"),
    local: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("state"), state: schemas.full }),
      z.strictObject({ kind: z.literal("patch"), patch: schemas.patch }),
    ]),
    server: schemas.full.nullable(),
  });
}

const conflicts = [
  entityConflict("context", entityRegistry.context), entityConflict("document", entityRegistry.document),
  entityConflict("chart", entityRegistry.chart), entityConflict("scenario", entityRegistry.scenario),
  entityConflict("workflow", entityRegistry.workflow), entityConflict("decision", entityRegistry.decision),
  entityConflict("operational", entityRegistry.operational),
] as const;

export const conflictSchema = z.discriminatedUnion("entityType", conflicts).refine(
  (conflict) => (conflict.status === "resolved") === (conflict.resolutionId !== null),
  "Only a resolved conflict has a resolution ID.",
);

const currentReview = {
  current: canonicalEntitySchema.nullable(),
  conflictServerRevision: revisionSchema.nullable(),
  workspaceRevision: revisionSchema,
};

export const conflictDetailSchema = z.discriminatedUnion("entityType", [
  conflicts[0].extend(currentReview), conflicts[1].extend(currentReview), conflicts[2].extend(currentReview),
  conflicts[3].extend(currentReview), conflicts[4].extend(currentReview), conflicts[5].extend(currentReview),
  conflicts[6].extend(currentReview),
]).refine(({ current, server, conflictServerRevision, status, resolutionId, ...conflict }) =>
  (status === "resolved") === (resolutionId !== null) &&
  (server === null) === (conflictServerRevision === null) &&
  (current?.revision ?? null) === conflict.reviewedRevision &&
  (conflict.target === "archived" || (conflict.target === "missing") === (current === null)) &&
  (current === null || (current.entityType === conflict.entityType && current.entityId === conflict.entityId
    && current.workspaceId === conflict.workspaceId)), "Conflict review must describe the current authorized target.");

export const conflictListSchema = z.strictObject({
  conflicts: z.array(z.strictObject({
    ...conflictEnvelope, entityType: entityTypeSchema, status: z.literal("open"), resolutionId: z.null(),
  })).max(conflictPageItems),
  nextCursor: signedTokenSchema.nullable(),
});

const resolutionEnvelope = {
  resolutionId: uuidSchema, reviewedRevision: revisionSchema.nullable(), reviewedWorkspaceRevision: revisionSchema,
};
export const conflictResolutionSchema = z.discriminatedUnion("decision", [
  z.strictObject({ ...resolutionEnvelope, decision: z.literal("keepServer") }),
  z.strictObject({ ...resolutionEnvelope, decision: z.literal("useMine") }),
  z.strictObject({
    ...resolutionEnvelope,
    decision: z.literal("manualMerge"),
    replacement: z.discriminatedUnion("entityType", [
      z.strictObject({ entityType: z.literal("context"), payload: entityRegistry.context.patch }),
      z.strictObject({ entityType: z.literal("document"), payload: entityRegistry.document.patch }),
      z.strictObject({ entityType: z.literal("chart"), payload: entityRegistry.chart.patch }),
      z.strictObject({ entityType: z.literal("scenario"), payload: entityRegistry.scenario.patch }),
      z.strictObject({ entityType: z.literal("decision"), payload: entityRegistry.decision.patch }),
      z.strictObject({ entityType: z.literal("operational"), payload: entityRegistry.operational.patch }),
    ]),
  }),
]);

export type Conflict = z.infer<typeof conflictSchema>;
export type ConflictDetail = z.infer<typeof conflictDetailSchema>;
export type ConflictResolution = z.infer<typeof conflictResolutionSchema>;

export const conflictResolutionAckSchema = z.strictObject({
  conflictId: uuidSchema,
  resolutionId: uuidSchema,
  changes: z.array(changeSchema).min(1).max(10),
}).refine(({ conflictId, changes }) => {
  const marker = changes.at(-1);
  return marker?.operation === "conflictResolved" && marker.conflictId === conflictId
    && marker.entityId === conflictId && marker.sourceMutationId !== undefined
    && changes.slice(0, -1).every((change) => change.operation === "upsert" && change.workspaceId === marker.workspaceId);
}, "A resolution acknowledgement ends with its conflict marker.");
export type ConflictResolutionAck = z.infer<typeof conflictResolutionAckSchema>;
