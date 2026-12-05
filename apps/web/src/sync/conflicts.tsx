import { canonicalJson, type ConflictResolution, documentStateSchema, uuidSchema } from "@relaydesk/contracts";
import { type OwnerFence, OwnerDatabase, OwnerRepository } from "@relaydesk/continuity";
import { useEffect, useRef, useState } from "react";
import { Link, type LoaderFunctionArgs, useLoaderData, useOutletContext, useRevalidator } from "react-router";
import { ApiRequestError, relayApi } from "../api/client";
import { signInRequired, type WorkspaceSessionContext } from "../auth/accounts";
import { browserOwnerAccess, matchesActiveBrowserOwner, useOwnerFenceActive, withBrowserOwner } from "../offline/browser-storage";
import "./conflicts.css";

export async function conflictListLoader({ request }: LoaderFunctionArgs) {
  const cursor = new URL(request.url).searchParams.get("cursor");
  try {
    return await withBrowserOwner(request.signal, async ({ user, fence }) => ({
      page: await relayApi.conflicts(cursor, request.signal, { ownerId: user.id, sessionInstance: user.sessionInstance }),
      ownerId: user.id, sessionInstance: user.sessionInstance, fence,
    }));
  } catch (error) {
    return signInRequired(error);
  }
}

export async function conflictDetailsLoader({ request, params }: LoaderFunctionArgs) {
  const id = uuidSchema.safeParse(params.conflictId);
  if (!id.success) throw new Response("Conflict unavailable", { status: 404 });
  try {
    return await withBrowserOwner(request.signal, async ({ user, fence }) => {
      const conflict = await relayApi.conflict(id.data, request.signal, { ownerId: user.id, sessionInstance: user.sessionInstance });
      if (fence && conflict.status === "resolved") {
        const db = new OwnerDatabase(fence.ownerId);
        try {
          await new OwnerRepository(db).applyResolvedConflict(fence, conflict);
        } finally {
          db.close();
        }
      }
      return { conflict, ownerId: user.id, sessionInstance: user.sessionInstance, fence };
    });
  } catch (error) {
    return signInRequired(error);
  }
}

function useConflictAccess(data: { ownerId: string; sessionInstance: string; fence: OwnerFence | null }) {
  const session = useOutletContext<WorkspaceSessionContext>();
  const active = useOwnerFenceActive(data.fence);
  return active && data.ownerId === session.ownerId && data.sessionInstance === session.sessionInstance;
}

export function ConflictList() {
  const data = useLoaderData<typeof conflictListLoader>();
  const active = useConflictAccess(data);
  if (!active) return <Link to="/app">Reopen workspaces to verify the session.</Link>;
  const { conflicts, nextCursor } = data.page;
  return (
    <section className="card stack">
      <Link to="/app/sync">Sync Center</Link>
      <h1>Conflicts</h1>
      {conflicts.length === 0 ? <p>No open server conflicts.</p> : (
        <ul className="conflict-list">
          {conflicts.map(({ conflictId, entityType, target, createdAt }) => (
            <li key={conflictId}>
              <Link to={`/app/conflicts/${conflictId}`}>Review {entityType} conflict</Link>
              <span className="quiet">{target === "active" ? "Review needed" : target === "archived" ? "Workspace archived" : "Target unavailable"} · {new Date(createdAt).toLocaleString()}</span>
            </li>
          ))}
        </ul>
      )}
      {nextCursor && <Link to={`?cursor=${encodeURIComponent(nextCursor)}`}>Older conflicts</Link>}
    </section>
  );
}

type Choice = ConflictResolution["decision"];
type ConflictData = Awaited<ReturnType<typeof conflictDetailsLoader>>;
const choices: Record<Choice, string> = {
  keepServer: "Keep Server", useMine: "Use Mine", manualMerge: "Manual merge",
};

function visibleValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "Unavailable";
  if (typeof raw === "object" && "body" in raw && typeof raw.body === "string") return raw.body || "Empty draft";
  return JSON.stringify(raw, null, 2);
}

function ConflictCopies({ conflict }: { conflict: ConflictData["conflict"] }) {
  const local = conflict.local.kind === "state" ? conflict.local.state : conflict.local.patch;
  const localCopy = useRef<HTMLPreElement>(null);
  return (
    <div className="conflict-copies">
      <section className="card stack"><h2>Base from client</h2><p className="quiet">Unverified reference value</p><pre>{visibleValue(conflict.base)}</pre></section>
      <section className="card stack">
        <h2>Local candidate</h2>
        <pre ref={localCopy}>{visibleValue(local)}</pre>
        {conflict.target !== "active" && <button type="button" className="button button-secondary" onClick={() => {
          if (!localCopy.current) return;
          const range = document.createRange();
          range.selectNodeContents(localCopy.current);
          const selection = getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }}>Select local copy</button>}
      </section>
      <section className="card stack"><h2>Server at detection</h2><pre>{visibleValue(conflict.server)}</pre></section>
      <section className="card stack"><h2>Current server</h2><p className="quiet">{conflict.current ? `Revision ${conflict.current.revision}` : "Target unavailable"}</p><pre>{visibleValue(conflict.current?.state)}</pre></section>
    </div>
  );
}

