import { z } from "zod";
import { canonicalJson } from "./canonical.js";
import type { CheckoutDataset } from "./dataset.js";
import {
  type EditableStage,
  editableStageSchema,
  filterSchema,
  type WorkspaceProjection,
} from "./entities.js";
import { calculateScenario } from "./formula.js";
import type { RevisionReference } from "./sync.js";

export type WorkflowDatasetBounds = Pick<CheckoutDataset, "version" | "start" | "end">;
export const workflowRequirementSchema = z.enum([
  "objective", "evidenceReviewed", "filter", "selectedChart", "observation",
  "scenarioOptions", "scenarioOption", "assumptions", "recommendation",
  "rationale", "risks", "decisionOption", "reviewAcknowledgement",
]);
export type WorkflowRequirement = z.infer<typeof workflowRequirementSchema>;

export interface WorkflowTransition {
  allowed: boolean;
  reason: "forward" | "backward" | "unchanged" | "recheck" | "invalid_stage" | "unmet_requirements";
  unmet: WorkflowRequirement[];
  requiredRefs: RevisionReference[];
  reviewRequired: boolean;
}

function workflowRows({ entities }: WorkspaceProjection) {
  const operational = entities.find((row) => row.entityType === "operational");
  return {
    context: entities.find((row) => row.entityType === "context"),
    operational,
    chart: entities.filter((row) => row.entityType === "chart").find(
      ({ entityId }) => entityId === operational?.state.selectedChartId,
    ),
    scenario: entities.find((row) => row.entityType === "scenario"),
    decision: entities.find((row) => row.entityType === "decision"),
    document: entities.find((row) => row.entityType === "document"),
    workflow: entities.find((row) => row.entityType === "workflow"),
  };
}

const present = (value: string | undefined): boolean => value !== undefined && value.trim().length > 0;
const unmet = (checks: Partial<Record<WorkflowRequirement, boolean>>): WorkflowRequirement[] =>
  (Object.keys(checks) as WorkflowRequirement[]).filter((requirement) => !checks[requirement]);

export function evaluateWorkflow(projection: WorkspaceProjection, dataset: WorkflowDatasetBounds | null) {
  const rows = workflowRows(projection);
  const context = rows.context?.state;
  const filter = rows.operational?.state.filters;
  const scenario = rows.scenario?.state;
  const decision = rows.decision?.state;
  const validFilter = filter !== undefined && dataset !== null
    && dataset.version === projection.workspace.datasetVersion && filterSchema.safeParse(filter).success
    && Date.parse(filter.start) >= Date.parse(dataset.start)
    && Date.parse(filter.end) <= Date.parse(dataset.end);

  const unmetByStage: Record<EditableStage, WorkflowRequirement[]> = {
    collect: unmet({ objective: present(context?.objective), evidenceReviewed: context?.evidenceReviewed === true }),
    analyze: unmet({ filter: validFilter, selectedChart: rows.chart !== undefined, observation: present(context?.observation) }),
    compare: unmet({
      scenarioOptions: scenario !== undefined && calculateScenario(scenario.raw).valid,
      scenarioOption: scenario?.selectedOption != null,
      assumptions: present(scenario?.assumptions),
    }),
    decide: unmet({
      recommendation: present(decision?.recommendation),
      rationale: present(decision?.rationale),
      risks: present(decision?.risks),
    }),
    review: unmet({
      decisionOption: decision?.option != null, reviewAcknowledgement: decision?.reviewed === true,
    }),
  };
  return { unmetByStage };
}

function dependencyRefs(rows: ReturnType<typeof workflowRows>, completed: number): RevisionReference[] {
  return [
    rows.context,
    ...(completed >= 2 ? [rows.operational, rows.chart] : []),
    ...(completed >= 3 ? [rows.scenario] : []),
    ...(completed >= 4 ? [rows.decision] : []),
    ...(completed >= 5 ? [rows.document] : []),
  ].flatMap((row) => row === undefined ? [] : [{
    entityType: row.entityType, entityId: row.entityId, revision: row.revision,
  }]);
}

const stages = editableStageSchema.options;

export function evaluateWorkflowTransition(
  projection: WorkspaceProjection,
  dataset: WorkflowDatasetBounds | null,
  target: string,
): WorkflowTransition {
  const rows = workflowRows(projection);
  const state = rows.workflow?.state;
  const from = editableStageSchema.safeParse(state?.stage);
  const to = editableStageSchema.safeParse(target);
  const reviewRequired = state?.reviewRequired ?? false;
  const unchanged = { unmet: [], requiredRefs: [], reviewRequired };
  if (!from.success || !to.success) return { ...unchanged, allowed: false, reason: "invalid_stage" };

  const current = stages.indexOf(from.data);
  const next = stages.indexOf(to.data);
  if (next > current + 1) return { ...unchanged, allowed: false, reason: "invalid_stage" };
  if (next < current) {
    return {
      ...unchanged, allowed: true, reason: "backward",
      reviewRequired: reviewRequired || from.data === "review",
    };
  }
  const recheck = next === current && to.data === "review" && reviewRequired;
  if (next === current && !recheck) return { ...unchanged, allowed: true, reason: "unchanged" };

  const completed = recheck ? stages.length : next;
  const { unmetByStage } = evaluateWorkflow(projection, dataset);
  const remaining = stages.slice(0, completed).flatMap((stage) => unmetByStage[stage]);
  const requiredRefs = dependencyRefs(rows, completed);
  if (remaining.length > 0 || (recheck && !rows.document)) {
    return { allowed: false, reason: "unmet_requirements", unmet: remaining, requiredRefs, reviewRequired };
  }

  return {
    allowed: true, reason: recheck ? "recheck" : "forward", unmet: [], requiredRefs,
    reviewRequired: recheck ? false : reviewRequired,
  };
}

function completedInputs(stage: EditableStage, projection: WorkspaceProjection) {
  const { context, chart, operational, scenario, decision, document } = workflowRows(projection);
  const completed = stages.indexOf(stage);
  return [
    ...(completed >= 1 ? [context?.state.objective, context?.state.evidenceReviewed] : []),
    ...(completed >= 2 ? [
      context?.state.observation, operational?.state.filters, operational?.state.selectedChartId, chart?.state,
    ] : []),
    ...(completed >= 3 ? [scenario?.state] : []),
    ...(completed >= 4 ? [
      decision?.state.option, decision?.state.recommendation, decision?.state.rationale, decision?.state.risks,
      document?.state.body, operational?.state.zoom,
    ] : []),
  ].map((value) => value ?? null);
}

/** Navigation and acknowledgement edits do not change what the stage reviewed. */
export function workflowDependenciesChanged(
  stage: EditableStage,
  before: WorkspaceProjection,
  after: WorkspaceProjection,
): boolean {
  return canonicalJson(completedInputs(stage, before)) !== canonicalJson(completedInputs(stage, after));
}
