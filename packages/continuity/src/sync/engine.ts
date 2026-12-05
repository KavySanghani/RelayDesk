import { limits, type PullResponse, type PushResponse } from "@relaydesk/contracts";
import type { OwnerSyncCoordinator, SyncWorker } from "../coordination/coordinator.js";
import type { OwnerRepository } from "../storage/repository.js";
import { OfflineStorageError, type OutboxEntry, type OwnerFence, type SealBinding } from "../storage/types.js";
import { SealedBatch } from "./batch.js";
import { type SyncTransport, SyncTransportError } from "./transport.js";

export type SyncTickResult =
  | { state: "idle" | "busy" | "more" | "fenced"; code?: never }
  | { state: "offline" | "retrying"; retryAt: number; code?: string }
  | { state: "auth-required" | "needs-attention" | "resync-required" | "storage-error"; code?: string };

type WorkerRepository = ReturnType<OwnerRepository["worker"]>;

const pullPagesPerPass = 4;
const reconcileBatchesPerPass = 4;
const maxBackoffMs = 60_000;

function itemFailure(result: PushResponse["results"][number]["result"]): SyncTransportError | undefined {
  if (result.outcome === "blocked_dependency") return new SyncTransportError(503, undefined, "BLOCKED_DEPENDENCY");
  if (result.outcome !== "retryable") return undefined;
  switch (result.code) {
    case "AUTH_REQUIRED": return new SyncTransportError(401, undefined, result.code);
    case "EPOCH_MISMATCH":
    case "GRANT_EXPIRED_UNAPPLIED":
    case "RESYNC_REQUIRED": return new SyncTransportError(410, undefined, result.code);
    case "RATE_LIMITED": return new SyncTransportError(429, undefined, result.code);
    case "UNAVAILABLE": return new SyncTransportError(503, undefined, result.code);
  }
}

function priority(error: SyncTransportError): number {
  if (error.status === 401 || error.status === 403) return 3;
  if (error.status === 410) return 2;
  if (error.status === 429) return 1;
  return 0;
}

export class OwnerSyncEngine {
  private consecutiveFailures = 0;
  private lastReconciledSeq = 0;

  constructor(
    private readonly repository: OwnerRepository,
    private readonly coordinator: OwnerSyncCoordinator,
    private readonly fence: OwnerFence,
    private readonly deviceId: string,
    private readonly transport: SyncTransport,
  ) {}

  async run(): Promise<SyncTickResult> {
    try {
      const run = await this.coordinator.runIfAvailable(async (worker): Promise<SyncTickResult> => {
        const storage = this.repository.worker(worker.lease);
        const retry = await storage.readServerRetry();
        if (retry) return { state: "retrying", ...retry };
        try {
          const state = await this.tick(worker, storage);
          this.consecutiveFailures = 0;
          return { state };
        } catch (error) {
          if (worker.signal.aborted) return { state: "busy" };
          if (!(error instanceof SyncTransportError)) throw error;
          const result = this.transportFailure(error);
          if (result.state === "retrying" && (error.status === 429 || error.retryAfterMs !== undefined)) {
            await storage.deferServerRetry({ retryAt: result.retryAt, ...(result.code === undefined ? {} : { code: result.code }) });
          }
          return result;
        }
      });
      if (!run.ran) return { state: "busy" };
      return run.result;
    } catch (error) {
      if (error instanceof OfflineStorageError) {
        if (error.code === "epoch") return { state: "resync-required", code: "EPOCH_MISMATCH" };
        if (error.code === "fenced" || error.code === "expired") return { state: "fenced" };
        if (error.code === "lease") return { state: "busy" };
      }
      return { state: "storage-error" };
    }
  }

