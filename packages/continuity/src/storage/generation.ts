import { checkoutDatasetSchema, rebootstrapResponseSchema } from "@relaydesk/contracts";
import { checkSyncWrite } from "../coordination/lease.js";
import { type OwnerDatabase, checkOwnerFence } from "./database.js";
import { type EntityKey, isNewer, rebuildTarget } from "./overlay.js";
import {
  OfflineStorageError, type OwnerFence, type OwnerMetadata, type SyncLeaseFence,
} from "./types.js";
import { isRecoveryVisible } from "./visibility.js";

function targetKey(target: EntityKey): string {
  return `${target.entityType}:${target.entityId}`;
}

export async function stageRebootstrap(db: OwnerDatabase, lease: SyncLeaseFence, input: unknown): Promise<string> {
  const snapshot = rebootstrapResponseSchema.parse(input);
  const rows = snapshot.workspaces.flatMap(({ entities }) => entities);
  if (new Set(rows.map(targetKey)).size !== rows.length) throw new OfflineStorageError("invalid");
  const generation = crypto.randomUUID();
  await db.transaction("rw", [db.meta, db.syncLeases, db.workspaces, db.serverEntities, db.rebootstrap], async () => {
    const metadata = await checkSyncWrite(db, lease, lease);
    const previous = await db.rebootstrap.get("snapshot");
    if (previous && previous.generation !== metadata.generation) {
      await db.workspaces.where("generation").equals(previous.generation).delete();
      await db.serverEntities.where("generation").equals(previous.generation).delete();
    }
    await db.workspaces.bulkAdd(snapshot.workspaces.map(({ workspace }) => ({ generation, id: workspace.id, workspace })));
    await db.serverEntities.bulkAdd(rows.map((entity) => ({
      generation, workspaceId: entity.workspaceId, entityType: entity.entityType,
      entityId: entity.entityId, revision: entity.revision, verifiedThrough: snapshot.highWater, entity,
    })));
    const missingWorkspaceRevisions: Record<string, string> = {};
    const missingEntityRevisions: Record<string, string> = {};
    if (snapshot.epoch === metadata.epoch) {
      const workspaceIds = new Set(snapshot.workspaces.map(({ workspace }) => workspace.id));
      const entityKeys = new Set(rows.map(targetKey));
      await db.workspaces.where("generation").equals(metadata.generation).each(({ id, workspace }) => {
        if (!workspaceIds.has(id)) missingWorkspaceRevisions[id] = workspace.revision;
      });
      await db.serverEntities.where("generation").equals(metadata.generation).each((row) => {
        const key = targetKey(row);
        if (row.entity && !entityKeys.has(key)) missingEntityRevisions[key] = row.revision;
      });
    }
    await db.rebootstrap.put({
      key: "snapshot", generation, lease, epoch: snapshot.epoch, highWater: snapshot.highWater,
      nextCursor: snapshot.nextCursor, replayGrant: snapshot.replayGrant, missingWorkspaceRevisions, missingEntityRevisions,
    });
  });
  return generation;
}

