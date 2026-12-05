import { canonicalEntitySchema, mutationSchema, uuidSchema } from "@relaydesk/contracts";
import { Dexie, type Table, type Transaction } from "dexie";
import type { RecoveryReportRecord } from "../adapters/report.js";
import type { LocalSubmission } from "./submission.js";
import { OfflineStorageError } from "./types.js";
import type {
  LocalConflict, LocalReceipt, OutboxEntry, OwnerFence, OwnerMetadata,
  PendingConflictResolution, ProjectedEntity, QuarantinedValue, ShadowEntity, StagedRebootstrap, SyncLeaseRecord, WorkspaceRecord,
} from "./types.js";

export type { OwnerFence, OwnerMetadata } from "./types.js";

const storageSchema = {
  meta: "&key",
  workspaces: "&[generation+id],generation",
  serverEntities: "&[generation+entityType+entityId],[generation+workspaceId]",
  projectedEntities: "&[entityType+entityId],workspaceId",
  outbox: "&mutationId,&localSeq,[workspaceId+entityType+entityId],workspaceId,status,dependsOn",
  receipts: "&mutationId,workspaceId",
  conflicts: "&mutationId,workspaceId,kind",
  datasets: "&version",
  recoveryReports: "&workspaceId",
};

export class OwnerDatabase extends Dexie {
  readonly ownerId: string;
  declare meta: Table<OwnerMetadata, "owner">;
  declare workspaces: Table<WorkspaceRecord, [string, string]>;
  declare serverEntities: Table<ShadowEntity, [string, string, string]>;
  declare projectedEntities: Table<ProjectedEntity, [string, string]>;
  declare outbox: Table<OutboxEntry, string>;
  declare receipts: Table<LocalReceipt, string>;
  declare conflicts: Table<LocalConflict, string>;
  declare conflictResolutions: Table<PendingConflictResolution, string>;
  declare datasets: Table<{ version: number; value: unknown }, number>;
  declare workspaceRecoveryReports: Table<RecoveryReportRecord, [string, string]>;
  declare quarantine: Table<QuarantinedValue, number>;
  declare syncLeases: Table<SyncLeaseRecord, "sync">;
  declare rebootstrap: Table<StagedRebootstrap, "snapshot">;
  declare submissions: Table<LocalSubmission, string>;

  constructor(ownerId: string) {
    const canonical = uuidSchema.parse(ownerId).toLowerCase();
    super(`relaydesk-owner-${canonical}`);
    this.ownerId = canonical;
    this.version(1).stores(storageSchema);
    this.version(2).stores({ ...storageSchema, quarantine: "++id,workspaceId,source" }).upgrade(quarantineUnsupported);
    this.version(3).stores({ syncLeases: "&key" });
    this.version(4).stores({
      rebootstrap: "&key",
      serverEntities: `${storageSchema.serverEntities},generation`,
    }).upgrade(quarantineUnsupported);
    this.version(5).stores({
      conflicts: `${storageSchema.conflicts},serverConflictId`,
      conflictResolutions: "&conflictId",
    });
    this.version(6).stores({
      recoveryReports: null,
      workspaceRecoveryReports: "&[workspaceId+deviceId]",
    });
    this.version(7).stores({ submissions: "&workspaceId,status" });
  }
}

async function quarantineUnsupported(transaction: Transaction): Promise<void> {
  await moveUnsupported<ShadowEntity>(transaction, "serverEntities", (row) =>
    row.entity === null || canonicalEntitySchema.safeParse(row.entity).success);
  await moveUnsupported<ProjectedEntity>(transaction, "projectedEntities", (row) =>
    canonicalEntitySchema.safeParse(row.entity).success);
  await moveUnsupported<OutboxEntry>(transaction, "outbox", (row) =>
    mutationSchema.safeParse(row.mutation).success && canonicalEntitySchema.safeParse(row.baseEntity).success);
}

async function moveUnsupported<Row extends { workspaceId: string }>(
  transaction: Transaction,
  source: QuarantinedValue["source"],
  supported: (row: Row) => boolean,
): Promise<void> {
  const table = transaction.table<Row>(source);
  const items: { key: unknown; row: Row }[] = [];
  await table.each((row, cursor) => {
    if (!supported(row)) items.push({ key: cursor.primaryKey, row });
  });
  for (const { key, row } of items) {
    await transaction.table<QuarantinedValue>("quarantine").add({ source, workspaceId: row.workspaceId, raw: row });
    await table.delete(key);
  }
}

export async function checkOwnerFence(db: OwnerDatabase, fence: OwnerFence): Promise<OwnerMetadata> {
  const metadata = await db.meta.get("owner");
  if (!metadata || db.ownerId !== fence.ownerId || metadata.ownerId !== fence.ownerId ||
      metadata.token !== fence.token || metadata.generation !== fence.generation || metadata.locked ||
      metadata.pendingServerRevocation || !uuidSchema.safeParse(metadata.sessionInstance).success) {
    throw new OfflineStorageError("fenced");
  }
  const now = Date.now();
  const trust = 24 * 60 * 60 * 1_000;
  if (!Number.isFinite(metadata.verifiedAt) || now < metadata.verifiedAt || now - metadata.verifiedAt >= trust) {
    throw new OfflineStorageError("expired");
  }
  return metadata;
}
