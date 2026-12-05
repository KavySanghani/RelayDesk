import type { WorkflowDatasetBounds, WorkspaceProjection } from "@relaydesk/contracts";
import { ZodError } from "zod";
import type { OwnerRepository } from "../storage/repository.js";
import { canonicalRecoveryFieldSources } from "../storage/snapshot.js";
import { OfflineStorageError, type OwnerFence } from "../storage/types.js";
import { DurableCapture, type CaptureTiming } from "./capture.js";
import { adapterRegistry, restoreAdapterOrder } from "./registry.js";
import type {
  AdapterCaptureContext, AdapterDefinition, AdapterFieldResult, AdapterKey, AdapterRestoreContext, AdapterValues,
  RecoveryFieldSources,
} from "./types.js";
import { readAdapterValues } from "./values.js";

export interface AdapterPort<Key extends AdapterKey> {
  apply?(value: AdapterValues[Key], signal: AbortSignal): void | Promise<void>;
  applyAfterRender?(value: AdapterValues[Key], signal: AbortSignal): void | Promise<void>;
  read(): unknown | Promise<unknown>;
}

export interface RestoreOptions {
  datasetAvailable: boolean;
  datasetBounds?: WorkflowDatasetBounds | null;
  projection?: WorkspaceProjection | null;
  fieldSources?: RecoveryFieldSources;
  signal?: AbortSignal;
  unavailableAdapters?: Partial<Record<AdapterKey, "failed" | "pending">>;
  schemaVersion?: number;
  receipt?: AdapterValues["actionReceipt"];
  render?: (signal: AbortSignal) => Promise<void>;
}

const order = restoreAdapterOrder;

function adapter<Key extends AdapterKey>(key: Key): AdapterDefinition<Key> {
  return adapterRegistry[key] as AdapterDefinition<Key>;
}

function fields(
  key: AdapterKey,
  status: AdapterFieldResult["status"],
  reason?: string,
): AdapterFieldResult[] {
  return adapter(key).fields.map((field) => ({ key: `${key}.${field}`, status, ...(reason ? { reason } : {}) }));
}

function nextFrame(signal: AbortSignal): Promise<void> {
  if (typeof requestAnimationFrame === "undefined") return Promise.resolve();
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const abort = () => { cancelAnimationFrame(frame); resolve(); };
    const frame = requestAnimationFrame(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    });
    signal.addEventListener("abort", abort, { once: true });
  });
}

export class ContinuityController {
  readonly writes: DurableCapture;
  private readonly ports = new Map<AdapterKey, {
    id: symbol;
    prepare(raw: unknown, context: AdapterRestoreContext, version: number): PreparedAdapter;
  }>();
  private current: AbortController | null = null;
  private closed = false;

  constructor(
    private readonly repository: OwnerRepository,
    private readonly fence: OwnerFence,
    private readonly workspaceId: string,
  ) {
    this.writes = new DurableCapture(repository, fence);
  }

  register<Key extends AdapterKey>(key: Key, port: AdapterPort<Key>): () => void {
    const id = Symbol(key);
    const definition = adapter(key);
    this.ports.set(key, {
      id,
      prepare(raw, context, version) {
        const migration = definition.migrate(version, raw);
        if (!migration.ok) {
          return { failed: fields(key, "failed", migration.reason), recoverable: migration.raw };
        }
        const plan = definition.restore(migration.value, context);
        return {
          apply: (signal) => port.apply?.(plan.value, signal),
          afterRender: (signal) => port.applyAfterRender?.(plan.value, signal),
          async verify() {
            return definition.verify(migration.value, plan, await port.read())
              .map((field) => ({ ...field, key: `${key}.${field.key}` }));
          },
        };
      },
    });
    return () => {
      if (this.ports.get(key)?.id === id) {
        this.ports.delete(key);
        this.cancelRestore();
      }
    };
  }

