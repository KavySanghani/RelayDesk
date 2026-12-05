import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  actionSubmissionSchema, canonicalEntitySchema, canonicalJson, conflictResolutionSchema, conflictSchema,
  entityRegistry, highWaterSchema, limits, mutationSchema, normalizedScenarioInputsSchema,
  pullDeviceIdSchema, pullResponseSchema, pushFromSealedMutations, pushRequestEnvelopeSchema, pushRequestSchema,
  referencesWorkspaceChart, resumeResponseSchema, revisionSchema, sealedMutationSchema, serializeActionHashInput,
  revisionVectorSchema, serializeMutationHashInput, validSubmissionDecisionSchema, workspaceInputSchema,
} from "../src/index.js";

const workspaceId = "6f6aaf12-5d0e-4f62-82ed-ac5dd9ce6c31";
const mutationId = "51db2ab0-50c6-4d23-9b39-05b7d7eea003";
const deviceId = "d6b00a21-d596-4e7d-a55a-5d113aaa55dd";
const epoch = "88eeae01-3211-4938-8998-f6d51ec1dbf3";
const otherId = "7dff4491-0d47-48b7-a074-66f065a6c729";
const now = "2026-11-29T00:00:00.000Z";

const draftMutation = {
  mutationId,
  workspaceId,
  entityType: "document",
  entityId: workspaceId,
  operation: "patch",
  baseRevision: "9007199254740993",
  baseWorkspaceRevision: "1",
  payload: { body: "Draft with emoji 🛰" },
};

