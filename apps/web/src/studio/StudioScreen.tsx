import { canonicalJson, completeWorkspaceProjectionSchema, type EditableStage, editableStageSchema, type EntityState, type ResumeResponse, type WorkspaceProjection } from "@relaydesk/contracts";
import { type AdapterValues, type CaptureState, ContinuityController, OwnerDatabase, type OwnerFence, OwnerRepository } from "@relaydesk/continuity";
import { liveQuery } from "dexie";
import { type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useLoaderData, useNavigate, useOutletContext } from "react-router";
import type { WorkspaceSessionContext } from "../auth/accounts";
import { useOwnerFenceActive, useWorkspaceEnvelope } from "../offline/browser-storage";
import { OfflineReadiness } from "../offline/OfflineReadiness";
import { WorkspaceDraft, type WorkspaceDraftHandle } from "../offline/WorkspaceDraft";
import { bindSemanticNavigation } from "../offline/workspace-navigation";
import { RecoveryInspector } from "../recovery/RecoveryInspector";
import { SubmissionControls } from "../recovery/SubmissionControls";
import { receiptFromWorkspace, receiptLabel, useRecoveryProjection, verifyRecovery } from "../recovery/recovery-model";
import { ChartPanel, readChartControls } from "./ChartPanel";
import { type ChartEntity, type ChartOperationalState, selectChart, summarizeSlice } from "./chart-data";
import { ContextPanel, readContextControls } from "./ContextPanel";
import { DecisionPanel, readDecisionControls, ReviewPreview } from "./DecisionPanel";
import { PartialStudioRecovery } from "./PartialStudioRecovery";
import { readScenarioControls, ScenarioPanel, type ScenarioPanelProps } from "./ScenarioPanel";
import type { studioLoader } from "./studio-loader";
import { readWorkflowControls, WorkflowStepper } from "./WorkflowStepper";
import "./studio.css";

type StudioData = Awaited<ReturnType<typeof studioLoader>>;
type Panel = AdapterValues["navigation"]["activePanel"];
type SaveKey = "chart" | "calculator" | "navigation" | "context" | "decision" | "workflow";
const saveKeys: readonly SaveKey[] = ["chart", "calculator", "navigation", "context", "decision", "workflow"];
const panels: { id: Panel; label: string }[] = [
  { id: "charts", label: "Evidence charts" },
  { id: "notes", label: "Investigation notes" },
  { id: "calculator", label: "Scenario calculator" },
  { id: "decision", label: "Decision draft" },
];

function unchanged<T>(previous: T, next: T): T {
  return canonicalJson(previous) === canonicalJson(next) ? previous : next;
}

type NavigationFlush = RefObject<(() => Promise<boolean>) | null>;

function StudioBody({ data, disconnected, leave }: {
  data: StudioData; disconnected: boolean; leave: NavigationFlush;
}) {
  const { workspace, fence, entities, dataset } = data;
  const operational = entities.find((entity) => entity.entityType === "operational")?.state;
  const scenario = entities.find((entity) => entity.entityType === "scenario")?.state;
  const document = entities.find((entity) => entity.entityType === "document")?.state;
  const context = entities.find((entity) => entity.entityType === "context")?.state;
  const workflow = entities.find((entity) => entity.entityType === "workflow")?.state;
  const decision = entities.find((entity) => entity.entityType === "decision")?.state;
  if (!operational || !scenario || !document || !context || !workflow || !decision
    || !completeWorkspaceProjectionSchema.safeParse({ workspace, entities }).success) {
    return <PartialStudioRecovery projection={{ workspace, entities }} fence={data.local.stored ? fence : null}
      resume={data.resume} dataset={dataset} />;
  }
  return (
    <StudioControls
      leave={leave}
      initialOperational={operational}
      initialScenario={scenario}
      initialNote={document.body}
      initialContext={context}
      initialDecision={decision}
      initialWorkflow={workflow}
      initialEntities={entities}
      fence={data.local.stored ? fence : null}
      disconnected={disconnected}
      charts={entities.filter((row) => row.entityType === "chart")}
      dataset={dataset}
      workspace={workspace}
      resume={data.resume}
    />
  );
}