  capture<Key extends AdapterKey>(
    key: Key,
    raw: unknown,
    options: { timing?: CaptureTiming; workflowDataset?: AdapterCaptureContext["workflowDataset"] } = {},
  ): boolean {
    if (this.closed || this.current !== null || !this.ports.has(key)) return false;
    const definition = adapter(key);
    let intents: ReturnType<typeof definition.capture>;
    try {
      intents = definition.capture(raw, {
        workspaceId: this.workspaceId,
        ...(options.workflowDataset === undefined ? {} : { workflowDataset: options.workflowDataset }),
      });
    } catch (error) {
      if (error instanceof ZodError) return false;
      throw error;
    }
    if (intents.length === 0) return false;
    const trigger = definition.triggerFor(raw);
    if (trigger === "none") return false;
    this.writes.stage(key, intents, options.timing ?? (trigger === "scroll" ? "throttle" : trigger));
    return true;
  }

  cancelRestore(): void {
    this.current?.abort();
    this.current = null;
  }

  close(): void {
    this.closed = true;
    this.cancelRestore();
    this.ports.clear();
    this.writes.close();
  }

  async restore(options: RestoreOptions): Promise<RestoreReport> {
    this.cancelRestore();
    if (this.closed) return { fields: [], recoverable: [] };
    const task = new AbortController();
    this.current = task;
    const { signal } = task;
    const abort = () => {
      task.abort();
      if (this.current === task) this.current = null;
    };
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    const outcomes = new Map<AdapterKey, AdapterFieldResult[]>();
    const recoverable: RestoreReport["recoverable"] = [];
    const ready = new Map<AdapterKey, ReadyAdapter>();

    try {
      let projection: WorkspaceProjection | null;
      const useCapturedProjection = options.projection !== undefined;
      try {
        projection = options.projection === undefined
          ? await this.repository.projection(this.fence, this.workspaceId)
          : structuredClone(options.projection);
      } catch (error) {
        const fenced = error instanceof OfflineStorageError && (error.code === "fenced" || error.code === "expired");
        return {
          fields: order.flatMap((key) => fenced
            ? fields(key, "blocked", "Local workspace access is unavailable.")
            : fields(key, "failed", "The saved workspace could not be read.")),
          recoverable,
        };
      }
      if (!projection) {
        return { fields: order.flatMap((key) => fields(key, "failed", "The workspace is unavailable.")), recoverable };
      }
      if (projection.workspace.id !== this.workspaceId) {
        return { fields: order.flatMap((key) => fields(key, "blocked")), recoverable };
      }
      const { values, context } = readAdapterValues(projection, options.receipt);
      const availableSources = useCapturedProjection ? canonicalRecoveryFieldSources(projection) : {};
      const sources = options.fieldSources === undefined ? availableSources : structuredClone(options.fieldSources);
      const missing = availableFieldOverrides(projection, values, useCapturedProjection, options.datasetBounds);

      for (const key of order) {
        const port = this.ports.get(key);
        const value = values[key];
        const unavailable = options.unavailableAdapters?.[key];
        if (!port && !useCapturedProjection) {
          outcomes.set(key, fields(key, "skipped", "The corresponding view is not mounted."));
        } else if (key === "chart" && !options.datasetAvailable) {
          outcomes.set(key, fields(key, "failed", "The referenced dataset is unavailable."));
        } else if (value === undefined) {
          outcomes.set(key, fields(key, key === "actionReceipt" ? "skipped" : "failed", "Saved state is unavailable."));
        } else if (unavailable) {
          outcomes.set(key, fields(key, unavailable, "The corresponding view is not mounted."));
        } else if (!port) {
          outcomes.set(key, fields(key, "pending", "The corresponding view is not mounted."));
        } else if (signal.aborted) {
          outcomes.set(key, fields(key, "pending", "Restore was interrupted."));
        } else {
          try {
            const prepared = port.prepare(value, context, options.schemaVersion ?? 1);
            if ("failed" in prepared) {
              outcomes.set(key, prepared.failed);
              recoverable.push({ adapter: key, raw: prepared.recoverable });
            } else {
              ready.set(key, prepared);
            }
          } catch {
            outcomes.set(key, fields(key, "failed", "The saved value could not be applied."));
          }
        }
      }

      for (const [key, prepared] of ready) {
        if (signal.aborted) continue;
        try {
          await prepared.apply(signal);
        } catch {
          if (!signal.aborted) outcomes.set(key, fields(key, "failed", "The saved value could not be applied."));
        }
      }

      if (!signal.aborted && ready.size > 0) {
        try {
          await (options.render?.(signal) ?? nextFrame(signal));
        } catch {
          if (!signal.aborted) {
            for (const key of ready.keys()) {
              if (!outcomes.has(key)) outcomes.set(key, fields(key, "failed", "The restored view did not render."));
            }
          }
        }
      }
      for (const [key, prepared] of ready) {
        if (signal.aborted || outcomes.has(key)) continue;
        try {
          await prepared.afterRender(signal);
        } catch {
          if (!signal.aborted) outcomes.set(key, fields(key, "failed", "The saved value could not be applied."));
        }
      }
      for (const [key, prepared] of ready) {
        if (signal.aborted || outcomes.has(key)) continue;
        try {
          const verified = await prepared.verify();
          if (!signal.aborted) outcomes.set(key, verified);
        } catch {
          if (!signal.aborted) outcomes.set(key, fields(key, "failed", "The restored value could not be read."));
        }
      }
      return {
        fields: order.flatMap((key) =>
          (outcomes.get(key) ?? fields(key, "pending", "Restore was interrupted before readback."))
            .map((result) => decorateField(
              missing.get(result.key) ?? result,
              availableSources[result.key] || key === "actionReceipt" && values.actionReceipt ? sources[result.key] : undefined,
            ))),
        recoverable,
      };
    } finally {
      options.signal?.removeEventListener("abort", abort);
      if (this.current === task) this.current = null;
    }
  }
}

