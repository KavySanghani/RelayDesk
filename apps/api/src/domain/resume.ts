import {
  deriveResumeNextAction, limits, resumeActivitySourceTypes, type ResumeResponse, resumeResponseSchema, type ServerManifest,
  type WorkflowDatasetBounds,
} from "@relaydesk/contracts";
import type { Pool } from "pg";
import { withTransaction } from "../db/connection.js";
import { readWorkspace, readWorkspaceRecoveryEntities } from "../db/repository.js";
import type { CommandPrincipal } from "./types.js";

interface ResumeActivitySnapshot {
  action: NonNullable<ServerManifest["lastMeaningfulAction"]>;
  source_entity_id: string;
  source_revision: string;
  occurred_at: string;
}

interface OwnerResumeSnapshot {
  epoch: string | null;
  high_water: string | null;
  workspace_id: string | null;
  receipt_id: string | null;
  activity: ResumeActivitySnapshot | null;
  read_at: Date;
}

type ResumeRead =
  | { kind: "ok"; data: ResumeResponse }
  | { kind: "rejected"; code: "AUTH_REQUIRED" | "NOT_FOUND" | "UNAVAILABLE" | "PAYLOAD_TOO_LARGE" };

export async function readOwnerResume(
  pool: Pool,
  principal: CommandPrincipal,
  workspaceId: string,
  dataset: WorkflowDatasetBounds,
): Promise<ResumeRead> {
  return withTransaction(pool, async (client): Promise<ResumeRead> => {
    const { rows: [snapshot] } = await client.query<OwnerResumeSnapshot>(
      `SELECT counter.epoch, counter.last_seq::text AS high_water, workspace.id AS workspace_id,
         receipt.action_id AS receipt_id, clock_timestamp() AS read_at,
         CASE WHEN activity.workspace_id IS NOT NULL THEN jsonb_build_object(
           'action', activity.action, 'source_entity_id', activity.source_entity_id,
           'source_revision', activity.source_revision::text, 'occurred_at', activity.occurred_at
         ) END AS activity
       FROM auth_sessions AS session
       LEFT JOIN user_sync_counters AS counter ON counter.owner_id = session.user_id
       LEFT JOIN workspaces AS workspace ON workspace.owner_id = session.user_id AND workspace.id = $3
       LEFT JOIN action_receipts AS receipt ON receipt.owner_id = session.user_id AND receipt.workspace_id = workspace.id
       LEFT JOIN workspace_resume_activity AS activity ON activity.workspace_id = workspace.id
         AND activity.sequence <= counter.last_seq
       WHERE session.id = $1 AND session.user_id = $2
         AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()`,
      [principal.sessionId, principal.userId, workspaceId],
    );
    if (!snapshot) return { kind: "rejected", code: "AUTH_REQUIRED" };
    if (snapshot.workspace_id === null) return { kind: "rejected", code: "NOT_FOUND" };
    if (snapshot.epoch === null || snapshot.high_water === null) return { kind: "rejected", code: "UNAVAILABLE" };

    const workspace = await readWorkspace(client, snapshot.workspace_id);
    if (!workspace) return { kind: "rejected", code: "UNAVAILABLE" };
    const { ownerId: _owner, ...wireWorkspace } = workspace;
    const rows = await readWorkspaceRecoveryEntities(client, workspace.id);
    const refs: ServerManifest["refs"] = {
      context: null, document: null, workflow: null, scenario: null, decision: null, operational: null,
    };
    const chartRefs: ServerManifest["chartRefs"] = [];
    const entities: ResumeResponse["canonical"]["entities"] = [];
    for (const { entityType, entityId, revision, canonical } of rows) {
      if (entityType === "chart") chartRefs.push({ id: entityId, revision });
      else refs[entityType] = revision;
      if (canonical) entities.push(canonical);
    }
    const canonical = { workspace: wireWorkspace, entities };
    if (Buffer.byteLength(JSON.stringify(canonical)) > limits.workspaceBytes) {
      return { kind: "rejected", code: "PAYLOAD_TOO_LARGE" };
    }

    const operational = entities.find((row) => row.entityType === "operational")?.state;
    const activity = snapshot.activity;
    const activitySourceType = activity ? resumeActivitySourceTypes[activity.action] : null;
    const hasActivitySource = activitySourceType === "workspace" || rows.some(({ entityType, entityId }) =>
      entityType === activitySourceType && entityId === activity?.source_entity_id);
    const activitySource = activity && activitySourceType && hasActivitySource ? {
      entityType: activitySourceType,
      entityId: activity.source_entity_id,
      revision: activity.source_revision,
      occurredAt: new Date(activity.occurred_at).toISOString(),
    } : null;
    const manifest: ServerManifest = {
      schemaVersion: 1,
      workspaceId: workspace.id,
      source: "server",
      highWater: snapshot.high_water,
      dataset: { id: "checkout-demo", version: workspace.datasetVersion },
      refs,
      chartRefs,
      route: operational?.route ?? null,
      stage: entities.find((row) => row.entityType === "workflow")?.state.stage ?? null,
      selectedChartId: operational?.selectedChartId ?? null,
      formulaVersion: entities.find((row) => row.entityType === "scenario")?.state.formulaVersion ?? null,
      lastMeaningfulAction: activitySource && activity ? activity.action : null,
      lastMeaningfulActionSource: activitySource,
      nextAction: deriveResumeNextAction(canonical, dataset).text,
      receiptId: snapshot.receipt_id,
    };
    return {
      kind: "ok",
      data: resumeResponseSchema.parse({
        role: "owner", manifest, canonical, epoch: snapshot.epoch, readAt: snapshot.read_at.toISOString(),
      }),
    };
  }, "repeatable read");
}
