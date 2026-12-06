import {
  calculateScenario, type CheckoutDataset, deriveResumeNextAction, type ResumeResponse,
  validSubmissionDecisionSchema, type WorkspaceProjection,
} from "@relaydesk/contracts";
import type { OwnerRepository } from "@relaydesk/continuity";
import type { ReactNode } from "react";
import type { ExpectedSession } from "../api/client";
import { syncStatus, useOwnerSync } from "../sync/owner-sync";
import { receiptFromWorkspace, receiptLabel } from "./recovery-model";
import { EnrichmentStatus } from "./EnrichmentStatus";
import "./recovery.css";

const actions = {
  workspace_created: "Workspace created",
  context_updated: "Investigation context updated",
  document_updated: "Draft notes updated",
  chart_updated: "Evidence chart updated",
  scenario_updated: "Scenario updated",
  workflow_advanced: "Workflow advanced",
  decision_updated: "Decision draft updated",
  report_submitted: "Report submitted",
};

const rangeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const numberFormat = new Intl.NumberFormat();

export function ResumeCapsule({ projection: loaded, resume, snapshot, dataset, offline, stored, expected, children }: {
  projection: WorkspaceProjection;
  resume: ResumeResponse | null;
  snapshot: Awaited<ReturnType<OwnerRepository["captureRecovery"]>>;
  dataset: CheckoutDataset | null;
  offline: boolean;
  stored: boolean;
  expected: ExpectedSession;
  children: ReactNode;
}) {
  const sync = useOwnerSync();
  const projection = snapshot?.projection ?? loaded;
  const rows = projection.entities;
  const context = rows.find((row) => row.entityType === "context");
  const workflow = rows.find((row) => row.entityType === "workflow");
  const document = rows.find((row) => row.entityType === "document");
  const scenario = rows.find((row) => row.entityType === "scenario");
  const decision = rows.find((row) => row.entityType === "decision");
  const operating = rows.find((row) => row.entityType === "operational")?.state;
  const chart = rows.filter((row) => row.entityType === "chart").find((row) => row.entityId === operating?.selectedChartId);
  const pending = snapshot?.manifest.pendingIntentIds.length ?? 0;
  const lastAck = snapshot?.lastAckAt ?? null;
  const receipt = receiptFromWorkspace(projection, resume, snapshot ? {
    status: snapshot.localSubmission, receiptId: snapshot.manifest.receiptId,
  } : undefined);
  const actionSource = resume?.manifest.lastMeaningfulActionSource;
  const manifestActivity = resume?.manifest.lastMeaningfulAction && actionSource && (actionSource.entityType === "workspace"
    || rows.some(({ entityType, entityId }) => entityType === actionSource.entityType && entityId === actionSource.entityId))
    ? { kind: resume.manifest.lastMeaningfulAction, source: actionSource } : null;
  const event = snapshot ? snapshot.acknowledgedActivity : manifestActivity;
  const next = deriveResumeNextAction(projection, dataset);
  const calculated = scenario && calculateScenario(scenario.state.raw);
  const completeDecision = decision && validSubmissionDecisionSchema.safeParse(decision.state).success;
  const unavailable = !context || !workflow || !document || !scenario || !decision || !operating || !dataset
    || (operating.selectedChartId !== null && !chart);
  const source = pending > 0 ? "Includes local changes" : !resume || offline ? "Cached server state" : "Server state";
  return (
    <section className="card resume-capsule" aria-label="Resume Capsule">
      <header className="resume-header">
        <div><h2>Resume Capsule</h2><p className="preserve-text">{context?.state.objective ?? "Saved objective unavailable"}</p></div>
        <span className="resume-source">{source}</span>
      </header>
      {context?.state.rationale && <p className="resume-purpose preserve-text">{context.state.rationale}</p>}
      <div className="resume-main">
        <div className="resume-next">
          <p>{next.source === "override" ? "Next step you set" : "Next unfinished step"}</p>
          <h3>{next.text}</h3>
          <div className="resume-actions">{children}<a href="#objective">Review context</a></div>
        </div>
        <dl className="resume-status">
          <div><dt>Stage</dt><dd className="resume-stage">{workflow?.state.stage ?? "Unavailable"}</dd></div>
          <div><dt>Last recorded step</dt><dd>{event ? actions[event.kind] : "Unavailable"}
          </dd></div>
          <div><dt>Sync on this device</dt><dd>{syncStatus(sync, {
            pending, needsAttention: snapshot?.needsAttentionCount ?? 0, offline, storageError: !stored, lastAcknowledged: lastAck,
          })}{lastAck !== null && <small>Last synced {new Date(lastAck).toLocaleString()}</small>}</dd></div>
        </dl>
      </div>
      <details className="resume-saved"><summary>Review saved work</summary>
      <div className="resume-previews">
        <div><h3>Evidence</h3><p>{chart?.state.title ?? (operating?.selectedChartId ? "Saved chart unavailable" : "No chart selected")}</p>
          {operating && <small>{rangeFormat.formatRange(new Date(operating.filters.start), new Date(operating.filters.end))} UTC · {operating.filters.service === "all" ? "All services" : operating.filters.service}</small>}
        </div>
        <div><h3>Draft notes</h3><p className="resume-excerpt preserve-text">{document ? document.state.body.trim() || "No notes recorded" : "Draft unavailable"}</p></div>
        <div><h3>Scenario</h3><p>{calculated?.valid
          ? `${numberFormat.format(calculated.results.currentEstimatedFailures)} estimated failures at the current rate`
          : calculated ? "Incomplete or invalid inputs saved" : "Calculator unavailable"}</p>
          {scenario && <small>{scenario.state.selectedOption ? scenario.state.labels[scenario.state.selectedOption] : "No preferred option yet"}</small>}
        </div>
        <div><h3>Decision</h3><p>{!decision ? "Decision unavailable" : completeDecision ? "Decision fields complete" : "Unfinished decision draft"}</p>
          <small>{receipt ? receiptLabel[receipt.status] : "Receipt status unavailable"}</small>
        </div>
      </div>
      </details>
      {unavailable && <output className="resume-notice">Some saved state is unavailable. The Studio will open the compatible state it can recover.</output>}
      <a className="resume-inspector-link" href="#recovery-inspector">See recovered fields</a>
      <details className="resume-technical"><summary>Technical details</summary><div className="resume-footer">
        {event && <span>Source revision {event.source.revision}</span>}
        {snapshot && <span>This device · {snapshot.manifest.sourceDeviceId.slice(0, 8)}</span>}
        {pending > 0 && <span>{pending} pending {pending === 1 ? "change" : "changes"} on this device</span>}
        {resume && <span>Server snapshot <time dateTime={resume.readAt}>{new Date(resume.readAt).toLocaleString()}</time></span>}
        <EnrichmentStatus workspaceId={projection.workspace.id} expected={expected} offline={offline} snapshot={resume?.readAt} />
      </div></details>
    </section>
  );
}
