import { createHash } from "node:crypto";
import {
  type ActionReceipt,
  type ActionSubmission,
  actionReceiptSchema,
  evaluateSubmission,
  matchesSubmissionRevisions,
  serializeActionHashInput,
  submittedReportSchema,
} from "@relaydesk/contracts";
import type { Pool } from "pg";
import { readWorkspaceEntities, updateCanonicalEntity } from "../db/repository.js";
import { executeReceiptBackedWorkspaceCommand } from "./executor.js";
import { lockWorkspaceEntities } from "./patches.js";
import type { CommandPrincipal } from "./types.js";
import { checkoutDatasetV1 } from "./workspaces.js";

interface StoredReport {
  owner_id: string;
  workspace_id: string;
  committed_at: Date;
  report: unknown;
}

interface StoredAction extends StoredReport {
  action_id: string;
  request_hash: string;
  expected_refs: unknown;
}

function decodeReport(row: StoredReport) {
  return {
    workspaceId: row.workspace_id,
    authorId: row.owner_id,
    committedAt: row.committed_at.toISOString(),
    report: row.report,
  };
}

function decodeReceipt(row: StoredAction): ActionReceipt {
  return actionReceiptSchema.parse({
    ...decodeReport(row), actionId: row.action_id, expectedRefs: row.expected_refs,
  });
}

type SubmissionOutcome =
  | { receipt: ActionReceipt }
  | { code: "ACTION_CONFLICT"; reportWorkspaceId: string }
  | { code: "EPOCH_MISMATCH" | "REVISION_CONFLICT" | "DEPENDENCY_BLOCKED" };

export async function submitReport(pool: Pool, principal: CommandPrincipal, input: ActionSubmission) {
  const hash = createHash("sha256").update(serializeActionHashInput(input), "utf8").digest("hex");
  return executeReceiptBackedWorkspaceCommand<SubmissionOutcome>(pool, principal, input.workspaceId, async (scope) => {
    const { client, ownerId, workspace, epoch } = scope;
    const existing = await client.query<StoredAction>(
      `SELECT owner_id, action_id, workspace_id, request_hash, expected_refs, report, committed_at
       FROM action_receipts WHERE owner_id = $1 AND (action_id = $2 OR workspace_id = $3)`,
      [ownerId, input.actionId, input.workspaceId],
    );
    const byAction = existing.rows.find((row) => row.action_id === input.actionId);
    const byWorkspace = existing.rows.find((row) => row.workspace_id === input.workspaceId);
    // A matching old seal can retrieve its existing receipt even after epoch rotation.
    if (byAction && byAction.workspace_id === input.workspaceId && byAction.request_hash === hash) {
      return { receipt: decodeReceipt(byAction) };
    }
    const conflictingReport = byWorkspace ?? byAction;
    if (conflictingReport) {
      return { code: "ACTION_CONFLICT", reportWorkspaceId: conflictingReport.workspace_id };
    }
    if (input.epoch !== epoch) return { code: "EPOCH_MISMATCH" };
    if (workspace.status !== "active") return { code: "DEPENDENCY_BLOCKED" };

    await lockWorkspaceEntities(client, workspace.id);
    const entities = await readWorkspaceEntities(client, workspace.id);
    const workflow = entities.find((row) => row.entityType === "workflow");
    const { ownerId: _owner, ...wireWorkspace } = workspace;
    const availability = evaluateSubmission({ workspace: wireWorkspace, entities }, checkoutDatasetV1);
    if (!matchesSubmissionRevisions(availability.expectedRefs, input.expectedRefs)) {
      return { code: "REVISION_CONFLICT" };
    }
    if (!workflow || !availability.ready) return { code: "DEPENDENCY_BLOCKED" };
    const conflicts = await client.query(
      `SELECT 1 FROM sync_conflicts WHERE owner_id = $1 AND workspace_id = $2 AND status = 'open' LIMIT 1`,
      [ownerId, workspace.id],
    );
    if (conflicts.rowCount !== 0) return { code: "DEPENDENCY_BLOCKED" };

    const inserted = await client.query<StoredAction>(
      `INSERT INTO action_receipts
         (owner_id, action_id, workspace_id, epoch, request_hash, expected_refs, report, committed_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, clock_timestamp())
       RETURNING owner_id, action_id, workspace_id, request_hash, expected_refs, report, committed_at`,
      [ownerId, input.actionId, workspace.id, epoch, hash, JSON.stringify(input.expectedRefs),
        JSON.stringify(availability.report)],
    );
    const row = inserted.rows[0];
    if (!row) throw new Error("Submission did not allocate its action receipt.");
    const receipt = decodeReceipt(row);
    const submitted = await updateCanonicalEntity(client, {
      ...workflow,
      state: { stage: "submitted", reviewRequired: false },
      revision: String(BigInt(workflow.revision) + 1n),
      updatedAt: receipt.committedAt,
    }, workflow.revision);
    await scope.appendChanges(workspace.id, [
      { operation: "upsert", entityType: "workflow", entityId: submitted.entityId,
        revision: submitted.revision, projection: submitted },
      { operation: "actionCommitted", actionId: receipt.actionId, entityId: receipt.actionId,
        revision: submitted.revision },
    ], "report_submitted");
    return { receipt };
  });
}

export async function getActionReceipt(
  pool: Pool, { userId, sessionId }: CommandPrincipal, workspaceId: string, actionId: string,
) {
  const result = await pool.query<StoredAction | { action_id: null }>(
    `SELECT receipt.owner_id, receipt.workspace_id, receipt.action_id, receipt.request_hash,
       receipt.expected_refs, receipt.report, receipt.committed_at
     FROM auth_sessions AS session
     LEFT JOIN action_receipts AS receipt
       ON receipt.owner_id = session.user_id AND receipt.workspace_id = $3 AND receipt.action_id = $4
     WHERE session.id = $1 AND session.user_id = $2
       AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()`,
    [sessionId, userId, workspaceId, actionId],
  );
  const row = result.rows[0];
  if (!row) return { code: "AUTH_REQUIRED" } as const;
  if (row.action_id === null) return { code: "NOT_FOUND" } as const;
  return { receipt: decodeReceipt(row) };
}

export async function getSubmittedReport(
  pool: Pool, { userId, sessionId }: CommandPrincipal, workspaceId: string,
) {
  const result = await pool.query<StoredReport | { workspace_id: null }>(
    `SELECT receipt.owner_id, receipt.workspace_id, receipt.report, receipt.committed_at
     FROM auth_sessions AS session
     LEFT JOIN action_receipts AS receipt ON receipt.workspace_id = $3 AND (
       receipt.owner_id = session.user_id OR EXISTS (
         SELECT 1 FROM workspace_members AS member
         WHERE member.workspace_id = receipt.workspace_id AND member.reviewer_id = session.user_id
       )
     )
     WHERE session.id = $1 AND session.user_id = $2
       AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()`,
    [sessionId, userId, workspaceId],
  );
  const row = result.rows[0];
  if (!row) return { code: "AUTH_REQUIRED" } as const;
  if (row.workspace_id === null) return { code: "NOT_FOUND" } as const;
  return { report: submittedReportSchema.parse(decodeReport(row)) };
}
