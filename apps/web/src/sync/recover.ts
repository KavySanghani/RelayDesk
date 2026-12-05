import { OfflineStorageError, type OwnerRepository, SealedBatch, SyncTransportError, type SyncWorker } from "@relaydesk/continuity";
import type { browserSyncTransport } from "./transport";

export async function recoverOwnerSnapshot(
  repository: OwnerRepository,
  worker: SyncWorker,
  transport: ReturnType<typeof browserSyncTransport>,
  deviceId: string,
) {
  const { lease, signal, assertCurrent } = worker;
  await transport.verifyOwner(lease.ownerId, signal);
  const storage = repository.worker(lease);
  const retry = await storage.readServerRetry();
  if (retry) throw new SyncTransportError(429, retry.retryAt - Date.now());
  const pending = await storage.readQueue();
  for (const entry of pending.sealed) {
    if (!entry.seal || entry.seal.wire.deviceId !== deviceId) throw new OfflineStorageError("invalid");
    await assertCurrent();
    const seal = await storage.seal(entry.mutationId, entry.seal.wire);
    const batch = new SealedBatch(seal.wire);
    if (!batch.add(seal)) throw new OfflineStorageError("invalid");
    try {
      const response = await transport.push({ body: batch.body(), beforeSend: assertCurrent }, signal);
      const item = response.results[0];
      if (response.results.length !== 1 || item?.mutationId !== entry.mutationId) {
        throw new SyncTransportError(503, undefined, "INVALID_SYNC_RESPONSE");
      }
      const { result } = item;
      if (result.outcome === "blocked_dependency") {
        await repository.recordRecoveryDisposition(lease, entry.mutationId, "ambiguous");
      } else if (result.outcome === "retryable") {
        switch (result.code) {
          case "GRANT_EXPIRED_UNAPPLIED":
            await repository.recordRecoveryDisposition(lease, entry.mutationId, "expired-unapplied");
            break;
          case "EPOCH_MISMATCH":
            await repository.recordRecoveryDisposition(lease, entry.mutationId, "epoch-mismatch");
            break;
          case "RESYNC_REQUIRED":
            await repository.recordRecoveryDisposition(lease, entry.mutationId, "ambiguous");
            break;
          case "AUTH_REQUIRED": throw new SyncTransportError(401, undefined, result.code);
          case "RATE_LIMITED": throw new SyncTransportError(429, undefined, result.code);
          case "UNAVAILABLE": throw new SyncTransportError(503, undefined, result.code);
        }
      } else {
        await storage.applyAck(entry.mutationId, result);
      }
    } catch (error) {
      if (!(error instanceof SyncTransportError) || error.status !== 410) throw error;
      await repository.recordRecoveryDisposition(lease, entry.mutationId,
        error.code === "EPOCH_MISMATCH" ? "epoch-mismatch" : "ambiguous");
    }
  }
  await assertCurrent();
  const snapshot = await transport.rebootstrap(deviceId, assertCurrent, signal);
  const staged = await repository.stageRebootstrap(lease, snapshot);
  await assertCurrent();
  const installed = await repository.installRebootstrap(lease, staged);
  worker.notifyChanged();
  return installed;
}
