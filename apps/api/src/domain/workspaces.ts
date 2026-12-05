import { createHash, randomUUID } from "node:crypto";
import {
  canonicalJson,
  type CanonicalEntity,
  type Change,
  completeWorkspaceProjectionSchema,
  limits,
  revisionSchema,
  semanticHashVersion,
  stateSchemaVersion,
  uuidSchema,
  type WorkspaceInfo,
  type WorkspaceProjection,
  workspaceInfoSchema,
  workspaceInputSchema,
} from "@relaydesk/contracts";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { singletonTables } from "../db/repository.js";
import { executeOwnerCommand } from "./executor.js";
import type { ChangeDraft, CommandExecution, CommandPrincipal } from "./types.js";

export const checkoutDatasetV1 = {
  version: 1,
  start: "2026-10-10T09:00:00.000Z",
  end: "2026-10-10T11:00:00.000Z",
} as const;

export const createWorkspaceSchema = workspaceInputSchema.extend({
  mutationId: uuidSchema,
  datasetVersion: z.literal(checkoutDatasetV1.version),
});

export const workspaceLifecycleSchema = z.strictObject({
  mutationId: uuidSchema,
  baseRevision: revisionSchema,
  confirmed: z.literal(true),
});

type WorkspaceApplied<Projection> = {
  outcome: "applied";
  revision: string;
  changes: Change[];
  projection: Projection;
};

export type WorkspaceCreateResult =
  | WorkspaceApplied<WorkspaceProjection>
  | { outcome: "validation_error"; code: "WORKSPACE_LIMIT" };

export type WorkspaceLifecycleResult =
  | WorkspaceApplied<WorkspaceInfo>
  | { outcome: "conflict"; code: "REVISION_CONFLICT"; revision: string };

const initialRevision = "1";
const initialCharts = [
  { kind: "errorRate", title: "Error rate", color: "indigo" },
  { kind: "requestVolume", title: "Request volume", color: "cyan" },
  { kind: "latency", title: "Latency (p95)", color: "amber" },
] as const;

function initialProjection(
  input: z.infer<typeof createWorkspaceSchema>,
  now: string,
): WorkspaceProjection {
  const workspaceId = randomUUID();
  const workspace: WorkspaceInfo = {
    id: workspaceId,
    name: input.name,
    datasetVersion: input.datasetVersion,
    status: "active",
    revision: initialRevision,
    createdAt: now,
    updatedAt: now,
  };
  const envelope = {
    entityId: workspaceId,
    workspaceId,
    schemaVersion: stateSchemaVersion,
    revision: initialRevision,
    updatedAt: now,
  } as const;
  const selectedChartId = randomUUID();
  const charts = initialCharts.map(
    ({ kind, title, color }, index) => ({
      ...envelope,
      entityType: "chart",
      entityId: index === 0 ? selectedChartId : randomUUID(),
      kind,
      titleChangedRevision: initialRevision,
      colorChangedRevision: initialRevision,
      state: { title, color, toggles: { showGrid: true, showLegend: false } },
    }) satisfies CanonicalEntity,
  );
  const entities: CanonicalEntity[] = [
    {
      ...envelope,
      entityType: "context",
      state: {
        objective: input.objective,
        rationale: input.rationale,
        observation: "",
        hypothesis: "",
        lastCompleted: null,
        nextAction: null,
        evidenceReviewed: false,
        lastEvent: { type: "workspace_created", sourceRevision: initialRevision, occurredAt: now },
      },
    },
    { ...envelope, entityType: "document", state: { body: "", format: "plain-text" } },
    ...charts,
    {
      ...envelope,
      entityType: "scenario",
      state: {
        raw: { requests: "", currentRateBps: "", rollbackRateBps: "", targetedMitigationRateBps: "" },
        labels: { rollback: "", targetedMitigation: "" },
        selectedOption: null,
        formulaVersion: 1,
        assumptions: "",
      },
    },
    { ...envelope, entityType: "workflow", state: { stage: "collect", reviewRequired: false } },
    {
      ...envelope,
      entityType: "decision",
      state: { option: null, recommendation: "", rationale: "", risks: "", reviewed: false },
    },
    {
      ...envelope,
      entityType: "operational",
      state: {
        route: "resume",
        activePanel: "charts",
        selectedChartId,
        selectedSeries: null,
        filters: { service: "all", start: checkoutDatasetV1.start, end: checkoutDatasetV1.end },
        zoom: null,
        anchor: null,
        focus: null,
        documentSelection: null,
        scrollRatio: null,
      },
    },
  ];
  return completeWorkspaceProjectionSchema.parse({ workspace, entities });
}

