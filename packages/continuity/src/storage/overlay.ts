import {
  type CanonicalEntity, type Change, type EntityType, type Mutation, type WorkspaceInfo,
  canonicalEntitySchema,
} from "@relaydesk/contracts";
import type { OwnerDatabase } from "./database.js";
import { OfflineStorageError } from "./types.js";
import type { OutboxEntry, OwnerMetadata, ShadowEntity } from "./types.js";

export interface EntityKey {
  workspaceId: string;
  entityType: EntityType;
  entityId: string;
}

export function isNewer(candidate: string, previous: string): boolean {
  return BigInt(candidate) > BigInt(previous);
}

export function overlayPatch(base: CanonicalEntity, mutation: Mutation): CanonicalEntity {
  const entity = canonicalEntitySchema.safeParse({
    ...base, state: { ...base.state, ...mutation.payload },
  });
  if (!entity.success) throw new OfflineStorageError("invalid");
  return entity.data;
}

export function overlayIntent(base: CanonicalEntity, entry: OutboxEntry, canonical: CanonicalEntity | null | undefined): CanonicalEntity {
  const projected = overlayPatch(base, entry.mutation);
  if (projected.entityType !== "workflow" || !entry.workflowBasis) return projected;
  const required = canonical?.entityType === "workflow" && canonical.state.reviewRequired;
  return { ...projected, state: { ...projected.state, reviewRequired: required || entry.workflowBasis.reviewRequired } };
}

export function targetQueue(db: OwnerDatabase, key: EntityKey): Promise<OutboxEntry[]> {
  return db.outbox.where("[workspaceId+entityType+entityId]")
    .equals([key.workspaceId, key.entityType, key.entityId]).sortBy("localSeq");
}

export function workspaceRecord(db: OwnerDatabase, generation: string, workspaceId: string) {
  return db.workspaces.get([generation, workspaceId]);
}

export function shadowRecord(db: OwnerDatabase, generation: string, key: EntityKey) {
  return db.serverEntities.get([generation, key.entityType, key.entityId]);
}

export async function putWorkspace(db: OwnerDatabase, generation: string, workspace: WorkspaceInfo): Promise<boolean> {
  const existing = await workspaceRecord(db, generation, workspace.id);
  if (existing && !isNewer(workspace.revision, existing.workspace.revision)) return false;
  await db.workspaces.put({ ...existing, generation, id: workspace.id, workspace });
  return true;
}

export async function putShadow(db: OwnerDatabase, row: ShadowEntity): Promise<boolean> {
  const existing = await shadowRecord(db, row.generation, row);
  if (existing?.entity === null && row.entity !== null) return false;
  const newerObservation = row.verifiedThrough !== undefined &&
    (existing?.verifiedThrough === undefined || isNewer(row.verifiedThrough, existing.verifiedThrough));
  if (existing && !isNewer(row.revision, existing.revision) &&
    (row.revision !== existing.revision || !newerObservation)) return false;
  const verifiedThrough = newerObservation ? row.verifiedThrough : existing?.verifiedThrough;
  await db.serverEntities.put({ ...row, ...(verifiedThrough !== undefined && { verifiedThrough }) });
  return true;
}

export async function writeProjected(
  db: OwnerDatabase,
  generation: string,
  entity: CanonicalEntity,
  intentIds: string[],
): Promise<void> {
  await db.projectedEntities.put({
    generation,
    workspaceId: entity.workspaceId,
    entityType: entity.entityType,
    entityId: entity.entityId,
    entity,
    intentIds,
  });
}

export async function rebuildTarget(
  db: OwnerDatabase, metadata: OwnerMetadata, target: EntityKey, preserveConflict = false,
): Promise<void> {
  const queue = await targetQueue(db, target);
  const shadow = await shadowRecord(db, metadata.generation, target);
  const first = queue[0];
  if (!first) {
    if (shadow?.entity) await writeProjected(db, metadata.generation, shadow.entity, []);
    else await db.projectedEntities.delete([target.entityType, target.entityId]);
    return;
  }
  const local = queue.reduce((entity, entry) => overlayIntent(entity, entry, shadow?.entity), first.resolutionReviewBase ?? first.baseEntity);
  const workspace = await workspaceRecord(db, metadata.generation, target.workspaceId);
  if (workspace && shadow?.entity?.workspaceId === target.workspaceId) {
    await writeProjected(db, metadata.generation, local, queue.map((entry) => entry.mutationId));
  } else {
    await db.projectedEntities.delete([target.entityType, target.entityId]);
  }
  const old = await db.conflicts.get(first.mutationId);
  if (preserveConflict && old) return;
  if (!workspace || workspace.workspace.status === "archived" ||
    workspace.workspace.revision !== first.mutation.baseWorkspaceRevision || !shadow?.entity ||
    shadow.entity.workspaceId !== target.workspaceId || isNewer(shadow.revision, first.baseEntity.revision) ||
    first.recovery || first.status === "blocked") {
    if (old?.kind !== "terminal") {
      await db.conflicts.put({
        mutationId: first.mutationId, workspaceId: target.workspaceId, kind: "candidate",
        base: first.baseEntity, local, server: shadow?.entity ?? null,
        ...(first.heldAfterConflictId ? { heldAfterConflictId: first.heldAfterConflictId } : {}),
      });
    }
  } else if (old?.kind === "candidate" && shadow?.entity && shadow.revision === first.baseEntity.revision &&
    workspace?.workspace.status === "active" && workspace.workspace.revision === first.mutation.baseWorkspaceRevision) {
    await db.conflicts.delete(first.mutationId);
  }
}

export async function applyCanonicalChanges(
  db: OwnerDatabase,
  metadata: OwnerMetadata,
  changes: readonly Change[],
): Promise<EntityKey[]> {
  const touched = new Map<string, EntityKey>();
  const touch = (target: EntityKey) => touched.set(`${target.entityType}:${target.entityId}`, target);

  for (const change of changes) {
    if (change.operation === "workspace") {
      const updated = await putWorkspace(db, metadata.generation, change.projection);
      if (updated) {
        for (const entry of await db.outbox.where("workspaceId").equals(change.workspaceId).toArray()) {
          touch(entry);
        }
      }
    } else if (change.operation === "upsert" || change.operation === "tombstone") {
      const updated = await putShadow(db, {
        generation: metadata.generation, workspaceId: change.workspaceId,
        entityType: change.entityType, entityId: change.entityId, revision: change.revision,
        verifiedThrough: change.sequence,
        entity: change.operation === "upsert" ? change.projection : null,
      });
      if (updated) touch(change);
    }
  }
  return [...touched.values()];
}

export function findCanonicalAck(
  outcome: { changes: readonly Change[]; revision: string; acknowledgedEntity?: CanonicalEntity | undefined },
  entry: OutboxEntry,
  shadow: ShadowEntity | undefined,
): CanonicalEntity | null {
  if (outcome.acknowledgedEntity?.workspaceId === entry.workspaceId) return outcome.acknowledgedEntity;
  const actual = outcome.changes.find((change) => change.operation === "upsert" &&
    change.entityType === entry.entityType && change.entityId === entry.entityId &&
    change.revision === outcome.revision);
  if (actual?.operation === "upsert") return actual.projection;
  if (shadow?.revision === outcome.revision) return shadow.entity;
  return entry.baseEntity.revision === outcome.revision ? entry.baseEntity : null;
}
