import {
  checkOwnerFence, OfflineStorageError, OwnerDatabase, type OwnerFence, OwnerRepository,
  OwnerSyncCoordinator, OwnerSyncEngine, type SyncTickResult, SyncTransportError,
} from "@relaydesk/continuity";
import { liveQuery } from "dexie";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { browserOwnerAccess } from "../offline/browser-storage";
import { recoverOwnerSnapshot } from "./recover";
import { browserSyncTransport } from "./transport";

const foregroundPollMs = 3_000;
const continuationMs = 50;
const maxTimerMs = 2_147_483_647;

type Summary = Awaited<ReturnType<OwnerRepository["syncSummary"]>>;
export type RecoveryReview = Awaited<ReturnType<OwnerRepository["reviewRecovery"]>>;
export type HeldEditReview = Awaited<ReturnType<OwnerRepository["reviewHeldEdit"]>>;
type RecoveryItem = { id: string; entityType: string; reason: string };
type HeldEdit = { id: string; workspaceId: string; entityType: string; draft: string };
interface RecoveryActions {
  recover(): Promise<boolean>;
  review(id: string): Promise<RecoveryReview>;
  reissue(review: RecoveryReview): Promise<void>;
  reviewHeld(id: string): Promise<HeldEditReview>;
  discardHeld(review: HeldEditReview): Promise<void>;
}
export interface OwnerSyncState {
  summary: Summary | null;
  cycle: SyncTickResult | null;
  running: boolean;
  offlineAccess: boolean;
  recovering: boolean;
  recoveryError: string | null;
  recoveries: RecoveryItem[];
  heldEdits: HeldEdit[];
  recovery?: RecoveryActions;
  retry?: () => void;
}

const SyncContext = createContext<OwnerSyncState | null>(null);

export function useOwnerSync() {
  return useContext(SyncContext);
}

function paused(cycle: SyncTickResult | null) {
  return cycle?.state === "auth-required" || cycle?.state === "fenced" || cycle?.state === "resync-required"
    || cycle?.state === "needs-attention";
}

function storageFailure(error: unknown): SyncTickResult {
  return {
    state: error instanceof OfflineStorageError && (error.code === "expired" || error.code === "fenced")
      ? "fenced" : "storage-error",
  };
}

