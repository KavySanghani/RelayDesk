import { z } from "zod";
import {
  boundedText, jsonWithinBytes, limits, revisionSchema, schemaVersionSchema,
  utcTimestampSchema, utf8String, uuidSchema, workspaceStatusSchema,
} from "./scalars.js";

export const stateSchemaVersion = 1;
export const editableStageSchema = z.enum(["collect", "analyze", "compare", "decide", "review"]);
export const stageSchema = z.enum([...editableStageSchema.options, "submitted"]);
export const scenarioOptionSchema = z.enum(["rollback", "targetedMitigation"]);
export const chartKindSchema = z.enum(["errorRate", "requestVolume", "latency"]);
export const chartColorSchema = z.enum(["blue", "indigo", "cyan", "teal", "amber", "rose"]);
export const serviceFilterSchema = z.enum(["all", "checkout", "payment"]);
export const workspaceRouteSchema = z.enum(["resume", "studio", "recovery", "report"]);
export const activePanelSchema = z.enum(["charts", "notes", "calculator", "decision"]);
export const semanticAnchorSchema = z.enum([
  "objective", "chart-controls", "chart-data", "document-editor", "scenario-editor",
  "decision-draft", "workflow", "report-preview",
]);
export const meaningfulActionKindSchema = z.enum([
  "workspace_created", "context_updated", "document_updated", "chart_updated",
  "scenario_updated", "workflow_advanced", "decision_updated", "report_submitted",
]);

export const lastMeaningfulActionSchema = z.strictObject({
  type: meaningfulActionKindSchema,
  sourceRevision: revisionSchema,
  occurredAt: utcTimestampSchema,
});

export const contextStateSchema = z.strictObject({
  objective: boundedText(300, 1),
  rationale: boundedText(1_000),
  observation: boundedText(2_000),
  hypothesis: boundedText(1_000),
  lastCompleted: editableStageSchema.nullable(),
  nextAction: boundedText(300).nullable(),
  evidenceReviewed: z.boolean(),
  lastEvent: lastMeaningfulActionSchema.nullable(),
});

export const documentStateSchema = z.strictObject({
  body: utf8String(16 * 1024),
  format: z.literal("plain-text"),
});

export const chartStateSchema = z.strictObject({
  title: boundedText(80, 1),
  color: chartColorSchema,
  toggles: z.strictObject({ showGrid: z.boolean(), showLegend: z.boolean() }),
});

export const rawScenarioInputsSchema = z.strictObject({
  requests: boundedText(32),
  currentRateBps: boundedText(32),
  rollbackRateBps: boundedText(32),
  targetedMitigationRateBps: boundedText(32),
});

export const normalizedScenarioInputsSchema = z.strictObject({
  requests: z.int().min(0).max(1_000_000_000),
  currentRateBps: z.int().min(0).max(10_000),
  rollbackRateBps: z.int().min(0).max(10_000),
  targetedMitigationRateBps: z.int().min(0).max(10_000),
});

export const scenarioStateSchema = z.strictObject({
  raw: rawScenarioInputsSchema,
  labels: z.strictObject({ rollback: boundedText(80), targetedMitigation: boundedText(80) }),
  selectedOption: scenarioOptionSchema.nullable(),
  formulaVersion: z.literal(1),
  assumptions: boundedText(1_000),
});

export const workflowStateSchema = z.strictObject({
  stage: stageSchema,
  reviewRequired: z.boolean(),
});

export const decisionTextLimits = { recommendation: 1_000, rationale: 2_000, risks: 1_000 } as const;

export const decisionStateSchema = z.strictObject({
  option: scenarioOptionSchema.nullable(),
  recommendation: boundedText(decisionTextLimits.recommendation),
  rationale: boundedText(decisionTextLimits.rationale),
  risks: boundedText(decisionTextLimits.risks),
  reviewed: z.boolean(),
});

export const validSubmissionDecisionSchema = decisionStateSchema.extend({
  option: scenarioOptionSchema,
  reviewed: z.literal(true),
}).refine(
  (decision) => [decision.recommendation, decision.rationale, decision.risks].every(
    (value) => value.trim().length > 0,
  ),
  "Recommendation, rationale, and risks are required to submit.",
);

