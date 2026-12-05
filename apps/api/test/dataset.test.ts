import { expect, test } from "vitest";
import { createCheckoutDataset, loadCheckoutDataset, serializedDataset } from "../src/domain/dataset.js";

test("reproduces the bounded synthetic fixture and its exact demo totals", () => {
  const data = createCheckoutDataset();
  expect(loadCheckoutDataset()).toEqual(data);
  expect(Buffer.byteLength(serializedDataset())).toBeLessThan(256 * 1024);
  expect(new Set(data.buckets.map((row) => row.id)).size).toBe(240);
  for (const service of ["checkout", "payment"]) {
    const rows = data.buckets.filter((row) => row.service === service);
    expect(rows).toHaveLength(120);
    expect(new Set(rows.map((row) => row.timestamp)).size).toBe(120);
    expect(rows.map((row) => row.timestamp)).toEqual(rows.map((row) => row.timestamp).sort());
  }
  const demo = data.buckets.filter((row) =>
    row.service === data.demoSlice.service &&
      row.timestamp >= data.demoSlice.start && row.timestamp < data.demoSlice.end);
  expect(demo.reduce((sum, row) => sum + row.requests, 0)).toBe(data.demoSlice.requests);
  expect(demo.reduce((sum, row) => sum + row.failures, 0)).toBe(data.demoSlice.failures);
});
