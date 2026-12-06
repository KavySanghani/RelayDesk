import {
  editableStageSchema, type EditableStage, type EntityState, evaluateWorkflow, evaluateWorkflowTransition,
  type WorkflowDatasetBounds, type WorkflowRequirement, type WorkspaceProjection,
} from "@relaydesk/contracts";
import "./workflow.css";

type Workflow = EntityState<"workflow">;
const steps = editableStageSchema.options;
const labels: Record<EditableStage, string> = {
  collect: "Collect", analyze: "Analyze", compare: "Compare", decide: "Decide", review: "Review",
};
const requirements: Record<WorkflowRequirement, string> = {
  objective: "Enter the investigation objective",
  evidenceReviewed: "Mark the sample evidence as reviewed",
  filter: "Choose a valid dataset time range",
  selectedChart: "Select an evidence chart",
  observation: "Record an observation",
  scenarioOptions: "Enter valid assumptions for both scenario options",
  scenarioOption: "Choose the preferred scenario",
  assumptions: "Describe the assumptions",
  recommendation: "Enter a recommendation",
  rationale: "Explain the decision",
  risks: "Record the risks",
  decisionOption: "Select the decision option",
  reviewAcknowledgement: "Acknowledge the review",
};

export function readWorkflowControls(root: ParentNode): unknown {
  const status = root.querySelector<HTMLElement>("[data-workflow-stage]")?.dataset;
  if (!status) return null;
  return { stage: status.workflowStage, reviewRequired: status.workflowReviewRequired === "true" };
}

export function WorkflowStepper({ workflow, workspace, dataset, disabled, busy, onTransition }: {
  workflow: Workflow;
  workspace: WorkspaceProjection;
  dataset: WorkflowDatasetBounds | null;
  disabled: boolean;
  busy: boolean;
  onTransition(stage: EditableStage): void;
}) {
  const current = workflow.stage === "submitted" ? steps.length : steps.indexOf(workflow.stage);
  const stage = steps[current];
  const next = steps[current + 1];
  const evaluation = evaluateWorkflow(workspace, dataset);
  const missing = next
    ? evaluateWorkflowTransition(workspace, dataset, next).unmet
    : stage ? steps.flatMap((item) => evaluation.unmetByStage[item]) : [];
  const canRecheck = stage === "review" && workflow.reviewRequired
    && evaluateWorkflowTransition(workspace, dataset, "review").allowed;

  return (
    <section className="card workflow-stepper" id="workflow" tabIndex={-1} aria-label="Investigation workflow">
      <div className="workflow-intro"><h2>Investigation progress</h2>{stage && <span>Step {current + 1} of {steps.length}</span>}</div>
      <ol className="workflow-steps">
        {steps.map((step, index) => {
          const active = current === index;
          const available = index < current || index === current + 1 && missing.length === 0;
          return (
            <li key={step}>
              {active ? (
                <span aria-current="step" data-workflow-stage={step} data-workflow-review-required={workflow.reviewRequired}>{labels[step]}</span>
              ) : (
                <button type="button" disabled={disabled || busy || !available || !stage} onClick={() => onTransition(step)}>{labels[step]}</button>
              )}
            </li>
          );
        })}
      </ol>
      {workflow.stage === "submitted" && (
        <p data-workflow-stage="submitted" data-workflow-review-required={workflow.reviewRequired}>Submitted</p>
      )}
      {missing.length > 0 && (
        <div className="workflow-requirements">
          <p>{next ? `Before ${labels[next]}` : "Before the review is complete"}</p>
          <ul>{missing.map((key) => <li key={key}>{requirements[key]}</li>)}</ul>
        </div>
      )}
      {workflow.reviewRequired && (
        <div className="workflow-requirements">
          <p>Review required. Check the current evidence and decision.</p>
          {stage === "review" && (
            <button className="button button-secondary" type="button" disabled={disabled || busy || !canRecheck} onClick={() => onTransition("review")}>Confirm review of current evidence</button>
          )}
        </div>
      )}
    </section>
  );
}
