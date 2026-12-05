import type { Change, resumeActivitySourceTypes, WorkspaceInfo } from "@relaydesk/contracts";
import type { PoolClient } from "pg";

export interface CommandPrincipal {
  userId: string;
  sessionId: string;
}

export interface CommandGrant {
  deviceId: string;
  grantId: string;
  epoch: string;
  expiresAt: string;
}

export interface CommandRequest {
  mutationId: string;
  workspaceId: string | null;
  hash: string;
  /** A transport grant whose signature and owner were verified by the API boundary. */
  grant?: CommandGrant;
}

type WithoutChangeMetadata<Value> = Value extends Change
  ? Omit<Value, "sequence" | "changedAt" | "workspaceId">
  : never;

export type ChangeDraft = WithoutChangeMetadata<Change>;
export type ResumeActivity = keyof typeof resumeActivitySourceTypes;

export interface OwnerCommandContext {
  client: PoolClient;
  ownerId: string;
  epoch: string;
  workspace: (WorkspaceInfo & { ownerId: string }) | null;
  appendChanges(workspaceId: string, changes: ChangeDraft[], activity?: ResumeActivity): Promise<Change[]>;
}

export type CommandDecision<Outcome> =
  | { terminal: true; result: Outcome; receiptWorkspaceId?: string | null }
  | { terminal: false; result: Outcome };

export type CommandRejection =
  | "AUTH_REQUIRED"
  | "NOT_FOUND"
  | "MUTATION_HASH_MISMATCH"
  | "RESYNC_REQUIRED"
  | "GRANT_EXPIRED_UNAPPLIED"
  | "EPOCH_MISMATCH"
  | "UNAVAILABLE";

export type CommandExecution<Outcome> =
  | { kind: "result" | "duplicate"; result: Outcome }
  | { kind: "rejected"; code: CommandRejection };
