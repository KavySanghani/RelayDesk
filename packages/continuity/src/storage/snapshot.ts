import {
  type CanonicalEntity, type CheckoutDataset, type EntityType, type LocalManifest, type WorkspaceProjection,
  canonicalEntitySchema, canonicalJson, checkoutDatasetSchema, deriveResumeNextAction, localManifestSchema,
  revisionSchema, uuidSchema, workspaceProjectionSchema,
} from "@relaydesk/contracts";
import { adapterRegistry, restoreAdapterOrder } from "../adapters/registry.js";
import type { AdapterKey, RecoveryFieldSource, RecoveryFieldSources } from "../adapters/types.js";
import { type OwnerDatabase, checkOwnerFence } from "./database.js";
import { workspaceRecord } from "./overlay.js";
import {
  type AcknowledgedRecoveryActivity, OfflineStorageError, type OutboxEntry, type OwnerFence, type ProjectedEntity,
} from "./types.js";
import { hiddenRecoveryTargets, isHiddenRecoveryTarget, recoveryShadows, recoveryVisibilityKey } from "./visibility.js";

export interface LocalRecoverySnapshot {
  manifest: LocalManifest;
  projection: WorkspaceProjection;
  fieldSources: RecoveryFieldSources;
  dataset: CheckoutDataset | null;
  epoch: string | null;
  lastAckAt: number | null;
  lastPullAt: number | null;
  needsAttentionCount: number;
  visibilityKey: string;
  acknowledgedActivity: AcknowledgedRecoveryActivity | null;
  localSubmission: "outcome_unknown" | "needs_review" | "committed" | null;
}

export async function captureRecovery(
  db: OwnerDatabase, fence: OwnerFence, id: string, deviceId: string,
): Promise<LocalRecoverySnapshot | null> {
  const workspaceId = uuidSchema.parse(id);
  const sourceDeviceId = uuidSchema.parse(deviceId);
  const tables = [db.meta, db.workspaces, db.serverEntities, db.projectedEntities,
    db.outbox, db.datasets, db.conflicts, db.quarantine, db.submissions];
  return db.transaction("r", tables, async () => {
    const metadata = await checkOwnerFence(db, fence);
    const { generation } = metadata;
    const record = await workspaceRecord(db, generation, workspaceId);
    if (!record) return null;
    const [shadows, projectedRows, queue, cached, conflicts, quarantined, submission] = await Promise.all([
      recoveryShadows(db, record),
      db.projectedEntities.where("workspaceId").equals(workspaceId)
        .filter((row) => row.generation === generation).toArray(),
      db.outbox.where("workspaceId").equals(workspaceId).sortBy("localSeq"),
      db.datasets.get(record.workspace.datasetVersion),
      db.conflicts.where("workspaceId").equals(workspaceId).primaryKeys(),
      db.quarantine.where("workspaceId").equals(workspaceId).count(),
      db.submissions.get(workspaceId),
    ]);
    const hidden = hiddenRecoveryTargets(record.resumeVisibility, shadows);
    const projected = projectedRows.flatMap((row) => {
      const parsed = canonicalEntitySchema.safeParse(row.entity);
      return parsed.success && parsed.data.workspaceId === workspaceId && parsed.data.entityType === row.entityType
        && parsed.data.entityId === row.entityId && !isHiddenRecoveryTarget(hidden, parsed.data)
        ? [{ ...row, entity: parsed.data }] : [];
    });
    const checked = workspaceProjectionSchema.safeParse({
      workspace: record.workspace,
      entities: projected.map(({ entity }) => entity),
    });
    if (!checked.success) throw new OfflineStorageError("invalid");
    const projection = checked.data;
    const parsedDataset = checkoutDatasetSchema.safeParse(cached?.value);
    const dataset = parsedDataset.success && parsedDataset.data.version === record.workspace.datasetVersion
      ? parsedDataset.data : null;
    const liveShadows = shadows.filter((row) => row.entity !== null && revisionSchema.safeParse(row.revision).success
      && !isHiddenRecoveryTarget(hidden, row));
    const activity = record.resumeVisibility?.activity;
    const acknowledgedActivity = activity && (activity.source.entityType === "workspace" || liveShadows.some((row) =>
      row.entityType === activity.source.entityType && row.entityId === activity.source.entityId &&
      BigInt(row.revision) >= BigInt(activity.source.revision))) ? activity : null;
    const findRevision = (type: EntityType) => liveShadows.find((row) => row.entityType === type)?.revision ?? null;
    const operational = projection.entities.find((row) => row.entityType === "operational")?.state;
    const selectedChartId = operational?.selectedChartId ?? null;
    const manifest = localManifestSchema.parse({
      schemaVersion: 1,
      workspaceId,
      source: "local",
      localGeneration: generation,
      sourceDeviceId,
      pendingIntentIds: queue.map(({ mutationId }) => mutationId),
      highWater: metadata.lastSequence ?? "0",
      dataset: { id: "checkout-demo", version: record.workspace.datasetVersion },
      refs: {
        context: findRevision("context"),
        document: findRevision("document"),
        workflow: findRevision("workflow"),
        scenario: findRevision("scenario"),
        decision: findRevision("decision"),
        operational: findRevision("operational"),
      },
      chartRefs: liveShadows.filter(({ entityType }) => entityType === "chart")
        .map(({ entityId, revision }) => ({ id: entityId, revision })),
      route: operational?.route ?? null,
      stage: projection.entities.find((row) => row.entityType === "workflow")?.state.stage ?? null,
      selectedChartId,
      formulaVersion: projection.entities.find((row) => row.entityType === "scenario")?.state.formulaVersion ?? null,
      lastMeaningfulAction: projection.entities.find((row) => row.entityType === "context")?.state.lastEvent?.type ?? null,
      nextAction: deriveResumeNextAction(projection, dataset).text,
      receiptId: submission?.status === "committed" ? submission.receipt?.actionId ?? null : null,
    });

    const needsAttention = new Set(conflicts);
    for (const { mutationId, status } of queue) {
      if (status === "blocked" || status === "conflict" || status === "failed") needsAttention.add(mutationId);
    }
    return {
      manifest, projection, dataset, fieldSources: recoveryFieldSources(projected, queue, selectedChartId),
      epoch: metadata.epoch ?? null, lastAckAt: metadata.lastAckAt ?? null, lastPullAt: metadata.lastPullAt ?? null,
      needsAttentionCount: needsAttention.size + quarantined,
      visibilityKey: recoveryVisibilityKey(hidden),
      acknowledgedActivity,
      localSubmission: submission?.status ?? null,
    };
  });
}