describe("shared domain contracts", () => {
  test("rejects unlisted keys and protects service-owned fields", () => {
    const workspace = { name: "Checkout reliability", objective: "Review the incident", rationale: "", datasetVersion: 1 };
    expect(workspaceInputSchema.safeParse(workspace).success).toBe(true);
    expect(workspaceInputSchema.safeParse({ ...workspace, ownerId: otherId }).success).toBe(false);
    expect(workspaceInputSchema.safeParse({ ...workspace, status: "active" }).success).toBe(false);
    expect(mutationSchema.safeParse(draftMutation).success).toBe(true);
    for (const key of ["ownerId", "userId", "role", "token"]) {
      expect(mutationSchema.safeParse({ ...draftMutation, [key]: otherId }).success).toBe(false);
    }
    expect(mutationSchema.safeParse({ ...draftMutation, mutationId: "not-uuid" }).success).toBe(false);
    expect(mutationSchema.safeParse({ ...draftMutation, entityId: otherId }).success).toBe(false);
    expect(mutationSchema.safeParse({ ...draftMutation, dependsOn: mutationId }).success).toBe(false);
    expect(entityRegistry.context.patch.safeParse({ lastEvent: null }).success).toBe(false);
    expect(entityRegistry.workflow.patch.safeParse({ stage: "submitted" }).success).toBe(false);
    expect(entityRegistry.workflow.patch.safeParse({ stage: "review", reviewRequired: false }).success).toBe(false);
    expect(entityRegistry.document.patch.safeParse({}).success).toBe(false);
  });

  test("keeps revisions as canonical PostgreSQL bigint strings and bounds text in bytes", () => {
    expect(revisionSchema.parse("9007199254740993")).toBe("9007199254740993");
    expect(revisionSchema.parse("9223372036854775807")).toBe("9223372036854775807");
    for (const value of ["0", "00", "01", "9223372036854775808", "-1", "1e3", 1]) {
      expect(revisionSchema.safeParse(value).success).toBe(false);
    }
    expect(highWaterSchema.parse("0")).toBe("0");
    const body = "🙂".repeat(4_096);
    expect(entityRegistry.document.full.safeParse({ body, format: "plain-text" }).success).toBe(true);
    expect(entityRegistry.document.full.safeParse({ body: `${body}?`, format: "plain-text" }).success).toBe(false);
    expect(entityRegistry.document.patch.safeParse({ body: "\u0000" }).success).toBe(false);
    expect(entityRegistry.document.patch.safeParse({ body: "\uD800" }).success).toBe(false);
  });

  test("keeps unfinished drafts without treating them as valid submissions or estimates", () => {
    const raw = { requests: "001.", currentRateBps: "1e", rollbackRateBps: "", targetedMitigationRateBps: "0" };
    const scenario = {
      raw, labels: { rollback: "", targetedMitigation: "" }, selectedOption: null, formulaVersion: 1, assumptions: "",
    };
    expect(entityRegistry.scenario.full.parse(scenario)).toEqual(scenario);
    expect(entityRegistry.scenario.full.safeParse({ ...scenario, raw: { ...raw, requests: "x".repeat(33) } }).success).toBe(false);
    expect(normalizedScenarioInputsSchema.safeParse(raw).success).toBe(false);
    const values = { requests: 1_000_000_000, currentRateBps: 10_000, rollbackRateBps: 0, targetedMitigationRateBps: 200 };
    expect(normalizedScenarioInputsSchema.safeParse(values).success).toBe(true);
    expect(normalizedScenarioInputsSchema.safeParse({ ...values, requests: 1_000_000_001 }).success).toBe(false);
    const decision = { option: null, recommendation: "", rationale: "", risks: "", reviewed: false };
    expect(entityRegistry.decision.full.parse(decision)).toEqual(decision);
    expect(validSubmissionDecisionSchema.safeParse(decision).success).toBe(false);
    expect(validSubmissionDecisionSchema.safeParse({
      option: "rollback", reviewed: true, recommendation: "Rollback", rationale: "Lower rate", risks: "Service restart",
    }).success).toBe(true);
  });

  test("checks workspace sibling references and keeps chart clocks outside the document", () => {
    expect(referencesWorkspaceChart({ selectedChartId: otherId }, new Set([workspaceId]))).toBe(false);
    expect(referencesWorkspaceChart({ selectedChartId: null }, new Set())).toBe(true);
    const chart = {
      entityType: "chart", entityId: otherId, workspaceId, kind: "errorRate", revision: "7",
      schemaVersion: 1, updatedAt: now, titleChangedRevision: "7", colorChangedRevision: "6",
      state: { title: "Error rate", color: "blue", toggles: { showGrid: true, showLegend: false } },
    };
    expect(canonicalEntitySchema.safeParse(chart).success).toBe(true);
    expect(canonicalEntitySchema.safeParse({ ...chart, schemaVersion: 2 }).success).toBe(false);
    expect(canonicalEntitySchema.safeParse({ ...chart, colorChangedRevision: "8" }).success).toBe(false);
    expect(canonicalEntitySchema.safeParse({ ...chart, colorChangedRevision: "no-number" }).success).toBe(false);
    expect(canonicalEntitySchema.safeParse({
      ...chart, state: { ...chart.state, colorChangedRevision: "6" },
    }).success).toBe(false);
  });
});

