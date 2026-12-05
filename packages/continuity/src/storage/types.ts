import type {
  CanonicalEntity,
  CheckoutDataset,
  ConflictResolution,
  EntityType,
  Mutation,
  ServerManifest,
  SealedMutation,
  TerminalMutationOutcome,
  WorkspaceInfo,
  mutationOutcomeSchema,
} from "@relaydesk/contracts";

export interface OwnerFence {
  ownerId: string;
  token: string;
  generation: string;
}

export interface SyncLeaseFence extends OwnerFence {
  leaseId: string;
}

export interface SyncLeaseRecord extends SyncLeaseFence {
  key: "sync";
  expiresAt: number;
}

export interface OfflinePreparation {
  generation: string;
  version: string;
  datasetVersion: number;
  preparedAt: number;
}

export interface OwnerMetadata extends OwnerFence {
  key: "owner";
  sessionInstance?: string;
  verifiedAt: number;
  offlineOptIn: boolean;
  locked: boolean;
  nextSeq: number;
  lastSequence?: string;
  cursor?: string;
  epoch?: string;
  replayGrant?: string;
  pendingServerRevocation?: boolean;
  lastAckAt?: number;
  lastPullAt?: number;
  serverRetry?: { retryAt: number; code?: string };
  offlinePreparations?: Record<string, OfflinePreparation>;
}

export interface LocalSyncSummary {
  pendingCount: number;
  needsAttentionCount: number;
  lastAckAt: number | null;
  lastPullAt: number | null;
}

export interface WorkspaceRecord {
  generation: string;
  id: string;
  workspace: WorkspaceInfo;
  resumeVisibility?: ResumeVisibility;
}

export interface ResumeVisibility {
  highWater: string;
  readAt: string;
  unavailable: Partial<ServerManifest["refs"]>;
  charts: { id: string; unavailableRevision?: string }[];
  activity?: AcknowledgedRecoveryActivity;
}

export interface AcknowledgedRecoveryActivity {
  kind: NonNullable<ServerManifest["lastMeaningfulAction"]>;
  source: NonNullable<ServerManifest["lastMeaningfulActionSource"]>;
}

export interface ShadowEntity {
  generation: string;
  workspaceId: string;
  entityType: EntityType;
  entityId: string;
  revision: string;
  verifiedThrough?: string;
  entity: CanonicalEntity | null;
}

export interface ProjectedEntity {
  generation: string;
  workspaceId: string;
  entityType: EntityType;
  entityId: string;
  entity: CanonicalEntity;
  intentIds: string[];
}

export type OutboxStatus = "unsealed" | "sealed" | "blocked" | "conflict" | "failed";

type WithoutCanonicalBase<Value> = Value extends Mutation
  ? Omit<Value, "mutationId" | "operation" | "baseRevision" | "baseValue" | "baseWorkspaceRevision" | "dependsOn">
    & (Value extends { entityType: "workflow" } ? { workflowDataset?: WorkflowDataset | null } : object)
  : never;

export type EnqueueIntent = WithoutCanonicalBase<Mutation>;
export type WorkflowDataset = Pick<CheckoutDataset, "version" | "start" | "end">;
export type WorkflowReference = NonNullable<Mutation["expectedRefs"]>[number];

export interface WorkflowBasis {
  witnesses: { ref: WorkflowReference; after?: string }[];
  writesContext: boolean;
  reviewRequired: boolean;
}

export interface SealBinding {
  deviceId: string;
  epoch: string;
  replayGrant: string;
}

export interface PersistedSeal {
  wire: SealedMutation;
  canonicalBytes: string;
  hash: string;
}

export type RecoveryDisposition = "expired-unapplied" | "ambiguous" | "epoch-mismatch";

export interface RecoveryReview {
  mutationId: string;
  generation: string;
  disposition: RecoveryDisposition;
  base: CanonicalEntity;
  local: CanonicalEntity;
  server: CanonicalEntity | null;
  workspaceRevision: string | null;
  canReissue: boolean;
}

export interface StagedRebootstrap {
  key: "snapshot";
  generation: string;
  lease: SyncLeaseFence;
  epoch: string;
  highWater: string;
  nextCursor: string;
  replayGrant: string;
  missingWorkspaceRevisions: Record<string, string>;
  missingEntityRevisions: Record<string, string>;
}

export interface OutboxEntry {
  mutationId: string;
  workspaceId: string;
  entityType: EntityType;
  entityId: string;
  localSeq: number;
  status: OutboxStatus;
  mutation: Mutation;
  baseEntity: CanonicalEntity;
  dependsOn?: string;
  seal?: PersistedSeal;
  workflowBasis?: WorkflowBasis;
  contextAfterWorkflows?: string[];
  recovery?: { disposition: RecoveryDisposition; generation: string };
  heldAfterConflictId?: string;
  resolutionReviewBase?: CanonicalEntity;
}

export type MutationOutcome = ReturnType<typeof mutationOutcomeSchema.parse>;

export interface LocalReceipt {
  mutationId: string;
  workspaceId: string;
  result: TerminalMutationOutcome;
  canonical: CanonicalEntity | null;
}

export interface LocalConflict {
  mutationId: string;
  workspaceId: string;
  kind: "candidate" | "terminal";
  base: CanonicalEntity;
  local: CanonicalEntity;
  server: CanonicalEntity | null;
  serverConflictId?: string;
  heldAfterConflictId?: string;
}

export interface PendingConflictResolution {
  conflictId: string;
  request: ConflictResolution;
  stale?: true;
  rejected?: true;
}

export interface QuarantinedValue {
  id?: number;
  workspaceId: string;
  source: "serverEntities" | "projectedEntities" | "outbox";
  raw: unknown;
}

export type StorageFailure =
  | "fenced"
  | "expired"
  | "missing"
  | "archived"
  | "invalid"
  | "blocked"
  | "stale"
  | "lease"
  | "epoch";

export class OfflineStorageError extends Error {
  constructor(public readonly code: StorageFailure) {
    super(`Offline storage operation rejected (${code}).`);
    this.name = "OfflineStorageError";
  }
}