export function OwnerSyncProvider({ fence, sessionInstance, offline, onConnected, children }: {
  fence: OwnerFence | null;
  sessionInstance: string;
  offline: boolean;
  onConnected(): Promise<void>;
  children: ReactNode;
}) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [cycle, setCycle] = useState<SyncTickResult | null>(null);
  const [running, setRunning] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoveries, setRecoveries] = useState<RecoveryItem[]>([]);
  const [heldEdits, setHeldEdits] = useState<HeldEdit[]>([]);
  const recovery = useRef<RecoveryActions | null>(null);
  const wake = useRef<() => void>(() => undefined);
  const recheckedOfflineAccess = useRef(false);
  const ownerId = fence?.ownerId;
  const token = fence?.token;
  const generation = fence?.generation;

  useEffect(() => {
    if (!offline || cycle?.state === "offline") recheckedOfflineAccess.current = false;
    if (offline && cycle?.state === "idle" && !recheckedOfflineAccess.current) {
      recheckedOfflineAccess.current = true;
      void onConnected();
    }
  }, [cycle?.state, offline, onConnected]);

  useEffect(() => {
    if (!ownerId || !token || !generation) return;
    const activeFence = { ownerId, token, generation };
    const access = browserOwnerAccess();
    if (!access) return;
    const db = new OwnerDatabase(ownerId);
    const repository = new OwnerRepository(db);
    const coordinator = new OwnerSyncCoordinator(db, activeFence);
    const transport = browserSyncTransport(db, activeFence, sessionInstance);
    let engine: OwnerSyncEngine | null = null;
    let closed = false;
    let current: SyncTickResult | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timerAt = Infinity;
    let inFlight: Promise<void> | null = null;
    let requested = false;
    let previousSeq: number | undefined;
    let storageReadFailed = false;
    let recoveryRunning = false;

    function report(result: SyncTickResult) {
      if (closed) return;
      current = result.state === "needs-attention" && result.code === "FORBIDDEN"
        ? { state: "auth-required", code: result.code } : result;
      setCycle(current);
      if (current.state === "auth-required") {
        setSummary(null);
        void access?.lockSession(activeFence, sessionInstance).catch(() => undefined);
      }
    }

    async function cycleOnce() {
      if (!engine) {
        const id = await access?.deviceId();
        if (!id || closed) return;
        engine = new OwnerSyncEngine(repository, coordinator, activeFence, id, transport);
      }
      const result = await engine.run();
      if (!storageReadFailed) report(result);
    }

    function schedule(delay = 0, reconnect = false) {
      if (closed || recoveryRunning || storageReadFailed || paused(current) || document.visibilityState !== "visible") return;
      if (inFlight) {
        requested = true;
        return;
      }
      const now = Date.now();
      const retryAt = current?.state === "retrying" || (current?.state === "offline" && !reconnect)
        ? current.retryAt : 0;
      const next = Math.max(now + delay, retryAt);
      if (timer !== undefined && timerAt <= next) return;
      clearTimeout(timer);
      timerAt = next;
      timer = setTimeout(() => {
        timer = undefined;
        if (Date.now() < next) {
          schedule(next - Date.now(), reconnect);
          return;
        }
        if (closed || recoveryRunning || storageReadFailed || paused(current) || document.visibilityState !== "visible") return;
        setRunning(true);
        inFlight = cycleOnce().catch((error: unknown) => {
          if (!storageReadFailed) report(storageFailure(error));
        }).finally(() => {
          inFlight = null;
          if (closed) return;
          setRunning(false);
          const backingOff = current?.state === "offline" || current?.state === "retrying";
          const delay = backingOff ? 0 : requested || current?.state === "more" ? continuationMs : foregroundPollMs;
          requested = false;
          schedule(delay);
        });
      }, Math.min(next - now, maxTimerMs));
    }

    const observeStorage = () => liveQuery(() => db.transaction("r", [db.meta, db.outbox, db.conflicts, db.quarantine], async () => {
      const pending = await repository.pending(activeFence);
      return {
        nextSeq: (await checkOwnerFence(db, activeFence)).nextSeq,
        summary: await repository.syncSummary(activeFence),
        recoveries: pending.flatMap((entry) => entry.recovery
          ? [{ id: entry.mutationId, entityType: entry.entityType, reason: entry.recovery.disposition }] : []),
        heldEdits: pending.flatMap((entry) => entry.heldAfterConflictId && !entry.recovery ? [{
          id: entry.mutationId, workspaceId: entry.workspaceId, entityType: entry.entityType,
          draft: JSON.stringify(entry.mutation.payload, null, 2),
        }] : []),
      };
    })).subscribe({
      next(result) {
        if (closed) return;
        if (current?.state !== "auth-required") {
          setSummary(result.summary);
          setRecoveries(result.recoveries);
          setHeldEdits(result.heldEdits);
        }
        if (previousSeq !== undefined && previousSeq !== result.nextSeq) schedule();
        previousSeq = result.nextSeq;
      },
      error(error: unknown) {
        storageReadFailed = true;
        setSummary(null);
        setRecoveries([]);
        setHeldEdits([]);
        if (current?.state !== "auth-required") report(storageFailure(error));
        if (current?.state === "fenced") coordinator.close();
      },
    });
    let subscription = observeStorage();
    const unsubscribe = coordinator.subscribe((event) => {
      if (event === "available" && current?.state === "busy") schedule(continuationMs);
    });
    const resume = () => schedule(0, true);
    const disconnected = () => schedule();
    const retry = () => {
      if (storageReadFailed && current?.state === "storage-error") {
        storageReadFailed = false;
        subscription.unsubscribe();
        subscription = observeStorage();
      }
      if (current?.state === "needs-attention") current = null;
      resume();
    };
    wake.current = retry;
    recovery.current = {
      async recover() {
        if (closed || recoveryRunning || inFlight || current?.state !== "resync-required") return false;
        recoveryRunning = true;
        setRecovering(true);
        setRecoveryError(null);
        try {
          const deviceId = await access.deviceId();
          const verified = await coordinator.runIfAvailable((worker) => recoverOwnerSnapshot(repository, worker, transport, deviceId));
          if (!verified.ran) {
            setRecoveryError("Another tab is using sync. Retry when it finishes.");
            return false;
          }
          return true;
        } catch (error) {
          if (error instanceof SyncTransportError && (error.status === 401 || error.status === 403)) {
            report({ state: "auth-required" });
          } else if (!closed) {
            setRecoveryError("Recovery could not finish. Local pending work is still stored. Reconnect and retry.");
          }
          return false;
        } finally {
          recoveryRunning = false;
          if (!closed) setRecovering(false);
        }
      },
      review: (id) => repository.reviewRecovery(activeFence, id),
      async reissue(review) {
        if (closed || recoveryRunning) throw new OfflineStorageError("fenced");
        await transport.verifyOwner(activeFence.ownerId, AbortSignal.timeout(15_000));
        await repository.reissueRecovered(activeFence, review.mutationId, review);
        schedule();
      },
      reviewHeld: (id) => repository.reviewHeldEdit(activeFence, id),
      async discardHeld(review) {
        if (closed || recoveryRunning) throw new OfflineStorageError("fenced");
        await transport.verifyOwner(activeFence.ownerId, AbortSignal.timeout(15_000));
        await repository.discardHeldEdit(activeFence, review);
        schedule();
      },
    };
    window.addEventListener("online", resume);
    window.addEventListener("offline", disconnected);
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    schedule();

    return () => {
      closed = true;
      wake.current = () => undefined;
      recovery.current = null;
      clearTimeout(timer);
      window.removeEventListener("online", resume);
      window.removeEventListener("offline", disconnected);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
      subscription.unsubscribe();
      unsubscribe();
      coordinator.close();
      if (inFlight) void inFlight.finally(() => db.close());
      else db.close();
    };
  }, [generation, ownerId, sessionInstance, token]);

  return <SyncContext.Provider value={{
    summary, cycle: fence ? cycle : { state: "storage-error" }, running, offlineAccess: offline,
    recovering, recoveryError, recoveries, heldEdits,
    ...(fence ? {
      retry: () => wake.current(),
      recovery: {
        recover: () => recovery.current?.recover() ?? Promise.resolve(false),
        review: (id: string) => recovery.current?.review(id) ?? Promise.reject(new OfflineStorageError("fenced")),
        reissue: (review: RecoveryReview) => recovery.current?.reissue(review) ?? Promise.reject(new OfflineStorageError("fenced")),
        reviewHeld: (id: string) => recovery.current?.reviewHeld(id) ?? Promise.reject(new OfflineStorageError("fenced")),
        discardHeld: (review: HeldEditReview) => recovery.current?.discardHeld(review) ?? Promise.reject(new OfflineStorageError("fenced")),
      },
    } : {}),
  }}>
    {children}
  </SyncContext.Provider>;
}

export function syncStatus(sync: OwnerSyncState | null, {
  pending = sync?.summary?.pendingCount ?? 0,
  needsAttention = sync?.summary?.needsAttentionCount ?? 0,
  storageError = false,
  locked = false,
  offline = false,
  lastAcknowledged = sync?.summary?.lastAckAt,
} = {}): string {
  const state = sync?.cycle?.state;
  if (storageError || state === "storage-error") return "Storage needs attention";
  if (locked || state === "auth-required" || state === "fenced") return "Sign in to unlock local work";
  if (state === "resync-required") return "Sync recovery needed";
  if (needsAttention || state === "needs-attention") return "Changes need review";
  if (state === "offline" || sync?.offlineAccess || offline) {
    return pending ? "Offline · changes saved locally" : "Offline";
  }
  if (state === "retrying") return "Retrying sync";
  if (state === "more" || (sync?.running && pending)) return "Syncing";
  if (pending) return "Saved locally · awaiting sync";
  if (lastAcknowledged || sync?.summary?.lastPullAt) return "Synced on this device";
  return state ? "Online" : "Checking connection";
}
