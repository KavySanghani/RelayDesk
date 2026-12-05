import { z } from "zod";
import {
  canonicalEntitySchema, completeWorkspaceProjectionSchema, entityRegistry, entityTypeSchema,
  workspaceInfoSchema,
} from "./entities.js";
import { errorCodeSchema } from "./response.js";
import {
  epochSchema, highWaterSchema, jsonWithinBytes, limits, revisionSchema, sequenceSchema,
  signedTokenSchema, utcTimestampSchema, uuidSchema,
} from "./scalars.js";

export const entityReferenceSchema = z.strictObject({
  entityType: entityTypeSchema,
  entityId: uuidSchema,
});

export const revisionReferenceSchema = entityReferenceSchema.extend({ revision: revisionSchema });
export const revisionVectorSchema = z.array(revisionReferenceSchema).min(1).max(9).refine(
  (refs) => new Set(refs.map(({ entityType, entityId }) => `${entityType}:${entityId}`)).size === refs.length,
  "Dependency references must be distinct.",
);

const mutationEnvelope = {
  mutationId: uuidSchema,
  workspaceId: uuidSchema,
  entityId: uuidSchema,
  operation: z.literal("patch"),
  baseRevision: revisionSchema,
  baseWorkspaceRevision: revisionSchema,
  dependsOn: uuidSchema.optional(),
  expectedRefs: revisionVectorSchema.optional(),
};

function patchMutation<Kind extends z.infer<typeof entityTypeSchema>, Patch extends z.ZodType, Full extends z.ZodType>(
  kind: Kind,
  schemas: { patch: Patch; full: Full },
) {
  return z.strictObject({
    ...mutationEnvelope,
    entityType: z.literal(kind),
    payload: schemas.patch,
    baseValue: schemas.full.nullable().optional(),
  });
}

export const mutationSchema = z.discriminatedUnion("entityType", [
  patchMutation("context", entityRegistry.context),
  patchMutation("document", entityRegistry.document),
  patchMutation("chart", entityRegistry.chart),
  patchMutation("scenario", entityRegistry.scenario),
  patchMutation("workflow", entityRegistry.workflow),
  patchMutation("decision", entityRegistry.decision),
  patchMutation("operational", entityRegistry.operational),
]).superRefine((mutation, ctx) => {
  if (mutation.entityType !== "chart" && mutation.entityId !== mutation.workspaceId) {
    ctx.addIssue({ code: "custom", path: ["entityId"], message: "Foreign one-to-one entity." });
  }
  if (mutation.dependsOn === mutation.mutationId) {
    ctx.addIssue({ code: "custom", path: ["dependsOn"], message: "A mutation cannot depend on itself." });
  }
  if (mutation.expectedRefs?.some(
    (ref) => ref.entityType !== "chart" && ref.entityId !== mutation.workspaceId,
  )) {
    ctx.addIssue({ code: "custom", path: ["expectedRefs"], message: "Foreign dependency." });
  }
});

const pushTransport = { deviceId: uuidSchema, replayGrant: signedTokenSchema };

// Validate framing first, then validate individual mutations for a partial batch result.
export const pushRequestEnvelopeSchema = z.strictObject({
  ...pushTransport,
  mutations: z.array(z.unknown()).min(1).max(limits.pushItems),
}).refine((batch) => jsonWithinBytes(batch, limits.pushBytes), "Push exceeds the byte limit.");

export const pushRequestSchema = z.strictObject({
  ...pushTransport,
  mutations: z.array(mutationSchema).min(1).max(limits.pushItems),
}).refine((batch) => jsonWithinBytes(batch, limits.pushBytes), "Push exceeds the byte limit.");

export const sealedMutationSchema = z.strictObject({
  ...pushTransport,
  epoch: epochSchema,
  mutation: mutationSchema,
}).transform((seal) => freezeJson(seal));

type FrozenJson<Value> = Value extends object
  ? { readonly [Key in keyof Value]: FrozenJson<Value[Key]> }
  : Value;

function freezeJson<Value>(value: Value): FrozenJson<Value> {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) freezeJson(child);
  }
  return Object.freeze(value) as FrozenJson<Value>;
}

export function pushFromSealedMutations(sealed: readonly SealedMutation[]): PushRequest {
  const first = sealed[0];
  if (first === undefined) throw new RangeError("Provide at least one sealed mutation.");
  if (sealed.some(({ deviceId, replayGrant, epoch }) =>
    deviceId !== first.deviceId || replayGrant !== first.replayGrant || epoch !== first.epoch
  )) {
    throw new RangeError("Seal grants, device IDs, and epochs must match within a batch.");
  }
  return pushRequestSchema.parse({
    deviceId: first.deviceId,
    replayGrant: first.replayGrant,
    mutations: sealed.map(({ mutation }) => mutation),
  });
}

const changeEnvelope = {
  sequence: sequenceSchema,
  workspaceId: uuidSchema,
  entityId: uuidSchema,
  revision: revisionSchema,
  changedAt: utcTimestampSchema,
};