export async function installRebootstrap(db: OwnerDatabase, lease: SyncLeaseFence, generation: string): Promise<OwnerFence> {
  const tables = [db.meta, db.syncLeases, db.workspaces, db.serverEntities, db.projectedEntities,
    db.outbox, db.conflicts, db.datasets, db.rebootstrap];
  const fence = await db.transaction("rw", tables, async () => {
    const metadata = await checkSyncWrite(db, lease, lease);
    const stage = await db.rebootstrap.get("snapshot");
    if (!stage || stage.generation !== generation || stage.lease.leaseId !== lease.leaseId ||
      stage.lease.generation !== lease.generation || stage.lease.token !== lease.token || stage.lease.ownerId !== lease.ownerId) {
      throw new OfflineStorageError("stale");
    }
    const epochChanged = stage.epoch !== metadata.epoch;
    const rows = await db.serverEntities.where("generation").equals(generation).toArray();
    const workspaces = await db.workspaces.where("generation").equals(generation).toArray();
    if (!epochChanged) {
      if (BigInt(stage.highWater) < BigInt(metadata.lastSequence ?? "0")) throw new OfflineStorageError("stale");
      // A concurrent authorized workspace read can have installed revisions
      // beyond this snapshot without advancing the owner stream cursor.
      const stagedWorkspaces = new Map(workspaces.map(({ id, workspace }) => [id, workspace.revision]));
      await db.workspaces.where("generation").equals(metadata.generation).each(({ id, workspace, resumeVisibility }) => {
        const revision = stagedWorkspaces.get(id);
        if (revision === undefined ? stage.missingWorkspaceRevisions[id] !== workspace.revision
          : isNewer(workspace.revision, revision)) throw new OfflineStorageError("stale");
        if (resumeVisibility && rows.some((row) => row.workspaceId === id && !isRecoveryVisible(resumeVisibility, row))) {
          throw new OfflineStorageError("stale");
        }
      });
      const stagedEntities = new Map(rows.map((row) => [targetKey(row), row.revision]));
      const previous = await db.serverEntities.where("generation").equals(metadata.generation).toArray();
      // Same-epoch tombstones remain authoritative even after the stream is pruned.
      const graves = [];
      for (const row of previous) {
        const key = targetKey(row);
        const revision = stagedEntities.get(key);
        if (row.entity === null) {
          if (revision !== undefined) throw new OfflineStorageError("invalid");
          graves.push({ ...row, generation });
        } else if (revision === undefined ? stage.missingEntityRevisions[key] !== row.revision
          : isNewer(row.revision, revision)) {
          throw new OfflineStorageError("stale");
        }
      }
      await db.serverEntities.bulkAdd(graves);
      rows.push(...graves);
    }
    const active = new Map(workspaces.filter(({ workspace }) => workspace.status === "active")
      .map(({ workspace }) => [workspace.id, workspace]));
    const entities = new Map(rows.map((row) => [targetKey(row), row.entity]));
    const offlinePreparations = await migratePreparations(db, metadata, generation, active);
    const next: OwnerMetadata = {
      ...metadata, generation, epoch: stage.epoch, cursor: stage.nextCursor, lastSequence: stage.highWater,
      replayGrant: stage.replayGrant, offlinePreparations,
      lastPullAt: Math.max(metadata.lastPullAt ?? 0, Date.now()),
    };

    const targets = new Map<string, EntityKey>(rows.map((row) => [targetKey(row), row]));
    const stopped = new Set<string>();
    for (const entry of await db.outbox.orderBy("localSeq").toArray()) {
      const key = targetKey(entry);
      if (!targets.has(key)) targets.set(key, entry);
      if (entry.status === "conflict" || entry.status === "failed") {
        stopped.add(entry.mutationId);
        continue;
      }
      const current = entities.get(key);
      const unavailable = !active.has(entry.workspaceId) || current?.workspaceId !== entry.workspaceId;
      const dependencyStopped = (entry.dependsOn !== undefined && stopped.has(entry.dependsOn)) ||
        entry.contextAfterWorkflows?.some((id) => stopped.has(id)) ||
        entry.workflowBasis?.witnesses.some(({ after }) => after !== undefined && stopped.has(after));
      if (entry.seal || epochChanged || unavailable || dependencyStopped || entry.status === "blocked") {
        stopped.add(entry.mutationId);
        const recovery = epochChanged || (entry.seal && entry.seal.wire.epoch !== stage.epoch)
          ? { disposition: "epoch-mismatch" as const, generation: metadata.generation }
          : entry.recovery ?? (entry.seal ? { disposition: "ambiguous" as const, generation: metadata.generation } : undefined);
        await db.outbox.put({ ...entry, status: "blocked", ...(recovery ? { recovery } : {}) });
      }
    }

    await db.projectedEntities.clear();
    for (const target of targets.values()) await rebuildTarget(db, next, target, true);
    await db.meta.put(next);
    await db.rebootstrap.delete("snapshot");
    return { ownerId: next.ownerId, token: next.token, generation: next.generation };
  });

  // Cutover is already durable. A cleanup failure is safe, and a subsequent
  // cutover can remove obsolete generations under its own fence.
  await db.transaction("rw", [db.meta, db.workspaces, db.serverEntities, db.rebootstrap], async () => {
    const metadata = await checkOwnerFence(db, fence);
    const pending = await db.rebootstrap.get("snapshot");
    const obsolete = (generation: string) => generation !== metadata.generation && generation !== pending?.generation;
    await db.workspaces.filter((row) => obsolete(row.generation)).delete();
    await db.serverEntities.filter((row) => obsolete(row.generation)).delete();
  }).catch(() => undefined);
  return fence;
}

async function migratePreparations(
  db: OwnerDatabase, metadata: OwnerMetadata, generation: string,
  active: ReadonlyMap<string, { datasetVersion: number }>,
): Promise<NonNullable<OwnerMetadata["offlinePreparations"]>> {
  const retained: NonNullable<OwnerMetadata["offlinePreparations"]> = {};
  for (const [workspaceId, preparation] of Object.entries(metadata.offlinePreparations ?? {})) {
    if (preparation.generation !== metadata.generation || active.get(workspaceId)?.datasetVersion !== preparation.datasetVersion) {
      continue;
    }
    const dataset = checkoutDatasetSchema.safeParse((await db.datasets.get(preparation.datasetVersion))?.value);
    if (dataset.success && dataset.data.version === preparation.datasetVersion) {
      retained[workspaceId] = { ...preparation, generation };
    }
  }
  return retained;
}
