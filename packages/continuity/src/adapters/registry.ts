import {
  type EntityPatch,
  canonicalJson,
  chartStateSchema,
  contextStateSchema,
  decisionStateSchema,
  documentStateSchema,
  editableStageSchema,
  entityRegistry,
  operationalStateSchema,
  scenarioStateSchema,
  uuidSchema,
  workflowStateSchema,
} from "@relaydesk/contracts";
import { z } from "zod";
import type { EnqueueIntent } from "../storage/types.js";
import type {
  AdapterCaptureContext, AdapterDefinition, AdapterFieldResult, AdapterKey, AdapterRestoreContext,
  AdapterRestorePlan, AdapterValues, CaptureTrigger,
} from "./types.js";

interface DefinitionInput<Key extends AdapterKey>
  extends Pick<AdapterDefinition<Key>, "key" | "schema" | "trigger" | "fields" | "dependencies" | "conflictPolicy" | "capture"> {
  postRenderFields?: readonly string[];
  triggerFor?: (raw: unknown) => CaptureTrigger;
  restore?: (value: AdapterValues[Key], context: AdapterRestoreContext) => AdapterRestorePlan<AdapterValues[Key]>;
  semanticMatch?: (key: string, planned: unknown, actual: unknown) => string | null;
}

function readField(value: unknown, path: string): unknown {
  let cursor = value;
  for (const key of path.split(".")) {
    if (typeof cursor !== "object" || cursor === null || !Object.hasOwn(cursor, key)) return undefined;
    cursor = Reflect.get(cursor, key);
  }
  return cursor;
}

function equals(expected: unknown, actual: unknown): boolean {
  if (Object.is(expected, actual)) return true;
  try {
    return canonicalJson(expected) === canonicalJson(actual);
  } catch {
    return false;
  }
}

function defineAdapter<Key extends AdapterKey>(definition: DefinitionInput<Key>): AdapterDefinition<Key> {
  return {
    ...definition,
    schemaVersion: 1,
    scope: "shared",
    triggerFor: definition.triggerFor ?? (() => definition.trigger),
    postRenderFields: definition.postRenderFields ?? [],
    migrate(schemaVersion, raw) {
      if (schemaVersion !== 1) return { ok: false, raw, reason: "Unsupported adapter schema version." };
      const parsed = definition.schema.safeParse(raw);
      if (!parsed.success) return { ok: false, raw, reason: "Invalid adapter data." };
      return { ok: true, value: parsed.data };
    },
    restore: definition.restore ?? ((value) => ({ value, adapted: {} })),
    verify(expected, plan, actual) {
      return definition.fields.map((key): AdapterFieldResult => {
        const source = readField(expected, key);
        const rawObserved = readField(actual, key);
        const observed = definition.key === "navigation" && key === "scrollRatio"
          ? readField(rawObserved, "ratio") ?? rawObserved : rawObserved;
        if (source === undefined) return { key, status: "skipped", reason: "Not applicable to the captured state." };
        const planned = readField(plan.value, key);
        const adaptation = plan.adapted[key];
        if (adaptation && equals(planned, observed)) return { key, status: "adapted", reason: adaptation };
        if (!adaptation && equals(source, observed)) return { key, status: "exact" };
        const semantic = definition.semanticMatch?.(key, planned, observed);
        if (semantic) return { key, status: "adapted", reason: semantic };
        if (definition.key === "navigation" && key === "scrollRatio" && typeof planned === "number"
          && typeof observed === "number" && typeof readField(rawObserved, "anchor") === "string") {
          return { key, status: "adapted", reason: "The section was verified at a different relative scroll position on this layout." };
        }
        return { key, status: "failed", reason: "Rendered state did not match the recovery plan." };
      });
    },
  };
}

function operationalIntent(workspaceId: string, payload: EntityPatch<"operational">): EnqueueIntent {
  return { workspaceId, entityType: "operational", entityId: workspaceId, payload };
}

function fieldsPresent(value: object): boolean {
  return Object.values(value).some((field) => field !== undefined);
}

