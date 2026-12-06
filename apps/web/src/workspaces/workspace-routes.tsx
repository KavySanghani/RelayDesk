import {
  type CheckoutDataset, completeWorkspaceProjectionSchema, revisionSchema, uuidSchema, workspaceInputSchema, type WorkspaceInfo,
} from "@relaydesk/contracts";
import { useRef, useState } from "react";
import {
  Form, Link, redirect, useActionData, useLoaderData, useNavigate, useNavigation, useOutletContext, useRevalidator, useSearchParams,
  type ActionFunctionArgs, type LoaderFunctionArgs,
} from "react-router";
import { ApiRequestError, relayApi } from "../api/client";
import { signInRequired, type WorkspaceSessionContext } from "../auth/accounts";
import {
  LocalSignOutPending, matchesActiveBrowserOwner, storeAuthorizedWorkspace, useOwnerFenceActive, useWorkspaceEnvelope, withBrowserOwner,
} from "../offline/browser-storage";
import { useWorkspaceNavigation } from "../offline/workspace-navigation";
import { inspectOfflineShell } from "../service-worker/client";
import { canUseLocalFallback, offlineIdentity, offlineWorkspaceList, preparedDataset, preparedWorkspace } from "../offline/preparation";
import { OfflineReadiness } from "../offline/OfflineReadiness";
import { WorkspaceDraft, type WorkspaceDraftHandle } from "../offline/WorkspaceDraft";
import { RecoveryInspector } from "../recovery/RecoveryInspector";
import { ResumeCapsule } from "../recovery/ResumeCapsule";
import { useLocalRecovery } from "../recovery/recovery-model";
import { ReviewerSharing } from "../reviewers/ReviewerSharing";
import { DemoGuide, demoName, demoObjective } from "./DemoGuide";

function workspaceId(params: LoaderFunctionArgs["params"]) {
  const result = uuidSchema.safeParse(params.workspaceId);
  if (!result.success) throw new Response("Workspace not found", { status: 404 });
  return result.data;
}

export async function workspacesLoader({ request }: LoaderFunctionArgs) {
  const cursor = uuidSchema.safeParse(new URL(request.url).searchParams.get("sharedAfter"));
  try {
    return await withBrowserOwner(request.signal, async (owner) => ({
      ...await relayApi.workspaces(request.signal, { ownerId: owner.user.id, sessionInstance: owner.user.sessionInstance }, cursor.success ? cursor.data : null),
      ownerId: owner.user.id, sessionInstance: owner.user.sessionInstance, fence: owner.fence,
    }));
  } catch (error) {
    if (canUseLocalFallback(error, request.signal)) {
      const owner = await offlineIdentity();
      const workspaces = owner && await offlineWorkspaceList(owner);
      if (owner && workspaces) {
        return { workspaces, shared: [], nextSharedCursor: null, ownerId: owner.user.id, sessionInstance: owner.user.sessionInstance, fence: owner.fence };
      }
    }
    if (error instanceof LocalSignOutPending) throw redirect("/login");
    return signInRequired(error);
  }
}

export async function workspaceLoader({ params, request }: LoaderFunctionArgs) {
  const id = workspaceId(params);
  try {
    return await withBrowserOwner(request.signal, async (owner) => {
      const resume = await relayApi.resume(id, request.signal, {
        ownerId: owner.user.id,
        sessionInstance: owner.user.sessionInstance,
      });
      if (resume.role !== "owner" || resume.manifest.workspaceId !== id) {
        throw new Response("Workspace recovery authorization could not be confirmed.", { status: 403 });
      }
      const projection = resume.canonical;
      const local = await storeAuthorizedWorkspace(owner.fence, projection, resume);
      if (!await matchesActiveBrowserOwner(owner.fence)) throw redirect("/app");
      const currentResume = local.epochMismatch && local.projection ? null : resume;
      const { workspace, entities } = local.projection ?? projection;
      let dataset: CheckoutDataset | null = null;
      try {
        dataset = await relayApi.dataset(workspace.datasetVersion, request.signal);
      } catch (error) {
        if (owner.fence && canUseLocalFallback(error, request.signal)) {
          dataset = await preparedDataset(owner.fence, workspace).catch(() => null);
        }
      }
      if (!await matchesActiveBrowserOwner(owner.fence)) throw redirect("/app");
      return {
        workspace, entities, local, ownerId: owner.user.id, sessionInstance: owner.user.sessionInstance,
        fence: owner.fence, offline: false, resume: currentResume, dataset, epochMismatch: local.epochMismatch === true,
      };
    });
  } catch (error) {
    if (error instanceof LocalSignOutPending) throw redirect("/login");
    if (canUseLocalFallback(error, request.signal)) {
      const owner = await offlineIdentity();
      const shell = await inspectOfflineShell();
      if (owner && shell.controlled && shell.assets && shell.version) {
        const cached = await preparedWorkspace(owner.fence, id, shell.version);
        if (cached && await matchesActiveBrowserOwner(owner.fence)) {
          const dataset = await preparedDataset(owner.fence, cached.workspace).catch(() => null);
          return {
            ...cached, local: { stored: true, recoverable: null }, ownerId: owner.user.id, sessionInstance: owner.user.sessionInstance,
            fence: owner.fence, offline: true, resume: null, dataset, epochMismatch: false,
          };
        }
      }
      throw new Response("This workspace has not been prepared on this device.", { status: 503 });
    }
    return signInRequired(error);
  }
}

