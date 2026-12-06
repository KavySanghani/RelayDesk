import type { WorkspaceInfo } from "@relaydesk/contracts";
import { OfflineStorageError, OwnerDatabase, type OwnerFence } from "@relaydesk/continuity";
import { liveQuery } from "dexie";
import { useCallback, useEffect, useState } from "react";
import { inspectOfflineShell, type ShellCheck } from "../service-worker/client";
import { syncStatus, useOwnerSync } from "../sync/owner-sync";
import { localWorkspaceState, prepareWorkspaceOffline } from "./preparation";

type LocalState = Awaited<ReturnType<typeof localWorkspaceState>>;
const noShell: ShellCheck = { controlled: false, assets: false, version: null, updatePending: false };

export function OfflineReadiness({ workspace, fence, offline, draftStorageError }: {
  workspace: WorkspaceInfo;
  fence: OwnerFence;
  offline: boolean;
  draftStorageError: boolean;
}) {
  const [state, setState] = useState<LocalState>();
  const [shell, setShell] = useState<ShellCheck>(noShell);
  const [storage, setStorage] = useState<"best-effort" | "persistent" | "unavailable">("unavailable");
  const [capacity, setCapacity] = useState<StorageEstimate>();
  const [failed, setFailed] = useState(false);
  const [locked, setLocked] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [issue, setIssue] = useState<string>();
  const sync = useOwnerSync();

  const inspect = useCallback(async () => {
    const [shellCheck, persisted, estimate] = await Promise.all([
      inspectOfflineShell().catch(() => noShell),
      navigator.storage?.persisted?.().catch(() => undefined),
      navigator.storage?.estimate?.().catch(() => undefined),
    ]);
    setShell(shellCheck);
    setStorage(persisted === undefined ? "unavailable" : persisted ? "persistent" : "best-effort");
    setCapacity(estimate);
  }, []);

  useEffect(() => {
    const db = new OwnerDatabase(fence.ownerId);
    const subscription = liveQuery(() => localWorkspaceState(db, fence, workspace.id)).subscribe({
      next(value) { setState(value); setLocked(false); setFailed(false); },
      error(error: unknown) {
        setState(undefined);
        const session = error instanceof OfflineStorageError && ["expired", "fenced"].includes(error.code);
        setLocked(session);
        setFailed(!session);
      },
    });
    const refresh = () => { void inspect(); };
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    refresh();
    window.addEventListener("online", refresh);
    window.addEventListener("offline", refresh);
    document.addEventListener("visibilitychange", onVisible);
    navigator.serviceWorker?.addEventListener("controllerchange", refresh);
    return () => {
      subscription.unsubscribe();
      db.close();
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", refresh);
      document.removeEventListener("visibilitychange", onVisible);
      navigator.serviceWorker?.removeEventListener("controllerchange", refresh);
    };
  }, [fence, workspace.id, inspect]);

  const checks = [
    [shell.controlled && !shell.updatePending, "Current app version controls this browser"],
    [shell.assets, "Required app files are cached and verified"],
    [state?.optedIn && !locked, "This device has active offline access"],
    [Boolean(state?.complete && state.preparation), "Workspace schema and active generation are complete"],
    [state?.datasetVersion === workspace.datasetVersion, "The referenced dataset is stored"],
  ] as const;
  const storageError = failed || draftStorageError;
  const ready = checks.every(([ok]) => ok) && !storageError && !issue && shell.version !== null
    && state?.preparation?.version === shell.version;
  const pending = state?.sync.pendingCount ?? 0;
  const lastAcknowledged = state?.sync.lastAckAt ?? null;
  const status = syncStatus(sync, {
    pending, needsAttention: state?.sync.needsAttentionCount ?? 0, storageError, locked, offline, lastAcknowledged,
  });

  async function prepare() {
    setIssue(undefined);
    setPreparing(true);
    try {
      await prepareWorkspaceOffline(workspace, fence, AbortSignal.timeout(20_000));
    } catch {
      setIssue("Preparation could not finish. Reconnect, check browser storage, and retry.");
    } finally {
      await inspect();
      setPreparing(false);
    }
  }

  return (
    <section className="card stack" aria-label="Offline readiness">
      <h2>Offline access</h2>
      <output className="connection-chip" data-ready={ready}>{ready ? "Offline ready" : "Offline setup incomplete"}</output>
      <p className="quiet sync-line">{status} · {pending} pending {pending === 1 ? "change" : "changes"}</p>
      {lastAcknowledged && <p className="quiet">Last synced {new Date(lastAcknowledged).toLocaleString()}</p>}
      <details>
        <summary>Readiness checks</summary>
        <ul>{checks.map(([ok, name]) => <li key={name}>{ok ? "Ready" : "Pending"} — {name}</li>)}</ul>
        <p>Storage protection {storage === "persistent" ? "granted" : storage === "best-effort" ? "best effort" : "unavailable"}</p>
        {capacity?.usage !== undefined && capacity.quota !== undefined && (
          <p>Estimated site storage {Math.ceil(capacity.usage / 1024).toLocaleString()} KiB of {Math.floor(capacity.quota / 1024).toLocaleString()} KiB</p>
        )}
        {state?.datasetVersion !== null && state?.datasetVersion !== undefined && <p>Dataset v{state.datasetVersion} cached</p>}
        {state?.preparation && <p>Prepared {new Date(state.preparation.preparedAt).toLocaleString()}</p>}
      </details>
      {shell.updatePending && <p className="quiet">A new app version is waiting. Close all RelayDesk tabs, then reopen while connected and prepare offline again.</p>}
      {issue && <p className="error-message" role="alert">{issue}</p>}
      {!ready && !offline && (
        <>
          <p className="quiet">Keep this workspace on this browser for up to 24 hours after session verification.</p>
          <button className="button button-secondary" type="button" disabled={preparing || locked} onClick={() => { void prepare(); }}>
            {preparing ? "Preparing…" : issue ? "Retry preparation" : "Prepare offline"}
          </button>
        </>
      )}
    </section>
  );
}