export const changeSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    ...changeEnvelope,
    operation: z.literal("upsert"),
    entityType: entityTypeSchema,
    projection: canonicalEntitySchema,
  }),
  z.strictObject({
    ...changeEnvelope,
    operation: z.literal("workspace"),
    projection: workspaceInfoSchema,
  }),
  z.strictObject({
    ...changeEnvelope,
    operation: z.literal("tombstone"),
    entityType: entityTypeSchema,
  }),
  z.strictObject({
    ...changeEnvelope,
    operation: z.literal("conflictResolved"),
    conflictId: uuidSchema,
    sourceMutationId: uuidSchema.optional(),
  }),
  z.strictObject({
    ...changeEnvelope,
    operation: z.literal("actionCommitted"),
    actionId: uuidSchema,
  }),
]).refine((change) => {
  if (change.operation === "upsert") {
    const { projection } = change;
    return change.entityId === projection.entityId && change.entityType === projection.entityType
      && change.workspaceId === projection.workspaceId && change.revision === projection.revision;
  }
  if (change.operation === "workspace") {
    return change.workspaceId === change.entityId && change.entityId === change.projection.id
      && change.revision === change.projection.revision;
  }
  return true;
}, "A change must identify the canonical projection it carries.");

const appliedResultSchema = z.strictObject({
  outcome: z.literal("applied"),
  revision: revisionSchema,
  target: entityReferenceSchema.optional(),
  acknowledgedEntity: canonicalEntitySchema.optional(),
  changes: z.array(changeSchema).max(10),
}).refine(({ target, revision, acknowledgedEntity }) => acknowledgedEntity === undefined || (
  target?.entityId === acknowledgedEntity.entityId &&
  target.entityType === acknowledgedEntity.entityType && revision === acknowledgedEntity.revision
), "An exact acknowledgement must match its target and revision.");
const conflictResultSchema = z.strictObject({
  outcome: z.literal("conflict"),
  conflictId: uuidSchema,
});
const invalidResultSchema = z.strictObject({
  outcome: z.literal("validation_error"),
  code: errorCodeSchema.extract([
    "VALIDATION_ERROR", "MUTATION_HASH_MISMATCH", "PAYLOAD_TOO_LARGE", "WORKSPACE_LIMIT",
  ]),
});
const forbiddenResultSchema = z.strictObject({
  outcome: z.literal("forbidden"),
  code: z.enum(["FORBIDDEN", "NOT_FOUND"]),
});
export const terminalMutationOutcomeSchema = z.discriminatedUnion("outcome", [
  appliedResultSchema, conflictResultSchema, invalidResultSchema, forbiddenResultSchema,
]);
export const retryableMutationOutcomeSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("blocked_dependency"), dependsOn: uuidSchema }),
  z.strictObject({
    outcome: z.literal("retryable"),
    code: z.enum([
      "RESYNC_REQUIRED", "GRANT_EXPIRED_UNAPPLIED", "EPOCH_MISMATCH", "RATE_LIMITED", "UNAVAILABLE", "AUTH_REQUIRED",
    ]),
  }),
]);

export const mutationOutcomeSchema = z.union([
  terminalMutationOutcomeSchema,
  retryableMutationOutcomeSchema,
  z.strictObject({ outcome: z.literal("duplicate"), original: terminalMutationOutcomeSchema }),
]);
export const pushItemResultSchema = z.strictObject({
  mutationId: uuidSchema.nullable(),
  result: mutationOutcomeSchema,
}).refine(
  ({ mutationId, result }) => mutationId !== null || result.outcome === "validation_error",
  "Only a malformed mutation can lack its mutation ID.",
);
export const pushResponseSchema = z.strictObject({
  results: z.array(pushItemResultSchema).min(1).max(limits.pushItems),
});

export const cursorSchema = signedTokenSchema;
export const syncDeviceIdHeader = "x-relaydesk-device-id";
export const pullDeviceIdSchema = uuidSchema;
export const pullQuerySchema = z.strictObject({
  cursor: cursorSchema.optional(),
  limit: z.string().regex(/^(?:100|[1-9][0-9]?)$/).transform(Number).optional(),
});
export const pullResponseSchema = z.strictObject({
  changes: z.array(changeSchema).max(limits.pullItems),
  nextCursor: cursorSchema,
  hasMore: z.boolean(),
  epoch: epochSchema,
  replayGrant: signedTokenSchema,
}).refine(
  ({ changes }) => changes.every((change, index) => {
    const previous = changes[index - 1];
    return previous === undefined || isLater(change.sequence, previous.sequence);
  }),
  "Pull changes must arrive in strictly increasing sequence order.",
).refine((page) => jsonWithinBytes(page, limits.pullBytes), "Pull exceeds the byte limit.");

function isLater(sequence: string, previous: string): boolean {
  return sequence.length > previous.length
    || (sequence.length === previous.length && sequence > previous);
}

export const rebootstrapRequestSchema = z.strictObject({ deviceId: uuidSchema });
export const rebootstrapResponseSchema = z.strictObject({
  workspaces: z.array(completeWorkspaceProjectionSchema).max(limits.ownedWorkspaces),
  highWater: highWaterSchema,
  nextCursor: cursorSchema,
  epoch: epochSchema,
  replayGrant: signedTokenSchema,
}).refine(
  ({ workspaces }) => new Set(workspaces.map(({ workspace }) => workspace.id)).size === workspaces.length,
  "Rebootstrap workspaces must be distinct.",
).refine((snapshot) => jsonWithinBytes(snapshot, limits.rebootstrapBytes), "Snapshot exceeds the byte limit.");

export type Mutation = z.infer<typeof mutationSchema>;
export type RevisionReference = z.infer<typeof revisionReferenceSchema>;
export type SealedMutation = z.infer<typeof sealedMutationSchema>;
export type PushRequest = z.infer<typeof pushRequestSchema>;
export type PushResponse = z.infer<typeof pushResponseSchema>;
export type TerminalMutationOutcome = z.infer<typeof terminalMutationOutcomeSchema>;
export type PullResponse = z.infer<typeof pullResponseSchema>;
export type Change = z.infer<typeof changeSchema>;
export type RebootstrapResponse = z.infer<typeof rebootstrapResponseSchema>;
