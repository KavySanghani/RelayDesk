import type { AdapterFieldResult, OwnerRepository } from "@relaydesk/continuity";
import "./recovery.css";

const labels = {
  exact: "Exact", adapted: "Adapted", failed: "Failed", pending: "Pending", blocked: "Blocked", skipped: "Skipped",
} satisfies Record<AdapterFieldResult["status"], string>;

const groups: Record<string, string> = {
  context: "Investigation context", navigation: "Navigation", chart: "Evidence charts", editor: "Draft notes",
  calculator: "Scenario calculator", workflow: "Workflow", decision: "Decision draft", actionReceipt: "Submission receipt",
};

const fieldName = (key: string) => key.split(".").slice(1).map((name) => name.replace(/([a-z])([A-Z])/gu, "$1 $2")).join(" · ");
const ratio = (number: number, denominator: number) => denominator ? `${number}/${denominator}` : "N/A";

export function RecoveryInspector({ report, checking, failed }: {
  report: Awaited<ReturnType<OwnerRepository["readRecoveryReport"]>>;
  checking?: boolean;
  failed?: boolean;
}) {
  return (
    <section className="card recovery-inspector" id="recovery-inspector" aria-label="Recovery Inspector" tabIndex={-1}>
      <h2>Recovery Inspector</h2>
      {checking ? <output>Checking restored fields in the Studio…</output> : failed ? (
        <p role="alert">The current recovery check could not finish or save its result.</p>
      ) : report ? (
        <>
          <p className="quiet">Last verified on this device <time dateTime={new Date(report.savedAt).toISOString()}>{new Date(report.savedAt).toLocaleString()}</time></p>
          <div className="recovery-scores">
            <div><span>Restored exactly</span><strong>{ratio(report.counts.exact, report.counts.eligible)}</strong></div>
            <div><span>Restored including view adjustments</span><strong>{ratio(report.counts.exact + report.counts.adapted, report.counts.eligible)}</strong></div>
          </div>
          <details>
            <summary>Field readback</summary>
            <p>These checks compare saved values with what the Studio actually displays. Pending and failed checks count toward the total. Blocked and skipped checks are listed separately.</p>
          <ul className="recovery-counts" aria-label="Recovery outcomes">
            {Object.entries(labels).map(([key, label]) => (
              <li key={key} data-result={key}>{label} <strong>{report.counts[key as keyof typeof labels]}</strong></li>
            ))}
          </ul>
            {Object.entries(groups).map(([key, label]) => {
              const fields = report.fields.filter((field) => field.key.startsWith(`${key}.`));
              if (!fields.length) return null;
              return <div className="recovery-group" key={key}>
                <h3>{label}</h3>
                <ul>
                  {fields.map((field) => <li key={field.key} data-field={field.key} data-result={field.status}>
                    <div><span>{fieldName(field.key)}</span><strong>{labels[field.status]}</strong></div>
                    {field.source && <small>{field.source.source === "local" ? "Local pending change" : "Server state"}
                      {field.source.revision !== null && ` · Server revision ${field.source.revision}`}</small>}
                    {field.reason && <small>{field.reason}</small>}
                  </li>)}
                </ul>
              </div>;
            })}
          </details>
        </>
      ) : <p>Continue into the Studio to verify saved fields on this device.</p>}
    </section>
  );
}
