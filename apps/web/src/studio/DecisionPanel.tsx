import {
  calculateScenario,
  decisionStateSchema,
  decisionTextLimits,
  type EntityPatch,
  type EntityState,
  scenarioOptionSchema,
} from "@relaydesk/contracts";
import { useId, useState } from "react";
import { type ChartEntity, type ChartOperationalState, serviceLabels } from "./chart-data";
import "./decision.css";

type Decision = EntityState<"decision">;
type Scenario = EntityState<"scenario">;
type Option = NonNullable<Decision["option"]>;
type TextField = keyof typeof decisionTextLimits;

const textFields = [
  { key: "recommendation", label: "Recommendation", rows: 3 },
  { key: "rationale", label: "Rationale", rows: 5 },
  { key: "risks", label: "Risks", rows: 3 },
] as const satisfies ReadonlyArray<{ key: TextField; label: string; rows: number }>;

const optionNames: Record<Option, string> = {
  rollback: "Rollback",
  targetedMitigation: "Targeted mitigation",
};

const stageNames: Record<EntityState<"workflow">["stage"], string> = {
  collect: "Collect",
  analyze: "Analyze",
  compare: "Compare",
  decide: "Decide",
  review: "Review",
  submitted: "Submitted",
};

const formatInteger = new Intl.NumberFormat("en-US");

function optionName(scenario: Scenario, option: Option): string {
  const label = scenario.labels[option];
  return label.trim() && label !== optionNames[option] ? `${optionNames[option]} (${label})` : optionNames[option];
}

export function readDecisionControls(root: ParentNode): Decision | null {
  const option = root.querySelector<HTMLSelectElement>("[name='decision-option']")?.value;
  const state = decisionStateSchema.safeParse({
    option: option === "" ? null : option,
    ...Object.fromEntries(textFields.map(({ key }) => [
      key, root.querySelector<HTMLTextAreaElement>(`[name="decision-${key}"]`)?.value,
    ])),
    reviewed: root.querySelector<HTMLInputElement>("[name='decision-reviewed']")?.checked,
  });
  return state.success ? state.data : null;
}

export type DecisionPanelProps = {
  decision: Decision;
  scenario: Scenario;
  disabled: boolean;
  onPatch: (patch: EntityPatch<"decision">) => void;
};