function commandId(form: FormData) {
  const existing = form.get("mutationId");
  return existing === null ? crypto.randomUUID() : uuidSchema.parse(existing);
}

function needsRetry(error: ApiRequestError, form: FormData) {
  return error.uncertain || (form.has("mutationId") && (error.status === 0 || error.status >= 500));
}

export async function newWorkspaceAction({ request }: ActionFunctionArgs) {
  const form = await request.formData();
  const result = workspaceInputSchema.safeParse({
    name: form.get("name"),
    objective: form.get("objective"),
    rationale: form.get("rationale") ?? "",
    datasetVersion: 1,
  });
  if (!result.success) return { message: "Enter a workspace name and objective within the noted limits." };

  const intent = { ...result.data, datasetVersion: 1 as const, mutationId: commandId(form) };
  try {
    const created = await relayApi.createWorkspace(intent, request.signal);
    return redirect(`/app/w/${created.workspace.id}`);
  } catch (error) {
    if (error instanceof ApiRequestError) {
      if (error.status === 401) return signInRequired(error);
      if (error.code === "WORKSPACE_LIMIT") {
        return { message: "You have reached the workspace limit. Archived workspaces count toward the limit." };
      }
      if (needsRetry(error, form)) {
        return { message: "Creation could not be confirmed. Retry the same request or refresh the workspace list.", intent };
      }
    }
    return { message: "Workspace creation failed. Check your connection and try again." };
  }
}

export async function workspaceStatusAction({ params, request }: ActionFunctionArgs) {
  const id = workspaceId(params);
  const form = await request.formData();
  const operation = form.get("operation");
  const baseRevision = revisionSchema.safeParse(form.get("baseRevision"));
  if ((operation !== "archive" && operation !== "restore") || !baseRevision.success
    || form.get("confirmed") !== "true") {
    return { message: "Confirm the requested workspace change." };
  }

  const intent = {
    mutationId: commandId(form),
    baseRevision: baseRevision.data,
    confirmed: true as const,
  };
  try {
    await relayApi.changeWorkspaceStatus(id, operation, intent, request.signal);
    return redirect(`/app/w/${id}`);
  } catch (error) {
    if (error instanceof ApiRequestError) {
      if (error.status === 401) return signInRequired(error);
      if (error.status === 409) return { message: "The workspace changed. Review its current status before retrying." };
      if (error.status === 404) throw error;
      if (needsRetry(error, form)) {
        return {
          message: "The workspace change could not be confirmed. Retry the same request or refresh the page.",
          intent: { ...intent, operation },
        };
      }
    }
    return { message: "The workspace could not be updated. Try again when connected." };
  }
}

function WorkspaceStatus({ status }: { status: WorkspaceInfo["status"] }) {
  return <span className="status-chip" data-status={status}>{status === "active" ? "Active" : "Archived"}</span>;
}

