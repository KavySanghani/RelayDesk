import * as continuity from "@relaydesk/continuity";
import { completeWorkspaceProjectionSchema } from "@relaydesk/contracts";
import { Dexie } from "dexie";

const updatedAt = "2026-11-29T00:00:00.000Z";

export function fixture(id: string, revision = "7") {
  const start = "2026-10-10T09:00:00.000Z";
  const end = "2026-10-10T11:00:00.000Z";
  const envelope = { workspaceId: id, entityId: id, revision, schemaVersion: 1, updatedAt };
  return completeWorkspaceProjectionSchema.parse({
    workspace: { id, name: "Synthetic workspace", datasetVersion: 1, status: "active", revision: "1", createdAt: updatedAt, updatedAt },
    entities: [
      {
        ...envelope, entityType: "context", state: {
          objective: "Investigate checkout reliability", rationale: "", observation: "", hypothesis: "",
          lastCompleted: null, nextAction: null, evidenceReviewed: false, lastEvent: null,
        },
      },
      ...(["errorRate", "requestVolume", "latency"] as const).map((kind) => ({
        ...envelope, entityId: crypto.randomUUID(), entityType: "chart", kind,
        titleChangedRevision: revision, colorChangedRevision: revision,
        state: { title: kind, color: "blue", toggles: { showGrid: true, showLegend: true } },
      })),
      {
        ...envelope, entityType: "document", state: { body: "Original", format: "plain-text" },
      },
      {
        ...envelope, entityType: "scenario", state: {
          raw: { requests: "0", currentRateBps: "0", rollbackRateBps: "0", targetedMitigationRateBps: "0" },
          labels: { rollback: "", targetedMitigation: "" }, selectedOption: null, formulaVersion: 1, assumptions: "",
        },
      },
      {
        ...envelope, entityType: "operational", state: {
          route: "studio", activePanel: "notes", selectedChartId: null, selectedSeries: null,
          filters: { service: "all", start, end }, zoom: null, anchor: null, focus: null,
          documentSelection: null, scrollRatio: null,
        },
      },
      { ...envelope, entityType: "workflow", state: { stage: "collect", reviewRequired: false } },
      {
        ...envelope, entityType: "decision",
        state: { option: null, recommendation: "", rationale: "", risks: "", reviewed: false },
      },
    ],
  });
}

Object.assign(window, { relayIndexedDbTest: { ...continuity, Dexie, fixture } });
const status = document.getElementById("test-status");
if (status) status.textContent = "IndexedDB test harness ready";
