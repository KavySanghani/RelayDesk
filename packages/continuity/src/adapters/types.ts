import type { EntityState } from "@relaydesk/contracts";
import type { z } from "zod";
import type { EnqueueIntent, WorkflowDataset } from "../storage/types.js";

type Operational = EntityState<"operational">;

export interface AdapterValues {
  context: EntityState<"context">;
  navigation: Pick<Operational, "route" | "activePanel" | "anchor" | "focus" | "scrollRatio">;
  chart: Pick<Operational, "selectedChartId" | "selectedSeries" | "filters" | "zoom"> & {
    style: (EntityState<"chart"> & { chartId: string }) | null;
  };
  editor: { body: string; selection: Operational["documentSelection"] };
  calculator: EntityState<"scenario">;
  workflow: EntityState<"workflow">;
  decision: EntityState<"decision">;
  actionReceipt: {
    receiptId: string | null;
    status: "unsubmitted" | "outcome_unknown" | "committed";
  };
}

export type AdapterKey = keyof AdapterValues;
export type CaptureTrigger = "immediate" | "debounce" | "scroll" | "none";
export type RecoveryFieldStatus = "exact" | "adapted" | "failed" | "pending" | "skipped" | "blocked";

export type RecoveryFieldSource =
  | { source: "server"; revision: string }
  | { source: "local"; revision: string | null; mutationId?: string };

export type RecoveryFieldSources = Readonly<Partial<Record<string, RecoveryFieldSource>>>;

export interface AdapterFieldResult {
  key: string;
  status: RecoveryFieldStatus;
  reason?: string;
  source?: RecoveryFieldSource;
}

export interface AdapterCaptureContext {
  workspaceId: string;
  workflowDataset?: WorkflowDataset | null;
}

export interface AdapterRestoreContext {
  chartIds?: readonly string[];
  documentLength?: number;
}

export interface AdapterRestorePlan<Value> {
  value: Value;
  adapted: Readonly<Record<string, string>>;
}

export type AdapterMigration<Value> =
  | { ok: true; value: Value }
  | { ok: false; raw: unknown; reason: string };

export interface AdapterDefinition<Key extends AdapterKey> {
  key: Key;
  schemaVersion: 1;
  scope: "shared" | "device" | "ephemeral";
  trigger: CaptureTrigger;
  triggerFor(raw: unknown): CaptureTrigger;
  dependencies: readonly AdapterKey[];
  conflictPolicy: "preserve-and-review" | "chart-field-revisions" | "server-authoritative";
  schema: z.ZodType<AdapterValues[Key]>;
  fields: readonly string[];
  postRenderFields: readonly string[];
  migrate(schemaVersion: number, raw: unknown): AdapterMigration<AdapterValues[Key]>;
  capture(raw: unknown, context: AdapterCaptureContext): EnqueueIntent[];
  restore(value: AdapterValues[Key], context: AdapterRestoreContext): AdapterRestorePlan<AdapterValues[Key]>;
  verify(
    expected: AdapterValues[Key],
    plan: AdapterRestorePlan<AdapterValues[Key]>,
    actual: unknown,
  ): AdapterFieldResult[];
}
