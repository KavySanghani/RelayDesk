import { canonicalJson, checkoutDatasetSchema, evaluateWorkflowTransition, mutationSchema } from "@relaydesk/contracts";
import { type OwnerDatabase, checkOwnerFence } from "./database.js";
import { overlayPatch, rebuildTarget, shadowRecord, targetQueue, workspaceRecord } from "./overlay.js";
import { OfflineStorageError, type OutboxEntry, type OwnerFence, type OwnerMetadata, type RecoveryReview, type WorkflowBasis } from "./types.js";

function recoveryTables(db: OwnerDatabase) {
  return [db.meta, db.workspaces, db.serverEntities, db.outbox, db.receipts, db.datasets];
}

export async function reviewRecovery(db: OwnerDatabase, fence: OwnerFence, mutationId: string): Promise<RecoveryReview> {
  return db.transaction("r", recoveryTables(db), async () => {
    const metadata = await checkOwnerFence(db, fence);
    return (await reviewEntry(db, metadata, mutationId)).review;
  });
}

export async function reissueRecovered(
  db: OwnerDatabase, fence: OwnerFence, mutationId: string, reviewed: RecoveryReview,
): Promise<OutboxEntry> {
  return db.transaction("rw", [...recoveryTables(db), db.projectedEntities, db.conflicts], async () => {
    const metadata = await checkOwnerFence(db, fence);
    const { entry, review, workflowBasis } = await reviewEntry(db, metadata, mutationId);
    if (canonicalJson(reviewed) !== canonicalJson(review)) throw new OfflineStorageError("stale");
    if (!review.canReissue || !review.server || !review.workspaceRevision || !entry.seal) {
      throw new OfflineStorageError("blocked");
    }

    const replacementId = crypto.randomUUID();
    const { dependsOn: _previous, ...intent } = entry.seal.wire.mutation;
    const replacement: OutboxEntry = {
      mutationId: replacementId, workspaceId: entry.workspaceId, entityType: entry.entityType,
      entityId: entry.entityId, localSeq: entry.localSeq, status: "unsealed", baseEntity: review.server,
      mutation: mutationSchema.parse({
        ...intent, mutationId: replacementId, baseValue: review.server.state,
        baseRevision: review.server.revision, baseWorkspaceRevision: review.workspaceRevision,
      }),
      ...(workflowBasis ? { workflowBasis } : {}),
    };
    await db.outbox.delete(entry.mutationId);
    await db.outbox.add(replacement);
    const conflict = await db.conflicts.get(entry.mutationId);
    if (conflict?.kind === "candidate") await db.conflicts.delete(entry.mutationId);
    await relinkDescendants(db, metadata, entry, replacementId);
    await rebuildTarget(db, metadata, replacement);
    return replacement;
  });
}

