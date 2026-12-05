import { contextStateSchema, type EntityPatch, type EntityState } from "@relaydesk/contracts";
import { useId, useState } from "react";
import "./context.css";

type ContextState = EntityState<"context">;
type ContextPatch = EntityPatch<"context">;
type CommittedEvent = NonNullable<ContextState["lastEvent"]>;

const textFields = [
  { key: "objective", label: "Objective", limit: 300, rows: 2 },
  { key: "rationale", label: "Rationale", limit: 1_000, rows: 3 },
  { key: "observation", label: "Observation", limit: 2_000, rows: 3 },
  { key: "hypothesis", label: "Hypothesis", limit: 1_000, rows: 3 },
  { key: "nextAction", label: "Next action override", limit: 300, rows: 2 },
] as const;

type TextField = typeof textFields[number]["key"];

const eventNames: Record<CommittedEvent["type"], string> = {
  workspace_created: "Workspace created",
  context_updated: "Context updated",
  document_updated: "Document updated",
  chart_updated: "Chart updated",
  scenario_updated: "Scenario updated",
  workflow_advanced: "Workflow advanced",
  decision_updated: "Decision updated",
  report_submitted: "Report submitted",
};

const stageNames: Record<NonNullable<ContextState["lastCompleted"]>, string> = {
  collect: "Collect",
  analyze: "Analyze",
  compare: "Compare",
  decide: "Decide",
  review: "Review",
};

export type ContextPanelProps = {
  context: ContextState;
  disabled: boolean;
  pending: boolean;
  onPatch: (patch: ContextPatch) => void;
};

export function readContextControls(root: ParentNode): unknown {
  const selector = (key: TextField) => root.querySelector<HTMLTextAreaElement>(`[name="context-${key}"]`);
  const lastCompleted = root.querySelector<HTMLElement>("[data-context-last-completed]")?.dataset.contextLastCompleted;
  const nextAction = selector("nextAction");
  const event = root.querySelector<HTMLElement>("[data-context-event]");
  const eventType = event?.dataset.contextEvent;
  const state = contextStateSchema.safeParse({
    ...Object.fromEntries(textFields.map(({ key }) => [key, selector(key)?.value])),
    nextAction: nextAction?.value === "" && nextAction.dataset.contextNull === "true" ? null : nextAction?.value,
    evidenceReviewed: root.querySelector<HTMLInputElement>("[name='context-evidenceReviewed']")?.checked,
    lastCompleted: lastCompleted === "" ? null : lastCompleted,
    lastEvent: eventType === "" ? null : {
      type: eventType,
      sourceRevision: event?.dataset.contextRevision,
      occurredAt: event?.querySelector("time")?.dateTime,
    },
  });
  return state.success ? state.data : null;
}

export function ContextPanel({ context, disabled, pending, onPatch }: ContextPanelProps) {
  const id = useId();
  const [invalidDrafts, setInvalidDrafts] = useState<Partial<Record<TextField, string>>>({});

  function patchText(key: TextField, raw: string) {
    const value = key === "nextAction" && raw === "" ? null : raw;
    if (!contextStateSchema.shape[key].safeParse(value).success) {
      setInvalidDrafts((previous) => ({ ...previous, [key]: raw }));
      return;
    }
    setInvalidDrafts((previous) => {
      if (previous[key] === undefined) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
    if (value !== context[key]) onPatch({ [key]: value });
  }

  const lastEvent = context.lastEvent;
  return (
    <section className="card context-panel" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>Investigation context</h2>
      <fieldset className="context-fields" disabled={disabled}>
        {textFields.map(({ key, label, limit, rows }) => {
          const invalid = invalidDrafts[key] !== undefined;
          return (
            <div className="context-field" key={key}>
              <label htmlFor={key === "objective" ? "objective" : `${id}-${key}`}>{label}</label>
              <textarea
                id={key === "objective" ? "objective" : `${id}-${key}`}
                name={`context-${key}`}
                rows={rows}
                value={invalidDrafts[key] ?? context[key] ?? ""}
                aria-invalid={invalid || undefined}
                aria-describedby={invalid ? `${id}-${key}-error` : undefined}
                data-context-null={key === "nextAction" ? String(context.nextAction === null) : undefined}
                onChange={(event) => patchText(key, event.currentTarget.value)}
              />
              {invalid && (
                <p id={`${id}-${key}-error`} className="error-message">
                  {key === "objective" ? `Enter an objective of 1 to ${limit} characters.` : `Use up to ${limit.toLocaleString("en-US")} characters of valid text.`}
                  {" This edit remains in this tab until it is valid."}
                </p>
              )}
            </div>
          );
        })}
        <label className="context-check">
          <input name="context-evidenceReviewed" type="checkbox" checked={context.evidenceReviewed}
            onChange={(event) => onPatch({ evidenceReviewed: event.currentTarget.checked })} />
          Evidence reviewed
        </label>
      </fieldset>

      <dl className="context-metadata">
        <div>
          <dt>Last completed step</dt>
          <dd data-context-last-completed={context.lastCompleted ?? ""}>
            {context.lastCompleted ? stageNames[context.lastCompleted] : "No step completed"}
          </dd>
        </div>
        <div>
          <dt>Latest committed event</dt>
          <dd data-context-event={lastEvent?.type ?? ""} data-context-revision={lastEvent?.sourceRevision}>
            {lastEvent ? (
              <>
                {eventNames[lastEvent.type]}, revision {lastEvent.sourceRevision}
                <time dateTime={lastEvent.occurredAt}>{new Date(lastEvent.occurredAt).toUTCString()}</time>
              </>
            ) : "No event recorded"}
          </dd>
        </div>
      </dl>
      {pending && <p className="quiet">Context changes are pending server acknowledgement.</p>}
    </section>
  );
}