describe("synchronization and action wire contracts", () => {
  test("requires a single valid device identifier to issue a pull replay grant", () => {
    expect(pullDeviceIdSchema.parse(deviceId)).toBe(deviceId);
    expect(pullDeviceIdSchema.safeParse(undefined).success).toBe(false);
    expect(pullDeviceIdSchema.safeParse([deviceId, otherId]).success).toBe(false);
    expect(pullDeviceIdSchema.safeParse("not-a-device-id").success).toBe(false);
  });

  test("supports per-item validation and rejects over-limit wire data", () => {
    const batch = { deviceId, replayGrant: "signed.grant", mutations: [draftMutation, { mutationId }] };
    expect(pushRequestEnvelopeSchema.safeParse(batch).success).toBe(true);
    expect(pushRequestSchema.safeParse(batch).success).toBe(false);
    expect(pushRequestEnvelopeSchema.safeParse({
      ...batch, mutations: Array(limits.pushItems + 1).fill(draftMutation),
    }).success).toBe(false);
    expect(pushRequestEnvelopeSchema.safeParse({
      ...batch, mutations: [{ body: "x".repeat(limits.pushBytes) }],
    }).success).toBe(false);
    const change = {
      sequence: "9007199254740994", workspaceId, entityId: workspaceId,
      revision: "1", changedAt: now, entityType: "document", operation: "tombstone",
    };
    const page = {
      changes: [{ ...change, sequence: "9007199254740993" }, change],
      nextCursor: "signed.cursor", hasMore: false, epoch, replayGrant: "signed.grant",
    };
    expect(pullResponseSchema.safeParse(page).success).toBe(true);
    expect(pullResponseSchema.safeParse({ ...page, changes: page.changes.toReversed() }).success).toBe(false);
  });

  test("seals the original grant and epoch together with the request", () => {
    const seal = sealedMutationSchema.parse({ deviceId, replayGrant: "signed.original", epoch, mutation: draftMutation });
    const newGrant = sealedMutationSchema.parse({ ...seal, replayGrant: "signed.replacement" });
    expect(Object.isFrozen(seal.mutation.payload)).toBe(true);
    expect(pushFromSealedMutations([seal])).toMatchObject({ deviceId, replayGrant: "signed.original" });
    expect(() => pushFromSealedMutations([seal, newGrant])).toThrow(RangeError);
    expect(() => pushFromSealedMutations([seal, { ...seal, epoch: otherId }])).toThrow(RangeError);
  });

  test("requires epoch-bound affirmative confirmation and protects conflict replacements", () => {
    const expectedRefs = [{ entityType: "document", entityId: workspaceId, revision: "3" }];
    const confirmed = { actionId: mutationId, workspaceId, epoch, confirmed: true, expectedRefs };
    expect(actionSubmissionSchema.safeParse(confirmed).success).toBe(true);
    expect(actionSubmissionSchema.safeParse({ ...confirmed, epoch: undefined }).success).toBe(false);
    expect(actionSubmissionSchema.safeParse({ ...confirmed, confirmed: false }).success).toBe(false);
    expect(actionSubmissionSchema.safeParse({
      ...confirmed, expectedRefs: [{ ...expectedRefs[0], entityId: otherId }],
    }).success).toBe(false);
    expect(serializeActionHashInput(confirmed)).not.toBe(serializeActionHashInput({ ...confirmed, epoch: otherId }));
    expect(conflictResolutionSchema.safeParse({
      resolutionId: mutationId, reviewedRevision: "3", decision: "keepServer",
      replacement: { entityType: "document", payload: { body: "Discarded" } },
    }).success).toBe(false);
  });

  test("preserves an explicitly partial local conflict without borrowing server fields", () => {
    const conflict = {
      conflictId: otherId, workspaceId, sourceMutationId: mutationId, entityId: workspaceId,
      entityType: "document", baseSource: "client-unverified", base: null,
      local: { kind: "patch", patch: { body: "Offline draft" } },
      server: { body: "Server draft", format: "plain-text" }, reviewedRevision: "3",
      target: "active", status: "open", resolutionId: null, createdAt: now,
    };
    expect(conflictSchema.safeParse(conflict).success).toBe(true);
    expect(conflictSchema.safeParse({ ...conflict, local: { kind: "state", state: { body: "Offline draft" } } }).success).toBe(false);
  });

  test("validates available resume records against their advertised versions", () => {
    const resume = {
      role: "owner", epoch, readAt: now,
      manifest: {
        schemaVersion: 1, workspaceId, source: "server", highWater: "8",
        dataset: { id: "checkout-demo", version: 1 },
        refs: { context: "1", document: "2", workflow: "3", scenario: "1", decision: "1", operational: "1" },
        chartRefs: [], route: "studio", stage: "collect", selectedChartId: null, formulaVersion: 1,
        lastMeaningfulAction: null, lastMeaningfulActionSource: null,
        nextAction: "Review sample evidence", receiptId: null,
      },
      canonical: {
        workspace: { id: workspaceId, name: "Checkout", datasetVersion: 1, status: "active", revision: "1",
          createdAt: now, updatedAt: now },
        entities: [{
          entityType: "document", entityId: workspaceId, workspaceId,
          schemaVersion: 1, revision: "2", updatedAt: now,
          state: { body: "Saved draft", format: "plain-text" },
        }],
      },
    };
    expect(resumeResponseSchema.safeParse(resume).success).toBe(true);
    expect(resumeResponseSchema.safeParse({
      ...resume, manifest: { ...resume.manifest, refs: { ...resume.manifest.refs, document: "1" } },
    }).success).toBe(false);
    const activity = {
      ...resume.manifest,
      lastMeaningfulAction: "document_updated",
      lastMeaningfulActionSource: { entityType: "document", entityId: workspaceId, revision: "2", occurredAt: now },
    };
    expect(resumeResponseSchema.safeParse({ ...resume, manifest: activity }).success).toBe(true);
    for (const fields of [{ entityId: otherId }, { entityType: "scenario" }, { revision: "3" }, { revision: "bad" }]) {
      expect(resumeResponseSchema.safeParse({
        ...resume,
        manifest: { ...activity, lastMeaningfulActionSource: { ...activity.lastMeaningfulActionSource, ...fields } },
      }).success).toBe(false);
    }
  });
});

