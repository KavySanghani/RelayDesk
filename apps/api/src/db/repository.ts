import {
  type CanonicalEntity,
  canonicalEntitySchema,
  type EntityType,
  entityTypeSchema,
  limits,
  referencesWorkspaceChart,
  revisionSchema,
  stateSchemaVersion,
  uuidSchema,
  type WorkspaceInfo,
  workspaceInfoSchema,
} from "@relaydesk/contracts";
import type { PoolClient } from "pg";

type DatabaseQuery = Pick<PoolClient, "query">;
type StoredWorkspace = WorkspaceInfo & { ownerId: string };

export const singletonTables = {
  context: "contexts",
  document: "documents",
  scenario: "scenarios",
  workflow: "workflow_states",
  decision: "decision_drafts",
  operational: "operational_states",
} as const satisfies Record<Exclude<EntityType, "chart">, string>;

interface WorkspaceRow {
  id: string;
  owner_id: string;
  name: string;
  dataset_version: number;
  status: string;
  revision: string;
  created_at: Date;
  updated_at: Date;
}

interface EntityRow {
  entity_type: EntityType;
  entity_id: string;
  workspace_id: string;
  schema_version: number;
  revision: string;
  state: unknown;
  updated_at: Date;
  kind: string | null;
  title_changed_revision: string | null;
  color_changed_revision: string | null;
}

const entityFields = "workspace_id, schema_version, revision::text AS revision, state, updated_at";
const chartFields = `'chart'::text AS entity_type, id AS entity_id, ${entityFields},
  kind::text AS kind, title_changed_revision::text AS title_changed_revision,
  color_changed_revision::text AS color_changed_revision`;

function singletonFields(type: keyof typeof singletonTables): string {
  return `'${type}'::text AS entity_type, workspace_id AS entity_id, ${entityFields},
    NULL::text AS kind, NULL::text AS title_changed_revision, NULL::text AS color_changed_revision`;
}

const selectCharts = `SELECT ${chartFields} FROM chart_configs WHERE workspace_id = $1`;
const workspaceEntities = [
  selectCharts,
  ...(Object.keys(singletonTables) as (keyof typeof singletonTables)[]).map(
    (type) =>
      `SELECT ${singletonFields(type)} FROM ${singletonTables[type]} WHERE workspace_id = $1`,
  ),
].join("\nUNION ALL\n");

function parseEntityIfSupported(row: EntityRow): CanonicalEntity | null {
  if (row.schema_version !== stateSchemaVersion) return null;
  const parsed = canonicalEntitySchema.safeParse({
    entityType: row.entity_type,
    entityId: row.entity_id,
    workspaceId: row.workspace_id,
    schemaVersion: row.schema_version,
    revision: row.revision,
    state: row.state,
    updatedAt: row.updated_at.toISOString(),
    ...(row.entity_type === "chart"
      ? {
          kind: row.kind,
          titleChangedRevision: row.title_changed_revision,
          colorChangedRevision: row.color_changed_revision,
        }
      : {}),
  });
  return parsed.data ?? null;
}

function parseEntity(row: EntityRow): CanonicalEntity {
  if (row.schema_version !== stateSchemaVersion) {
    throw new Error("Stored entity uses an unsupported schema version.");
  }
  const entity = parseEntityIfSupported(row);
  if (!entity) throw new Error("Stored entity does not match the canonical schema.");
  return entity;
}

async function assertSelectedChart(db: DatabaseQuery, entity: CanonicalEntity): Promise<void> {
  if (entity.entityType !== "operational" || entity.state.selectedChartId === null) {
    return;
  }

  const result = await db.query(
    "SELECT 1 FROM chart_configs WHERE workspace_id = $1 AND id = $2",
    [entity.workspaceId, entity.state.selectedChartId],
  );
  if (result.rows.length !== 1) {
    throw new Error("Selected chart is outside the workspace.");
  }
}

