import {
  checkoutDatasetSchema, completeWorkspaceProjectionSchema, type WorkspaceInfo, type WorkspaceProjection,
} from "@relaydesk/contracts";
import { checkOwnerFence, OwnerDatabase, type OwnerFence, OwnerRepository } from "@relaydesk/continuity";
import { ApiRequestError, relayApi } from "../api/client";
import { ensureOfflineShell, inspectOfflineShell } from "../service-worker/client";
import { browserOwnerAccess, verifyBrowserOwner } from "./browser-storage";

export async function localWorkspaceState(db: OwnerDatabase, fence: OwnerFence, workspaceId: string) {
  return db.transaction("r", [
    db.meta, db.workspaces, db.serverEntities, db.projectedEntities, db.datasets, db.outbox, db.conflicts, db.quarantine,
  ], async () => {
    const meta = await checkOwnerFence(db, fence);
    const repository = new OwnerRepository(db);
    const saved = await repository.projection(fence, workspaceId);
    const projection = saved?.workspace.status === "active" ? saved : null;
    const version = projection?.workspace.datasetVersion;
    const dataset = version === undefined ? undefined : await db.datasets.get(version);
    const matchingDataset = version !== undefined && checkoutDatasetSchema.safeParse(dataset?.value).success
      && dataset?.version === version;
    const preparation = meta.offlinePreparations?.[workspaceId];
    return {
      projection,
      complete: completeWorkspaceProjectionSchema.safeParse(projection).success,
      optedIn: meta.offlineOptIn,
      datasetVersion: matchingDataset ? version : null,
      preparation: preparation?.generation === meta.generation && preparation.datasetVersion === version
        ? preparation : undefined,
      sync: await repository.syncSummary(fence, workspaceId),
    };
  });
}

export async function prepareWorkspaceOffline(workspace: WorkspaceInfo, fence: OwnerFence, signal: AbortSignal) {
  const access = browserOwnerAccess();
  if (!access) throw new Error("This browser cannot store the workspace.");
  const verified = await verifyBrowserOwner(signal);
  if (verified.user.id !== fence.ownerId || verified.fence?.token !== fence.token ||
    verified.fence.generation !== fence.generation || workspace.status !== "active") {
    throw new Error("The active account or workspace changed.");
  }
  const shell = await ensureOfflineShell();
  if (!shell.controlled || !shell.assets || !shell.version || shell.updatePending) {
    throw new Error("The current app shell could not be prepared. Reload and try again.");
  }
  const dataset = await relayApi.dataset(workspace.datasetVersion, signal);
  signal.throwIfAborted();
  await access.setOfflineOptIn(fence, true);
  const db = new OwnerDatabase(fence.ownerId);
  try {
    await db.transaction("rw", [db.meta, db.workspaces, db.serverEntities, db.projectedEntities, db.datasets], async () => {
      const meta = await checkOwnerFence(db, fence);
      const projection = completeWorkspaceProjectionSchema.safeParse(await new OwnerRepository(db).projection(fence, workspace.id));
      if (!projection.success || projection.data.workspace.status !== "active"
        || projection.data.workspace.datasetVersion !== dataset.version || !meta.offlineOptIn) {
        throw new Error("The workspace or dataset changed during preparation.");
      }
      await db.datasets.put({ version: dataset.version, value: dataset });
      await db.meta.put({
        ...meta, offlinePreparations: {
          ...meta.offlinePreparations,
          [workspace.id]: {
            generation: meta.generation, version: shell.version as string,
            datasetVersion: dataset.version, preparedAt: Date.now(),
          },
        },
      });
    });
  } finally {
    db.close();
  }
  await navigator.storage?.persist?.().catch(() => false);
}

export function canUseLocalFallback(error: unknown, signal: AbortSignal): boolean {
  return !signal.aborted && error instanceof ApiRequestError && (error.status === 0 || error.status === 503);
}

export async function offlineIdentity() {
  const access = browserOwnerAccess();
  const fence = await access?.openOfflineOwner();
  const current = fence && await access?.activeSession();
  if (!current || !fence || current.fence.token !== fence.token || current.fence.generation !== fence.generation) return null;
  return {
    user: { id: current.ownerId, email: "", sessionInstance: current.sessionInstance },
    fence, offlineOptIn: true, offline: true as const,
  };
}

export async function preparedWorkspace(fence: OwnerFence, workspaceId: string, version: string): Promise<WorkspaceProjection | null> {
  const db = new OwnerDatabase(fence.ownerId);
  try {
    const state = await localWorkspaceState(db, fence, workspaceId);
    return state.optedIn && state.datasetVersion !== null && state.preparation?.version === version ? state.projection : null;
  } finally {
    db.close();
  }
}

export async function preparedDataset(fence: OwnerFence, workspace: WorkspaceInfo) {
  const db = new OwnerDatabase(fence.ownerId);
  try {
    return await db.transaction("r", [db.meta, db.datasets], async () => {
      const meta = await checkOwnerFence(db, fence);
      const preparation = meta.offlinePreparations?.[workspace.id];
      if (!meta.offlineOptIn || preparation?.generation !== meta.generation
        || preparation.datasetVersion !== workspace.datasetVersion) return null;
      const dataset = await db.datasets.get(workspace.datasetVersion);
      const parsed = checkoutDatasetSchema.safeParse(dataset?.value);
      return parsed.success && parsed.data.version === workspace.datasetVersion ? parsed.data : null;
    });
  } finally {
    db.close();
  }
}

export async function offlineWorkspaceList(identity: NonNullable<Awaited<ReturnType<typeof offlineIdentity>>>): Promise<WorkspaceInfo[] | null> {
  const shell = await inspectOfflineShell();
  if (!shell.controlled || !shell.assets || !shell.version) return null;
  const db = new OwnerDatabase(identity.fence.ownerId);
  try {
    const ids = await db.transaction("r", db.meta, async () =>
      Object.keys((await checkOwnerFence(db, identity.fence)).offlinePreparations ?? {}));
    const rows = await Promise.all(ids.map((id) => preparedWorkspace(identity.fence, id, shell.version ?? "")));
    return rows.flatMap((row) => row ? [row.workspace] : []);
  } finally {
    db.close();
  }
}