function availableFieldOverrides(
  projection: WorkspaceProjection,
  values: Partial<AdapterValues>,
  useCapturedProjection: boolean,
  dataset: WorkflowDatasetBounds | null | undefined,
): Map<string, AdapterFieldResult> {
  const result = new Map<string, AdapterFieldResult>();
  if (!useCapturedProjection) return result;
  if (values.navigation?.scrollRatio === null) {
    const key = "navigation.scrollRatio";
    result.set(key, { key, status: "skipped", reason: "No relative scroll position was captured." });
  }
  if (dataset && values.chart) {
    const inside = (range: { start: string; end: string }, bounds: { start: string; end: string }) =>
      Date.parse(range.start) >= Date.parse(bounds.start) && Date.parse(range.end) <= Date.parse(bounds.end);
    const { filters, zoom } = values.chart;
    if (!inside(filters, dataset)) {
      for (const key of ["chart.filters.start", "chart.filters.end"]) {
        result.set(key, { key, status: "failed", reason: "The saved time range is outside the referenced dataset." });
      }
    }
    if (zoom && (!inside(zoom, filters) || !inside(zoom, dataset))) {
      const key = "chart.zoom";
      result.set(key, { key, status: "failed", reason: "The saved zoom is outside the available time range." });
    }
  }
  if (values.chart?.style === null) {
    const selected = values.chart.selectedChartId !== null;
    for (const field of adapter("chart").fields.filter((field) => field.startsWith("style."))) {
      const key = `chart.${field}`;
      result.set(key, {
        key,
        status: selected ? "failed" : "skipped",
        reason: selected ? "The selected chart is unavailable." : "Not applicable to the captured state.",
      });
    }
  }
  if (values.editor && !projection.entities.some(({ entityType }) => entityType === "operational")) {
    const key = "editor.selection";
    result.set(key, { key, status: "failed", reason: "Saved state is unavailable." });
  }
  return result;
}

function decorateField(result: AdapterFieldResult, source: AdapterFieldResult["source"]): AdapterFieldResult {
  if (result.status === "blocked") return { key: result.key, status: result.status };
  return source ? { ...result, source } : result;
}

type ReadyAdapter = {
  apply(signal: AbortSignal): void | Promise<void>;
  afterRender(signal: AbortSignal): void | Promise<void>;
  verify(): Promise<AdapterFieldResult[]>;
};
type PreparedAdapter = ReadyAdapter | { failed: AdapterFieldResult[]; recoverable: unknown };

export interface RestoreReport {
  fields: AdapterFieldResult[];
  recoverable: { adapter: AdapterKey; raw: unknown }[];
}
