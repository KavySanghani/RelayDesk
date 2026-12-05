import { expect, it } from "vitest";
import fixture from "../fixtures/recovery-digest-v1.json";
import {
  deriveRecoveryNextActionCode,
  recoveryDigestRequestSchema,
  recoveryDigestResponseSchema,
} from "../src/index.js";

const requestFields = {
  schemaVersion: fixture.schemaVersion,
  lastActionKind: "workspace_created",
  counts: { charts: 1 },
  sourceIds: fixture.sourceIds,
};

it.each(fixture.vectors)("derives $expected", ({ expected, ...fields }) => {
  const request = recoveryDigestRequestSchema.parse({ ...requestFields, ...fields });
  expect(deriveRecoveryNextActionCode(request)).toBe(expected);
  const digest = {
    schemaVersion: request.schemaVersion,
    method: "rules",
    nextActionCode: expected,
    sourceIds: request.sourceIds,
    generatedAt: "2026-12-04T00:00:00.123456Z",
  };
  expect(recoveryDigestResponseSchema.parse(digest)).toEqual(digest);
  expect(recoveryDigestResponseSchema.safeParse({ ...digest, sourceIds: ["draft"] }).success).toBe(false);
});

it("rejects extra inputs and duplicate identifiers", () => {
  const request = { ...requestFields, stage: "collect", unmetPrerequisites: [], reviewRequired: false };
  expect(recoveryDigestRequestSchema.safeParse({ ...request, body: "raw draft" }).success).toBe(false);
  expect(recoveryDigestRequestSchema.safeParse({
    ...request, sourceIds: [...fixture.sourceIds, ...fixture.sourceIds.map((id) => id.toUpperCase())],
  }).success).toBe(false);
});
