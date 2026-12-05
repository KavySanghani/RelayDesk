import {
  type ActionReceipt, type ActionSubmission, actionSubmissionSchema, canonicalJson, completeWorkspaceProjectionSchema,
  evaluateSubmission, type WorkflowDatasetBounds, type WorkspaceProjection,
} from "@relaydesk/contracts";
import { checkOwnerFence, type OwnerDatabase } from "./database.js";
import { OwnerRepository } from "./repository.js";
import { OfflineStorageError, type OwnerFence } from "./types.js";

export interface LocalSubmission {
  workspaceId: string;
  request: ActionSubmission;
  serializedBody: string;
  status: "outcome_unknown" | "committed" | "needs_review";
  receipt?: Pick<ActionReceipt, "actionId" | "committedAt">;
}

function checked(row: LocalSubmission | undefined): LocalSubmission | null {
  if (!row) return null;
  const request = actionSubmissionSchema.parse(row.request);
  if (row.workspaceId !== request.workspaceId || row.serializedBody !== canonicalJson(request)) {
    throw new OfflineStorageError("invalid");
  }
  return row;
}

export async function readSubmission(db: OwnerDatabase, fence: OwnerFence, workspaceId: string) {
  return db.transaction("r", [db.meta, db.submissions], async () => {
    await checkOwnerFence(db, fence);
    return checked(await db.submissions.get(workspaceId));
  });
}

export async function sealSubmission(
  db: OwnerDatabase, fence: OwnerFence, reviewed: WorkspaceProjection, dataset: WorkflowDatasetBounds,
): Promise<LocalSubmission> {
  const repository = new OwnerRepository(db);
  const workspaceId = reviewed.workspace.id;
  const actionId = crypto.randomUUID();
  return db.transaction("rw", [
    db.meta, db.workspaces, db.serverEntities, db.projectedEntities, db.outbox, db.conflicts, db.quarantine, db.submissions,
  ], async () => {
    const metadata = await checkOwnerFence(db, fence);
    if (!metadata.epoch) throw new OfflineStorageError("epoch");
    const prepared = completeWorkspaceProjectionSchema.safeParse(await repository.projection(fence, workspaceId));
    const latest = prepared.success ? prepared.data : null;
    if (!latest || latest.workspace.status !== "active" || latest.workspace.revision !== reviewed.workspace.revision) {
      throw new OfflineStorageError("stale");
    }
    const { pendingCount, needsAttentionCount } = await repository.syncSummary(fence, workspaceId);
    if (pendingCount !== 0 || needsAttentionCount !== 0) throw new OfflineStorageError("blocked");
    const readiness = evaluateSubmission(latest, dataset);
    if (!readiness.ready) throw new OfflineStorageError("invalid");
    const reviewedRows = new Map(reviewed.entities.map((row) => [`${row.entityType}:${row.entityId}`, row]));
    if (latest.entities.some((row) => {
      const rendered = reviewedRows.get(`${row.entityType}:${row.entityId}`);
      return !rendered || row.revision !== rendered.revision || canonicalJson(row.state) !== canonicalJson(rendered.state);
    })) throw new OfflineStorageError("stale");

    const existing = checked(await db.submissions.get(workspaceId));
    if (existing?.status === "outcome_unknown" || existing?.status === "committed") throw new OfflineStorageError("blocked");
    const expectedRefs = readiness.expectedRefs;
    const request = actionSubmissionSchema.parse({ actionId, workspaceId, epoch: metadata.epoch, confirmed: true, expectedRefs });
    if (existing && existing.request.epoch === request.epoch && canonicalJson(existing.request.expectedRefs) === canonicalJson(expectedRefs)) {
      const rearmed = { ...existing, status: "outcome_unknown" as const };
      await db.submissions.put(rearmed);
      return rearmed;
    }
    const entry: LocalSubmission = { workspaceId, request, serializedBody: canonicalJson(request), status: "outcome_unknown" };
    await db.submissions.put(entry);
    return entry;
  });
}

export async function verifySubmissionSend(
  db: OwnerDatabase, fence: OwnerFence, submission: LocalSubmission, explicitReplay = false,
): Promise<void> {
  await db.transaction("r", [db.meta, db.submissions, db.outbox, db.conflicts, db.quarantine], async () => {
    const metadata = await checkOwnerFence(db, fence);
    const current = checked(await db.submissions.get(submission.workspaceId));
    if (current?.serializedBody !== submission.serializedBody || current.status === "committed") throw new OfflineStorageError("stale");
    // A deliberate exact replay can retrieve an old receipt. The server rejects an unseen old-epoch seal.
    if (!explicitReplay && metadata.epoch !== current.request.epoch) throw new OfflineStorageError("epoch");
    const { pendingCount, needsAttentionCount } = await new OwnerRepository(db).syncSummary(fence, submission.workspaceId);
    if (pendingCount !== 0 || needsAttentionCount !== 0) throw new OfflineStorageError("blocked");
  });
}

export async function recordSubmissionResult(
  db: OwnerDatabase, fence: OwnerFence, submission: LocalSubmission, receipt: ActionReceipt | null,
): Promise<void> {
  await db.transaction("rw", [db.meta, db.submissions], async () => {
    await checkOwnerFence(db, fence);
    const current = checked(await db.submissions.get(submission.workspaceId));
    if (current?.serializedBody !== submission.serializedBody || current.status === "committed") return;
    if (!receipt) {
      await db.submissions.put({ ...current, status: "needs_review" });
      return;
    }
    if (receipt.authorId !== fence.ownerId || receipt.workspaceId !== current.workspaceId || receipt.actionId !== current.request.actionId
      || canonicalJson(receipt.expectedRefs) !== canonicalJson(current.request.expectedRefs)) throw new OfflineStorageError("invalid");
    await db.submissions.put({ ...current, status: "committed", receipt: { actionId: receipt.actionId, committedAt: receipt.committedAt } });
  });
}
