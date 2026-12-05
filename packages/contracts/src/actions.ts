import { z } from "zod";
import {
  chartKindSchema, chartStateSchema, completeWorkspaceProjectionSchema, contextStateSchema,
  documentStateSchema, normalizedScenarioInputsSchema, operationalStateSchema, scenarioStateSchema,
  validSubmissionDecisionSchema, type WorkspaceProjection,
} from "./entities.js";
import { calculateScenario } from "./formula.js";
import { boundedText, epochSchema, utcTimestampSchema, uuidSchema } from "./scalars.js";
import { type RevisionReference, revisionVectorSchema } from "./sync.js";
import { evaluateWorkflow, type WorkflowDatasetBounds } from "./workflow.js";

export const actionSubmissionSchema = z.strictObject({
  actionId: uuidSchema,
  workspaceId: uuidSchema,
  epoch: epochSchema,
  confirmed: z.literal(true),
  expectedRefs: revisionVectorSchema,
}).refine(({ workspaceId, expectedRefs }) =>
  expectedRefs.every(({ entityType, entityId }) => entityType === "chart" || entityId === workspaceId),
"A submission cannot reference another workspace.");

const optionEstimateSchema = z.strictObject({
  estimatedFailures: z.int().min(0).max(1_000_000_000),
  avoidedFailures: z.int().min(-1_000_000_000).max(1_000_000_000),
});
export const scenarioResultsSchema = z.strictObject({
  currentEstimatedFailures: z.int().min(0).max(1_000_000_000),
  rollback: optionEstimateSchema,
  targetedMitigation: optionEstimateSchema,
});

export const reportSchema = z.strictObject({
  workspaceName: boundedText(100, 1),
  datasetVersion: z.literal(1),
  objective: boundedText(300, 1),
  analysis: contextStateSchema.pick({ rationale: true, observation: true, hypothesis: true, evidenceReviewed: true }),
  document: documentStateSchema,
  charts: z.array(z.strictObject({ id: uuidSchema, kind: chartKindSchema, state: chartStateSchema })).length(3),
  evidence: operationalStateSchema.pick({ filters: true, zoom: true, selectedChartId: true, selectedSeries: true }),
  decision: validSubmissionDecisionSchema,
  scenario: z.strictObject({
    ...scenarioStateSchema.pick({ raw: true, labels: true, selectedOption: true, assumptions: true }).shape,
    formulaVersion: z.literal(1),
    inputs: normalizedScenarioInputsSchema,
    results: scenarioResultsSchema,
  }),
});

export const submittedReportSchema = z.strictObject({
  workspaceId: uuidSchema,
  authorId: uuidSchema,
  committedAt: utcTimestampSchema,
  report: reportSchema,
});

export const actionReceiptSchema = submittedReportSchema.extend({
  actionId: uuidSchema,
  expectedRefs: revisionVectorSchema,
});

export const committedActionSchema = z.strictObject({ status: z.literal("committed"), receipt: actionReceiptSchema });

export const actionStatusSchema = z.discriminatedUnion("status", [
  committedActionSchema,
  z.strictObject({ status: z.literal("outcome_unknown"), actionId: uuidSchema }),
]);

function revisionKey({ entityType, entityId }: RevisionReference): string {
  return `${entityType}:${entityId}`;
}

export function submissionRevisionVector({ entities }: WorkspaceProjection): RevisionReference[] {
  return entities.map(({ entityType, entityId, revision }) => ({ entityType, entityId, revision }))
    .sort((a, b) => revisionKey(a).localeCompare(revisionKey(b), "en"));
}

export function matchesSubmissionRevisions(actual: RevisionReference[], expected: RevisionReference[]): boolean {
  const revisions = new Map(actual.map((ref) => [revisionKey(ref), ref.revision]));
  return expected.length === actual.length && expected.every((ref) => {
    const key = revisionKey(ref);
    return revisions.get(key) === ref.revision && revisions.delete(key);
  });
}

export function evaluateSubmission(projection: WorkspaceProjection, dataset: WorkflowDatasetBounds | null) {
  const expectedRefs = submissionRevisionVector(projection);
  const { unmetByStage } = evaluateWorkflow(projection, dataset);
  const unmet = Object.values(unmetByStage).flat();
  const { workspace, entities } = projection;
  const workflow = entities.find((row) => row.entityType === "workflow")?.state;
  if (workspace.status !== "active" || workflow?.stage !== "review" || workflow.reviewRequired
    || unmet.length > 0 || !completeWorkspaceProjectionSchema.safeParse(projection).success) {
    return { ready: false, expectedRefs, unmet } as const;
  }

  const context = entities.find((row) => row.entityType === "context")?.state;
  const operational = entities.find((row) => row.entityType === "operational")?.state;
  const document = entities.find((row) => row.entityType === "document")?.state;
  const decision = entities.find((row) => row.entityType === "decision")?.state;
  const scenario = entities.find((row) => row.entityType === "scenario")?.state;
  const calculation = calculateScenario(scenario?.raw);
  if (!context || !operational || !scenario || !calculation.valid) {
    return { ready: false, expectedRefs, unmet } as const;
  }
  const { objective, rationale, observation, hypothesis, evidenceReviewed } = context;
  const { filters, zoom, selectedChartId, selectedSeries } = operational;
  const report = reportSchema.safeParse({
    workspaceName: workspace.name,
    datasetVersion: workspace.datasetVersion,
    objective,
    analysis: { rationale, observation, hypothesis, evidenceReviewed },
    document,
    charts: entities.filter((row) => row.entityType === "chart")
      .map(({ entityId: id, kind, state }) => ({ id, kind, state }))
      .sort((a, b) => a.kind.localeCompare(b.kind, "en")),
    evidence: { filters, zoom, selectedChartId, selectedSeries },
    decision,
    scenario: { ...scenario, inputs: calculation.inputs, results: calculation.results },
  });
  return report.success
    ? { ready: true, expectedRefs, unmet, report: report.data } as const
    : { ready: false, expectedRefs, unmet } as const;
}

export type ActionSubmission = z.infer<typeof actionSubmissionSchema>;
export type ActionReceipt = z.infer<typeof actionReceiptSchema>;
export type SubmittedReport = z.infer<typeof submittedReportSchema>;
