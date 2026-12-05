import {
  type CanonicalEntity, type ConflictDetail, type ConflictResolution, type ConflictResolutionAck,
  type PullResponse, type ResumeResponse, type WorkspaceProjection, canonicalJson, conflictResolutionAckSchema,
  conflictDetailSchema, conflictResolutionSchema, evaluateWorkflowTransition, highWaterSchema,
  mutationOutcomeSchema, mutationSchema, pullResponseSchema, resumeResponseSchema, sealedMutationSchema,
  serializeMutationHashInput, signedTokenSchema, uuidSchema, workspaceProjectionSchema,
} from "@relaydesk/contracts";
import type { RestoreReport } from "../adapters/controller.js";
import {
  type StoredRecoveryReport, recoveryReportRecordSchema, sanitizeRecoveryFields, summarizeRecovery,
} from "../adapters/report.js";
import { checkSyncWrite } from "../coordination/lease.js";
import { type OwnerDatabase, checkOwnerFence } from "./database.js";
import { installRebootstrap, stageRebootstrap } from "./generation.js";
import {
  applyCanonicalChanges, findCanonicalAck, overlayIntent, overlayPatch, putShadow, putWorkspace, rebuildTarget,
  type EntityKey,
  shadowRecord, targetQueue, workspaceRecord,
} from "./overlay.js";
import { reissueRecovered, reviewRecovery } from "./recovery.js";
import { type LocalRecoverySnapshot, captureRecovery } from "./snapshot.js";
import {
  hiddenRecoveryTargets, isHiddenRecoveryTarget, isLaterResume, isRecoveryVisible, recoveryShadows,
  recoveryVisibilityKey, resumeVisibility,
} from "./visibility.js";
import { OfflineStorageError } from "./types.js";
import type {
  EnqueueIntent, LocalConflict, LocalReceipt, LocalSyncSummary, MutationOutcome, OutboxEntry, OwnerFence, OwnerMetadata,
  PersistedSeal, QuarantinedValue, RecoveryDisposition, RecoveryReview, ResumeVisibility, SealBinding,
  SyncLeaseFence, WorkflowBasis, WorkflowReference,
} from "./types.js";

interface InitialSync {
  epoch: string;
  highWater?: string;
  cursor?: string;
  replayGrant?: string;
}

const hexHash = /^[0-9a-f]{64}$/;

function restoreSeal(seal: PersistedSeal): PersistedSeal {
  const wire = sealedMutationSchema.parse(seal.wire);
  if (!hexHash.test(seal.hash) || canonicalJson(wire.mutation) !== seal.canonicalBytes) {
    throw new OfflineStorageError("invalid");
  }
  return Object.freeze({ wire, hash: seal.hash, canonicalBytes: seal.canonicalBytes });
}

