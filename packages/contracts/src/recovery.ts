import { z } from "zod";
import {
  datasetReferenceSchema, editableStageSchema, meaningfulActionKindSchema, stageSchema,
  type WorkspaceProjection, workspaceProjectionSchema,
  workspaceRouteSchema,
} from "./entities.js";
import { deriveRecoveryNextActionCode, type RecoveryNextActionCode } from "./intelligence.js";
import {
  boundedText, epochSchema, highWaterSchema, revisionSchema, utcTimestampSchema, uuidSchema,
  workspaceRoleSchema,
} from "./scalars.js";
import { evaluateWorkflow, type WorkflowDatasetBounds } from "./workflow.js";

export const singletonRevisionRefsSchema = z.strictObject({
  context: revisionSchema.nullable(),
  document: revisionSchema.nullable(),
  workflow: revisionSchema.nullable(),
  scenario: revisionSchema.nullable(),
  decision: revisionSchema.nullable(),
  operational: revisionSchema.nullable(),
});
export const chartRevisionRefsSchema = z.array(
  z.strictObject({ id: uuidSchema, revision: revisionSchema }),
).max(3).refine(
  (refs) => new Set(refs.map((ref) => ref.id)).size === refs.length,
  "Chart references must be distinct.",
);

export const resumeActivitySourceTypes = {
  workspace_created: "workspace",
  context_updated: "context",
  document_updated: "document",
  chart_updated: "chart",
  scenario_updated: "scenario",
  workflow_advanced: "workflow",
  decision_updated: "decision",
  report_submitted: "workflow",
} as const satisfies Record<z.infer<typeof meaningfulActionKindSchema>, string>;

const resumeActivitySourceSchema = z.strictObject({
  entityType: z.enum([
    "workspace", "context", "document", "chart", "scenario", "workflow", "decision",
  ]),
  entityId: uuidSchema,
  revision: revisionSchema,
  occurredAt: utcTimestampSchema,
});

const manifestFields = {
  schemaVersion: z.literal(1),
  workspaceId: uuidSchema,
  highWater: highWaterSchema,
  dataset: datasetReferenceSchema,
  refs: singletonRevisionRefsSchema,
  chartRefs: chartRevisionRefsSchema,
  route: workspaceRouteSchema.nullable(),
  stage: stageSchema.nullable(),
  selectedChartId: uuidSchema.nullable(),
  formulaVersion: z.literal(1).nullable(),
  lastMeaningfulAction: meaningfulActionKindSchema.nullable(),
  nextAction: boundedText(300),
  receiptId: uuidSchema.nullable(),
};

export const serverManifestSchema = z.strictObject({
  ...manifestFields,
  source: z.literal("server"),
  lastMeaningfulActionSource: resumeActivitySourceSchema.nullable(),
});
export const localManifestSchema = z.strictObject({
  ...manifestFields,
  source: z.literal("local"),
  localGeneration: uuidSchema,
  sourceDeviceId: uuidSchema,
  pendingIntentIds: z.array(uuidSchema),
});
export const manifestSchema = z.discriminatedUnion("source", [serverManifestSchema, localManifestSchema]);

export const resumeResponseSchema = z.strictObject({
  role: workspaceRoleSchema,
  manifest: serverManifestSchema,
  canonical: workspaceProjectionSchema,
  epoch: epochSchema,
  readAt: utcTimestampSchema,
}).refine(({ manifest, canonical }) =>
  manifest.workspaceId === canonical.workspace.id
  && manifest.dataset.version === canonical.workspace.datasetVersion,
"Manifest and canonical data must identify the same workspace and dataset.").refine(
  ({ manifest, canonical }) => canonical.entities.every((entity) => {
    switch (entity.entityType) {
      case "chart":
        return manifest.chartRefs.some(({ id, revision }) =>
          id === entity.entityId && revision === entity.revision,
        );
      case "operational":
        return manifest.refs.operational === entity.revision
          && manifest.route === entity.state.route
          && manifest.selectedChartId === entity.state.selectedChartId;
      case "workflow":
        return manifest.refs.workflow === entity.revision && manifest.stage === entity.state.stage;
      case "scenario":
        return manifest.refs.scenario === entity.revision
          && manifest.formulaVersion === entity.state.formulaVersion;
      default:
        return manifest.refs[entity.entityType] === entity.revision;
    }
  }),
  "Manifest references and state must agree with the available canonical records.",
).refine(({ manifest, canonical }) => {
  const { lastMeaningfulAction: action, lastMeaningfulActionSource: source } = manifest;
  if (action === null || source === null) return action === null && source === null;
  if (resumeActivitySourceTypes[action] !== source.entityType) return false;
  if (source.entityType !== "chart" && source.entityId !== manifest.workspaceId) return false;
  const currentRevision = source.entityType === "workspace" ? canonical.workspace.revision
    : source.entityType === "chart" ? manifest.chartRefs.find(({ id }) => id === source.entityId)?.revision
    : manifest.refs[source.entityType];
  return currentRevision != null && (source.revision.length < currentRevision.length
    || (source.revision.length === currentRevision.length && source.revision <= currentRevision));
}, "The last meaningful action must identify a consistent workspace record and revision.",
);

export type ContinuityManifest = z.infer<typeof manifestSchema>;
export type ServerManifest = z.infer<typeof serverManifestSchema>;
export type LocalManifest = z.infer<typeof localManifestSchema>;
export type ResumeResponse = z.infer<typeof resumeResponseSchema>;

export const recoveryNextActionText: Readonly<Record<RecoveryNextActionCode, string>> = {
  objective: "Enter the investigation objective",
  evidenceReviewed: "Mark the sample evidence as reviewed",
  filter: "Choose a valid dataset time range",
  selectedChart: "Select an evidence chart",
  observation: "Record an observation",
  scenarioOptions: "Enter valid inputs for both scenario options",
  scenarioOption: "Choose the preferred scenario",
  assumptions: "Describe the assumptions",
  recommendation: "Enter a recommendation",
  rationale: "Explain the decision",
  risks: "Record the risks",
  decisionOption: "Select the decision option",
  reviewAcknowledgement: "Acknowledge the review",
  review_context: "Review the available investigation context",
  view_submission: "Review the submitted report",
  recheck: "Recheck the investigation before submission",
  continue_analyze: "Continue to Analyze",
  continue_compare: "Continue to Compare",
  continue_decide: "Continue to Decide",
  continue_review: "Continue to Review",
  confirm_submission: "Review the report and confirm submission when ready",
};

export function deriveResumeNextAction(
  projection: WorkspaceProjection,
  dataset: WorkflowDatasetBounds | null,
): { text: string; source: "override" | "derived" } {
  const override = projection.entities.find((row) => row.entityType === "context")?.state.nextAction;
  if (override?.trim()) return { text: override, source: "override" };

  const workflow = projection.entities.find((row) => row.entityType === "workflow")?.state;
  const stage = workflow?.stage ?? null;
  const unmetByStage = stage !== null && stage !== "submitted"
    ? evaluateWorkflow(projection, dataset).unmetByStage : null;
  const code = deriveRecoveryNextActionCode({
    stage,
    unmetPrerequisites: unmetByStage ? editableStageSchema.options.flatMap((step) => unmetByStage[step]) : [],
    reviewRequired: workflow?.reviewRequired ?? false,
  });
  return { text: recoveryNextActionText[code], source: "derived" };
}