const navigationSchema = operationalStateSchema.pick({
  route: true, activePanel: true, anchor: true, focus: true, scrollRatio: true,
});
const captureNavigation = navigationSchema.partial();
const chartContext = operationalStateSchema.pick({ selectedChartId: true, selectedSeries: true, filters: true, zoom: true });
const chartStyle = chartStateSchema.extend({ chartId: uuidSchema });
const chartSchema = chartContext.extend({ style: chartStyle.nullable() });
const chartCaptureSchema = chartContext.partial().extend({
  style: chartStyle.partial().required({ chartId: true }).nullable().optional(),
});
const editorSchema = documentStateSchema.pick({ body: true }).extend({
  selection: operationalStateSchema.shape.documentSelection,
});
const captureEditor = editorSchema.partial();
const calculatorCaptureSchema = scenarioStateSchema.omit({ formulaVersion: true }).partial();
const decisionCaptureSchema = decisionStateSchema.partial();
const workflowCaptureSchema = z.strictObject({ stage: editableStageSchema });
const receiptDisplaySchema = z.strictObject({
  receiptId: uuidSchema.nullable(),
  status: z.enum(["unsubmitted", "outcome_unknown", "committed"]),
}).refine(
  (value) => (value.status === "committed") === (value.receiptId !== null),
  "Only a committed action has a receipt ID.",
);

function captureChart(raw: unknown, { workspaceId }: AdapterCaptureContext): EnqueueIntent[] {
  const { style, ...operational } = chartCaptureSchema.parse(raw);
  const intents: EnqueueIntent[] = [];
  if (fieldsPresent(operational)) intents.push(operationalIntent(workspaceId, operational));
  if (style) {
    const { chartId, ...patch } = style;
    if (fieldsPresent(patch)) {
      intents.push({ workspaceId, entityId: chartId, entityType: "chart", payload: entityRegistry.chart.patch.parse(patch) });
    }
  }
  return intents;
}

function restoreChart(value: AdapterValues["chart"], { chartIds }: AdapterRestoreContext) {
  if (!chartIds) return { value, adapted: {} };
  const selected = value.selectedChartId;
  const invalidSelection = selected !== null && !chartIds.includes(selected);
  const selectedChartId = invalidSelection ? chartIds[0] ?? null : selected;
  const style = value.style && chartIds.includes(value.style.chartId) && value.style.chartId === selectedChartId
    ? value.style : null;
  const adapted = invalidSelection && selectedChartId !== null
    ? { selectedChartId: "The original chart was unavailable. A valid chart is selected." }
    : {};
  return { value: { ...value, selectedChartId, style }, adapted };
}

function captureDocument(raw: unknown, { workspaceId }: AdapterCaptureContext): EnqueueIntent[] {
  const { body, selection } = captureEditor.parse(raw);
  const intents: EnqueueIntent[] = [];
  if (body !== undefined) intents.push({ workspaceId, entityType: "document", entityId: workspaceId, payload: { body } });
  if (selection !== undefined) intents.push(operationalIntent(workspaceId, { documentSelection: selection }));
  return intents;
}

function restoreDocument(value: AdapterValues["editor"], { documentLength }: AdapterRestoreContext) {
  const selection = value.selection;
  if (selection === null) return { value, adapted: {} };
  const length = documentLength !== undefined && Number.isSafeInteger(documentLength) && documentLength >= 0
    ? documentLength : value.body.length;
  const start = Math.min(selection.start, length);
  const end = Math.min(selection.end, length);
  if (selection.start === start && selection.end === end) return { value, adapted: {} };
  return {
    value: { ...value, selection: { ...selection, start, end } },
    adapted: { selection: "The UTF-16 selection was clamped to the available document." },
  };
}