function recoveryFieldSources(
  rows: readonly Pick<ProjectedEntity, "entityType" | "entityId" | "entity" | "intentIds">[],
  queue: readonly OutboxEntry[],
  selectedChartId: string | null,
): RecoveryFieldSources {
  const pending = new Map(queue.map((entry) => [entry.mutationId, entry]));
  const sources: Record<string, RecoveryFieldSource> = {};
  for (const key of restoreAdapterOrder) {
    for (const field of adapterRegistry[key].fields) {
      const target = entityField(key, field);
      if (!target) continue;
      const row = rows.find(({ entityType, entityId }) =>
        entityType === target.type && (entityType !== "chart" || entityId === selectedChartId));
      if (!row) continue;
      const edits = row.intentIds.flatMap((id) => {
        const edit = pending.get(id);
        return edit && edit.entityType === row.entityType && edit.entityId === row.entityId ? [edit] : [];
      });
      sources[`${key}.${field}`] = provenance(row.entity, target.path, edits);
    }
  }
  return sources;
}

export function canonicalRecoveryFieldSources(projection: WorkspaceProjection): RecoveryFieldSources {
  const selected = projection.entities.find((row) => row.entityType === "operational")?.state.selectedChartId;
  return recoveryFieldSources(projection.entities.map((entity) => ({
    entityType: entity.entityType, entityId: entity.entityId, entity, intentIds: [],
  })), [], selected ?? null);
}

function entityField(key: AdapterKey, field: string): { type: EntityType; path: string } | undefined {
  switch (key) {
    case "actionReceipt": return undefined;
    case "navigation": return { type: "operational", path: field };
    case "chart": return field.startsWith("style.")
      ? { type: "chart", path: field.slice("style.".length) }
      : { type: "operational", path: field };
    case "editor": return field === "selection"
      ? { type: "operational", path: "documentSelection" }
      : { type: "document", path: field };
    case "calculator": return { type: "scenario", path: field };
    default: return { type: key, path: field };
  }
}

function provenance(entity: CanonicalEntity, path: string, edits: readonly OutboxEntry[]): RecoveryFieldSource {
  const first = edits[0];
  let previous = valueAt(first?.baseEntity.state ?? entity.state, path);
  let source: RecoveryFieldSource = { source: "server", revision: first?.baseEntity.revision ?? entity.revision };
  if (first?.resolutionReviewBase) {
    const copy = valueAt(first.resolutionReviewBase.state, path);
    if (!sameValue(previous, copy)) source = { source: "local", revision: null };
    previous = copy;
  }
  const [firstSegment] = path.split(".", 1);
  let derivedReview: OutboxEntry | undefined;
  for (const edit of edits) {
    if (edit.workflowBasis?.reviewRequired) derivedReview = edit;
    const payload = edit.mutation.payload;
    if (firstSegment !== undefined && Object.hasOwn(payload, firstSegment)) {
      const next = valueAt(payload, path);
      if (!sameValue(previous, next)) source = { source: "local", revision: null, mutationId: edit.mutationId };
      previous = next;
    }
  }
  if (path === "reviewRequired" && entity.entityType === "workflow" &&
    derivedReview && !sameValue(previous, entity.state.reviewRequired)) {
    return { source: "local", revision: null, mutationId: derivedReview.mutationId };
  }
  return source;
}

function valueAt(value: unknown, path: string): unknown {
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}

function sameValue(previous: unknown, next: unknown): boolean {
  return previous === next ||
    (previous !== undefined && next !== undefined && canonicalJson(previous) === canonicalJson(next));
}
