import { useId, useState } from "react";
import { Link, useRevalidator } from "react-router";
import { type HeldEditReview, type RecoveryReview, syncStatus, useOwnerSync } from "./owner-sync";

function SyncTime({ value }: { value: number | null | undefined }) {
  if (!value) return "None yet";
  const date = new Date(value);
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
}

export function SyncCenter() {
  const sync = useOwnerSync();
  const recovery = sync?.recovery;
  const { revalidate } = useRevalidator();
  const [review, setReview] = useState<RecoveryReview>();
  const [reviewError, setReviewError] = useState("");
  const [heldReview, setHeldReview] = useState<HeldEditReview>();
  const [heldError, setHeldError] = useState("");
  const [busy, setBusy] = useState(false);
  const reviewFields = useId();
  const cycle = sync?.cycle;
  const summary = sync?.summary;
  const auth = cycle?.state === "auth-required" || cycle?.state === "fenced";
  const offline = cycle?.state === "offline" || sync?.offlineAccess;
  const resync = cycle?.state === "resync-required";

  return (
    <section aria-labelledby="sync-center-heading" className="card stack">
      <h1 id="sync-center-heading">Sync Center</h1>
      <Link to="/app/conflicts">Review conflicts</Link>
      <output aria-label="Sync status">{syncStatus(sync)}</output>
      {summary && (
        <>
          <p>{summary.pendingCount} pending {summary.pendingCount === 1 ? "change" : "changes"}</p>
          {summary.needsAttentionCount > 0 && <p>{summary.needsAttentionCount} changes need review.</p>}
        </>
      )}
      <dl>
        <dt>Last acknowledgement</dt>
        <dd><SyncTime value={summary?.lastAckAt} /></dd>
        <dt>Last pull</dt>
        <dd><SyncTime value={summary?.lastPullAt} /></dd>
      </dl>
      {offline && <p className="quiet">Displayed data may be stale. Other devices can only see changes after the server saves them.</p>}
      {sync && resync && (
        <>
          <p role="alert">{cycle.code === "EPOCH_MISMATCH"
            ? "The server was reset. Restore the current baseline before comparing preserved edits."
            : cycle.code === "GRANT_EXPIRED_UNAPPLIED"
              ? "A pending request expired before it was applied. Restore the current baseline before reviewing it."
              : "The server requires sync recovery. Pending work is still stored on this device."}</p>
          {sync.recovery && <button className="button button-secondary" type="button" disabled={sync.recovering || sync.running}
            onClick={() => { void sync.recovery?.recover().then(async (done) => { if (done) await revalidate(); }); }}>
            {sync.recovering ? "Recovering workspace data…" : "Recover workspace data"}
          </button>}
        </>
      )}
      {sync?.recoveryError && <p role="alert" className="error-message">{sync.recoveryError}</p>}
      {sync && recovery && !auth && sync.heldEdits.length > 0 && (
        <section className="stack" aria-label="Edits held after conflict resolution">
          <h2>Edits held after conflict resolution</h2>
          <p>These later edits are still on this device. Review them against the resolved workspace.</p>
          {sync.heldEdits.map((entry) => (
            <details key={entry.id}>
              <summary>Review held {entry.entityType} edit</summary>
              <textarea aria-label={`Held ${entry.entityType} edit`} rows={4} readOnly value={entry.draft} />
              <button className="button button-secondary" type="button" disabled={busy} onClick={() => {
                setBusy(true);
                setHeldReview(undefined);
                setHeldError("");
                void recovery.reviewHeld(entry.id).then(setHeldReview, () => {
                  setHeldError("The held edit could not be opened. Check the current workspace and try again.");
                }).finally(() => setBusy(false));
              }}>Compare held edit</button>
              {heldReview?.mutationId === entry.id && (
                <div className="stack">
                  <label className="stack">Local candidate
                    <textarea aria-label="Local candidate" rows={4} readOnly value={JSON.stringify(heldReview.local.state, null, 2)} />
                  </label>
                  <label className="stack">Last verified server value
                    <textarea aria-label="Last verified server value" rows={4} readOnly value={heldReview.server
                      ? JSON.stringify(heldReview.server.state, null, 2) : "The target is unavailable."} />
                  </label>
                  {heldReview.canDiscard ? <>
                    <p className="quiet">Copy any values you want to keep. Discarding removes this local edit and preserves other edits.</p>
                    <button className="button button-secondary" type="button" disabled={busy || offline || resync} onClick={() => {
                      setBusy(true);
                      setHeldError("");
                      void recovery.discardHeld(heldReview).then(() => setHeldReview(undefined), () => {
                        setHeldReview(undefined);
                        setHeldError("The edit could not be discarded. Verify your session and compare the latest values again.");
                      }).finally(() => setBusy(false));
                    }}>Discard this held edit</button>
                  </> : <p className="quiet">Review the earlier edit to this item first.</p>}
                </div>
              )}
              <Link to={`/app/w/${entry.workspaceId}/studio`}>Open workspace</Link>
            </details>
          ))}
          {heldError && <p role="alert" className="error-message">{heldError}</p>}
        </section>
      )}
      {sync && !auth && sync.recoveries.length > 0 && (
        <section className="stack" aria-label="Preserved edits">
          <h2>Preserved edits</h2>
          <ul>{sync.recoveries.map(({ id, entityType, reason }) => (
            <li key={id}>
              <button type="button" className="button button-secondary" disabled={busy || sync.recovering} onClick={() => {
                setReview(undefined);
                setReviewError("");
                void sync.recovery?.review(id).then(setReview, () => { setReviewError("The current edit could not be opened."); });
              }}>Review {entityType} edit</button>
              <p className="quiet">{reason === "expired-unapplied" ? "Expired before applying" : reason === "epoch-mismatch"
                ? "Preserved across server reset" : "Outcome could not be confirmed"}</p>
            </li>
          ))}</ul>
          {review && (
            <section className="stack" aria-label="Review preserved edit">
              <label htmlFor={`${reviewFields}-local`}>Local draft</label>
              <textarea id={`${reviewFields}-local`} rows={5} readOnly value={JSON.stringify(review.local.state, null, 2)} />
              <label htmlFor={`${reviewFields}-server`}>Current server value</label>
              <textarea id={`${reviewFields}-server`} rows={5} readOnly value={review.server
                ? JSON.stringify(review.server.state, null, 2) : "The target is unavailable."} />
              {review.canReissue && <button type="button" className="button" disabled={busy || resync} onClick={() => {
                setBusy(true);
                setReviewError("");
                void sync.recovery?.reissue(review).then(() => setReview(undefined), () => {
                  setReviewError("The reviewed state changed. Open the edit again before retrying.");
                }).finally(() => setBusy(false));
              }}>Queue this reviewed edit as a new request</button>}
              {!review.canReissue && <p className="quiet">Keep or copy the local draft while you review the current target.</p>}
            </section>
          )}
          {reviewError && <p role="alert" className="error-message">{reviewError}</p>}
        </section>
      )}
      {cycle?.state === "needs-attention" && <p role="alert">The server rejected a sync request. Pending work is still stored on this device.</p>}
      {auth ? <Link to="/login">Sign in</Link> : sync?.retry && (
        <button className="button button-secondary" disabled={Boolean(sync?.running || resync)} type="button" onClick={sync?.retry}>
          Retry sync
        </button>
      )}
    </section>
  );
}
