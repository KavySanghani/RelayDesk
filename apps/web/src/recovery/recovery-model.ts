import type { ResumeResponse, WorkspaceProjection } from "@relaydesk/contracts";
import {
  type AdapterValues, type ContinuityController, OwnerDatabase, type OwnerFence, OwnerRepository, type RestoreOptions,
} from "@relaydesk/continuity";
import { liveQuery, type Subscription } from "dexie";
import { useEffect, useState } from "react";
import { browserOwnerAccess } from "../offline/browser-storage";

export function receiptFromWorkspace(
  projection: WorkspaceProjection, resume: ResumeResponse | null,
  local?: { status: string | null; receiptId: string | null },
): AdapterValues["actionReceipt"] | undefined {
  const workflow = projection.entities.find((row) => row.entityType === "workflow");
  if (!workflow) return undefined;
  if (resume?.manifest.receiptId) return { receiptId: resume.manifest.receiptId, status: "committed" };
  if (local?.status === "committed" && local.receiptId) return { receiptId: local.receiptId, status: "committed" };
  if (workflow.state.stage === "submitted" || local?.status === "outcome_unknown") return { receiptId: null, status: "outcome_unknown" };
  return { receiptId: null, status: "unsubmitted" };
}

export const receiptLabel = {
  unsubmitted: "No report submitted",
  committed: "Server receipt recorded",
  outcome_unknown: "Submission receipt unconfirmed",
} satisfies Record<AdapterValues["actionReceipt"]["status"], string>;

export async function verifyRecovery(
  repository: OwnerRepository, controller: ContinuityController, fence: OwnerFence, workspaceId: string,
  resume: ResumeResponse | null, options: RestoreOptions, canFinish: () => boolean,
) {
  const deviceId = await browserOwnerAccess()?.deviceId();
  if (!deviceId) throw new Error("Browser device identity unavailable.");
  const snapshot = await repository.captureRecovery(fence, workspaceId, deviceId);
  if (!canFinish()) return null;
  if (!snapshot) throw new Error("Workspace data unavailable during recovery.");
  const projection = snapshot.projection;
  const receipt = receiptFromWorkspace(projection, resume?.epoch === snapshot.epoch ? resume : null, {
    status: snapshot.localSubmission, receiptId: snapshot.manifest.receiptId,
  });
  const report = await controller.restore({
    ...options, projection, fieldSources: snapshot.fieldSources, ...(receipt && { receipt }),
    datasetAvailable: options.datasetAvailable && (!options.datasetBounds || options.datasetBounds.version === projection.workspace.datasetVersion),
  });
  if (!canFinish() || !report.fields.length) return null;
  return repository.saveRecoveryReport(fence, workspaceId, deviceId, report, snapshot.visibilityKey);
}

type LocalRecovery = {
  snapshot: Awaited<ReturnType<OwnerRepository["captureRecovery"]>>;
  report: Awaited<ReturnType<OwnerRepository["readRecoveryReport"]>>;
};

export function useLocalRecovery(fence: OwnerFence | null, workspaceId: string) {
  const { ownerId, token, generation } = fence ?? {};
  const key = `${ownerId}:${token}:${generation}:${workspaceId}`;
  const [view, setView] = useState<{ key: string; value: LocalRecovery | null }>();
  useEffect(() => {
    const owner = browserOwnerAccess();
    if (!owner || !ownerId || !token || !generation) return;
    const db = new OwnerDatabase(ownerId);
    const repository = new OwnerRepository(db);
    const access = { ownerId, token, generation };
    let disposed = false;
    let subscription: Subscription | undefined;
    void owner.deviceId().then((deviceId) => {
      if (disposed) return;
      subscription = liveQuery(async (): Promise<LocalRecovery> => {
        const [snapshot, report] = await Promise.all([
          repository.captureRecovery(access, workspaceId, deviceId),
          repository.readRecoveryReport(access, workspaceId, deviceId),
        ]);
        return { snapshot, report: snapshot?.visibilityKey === report?.visibilityKey ? report : null };
      }).subscribe({
        next(value) { if (!disposed) setView({ key, value }); },
        error() { if (!disposed) setView({ key, value: null }); },
      });
    }).catch(() => { if (!disposed) setView({ key, value: null }); });
    return () => { disposed = true; subscription?.unsubscribe(); db.close(); };
  }, [generation, key, ownerId, token, workspaceId]);
  return view?.key === key ? view.value : null;
}

export function useRecoveryProjection(fence: OwnerFence | null, workspaceId: string) {
  const { ownerId, token, generation } = fence ?? {};
  const key = `${ownerId}:${token}:${generation}:${workspaceId}`;
  const [view, setView] = useState<{ key: string; projection: WorkspaceProjection | null }>();
  useEffect(() => {
    if (!ownerId || !token || !generation) return;
    const db = new OwnerDatabase(ownerId);
    const repository = new OwnerRepository(db);
    const subscription = liveQuery(() => repository.projection({ ownerId, token, generation }, workspaceId)).subscribe({
      next(projection) { setView({ key, projection }); },
      error() { setView({ key, projection: null }); },
    });
    return () => { subscription.unsubscribe(); db.close(); };
  }, [generation, key, ownerId, token, workspaceId]);
  return view?.key === key ? view.projection : null;
}