const timeBounds = { start: utcTimestampSchema, end: utcTimestampSchema };
const chronological = (range: { start: string; end: string }) =>
  Date.parse(range.start) < Date.parse(range.end);
export const timeRangeSchema = z.strictObject(timeBounds).refine(
  chronological, "Start must precede end.",
);
export const filterSchema = z.strictObject({
  service: serviceFilterSchema,
  ...timeBounds,
}).refine(chronological, "Start must precede end.");

export const textSelectionSchema = z.strictObject({
  start: z.int().min(0).max(16 * 1024),
  end: z.int().min(0).max(16 * 1024),
  direction: z.enum(["forward", "backward", "none"]),
}).refine((value) => value.start <= value.end, "Selection offsets are out of order.");

export const operationalStateSchema = z.strictObject({
  route: workspaceRouteSchema,
  activePanel: activePanelSchema,
  selectedChartId: uuidSchema.nullable(),
  selectedSeries: serviceFilterSchema.nullable(),
  filters: filterSchema,
  zoom: timeRangeSchema.nullable(),
  anchor: semanticAnchorSchema.nullable(),
  focus: semanticAnchorSchema.nullable(),
  documentSelection: textSelectionSchema.nullable(),
  scrollRatio: z.number().min(0).max(1).nullable(),
});

function nonEmpty<Patch extends z.ZodType<Record<string, unknown>>>(schema: Patch) {
  return schema.refine(
    (patch) => Object.values(patch).some((value) => value !== undefined),
    "At least one editable field is required.",
  );
}

export const entityRegistry = {
  context: {
    schemaVersion: stateSchemaVersion,
    full: contextStateSchema,
    patch: nonEmpty(contextStateSchema.omit({ lastCompleted: true, lastEvent: true }).partial()),
  },
  document: {
    schemaVersion: stateSchemaVersion,
    full: documentStateSchema,
    patch: nonEmpty(documentStateSchema.pick({ body: true }).partial()),
  },
  chart: {
    schemaVersion: stateSchemaVersion,
    full: chartStateSchema,
    patch: nonEmpty(chartStateSchema.partial()),
  },
  scenario: {
    schemaVersion: stateSchemaVersion,
    full: scenarioStateSchema,
    patch: nonEmpty(scenarioStateSchema.omit({ formulaVersion: true }).partial()),
  },
  workflow: {
    schemaVersion: stateSchemaVersion,
    full: workflowStateSchema,
    patch: z.strictObject({ stage: editableStageSchema }),
  },
  decision: {
    schemaVersion: stateSchemaVersion,
    full: decisionStateSchema,
    patch: nonEmpty(decisionStateSchema.partial()),
  },
  operational: {
    schemaVersion: stateSchemaVersion,
    full: operationalStateSchema,
    patch: nonEmpty(operationalStateSchema.partial()),
  },
} as const;

export const entityTypeSchema = z.enum([
  "context", "document", "chart", "scenario", "workflow", "decision", "operational",
]);

const entityEnvelope = {
  entityId: uuidSchema,
  workspaceId: uuidSchema,
  schemaVersion: z.literal(stateSchemaVersion),
  revision: revisionSchema,
  updatedAt: utcTimestampSchema,
};

function singletonEntity<Kind extends Exclude<z.infer<typeof entityTypeSchema>, "chart">, State extends z.ZodType>(
  kind: Kind,
  state: State,
) {
  return z.strictObject({
    ...entityEnvelope,
    entityType: z.literal(kind),
    state,
  });
}

export const chartEntitySchema = z.strictObject({
  ...entityEnvelope,
  entityType: z.literal("chart"),
  kind: chartKindSchema,
  titleChangedRevision: revisionSchema,
  colorChangedRevision: revisionSchema,
  state: chartStateSchema,
}).refine(
  (row) => [row.titleChangedRevision, row.colorChangedRevision].every(
    (revision) => revision.length < row.revision.length
      || (revision.length === row.revision.length && revision <= row.revision),
  ),
  "Chart field revisions cannot exceed the row revision.",
);