async function insertWorkspaceProjection(
  client: PoolClient,
  ownerId: string,
  { workspace, entities }: WorkspaceProjection,
): Promise<void> {
  await client.query(
    `INSERT INTO workspaces (id, owner_id, name, dataset_version, status, revision, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
    [workspace.id, ownerId, workspace.name, workspace.datasetVersion, workspace.status,
      workspace.revision, workspace.createdAt],
  );
  for (const entity of entities) {
    const common = [entity.workspaceId, entity.schemaVersion, entity.revision,
      JSON.stringify(entity.state), entity.updatedAt];
    if (entity.entityType === "chart") {
      await client.query(
        `INSERT INTO chart_configs (workspace_id, schema_version, revision, state, updated_at,
          id, kind, title_changed_revision, color_changed_revision)
          VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9)`,
        [...common, entity.entityId, entity.kind,
          entity.titleChangedRevision, entity.colorChangedRevision],
      );
    } else {
      await client.query(
        `INSERT INTO ${singletonTables[entity.entityType]} (workspace_id, schema_version, revision, state, updated_at)
          VALUES ($1, $2, $3, $4::jsonb, $5)`,
        common,
      );
    }
  }
}

function workspaceChange(workspace: WorkspaceInfo): ChangeDraft {
  return {
    operation: "workspace",
    entityId: workspace.id,
    revision: workspace.revision,
    projection: workspace,
  };
}

function commandHash(
  operation: "createWorkspace" | "archiveWorkspace" | "restoreWorkspace",
  workspaceId: string | null,
  input: unknown,
): string {
  return createHash("sha256")
    .update(canonicalJson({ version: semanticHashVersion, operation, workspaceId, input }), "utf8")
    .digest("hex");
}

export async function createWorkspace(
  pool: Pool,
  principal: CommandPrincipal,
  input: unknown,
): Promise<CommandExecution<WorkspaceCreateResult>> {
  const command = createWorkspaceSchema.parse(input);
  return executeOwnerCommand<WorkspaceCreateResult>(pool, principal, {
    mutationId: command.mutationId,
    workspaceId: null,
    hash: commandHash("createWorkspace", null, command),
  }, async ({ client, ownerId, appendChanges }) => {
    const result = await client.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM workspaces WHERE owner_id = $1",
      [ownerId],
    );
    const count = result.rows[0]?.count;
    if (count === undefined) throw new Error("Could not count workspaces for this owner.");
    if (count >= limits.ownedWorkspaces) {
      return { terminal: true, result: { outcome: "validation_error", code: "WORKSPACE_LIMIT" } };
    }

    const projection = initialProjection(command, new Date().toISOString());
    await insertWorkspaceProjection(client, ownerId, projection);
    const drafts: ChangeDraft[] = [
      workspaceChange(projection.workspace),
      ...projection.entities.map(
        (entity): ChangeDraft => ({
          operation: "upsert",
          entityType: entity.entityType,
          entityId: entity.entityId,
          revision: entity.revision,
          projection: entity,
        }),
      ),
    ];
    const changes = await appendChanges(projection.workspace.id, drafts, "workspace_created");
    return {
      terminal: true,
      receiptWorkspaceId: projection.workspace.id,
      result: { outcome: "applied", revision: projection.workspace.revision, projection, changes },
    };
  });
}

function changeWorkspaceStatus(
  pool: Pool,
  principal: CommandPrincipal,
  workspaceId: string,
  input: unknown,
  status: WorkspaceInfo["status"],
): Promise<CommandExecution<WorkspaceLifecycleResult>> {
  const id = uuidSchema.parse(workspaceId);
  const command = workspaceLifecycleSchema.parse(input);
  const operation = status === "archived" ? "archiveWorkspace" : "restoreWorkspace";
  return executeOwnerCommand<WorkspaceLifecycleResult>(pool, principal, {
    mutationId: command.mutationId,
    workspaceId: id,
    hash: commandHash(operation, id, command),
  }, async ({ client, ownerId, workspace, appendChanges }) => {
    if (workspace === null) throw new Error("Authorized workspace is required.");
    const { ownerId: _owner, ...prior } = workspace;
    if (prior.revision !== command.baseRevision) {
      return {
        terminal: true,
        result: { outcome: "conflict", code: "REVISION_CONFLICT", revision: prior.revision },
      };
    }
    if (prior.status === status) {
      return {
        terminal: true,
        result: { outcome: "applied", revision: prior.revision, projection: prior, changes: [] },
      };
    }

    const result = await client.query<{ revision: string; updated_at: Date }>(
      `UPDATE workspaces SET status = $3, revision = revision + 1, updated_at = clock_timestamp()
        WHERE owner_id = $1 AND id = $2 AND revision = $4
        RETURNING revision::text AS revision, updated_at`,
      [ownerId, id, status, prior.revision],
    );
    const updated = result.rows[0];
    if (result.rowCount !== 1 || !updated) throw new Error("Workspace revision changed unexpectedly.");
    const projection = workspaceInfoSchema.parse({
      ...prior,
      status,
      revision: updated.revision,
      updatedAt: updated.updated_at.toISOString(),
    });
    const changes = await appendChanges(id, [workspaceChange(projection)]);
    return { terminal: true, result: { outcome: "applied", revision: projection.revision, projection, changes } };
  });
}

export function archiveWorkspace(pool: Pool, principal: CommandPrincipal, workspaceId: string, input: unknown) {
  return changeWorkspaceStatus(pool, principal, workspaceId, input, "archived");
}

export function restoreWorkspace(pool: Pool, principal: CommandPrincipal, workspaceId: string, input: unknown) {
  return changeWorkspaceStatus(pool, principal, workspaceId, input, "active");
}
