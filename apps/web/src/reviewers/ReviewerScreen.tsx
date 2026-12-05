import { calculateScenario, type ReviewerWorkspace, type SubmittedReport, uuidSchema } from "@relaydesk/contracts";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { ApiRequestError, type ExpectedSession, relayApi } from "../api/client";
import { checkReviewerSignOut, LocalSignOutPending } from "../offline/browser-storage";
import { SubmittedReportContent } from "../reports/SubmittedReport";
import "./reviewers.css";

type ReviewView =
  | { status: "checking" | "offline" | "unavailable" | "denied" | "signed-out" }
  | { status: "allowed"; workspace: ReviewerWorkspace; report: SubmittedReport | null };

const pollMs = 5_000;

function useReviewerView(workspaceId: string) {
  const [view, setView] = useState<ReviewView>({ status: "checking" });

  useEffect(() => {
    let generation = 0;
    let terminal = false;
    let timer: number | undefined;
    let active: AbortController | undefined;
    let expected: ExpectedSession | undefined;
    let delay = pollMs;

    function cancel() {
      generation += 1;
      window.clearTimeout(timer);
      active?.abort();
      active = undefined;
    }

    async function refresh() {
      if (terminal || document.visibilityState !== "visible" || !navigator.onLine) return;
      const current = ++generation;
      const controller = new AbortController();
      active = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      try {
        if (!expected) {
          const session = await relayApi.session(signal);
          if (generation !== current) return;
          expected = { ownerId: session.id, sessionInstance: session.sessionInstance };
        }
        await checkReviewerSignOut(expected, signal);
        if (generation !== current || signal.aborted) return;
        const workspace = await relayApi.reviewerWorkspace(workspaceId, signal, expected);
        if (generation !== current) return;
        if (workspace.workspace.id !== workspaceId) throw new Error("The reviewer response belongs to another workspace.");
        const report = workspace.workflow.stage === "submitted" ? await relayApi.report(workspaceId, signal, expected) : null;
        await checkReviewerSignOut(expected, signal);
        if (generation !== current || signal.aborted) return;
        if (report && report.workspaceId !== workspaceId) throw new Error("The report belongs to another workspace.");
        setView({ status: "allowed", workspace, report });
        delay = pollMs;
      } catch (error) {
        if (generation !== current) return;
        if (error instanceof LocalSignOutPending) {
          terminal = true;
          setView({ status: "signed-out" });
        } else if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) {
          terminal = true;
          setView({ status: error.status === 401 ? "signed-out" : "denied" });
        } else {
          setView({ status: navigator.onLine ? "unavailable" : "offline" });
          const retryAfter = error instanceof ApiRequestError ? (error.retryAfterMs ?? 0) : 0;
          delay = Math.max(Math.min(delay * 2, 60_000), retryAfter);
        }
      } finally {
        if (generation === current) {
          active = undefined;
          if (!terminal) timer = window.setTimeout(() => void refresh(), delay);
        }
      }
    }

    function recheck() {
      if (terminal) return;
      cancel();
      setView({ status: navigator.onLine ? "checking" : "offline" });
      void refresh();
    }

    function suspend() {
      if (terminal) return;
      cancel();
      setView({ status: navigator.onLine ? "checking" : "offline" });
    }

    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) recheck();
    }

    window.addEventListener("focus", recheck);
    window.addEventListener("online", recheck);
    window.addEventListener("offline", suspend);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", recheck);
    recheck();

    return () => {
      cancel();
      window.removeEventListener("focus", recheck);
      window.removeEventListener("online", recheck);
      window.removeEventListener("offline", suspend);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [workspaceId]);

  return view;
}

const options = { rollback: "Rollback", targetedMitigation: "Targeted mitigation" } as const;
const stages = { collect: "Collect", analyze: "Analyze", compare: "Compare", decide: "Decide", review: "Review", submitted: "Submitted" } as const;

