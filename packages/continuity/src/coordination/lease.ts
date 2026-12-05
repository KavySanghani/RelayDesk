import { type OwnerDatabase, checkOwnerFence } from "../storage/database.js";
import { type OwnerFence, OfflineStorageError, type SyncLeaseFence } from "../storage/types.js";

function sameOwnerFence(current: OwnerFence, expected: OwnerFence): boolean {
  return current.ownerId === expected.ownerId && current.token === expected.token
    && current.generation === expected.generation;
}

export async function acquireSyncLease(
  db: OwnerDatabase,
  fence: OwnerFence,
  leaseMs: number,
): Promise<SyncLeaseFence | null> {
  return db.transaction("rw", [db.meta, db.syncLeases], async () => {
    await checkOwnerFence(db, fence);
    const current = await db.syncLeases.get("sync");
    const now = Date.now();
    if (current && sameOwnerFence(current, fence) && current.expiresAt > now) return null;
    const lease = Object.freeze({ ...fence, leaseId: crypto.randomUUID() });
    await db.syncLeases.put({ ...lease, key: "sync", expiresAt: now + leaseMs });
    return lease;
  });
}

/** Check both fences in the caller's transaction, which must include both tables. */
export async function checkSyncWrite(
  db: OwnerDatabase,
  fence: OwnerFence,
  lease?: SyncLeaseFence,
) {
  const metadata = await checkOwnerFence(db, fence);
  if (!lease) return metadata;
  const current = await db.syncLeases.get("sync");
  if (!current || !sameOwnerFence(fence, lease) || !sameOwnerFence(current, lease)
    || current.leaseId !== lease.leaseId || current.expiresAt <= Date.now()) {
    throw new OfflineStorageError("lease");
  }
  return metadata;
}

export async function renewSyncLease(db: OwnerDatabase, lease: SyncLeaseFence, leaseMs: number): Promise<void> {
  await db.transaction("rw", [db.meta, db.syncLeases], async () => {
    await checkSyncWrite(db, lease, lease);
    await db.syncLeases.put({ ...lease, key: "sync", expiresAt: Date.now() + leaseMs });
  });
}

export async function releaseSyncLease(db: OwnerDatabase, lease: SyncLeaseFence): Promise<boolean> {
  return db.transaction("rw", [db.syncLeases], async () => {
    const current = await db.syncLeases.get("sync");
    if (!current || !sameOwnerFence(current, lease) || current.leaseId !== lease.leaseId) return false;
    await db.syncLeases.delete("sync");
    return true;
  });
}