export function DecisionPanel({ decision, scenario, disabled, onPatch }: DecisionPanelProps) {
  const id = useId();
  const [invalidDrafts, setInvalidDrafts] = useState<Partial<Record<TextField, string>>>({});

  function changeText(key: TextField, value: string) {
    const accepted = decisionStateSchema.shape[key].safeParse(value).success;
    setInvalidDrafts((previous) => {
      if (!accepted) return { ...previous, [key]: value };
      if (previous[key] === undefined) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
    if (accepted && value !== decision[key]) onPatch({ [key]: value });
  }

  return (
    <section id="decision-draft" tabIndex={-1} className="card decision-panel" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>Decision draft</h2>
      <fieldset className="decision-fields" aria-labelledby={`${id}-heading`} disabled={disabled}>
        <label className="decision-field">
          Selected option
          <select name="decision-option" aria-label="Selected option" value={decision.option ?? ""} onChange={(event) => {
            const value = event.currentTarget.value;
            const option = scenarioOptionSchema.safeParse(value);
            if (value === "" || option.success) onPatch({ option: option.success ? option.data : null });
          }}>
            <option value="">Select an option</option>
            {scenarioOptionSchema.options.map((option) => (
              <option key={option} value={option}>{optionName(scenario, option)}</option>
            ))}
          </select>
        </label>
        {textFields.map(({ key, label, rows }) => {
          const helpId = `${id}-${key}-help`;
          const errorId = `${id}-${key}-error`;
          const rejected = invalidDrafts[key] !== undefined;
          const text = invalidDrafts[key] ?? decision[key];
          const limit = formatInteger.format(decisionTextLimits[key]);
          return (
            <div className="decision-field" key={key}>
              <label htmlFor={`${id}-${key}`}>{label}</label>
              <textarea
                id={`${id}-${key}`}
                name={`decision-${key}`}
                rows={rows}
                value={text}
                aria-invalid={rejected || undefined}
                aria-describedby={rejected ? `${helpId} ${errorId}` : helpId}
                onChange={(event) => changeText(key, event.currentTarget.value)}
              />
              <p className="quiet" id={helpId}>{formatInteger.format(Array.from(text).length)} / {limit} characters</p>
              {rejected && (
                <p className="error-message" id={errorId} role="alert">
                  Use up to {limit} characters of valid text. This edit remains in this tab until it is valid.
                </p>
              )}
            </div>
          );
        })}
        <label className="decision-check">
          <input name="decision-reviewed" type="checkbox" checked={decision.reviewed}
            onChange={(event) => onPatch({ reviewed: event.currentTarget.checked })} />
          I reviewed the decision and supporting evidence
        </label>
      </fieldset>
    </section>
  );
}

export type ReviewPreviewProps = {
  decision: Decision;
  scenario: Scenario;
  context: EntityState<"context">;
  workflow: EntityState<"workflow">;
  operational: ChartOperationalState;
  chart: ChartEntity | null;
  pending: boolean;
  notes?: string;
};

export function ReviewPreview({ decision, scenario, context, workflow, operational, chart, pending, notes }: ReviewPreviewProps) {
  const id = useId();
  const calculation = calculateScenario(scenario.raw);
  const { filters, zoom } = operational;

  return (
    <section id="report-preview" tabIndex={-1} className="card decision-preview" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>Review preview</h2>
      {pending && <p className="decision-preview-notice">Local workspace changes are pending server acknowledgement.</p>}
      {workflow.reviewRequired && <p className="decision-preview-notice">Review required. Check the current evidence and decision below.</p>}
      <dl className="decision-preview-details">
        <div><dt>Workflow stage</dt><dd>{stageNames[workflow.stage]}</dd></div>
        <div><dt>Review acknowledgement</dt><dd>{decision.reviewed ? "Checked" : "Unchecked"}</dd></div>
        <div><dt>Objective</dt><dd className="preserve-text">{context.objective}</dd></div>
        <div><dt>Evidence chart</dt><dd>{chart?.state.title ?? "No chart selected"}</dd></div>
        <div>
          <dt>Evidence filter</dt>
          <dd>
            {serviceLabels[filters.service]}, <time dateTime={filters.start}>{filters.start}</time> to{" "}
            <time dateTime={filters.end}>{filters.end}</time>
          </dd>
        </div>
        {zoom && (
          <div>
            <dt>Chart zoom</dt>
            <dd><time dateTime={zoom.start}>{zoom.start}</time> to <time dateTime={zoom.end}>{zoom.end}</time></dd>
          </div>
        )}
        <div><dt>Observation</dt><dd className="preserve-text">{context.observation || "No observation entered"}</dd></div>
        {notes !== undefined && (
          <div><dt>Investigation notes</dt><dd className="preserve-text">{notes || "No notes entered"}</dd></div>
        )}
        <div><dt>Scenario assumptions</dt><dd className="preserve-text">{scenario.assumptions || "No assumptions entered"}</dd></div>
        <div><dt>Selected decision option</dt><dd>{decision.option ? optionName(scenario, decision.option) : "No option selected"}</dd></div>
        {textFields.map(({ key, label }) => (
          <div key={key}><dt>{label}</dt><dd className="preserve-text">{decision[key] || "No text entered"}</dd></div>
        ))}
      </dl>
      <h3>Estimated failures</h3>
      {calculation.valid ? (
        <>
          <p className="quiet">Formula v{scenario.formulaVersion} for {formatInteger.format(calculation.inputs.requests)} requests.</p>
          <dl className="decision-preview-details">
            <div><dt>Current failure estimate</dt><dd>{formatInteger.format(calculation.results.currentEstimatedFailures)}</dd></div>
            {scenarioOptionSchema.options.map((option) => {
              const { estimatedFailures, avoidedFailures } = calculation.results[option];
              return (
                <div key={option}>
                  <dt>{optionName(scenario, option)}</dt>
                  <dd>{formatInteger.format(estimatedFailures)} estimated failures, {formatInteger.format(avoidedFailures)} failures avoided</dd>
                </div>
              );
            })}
          </dl>
        </>
      ) : <p className="quiet">Enter valid calculator inputs to see estimates.</p>}
    </section>
  );
}
