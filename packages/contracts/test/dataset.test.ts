import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkoutDatasetSchema } from "../src/dataset.js";

const source = JSON.parse(readFileSync(new URL("../../../db/seeds/checkout-v1.json", import.meta.url), "utf8"));

describe("checkout dataset integrity", () => {
  it("accepts the distributed dataset and its recomputed incident totals", () => {
    expect(checkoutDatasetSchema.safeParse(source).success).toBe(true);
  });

  it("rejects duplicate IDs, duplicate service rows and reversed minutes", () => {
    const repeatedId = structuredClone(source);
    repeatedId.buckets[1].id = repeatedId.buckets[0].id;
    const repeatedService = structuredClone(source);
    repeatedService.buckets[1].service = repeatedService.buckets[0].service;
    const outOfOrder = structuredClone(source);
    [outOfOrder.buckets[0], outOfOrder.buckets[2]] = [outOfOrder.buckets[2], outOfOrder.buckets[0]];
    for (const dataset of [repeatedId, repeatedService, outOfOrder]) {
      expect(checkoutDatasetSchema.safeParse(dataset).success).toBe(false);
    }
  });

  it("rejects a demo slice outside the bounds and changed incident totals", () => {
    const badRange = structuredClone(source);
    badRange.demoSlice.start = "2026-10-10T08:59:00.000Z";
    const wrongTotals = structuredClone(source);
    const row = wrongTotals.buckets.find((bucket: { timestamp: string; service: string }) =>
      bucket.timestamp === wrongTotals.demoSlice.start && bucket.service === wrongTotals.demoSlice.service);
    row.requests += 1;
    expect(checkoutDatasetSchema.safeParse(badRange).success).toBe(false);
    expect(checkoutDatasetSchema.safeParse(wrongTotals).success).toBe(false);
  });
});
