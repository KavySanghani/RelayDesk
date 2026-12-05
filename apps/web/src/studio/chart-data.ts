import type { CanonicalEntity, CheckoutDataset, OperationalState } from "@relaydesk/contracts";

export type ChartEntity = Extract<CanonicalEntity, { entityType: "chart" }>;
export type ChartOperationalState = Pick<OperationalState, "selectedChartId" | "selectedSeries" | "filters" | "zoom">;
export type ChartRange = NonNullable<OperationalState["zoom"]>;
export type ChartService = OperationalState["filters"]["service"];

export const chartLabels = {
  errorRate: "Error rate",
  requestVolume: "Request volume",
  latency: "P95 latency",
} as const satisfies Record<ChartEntity["kind"], string>;

export const serviceLabels = {
  all: "All services",
  checkout: "Checkout",
  payment: "Payment",
} as const satisfies Record<ChartService, string>;

type P95Column = "checkoutP95" | "paymentP95";
type ServiceSeries = Exclude<ChartService, "all">;
const p95Columns = { checkout: "checkoutP95", payment: "paymentP95" } as const;

export type ChartDatum = {
  time: number;
  requests: number;
  failures: number;
  errorRate: number | null;
} & Record<P95Column, number | null>;

export function selectChart(charts: readonly ChartEntity[], id: string | null): ChartEntity | null {
  return charts.find((chart) => chart.entityId === id) ?? charts[0] ?? null;
}

export function rangeWithin(range: ChartRange, bounds: ChartRange): boolean {
  const start = Date.parse(range.start);
  const end = Date.parse(range.end);
  return start < end && start >= Date.parse(bounds.start) && end <= Date.parse(bounds.end);
}

export function latencySeries(service: ChartService): readonly { service: ServiceSeries; key: P95Column }[] {
  const services: readonly ServiceSeries[] = service === "all" ? ["checkout", "payment"] : [service];
  return services.map((service) => ({ service, key: p95Columns[service] }));
}

export function chartRows(
  dataset: CheckoutDataset,
  filters: ChartOperationalState["filters"],
  zoom: ChartOperationalState["zoom"] = null,
): ChartDatum[] {
  const start = Math.max(Date.parse(filters.start), Date.parse(dataset.start), zoom ? Date.parse(zoom.start) : -Infinity);
  const end = Math.min(Date.parse(filters.end), Date.parse(dataset.end), zoom ? Date.parse(zoom.end) : Infinity);
  const byTime = new Map<number, ChartDatum>();
  for (const bucket of dataset.buckets) {
    const time = Date.parse(bucket.timestamp);
    if (time < start || time >= end || (filters.service !== "all" && filters.service !== bucket.service)) continue;
    const row = byTime.get(time) ?? { time, requests: 0, failures: 0, errorRate: null, checkoutP95: null, paymentP95: null };
    row.requests += bucket.requests;
    row.failures += bucket.failures;
    row[p95Columns[bucket.service]] = bucket.p95LatencyMs;
    byTime.set(time, row);
  }

  return Array.from(byTime.values(), (row) => ({
    ...row,
    errorRate: row.requests > 0 ? row.failures / row.requests : null,
  })).sort((a, b) => a.time - b.time);
}

export function summarizeChartRows(rows: readonly ChartDatum[]) {
  let requests = 0;
  let failures = 0;
  for (const row of rows) {
    requests += row.requests;
    failures += row.failures;
  }
  return { bucketCount: rows.length, requests, failures, errorRate: requests > 0 ? failures / requests : null };
}

export function summarizeSlice(
  dataset: CheckoutDataset,
  filters: ChartOperationalState["filters"],
  zoom: ChartOperationalState["zoom"] = null,
) {
  return summarizeChartRows(chartRows(dataset, filters, zoom));
}
