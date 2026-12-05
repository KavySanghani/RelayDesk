import { type SubmittedReport, uuidSchema } from "@relaydesk/contracts";
import { Link, type LoaderFunctionArgs, redirect, useLoaderData, useOutletContext } from "react-router";
import { relayApi } from "../api/client";
import { signInRequired, type WorkspaceSessionContext } from "../auth/accounts";
import { withBrowserOwner } from "../offline/browser-storage";

export async function reportLoader({ params, request }: LoaderFunctionArgs) {
  const id = uuidSchema.safeParse(params.workspaceId);
  if (!id.success) throw new Response("Report unavailable", { status: 404 });
  try {
    return await withBrowserOwner(request.signal, async ({ user }) => {
      const record = await relayApi.report(id.data, request.signal, { ownerId: user.id, sessionInstance: user.sessionInstance });
      if (record.workspaceId !== id.data) throw new Response("Report unavailable", { status: 404 });
      if (record.authorId !== user.id) throw redirect(`/review/${id.data}`);
      return { record, ownerId: user.id, sessionInstance: user.sessionInstance };
    });
  } catch (error) {
    return signInRequired(error);
  }
}

const number = new Intl.NumberFormat();
const optionLabel = { rollback: "Rollback", targetedMitigation: "Targeted mitigation" };

export function SubmittedReportContent({ record }: { record: SubmittedReport }) {
  const { report, committedAt } = record;
  const range = report.evidence.filters;
  const selectedChart = report.charts.find(({ id }) => id === report.evidence.selectedChartId);
  const results = report.scenario.results;
  return <article className="stack" aria-label="Submitted report">
    <header><h2>Submitted report</h2><p>{report.workspaceName}</p>
      <time dateTime={committedAt}>{new Date(committedAt).toLocaleString()}</time>
    </header>
    <section className="card stack"><h3>Investigation</h3>
      <dl className="stack">
        <div><dt>Objective</dt><dd className="preserve-text">{report.objective}</dd></div>
        {report.analysis.rationale && <div><dt>Rationale</dt><dd className="preserve-text">{report.analysis.rationale}</dd></div>}
        <div><dt>Observation</dt><dd className="preserve-text">{report.analysis.observation}</dd></div>
        {report.analysis.hypothesis && <div><dt>Hypothesis</dt><dd className="preserve-text">{report.analysis.hypothesis}</dd></div>}
        <div><dt>Notes</dt><dd className="preserve-text">{report.document.body || "No notes recorded"}</dd></div>
      </dl>
    </section>
    <section className="card stack"><h3>Evidence</h3>
      <p>{selectedChart?.state.title ?? "No chart selected"} · Dataset v{report.datasetVersion}</p>
      <p>{range.service === "all" ? "All services" : range.service} · <time dateTime={range.start}>{range.start}</time> to <time dateTime={range.end}>{range.end}</time></p>
      {report.evidence.zoom && <p>Zoom <time dateTime={report.evidence.zoom.start}>{report.evidence.zoom.start}</time> to <time dateTime={report.evidence.zoom.end}>{report.evidence.zoom.end}</time></p>}
    </section>
    <section className="card stack"><h3>Decision</h3>
      <p>{optionLabel[report.decision.option]}</p>
      <dl className="stack">
        <div><dt>Recommendation</dt><dd className="preserve-text">{report.decision.recommendation}</dd></div>
        <div><dt>Rationale</dt><dd className="preserve-text">{report.decision.rationale}</dd></div>
        <div><dt>Risks</dt><dd className="preserve-text">{report.decision.risks}</dd></div>
      </dl>
    </section>
    <section className="card stack"><h3>Scenario estimates</h3>
      <p className="preserve-text">{report.scenario.assumptions}</p>
      <p>Formula v{report.scenario.formulaVersion} · {number.format(report.scenario.inputs.requests)} requests</p>
      <dl className="stack">
        <div><dt>Current failure estimate</dt><dd>{number.format(results.currentEstimatedFailures)}</dd></div>
        {Object.entries(optionLabel).map(([option, label]) => {
          const estimate = results[option as keyof typeof optionLabel];
          return <div key={option}><dt>{label}</dt><dd>{number.format(estimate.estimatedFailures)} failures estimated · {number.format(estimate.avoidedFailures)} avoided</dd></div>;
        })}
      </dl>
    </section>
  </article>;
}

export function ReportScreen() {
  const { record, ownerId, sessionInstance } = useLoaderData<typeof reportLoader>();
  const active = useOutletContext<WorkspaceSessionContext>();
  if (active.ownerId !== ownerId || active.sessionInstance !== sessionInstance || active.offline) {
    return <p>Reconnect and verify your account to view the report.</p>;
  }
  return <div className="stack">
    <Link to={`/app/w/${record.workspaceId}/resume`}>Workspace overview</Link>
    <SubmittedReportContent record={record} />
  </div>;
}
