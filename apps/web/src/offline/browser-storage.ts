import type { ResumeResponse, WorkspaceInfo, WorkspaceProjection } from "@relaydesk/contracts";
import {
  checkOwnerFence, OfflineStorageError, OwnerAccess, OwnerDatabase, type OwnerFence, OwnerRepository,
} from "@relaydesk/continuity";
import { liveQuery } from "dexie";
import { useEffect, useState } from "react";
import { ApiRequestError, relayApi } from "../api/client";

let instance: OwnerAccess | undefined;

export function browserOwnerAccess(): OwnerAccess | null {
  if (typeof indexedDB === "undefined") return null;
  instance ??= new OwnerAccess();
  return instance;
}

export class LocalSignOutPending extends Error {
  constructor() {
    super("Sign-out is pending for this device.");
  }
}

function offline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export async function finishBrowserSignOut(
  access: OwnerAccess,
  identity: { ownerId: string; sessionInstance: string },
  signal: AbortSignal,
): Promise<void> {
  if (offline() || signal.aborted) return;
  try {
    await relayApi.logout(signal, identity);
    await access.completeServerRevocation(identity.ownerId, identity.sessionInstance);
  } catch {
    // A transport failure or a different cookie account leaves this record pending.
  }
}

export async function reconcilePendingSignOut(signal: AbortSignal): Promise<boolean> {
  const access = browserOwnerAccess();
  if (access === null) return false;

  const pending = await access.pendingRevocations();
  for (const record of pending) {
    if (record.needsPurge) await access.retryPurge(record.ownerId, record.sessionInstance);
  }
  if (!offline() && pending.some((record) => record.sessionInstance !== null && record.needsServerRevoke)) {
    try {
      const current = await relayApi.session(signal);
      if (pending.some((record) => record.ownerId === current.id
        && record.sessionInstance === current.sessionInstance && record.needsServerRevoke)) {
        await finishBrowserSignOut(access, { ownerId: current.id, sessionInstance: current.sessionInstance }, signal);
      }
    } catch {
      // An unauthenticated or unavailable API cannot confirm revocation of an old cookie.
    }
  }
  return (await access.pendingRevocations()).length > 0;
}

export async function verifyBrowserOwner(signal: AbortSignal) {
  const access = browserOwnerAccess();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const stamp = await access?.verificationStamp();
    let user: Awaited<ReturnType<typeof relayApi.session>>;
    try {
      user = await relayApi.session(signal);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401 && stamp !== undefined) {
        await access?.lockActiveOwner(stamp).catch(() => undefined);
      }
      throw error;
    }
    if (access === null || stamp === undefined) return { user, fence: null, offlineOptIn: false };

    const pending = (await access.pendingRevocations()).filter((row) => row.ownerId === user.id);
    for (const record of pending) {
      if (record.needsPurge && !await access.retryPurge(user.id, record.sessionInstance)) {
        throw new LocalSignOutPending();
      }
      if (record.sessionInstance === user.sessionInstance && record.needsServerRevoke) {
        await finishBrowserSignOut(access, { ownerId: user.id, sessionInstance: user.sessionInstance }, signal);
        throw new LocalSignOutPending();
      }
    }

    const fence = await access.verifyOwner({
      ownerId: user.id, role: "owner", sessionInstance: user.sessionInstance,
    }, stamp);
    if (fence) {
      const offlineOptIn = await access.offlineOptIn(fence).catch(() => false);
      return { user, fence, offlineOptIn };
    }
  }
  throw new Error("The active browser account changed while its session was verified.");
}

export async function checkReviewerSignOut(identity: { ownerId: string; sessionInstance: string }, signal: AbortSignal) {
  const access = browserOwnerAccess();
  if (!access) return;
  const pending = (await access.pendingRevocations()).find((record) => record.ownerId === identity.ownerId
    && (record.needsPurge || (record.sessionInstance === identity.sessionInstance && record.needsServerRevoke)));
  if (!pending) return;
  if (pending.sessionInstance === identity.sessionInstance && pending.needsServerRevoke) {
    await finishBrowserSignOut(access, identity, signal);
  }
  throw new LocalSignOutPending();
}