async function digest(input: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function receiptEntity(receipt: LocalReceipt, ref: WorkflowReference): CanonicalEntity | undefined {
  const matches = (row: CanonicalEntity | null) => row?.entityType === ref.entityType && row.entityId === ref.entityId;
  if (receipt.result.outcome !== "applied") return undefined;
  if (receipt.canonical && matches(receipt.canonical)) return receipt.canonical;
  for (const change of receipt.result.changes) {
    if (change.operation === "upsert" && matches(change.projection)) return change.projection;
  }
}

function withAcknowledgedBase(entry: OutboxEntry, base: CanonicalEntity): OutboxEntry {
  const { dependsOn: _before, ...mutation } = entry.mutation;
  const { dependsOn: _previous, ...pending } = entry;
  return {
    ...pending, baseEntity: base,
    mutation: mutationSchema.parse({ ...mutation, baseRevision: base.revision, baseValue: base.state }),
  };
}

function held(entry: OutboxEntry | undefined): boolean {
  return entry?.status === "blocked" || entry?.status === "conflict" || entry?.status === "failed";
}

export class OwnerRepository {
  constructor(private readonly db: OwnerDatabase) {}

  captureRecovery(fence: OwnerFence, workspaceId: string, deviceId: string): Promise<LocalRecoverySnapshot | null> {
    return captureRecovery(this.db, fence, workspaceId, deviceId);
  }

  async saveRecoveryReport(
    fence: OwnerFence, workspaceId: string, deviceId: string, report: RestoreReport, expectedVisibility?: string,
  ): Promise<StoredRecoveryReport> {
    const db = this.db;
    const id = uuidSchema.parse(workspaceId);
    const device = uuidSchema.parse(deviceId);
    const fields = sanitizeRecoveryFields(report.fields);
    return db.transaction("rw", [db.meta, db.workspaces, db.serverEntities, db.workspaceRecoveryReports], async () => {
      const metadata = await checkOwnerFence(db, fence);
      const workspace = await workspaceRecord(db, metadata.generation, id);
      if (!workspace) throw new OfflineStorageError("missing");
      const visibilityKey = recoveryVisibilityKey(hiddenRecoveryTargets(workspace.resumeVisibility, await recoveryShadows(db, workspace)));
      if (expectedVisibility !== undefined && visibilityKey !== expectedVisibility) throw new OfflineStorageError("stale");
      const stored = recoveryReportRecordSchema.parse({
        workspaceId: id, deviceId: device, generation: metadata.generation, epoch: metadata.epoch ?? null,
        visibilityKey, savedAt: Date.now(), fields,
      });
      await db.workspaceRecoveryReports.put(stored);
      return { ...stored, counts: summarizeRecovery(stored.fields) };
    });
  }

  async readRecoveryReport(fence: OwnerFence, workspaceId: string, deviceId: string): Promise<StoredRecoveryReport | null> {
    const db = this.db;
    const id = uuidSchema.parse(workspaceId);
    const device = uuidSchema.parse(deviceId);
    return db.transaction("r", [db.meta, db.workspaces, db.serverEntities, db.workspaceRecoveryReports], async () => {
      const metadata = await checkOwnerFence(db, fence);
      const workspace = await workspaceRecord(db, metadata.generation, id);
      if (!workspace) return null;
      const parsed = recoveryReportRecordSchema.safeParse(await db.workspaceRecoveryReports.get([id, device]));
      if (!parsed.success || parsed.data.generation !== metadata.generation ||
        parsed.data.epoch !== (metadata.epoch ?? null)) return null;
      const hidden = hiddenRecoveryTargets(workspace.resumeVisibility, await recoveryShadows(db, workspace));
      if ((parsed.data.visibilityKey ?? "") !== recoveryVisibilityKey(hidden)) return null;
      return { ...parsed.data, counts: summarizeRecovery(parsed.data.fields) };
    });
  }

  stageRebootstrap(lease: SyncLeaseFence, input: unknown): Promise<string> {
    return stageRebootstrap(this.db, lease, input);
  }

  installRebootstrap(lease: SyncLeaseFence, generation: string): Promise<OwnerFence> {
    return installRebootstrap(this.db, lease, generation);
  }

  reviewRecovery(fence: OwnerFence, mutationId: string): Promise<RecoveryReview> {
    return reviewRecovery(this.db, fence, mutationId);
  }

  reissueRecovered(fence: OwnerFence, mutationId: string, reviewed: RecoveryReview): Promise<OutboxEntry> {
    return reissueRecovered(this.db, fence, mutationId, reviewed);
  }

  async reviewHeldEdit(fence: OwnerFence, mutationId: string) {
    const db = this.db;
    return db.transaction("r", [db.meta, db.workspaces, db.serverEntities, db.outbox], async () => {
      const metadata = await checkOwnerFence(db, fence);
      return (await this.heldEditReview(metadata, uuidSchema.parse(mutationId))).review;
    });
  }

  async discardHeldEdit(fence: OwnerFence, reviewed: Awaited<ReturnType<OwnerRepository["reviewHeldEdit"]>>): Promise<void> {
    const db = this.db;
    await db.transaction("rw", this.projectionTables(), async () => {
      const metadata = await checkOwnerFence(db, fence);
      const { entry, next, review } = await this.heldEditReview(metadata, uuidSchema.parse(reviewed.mutationId));
      if (!review.canDiscard || canonicalJson(review) !== canonicalJson(reviewed)) throw new OfflineStorageError("stale");
      if ((await db.conflicts.get(entry.mutationId))?.kind === "terminal") throw new OfflineStorageError("blocked");
      await db.outbox.delete(entry.mutationId);
      await db.conflicts.delete(entry.mutationId);
      if (next?.heldAfterConflictId && next.status === "blocked" && !next.seal) {
        // Preserve the local baseline the remaining partial edit was written against.
        await db.outbox.put({ ...next, resolutionReviewBase: review.local });
      }
      await rebuildTarget(db, metadata, entry);
    });
  }

  private async heldEditReview(metadata: OwnerMetadata, mutationId: string) {
    const db = this.db;
    const entry = await db.outbox.get(mutationId);
    if (!entry?.heldAfterConflictId || entry.status !== "blocked" || entry.seal || entry.recovery) {
      throw new OfflineStorageError("missing");
    }
    const [workspace, shadow, queue] = await Promise.all([
      workspaceRecord(db, metadata.generation, entry.workspaceId),
      shadowRecord(db, metadata.generation, entry),
      targetQueue(db, entry),
    ]);
    const server = shadow?.entity?.workspaceId === entry.workspaceId ? shadow.entity : null;
    return { entry, next: queue[1], review: {
      mutationId, generation: metadata.generation, conflictId: entry.heldAfterConflictId,
      mutation: entry.mutation, local: overlayIntent(entry.resolutionReviewBase ?? entry.baseEntity, entry, server),
      server, workspaceRevision: workspace?.workspace.revision ?? null,
      canDiscard: queue[0]?.mutationId === mutationId,
    } };
  }

  async recordRecoveryDisposition(lease: SyncLeaseFence, mutationId: string, disposition: RecoveryDisposition): Promise<void> {
    const db = this.db;
    await db.transaction("rw", this.projectionTables(lease), async () => {
      const metadata = await checkSyncWrite(db, lease, lease);
      const entry = await db.outbox.get(mutationId);
      if (!entry?.seal || entry.status !== "sealed") throw new OfflineStorageError("missing");
      if (disposition === "expired-unapplied" && entry.seal.wire.epoch !== metadata.epoch) {
        throw new OfflineStorageError("epoch");
      }
      const held: OutboxEntry = { ...entry, status: "blocked", recovery: { disposition, generation: metadata.generation } };
      await db.outbox.put(held);
      await this.blockDependents(held);
      await rebuildTarget(db, metadata, held);
    });
  }

  worker(lease: SyncLeaseFence) {
    return {
      readQueue: () => this.readWorkerQueue(lease),
      readServerRetry: () => this.readServerRetry(lease),
      deferServerRetry: (retry: NonNullable<OwnerMetadata["serverRetry"]>) => this.deferServerRetry(lease, retry),
      seal: (mutationId: string, binding: SealBinding) => this.seal(lease, mutationId, binding, lease),
      applyAck: (mutationId: string, outcome: MutationOutcome) => this.applyAck(lease, mutationId, outcome, lease),
      applyPull: (expectedCursor: string | null, page: PullResponse) => this.applyPull(lease, expectedCursor, page, lease),
    };
  }

  private async readServerRetry(lease: SyncLeaseFence): Promise<OwnerMetadata["serverRetry"]> {
    const db = this.db;
    return db.transaction("r", [db.meta, db.syncLeases], async () => {
      const { serverRetry } = await checkSyncWrite(db, lease, lease);
      return serverRetry && serverRetry.retryAt > Date.now() ? serverRetry : undefined;
    });
  }

  private async deferServerRetry(lease: SyncLeaseFence, serverRetry: NonNullable<OwnerMetadata["serverRetry"]>): Promise<void> {
    const db = this.db;
    await db.transaction("rw", [db.meta, db.syncLeases], async () => {
      const metadata = await checkSyncWrite(db, lease, lease);
      if (serverRetry.retryAt > (metadata.serverRetry?.retryAt ?? 0)) await db.meta.put({ ...metadata, serverRetry });
    });
  }

  private async readWorkerQueue(lease: SyncLeaseFence): Promise<{
    cursor: string | null;
    sealed: OutboxEntry[];
    unsealed: OutboxEntry[];
    recoveryPending: boolean;
  }> {
    const db = this.db;
    return db.transaction("r", [db.meta, db.syncLeases, db.outbox], async () => {
      const metadata = await checkSyncWrite(db, lease, lease);
      const sealed: OutboxEntry[] = [];
      const unsealed: OutboxEntry[] = [];
      const heads = new Set<string>();
      let recoveryPending = false;
      await db.outbox.orderBy("localSeq").each((entry) => {
        const key = `${entry.workspaceId}:${entry.entityType}:${entry.entityId}`;
        if (entry.status === "sealed") sealed.push(entry);
        if (entry.status === "unsealed" && !heads.has(key)) unsealed.push(entry);
        if (entry.recovery?.generation === metadata.generation) recoveryPending = true;
        heads.add(key);
      });
      return { cursor: metadata.cursor ?? null, sealed, unsealed, recoveryPending };
    });
  }

  async bootstrap(fence: OwnerFence, projection: WorkspaceProjection, sync?: InitialSync): Promise<void> {
    const canonical = workspaceProjectionSchema.parse(projection);
    if (sync) {
      uuidSchema.parse(sync.epoch);
      if (sync.highWater !== undefined) highWaterSchema.parse(sync.highWater);
      if (sync.cursor !== undefined) signedTokenSchema.parse(sync.cursor);
      if (sync.replayGrant !== undefined) signedTokenSchema.parse(sync.replayGrant);
    }
    await this.storeProjection(fence, canonical, sync);
  }

  async bootstrapResume(fence: OwnerFence, input: ResumeResponse): Promise<void> {
    const response = resumeResponseSchema.parse(input);
    if (response.role !== "owner") throw new OfflineStorageError("invalid");
    await this.storeProjection(fence, response.canonical, {
      epoch: response.epoch, highWater: response.manifest.highWater,
    }, resumeVisibility(response));
  }

  private async storeProjection(
    fence: OwnerFence, canonical: WorkspaceProjection, sync?: InitialSync, visibility?: ResumeVisibility,
  ): Promise<void> {
    const db = this.db;
    await db.transaction("rw", this.projectionTables(), async () => {
      const metadata = await checkOwnerFence(db, fence);
      if (sync?.epoch && metadata.epoch && sync.epoch !== metadata.epoch) {
        throw new OfflineStorageError("epoch");
      }
      const workspace = await workspaceRecord(db, metadata.generation, canonical.workspace.id);
      if (visibility && workspace?.resumeVisibility && !isLaterResume(visibility, workspace.resumeVisibility)) return;
      if (sync && metadata.epoch === undefined) metadata.epoch = sync.epoch;
      // A plain authorized workspace read carries no stream cursor. Only the
      // initial owner stream can establish a cursor and its matching sequence.
      if (sync?.cursor !== undefined && metadata.cursor === undefined) {
        metadata.cursor = sync.cursor;
        metadata.lastSequence = sync.highWater ?? "0";
        if (sync.replayGrant !== undefined) metadata.replayGrant = sync.replayGrant;
      }
      const changedWorkspace = await putWorkspace(db, metadata.generation, canonical.workspace);
      if (visibility) {
        const stored = await workspaceRecord(db, metadata.generation, canonical.workspace.id);
        if (!stored) throw new OfflineStorageError("missing");
        await db.workspaces.put({ ...stored, resumeVisibility: visibility });
      }
      const targets = new Map<string, EntityKey>();
      const touch = (target: EntityKey) => targets.set(`${target.entityType}:${target.entityId}`, target);
      for (const row of canonical.entities) {
        await putShadow(db, {
          generation: metadata.generation, workspaceId: row.workspaceId,
          entityType: row.entityType, entityId: row.entityId, revision: row.revision, entity: row,
          ...(sync?.highWater !== undefined && { verifiedThrough: sync.highWater }),
        });
        touch(row);
      }
      if (changedWorkspace) {
        for (const entry of await db.outbox.where("workspaceId").equals(canonical.workspace.id).toArray()) touch(entry);
      }
      for (const target of targets.values()) await rebuildTarget(db, metadata, target);
      await db.meta.put(metadata);
    });
  }

  async projection(fence: OwnerFence, workspaceId: string): Promise<WorkspaceProjection | null> {
    const db = this.db;
    return db.transaction("r", [db.meta, db.workspaces, db.serverEntities, db.projectedEntities], async () => {
      const metadata = await checkOwnerFence(db, fence);
      return this.projectedWorkspace(metadata, workspaceId);
    });
  }

  async pending(fence: OwnerFence, workspaceId?: string): Promise<OutboxEntry[]> {
    const db = this.db;
    return db.transaction("r", [db.meta, db.outbox], async () => {
      await checkOwnerFence(db, fence);
      return workspaceId === undefined
        ? db.outbox.orderBy("localSeq").toArray()
        : db.outbox.where("workspaceId").equals(workspaceId).sortBy("localSeq");
    });
  }

  async pendingCount(fence: OwnerFence, workspaceId?: string): Promise<number> {
    const db = this.db;
    return db.transaction("r", [db.meta, db.outbox], async () => {
      await checkOwnerFence(db, fence);
      return workspaceId === undefined ? db.outbox.count() : db.outbox.where("workspaceId").equals(workspaceId).count();
    });
  }

  async syncSummary(fence: OwnerFence, workspaceId?: string): Promise<LocalSyncSummary> {
    const db = this.db;
    return db.transaction("r", [db.meta, db.outbox, db.conflicts, db.quarantine], async () => {
      const metadata = await checkOwnerFence(db, fence);
      const pendingCount = workspaceId === undefined
        ? await db.outbox.count()
        : await db.outbox.where("workspaceId").equals(workspaceId).count();
      const conflictIds = workspaceId === undefined
        ? await db.conflicts.toCollection().primaryKeys()
        : await db.conflicts.where("workspaceId").equals(workspaceId).primaryKeys();
      const quarantineCount = workspaceId === undefined
        ? await db.quarantine.count()
        : await db.quarantine.where("workspaceId").equals(workspaceId).count();
      const terminal = db.outbox.where("status").anyOf("blocked", "conflict", "failed");
      const terminalIds = await (workspaceId === undefined
        ? terminal : terminal.filter((entry) => entry.workspaceId === workspaceId)).primaryKeys();
      return {
        pendingCount,
        needsAttentionCount: new Set([...conflictIds, ...terminalIds]).size + quarantineCount,
        lastAckAt: metadata.lastAckAt ?? null,
        lastPullAt: metadata.lastPullAt ?? null,
      };
    });
  }

  async conflictRecords(fence: OwnerFence, workspaceId: string): Promise<LocalConflict[]> {
    const db = this.db;
    return db.transaction("r", [db.meta, db.conflicts], async () => {
      await checkOwnerFence(db, fence);
      return db.conflicts.where("workspaceId").equals(workspaceId).toArray();
    });
  }

  async readConflictResolution(fence: OwnerFence, conflictId: string): Promise<ConflictResolution | undefined> {
    const db = this.db;
    const key = uuidSchema.parse(conflictId);
    return db.transaction("r", [db.meta, db.conflictResolutions], async () => {
      await checkOwnerFence(db, fence);
      const pending = await db.conflictResolutions.get(key);
      return pending && !pending.stale && !pending.rejected ? conflictResolutionSchema.parse(pending.request) : undefined;
    });
  }

  async rememberConflictResolution(
    fence: OwnerFence, conflictId: string, proposed: ConflictResolution,
  ): Promise<ConflictResolution> {
    const db = this.db;
    const key = uuidSchema.parse(conflictId);
    const request = conflictResolutionSchema.parse(proposed);
    return db.transaction("rw", [db.meta, db.conflictResolutions], async () => {
      await checkOwnerFence(db, fence);
      const pending = await db.conflictResolutions.get(key);
      if (pending && !pending.stale && !pending.rejected) return conflictResolutionSchema.parse(pending.request);
      if (pending && (pending.request.resolutionId === request.resolutionId ||
        (pending.stale && pending.request.reviewedRevision === request.reviewedRevision &&
          pending.request.reviewedWorkspaceRevision === request.reviewedWorkspaceRevision))) {
        throw new OfflineStorageError("stale");
      }
      await db.conflictResolutions.put({ conflictId: key, request });
      return request;
    });
  }

  async markConflictResolutionStale(fence: OwnerFence, conflictId: string, resolutionId: string,
    failure: "stale" | "rejected" = "stale"): Promise<void> {
    const db = this.db;
    const key = uuidSchema.parse(conflictId);
    const id = uuidSchema.parse(resolutionId);
    await db.transaction("rw", [db.meta, db.conflictResolutions], async () => {
      await checkOwnerFence(db, fence);
      const pending = await db.conflictResolutions.get(key);
      if (pending?.request.resolutionId === id && !pending.stale && !pending.rejected) {
        await db.conflictResolutions.put({ ...pending, [failure]: true });
      }
    });
  }

  async applyConflictResolution(fence: OwnerFence, input: ConflictResolutionAck): Promise<void> {
    const result = conflictResolutionAckSchema.parse(input);
    const db = this.db;
    await db.transaction("rw", this.resolutionTables(), async () => {
      const metadata = await checkOwnerFence(db, fence);
      await this.applyResolutionChanges(metadata, result.changes);
      await db.meta.put({ ...metadata, lastAckAt: Math.max(metadata.lastAckAt ?? 0, Date.now()) });
    });
  }

  async applyResolvedConflict(fence: OwnerFence, input: ConflictDetail): Promise<void> {
    const detail = conflictDetailSchema.parse(input);
    if (detail.status !== "resolved") throw new OfflineStorageError("invalid");
    const db = this.db;
    await db.transaction("rw", this.resolutionTables(), async () => {
      const metadata = await checkOwnerFence(db, fence);
      const touched = await this.resolveConflictSource(detail, detail);
      if (detail.current && await putShadow(db, {
        generation: metadata.generation, workspaceId: detail.workspaceId, entityId: detail.entityId,
        entityType: detail.entityType, revision: detail.current.revision, entity: detail.current,
      })) touched.push(detail);
      for (const target of touched) {
        await rebuildTarget(db, metadata, target);
      }
    });
  }

  async quarantined(fence: OwnerFence, workspaceId?: string): Promise<QuarantinedValue[]> {
    const db = this.db;
    return db.transaction("r", [db.meta, db.quarantine], async () => {
      await checkOwnerFence(db, fence);
      return workspaceId === undefined ? db.quarantine.toArray() : db.quarantine.where("workspaceId").equals(workspaceId).toArray();
    });
  }

  async enqueue(fence: OwnerFence, input: EnqueueIntent): Promise<OutboxEntry> {
    const db = this.db;
    return db.transaction("rw", this.projectionTables(), async () => {
      const metadata = await checkOwnerFence(db, fence);
      const current = await workspaceRecord(db, metadata.generation, input.workspaceId);
      if (!current) throw new OfflineStorageError("missing");
      if (current.workspace.status !== "active") throw new OfflineStorageError("archived");
      if (!Number.isSafeInteger(metadata.nextSeq) || metadata.nextSeq < 1 ||
        metadata.nextSeq === Number.MAX_SAFE_INTEGER) throw new OfflineStorageError("invalid");
      const queue = await targetQueue(db, input);
      const tail = queue.at(-1);
      const shadow = await shadowRecord(db, metadata.generation, input);
      if (shadow?.entity?.workspaceId !== input.workspaceId || !isRecoveryVisible(current.resumeVisibility, shadow)) {
        throw new OfflineStorageError("missing");
      }
      const base = tail?.baseEntity ?? shadow?.entity;
      if (!base || base.workspaceId !== input.workspaceId) throw new OfflineStorageError("missing");

      const stages = input.entityType === "workflow" || input.entityType === "context" || tail !== undefined
        ? await db.outbox.where("workspaceId").equals(input.workspaceId)
          .filter((entry) => entry.workflowBasis !== undefined).sortBy("localSeq")
        : [];
      const contextWriters = stages.filter((entry) => entry.workflowBasis?.writesContext);
      const lastContextWriter = contextWriters.at(-1);
      const contextAfterWorkflows = contextWriters.map((entry) => entry.mutationId);
      let predecessorBlocked = held(tail) || (input.entityType === "context" && contextWriters.some(held));
      let heldAfterConflictId = tail?.heldAfterConflictId;
      if (input.entityType === "context") {
        heldAfterConflictId ??= contextWriters.find((entry) => entry.heldAfterConflictId)?.heldAfterConflictId;
      }
      let workflowBasis: WorkflowBasis | undefined;
      const { expectedRefs } = input;
      if (input.entityType === "workflow") {
        const projection = await this.projectedWorkspace(metadata, input.workspaceId);
        if (!projection) throw new OfflineStorageError("missing");
        const result = evaluateWorkflowTransition(projection, input.workflowDataset ?? null, input.payload.stage);
        if (!result.allowed || result.reason === "unchanged") throw new OfflineStorageError("invalid");
        const witnesses: WorkflowBasis["witnesses"] = [];
        for (const ref of result.requiredRefs) {
          const pending = (await targetQueue(db, { ...ref, workspaceId: input.workspaceId })).at(-1);
          const after = ref.entityType === "context" && lastContextWriter
            && lastContextWriter.localSeq > (pending?.localSeq ?? 0) ? lastContextWriter : pending;
          predecessorBlocked ||= held(after);
          heldAfterConflictId ??= after?.heldAfterConflictId;
          witnesses.push({ ref, ...(after ? { after: after.mutationId } : {}) });
        }
        workflowBasis = { witnesses, writesContext: result.reason === "forward", reviewRequired: result.reviewRequired };
      }
      const coalesce = tail?.status === "unsealed" && !tail.seal && input.entityType !== "workflow"
        && expectedRefs === undefined && tail.mutation.expectedRefs === undefined
        && !stages.some((stage) => stage.workflowBasis?.witnesses.some(({ after }) => after === tail.mutationId))
        && (input.entityType !== "context"
          || canonicalJson(tail.contextAfterWorkflows ?? []) === canonicalJson(contextAfterWorkflows))
        && (await db.outbox.where("dependsOn").equals(tail.mutationId).count()) === 0;
      const mutationId = coalesce && tail ? tail.mutationId : crypto.randomUUID();
      const dependsOn = coalesce ? tail?.dependsOn : tail?.mutationId;
      const mutation = mutationSchema.safeParse({
        workspaceId: input.workspaceId, entityId: input.entityId, entityType: input.entityType,
        ...(input.entityType !== "workflow" && expectedRefs !== undefined ? { expectedRefs } : {}),
        mutationId,
        operation: "patch",
        baseRevision: base.revision,
        baseWorkspaceRevision: tail?.mutation.baseWorkspaceRevision ?? current.workspace.revision,
        baseValue: base.state,
        payload: coalesce && tail ? { ...tail.mutation.payload, ...input.payload } : input.payload,
        ...(dependsOn === undefined ? {} : { dependsOn }),
      });
      if (!mutation.success) throw new OfflineStorageError("invalid");
      const entry: OutboxEntry = {
        mutationId, workspaceId: input.workspaceId, entityType: input.entityType, entityId: input.entityId,
        localSeq: coalesce && tail ? tail.localSeq : metadata.nextSeq,
        status: predecessorBlocked ? "blocked" : "unsealed",
        mutation: mutation.data, baseEntity: base,
        ...(dependsOn === undefined ? {} : { dependsOn }),
        ...(workflowBasis ? { workflowBasis } : {}),
        ...(heldAfterConflictId ? { heldAfterConflictId } : {}),
        ...(input.entityType === "context" && contextAfterWorkflows.length ? { contextAfterWorkflows } : {}),
      };
      await db.outbox.put(entry);
      await rebuildTarget(db, metadata, input);
      const projected = await db.projectedEntities.get([input.entityType, input.entityId]);
      if (projected?.entity.entityType === "operational" && projected.entity.state.selectedChartId !== null) {
        const chart = await shadowRecord(db, metadata.generation, {
          workspaceId: input.workspaceId, entityType: "chart", entityId: projected.entity.state.selectedChartId,
        });
        if (chart?.entity?.workspaceId !== input.workspaceId || !isRecoveryVisible(current.resumeVisibility, chart)) {
          throw new OfflineStorageError("invalid");
        }
      }
      await this.projectedWorkspace(metadata, input.workspaceId);
      await db.meta.put({ ...metadata, nextSeq: metadata.nextSeq + 1 });
      return entry;
    });
  }

  async seal(
    fence: OwnerFence,
    mutationId: string,
    binding: SealBinding,
    lease?: SyncLeaseFence,
  ): Promise<PersistedSeal> {
    const db = this.db;
    const tables = [db.meta, db.workspaces, db.serverEntities, db.outbox, db.receipts];
    const transactionTables = lease === undefined ? tables : [...tables, db.syncLeases];
    const first = await db.transaction("r", transactionTables, async () => {
      const metadata = await checkSyncWrite(db, fence, lease);
      const entry = await this.sealable(metadata, mutationId, binding);
      if (entry.seal) return { kind: "existing", seal: restoreSeal(entry.seal) } as const;
      return { kind: "new", wire: sealedMutationSchema.parse({ ...binding, mutation: entry.mutation }) } as const;
    });
    if (first.kind === "existing") return first.seal;
    // Web Crypto runs outside IndexedDB. Recheck the snapshot and fence before
    // writing so the transaction cannot silently commit while awaiting a digest.
    const canonicalBytes = canonicalJson(first.wire.mutation);
    const hash = await digest(serializeMutationHashInput(first.wire.mutation));
    return db.transaction("rw", transactionTables, async () => {
      const metadata = await checkSyncWrite(db, fence, lease);
      const latest = await this.sealable(metadata, mutationId, binding);
      if (latest.seal) return restoreSeal(latest.seal);
      if (canonicalJson(latest.mutation) !== canonicalBytes) throw new OfflineStorageError("stale");
      const seal = Object.freeze({ wire: first.wire, canonicalBytes, hash });
      await db.outbox.put({ ...latest, status: "sealed", seal });
      return seal;
    });
  }

  async applyAck(
    fence: OwnerFence,
    mutationId: string,
    outcome: MutationOutcome,
    lease?: SyncLeaseFence,
  ): Promise<void> {
    const raw = mutationOutcomeSchema.parse(outcome);
    const result = raw.outcome === "duplicate" ? raw.original : raw;
    const db = this.db;
    await db.transaction("rw", [...this.projectionTables(lease), db.receipts], async () => {
      const metadata = await checkSyncWrite(db, fence, lease);
      if (result.outcome === "retryable" || result.outcome === "blocked_dependency") return;
      const stored = await db.receipts.get(mutationId);
      if (stored) {
        if (canonicalJson(stored.result) !== canonicalJson(result)) throw new OfflineStorageError("stale");
        return;
      }
      const entry = await db.outbox.get(mutationId);
      if (!entry?.seal || entry.status !== "sealed") throw new OfflineStorageError("missing");
      if (metadata.epoch && metadata.epoch !== entry.seal.wire.epoch) throw new OfflineStorageError("epoch");

      if (result.outcome === "applied") {
        if (result.target && (result.target.entityId !== entry.entityId || result.target.entityType !== entry.entityType)) {
          throw new OfflineStorageError("invalid");
        }
        if (result.changes.some((change) => change.workspaceId !== entry.workspaceId)) {
          throw new OfflineStorageError("invalid");
        }
        if (result.acknowledgedEntity && result.acknowledgedEntity.workspaceId !== entry.workspaceId) {
          throw new OfflineStorageError("invalid");
        }
        const shadow = await shadowRecord(db, metadata.generation, entry);
        const canonical = findCanonicalAck(result, entry, shadow);
        const touched = await applyCanonicalChanges(db, metadata, result.changes);
        // A read may have installed the side effect before its ACK arrived.
        // Dependents still need this exact receipt rather than the latest shadow.
        if (entry.entityType === "workflow") {
          const contextEffect = result.changes.find((change) => change.operation === "upsert" && change.entityType === "context");
          if (contextEffect?.operation === "upsert" &&
            !touched.some((target) => target.entityType === "context" && target.entityId === contextEffect.entityId)) {
            touched.push(contextEffect);
          }
        }
        if (result.acknowledgedEntity) {
          await putShadow(db, {
            generation: metadata.generation, workspaceId: entry.workspaceId, entityType: entry.entityType,
            entityId: entry.entityId, revision: result.revision, entity: result.acknowledgedEntity,
          });
        }
        await db.receipts.put({ mutationId, workspaceId: entry.workspaceId, result, canonical });
        await db.outbox.delete(mutationId);
        await db.conflicts.delete(mutationId);
        for (const child of await db.outbox.where("dependsOn").equals(mutationId).toArray()) {
          if (child.status !== "unsealed" || !canonical) {
            await db.outbox.put({ ...child, status: "blocked" });
            continue;
          }
          const rebased = mutationSchema.parse({
            ...child.mutation, baseRevision: canonical.revision, baseValue: canonical.state,
          });
          await db.outbox.put({ ...child, mutation: rebased, baseEntity: canonical });
        }
        for (const target of [...touched, entry]) {
          if (entry.entityType === "workflow" && target.entityType === "context") {
            const next = (await targetQueue(db, target))[0];
            if (next?.status === "unsealed" && next.contextAfterWorkflows?.includes(entry.mutationId)) {
              const advanced = await this.advanceContext(next, false);
              if (advanced !== next) await db.outbox.put(advanced);
            }
          }
          await rebuildTarget(db, metadata, target);
        }
        await db.meta.put({ ...metadata, lastAckAt: Math.max(metadata.lastAckAt ?? 0, Date.now()) });
        return;
      }

      await db.receipts.put({ mutationId, workspaceId: entry.workspaceId, result, canonical: null });
      await db.outbox.put({ ...entry, status: result.outcome === "conflict" ? "conflict" : "failed" });
      await this.blockDependents(entry);
      const server = await shadowRecord(db, metadata.generation, entry);
      const projected = await db.projectedEntities.get([entry.entityType, entry.entityId]);
      await db.conflicts.put({
        mutationId, workspaceId: entry.workspaceId, kind: "terminal", base: entry.baseEntity,
        local: projected?.entity ?? overlayPatch(entry.baseEntity, entry.mutation), server: server?.entity ?? null,
        ...(result.outcome === "conflict" ? { serverConflictId: result.conflictId } : {}),
      });
    });
  }

  async applyPull(
    fence: OwnerFence,
    expectedCursor: string | null,
    input: PullResponse,
    lease?: SyncLeaseFence,
  ): Promise<void> {
    const page = pullResponseSchema.parse(input);
    const db = this.db;
    await db.transaction("rw", this.resolutionTables(lease), async () => {
      const metadata = await checkSyncWrite(db, fence, lease);
      if (metadata.epoch && metadata.epoch !== page.epoch) throw new OfflineStorageError("epoch");
      if ((metadata.cursor ?? null) !== expectedCursor) throw new OfflineStorageError("stale");
      let lastSequence = BigInt(metadata.lastSequence ?? "0");
      if (page.hasMore && page.changes.length === 0) throw new OfflineStorageError("invalid");
      for (const change of page.changes) {
        lastSequence += 1n;
        if (BigInt(change.sequence) !== lastSequence) throw new OfflineStorageError("invalid");
      }
      await this.applyResolutionChanges(metadata, page.changes);
      await db.meta.put({
        ...metadata, epoch: page.epoch, cursor: page.nextCursor, lastSequence: lastSequence.toString(),
        replayGrant: page.replayGrant, lastPullAt: Math.max(metadata.lastPullAt ?? 0, Date.now()),
      });
    });
  }

  private async applyResolutionChanges(metadata: OwnerMetadata, changes: PullResponse["changes"]): Promise<void> {
    const touched = await applyCanonicalChanges(this.db, metadata, changes);
    for (const change of changes) {
      if (change.operation === "conflictResolved") touched.push(...await this.resolveConflictSource(change));
    }
    const targets = new Map(touched.map((target) => [`${target.entityType}:${target.entityId}`, target]));
    for (const target of targets.values()) await rebuildTarget(this.db, metadata, target);
  }

  private async resolveConflictSource(
    resolved: { conflictId: string; workspaceId: string; sourceMutationId?: string | undefined },
    target?: EntityKey,
  ): Promise<EntityKey[]> {
    const db = this.db;
    const sourceId = resolved.sourceMutationId ??
      (await db.conflicts.where("serverConflictId").equals(resolved.conflictId).first())?.mutationId;
    await db.conflictResolutions.delete(resolved.conflictId);
    if (!sourceId) return [];
    const source = await db.outbox.get(sourceId);
    if (!source?.seal || source.workspaceId !== resolved.workspaceId ||
      (target && (source.entityType !== target.entityType || source.entityId !== target.entityId))) return [];
    const receipt = await db.receipts.get(sourceId);
    if (receipt && (receipt.workspaceId !== resolved.workspaceId || receipt.result.outcome !== "conflict" ||
      receipt.result.conflictId !== resolved.conflictId)) return [];

    const held = await this.blockDependents(source, resolved.conflictId);
    await db.outbox.delete(sourceId);
    await db.conflicts.delete(sourceId);
    if (!receipt) {
      await db.receipts.add({
        mutationId: sourceId, workspaceId: source.workspaceId, canonical: null,
        result: { outcome: "conflict", conflictId: resolved.conflictId },
      });
    }
    const descendant = held.find(({ entityType, entityId }) => entityType === source.entityType && entityId === source.entityId);
    if (descendant) {
      // A later partial edit may refer to the local copy the owner was editing before resolution.
      const resolutionReviewBase = overlayPatch(source.resolutionReviewBase ?? source.baseEntity, source.mutation);
      await db.outbox.put({ ...descendant, resolutionReviewBase });
    }
    return [source, ...held];
  }

  private async blockDependents(terminal: OutboxEntry, conflictId?: string): Promise<OutboxEntry[]> {
    const db = this.db;
    const entries = await db.outbox.where("workspaceId").equals(terminal.workspaceId).sortBy("localSeq");
    const blocked = new Set([terminal.mutationId]);
    const dependents: OutboxEntry[] = [];
    for (const child of entries) {
      if (child.status !== "unsealed" && child.status !== "blocked") continue;
      if (
        child.localSeq > terminal.localSeq && child.entityType === terminal.entityType && child.entityId === terminal.entityId
        || child.dependsOn !== undefined && blocked.has(child.dependsOn)
        || child.contextAfterWorkflows?.some((after) => blocked.has(after))
        || child.workflowBasis?.witnesses.some(({ after }) => after !== undefined && blocked.has(after))
      ) {
        blocked.add(child.mutationId);
        const heldAfterConflictId = child.heldAfterConflictId ?? conflictId;
        const dependent: OutboxEntry = {
          ...child, status: "blocked", ...(heldAfterConflictId ? { heldAfterConflictId } : {}),
        };
        dependents.push(dependent);
        if (child.status === "unsealed" || heldAfterConflictId !== child.heldAfterConflictId) await db.outbox.put(dependent);
      }
    }
    return dependents;
  }

  private resolutionTables(lease?: SyncLeaseFence) {
    return [...this.projectionTables(lease), this.db.receipts, this.db.conflictResolutions];
  }

  private projectionTables(lease?: SyncLeaseFence) {
    const db = this.db;
    return [
      db.meta, db.workspaces, db.serverEntities, db.projectedEntities, db.outbox, db.conflicts,
      ...(lease === undefined ? [] : [db.syncLeases]),
    ];
  }

  private async projectedWorkspace(metadata: OwnerMetadata, workspaceId: string): Promise<WorkspaceProjection | null> {
    const db = this.db;
    const workspace = await workspaceRecord(db, metadata.generation, workspaceId);
    if (!workspace) return null;
    const rows = await db.projectedEntities.where("workspaceId").equals(workspaceId)
      .filter((row) => row.generation === metadata.generation).toArray();
    const hidden = hiddenRecoveryTargets(workspace.resumeVisibility, await recoveryShadows(db, workspace));
    const result = workspaceProjectionSchema.safeParse({
      workspace: workspace.workspace,
      entities: rows.map((row) => row.entity).filter((row) => !isHiddenRecoveryTarget(hidden, row)),
    });
    if (!result.success) throw new OfflineStorageError("invalid");
    return result.data;
  }

  private async advanceContext(entry: OutboxEntry, requireReady: boolean): Promise<OutboxEntry> {
    let resolved = entry;
    for (const mutationId of entry.contextAfterWorkflows ?? []) {
      const receipt = await this.db.receipts.get(mutationId);
      if (receipt?.workspaceId !== entry.workspaceId) {
        if (requireReady) throw new OfflineStorageError("blocked");
        break;
      }
      if (receipt.result.outcome !== "applied") {
        if (requireReady) throw new OfflineStorageError("blocked");
        break;
      }
      const base = receiptEntity(receipt, { entityType: "context", entityId: entry.entityId, revision: resolved.mutation.baseRevision });
      if (!base) {
        if (requireReady) throw new OfflineStorageError("blocked");
        break;
      }
      const difference = BigInt(base.revision) - BigInt(resolved.mutation.baseRevision);
      if (difference > 1n) break;
      if (difference === 1n) resolved = withAcknowledgedBase(resolved, base);
    }
    return resolved;
  }

  private async sealable(metadata: OwnerMetadata, mutationId: string, binding: SealBinding): Promise<OutboxEntry> {
    const db = this.db;
    const entry = await db.outbox.get(mutationId);
    if (!entry) throw new OfflineStorageError("missing");
    if (entry.status === "sealed" && entry.seal) {
      if (metadata.epoch && metadata.epoch !== entry.seal.wire.epoch) throw new OfflineStorageError("epoch");
      return entry;
    }
    if (entry.status !== "unsealed") throw new OfflineStorageError("blocked");
    if (metadata.epoch && metadata.epoch !== binding.epoch) throw new OfflineStorageError("epoch");
    const workspace = await workspaceRecord(db, metadata.generation, entry.workspaceId);
    if (!workspace) throw new OfflineStorageError("missing");
    if (workspace.workspace.status !== "active") throw new OfflineStorageError("archived");
    const shadow = await shadowRecord(db, metadata.generation, entry);
    if (shadow?.entity?.workspaceId !== entry.workspaceId) throw new OfflineStorageError("missing");
    if (entry.dependsOn) {
      const predecessor = await db.receipts.get(entry.dependsOn);
      if (predecessor?.result.outcome !== "applied" || predecessor.canonical?.revision !== entry.mutation.baseRevision) {
        throw new OfflineStorageError("blocked");
      }
    }
    const prior = (await targetQueue(db, entry)).some((other) => other.localSeq < entry.localSeq);
    if (prior) throw new OfflineStorageError("blocked");
    // A later local write must not change a revision that an earlier stage is waiting to validate.
    const earlierStage = await db.outbox.where("workspaceId").equals(entry.workspaceId).filter((stage) =>
      stage.localSeq < entry.localSeq && !held(stage) && stage.workflowBasis?.witnesses.some(({ ref }) =>
        ref.entityType === entry.entityType && ref.entityId === entry.entityId) === true,
    ).first();
    if (earlierStage) throw new OfflineStorageError("blocked");
    let resolved = await this.advanceContext(entry, true);
    if (entry.workflowBasis) {
      const refs: WorkflowReference[] = [];
      for (const witness of entry.workflowBasis.witnesses) {
        if (!witness.after) {
          refs.push(witness.ref);
          continue;
        }
        const receipt = await db.receipts.get(witness.after);
        const actual = receipt?.workspaceId === entry.workspaceId ? receiptEntity(receipt, witness.ref) : undefined;
        if (!receipt || !actual) throw new OfflineStorageError("blocked");
        refs.push({ ...witness.ref, revision: actual.revision });
        const workflow = receiptEntity(receipt, { entityType: "workflow", entityId: entry.entityId, revision: resolved.mutation.baseRevision });
        if (workflow?.entityType === "workflow" && resolved.baseEntity.entityType === "workflow"
          && workflow.state.stage === resolved.baseEntity.state.stage
          && BigInt(workflow.revision) === BigInt(resolved.mutation.baseRevision) + 1n) {
          resolved = withAcknowledgedBase(resolved, workflow);
        }
      }
      if (refs.length) resolved = { ...resolved, mutation: mutationSchema.parse({ ...resolved.mutation, expectedRefs: refs }) };
    }
    return resolved;
  }
}
