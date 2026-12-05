import { uuidSchema } from "@relaydesk/contracts";
import { Dexie, type Table } from "dexie";
import { OwnerDatabase, type OwnerFence, type OwnerMetadata } from "./database.js";

const offlineTrustMs = 24 * 60 * 60 * 1_000;

interface DeviceIdentity {
  key: "device";
  id: string;
  activeOwnerId: string | null;
  activeSessionInstance?: string | null;
  stamp: string;
}

export interface PendingRevocation {
  ownerId: string;
  sessionInstance: string | null;
  needsPurge: boolean;
  needsServerRevoke: boolean;
}

interface PendingRevocationRow extends PendingRevocation {
  key: string;
}

interface ActiveSession {
  ownerId: string;
  sessionInstance: string;
  fence: OwnerFence;
}

export type LogoutChoice = "check" | "sync-first" | "discard";
export type LogoutResult =
  | { status: "needs-choice" | "sync-first"; pendingCount: number }
  | { status: "locked"; pendingCount: number; purged: boolean; sessionInstance: string };

function revocationKey(ownerId: string, sessionInstance: string | null): string {
  return `${ownerId}/${sessionInstance ?? "unknown"}`;
}

function verifiedSessionInstance(value: unknown): string | null {
  const parsed = uuidSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

class DeviceDatabase extends Dexie {
  readonly identity: Table<DeviceIdentity, "device">;
  readonly revocations: Table<PendingRevocationRow, string>;

  constructor(name: string) {
    super(name);
    this.version(1).stores({ identity: "key", revocations: "ownerId" });
    this.version(2).stores({ sessionRevocations: "&key,ownerId" }).upgrade(async (transaction) => {
      const previous = transaction.table<Omit<PendingRevocation, "sessionInstance">, string>("revocations");
      const records = await previous.toArray();
      await transaction.table<PendingRevocationRow, string>("sessionRevocations").bulkPut(
        records.map((record) => ({
          ...record, sessionInstance: null, key: revocationKey(record.ownerId, null),
        })),
      );
      await previous.clear();
    });
    this.identity = this.table("identity");
    this.revocations = this.table("sessionRevocations");
  }

  async getIdentity(): Promise<DeviceIdentity> {
    const current = await this.identity.get("device");
    if (current) return current;
    const initial: DeviceIdentity = {
      key: "device", id: crypto.randomUUID(), activeOwnerId: null,
      activeSessionInstance: null, stamp: crypto.randomUUID(),
    };
    await this.identity.add(initial);
    return initial;
  }
}

function fenceFor(meta: OwnerMetadata): OwnerFence {
  return { ownerId: meta.ownerId, token: meta.token, generation: meta.generation };
}

function matches(meta: OwnerMetadata, fence: OwnerFence): boolean {
  return meta.ownerId === fence.ownerId
    && meta.token === fence.token
    && meta.generation === fence.generation;
}

function trusted(meta: OwnerMetadata, now: number): boolean {
  return !meta.locked && !meta.pendingServerRevocation
    && verifiedSessionInstance(meta.sessionInstance) !== null
    && now >= meta.verifiedAt && now - meta.verifiedAt <= offlineTrustMs;
}

// The device database serializes identity transitions across tabs. Access
// transactions acquire that lock before an owner database and keep it until
// the owner fence is durable. Repository operations touch only owner tables.
function useOwner<T>(ownerId: string, operation: (db: OwnerDatabase) => Promise<T>): Promise<T> {
  return Dexie.waitFor(Dexie.ignoreTransaction(async () => {
    const db = new OwnerDatabase(ownerId);
    try {
      return await operation(db);
    } finally {
      db.close();
    }
  }));
}

async function lockOwner(db: OwnerDatabase): Promise<void> {
  await db.transaction("rw", db.meta, async () => {
    const meta = await db.meta.get("owner");
    if (meta && !meta.locked) {
      await db.meta.put({ ...meta, locked: true, token: crypto.randomUUID() });
    }
  });
}

export class OwnerAccess {
  private readonly device: DeviceDatabase;

  constructor(deviceDatabaseName = "relaydesk-device") {
    this.device = new DeviceDatabase(deviceDatabaseName);
  }

  private identity(): Promise<DeviceIdentity> {
    return this.device.transaction("rw", this.device.identity, () => this.device.getIdentity());
  }

  private async recoverLogoutMarker(current: DeviceIdentity): Promise<DeviceIdentity> {
    const ownerId = current.activeOwnerId;
    if (ownerId === null) return current;
    const meta = await useOwner(ownerId, (db) => db.meta.get("owner"));
    if (!meta?.pendingServerRevocation) return current;
    await this.rememberLogout(ownerId, verifiedSessionInstance(meta.sessionInstance));
    const cleared = { ...current, activeOwnerId: null, activeSessionInstance: null, stamp: crypto.randomUUID() };
    await this.device.identity.put(cleared);
    return cleared;
  }

  private async rememberLogout(ownerId: string, sessionInstance: string | null): Promise<void> {
    const key = revocationKey(ownerId, sessionInstance);
    if (!await this.device.revocations.get(key)) {
      await this.device.revocations.put({
        key, ownerId, sessionInstance, needsPurge: true, needsServerRevoke: true,
      });
    }
  }

  private async isLogoutBlocked(ownerId: string, sessionInstance: string): Promise<boolean> {
    const records = await this.device.revocations.where("ownerId").equals(ownerId).toArray();
    return records.some((record) => record.needsPurge
      || (record.sessionInstance === sessionInstance && record.needsServerRevoke));
  }

  async deviceId(): Promise<string> {
    return (await this.identity()).id;
  }

  async verificationStamp(): Promise<string> {
    return (await this.identity()).stamp;
  }

  /** Invoke after a new authenticated owner response. Reviewer data stays in memory. */
  async verifyOwner(
    identity: { ownerId: string; role: "owner" | "reviewer"; sessionInstance: string },
    expectedStamp?: string,
    now = Date.now(),
  ): Promise<OwnerFence | null> {
    if (identity.role !== "owner") return null;
    const ownerId = uuidSchema.parse(identity.ownerId);
    const sessionInstance = uuidSchema.parse(identity.sessionInstance);
    return this.device.transaction("rw", this.device.identity, this.device.revocations, async () => {
      const current = await this.recoverLogoutMarker(await this.device.getIdentity());
      if ((expectedStamp !== undefined && current.stamp !== expectedStamp)
        || await this.isLogoutBlocked(ownerId, sessionInstance)) {
        return null;
      }

      const ownerChanged = current.activeOwnerId !== ownerId;
      const changed = ownerChanged || current.activeSessionInstance !== sessionInstance;
      if (ownerChanged && current.activeOwnerId !== null) {
        await useOwner(current.activeOwnerId, lockOwner);
      }

      const fence = await useOwner(ownerId, (db) => db.transaction("rw", db.meta, async () => {
        const prior = await db.meta.get("owner");
        if (prior && prior.ownerId !== ownerId) throw new Error("Invalid owner storage metadata.");
        if (prior?.pendingServerRevocation) {
          return { blockedSession: verifiedSessionInstance(prior.sessionInstance) };
        }
        const meta: OwnerMetadata = {
          ...prior,
          key: "owner",
          ownerId,
          token: !changed && prior?.sessionInstance === sessionInstance && !prior.locked
            ? prior.token : crypto.randomUUID(),
          generation: prior?.generation ?? crypto.randomUUID(),
          sessionInstance,
          nextSeq: prior?.nextSeq ?? 1,
          verifiedAt: now,
          offlineOptIn: prior?.offlineOptIn ?? false,
          locked: false,
        };
        await db.meta.put(meta);
        return fenceFor(meta);
      }));

      if ("blockedSession" in fence) {
        await this.rememberLogout(ownerId, fence.blockedSession);
        return null;
      }
      if (changed) {
        await this.device.identity.put({
          ...current, activeOwnerId: ownerId, activeSessionInstance: sessionInstance, stamp: crypto.randomUUID(),
        });
      }
      return fence;
    });
  }

  async activeFence(): Promise<OwnerFence | null> {
    return (await this.activeSession())?.fence ?? null;
  }

  async activeSession(): Promise<ActiveSession | null> {
    return this.device.transaction("rw", this.device.identity, async () => {
      const { activeOwnerId, activeSessionInstance } = await this.device.getIdentity();
      const sessionInstance = verifiedSessionInstance(activeSessionInstance);
      if (activeOwnerId === null || sessionInstance === null) return null;
      return useOwner(activeOwnerId, async (db) => {
        const meta = await db.meta.get("owner");
        return meta && !meta.locked && !meta.pendingServerRevocation && meta.ownerId === activeOwnerId
          && meta.sessionInstance === sessionInstance
          ? { ownerId: activeOwnerId, sessionInstance, fence: fenceFor(meta) }
          : null;
      });
    });
  }

  async lockActiveOwner(expectedStamp?: string): Promise<void> {
    await this.device.transaction("rw", this.device.identity, async () => {
      const current = await this.device.getIdentity();
      if (expectedStamp !== undefined && current.stamp !== expectedStamp) return;
      if (current.activeOwnerId === null) return;
      await useOwner(current.activeOwnerId, lockOwner);
      await this.device.identity.put({ ...current, stamp: crypto.randomUUID() });
    });
  }

  async lockSession(fence: OwnerFence, sessionInstance: string): Promise<void> {
    await this.device.transaction("rw", this.device.identity, async () => {
      const current = await this.device.getIdentity();
      if (current.activeOwnerId !== fence.ownerId || current.activeSessionInstance !== sessionInstance) return;
      const locked = await useOwner(fence.ownerId, (db) => db.transaction("rw", db.meta, async () => {
        const meta = await db.meta.get("owner");
        if (!meta || !matches(meta, fence) || meta.sessionInstance !== sessionInstance) return false;
        await db.meta.put({ ...meta, locked: true, token: crypto.randomUUID() });
        return true;
      }));
      if (locked) await this.device.identity.put({ ...current, stamp: crypto.randomUUID() });
    });
  }

  async openOfflineOwner(now = Date.now()): Promise<OwnerFence | null> {
    return this.device.transaction("rw", this.device.identity, this.device.revocations, async () => {
      const current = await this.device.getIdentity();
      const ownerId = current.activeOwnerId;
      const sessionInstance = verifiedSessionInstance(current.activeSessionInstance);
      if (ownerId === null || sessionInstance === null
        || await this.isLogoutBlocked(ownerId, sessionInstance)) return null;
      return useOwner(ownerId, (db) => db.transaction("rw", db.meta, async () => {
        const meta = await db.meta.get("owner");
        if (!meta || meta.ownerId !== ownerId || meta.sessionInstance !== sessionInstance || meta.locked) return null;
        if (!trusted(meta, now)) {
          await db.meta.put({ ...meta, locked: true, token: crypto.randomUUID() });
          return null;
        }
        return meta.offlineOptIn ? fenceFor(meta) : null;
      }));
    });
  }

  async setOfflineOptIn(fence: OwnerFence, offlineOptIn: boolean, now = Date.now()): Promise<void> {
    await this.device.transaction("rw", this.device.identity, this.device.revocations, async () => {
      const current = await this.device.getIdentity();
      const sessionInstance = verifiedSessionInstance(current.activeSessionInstance);
      if (current.activeOwnerId !== fence.ownerId || sessionInstance === null
        || await this.isLogoutBlocked(fence.ownerId, sessionInstance)) {
        throw new Error("Owner access changed.");
      }
      await useOwner(fence.ownerId, (db) => db.transaction("rw", db.meta, async () => {
        const meta = await db.meta.get("owner");
        if (!meta || !matches(meta, fence) || !trusted(meta, now) || meta.sessionInstance !== sessionInstance) {
          throw new Error("Owner access changed.");
        }
        const token = meta.offlineOptIn && !offlineOptIn ? crypto.randomUUID() : meta.token;
        await db.meta.put({ ...meta, offlineOptIn, token });
      }));
    });
  }

  async offlineOptIn(fence: OwnerFence, now = Date.now()): Promise<boolean> {
    return this.device.transaction("rw", this.device.identity, async () => {
      const current = await this.device.getIdentity();
      if (current.activeOwnerId !== fence.ownerId) return false;
      return useOwner(fence.ownerId, async (db) => {
        const meta = await db.meta.get("owner");
        return Boolean(meta && matches(meta, fence) && trusted(meta, now) && meta.offlineOptIn);
      });
    });
  }

  async beginLogout(fence: OwnerFence, choice: LogoutChoice): Promise<LogoutResult> {
    const decision = await this.device.transaction("rw", this.device.identity, this.device.revocations, async () => {
      const current = await this.device.getIdentity();
      const sessionInstance = verifiedSessionInstance(current.activeSessionInstance);
      if (current.activeOwnerId !== fence.ownerId || sessionInstance === null) {
        throw new Error("Owner access changed.");
      }
      const result = await useOwner(fence.ownerId, (db) => db.transaction("rw", [db.meta, db.outbox, db.conflictResolutions, db.submissions], async () => {
        const meta = await db.meta.get("owner");
        if (!meta || !matches(meta, fence) || meta.locked || meta.sessionInstance !== sessionInstance) {
          throw new Error("Owner access changed.");
        }
        const pendingCount = (await db.outbox.count()) + (await db.conflictResolutions.count())
          + (await db.submissions.where("status").equals("outcome_unknown").count());
        if (pendingCount > 0 && choice !== "discard") {
          return { status: choice === "sync-first" ? "sync-first" : "needs-choice", pendingCount } as const;
        }
        await db.meta.put({ ...meta, locked: true, token: crypto.randomUUID(), pendingServerRevocation: true });
        return { status: "locked", pendingCount, sessionInstance } as const;
      }));
      if (result.status === "locked") {
        await this.rememberLogout(fence.ownerId, sessionInstance);
        await this.device.identity.put({
          ...current, activeOwnerId: null, activeSessionInstance: null, stamp: crypto.randomUUID(),
        });
      }
      return result;
    });
    if (decision.status !== "locked") return decision;
    const purged = await this.retryPurge(fence.ownerId, decision.sessionInstance);
    return { ...decision, purged };
  }

  async pendingRevocations(): Promise<PendingRevocation[]> {
    return this.device.transaction("rw", this.device.identity, this.device.revocations, async () => {
      await this.recoverLogoutMarker(await this.device.getIdentity());
      return (await this.device.revocations.toArray()).map(({ key: _key, ...record }) => record);
    });
  }

  async retryPurge(ownerId: string, sessionInstance: string | null): Promise<boolean> {
    const id = uuidSchema.parse(ownerId);
    const session = sessionInstance === null ? null : uuidSchema.parse(sessionInstance);
    const key = revocationKey(id, session);
    return this.device.transaction("rw", this.device.identity, this.device.revocations, async () => {
      const pending = await this.device.revocations.get(key);
      if (!pending?.needsPurge) return true;
      try {
        const purged = await useOwner(id, async (db) => {
          const meta = await db.meta.get("owner");
          if (meta && (!meta.locked || verifiedSessionInstance(meta.sessionInstance) !== session)) {
            return false;
          }
          await db.delete();
          return true;
        });
        if (!purged) return false;
      } catch {
        return false;
      }
      if (pending.needsServerRevoke) {
        await this.device.revocations.put({ ...pending, needsPurge: false });
      } else {
        await this.device.revocations.delete(key);
      }
      return true;
    });
  }

  async completeServerRevocation(ownerId: string, sessionInstance: string): Promise<void> {
    const id = uuidSchema.parse(ownerId);
    const key = revocationKey(id, uuidSchema.parse(sessionInstance));
    await this.device.transaction("rw", this.device.revocations, async () => {
      const pending = await this.device.revocations.get(key);
      if (!pending) return;
      if (pending.needsPurge) {
        await this.device.revocations.put({ ...pending, needsServerRevoke: false });
      } else {
        await this.device.revocations.delete(key);
      }
    });
  }

  close(): void {
    this.device.close();
  }
}
