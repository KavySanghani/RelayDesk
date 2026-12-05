import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkoutDatasetSchema } from "@relaydesk/contracts";
import { checkoutDatasetV1 } from "./workspaces.js";

const minute = 60_000;
const incidentStart = 36;
const incidentEnd = 60;
const fixtureSeed = 0x52454c59;
const startTime = Date.parse(checkoutDatasetV1.start);
export const fixtureLocation = new URL("../../../../db/seeds/checkout-v1.json", import.meta.url);

export function createCheckoutDataset() {
  let seed = fixtureSeed;
  function integer(maximum: number) {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed % maximum;
  }
  const buckets = Array.from({ length: 120 }, (_, index) => {
    const timestamp = new Date(startTime + index * minute).toISOString();
    const incident = index >= incidentStart && index < incidentEnd;
    return (["checkout", "payment"] as const).map((service) => {
      const demo = incident && service === "checkout";
      const requests = demo ? 1_000 : 760 + integer(360);
      return {
        id: `${service}-${String(index).padStart(3, "0")}`,
        service,
        timestamp,
        requests,
        failures: demo ? 84 : (incident ? 30 : 8) + integer(15),
        p95LatencyMs: (incident ? 540 : 180) + integer(155),
      };
    });
  }).flat();
  return checkoutDatasetSchema.parse({
    id: "checkout-demo",
    version: 1,
    synthetic: true,
    start: checkoutDatasetV1.start,
    end: checkoutDatasetV1.end,
    bucketSeconds: 60,
    buckets,
    demoSlice: {
      service: "checkout", start: new Date(startTime + incidentStart * minute).toISOString(),
      end: new Date(startTime + incidentEnd * minute).toISOString(), requests: 24_000, failures: 2_016,
    },
  });
}

export function serializedDataset(): string {
  return `${JSON.stringify(createCheckoutDataset())}\n`;
}

export function fixtureChecksum(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

export function loadCheckoutDataset() {
  const saved = readFileSync(fixtureLocation, "utf8");
  if (saved !== serializedDataset()) throw new Error("Synthetic dataset fixture does not match its seed.");
  return checkoutDatasetSchema.parse(JSON.parse(saved));
}