export const canonicalEntitySchema = z.discriminatedUnion("entityType", [
  singletonEntity("context", contextStateSchema),
  singletonEntity("document", documentStateSchema),
  chartEntitySchema,
  singletonEntity("scenario", scenarioStateSchema),
  singletonEntity("workflow", workflowStateSchema),
  singletonEntity("decision", decisionStateSchema),
  singletonEntity("operational", operationalStateSchema),
]).refine(
  (row) => row.entityType === "chart" || row.entityId === row.workspaceId,
  "A one-to-one entity ID must equal its workspace ID.",
);

export const datasetVersionSchema = schemaVersionSchema;
export const datasetReferenceSchema = z.strictObject({
  id: z.literal("checkout-demo"),
  version: datasetVersionSchema,
});

export const workspaceInputSchema = z.strictObject({
  name: boundedText(100, 1).refine((value) => value.trim().length > 0),
  objective: boundedText(300, 1).refine((value) => value.trim().length > 0),
  rationale: boundedText(1_000),
  datasetVersion: datasetVersionSchema,
});

export const workspaceInfoSchema = z.strictObject({
  id: uuidSchema,
  name: workspaceInputSchema.shape.name,
  datasetVersion: datasetVersionSchema,
  status: workspaceStatusSchema,
  revision: revisionSchema,
  createdAt: utcTimestampSchema,
  updatedAt: utcTimestampSchema,
});

export function referencesWorkspaceChart(
  state: Pick<OperationalState, "selectedChartId">,
  chartIds: ReadonlySet<string>,
): boolean {
  return state.selectedChartId === null || chartIds.has(state.selectedChartId);
}

export const workspaceProjectionSchema = z.strictObject({
  workspace: workspaceInfoSchema,
  entities: z.array(canonicalEntitySchema).max(9),
}).superRefine((projection, ctx) => {
  const chartIds = new Set<string>();
  const chartKinds = new Set<string>();
  const singletonTypes = new Set<string>();
  for (const row of projection.entities) {
    if (row.workspaceId !== projection.workspace.id) {
      ctx.addIssue({ code: "custom", path: ["entities"], message: "Foreign workspace entity." });
    }
    if (row.entityType === "chart") {
      if (chartKinds.has(row.kind) || chartIds.has(row.entityId)) {
        ctx.addIssue({ code: "custom", path: ["entities"], message: "Duplicate chart." });
      }
      chartKinds.add(row.kind);
      chartIds.add(row.entityId);
    } else {
      if (singletonTypes.has(row.entityType)) {
        ctx.addIssue({ code: "custom", path: ["entities"], message: "Duplicate one-to-one entity." });
      }
      singletonTypes.add(row.entityType);
    }
  }
  if (!jsonWithinBytes(projection, limits.workspaceBytes)) {
    ctx.addIssue({ code: "custom", message: "Workspace exceeds the serialized byte limit." });
  }
});

export const completeWorkspaceProjectionSchema = workspaceProjectionSchema.refine(
  ({ entities }) => entities.length === 9,
  "A complete snapshot requires six one-to-one entities and all three charts.",
).refine(({ entities }) => {
  const chartIds = new Set(entities.filter((row) => row.entityType === "chart").map((row) => row.entityId));
  return entities.every(
    (row) => row.entityType !== "operational" || referencesWorkspaceChart(row.state, chartIds),
  );
}, "Selected chart is outside the workspace.");

export type EntityType = z.infer<typeof entityTypeSchema>;
export type EditableStage = z.infer<typeof editableStageSchema>;
export type EntityState<Kind extends EntityType> = z.infer<(typeof entityRegistry)[Kind]["full"]>;
export type EntityPatch<Kind extends EntityType> = z.infer<(typeof entityRegistry)[Kind]["patch"]>;
export type OperationalState = z.infer<typeof operationalStateSchema>;
export type CanonicalEntity = z.infer<typeof canonicalEntitySchema>;
export type WorkspaceInfo = z.infer<typeof workspaceInfoSchema>;
export type WorkspaceProjection = z.infer<typeof workspaceProjectionSchema>;
