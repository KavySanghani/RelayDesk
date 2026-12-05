import { z } from "zod";
import { scenarioResultsSchema } from "./actions.js";
import { meaningfulActionKindSchema, normalizedScenarioInputsSchema, stageSchema } from "./entities.js";
import { utcTimestampSchema, uuidSchema } from "./scalars.js";
import { workflowRequirementSchema } from "./workflow.js";

const nextStageCodes = {
  collect: "continue_analyze",
  analyze: "continue_compare",
  compare: "continue_decide",
  decide: "continue_review",
  review: "confirm_submission",
} as const;

const recoveryNextActionCodeSchema = z.enum([
  ...workflowRequirementSchema.options,
  "review_context", "view_submission", "recheck", ...Object.values(nextStageCodes),
]);

export type RecoveryNextActionCode = z.infer<typeof recoveryNextActionCodeSchema>;

const sourceIdsSchema = z.array(uuidSchema).max(8).refine(
  (ids) => new Set(ids).size === ids.length,
  "Source IDs must be distinct.",
);

export const recoveryDigestRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  stage: stageSchema.nullable(),
  unmetPrerequisites: z.array(workflowRequirementSchema).max(workflowRequirementSchema.options.length).refine(
    (requirements) => new Set(requirements).size === requirements.length,
    "Unmet prerequisites must be distinct.",
  ),
  reviewRequired: z.boolean(),
  lastActionKind: meaningfulActionKindSchema.nullable(),
  counts: z.strictObject({ charts: z.int().min(0).max(3) }),
  sourceIds: sourceIdsSchema,
});

export const recoveryDigestResponseSchema = z.strictObject({
  schemaVersion: z.literal(1),
  method: z.literal("rules"),
  nextActionCode: recoveryNextActionCodeSchema,
  sourceIds: sourceIdsSchema,
  generatedAt: utcTimestampSchema,
});

export const scenarioEvaluateRequestSchema = z.strictObject({
  formulaVersion: z.literal(1),
  optionIds: z.tuple([z.literal("rollback"), z.literal("targetedMitigation")]),
  inputs: normalizedScenarioInputsSchema,
});

export const scenarioEvaluateResponseSchema = z.strictObject({
  formulaVersion: z.literal(1),
  results: scenarioResultsSchema,
});

export const workspaceEnrichmentSchema = z.strictObject({
  workspaceId: uuidSchema,
  digest: z.enum(["verified", "fallback"]),
  scenario: z.enum(["verified", "fallback", "not_applicable"]),
});

export type RecoveryDigestRequest = z.infer<typeof recoveryDigestRequestSchema>;
export type RecoveryDigestResponse = z.infer<typeof recoveryDigestResponseSchema>;
export type ScenarioEvaluateRequest = z.infer<typeof scenarioEvaluateRequestSchema>;
export type ScenarioEvaluateResponse = z.infer<typeof scenarioEvaluateResponseSchema>;
export type WorkspaceEnrichment = z.infer<typeof workspaceEnrichmentSchema>;

export function deriveRecoveryNextActionCode({ stage, unmetPrerequisites, reviewRequired }:
  Pick<RecoveryDigestRequest, "stage" | "unmetPrerequisites" | "reviewRequired">,
): RecoveryNextActionCode {
  if (stage === null) return "review_context";
  if (stage === "submitted") return "view_submission";
  const firstUnmet = workflowRequirementSchema.options.find((requirement) => unmetPrerequisites.includes(requirement));
  if (firstUnmet) return firstUnmet;
  return reviewRequired ? "recheck" : nextStageCodes[stage];
}
