import type { WorkspaceProjection } from "@relaydesk/contracts";
import { expect, test, vi } from "vitest";
import { ContinuityController } from "../src/adapters/controller.js";
import { sanitizeRecoveryFields, summarizeRecovery } from "../src/adapters/report.js";
import type { OwnerRepository } from "../src/storage/repository.js";

const workspaceId = "78bd76b2-7034-4bb5-a497-65579a8a4cbb";
const fixtureId = "3fef0c48-279a-4d17-9618-69d36e2f0dda";
const timestamp = "2026-10-10T09:00:00.000Z";

function projection(): WorkspaceProjection {
  const entity = {
    workspaceId, entityId: workspaceId, revision: "3", schemaVersion: 1, updatedAt: timestamp,
  } as const;
  return {
    workspace: {
      id: workspaceId, revision: "1", name: "Synthetic checkout", datasetVersion: 1, status: "active",
      createdAt: timestamp, updatedAt: timestamp,
    },
    entities: [
      { ...entity, entityType: "document", state: { body: "Captured draft", format: "plain-text" } },
      {
        ...entity, entityType: "operational",
        state: {
          route: "studio", activePanel: "notes", anchor: null, focus: null, scrollRatio: null,
          selectedChartId: fixtureId, selectedSeries: null, zoom: null,
          filters: { service: "all", start: timestamp, end: "2026-10-10T10:00:00.000Z" },
          documentSelection: { start: 1, end: 100, direction: "forward" },
        },
      },
    ],
  };
}

function controller() {
  const reread = vi.fn();
  const repository = { projection: reread } as unknown as OwnerRepository;
  const fence = { ownerId: fixtureId, token: fixtureId, generation: fixtureId };
  return { continuity: new ContinuityController(repository, fence, workspaceId), reread };
}

test("counts pending and failed fields in both ratios, with unavailable ratios for zero eligible", () => {
  const counts = summarizeRecovery([
    { status: "exact" }, { status: "adapted" }, { status: "failed" }, { status: "pending" },
    { status: "blocked" }, { status: "skipped" },
  ]);
  expect(counts).toEqual({
    exact: 1, adapted: 1, failed: 1, pending: 1, blocked: 1, skipped: 1, eligible: 4,
    exactRatio: 0.25, recoveredRatio: 0.5,
  });
  expect(summarizeRecovery([{ status: "skipped" }, { status: "blocked" }])).toMatchObject({
    eligible: 0, exactRatio: null, recoveredRatio: null,
  });
});

test("retains known report metadata and excludes restricted or unexpected values", () => {
  const fields = sanitizeRecoveryFields([
    { key: "Private draft", status: "exact", reason: "Private text" },
    { key: "context.observation", status: "blocked", reason: "Private text", source: { source: "server", revision: "19" } },
    { key: "editor.body", status: "exact", reason: "Private text", source: { source: "local", revision: null, mutationId: fixtureId } },
    { key: "editor.body", status: "skipped" },
    { key: "editor.selection", status: "adapted", reason: "The UTF-16 selection was clamped to the available document." },
  ]);
  expect(fields).toEqual([
    { key: "context.observation", status: "blocked", reason: "Workspace access is unavailable." },
    {
      key: "editor.body", status: "exact", reason: "The rendered value matches the captured value.",
      source: { source: "local", revision: null, mutationId: fixtureId },
    },
    {
      key: "editor.selection", status: "adapted", reason: "The UTF-16 selection was clamped to the available document.",
    },
  ]);
});

test("uses the frozen projection and distinguishes verified adaptation from failed actual readback", async () => {
  const { continuity, reread } = controller();
  const captured = projection();
  const selectedChart = { key: "chart.style.title", status: "failed", reason: "The selected chart is unavailable." };
  let actualSelection = { start: 0, end: 0, direction: "none" };
  continuity.register("editor", {
    applyAfterRender(value) {
      if (value.selection) actualSelection = { ...value.selection };
    },
    read: () => ({ body: "Different DOM draft", selection: actualSelection }),
  });
  const report = await continuity.restore({
    projection: captured, datasetAvailable: true,
    fieldSources: { "editor.body": { source: "local", revision: null, mutationId: fixtureId } },
    render: async () => {
      const document = captured.entities.find(({ entityType }) => entityType === "document");
      if (document?.entityType === "document") document.state.body = "Different DOM draft";
    },
  });
  expect(reread).not.toHaveBeenCalled();
  expect(report.fields).toEqual(expect.arrayContaining([
    selectedChart,
    expect.objectContaining({
      key: "editor.body", status: "failed", source: { source: "local", revision: null, mutationId: fixtureId },
    }),
    expect.objectContaining({ key: "editor.selection", status: "adapted" }),
    expect.objectContaining({ key: "navigation.route", status: "pending" }),
    expect.objectContaining({ key: "actionReceipt.receiptId", status: "skipped" }),
  ]));
  expect(actualSelection.end).toBe("Captured draft".length);
});

test("an interrupted restore keeps applicable fields pending without changing skipped fields", async () => {
  const { continuity } = controller();
  const captured = projection();
  const saved = captured.entities.find(({ entityType }) => entityType === "operational");
  if (saved?.entityType === "operational") saved.state.selectedChartId = null;
  const apply = vi.fn();
  continuity.register("editor", { apply, read: () => ({}) });
  const report = await continuity.restore({
    projection: captured, datasetAvailable: true, signal: AbortSignal.abort(),
  });
  expect(apply).not.toHaveBeenCalled();
  expect(report.fields).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: "editor.body", status: "pending" }),
    expect.objectContaining({ key: "chart.style.title", status: "skipped" }),
  ]));
});
