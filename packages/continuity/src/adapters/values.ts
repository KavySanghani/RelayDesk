import type { WorkspaceProjection } from "@relaydesk/contracts";
import type { AdapterRestoreContext, AdapterValues } from "./types.js";

export function readAdapterValues(
  projection: WorkspaceProjection,
  receipt?: AdapterValues["actionReceipt"],
): { values: Partial<AdapterValues>; context: AdapterRestoreContext } {
  const rows = projection.entities;
  const investigation = rows.find((row) => row.entityType === "context")?.state;
  const operational = rows.find((row) => row.entityType === "operational")?.state;
  const document = rows.find((row) => row.entityType === "document")?.state;
  const charts = rows.filter((row) => row.entityType === "chart");
  const selected = charts.find((row) => row.entityId === operational?.selectedChartId);
  const workflow = rows.find((row) => row.entityType === "workflow")?.state;
  const scenario = rows.find((row) => row.entityType === "scenario")?.state;
  const decision = rows.find((row) => row.entityType === "decision")?.state;

  const values: Partial<AdapterValues> = {
    ...(investigation ? { context: investigation } : {}),
    ...(workflow ? { workflow } : {}),
    ...(scenario ? { calculator: scenario } : {}),
    ...(decision ? { decision } : {}),
    ...(receipt ? { actionReceipt: receipt } : {}),
    ...(document ? { editor: { body: document.body, selection: operational?.documentSelection ?? null } } : {}),
  };
  if (operational) {
    const { route, activePanel, anchor, focus, scrollRatio, selectedChartId, selectedSeries, filters, zoom } = operational;
    values.navigation = { route, activePanel, anchor, focus, scrollRatio };
    values.chart = {
      selectedChartId, selectedSeries, filters, zoom,
      style: selected ? { chartId: selected.entityId, ...selected.state } : null,
    };
  }

  return {
    values,
    context: { chartIds: charts.map((row) => row.entityId), ...(document ? { documentLength: document.body.length } : {}) },
  };
}