async function reviewEntry(db: OwnerDatabase, metadata: OwnerMetadata, mutationId: string) {
  const entry = await db.outbox.get(mutationId);
  if (!entry?.recovery || entry.status !== "blocked") throw new OfflineStorageError("missing");
  const workspace = await workspaceRecord(db, metadata.generation, entry.workspaceId);
  const current = await shadowRecord(db, metadata.generation, entry);
  const server = current?.entity?.workspaceId === entry.workspaceId ? current.entity : null;
  const review: RecoveryReview = {
    mutationId, generation: metadata.generation, disposition: entry.recovery.disposition,
    base: entry.baseEntity, local: overlayPatch(entry.baseEntity, entry.mutation), server,
    workspaceRevision: workspace?.workspace.revision ?? null, canReissue: false,
  };
  let workflowBasis: WorkflowBasis | undefined;
  const intent = entry.seal?.wire.mutation;
  if (entry.recovery.disposition !== "expired-unapplied" || entry.recovery.generation === metadata.generation ||
    !intent || !metadata.replayGrant || entry.seal?.wire.epoch !== metadata.epoch ||
    !server || !workspace || workspace.workspace.status !== "active" ||
    (await targetQueue(db, entry))[0]?.mutationId !== entry.mutationId || await db.receipts.get(entry.mutationId)) {
    return { entry, review, workflowBasis };
  }
  for (const ref of intent.expectedRefs ?? []) {
    const target = await shadowRecord(db, metadata.generation, { ...ref, workspaceId: entry.workspaceId });
    if (target?.entity?.workspaceId !== entry.workspaceId || target.revision !== ref.revision) {
      return { entry, review, workflowBasis };
    }
  }

  // Verify that the original payload can be applied to the reviewed canonical
  // document and that its chart or workflow dependencies are still valid.
  const projected = overlayPatch(server, entry.mutation);
  if (projected.entityType === "operational" && projected.state.selectedChartId) {
    const chart = await shadowRecord(db, metadata.generation, {
      workspaceId: entry.workspaceId, entityType: "chart", entityId: projected.state.selectedChartId,
    });
    if (chart?.entity?.workspaceId !== entry.workspaceId) return { entry, review, workflowBasis };
  }
  if (intent.entityType === "workflow") {
    const rows = await db.serverEntities.where("[generation+workspaceId]").equals([metadata.generation, entry.workspaceId]).toArray();
    const entities = rows.flatMap(({ entity }) => entity ? [entity] : []);
    const dataset = checkoutDatasetSchema.safeParse((await db.datasets.get(workspace.workspace.datasetVersion))?.value);
    const result = evaluateWorkflowTransition({ workspace: workspace.workspace, entities },
      dataset.success ? dataset.data : null, intent.payload.stage);
    if (!result.allowed || result.reason === "unchanged" ||
      result.requiredRefs.some((ref) => !intent.expectedRefs?.some((expected) => canonicalJson(expected) === canonicalJson(ref)))) {
      return { entry, review, workflowBasis };
    }
    workflowBasis = {
      witnesses: result.requiredRefs.map((ref) => ({ ref })),
      writesContext: result.reason === "forward", reviewRequired: result.reviewRequired,
    };
  }
  review.canReissue = true;
  return { entry, review, workflowBasis };
}

function dependencies(entry: OutboxEntry): string[] {
  return [
    ...(entry.dependsOn ? [entry.dependsOn] : []),
    ...(entry.contextAfterWorkflows ?? []),
    ...(entry.workflowBasis?.witnesses.flatMap(({ after }) => after === undefined ? [] : [after]) ?? []),
  ];
}

async function relinkDescendants(db: OwnerDatabase, metadata: OwnerMetadata, entry: OutboxEntry, replacementId: string) {
  const affected = new Set([entry.mutationId, replacementId]);
  const queue = await db.outbox.where("workspaceId").equals(entry.workspaceId).sortBy("localSeq");
  const pending = new Map(queue.map((item) => [item.mutationId, item]));
  const replace = (id: string) => id === entry.mutationId ? replacementId : id;
  for (const child of queue) {
    if (child.localSeq <= entry.localSeq || !dependencies(child).some((id) => affected.has(id))) continue;
    affected.add(child.mutationId);
    if (child.seal || child.recovery || (child.status !== "blocked" && child.status !== "unsealed")) continue;
    const updated: OutboxEntry = { ...child };
    if (child.dependsOn === entry.mutationId) {
      updated.dependsOn = replacementId;
      updated.mutation = mutationSchema.parse({ ...child.mutation, dependsOn: replacementId });
    }
    if (child.contextAfterWorkflows) updated.contextAfterWorkflows = child.contextAfterWorkflows.map(replace);
    if (child.workflowBasis) updated.workflowBasis = {
      ...child.workflowBasis, witnesses: child.workflowBasis.witnesses.map((witness) =>
        witness.after ? { ...witness, after: replace(witness.after) } : witness),
    };
    const shadow = await shadowRecord(db, metadata.generation, child);
    if (shadow?.entity?.workspaceId === child.workspaceId && await dependenciesAvailable(db, pending, updated)) {
      updated.status = "unsealed";
    }
    await db.outbox.put(updated);
    pending.set(updated.mutationId, updated);
  }
}

async function dependenciesAvailable(db: OwnerDatabase, pending: ReadonlyMap<string, OutboxEntry>, entry: OutboxEntry) {
  for (const id of dependencies(entry)) {
    const dependency = pending.get(id);
    if (dependency?.status === "unsealed" || dependency?.status === "sealed") continue;
    if ((await db.receipts.get(id))?.result.outcome !== "applied") return false;
  }
  return true;
}