export const adapterRegistry: { [Key in AdapterKey]: AdapterDefinition<Key> } = {
  context: defineAdapter({
    key: "context", schema: contextStateSchema, trigger: "debounce", dependencies: [],
    conflictPolicy: "preserve-and-review",
    fields: ["objective", "rationale", "observation", "hypothesis", "lastCompleted", "nextAction", "evidenceReviewed", "lastEvent"],
    triggerFor: (raw) => typeof raw === "object" && raw !== null && Object.keys(raw).length === 1
      && Object.hasOwn(raw, "evidenceReviewed") ? "immediate" : "debounce",
    capture(raw, { workspaceId }) {
      const payload = entityRegistry.context.patch.parse(raw);
      return [{ workspaceId, entityId: workspaceId, entityType: "context", payload }];
    },
  }),
  chart: defineAdapter({
    key: "chart", schema: chartSchema, trigger: "immediate", dependencies: [],
    conflictPolicy: "chart-field-revisions",
    fields: [
      "selectedChartId", "selectedSeries", "filters.service", "filters.start", "filters.end", "zoom",
      "style.chartId", "style.title", "style.color", "style.toggles.showGrid", "style.toggles.showLegend",
    ],
    capture: captureChart,
    restore: restoreChart,
  }),
  workflow: defineAdapter({
    key: "workflow", schema: workflowStateSchema, trigger: "immediate", dependencies: ["chart"],
    conflictPolicy: "preserve-and-review", fields: ["stage", "reviewRequired"],
    capture(raw, { workspaceId, workflowDataset }) {
      return [{
        workspaceId, entityId: workspaceId, entityType: "workflow", payload: workflowCaptureSchema.parse(raw),
        ...(workflowDataset === undefined ? {} : { workflowDataset }),
      }];
    },
  }),
  editor: defineAdapter({
    key: "editor", schema: editorSchema, trigger: "debounce", dependencies: ["chart"],
    conflictPolicy: "preserve-and-review", fields: ["body", "selection"], postRenderFields: ["selection"],
    triggerFor: (raw) => readField(raw, "body") === undefined ? "immediate" : "debounce",
    capture: captureDocument,
    restore: restoreDocument,
  }),
  calculator: defineAdapter({
    key: "calculator", schema: scenarioStateSchema, trigger: "debounce", dependencies: ["chart"],
    conflictPolicy: "preserve-and-review",
    fields: [
      "raw.requests", "raw.currentRateBps", "raw.rollbackRateBps", "raw.targetedMitigationRateBps",
      "labels.rollback", "labels.targetedMitigation", "selectedOption", "formulaVersion", "assumptions",
    ],
    triggerFor: (raw) => typeof raw === "object" && raw !== null && Object.keys(raw).length === 1
      && Object.hasOwn(raw, "selectedOption") ? "immediate" : "debounce",
    capture(raw, { workspaceId }) {
      const payload = calculatorCaptureSchema.parse(raw);
      return fieldsPresent(payload) ? [{ workspaceId, entityId: workspaceId, entityType: "scenario", payload }] : [];
    },
  }),
  decision: defineAdapter({
    key: "decision", schema: decisionStateSchema, trigger: "debounce", dependencies: ["chart"],
    conflictPolicy: "preserve-and-review", fields: ["option", "recommendation", "rationale", "risks", "reviewed"],
    triggerFor: (raw) => typeof raw === "object" && raw !== null
      && Object.keys(raw).every((key) => key === "option" || key === "reviewed") ? "immediate" : "debounce",
    capture(raw, { workspaceId }) {
      const payload = decisionCaptureSchema.parse(raw);
      return fieldsPresent(payload) ? [{ workspaceId, entityId: workspaceId, entityType: "decision", payload }] : [];
    },
  }),
  navigation: defineAdapter({
    key: "navigation", schema: navigationSchema, trigger: "immediate",
    dependencies: ["context", "chart", "workflow", "editor", "calculator", "decision"],
    conflictPolicy: "preserve-and-review", fields: ["route", "activePanel", "anchor", "focus", "scrollRatio"],
    postRenderFields: ["anchor", "focus", "scrollRatio"],
    triggerFor: (raw) => typeof raw === "object" && raw !== null && Object.keys(raw).length === 1
      && Object.hasOwn(raw, "scrollRatio") ? "scroll" : "immediate",
    capture(raw, { workspaceId }) {
      const payload = captureNavigation.parse(raw);
      return fieldsPresent(payload) ? [operationalIntent(workspaceId, payload)] : [];
    },
    semanticMatch(key, planned, actual) {
      if (key === "route" && planned === "resume" && actual === "studio") {
        return "The investigation opened in the Studio from its workspace overview.";
      }
      if ((key === "anchor" || key === "focus") && typeof planned === "string"
        && readField(actual, "saved") === planned && typeof readField(actual, "observed") === "string") {
        return "The saved target was unavailable. A visible Studio section was verified instead.";
      }
      return key === "scrollRatio" && typeof planned === "number" && typeof actual === "number"
        && actual >= 0 && actual <= 1 && Math.abs(planned - actual) <= 0.02
        ? "The rendered relative scroll position is within the recovery tolerance."
        : null;
    },
  }),
  actionReceipt: defineAdapter({
    key: "actionReceipt", schema: receiptDisplaySchema, trigger: "none", dependencies: ["workflow"],
    conflictPolicy: "server-authoritative", fields: ["receiptId", "status"],
    capture: () => [],
  }),
};

export const restoreAdapterOrder: readonly AdapterKey[] = [
  "context", "chart", "workflow", "editor", "calculator", "decision", "navigation", "actionReceipt",
];
