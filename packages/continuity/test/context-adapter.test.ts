import { describe, expect, it } from "vitest";
import { adapterRegistry } from "../src/adapters/registry.js";
import type { AdapterValues } from "../src/adapters/types.js";

const workspaceId = "112c3324-4690-40a5-95b1-89febc8db2b8";
const saved: AdapterValues["context"] = {
  objective: "Investigate the checkout incident",
  rationale: "<strong>Review the evidence</strong>",
  observation: "",
  hypothesis: "",
  lastCompleted: null,
  nextAction: null,
  evidenceReviewed: false,
  lastEvent: { type: "workspace_created", sourceRevision: "1", occurredAt: "2026-11-30T00:00:00.000Z" },
};

describe("context adapter", () => {
  it("uses canonical editable context patches and capture timing", () => {
    const patch = { rationale: saved.rationale, nextAction: null };
    expect(adapterRegistry.context.capture(patch, { workspaceId })).toEqual([
      { entityId: workspaceId, workspaceId, entityType: "context", payload: patch },
    ]);
    expect(adapterRegistry.context.triggerFor(patch)).toBe("debounce");
    expect(adapterRegistry.context.triggerFor({ evidenceReviewed: true })).toBe("immediate");
  });

  it("rejects invalid text and changes to committed provenance and completed step", () => {
    for (const patch of [{ objective: "" }, { observation: "x".repeat(2_001) }, { lastEvent: null }, { lastCompleted: "collect" }]) {
      expect(() => adapterRegistry.context.capture(patch, { workspaceId })).toThrow();
    }
  });

  it("requires committed provenance to match readback", () => {
    const plan = adapterRegistry.context.restore(saved, {});
    const verified = adapterRegistry.context.verify(saved, plan, { ...saved, lastEvent: null });
    expect(verified.find((entry) => entry.key === "rationale")?.status).toBe("exact");
    expect(verified.find((entry) => entry.key === "lastEvent")?.status).toBe("failed");
  });
});