export async function readWorkspace(
  db: DatabaseQuery,
  workspaceId: string,
): Promise<StoredWorkspace | null> {
  const result = await db.query<WorkspaceRow>(
    `SELECT id, owner_id, name, dataset_version, status, revision::text AS revision,
      created_at, updated_at FROM workspaces WHERE id = $1`,
    [uuidSchema.parse(workspaceId)],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return parseWorkspace(row);
}

function parseWorkspace(row: WorkspaceRow): StoredWorkspace {
  const workspace = workspaceInfoSchema.safeParse({
    id: row.id,
    name: row.name,
    datasetVersion: row.dataset_version,
    status: row.status,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  });
  const owner = uuidSchema.safeParse(row.owner_id);
  if (!workspace.success || !owner.success) {
    throw new Error("Stored workspace does not match the canonical schema.");
  }
  return { ...workspace.data, ownerId: owner.data };
}

export async function listOwnedWorkspaces(
  db: DatabaseQuery, ownerId: string, limit: number = limits.ownedWorkspaces,
): Promise<WorkspaceInfo[]> {
  const result = await db.query<WorkspaceRow>(
    `SELECT id, owner_id, name, dataset_version, status, revision::text AS revision,
       created_at, updated_at FROM workspaces
      WHERE owner_id = $1 ORDER BY updated_at DESC, id LIMIT $2`,
    [uuidSchema.parse(ownerId), limit],
  );
  return result.rows.map((row) => {
    const { ownerId: _owner, ...workspace } = parseWorkspace(row);
    return workspace;
  });
}

async function readWorkspaceEntityRows(db: DatabaseQuery, workspaceId: string): Promise<EntityRow[]> {
  const result = await db.query<EntityRow>(`${workspaceEntities} ORDER BY entity_type, entity_id`, [
    uuidSchema.parse(workspaceId),
  ]);
  return result.rows;
}

export async function readWorkspaceRecoveryEntities(db: DatabaseQuery, workspaceId: string) {
  const rows = await readWorkspaceEntityRows(db, workspaceId);
  return rows.map((row) => ({
    entityType: row.entity_type,
    entityId: row.entity_id,
    revision: row.revision,
    canonical: parseEntityIfSupported(row),
  }));
}

export async function readWorkspaceEntities(
  db: DatabaseQuery,
  workspaceId: string,
): Promise<CanonicalEntity[]> {
  const entities = (await readWorkspaceEntityRows(db, workspaceId)).map(parseEntity);
  const chartIds = new Set(
    entities.filter((entity) => entity.entityType === "chart").map((entity) => entity.entityId),
  );
  for (const entity of entities) {
    if (
      entity.entityType === "operational" &&
      !referencesWorkspaceChart(entity.state, chartIds)
    ) {
      throw new Error("Selected chart is outside the workspace.");
    }
  }
  return entities;
}

export async function readCanonicalEntity(
  db: DatabaseQuery,
  workspaceId: string,
  entityType: EntityType,
  entityId: string,
): Promise<CanonicalEntity | null> {
  const workspace = uuidSchema.parse(workspaceId);
  const type = entityTypeSchema.parse(entityType);
  const id = uuidSchema.parse(entityId);
  if (type !== "chart" && workspace !== id) {
    return null;
  }

  const result =
    type === "chart"
      ? await db.query<EntityRow>(`${selectCharts} AND id = $2`, [workspace, id])
      : await db.query<EntityRow>(
          `SELECT ${singletonFields(type)} FROM ${singletonTables[type]} WHERE workspace_id = $1`,
          [workspace],
        );

  const row = result.rows[0];
  if (!row) {
    return null;
  }
  const entity = parseEntity(row);
  await assertSelectedChart(db, entity);
  return entity;
}

/** Update one previously authorized row inside the caller's transaction. */
export async function updateCanonicalEntity(
  db: DatabaseQuery,
  entity: CanonicalEntity,
  expectedRevision: string,
): Promise<CanonicalEntity> {
  const currentRevision = revisionSchema.parse(expectedRevision);
  const current = canonicalEntitySchema.parse(entity);
  if (BigInt(current.revision) !== BigInt(currentRevision) + 1n) {
    throw new Error("Entity revision must advance exactly once.");
  }
  await assertSelectedChart(db, current);

  const sharedValues = [
    current.workspaceId,
    current.schemaVersion,
    current.revision,
    JSON.stringify(current.state),
    current.updatedAt,
    currentRevision,
  ];
  const result =
    current.entityType === "chart"
      ? await db.query<EntityRow>(
          `UPDATE chart_configs SET schema_version = $2, revision = $3, state = $4::jsonb,
            updated_at = $5, title_changed_revision = $7, color_changed_revision = $8
            WHERE workspace_id = $1 AND revision = $6 AND id = $9 AND kind = $10
            RETURNING ${chartFields}`,
          [...sharedValues, current.titleChangedRevision, current.colorChangedRevision,
            current.entityId, current.kind],
        )
      : await db.query<EntityRow>(
          `UPDATE ${singletonTables[current.entityType]}
            SET schema_version = $2, revision = $3, state = $4::jsonb, updated_at = $5
            WHERE workspace_id = $1 AND revision = $6 RETURNING ${singletonFields(current.entityType)}`,
          sharedValues,
        );

  const row = result.rows[0];
  if (result.rowCount !== 1 || !row) {
    throw new Error("Canonical entity update did not match exactly one row at the expected revision.");
  }
  return parseEntity(row);
}