export async function withBrowserOwner<Result>(
  signal: AbortSignal,
  request: (owner: Awaited<ReturnType<typeof verifyBrowserOwner>>) => Promise<Result>,
): Promise<Result> {
  const owner = await verifyBrowserOwner(signal);
  try {
    return await request(owner);
  } catch (error) {
    if (owner.fence && error instanceof ApiRequestError && [401, 403].includes(error.status)) {
      await browserOwnerAccess()?.lockSession(owner.fence, owner.user.sessionInstance);
    }
    throw error;
  }
}

export async function storeAuthorizedWorkspace(
  fence: OwnerFence | null,
  projection: WorkspaceProjection,
  resume?: ResumeResponse,
): Promise<{ stored: boolean; recoverable: string | null; projection: WorkspaceProjection | null; epochMismatch?: boolean }> {
  if (fence === null) return { stored: false, recoverable: null, projection: null };
  const database = new OwnerDatabase(fence.ownerId);
  const repository = new OwnerRepository(database);
  try {
    if (resume) await repository.bootstrapResume(fence, resume);
    else await repository.bootstrap(fence, projection);
    const quarantined = await repository.quarantined(fence, projection.workspace.id);
    return {
      stored: true, recoverable: quarantined.length ? JSON.stringify(quarantined, null, 2) : null,
      projection: await repository.projection(fence, projection.workspace.id),
    };
  } catch (error) {
    if (error instanceof OfflineStorageError && error.code === "epoch") {
      const cached = await repository.projection(fence, projection.workspace.id).catch(() => null);
      return { stored: cached !== null, recoverable: null, projection: cached, epochMismatch: true };
    }
    return { stored: false, recoverable: null, projection: null };
  } finally {
    database.close();
  }
}

export function useOwnerFenceActive(fence: OwnerFence | null): boolean {
  const [invalidated, setInvalidated] = useState<string | null>(null);
  useEffect(() => {
    if (!fence) return;
    const db = new OwnerDatabase(fence.ownerId);
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const subscription = liveQuery(() => db.meta.get("owner")).subscribe({
      next(meta) {
        clearTimeout(expiry);
        const remaining = meta ? meta.verifiedAt + 24 * 60 * 60 * 1000 - Date.now() : 0;
        if (!meta?.sessionInstance || meta.locked
          || meta.token !== fence.token || meta.generation !== fence.generation
          || !Number.isFinite(remaining) || remaining <= 0 || meta.verifiedAt > Date.now()) {
          setInvalidated(fence.token);
        } else {
          setInvalidated((value) => value === fence.token ? null : value);
          expiry = setTimeout(() => setInvalidated(fence.token), remaining);
        }
      },
      error() {
        setInvalidated(fence.token);
      },
    });
    return () => {
      clearTimeout(expiry);
      subscription.unsubscribe();
      db.close();
    };
  }, [fence]);
  return !fence || invalidated !== fence.token;
}

export async function matchesActiveBrowserOwner(fence: OwnerFence | null): Promise<boolean> {
  if (fence === null) return true;
  const active = await browserOwnerAccess()?.activeFence().catch(() => null);
  return active?.ownerId === fence.ownerId && active.token === fence.token
    && active.generation === fence.generation;
}

export function useWorkspaceEnvelope(initial: WorkspaceInfo, fence: OwnerFence | null): WorkspaceInfo {
  const [pulled, setPulled] = useState<{ token: string; workspace: WorkspaceInfo }>();
  const ownerId = fence?.ownerId;
  const token = fence?.token;
  const generation = fence?.generation;
  const id = initial.id;
  useEffect(() => {
    if (!ownerId || !token || !generation) return;
    const db = new OwnerDatabase(ownerId);
    const subscription = liveQuery(() => db.transaction("r", [db.meta, db.workspaces], async () => {
      await checkOwnerFence(db, { ownerId, token, generation });
      return (await db.workspaces.get([generation, id]))?.workspace;
    })).subscribe({
      next: (workspace) => setPulled(workspace && { token, workspace }),
      error: () => setPulled(undefined),
    });
    return () => { subscription.unsubscribe(); db.close(); };
  }, [ownerId, token, generation, id]);
  return pulled && pulled.token === token && pulled.workspace.id === id
    && BigInt(pulled.workspace.revision) >= BigInt(initial.revision) ? pulled.workspace : initial;
}