function StudioControls({ leave, initialOperational, initialScenario, initialNote, initialContext, initialDecision,
  initialWorkflow, initialEntities, fence, disconnected, charts, dataset, workspace, resume }: {
  leave: NavigationFlush;
  initialOperational: EntityState<"operational">;
  initialScenario: ScenarioPanelProps["scenario"];
  initialNote: string;
  initialContext: AdapterValues["context"];
  initialDecision: AdapterValues["decision"];
  initialWorkflow: AdapterValues["workflow"];
  initialEntities: WorkspaceProjection["entities"];
  fence: OwnerFence | null;
  disconnected: boolean;
  charts: ChartEntity[];
  dataset: StudioData["dataset"];
  workspace: WorkspaceProjection["workspace"];
  resume: ResumeResponse | null;
}) {
  const [styles, setStyles] = useState(charts);
  const [chartState, setChartState] = useState<ChartOperationalState>(initialOperational);
  const [scenario, setScenario] = useState(initialScenario);
  const [context, setContext] = useState(initialContext);
  const [decision, setDecision] = useState(initialDecision);
  const [workflow, setWorkflow] = useState(initialWorkflow);
  const [notes, setNotes] = useState(initialNote);
  const [pending, setPending] = useState({ any: false, context: false, needsAttention: false });
  const [panel, setPanel] = useState<Panel>(initialOperational.activePanel);
  const [transitioning, setTransitioning] = useState(false);
  const [transitionError, setTransitionError] = useState<string>();
  const [states, setStates] = useState<Partial<Record<SaveKey, CaptureState>>>({});
  const [draftStorageError, setDraftStorageError] = useState(false);
  const [copyable, setCopyable] = useState<string>();
  const [receipt, setReceipt] = useState(() => receiptFromWorkspace({ workspace, entities: initialEntities }, resume));
  const [recoveryState, setRecoveryState] = useState<"checking" | "complete" | "failed">("checking");
  const [report, setReport] = useState<Awaited<ReturnType<typeof verifyRecovery>>>(null);
  const panelPrefix = useId();
  const root = useRef<HTMLDivElement>(null);
  const editor = useRef<WorkspaceDraftHandle>(null);
  const active = useRef<ContinuityController>(null);
  const transitionInProgress = useRef(false);
  const confirmingSubmission = useRef(false);
  const selection = selectChart(styles, chartState.selectedChartId);
  const editable = fence !== null && workspace.status === "active";
  const currentSession = useOutletContext<WorkspaceSessionContext>();
  const canCapture = useRef(editable);
  useLayoutEffect(() => { canCapture.current = editable; }, [editable]);
  const datasetAvailable = dataset !== null;
  const ownerId = fence?.ownerId;
  const token = fence?.token;
  const generation = fence?.generation;
  const workspaceId = workspace.id;
  const authorizedResume = useRef(resume);
  useLayoutEffect(() => { authorizedResume.current = resume; }, [resume]);
  const chartReadback = useRef({ chartState, selection });
  useLayoutEffect(() => { chartReadback.current = { chartState, selection }; }, [chartState, selection]);

  useEffect(() => {
    if (!ownerId || !token || !generation || !root.current) return;
    const db = new OwnerDatabase(ownerId);
    const access = { ownerId, token, generation };
    const repository = new OwnerRepository(db);
    const controller = new ContinuityController(repository, access, workspaceId);
    const attempt = new AbortController();
    const cancelAttempt = () => attempt.abort();
    const interactionEvents = ["pointerdown", "keydown", "wheel", "touchmove"] as const;
    for (const event of interactionEvents) window.addEventListener(event, cancelAttempt, { passive: true });
    let disposed = false;
    active.current = controller;
    const unsubscribe = controller.writes.subscribe((key, state) => {
      setStates((previous) => ({ ...previous, [key]: state }));
    });
    const localChanges = liveQuery(async () => {
      const [entries, projection, sync] = await Promise.all([
        repository.pending(access, workspaceId), repository.projection(access, workspaceId), repository.syncSummary(access, workspaceId),
      ]);
      return {
        pending: { any: entries.length > 0, context: entries.some((entry) => entry.entityType === "context"), needsAttention: sync.needsAttentionCount > 0 },
        projection,
      };
    }).subscribe({
      next(value) {
        setPending((previous) => unchanged(previous, value.pending));
        const rows = value.projection?.entities;
        if (!rows) return;
        const idle = (key: SaveKey) => {
          const state = controller.writes.status(key);
          return state === null || state === "saved";
        };
        for (const row of rows) {
          switch (row.entityType) {
            case "workflow":
              setWorkflow((previous) => unchanged(previous, row.state));
              break;
            case "decision":
              if (idle("decision")) setDecision((previous) => unchanged(previous, row.state));
              break;
            case "scenario":
              if (idle("calculator")) setScenario((previous) => unchanged(previous, row.state));
              break;
            case "context":
              if (idle("context")) setContext((previous) => unchanged(previous, row.state));
              break;
            case "document":
              setNotes(row.state.body);
              break;
            case "operational": {
              const { selectedChartId, selectedSeries, filters, zoom } = row.state;
              if (idle("chart")) {
                setChartState((previous) => unchanged(previous, { selectedChartId, selectedSeries, filters, zoom }));
              }
              break;
            }
          }
        }
        if (idle("chart")) {
          const charts = rows.filter((row) => row.entityType === "chart");
          setStyles((previous) => unchanged(previous, charts));
        }
      },
    });
    const removeChart = controller.register("chart", {
      apply({ style, ...value }, signal) {
        if (signal.aborted) return;
        setChartState(value);
        if (style) {
          const { chartId, ...state } = style;
          setStyles((rows) => rows.map((row) => row.entityId === chartId ? { ...row, state } : row));
        }
      },
      read() {
        const current = chartReadback.current;
        return root.current && readChartControls(root.current, current.chartState, current.selection);
      },
    });
    const removeScenario = controller.register("calculator", {
      apply(value, signal) { if (!signal.aborted) setScenario(value); },
      read() { return root.current && readScenarioControls(root.current); },
    });
    const removeContext = controller.register("context", {
      apply(value, signal) { if (!signal.aborted) setContext(value); },
      read() { return root.current && readContextControls(root.current); },
    });
    const removeWorkflow = controller.register("workflow", {
      apply(value, signal) { if (!signal.aborted) setWorkflow(value); },
      read() { return root.current && readWorkflowControls(root.current); },
    });
    const removeDecision = controller.register("decision", {
      apply(value, signal) { if (!signal.aborted) setDecision(value); },
      read() { return root.current && readDecisionControls(root.current); },
    });
    const editorPort = editor.current?.restorePort();
    const removeEditor = editorPort && controller.register("editor", editorPort);
    const removeReceipt = controller.register("actionReceipt", {
      apply(value, signal) { if (!signal.aborted) setReceipt(value); },
      read() {
        const observed = root.current?.querySelector<HTMLElement>("[data-studio-receipt]")?.dataset;
        return observed && { receiptId: observed.receiptId || null, status: observed.studioReceipt };
      },
    });
    const element = root.current;
    const removeNavigation = bindSemanticNavigation(controller, element, {
      route: "studio",
      canCapture: () => canCapture.current && !confirmingSubmission.current,
      applyPanel: setPanel,
      readPanel() {
        const current = element.querySelector<HTMLElement>("[data-studio-panel][aria-pressed=true]")?.dataset.studioPanel;
        return panels.find(({ id }) => id === current)?.id;
      },
    });
    leave.current = async () => {
      if (element.querySelector("textarea[aria-invalid=true][name^='context-'], textarea[aria-invalid=true][name^='decision-']")) return false;
      if (await editor.current?.flush() === false) return false;
      if (!canCapture.current) return true;
      controller.cancelRestore();
      controller.capture("navigation", { route: "resume" });
      return controller.writes.flush();
    };
    const flush = () => { void controller.writes.flush(); };
    element?.addEventListener("focusout", flush);
    document.addEventListener("visibilitychange", flush);
    setRecoveryState("checking");
    void verifyRecovery(repository, controller, access, workspaceId, authorizedResume.current, {
      datasetAvailable, datasetBounds: dataset, signal: attempt.signal,
      ...(!editorPort && { unavailableAdapters: { editor: "pending" } }),
    }, () => !disposed).then((result) => {
      if (!disposed && result) { setReport(result); setRecoveryState("complete"); }
    }).catch(() => {
      if (!disposed) setRecoveryState("failed");
    }).finally(() => {
      if (!disposed) editor.current?.finishRestore();
      for (const event of interactionEvents) window.removeEventListener(event, cancelAttempt);
    });
    return () => {
      disposed = true;
      attempt.abort();
      for (const event of interactionEvents) window.removeEventListener(event, cancelAttempt);
      document.removeEventListener("visibilitychange", flush);
      element?.removeEventListener("focusout", flush);
      active.current = null;
      leave.current = null;
      localChanges.unsubscribe();
      unsubscribe();
      removeChart();
      removeScenario();
      removeContext();
      removeWorkflow();
      removeDecision();
      removeEditor?.();
      removeReceipt();
      removeNavigation();
      void controller.writes.flush().finally(() => { controller.close(); db.close(); });
    };
  }, [dataset, datasetAvailable, leave, ownerId, token, generation, workspaceId]);

  function capture(key: SaveKey, value: unknown) {
    const controller = active.current;
    if (!controller) return false;
    controller.cancelRestore();
    return controller.capture(key, value);
  }

  async function transition(stage: EditableStage) {
    const controller = active.current;
    if (!controller || !editable || transitionInProgress.current) return;
    const steps = editableStageSchema.options;
    const backward = workflow.stage !== "submitted" && steps.indexOf(stage) < steps.indexOf(workflow.stage);
    if (!backward && root.current?.querySelector("textarea[aria-invalid=true]")) {
      setTransitionError("Correct the highlighted inputs before continuing the workflow.");
      return;
    }
    transitionInProgress.current = true;
    setTransitioning(true);
    setTransitionError(undefined);
    controller.cancelRestore();
    try {
      const saved = await editor.current?.flush() !== false && await controller.writes.flush();
      const workflowDataset = dataset && { version: dataset.version, start: dataset.start, end: dataset.end };
      if (!saved || !controller.capture("workflow", { stage }, { workflowDataset })
        || !await controller.writes.flush("workflow")) {
        setTransitionError("The stage could not be saved. Check the current requirements and local storage, then retry.");
      }
    } finally {
      transitionInProgress.current = false;
      setTransitioning(false);
    }
  }

  const writes = Object.values(states);
  const failed = writes.includes("failed");
  const saving = writes.includes("volatile") || writes.includes("saving");
  const summary = dataset ? summarizeSlice(dataset, chartState.filters) : null;
  const datasetDefaults = summary && summary.requests > 0 ? {
    requests: String(summary.requests),
    currentRateBps: String(Math.floor((summary.failures * 10_000 + Math.floor(summary.requests / 2)) / summary.requests)),
  } : null;
  const previewChart = styles.find(({ entityId }) => entityId === chartState.selectedChartId) ?? null;
  const working: WorkspaceProjection = {
    workspace,
    entities: initialEntities.map((row) => {
      switch (row.entityType) {
        case "workflow": return { ...row, state: workflow };
        case "context": return { ...row, state: context };
        case "scenario": return { ...row, state: scenario };
        case "decision": return { ...row, state: decision };
        case "operational": return { ...row, state: { ...row.state, ...chartState } };
        case "document": return { ...row, state: { ...row.state, body: notes } };
        case "chart": return styles.find(({ entityId }) => entityId === row.entityId) ?? row;
        default: return row;
      }
    }),
  };

  return (
    <div className="studio-grid" ref={root}>
      <WorkflowStepper workspace={working} dataset={dataset} workflow={workflow} disabled={!editable} busy={transitioning}
        onTransition={(stage) => { void transition(stage); }} />
      <nav className="studio-panels" aria-label="Studio panels">
        {panels.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            data-studio-panel={id}
            aria-pressed={panel === id}
            aria-controls={`${panelPrefix}-${id}`}
            onClick={() => {
              if (id === panel) return;
              if (editable) capture("navigation", { route: "studio", activePanel: id });
              if (editable) void editor.current?.flush();
              setPanel(id);
            }}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="studio-main">
        {transitionError && <p className="error-message" role="alert">{transitionError}</p>}
        {failed ? (
          <div className="card studio-save-error">
            <p role="alert">Some changes are still in this tab. Keep it open and retry local storage or copy the changes.</p>
            <button className="button button-secondary" type="button" onClick={() => { void active.current?.writes.flush(); }}>Retry Studio save</button>
            <button className="button button-secondary" type="button" onClick={() => {
              const values = saveKeys.map((key) => active.current?.writes.copyable(key)).filter(Boolean);
              setCopyable(values.join("\n"));
            }}>Show unsaved changes</button>
            {copyable && <textarea aria-label="Unsaved Studio changes" readOnly value={copyable} />}
          </div>
        ) : writes.length > 0 && <output className="studio-save">{saving ? "Saving Studio changes…" : "Studio changes saved locally"}</output>}
        <div id={`${panelPrefix}-charts`} hidden={panel !== "charts"}>
          <ChartPanel
            chart={selection}
            charts={styles}
            dataset={dataset}
            operational={chartState}
            readOnly={!editable || !datasetAvailable}
            onOperationalChange={(patch) => {
              if (capture("chart", patch)) setChartState((previous) => ({ ...previous, ...patch }));
            }}
            onStyleChange={(chartId, patch) => {
              if (capture("chart", { style: { chartId, ...patch } })) {
                setStyles((rows) => rows.map((row) => row.entityId === chartId ? {
                  ...row,
                  state: {
                    title: patch.title ?? row.state.title,
                    color: patch.color ?? row.state.color,
                    toggles: patch.toggles ?? row.state.toggles,
                  },
                } : row));
              }
            }}
          />
        </div>
        <div id={`${panelPrefix}-notes`} className="studio-notes" hidden={panel !== "notes"}>
          {fence
            ? <WorkspaceDraft ref={editor} workspaceId={workspaceId} fence={fence} initial={initialNote} onStorageFailure={setDraftStorageError} readOnly={!editable} restoreInStudio />
            : <section className="card stack"><h2>Investigation notes</h2><p className="preserve-text">{initialNote || "No notes recorded."}</p></section>}
          <ContextPanel
            context={context}
            disabled={!editable}
            pending={pending.context}
            onPatch={(patch) => {
              if (capture("context", patch)) setContext((previous) => ({
                ...previous,
                objective: patch.objective ?? previous.objective,
                rationale: patch.rationale ?? previous.rationale,
                observation: patch.observation ?? previous.observation,
                hypothesis: patch.hypothesis ?? previous.hypothesis,
                nextAction: patch.nextAction === undefined ? previous.nextAction : patch.nextAction,
                evidenceReviewed: patch.evidenceReviewed ?? previous.evidenceReviewed,
              }));
            }}
          />
        </div>
        <div id={`${panelPrefix}-calculator`} hidden={panel !== "calculator"}>
          <ScenarioPanel
            scenario={scenario}
            disabled={!editable}
            datasetDefaults={datasetDefaults}
            onPatch={(patch) => {
              if (capture("calculator", patch)) setScenario((previous) => ({ ...previous, ...patch }));
            }}
          />
        </div>
        <div id={`${panelPrefix}-decision`} className="studio-notes" hidden={panel !== "decision"}>
          <DecisionPanel decision={decision} scenario={scenario} disabled={!editable || workflow.stage === "submitted"}
            onPatch={(patch) => {
              if (capture("decision", patch)) setDecision((previous) => ({
                option: patch.option === undefined ? previous.option : patch.option,
                recommendation: patch.recommendation ?? previous.recommendation,
                rationale: patch.rationale ?? previous.rationale,
                risks: patch.risks ?? previous.risks,
                reviewed: patch.reviewed ?? previous.reviewed,
              }));
            }} />
          <ReviewPreview decision={decision} scenario={scenario} context={context} workflow={workflow}
            operational={chartState} chart={previewChart} notes={notes} pending={pending.any} />
          <SubmissionControls projection={working} dataset={dataset} fence={fence}
            expected={{ ownerId: currentSession.ownerId, sessionInstance: currentSession.sessionInstance }}
            offline={disconnected} pending={pending.any || failed || saving || draftStorageError} needsAttention={pending.needsAttention}
            onConfirmationChange={(confirming) => { confirmingSubmission.current = confirming; }}
            committed={receipt?.status === "committed"} flush={async () => {
              if (root.current?.querySelector("textarea[aria-invalid=true]")) return false;
              return await editor.current?.flush() !== false && (await active.current?.writes.flush()) === true;
            }} />
        </div>
      </div>
      <aside className="studio-inspector" aria-label="Investigation context">
        <section className="card stack">
          <h2>Objective</h2>
          <p className="preserve-text">{context.objective}</p>
        </section>
        {receipt && <section className="card stack" aria-label="Submission receipt">
          <h2>Submission</h2>
          <p data-studio-receipt={receipt.status} data-receipt-id={receipt.receiptId ?? ""}>{receiptLabel[receipt.status]}</p>
        </section>}
        <RecoveryInspector report={report} checking={fence !== null && recoveryState === "checking"}
          failed={recoveryState === "failed"} />
        {fence && editable && (
          <OfflineReadiness workspace={workspace} fence={fence} offline={disconnected} draftStorageError={failed || draftStorageError} />
        )}
      </aside>
    </div>
  );
}

export function StudioScreen() {
  const data = useLoaderData<typeof studioLoader>();
  const workspace = useWorkspaceEnvelope(data.workspace, data.fence);
  const session = useOutletContext<WorkspaceSessionContext>();
  const active = useOwnerFenceActive(data.fence);
  const visible = useRecoveryProjection(active && data.local.stored ? data.fence : null, workspace.id);
  const leave = useRef<(() => Promise<boolean>) | null>(null);
  const [navigationError, setNavigationError] = useState(false);
  const navigate = useNavigate();
  if (!active || session.ownerId !== data.ownerId || session.sessionInstance !== data.sessionInstance) {
    return <Link to="/app">Your session changed. Reopen workspaces.</Link>;
  }
  const disconnected = data.offline || session.offline;
  const canEdit = workspace.status === "active" && data.local.stored;
  const overview = `/app/w/${workspace.id}/resume`;
  return (
    <section className="studio-shell">
      <Link to={overview} onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void (async () => {
          if (await leave.current?.() === false) {
            setNavigationError(true);
            return;
          }
          void navigate(overview);
        })();
      }}>Workspace overview</Link>
      {navigationError && <p className="error-message" role="alert">Resolve the local save problem before leaving the Studio.</p>}
      <header className="studio-heading">
        <p>{workspace.name}</p>
        <h1>Investigation &amp; Decision Studio</h1>
      </header>
      {!canEdit && <p className="card">{workspace.status === "archived" ? "Archived workspace · read only" : "Local storage is unavailable. Changes are disabled."}</p>}
      {data.epochMismatch && <output className="studio-data-warning">The server generation changed. <Link to="/app/sync">Open Sync Center</Link> to recover before syncing again.</output>}
      {!data.dataset && <output className="studio-data-warning">Dataset v{workspace.datasetVersion} is unavailable. Charts and dataset defaults are missing from this restoration.</output>}
      <StudioBody key={`${workspace.id}:${data.fence?.token ?? data.sessionInstance}`} data={{ ...data, workspace, entities: visible?.entities ?? data.entities }}
        disconnected={disconnected} leave={leave} />
    </section>
  );
}