export function WorkspacesScreen() {
  const { workspaces, shared, nextSharedCursor, ownerId, sessionInstance, fence } = useLoaderData<typeof workspacesLoader>();
  const active = useOutletContext<WorkspaceSessionContext>();
  const valid = useOwnerFenceActive(fence);
  const { offline } = active;
  const result = useActionData<typeof newWorkspaceAction>();
  const busy = useNavigation().state !== "idle";
  const [search] = useSearchParams();
  const isDemo = search.get("demo") === "1";
  const latest = workspaces.find(({ status }) => status === "active");
  const demo = workspaces.find(({ name, status }) => name === demoName && status === "active");
  if (!valid || active.ownerId !== ownerId || active.sessionInstance !== sessionInstance) {
    return <p>Reopen workspaces to verify the current session.</p>;
  }

  return (
    <div className="dashboard">
      <header className="dashboard-heading">
        <h1>Workspaces</h1>
        <p className="quiet">Open an investigation to pick up where you left off.</p>
        <div className="action-row">
          {latest && <Link className="button" to={`/app/w/${latest.id}/resume`}>Resume Workspace</Link>}
          {!offline && <a className={`button${latest ? " button-secondary" : ""}`} href="#new-workspace">New Workspace</a>}
          <Link className="button button-secondary" to={offline ? "/demo" : "/app?demo=1#live-demo"}>Try Live Demo</Link>
        </div>
      </header>
      {isDemo && !offline && <section className="card stack demo-page" id="live-demo">
        <h2>Try the live recovery demo</h2>
        <p>Explore a sample checkout incident in a real workspace saved to your account.</p>
        {demo ? <Link className="button" to={`/app/w/${demo.id}/resume`}>Open demo workspace</Link> : !result?.intent && (
          <Form method="post">
            <input type="hidden" name="name" value={demoName} />
            <input type="hidden" name="objective" value={demoObjective} />
            <button className="button" disabled={busy} type="submit">Create demo workspace</button>
          </Form>
        )}
        {result?.message && !result.intent && <p className="error-message" role="alert">{result.message}</p>}
        <DemoGuide />
      </section>}
      <div className="dashboard-grid">
      <div className="stack dashboard-list">
      {workspaces.length > 0 ? (
        <ul className="workspace-list card">
          {workspaces.map((workspace) => (
            <li key={workspace.id}>
              <Link to={`/app/w/${workspace.id}`}>{workspace.name}</Link>
              <WorkspaceStatus status={workspace.status} />
            </li>
          ))}
        </ul>
      ) : <section className="card stack dashboard-empty"><h2>No workspaces yet</h2><p>{offline ? "No workspaces are prepared on this device." : "Create a workspace or try the live demo to see how recovery works."}</p></section>}
      {!offline && shared.length > 0 && <section className="card stack workspace-create" aria-label="Shared with you">
        <h2>Shared with you</h2>
        <ul>{shared.map((item) => <li key={item.id}><Link to={`/review/${item.id}`}>{item.name}</Link> <WorkspaceStatus status={item.status} /></li>)}</ul>
        {nextSharedCursor && <Link to={`?sharedAfter=${nextSharedCursor}`}>More shared workspaces</Link>}
      </section>}
      </div>
      {offline ? <p className="quiet">Reconnect to create a workspace.</p> : <section className="card stack workspace-create" id="new-workspace" tabIndex={-1}>
        <h2>New workspace</h2>
        {result?.message && (!isDemo || result.intent) && <p className="error-message" role="alert">{result.message}</p>}
        {result?.intent ? (
          <Form className="stack" method="post">
            <input name="mutationId" type="hidden" value={result.intent.mutationId} />
            <input name="name" type="hidden" value={result.intent.name} />
            <input name="objective" type="hidden" value={result.intent.objective} />
            <input name="rationale" type="hidden" value={result.intent.rationale} />
            <button className="button" disabled={busy} type="submit">Retry creation</button>
            <Link reloadDocument to="/app">Refresh workspace list</Link>
          </Form>
        ) : (
          <Form className="stack" method="post">
            <label>
              Name
              <input maxLength={100} name="name" required />
            </label>
            <label>
              Objective
              <textarea maxLength={300} name="objective" required rows={2} />
            </label>
            <label>
              Rationale <span className="quiet">(optional)</span>
              <textarea maxLength={1000} name="rationale" rows={2} />
            </label>
            <button className="button" disabled={busy} type="submit">
              {busy ? "Creating…" : "Create workspace"}
            </button>
            <p className="quiet">Creating a workspace requires a connection.</p>
          </Form>
        )}
      </section>}
      </div>
    </div>
  );
}