function ConflictEditor({ data }: { data: ConflictData }) {
  const { conflict, fence, ownerId, sessionInstance } = data;
  const id = conflict.conflictId;
  const { revalidate } = useRevalidator();
  const [selection, setSelection] = useState<Choice>();
  const [text, setText] = useState("");
  const [request, setRequest] = useState<ConflictResolution>();
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const token = fence?.token;
  const generation = fence?.generation;

  useEffect(() => {
    if (conflict.status === "resolved") {
      setRequest(undefined);
      setReady(true);
      return;
    }
    if (!token || !generation) return;
    const db = new OwnerDatabase(ownerId);
    let closed = false;
    void new OwnerRepository(db).readConflictResolution({ ownerId, token, generation }, id).then((pending) => {
      if (!closed) { setRequest(pending); setReady(true); }
    }, () => {
      if (!closed) setMessage("The durable resolution could not be read. Reload before retrying.");
    }).finally(() => db.close());
    return () => { closed = true; };
  }, [generation, id, ownerId, token, conflict.status]);

  async function resolve() {
    if (!fence || !ready || running.current || (!request && !selection)) return;
    running.current = true;
    setBusy(true);
    const db = new OwnerDatabase(ownerId);
    const repository = new OwnerRepository(db);
    const reference = {
      resolutionId: crypto.randomUUID(),
      reviewedRevision: conflict.reviewedRevision,
      reviewedWorkspaceRevision: conflict.workspaceRevision,
    };
    let outgoing: ConflictResolution | undefined;
    try {
      const proposal = request ?? (selection === "manualMerge"
        ? { ...reference, decision: "manualMerge", replacement: { entityType: "document", payload: { body: text } } } as const
        : selection && { ...reference, decision: selection });
      if (!proposal) return;
      outgoing = await repository.rememberConflictResolution(fence, id, proposal);
      setRequest(outgoing);
      const signal = AbortSignal.timeout(18_000);
      const ack = await relayApi.resolveConflict(id, canonicalJson(outgoing), signal, { ownerId, sessionInstance }, async () => {
        if (!await matchesActiveBrowserOwner(fence)) throw new Error("Session changed.");
        signal.throwIfAborted();
      });
      await repository.applyConflictResolution(fence, ack);
      setRequest(undefined);
      setSelection(undefined);
      setMessage("Resolution committed.");
      await revalidate();
    } catch (error) {
      if (error instanceof ApiRequestError && ["REVISION_CONFLICT", "VALIDATION_ERROR"].includes(error.code ?? "") && outgoing) {
        try {
          const stale = error.code === "REVISION_CONFLICT";
          await repository.markConflictResolutionStale(fence, id, outgoing.resolutionId, stale ? "stale" : "rejected");
          setRequest(undefined);
          setSelection(undefined);
          setMessage(stale ? "The server value changed. Review the refreshed copies before confirming again."
            : "The server rejected that resolution. Review the copies and choose again.");
          await revalidate();
        } catch {
          setMessage("The local review could not be updated. Reload before retrying.");
        }
      } else if (error instanceof ApiRequestError && error.code === "CONFLICT_RESOLVED") {
        setMessage("Another review resolved this conflict. Checking the committed outcome.");
        await revalidate();
      } else if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) {
        await browserOwnerAccess()?.lockSession(fence, sessionInstance).catch(() => undefined);
        setMessage("Sign in before checking the saved resolution.");
      } else {
        setMessage("The outcome is unconfirmed. Retry the same saved resolution.");
      }
    } finally {
      db.close();
      setBusy(false);
      running.current = false;
    }
  }

  const activeTarget = conflict.target === "active" && conflict.current !== null;
  const manual = activeTarget && conflict.entityType === "document";
  const usable = activeTarget && conflict.entityType !== "workflow" && conflict.current?.entityType === conflict.entityType;
  const invalid = selection === "manualMerge" && !documentStateSchema.shape.body.safeParse(text).success;
  return (
    <div className="conflict-screen stack">
      <Link to="/app/conflicts">Back to conflicts</Link>
      <h1>Review {conflict.entityType} conflict</h1>
      {conflict.status === "resolved" && <p className="card">This conflict is resolved.</p>}
      {!activeTarget && <p className="card">{conflict.target === "archived"
        ? "This workspace is archived. You can copy the local candidate." : "The target is unavailable. You can copy the local candidate."}</p>}
      <ConflictCopies conflict={conflict} />
      {message && <p role="alert">{message}</p>}
      {request ? (
        <section className="card stack"><h2>Saved resolution</h2><p>{choices[request.decision]}</p>
          <button className="button" type="button" disabled={!ready || busy} onClick={() => { void resolve(); }}>Retry saved resolution</button>
        </section>
      ) : conflict.status === "open" && fence && (
        <section className="card stack">
          <h2>Choose a resolution</h2>
          <div className="conflict-actions">
            {(["keepServer", ...(usable ? ["useMine"] : []), ...(manual ? ["manualMerge"] : [])] as Choice[]).map((choice) => (
              <button key={choice} type="button" className="button button-secondary" disabled={!ready || busy}
                aria-pressed={selection === choice} onClick={() => setSelection(choice)}>{choices[choice]}</button>
            ))}
          </div>
          {selection === "manualMerge" && (
            <label className="stack">Merged document<textarea aria-label="Merged document" value={text} rows={7}
              onChange={(event) => setText(event.currentTarget.value)} aria-invalid={invalid} /></label>
          )}
          {invalid && <p className="error-message">Use at most 16 KiB of plain text.</p>}
          {selection && <button className="button" type="button" disabled={!ready || busy || invalid} onClick={() => { void resolve(); }}>
            Confirm {choices[selection]}
          </button>}
        </section>
      )}
    </div>
  );
}

export function ConflictDetails() {
  const data = useLoaderData<typeof conflictDetailsLoader>();
  const active = useConflictAccess(data);
  if (!active) return <Link to="/app">Reopen workspaces to verify the session.</Link>;
  return <ConflictEditor key={data.conflict.conflictId} data={data} />;
}
