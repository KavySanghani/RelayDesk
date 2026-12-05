import type { CanonicalEntity } from "@relaydesk/contracts";
import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  readCanonicalEntity,
  readWorkspace,
  readWorkspaceEntities,
  updateCanonicalEntity,
} from "../src/db/repository.js";

const workspaceId = "00000000-0000-4000-8000-000000000001";
const ownerId = "00000000-0000-4000-8000-000000000002";
const chartId = "00000000-0000-4000-8000-000000000003";
const timestamp = "2026-11-29T01:00:00.000Z";
const previousRevision = "9007199254740992";
const currentRevision = "9007199254740993";

const scenario = {
  entityType: "scenario",
  entityId: workspaceId,
  workspaceId,
  schemaVersion: 1,
  revision: currentRevision,
  updatedAt: timestamp,
  state: {
    raw: {
      requests: "2e",
      currentRateBps: "",
      rollbackRateBps: "-.",
      targetedMitigationRateBps: "未",
    },
    labels: { rollback: "", targetedMitigation: "" },
    selectedOption: null,
    formulaVersion: 1,
    assumptions: "",
  },
} satisfies CanonicalEntity;

const operational = {
  entityType: "operational",
  entityId: workspaceId,
  workspaceId,
  schemaVersion: 1,
  revision: currentRevision,
  updatedAt: timestamp,
  state: {
    route: "studio",
    activePanel: "charts",
    selectedChartId: chartId,
    selectedSeries: null,
    filters: { service: "all", start: timestamp, end: "2026-11-29T02:00:00.000Z" },
    zoom: null,
    anchor: null,
    focus: null,
    documentSelection: null,
    scrollRatio: null,
  },
} satisfies CanonicalEntity;

function stubDatabase() {
  const query = vi.fn();
  const db: Pick<PoolClient, "query"> = { query };
  return { db, query };
}

function entityRow(entity: CanonicalEntity) {
  return {
    entity_type: entity.entityType,
    entity_id: entity.entityId,
    workspace_id: entity.workspaceId,
    schema_version: entity.schemaVersion,
    revision: entity.revision,
    state: entity.state,
    updated_at: new Date(entity.updatedAt),
  };
}

describe("canonical repository mapping", () => {
  it("maps relational workspace ownership and lossless revisions from a bound ID", async () => {
    const { db, query } = stubDatabase();
    query.mockResolvedValue({
      rows: [
        {
          id: workspaceId,
          owner_id: ownerId,
          name: "Synthetic checkout incident",
          dataset_version: 1,
          status: "active",
          revision: currentRevision,
          created_at: new Date(timestamp),
          updated_at: new Date(timestamp),
        },
      ],
    });

    await expect(readWorkspace(db, workspaceId)).resolves.toMatchObject({
      id: workspaceId,
      ownerId,
      revision: currentRevision,
      createdAt: timestamp,
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("revision::text"), [workspaceId]);
  });

  it("preserves unfinished JSONB values and binds the expected revision on writes", async () => {
    const { db, query } = stubDatabase();
    query.mockResolvedValue({ rowCount: 1, rows: [entityRow(scenario)] });

    await expect(updateCanonicalEntity(db, scenario, previousRevision)).resolves.toEqual(scenario);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("UPDATE scenarios"), [
      workspaceId,
      1,
      currentRevision,
      JSON.stringify(scenario.state),
      timestamp,
      previousRevision,
    ]);
  });

  it("rejects a no-match update instead of mistaking it for a durable write", async () => {
    const { db, query } = stubDatabase();
    query.mockResolvedValue({ rowCount: 0, rows: [] });

    await expect(updateCanonicalEntity(db, scenario, previousRevision)).rejects.toThrow(
      "expected revision",
    );
    await expect(updateCanonicalEntity(db, scenario, currentRevision)).rejects.toThrow(
      "advance exactly once",
    );
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed JSONB and unsupported schema versions without silently adapting state", async () => {
    const { db, query } = stubDatabase();
    const row = entityRow(scenario);
    query
      .mockResolvedValueOnce({ rows: [{ ...row, schema_version: 2 }] })
      .mockResolvedValueOnce({ rows: [{ ...row, state: { ...row.state, ownerId } }] });

    const read = () => readCanonicalEntity(db, workspaceId, "scenario", workspaceId);
    await expect(read()).rejects.toThrow("unsupported schema version");
    await expect(read()).rejects.toThrow("canonical schema");
  });

  it("rejects an operational update and aggregate read with an out-of-workspace chart", async () => {
    const { db, query } = stubDatabase();
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [entityRow(operational)] });

    await expect(updateCanonicalEntity(db, operational, previousRevision)).rejects.toThrow(
      "outside the workspace",
    );
    expect(query).toHaveBeenNthCalledWith(
      1,
      "SELECT 1 FROM chart_configs WHERE workspace_id = $1 AND id = $2",
      [workspaceId, chartId],
    );
    await expect(readWorkspaceEntities(db, workspaceId)).rejects.toThrow("outside the workspace");
    expect(query).toHaveBeenCalledTimes(2);
  });
});