describe("canonical semantic hash input", () => {
  test("canonicalizes UUID case before reference comparison, deduplication, and hashing", () => {
    const alias = workspaceId.toUpperCase();
    expect(serializeMutationHashInput({ ...draftMutation, entityId: alias }))
      .toBe(serializeMutationHashInput(draftMutation));
    const ref = { entityType: "document", entityId: workspaceId, revision: "1" };
    expect(revisionVectorSchema.safeParse([ref, { ...ref, entityId: alias }]).success).toBe(false);
  });

  test("sorts recursively and preserves Unicode UTF-8, arrays, and explicit null", () => {
    const canonical = canonicalJson({ z: ["🙂", 4, null], a: { b: 3, a: 1 } });
    expect(canonical).toBe('{"a":{"a":1,"b":3},"z":["🙂",4,null]}');
    expect([...new TextEncoder().encode("🙂")]).toEqual([240, 159, 153, 130]);
    expect(canonicalJson({ values: [1, 2] })).not.toBe(canonicalJson({ values: [2, 1] }));
    expect(canonicalJson({ present: null })).not.toBe(canonicalJson({}));
    expect(() => canonicalJson({ missing: undefined })).toThrow(TypeError);
    expect(() => canonicalJson([Number.NaN])).toThrow(TypeError);
  });

  test("produces identical input across insertion order with distinct changed semantics", () => {
    const arranged = Object.fromEntries(Object.entries(draftMutation).toReversed());
    const first = serializeMutationHashInput(draftMutation);
    expect(first).toBe('{"mutation":{"baseRevision":"9007199254740993","baseWorkspaceRevision":"1","entityId":"6f6aaf12-5d0e-4f62-82ed-ac5dd9ce6c31","entityType":"document","mutationId":"51db2ab0-50c6-4d23-9b39-05b7d7eea003","operation":"patch","payload":{"body":"Draft with emoji 🛰"},"workspaceId":"6f6aaf12-5d0e-4f62-82ed-ac5dd9ce6c31"},"version":1}');
    const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
    expect(digest(serializeMutationHashInput(arranged))).toBe(digest(first));
    expect(digest(serializeMutationHashInput({ ...draftMutation, baseValue: null }))).not.toBe(digest(first));
    expect(digest(serializeMutationHashInput({ ...draftMutation, payload: { body: "Different" } }))).not.toBe(digest(first));
  });
});
