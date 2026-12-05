import { describe, expect, it } from "vitest";
import fixture from "../fixtures/scenario-formula-v1.json";
import { calculateScenario, scenarioEvaluateRequestSchema, scenarioEvaluateResponseSchema, scenarioFormulaVersion } from "../src/index.js";

describe("scenario formula fixture", () => {
  it("matches the supported formula version", () => {
    expect(fixture.formulaVersion).toBe(scenarioFormulaVersion);
  });

  it.each(fixture.vectors)("$name", ({ raw, expected, invalidWireInputs }) => {
    const calculate = calculateScenario(raw);
    expect(calculate).toEqual(expected);
    const request = scenarioEvaluateRequestSchema.safeParse({
      formulaVersion: fixture.formulaVersion,
      optionIds: ["rollback", "targetedMitigation"],
      inputs: calculate.valid ? calculate.inputs : invalidWireInputs,
    });
    expect(request.success).toBe(calculate.valid);
    if (calculate.valid) {
      const response = { formulaVersion: fixture.formulaVersion, results: calculate.results };
      expect(scenarioEvaluateResponseSchema.parse(response)).toEqual(response);
    }
  });

  it("requires precisely the raw inputs and rejects caller-provided results", () => {
    expect(calculateScenario({ requests: "42" }).valid).toBe(false);
    expect(calculateScenario({ ...fixture.vectors[0]?.raw, avoidedFailures: 999 }).valid).toBe(false);
  });
});
