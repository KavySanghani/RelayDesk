import { expect, test } from "vitest";
import {
  type CanonicalEntity,
  editableStageSchema,
  evaluateWorkflowTransition,
  type WorkflowDatasetBounds,
  workflowDependenciesChanged,
  type WorkspaceProjection,
} from "../src/index.js";

const workspaceId = "12345678-1234-4234-8234-123456789012";
const chartId = "12345678-1234-4234-8234-123456789013";
const start = "2026-10-10T09:00:00.000Z";
const end = "2026-10-10T11:00:00.000Z";
const dataset = { version: 1, start, end } satisfies WorkflowDatasetBounds;
const base = { entityId: workspaceId, workspaceId, revision: "13", schemaVersion: 1, updatedAt: start } as const;
const stages = editableStageSchema.options;

function projection(stage: Extract<CanonicalEntity, { entityType: "workflow" }>["state"]["stage"],
  reviewRequired = false): WorkspaceProjection {
  return {
    workspace: { id: workspaceId, name: "Fixture", datasetVersion: 1, revision: "1", status: "active", createdAt: start, updatedAt: start },
    entities: [
      { ...base, entityType: "workflow", state: { stage, reviewRequired } },
      { ...base, entityType: "context", state: {
        objective: "Review checkout failures", rationale: "", observation: "Requests failed",
        hypothesis: "", lastCompleted: null, nextAction: null, evidenceReviewed: true, lastEvent: null,
      } },
      { ...base, entityType: "operational", state: {
        route: "studio", activePanel: "charts", selectedChartId: chartId, selectedSeries: null,
        filters: { service: "all", start, end }, zoom: null, anchor: null, focus: null,
        documentSelection: null, scrollRatio: null,
      } },
      { ...base, entityId: chartId, entityType: "chart", kind: "errorRate", titleChangedRevision: "2", colorChangedRevision: "1",
        state: { title: "Errors", color: "indigo", toggles: { showGrid: true, showLegend: true } } },
      { ...base, entityType: "scenario", state: {
        raw: { requests: "24000", currentRateBps: "840", rollbackRateBps: "200", targetedMitigationRateBps: "330" },
        labels: { rollback: "", targetedMitigation: "" }, assumptions: "Sample traffic", formulaVersion: 1,
        selectedOption: "rollback",
      } },
      { ...base, entityType: "decision", state: {
        option: "targetedMitigation", recommendation: "Target the checkout regression", rationale: "Minimize risk",
        risks: "Mitigation may fail", reviewed: true,
      } },
      { ...base, entityType: "document", state: { body: "Review the sample data.", format: "plain-text" } },
    ],
  };
}

test("permits adjacent forward transitions and all backward transitions in the editable stage matrix", () => {
  for (const [index, from] of stages.entries()) {
    const current = projection(from);
    for (const [next, to] of stages.entries()) {
      const result = evaluateWorkflowTransition(current, dataset, to);
      expect(result.allowed, `${from} -> ${to}`).toBe(next <= index + 1);
      if (next < index) expect(result).toMatchObject({ reason: "backward", requiredRefs: [] });
      if (next === index + 1) expect(result).toMatchObject({ reason: "forward", unmet: [] });
    }
    for (const target of ["submitted", "unknown"]) {
      expect(evaluateWorkflowTransition(current, dataset, target)).toMatchObject({ allowed: false, reason: "invalid_stage" });
    }
  }
  expect(evaluateWorkflowTransition(projection("submitted"), dataset, "review")).toMatchObject({ allowed: false });
});

test("guards progression cumulatively and uses current selected canonical dependency revisions", () => {
  const current = projection("decide");
  expect(evaluateWorkflowTransition(current, dataset, "review").requiredRefs).toEqual([
    { entityType: "context", entityId: workspaceId, revision: "13" },
    { entityType: "operational", entityId: workspaceId, revision: "13" },
    { entityType: "chart", entityId: chartId, revision: "13" },
    { entityType: "scenario", entityId: workspaceId, revision: "13" },
    { entityType: "decision", entityId: workspaceId, revision: "13" },
  ]);
  const context = current.entities.find((row) => row.entityType === "context");
  const operational = current.entities.find((row) => row.entityType === "operational");
  const scenario = current.entities.find((row) => row.entityType === "scenario");
  const decision = current.entities.find((row) => row.entityType === "decision");
  if (!context || !operational || !scenario || !decision) throw new Error("Missing fixture row.");
  context.state.evidenceReviewed = false;
  operational.state.filters.start = "2026-10-10T08:00:00.000Z";
  scenario.state.raw.targetedMitigationRateBps = "invalid";
  decision.state.rationale = "  ";
  expect(evaluateWorkflowTransition(current, dataset, "review")).toMatchObject({
    allowed: false, reason: "unmet_requirements", unmet: ["evidenceReviewed", "filter", "scenarioOptions", "rationale"],
  });
  expect(evaluateWorkflowTransition(current, null, "collect")).toMatchObject({ allowed: true, reason: "backward" });
});

test("rechecks stale review with current required fields and keeps drafts on backtracking", () => {
  const reviewed = projection("review");
  expect(evaluateWorkflowTransition(reviewed, dataset, "decide")).toMatchObject({
    allowed: true, reviewRequired: true, reason: "backward",
  });
  const current = projection("review", true);
  expect(evaluateWorkflowTransition(current, dataset, "review")).toMatchObject({
    allowed: true, reviewRequired: false, reason: "recheck",
  });
  const decision = current.entities.find((row) => row.entityType === "decision");
  const operational = current.entities.find((row) => row.entityType === "operational");
  if (!decision || !operational) throw new Error("Missing fixture row.");
  decision.state.reviewed = false;
  operational.state.activePanel = "notes";
  expect(workflowDependenciesChanged("review", reviewed, current)).toBe(false);
  expect(evaluateWorkflowTransition(current, dataset, "review")).toMatchObject({
    allowed: false, reviewRequired: true, unmet: ["reviewAcknowledgement"],
  });
  decision.state.risks = "Updated risk";
  expect(workflowDependenciesChanged("review", reviewed, current)).toBe(true);
  expect(workflowDependenciesChanged("decide", reviewed, current)).toBe(false);
});
