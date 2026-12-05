import { evaluateSubmission, type WorkflowDatasetBounds, type WorkspaceProjection } from "@relaydesk/contracts";
import {
  type LocalSubmission, OfflineStorageError, OwnerDatabase, type OwnerFence,
  readSubmission, recordSubmissionResult, sealSubmission, verifySubmissionSend,
} from "@relaydesk/continuity";
import { liveQuery } from "dexie";
import { useEffect, useRef, useState } from "react";
import { Link, useRevalidator } from "react-router";
import { ApiRequestError, type ExpectedSession, relayApi } from "../api/client";
import { matchesActiveBrowserOwner, withBrowserOwner } from "../offline/browser-storage";

function rejection(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.code === "REVISION_CONFLICT"
    || error.code === "EPOCH_MISMATCH" || error.code === "RESYNC_REQUIRED" || error.code === "ACTION_CONFLICT");
}

export function SubmissionControls({ projection, dataset, fence, expected, offline, pending, needsAttention, committed, flush, onConfirmationChange }: {
  projection: WorkspaceProjection;
  dataset: WorkflowDatasetBounds | null;
  fence: OwnerFence | null;
  expected: ExpectedSession;
  offline: boolean;
  pending: boolean;
  needsAttention: boolean;
  committed: boolean;
  flush(): Promise<boolean>;
  onConfirmationChange(active: boolean): void;
}) {
  const workspaceId = projection.workspace.id;
  const stage = projection.entities.find((row) => row.entityType === "workflow")?.state.stage;
  const { ownerId, token, generation } = fence ?? {};
  const [entry, setEntry] = useState<LocalSubmission | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [confirmation, setConfirmation] = useState<{ kind: "submit"; reviewed: WorkspaceProjection } | { kind: "retry" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const operation = useRef<AbortController>(null);
  const { revalidate } = useRevalidator();
  const retryId = entry?.status === "outcome_unknown" ? entry.request.actionId : undefined;
  const handle = useRef(entry);
  handle.current = entry;

  useEffect(() => {
    if (!ownerId || !token || !generation) return;
    const db = new OwnerDatabase(ownerId);
    const subscription = liveQuery(() => readSubmission(db, { ownerId, token, generation }, workspaceId)).subscribe({
      next(value) { setEntry(value); setLoaded(true); },
      error() { setEntry(null); setLoaded(false); setMessage("Submission storage is unavailable on this device."); },
    });
    return () => { operation.current?.abort(); subscription.unsubscribe(); db.close(); };
  }, [ownerId, token, generation, workspaceId]);

  const expectedSession = expected.sessionInstance;
  useEffect(() => {
    const row = handle.current;
    if (!ownerId || !token || !generation || !retryId || !row || offline) return;
    const request = new AbortController();
    const db = new OwnerDatabase(ownerId);
    const scope = { ownerId, token, generation };
    void relayApi.actionStatus(workspaceId, retryId, request.signal, { ownerId, sessionInstance: expectedSession })
      .then(async (status) => {
        if (status.status !== "committed" || request.signal.aborted || !await matchesActiveBrowserOwner(scope)) return;
        await recordSubmissionResult(db, scope, row, status.receipt);
        if (!request.signal.aborted) void revalidate();
      }).catch(() => undefined).finally(() => db.close());
    return () => request.abort();
  }, [ownerId, token, generation, offline, retryId, workspaceId, expectedSession, revalidate]);

  async function confirm() {
    if (!fence || !dataset || !loaded || offline || operation.current || !confirmation) return;
    setConfirmation(null);
    setMessage(undefined);
    setBusy(true);
    const request = new AbortController();
    operation.current = request;
    const db = new OwnerDatabase(fence.ownerId);
    let row: LocalSubmission | undefined;
    try {
      if (!await flush()) throw new OfflineStorageError("blocked");
      await withBrowserOwner(request.signal, async (verified) => {
        if (verified.user.sessionInstance !== expected.sessionInstance || verified.user.id !== expected.ownerId
          || verified.fence?.token !== fence.token || verified.fence.generation !== fence.generation) throw new OfflineStorageError("fenced");
        if (confirmation.kind === "retry" && !entry) throw new OfflineStorageError("stale");
        row = confirmation.kind === "retry" ? entry ?? undefined : await sealSubmission(db, fence, confirmation.reviewed, dataset);
        if (!row) throw new OfflineStorageError("stale");
        const sealed = row;
        const outcome = await relayApi.submit(workspaceId, sealed.serializedBody, request.signal, expected, async () => {
          if (!await matchesActiveBrowserOwner(fence)) throw new OfflineStorageError("fenced");
          await verifySubmissionSend(db, fence, sealed, confirmation.kind === "retry");
        });
        if (outcome.status === "committed" && await matchesActiveBrowserOwner(fence)) {
          await recordSubmissionResult(db, fence, sealed, outcome.receipt);
          if (!request.signal.aborted) void revalidate();
        }
      });
    } catch (error) {
      if (row && rejection(error)) await recordSubmissionResult(db, fence, row, null).catch(() => undefined);
      if (error instanceof ApiRequestError && error.code === "ACTION_CONFLICT" && !request.signal.aborted) void revalidate();
      if (!request.signal.aborted) {
        setMessage(error instanceof ApiRequestError && error.code === "DEPENDENCY_BLOCKED"
          ? "The server cannot accept the report yet. Resolve outstanding changes and check the same request again."
          : row && !rejection(error)
          ? "Submission is unconfirmed. Check the receipt before retrying the same request."
          : "Review the current saved evidence and confirm again. The draft is still available.");
      }
    } finally {
      db.close();
      if (operation.current === request) operation.current = null;
      onConfirmationChange(false);
      if (!request.signal.aborted) setBusy(false);
    }
  }

  async function checkReceipt() {
    if (!entry || !fence || offline || operation.current) return;
    const request = new AbortController();
    operation.current = request;
    const db = new OwnerDatabase(fence.ownerId);
    setBusy(true);
    setMessage(undefined);
    try {
      const status = await relayApi.actionStatus(workspaceId, entry.request.actionId, request.signal, expected);
      if (status.status === "committed" && await matchesActiveBrowserOwner(fence)) {
        await recordSubmissionResult(db, fence, entry, status.receipt);
        if (!request.signal.aborted) void revalidate();
      }
    } catch {
      if (!request.signal.aborted) setMessage("The server has not confirmed this request. A submission may still be processing.");
    } finally {
      db.close();
      if (operation.current === request) operation.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  }

  if (stage !== "review" && stage !== "submitted" && !entry) return null;
  const ready = evaluateSubmission(projection, dataset).ready && !pending && !needsAttention && !offline && loaded && fence !== null;
  const done = committed || entry?.status === "committed" || stage === "submitted";
  return <section className="card stack" aria-label="Report submission">
    <h2>Submit report</h2>
    {busy ? <output>Checking the submission…</output> : null}
    {done ? <><p>The report is recorded.</p><Link to={`/app/w/${workspaceId}/report`}>Open submitted report</Link></> : retryId ? (
      <>
        <p>Submission outcome unconfirmed. The original request is saved on this device.</p>
        <button type="button" className="button button-secondary" disabled={offline || busy} onClick={() => { void checkReceipt(); }}>Check receipt</button>
        <button type="button" className="button button-secondary" disabled={offline || busy || !dataset} onClick={() => {
          onConfirmationChange(true);
          setConfirmation({ kind: "retry" });
        }}>Retry same submission</button>
      </>
    ) : (
      <>
        <p>{needsAttention ? "Resolve the outstanding workspace changes before submitting." : entry?.status === "needs_review" ? "Review the current saved draft before confirming again." : offline
          ? "Reconnect to submit the reviewed report." : ready ? "The reviewed draft is ready to submit."
          : "Complete the Review stage and wait for changes to be acknowledged."}</p>
        <button type="button" className="button" aria-disabled={!ready || busy} onClick={() => {
          if (!ready || busy) return;
          onConfirmationChange(true);
          setConfirmation({ kind: "submit", reviewed: structuredClone(projection) });
        }}>Review submission</button>
      </>
    )}
    {message && <p role="alert" className="error-message">{message}</p>}
    {confirmation && !done && <fieldset className="stack" aria-label="Confirm report submission">
      <p>{confirmation.kind === "retry" ? "Send the same confirmed request again to check or complete it." : "Save an immutable internal report from the evidence and decision shown above."}</p>
      <button type="button" className="button" disabled={busy || needsAttention || (confirmation.kind === "submit" && !ready)} onClick={() => { void confirm(); }}>Confirm submission</button>
      <button type="button" className="button button-secondary" onClick={() => {
        onConfirmationChange(false);
        setConfirmation(null);
      }}>Cancel confirmation</button>
    </fieldset>}
  </section>;
}