export function WorkspaceScreen() {
  const { workspace: initialWorkspace, entities, local, ownerId, sessionInstance, fence, offline, resume, dataset, epochMismatch } = useLoaderData<typeof workspaceLoader>();
  const workspace = useWorkspaceEnvelope(initialWorkspace, fence);
  const fenceActive = useOwnerFenceActive(fence);
  const active = useOutletContext<WorkspaceSessionContext>();
  const [draftStorageError, setDraftStorageError] = useState(false);
  const [navigationError, setNavigationError] = useState(false);
  const semanticRoot = useRef<HTMLDivElement>(null);
  const editor = useRef<WorkspaceDraftHandle>(null);
  const navigate = useNavigate();
  const verifiedView = fenceActive && ownerId === active.ownerId && sessionInstance === active.sessionInstance;
  const recovery = useLocalRecovery(verifiedView && local.stored ? fence : null, workspace.id);
  const projection = { workspace, entities: recovery?.snapshot?.projection.entities ?? entities };
  const editable = workspace.status === "active" && completeWorkspaceProjectionSchema.safeParse(projection).success;
  const recordRoute = useWorkspaceNavigation(
    workspace.id, fence, verifiedView && local.stored && editable, semanticRoot,
  );
  const context = (recovery?.snapshot?.projection ?? projection)
    .entities.find((entity) => entity.entityType === "context")?.state;
  const draft = projection.entities.find((entity) => entity.entityType === "document")?.state;
  const result = useActionData<typeof workspaceStatusAction>();
  const submitting = useNavigation().state !== "idle";
  const refreshing = useRevalidator().state !== "idle";
  const busy = submitting || refreshing;
  const operation = workspace.status === "active" ? "archive" : "restore";
  const intent = result?.intent;

  if (!verifiedView) {
    return <Link to="/app">Your session changed. Reopen workspaces.</Link>;
  }

  return (
    <div className="stack" ref={semanticRoot}>
      <div className="workspace-heading">
        <h1>{workspace.name}</h1>
        <WorkspaceStatus status={workspace.status} />
      </div>
      <ResumeCapsule projection={projection} resume={resume} snapshot={recovery?.snapshot ?? null}
        dataset={dataset} offline={offline || active.offline} stored={local.stored} expected={{ ownerId, sessionInstance }}>
      <Link className="button" aria-label="Continue · Open Studio" to={`/app/w/${workspace.id}/studio`} onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void (async () => {
          const saved = await editor.current?.flush();
          if (saved === false || !await recordRoute("studio")) {
            setNavigationError(true);
            return;
          }
          void navigate(`/app/w/${workspace.id}/studio`);
        })();
      }}>Continue</Link>
      </ResumeCapsule>
      {workspace.name === demoName && <details className="card demo-page"><summary>Live demo walkthrough</summary><DemoGuide /></details>}
      {epochMismatch && <output className="resume-notice">The server generation changed. <Link to="/app/sync">Open Sync Center</Link> to recover before syncing again.</output>}
      {navigationError && <p className="error-message" role="alert">Resolve the local save problem before opening the Studio.</p>}
      <section className="card stack workspace-summary" aria-label="Workspace details" id="objective" tabIndex={-1}>
        <div>
          <h2>Objective</h2>
          <p className="preserve-text">{context?.objective ?? "Saved objective unavailable."}</p>
        </div>
        {context?.rationale && (
          <div>
            <h2>Rationale</h2>
            <p className="preserve-text">{context.rationale}</p>
          </div>
        )}
        <p className="quiet">Synthetic checkout incident · Dataset v{workspace.datasetVersion}</p>
        {!local.stored && <output className="quiet">The browser could not save a local copy.</output>}
        {local.recoverable && (
          <details>
            <summary>Recover incompatible local data</summary>
            <label className="stack">
              Select and copy the preserved values
              <textarea readOnly rows={4} value={local.recoverable} />
            </label>
          </details>
        )}
      </section>
      {fence && workspace.status === "active" && (
        <OfflineReadiness workspace={workspace} fence={fence} offline={offline || active.offline} draftStorageError={draftStorageError} />
      )}
      <RecoveryInspector report={recovery?.report ?? null} />
      {resume?.manifest.receiptId && !(offline || active.offline) && <Link to={`/app/w/${workspace.id}/report`}>Open submitted report</Link>}
      <ReviewerSharing workspaceId={workspace.id} expected={{ ownerId, sessionInstance }} offline={offline || active.offline} />
      {fence && draft && <WorkspaceDraft ref={editor} key={`${workspace.id}:${fence.token}`} workspaceId={workspace.id}
        fence={fence} initial={draft.body} onStorageFailure={setDraftStorageError} readOnly={!editable} />}
      {result?.message && <p className="error-message" role="alert">{result.message}</p>}
      {(offline || active.offline) ? null : intent ? (
        <Form className="stack workspace-action" method="post">
          <input name="operation" type="hidden" value={intent.operation} />
          <input name="baseRevision" type="hidden" value={intent.baseRevision} />
          <input name="confirmed" type="hidden" value="true" />
          <input name="mutationId" type="hidden" value={intent.mutationId} />
          <button className="button" disabled={busy} type="submit">Retry workspace change</button>
          <Link reloadDocument to={`/app/w/${workspace.id}`}>Refresh workspace</Link>
        </Form>
      ) : (
        <details className="workspace-action" key={operation}>
          <summary>{operation === "archive" ? "Archive workspace" : "Restore workspace"}</summary>
          <Form className="stack" method="post">
            <input name="operation" type="hidden" value={operation} />
            <input name="baseRevision" type="hidden" value={workspace.revision} />
            <input name="confirmed" type="hidden" value="true" />
            <p className="quiet">{operation === "archive"
              ? "Archiving preserves this workspace and marks it as archived."
              : "Restoring makes this workspace active again."}</p>
            <button className="button button-secondary" disabled={busy} type="submit">
              {operation === "archive" ? "Confirm archive" : "Confirm restore"}
            </button>
          </Form>
        </details>
      )}
    </div>
  );
}