function SharedDraft({ data }: { data: ReviewerWorkspace }) {
  const { context, document, charts, decision, scenario } = data;
  const estimate = calculateScenario(scenario.raw);
  return (
    <>
      <section className="card stack">
        <h2>Investigation</h2>
        <dl className="reviewer-details">
          <dt>Objective</dt><dd>{context.objective}</dd>
          <dt>Rationale</dt><dd>{context.rationale || "None recorded"}</dd>
          <dt>Observation</dt><dd>{context.observation || "None recorded"}</dd>
          <dt>Hypothesis</dt><dd>{context.hypothesis || "None recorded"}</dd>
        </dl>
      </section>
      <section className="card stack">
        <h2>Notes</h2>
        <p className="reviewer-text">{document.body || "No notes recorded yet."}</p>
      </section>
      <section className="card stack">
        <h2>Chart settings</h2>
        <ul className="stack">
          {charts.map(({ kind, configuration }) => (
            <li className="reviewer-text" key={kind}>
              <strong>{configuration.title}</strong> · {configuration.color} · Grid {configuration.toggles.showGrid ? "on" : "off"} · Legend {configuration.toggles.showLegend ? "on" : "off"}
            </li>
          ))}
        </ul>
      </section>
      <section className="card stack">
        <h2>Scenario comparison</h2>
        <dl className="reviewer-details">
          <dt>Requests</dt><dd>{scenario.raw.requests || "Not entered"}</dd>
          <dt>Current rate (bps)</dt><dd>{scenario.raw.currentRateBps || "Not entered"}</dd>
          <dt>{scenario.labels.rollback || options.rollback} rate (bps)</dt><dd>{scenario.raw.rollbackRateBps || "Not entered"}</dd>
          <dt>{scenario.labels.targetedMitigation || options.targetedMitigation} rate (bps)</dt><dd>{scenario.raw.targetedMitigationRateBps || "Not entered"}</dd>
          <dt>Selected option</dt><dd>{scenario.selectedOption ? options[scenario.selectedOption] : "None selected"}</dd>
          <dt>Assumptions</dt><dd>{scenario.assumptions || "None recorded"}</dd>
        </dl>
        {estimate.valid ? (
          <p>Estimated failures · Current {estimate.results.currentEstimatedFailures.toLocaleString()} · Rollback {estimate.results.rollback.estimatedFailures.toLocaleString()} · Targeted mitigation {estimate.results.targetedMitigation.estimatedFailures.toLocaleString()}</p>
        ) : <p className="quiet">Results are available when the recorded inputs are complete and valid.</p>}
      </section>
      <section className="card stack">
        <h2>Decision draft</h2>
        <dl className="reviewer-details">
          <dt>Option</dt><dd>{decision.option ? options[decision.option] : "None selected"}</dd>
          <dt>Recommendation</dt><dd>{decision.recommendation || "None recorded"}</dd>
          <dt>Rationale</dt><dd>{decision.rationale || "None recorded"}</dd>
          <dt>Risks</dt><dd>{decision.risks || "None recorded"}</dd>
          <dt>Reviewed</dt><dd>{decision.reviewed ? "Yes" : "No"}</dd>
        </dl>
      </section>
    </>
  );
}

function ReviewDetails({ workspaceId }: { workspaceId: string }) {
  const view = useReviewerView(workspaceId);
  if (view.status === "allowed") {
    const { workspace, workflow } = view.workspace;
    return (
      <div className="stack">
        <Link to="/app">Workspaces</Link>
        <h1>{workspace.name}</h1>
        <p className="quiet">Reviewer view · Read only · {stages[workflow.stage]}{workflow.reviewRequired ? " · Review required" : ""}{workspace.status === "archived" ? " · Archived" : ""}</p>
        <SharedDraft data={view.workspace} />
        {view.report && <SubmittedReportContent record={view.report} />}
      </div>
    );
  }

  const messages = {
    checking: "Checking current access…",
    offline: "Connect to view this shared workspace.",
    unavailable: "The shared workspace is temporarily unavailable. Checking again when connected.",
    denied: "Access to this shared workspace is unavailable.",
    "signed-out": "Sign in to check your reviewer access.",
  } as const;
  return (
    <div className="stack">
      <h1>Shared workspace</h1>
      <output>{messages[view.status]}</output>
      <Link to={view.status === "signed-out" ? "/login" : "/app"}>{view.status === "signed-out" ? "Sign in" : "Workspaces"}</Link>
    </div>
  );
}

export function ReviewerScreen() {
  const id = uuidSchema.safeParse(useParams().workspaceId);
  return id.success ? <ReviewDetails key={id.data} workspaceId={id.data} /> : (
    <div className="stack">
      <h1>Shared workspace</h1>
      <p>Access to this shared workspace is unavailable.</p>
      <Link to="/app">Workspaces</Link>
    </div>
  );
}
