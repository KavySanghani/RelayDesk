import { z } from "zod";
import { boundedText, jsonWithinBytes, utcTimestampSchema } from "./scalars.js";

export const datasetBucketSchema = z.strictObject({
  id: boundedText(40, 1),
  service: z.enum(["checkout", "payment"]),
  timestamp: utcTimestampSchema,
  requests: z.int().min(0).max(1_000_000),
  failures: z.int().min(0).max(1_000_000),
  p95LatencyMs: z.int().min(0).max(60_000),
}).refine((row) => row.failures <= row.requests, "Failures cannot exceed requests.");

export const checkoutDatasetSchema = z.strictObject({
  id: z.literal("checkout-demo"),
  version: z.literal(1),
  synthetic: z.literal(true),
  start: utcTimestampSchema,
  end: utcTimestampSchema,
  bucketSeconds: z.literal(60),
  buckets: z.array(datasetBucketSchema).length(240),
  demoSlice: z.strictObject({
    service: z.literal("checkout"),
    start: utcTimestampSchema,
    end: utcTimestampSchema,
    requests: z.literal(24_000),
    failures: z.literal(2_016),
  }),
}).refine((data) => jsonWithinBytes(data, 256 * 1024), "Dataset exceeds the byte limit.")
  .superRefine(({ start, end, buckets, demoSlice }, context) => {
    const minute = 60_000;
    const startTime = Date.parse(start);
    const endTime = Date.parse(end);
    if (startTime % minute !== 0 || endTime - startTime !== 120 * minute) {
      context.addIssue({ code: "custom", path: ["end"], message: "Dataset must span 120 aligned UTC minutes." });
    }

    const ids = new Set<string>();
    let ordered = true;
    for (const [index, bucket] of buckets.entries()) {
      if (Date.parse(bucket.timestamp) !== startTime + Math.floor(index / 2) * minute
        || (index % 2 === 1 && bucket.service === buckets[index - 1]?.service)
        || ids.has(bucket.id)) ordered = false;
      ids.add(bucket.id);
    }
    if (!ordered) {
      context.addIssue({
        code: "custom", path: ["buckets"], message: "Each minute must have one ordered bucket per service and unique IDs.",
      });
    }

    const demoStart = Date.parse(demoSlice.start);
    const demoEnd = Date.parse(demoSlice.end);
    if (demoStart < startTime || demoEnd > endTime || demoStart >= demoEnd
      || demoStart % minute !== 0 || demoEnd % minute !== 0) {
      context.addIssue({ code: "custom", path: ["demoSlice"], message: "Demo range must align with the dataset bounds." });
      return;
    }
    let requests = 0;
    let failures = 0;
    for (const bucket of buckets) {
      const time = Date.parse(bucket.timestamp);
      if (bucket.service !== demoSlice.service || time < demoStart || time >= demoEnd) continue;
      requests += bucket.requests;
      failures += bucket.failures;
    }
    if (requests !== demoSlice.requests || failures !== demoSlice.failures) {
      context.addIssue({ code: "custom", path: ["demoSlice"], message: "Demo totals must match the selected buckets." });
    }
  });

export type CheckoutDataset = z.infer<typeof checkoutDatasetSchema>;
