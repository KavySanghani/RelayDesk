import type { ResumeResponse, WorkspaceProjection } from "@relaydesk/contracts";
import { ContinuityController, OwnerDatabase, type OwnerFence, OwnerRepository } from "@relaydesk/continuity";
import { useEffect, useRef, useState } from "react";
import { WorkspaceDraft, type WorkspaceDraftHandle } from "../offline/WorkspaceDraft";
import { RecoveryInspector } from "../recovery/RecoveryInspector";
import { verifyRecovery } from "../recovery/recovery-model";
import { ChartPanel, readChartControls } from "./ChartPanel";
import { selectChart } from "./chart-data";
import { ContextPanel, readContextControls } from "./ContextPanel";
import { DecisionPanel, readDecisionControls } from "./DecisionPanel";
import { readScenarioControls, ScenarioPanel } from "./ScenarioPanel";
import type { studioLoader } from "./studio-loader";
import { readWorkflowControls, WorkflowStepper } from "./WorkflowStepper";

const noEdit = () => undefined;

export function PartialStudioRecovery({ projection, fence, resume, dataset }: {
  projection: WorkspaceProjection;
  fence: OwnerFence | null;
  resume: ResumeResponse | null;
  dataset: Awaited<ReturnType<typeof studioLoader>>["dataset"];
}) {
  const root = useRef<HTMLDivElement>(null);
  const editor = useRef<WorkspaceDraftHandle>(null);
  const [report, setReport] = useState<Awaited<ReturnType<typeof verifyRecovery>>>(null);
  const [failed, setFailed] = useState(false);
  const { entities, workspace } = projection;
  const operational = entities.find((row) => row.entityType === "operational")?.state;
  const context = entities.find((row) => row.entityType === "context")?.state;
  const document = entities.find((row) => row.entityType === "document")?.state;
  const scenario = entities.find((row) => row.entityType === "scenario")?.state;
  const workflow = entities.find((row) => row.entityType === "workflow")?.state;
  const decision = entities.find((row) => row.entityType === "decision")?.state;
  const charts = entities.filter((row) => row.entityType === "chart");
  const chart = operational && selectChart(charts, operational.selectedChartId);
  const datasetAvailable = dataset !== null;
  const { ownerId, token, generation } = fence ?? {};
  useEffect(() => {
    if (!ownerId || !token || !generation || !root.current) return;
    const element = root.current;
    const access = { ownerId, token, generation };
    const db = new OwnerDatabase(ownerId);
    const repository = new OwnerRepository(db);
    const controller = new ContinuityController(repository, access, workspace.id);
    const interaction = new AbortController();
    const cancel = () => interaction.abort();
    const events = ["pointerdown", "keydown", "wheel", "touchmove"] as const;
    for (const event of events) window.addEventListener(event, cancel, { passive: true });
    const port = editor.current?.restorePort();
    if (port) controller.register("editor", port);
    if (context) controller.register("context", { read: () => readContextControls(element) });
    if (scenario) controller.register("calculator", { read: () => readScenarioControls(element) });
    if (workflow) controller.register("workflow", { read: () => readWorkflowControls(element) });
    if (decision && scenario) controller.register("decision", { read: () => readDecisionControls(element) });
    if (operational && chart) controller.register("chart", { read: () => readChartControls(element, operational, chart) });
    let active = true;
    void verifyRecovery(repository, controller, access, workspace.id, resume, {
      datasetAvailable, datasetBounds: dataset, signal: interaction.signal,
    }, () => active).then((result) => { if (active) setReport(result); }).catch(() => { if (active) setFailed(true); })
      .finally(() => {
        for (const event of events) window.removeEventListener(event, cancel);
        if (active) editor.current?.finishRestore();
      });
    return () => {
      active = false;
      interaction.abort();
      for (const event of events) window.removeEventListener(event, cancel);
      controller.close();
      db.close();
    };
  }, [ownerId, token, generation, workspace.id, resume, dataset, datasetAvailable, context, scenario, workflow, decision, operational, chart]);

  return <div className="stack" ref={root}>
    <p className="studio-data-warning" role="alert">Some saved records are missing or incompatible. Compatible sections are open in read-only mode.</p>
    {workflow && <WorkflowStepper disabled busy={false} dataset={dataset} workspace={projection} workflow={workflow} onTransition={noEdit} />}
    {operational && chart && <ChartPanel chart={chart} charts={charts} dataset={dataset} operational={operational} readOnly
      onOperationalChange={noEdit} onStyleChange={noEdit} />}
    {context && <ContextPanel context={context} pending={false} disabled onPatch={noEdit} />}
    {document && (fence ? <WorkspaceDraft ref={editor} workspaceId={workspace.id} fence={fence} initial={document.body}
      readOnly restoreInStudio onStorageFailure={noEdit} /> : <section className="card stack"><h2>Draft notes</h2><p>{document.body}</p></section>)}
    {scenario && <ScenarioPanel scenario={scenario} disabled datasetDefaults={null} onPatch={noEdit} />}
    {decision && scenario && <DecisionPanel decision={decision} scenario={scenario} disabled onPatch={noEdit} />}
    <RecoveryInspector report={report} checking={Boolean(fence) && !report && !failed} failed={failed} />
  </div>;
}
