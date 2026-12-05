import { readFileSync } from "node:fs";
import { type CheckoutDataset, checkoutDatasetSchema } from "@relaydesk/contracts";
import { describe, expect, it } from "vitest";
import { chartRows, latencySeries, rangeWithin, summarizeSlice } from "./chart-data";

const dataset = checkoutDatasetSchema.parse(
  JSON.parse(readFileSync(new URL("../../../../db/seeds/checkout-v1.json", import.meta.url), "utf8")),
);
const firstMinute = { start: dataset.start, end: "2026-10-10T09:01:00.000Z" };
const firstTwoMinutes = { start: dataset.start, end: "2026-10-10T09:02:00.000Z" };

describe("checkout chart analytics", () => {
  it("matches the seeded incident totals and its absolute UTC bounds", () => {
    const { service, start, end, requests, failures } = dataset.demoSlice;
    const rows = chartRows(dataset, { service, start, end });
    expect(rows[0]?.time).toBe(Date.parse(start));
    expect(rows.at(-1)?.time).toBe(Date.parse(end) - 60_000);
    expect(summarizeSlice(dataset, { service, start, end })).toEqual({
      requests, failures, bucketCount: 24, errorRate: 0.084,
    });
  });

  it("sums service counts by UTC minute and weights multi-minute error rates by requests", () => {
    const filter = { service: "all", ...firstTwoMinutes } as const;
    expect(chartRows(dataset, filter)).toEqual([
      { time: Date.parse(dataset.start), requests: 2105, failures: 24, errorRate: 24 / 2105, checkoutP95: 192, paymentP95: 286 },
      { time: Date.parse(firstMinute.end), requests: 1917, failures: 32, errorRate: 32 / 1917, checkoutP95: 303, paymentP95: 334 },
    ]);
    expect(summarizeSlice(dataset, filter)).toEqual({
      bucketCount: 2, requests: 4022, failures: 56, errorRate: 56 / 4022,
    });
  });

  it("keeps independent reported latency series for all services and filters them by service", () => {
    expect(latencySeries("all")).toEqual([
      { service: "checkout", key: "checkoutP95" },
      { service: "payment", key: "paymentP95" },
    ]);
    expect(latencySeries("payment")).toEqual([{ service: "payment", key: "paymentP95" }]);
    expect(chartRows(dataset, { service: "payment", ...firstMinute })).toEqual([
      { time: Date.parse(dataset.start), requests: 1085, failures: 14, errorRate: 14 / 1085, checkoutP95: null, paymentP95: 286 },
    ]);
  });

  it("intersects the filter and zoom ranges using inclusive starts and exclusive ends", () => {
    const zoom = { start: firstMinute.end, end: firstTwoMinutes.end };
    expect(rangeWithin(zoom, firstTwoMinutes)).toBe(true);
    expect(rangeWithin(firstTwoMinutes, zoom)).toBe(false);
    expect(chartRows(dataset, { service: "checkout", ...firstTwoMinutes }, zoom)).toEqual([
      { time: Date.parse(zoom.start), requests: 1010, failures: 17, errorRate: 17 / 1010, checkoutP95: 303, paymentP95: null },
    ]);
    expect(chartRows(dataset, { service: "checkout", ...firstMinute }, zoom)).toEqual([]);
  });

  it("distinguishes an empty slice, zero requests and a genuine 0% error rate", () => {
    const empty = { start: "2026-10-10T09:00:05Z", end: "2026-10-10T09:00:55Z" };
    expect(summarizeSlice(dataset, { service: "checkout", ...empty })).toEqual({
      bucketCount: 0, requests: 0, failures: 0, errorRate: null,
    });

    function withFirstCheckout(requests: number): CheckoutDataset {
      return {
        ...dataset,
        buckets: dataset.buckets.map((bucket) => bucket.id === "checkout-000" ? { ...bucket, requests, failures: 0 } : bucket),
      };
    }

    const filter = { service: "checkout", ...firstMinute } as const;
    expect(chartRows(withFirstCheckout(0), filter)[0]?.errorRate).toBe(null);
    expect(summarizeSlice(withFirstCheckout(0), filter)).toEqual({
      bucketCount: 1, requests: 0, failures: 0, errorRate: null,
    });
    expect(summarizeSlice(withFirstCheckout(8), filter)).toEqual({
      bucketCount: 1, requests: 8, failures: 0, errorRate: 0,
    });
  });
});