  private transportFailure(error: SyncTransportError): SyncTickResult {
    const detail = error.code === undefined ? {} : { code: error.code };
    if (error.status === 401) return { state: "auth-required", ...detail };
    if (error.status === 410) return { state: "resync-required", ...detail };
    if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
      return { state: "needs-attention", ...detail };
    }
    const base = Math.min(maxBackoffMs, 1_000 * 2 ** this.consecutiveFailures);
    this.consecutiveFailures = Math.min(this.consecutiveFailures + 1, 6);
    const backoff = Math.min(maxBackoffMs, base + Math.floor(base * 0.1 * Math.random()));
    const retryAt = Date.now() + Math.max(backoff, error.retryAfterMs ?? 0);
    return { state: error.status === 0 ? "offline" : "retrying", retryAt, ...detail };
  }

  private async tick(worker: SyncWorker, storage: WorkerRepository): Promise<"idle" | "more"> {
    await this.transport.verifyOwner(this.fence.ownerId, worker.signal);
    await worker.assertCurrent();
    const initial = await storage.readQueue();
    if (initial.recoveryPending) throw new SyncTransportError(410, undefined, "RECOVERY_PENDING");
    const reconciliation = await this.reconcile(worker, storage, initial.sealed);
    if (reconciliation.more) {
      if (reconciliation.failure) throw reconciliation.failure;
      return "more";
    }
    if (reconciliation.failure && priority(reconciliation.failure) > 0) throw reconciliation.failure;

    const current = await this.pull(worker, storage, initial.cursor);
    if (current.hasMore) {
      if (reconciliation.failure) throw reconciliation.failure;
      return "more";
    }

    const binding = { deviceId: this.deviceId, epoch: current.epoch, replayGrant: current.replayGrant };
    const { unsealed } = await storage.readQueue();
    const next = await this.sealReady(storage, unsealed, binding);
    if (next.seals.length === 0) {
      if (reconciliation.failure) throw reconciliation.failure;
      return "idle";
    }
    const failure = await this.send(worker, storage, next);
    if (failure && priority(failure) > 0) throw failure;
    const catchUp = await this.pull(worker, storage, current.nextCursor);
    if (failure) throw failure;
    if (reconciliation.failure) throw reconciliation.failure;
    const pending = await storage.readQueue();
    return catchUp.hasMore || pending.unsealed.length > 0 || pending.sealed.length > 0 ? "more" : "idle";
  }

  private async reconcile(
    worker: SyncWorker,
    storage: WorkerRepository,
    entries: OutboxEntry[],
  ): Promise<{ more: boolean; failure?: SyncTransportError }> {
    const batches: SealedBatch[] = [];
    const resumeAt = entries.findIndex((entry) => entry.localSeq > this.lastReconciledSeq);
    const ordered = resumeAt > 0 ? [...entries.slice(resumeAt), ...entries.slice(0, resumeAt)] : entries;
    let next = 0;
    for (const entry of ordered) {
      if (!entry.seal) throw new OfflineStorageError("invalid");
      if (entry.seal.wire.deviceId !== this.deviceId) throw new OfflineStorageError("epoch");
      const seal = await storage.seal(entry.mutationId, entry.seal.wire);
      if (!batches.some((batch) => batch.add(seal))) {
        if (batches.length === reconcileBatchesPerPass) break;
        const batch = new SealedBatch(seal.wire);
        if (!batch.add(seal)) throw new OfflineStorageError("invalid");
        batches.push(batch);
      }
      next += 1;
    }
    let deferred: SyncTransportError | undefined;
    for (const batch of batches) {
      const failure = await this.send(worker, storage, batch);
      if (failure && priority(failure) > 0) throw failure;
      deferred ??= failure;
    }
    // Retryable items may remain sealed across many ticks. Rotate the
    // bounded reconciliation window so other binding groups can still drain.
    this.lastReconciledSeq = ordered[next - 1]?.localSeq ?? 0;
    return { more: next < entries.length, ...(deferred ? { failure: deferred } : {}) };
  }

  private async sealReady(storage: WorkerRepository, entries: OutboxEntry[], binding: SealBinding): Promise<SealedBatch> {
    const batch = new SealedBatch(binding);
    for (const entry of entries) {
      try {
        const seal = await storage.seal(entry.mutationId, binding);
        if (!batch.add(seal)) {
          if (batch.seals.length === 0) throw new OfflineStorageError("invalid");
          // The next tick must reconcile this already sealed item's exact bytes.
          break;
        }
        if (batch.seals.length === limits.pushItems) break;
      } catch (error) {
        if (!(error instanceof OfflineStorageError) ||
          !["archived", "blocked", "missing", "stale"].includes(error.code)) throw error;
      }
    }
    return batch;
  }

  private async pull(worker: SyncWorker, storage: WorkerRepository, cursor: string | null): Promise<PullResponse> {
    let page: PullResponse | undefined;
    for (let index = 0; index < pullPagesPerPass; index += 1) {
      await worker.assertCurrent();
      page = await this.transport.pull({ deviceId: this.deviceId, cursor, limit: limits.pullItems }, worker.signal);
      worker.signal.throwIfAborted();
      await storage.applyPull(cursor, page);
      if (page.changes.length > 0) worker.notifyChanged();
      if (!page.hasMore) return page;
      cursor = page.nextCursor;
    }
    if (!page) throw new OfflineStorageError("invalid");
    return page;
  }

  private async send(
    worker: SyncWorker,
    storage: WorkerRepository,
    batch: SealedBatch,
  ): Promise<SyncTransportError | undefined> {
    await worker.assertCurrent();
    const response = await this.transport.push({ body: batch.body(), beforeSend: worker.assertCurrent }, worker.signal);
    const expected = new Map(batch.seals.map(({ wire }) => [wire.mutation.mutationId, 0]));
    for (const { mutationId } of response.results) {
      if (mutationId !== null && expected.has(mutationId)) {
        expected.set(mutationId, (expected.get(mutationId) ?? 0) + 1);
      }
    }
    let failure: SyncTransportError | undefined;
    if (response.results.length !== expected.size || [...expected.values()].some((count) => count !== 1)) {
      failure = new SyncTransportError(503, undefined, "INVALID_SYNC_RESPONSE");
    }
    for (const { mutationId, result } of response.results) {
      worker.signal.throwIfAborted();
      if (mutationId === null || expected.get(mutationId) !== 1) continue;
      const problem = itemFailure(result);
      if (problem) {
        if (!failure || priority(problem) > priority(failure)) failure = problem;
      } else {
        await storage.applyAck(mutationId, result);
        worker.notifyChanged();
      }
    }
    return failure;
  }
}
