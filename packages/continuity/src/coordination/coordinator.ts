import type { OwnerDatabase } from "../storage/database.js";
import type { OwnerFence, SyncLeaseFence } from "../storage/types.js";
import { acquireSyncLease, checkSyncWrite, releaseSyncLease, renewSyncLease } from "./lease.js";

export interface SyncCoordinatorOptions {
  locks?: Pick<LockManager, "request"> | null;
  leaseMs?: number;
}

export interface SyncWorker {
  lease: SyncLeaseFence;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  notifyChanged(): void;
}

export type SyncWakeEvent = "available" | "changed";
export type SyncRun<Result> = { ran: true; result: Result } | { ran: false };

export class OwnerSyncCoordinator {
  private readonly name: string;
  private readonly locks: Pick<LockManager, "request"> | null;
  private readonly leaseMs: number;
  private readonly channel: BroadcastChannel | null;
  private readonly listeners = new Set<(event: SyncWakeEvent) => void>();
  private running = false;
  private closed = false;
  private active: AbortController | null = null;

  constructor(
    private readonly db: OwnerDatabase,
    private readonly fence: OwnerFence,
    options: SyncCoordinatorOptions = {},
  ) {
    this.leaseMs = options.leaseMs ?? 9_000;
    if (!Number.isInteger(this.leaseMs) || this.leaseMs < 250 || this.leaseMs > 60_000) {
      throw new RangeError("Sync lease duration is outside the supported bounds.");
    }
    this.name = `relaydesk-sync:${db.ownerId}`;
    this.locks = options.locks === undefined ? globalThis.navigator?.locks ?? null : options.locks;
    this.channel = typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
      ? new BroadcastChannel(this.name) : null;
    if (this.channel) {
      this.channel.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (data === "available" || data === "changed") {
          for (const listener of this.listeners) listener(data);
        }
      };
    }
  }

  subscribe(listener: (event: SyncWakeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  notifyChanged(): void {
    this.broadcast("changed");
  }

  async runIfAvailable<Result>(work: (worker: SyncWorker) => Promise<Result>): Promise<SyncRun<Result>> {
    if (this.running || this.closed) return { ran: false };
    this.running = true;
    try {
      if (!this.locks) return await this.runLease(work);
      let entered = false;
      try {
        return await this.locks.request<Promise<SyncRun<Result>>>(
          this.name, { ifAvailable: true }, async (lock) => {
            entered = true;
            return lock ? this.runLease(work) : { ran: false };
          },
        );
      } catch (error) {
        if (entered) throw error;
        return await this.runLease(work);
      }
    } finally {
      this.running = false;
    }
  }

  close(): void {
    this.closed = true;
    this.active?.abort();
    this.channel?.close();
    this.listeners.clear();
  }

  private async runLease<Result>(work: (worker: SyncWorker) => Promise<Result>): Promise<SyncRun<Result>> {
    if (this.closed) return { ran: false };
    const lease = await acquireSyncLease(this.db, this.fence, this.leaseMs);
    if (!lease) return { ran: false };
    const abort = new AbortController();
    this.active = abort;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timeout = setTimeout(() => {
        if (abort.signal.aborted) return;
        void renewSyncLease(this.db, lease, this.leaseMs).then(() => {
          if (!abort.signal.aborted) schedule();
        }, () => abort.abort());
      }, Math.floor(this.leaseMs / 3));
    };

    try {
      if (this.closed) return { ran: false };
      schedule();
      const result = await work({
        lease, signal: abort.signal,
        assertCurrent: async () => {
          abort.signal.throwIfAborted();
          await this.db.transaction("r", [this.db.meta, this.db.syncLeases], async () => {
            await checkSyncWrite(this.db, lease, lease);
          });
        },
        notifyChanged: () => this.notifyChanged(),
      });
      return { ran: true, result };
    } finally {
      abort.abort();
      clearTimeout(timeout);
      this.active = null;
      const released = await releaseSyncLease(this.db, lease).catch(() => false);
      if (released) this.broadcast("available");
    }
  }

  private broadcast(event: SyncWakeEvent): void {
    if (!this.closed) this.channel?.postMessage(event);
  }
}
