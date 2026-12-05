import {
  checkOwnerFence, OfflineStorageError, type OwnerDatabase, type OwnerFence,
  type SyncTransport, SyncTransportError,
} from "@relaydesk/continuity";
import { ApiRequestError, relayApi } from "../api/client";

async function request<T>(
  signal: AbortSignal,
  send: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  try {
    return await send(AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ApiRequestError)) throw error;
    if (error.status >= 200 && error.status < 300) {
      throw new SyncTransportError(503, undefined, "INVALID_SYNC_RESPONSE");
    }
    throw new SyncTransportError(error.status, error.retryAfterMs, error.code);
  }
}

export function browserSyncTransport(db: OwnerDatabase, fence: OwnerFence, sessionInstance: string) {
  const expected = { ownerId: fence.ownerId, sessionInstance };

  async function checkSession(refresh = false) {
    await db.transaction(refresh ? "rw" : "r", db.meta, async () => {
      const meta = await checkOwnerFence(db, fence);
      if (meta.sessionInstance !== sessionInstance) throw new OfflineStorageError("fenced");
      const verifiedAt = Date.now();
      if (refresh && verifiedAt - meta.verifiedAt >= 60_000) await db.meta.put({ ...meta, verifiedAt });
    });
  }

  return {
    async verifyOwner(ownerId: string, signal: AbortSignal) {
      if (ownerId !== expected.ownerId) throw new OfflineStorageError("fenced");
      const user = await request(signal, (bounded) => relayApi.session(bounded, expected));
      if (user.id !== ownerId || user.sessionInstance !== sessionInstance) {
        throw new SyncTransportError(403, undefined, "FORBIDDEN");
      }
      signal.throwIfAborted();
      await checkSession(true);
    },
    pull: (input, signal) => request(signal, (bounded) => relayApi.syncPull(input, bounded, expected)),
    push: ({ body, beforeSend }, signal) => request(signal, (bounded) => relayApi.syncPush(body, bounded, expected, async () => {
      await checkSession();
      await beforeSend();
    })),
    rebootstrap: (deviceId: string, beforeSend: () => Promise<void>, signal: AbortSignal) =>
      request(signal, (bounded) => relayApi.syncRebootstrap(deviceId, bounded, expected, async () => {
        await checkSession();
        await beforeSend();
      })),
  } satisfies SyncTransport & { rebootstrap: (deviceId: string, beforeSend: () => Promise<void>, signal: AbortSignal) => Promise<unknown> };
}
