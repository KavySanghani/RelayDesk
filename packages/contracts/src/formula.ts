import { z } from "zod";
import type { scenarioResultsSchema } from "./actions.js";
import {
  normalizedScenarioInputsSchema,
  rawScenarioInputsSchema,
  type scenarioStateSchema,
} from "./entities.js";

export type ScenarioState = z.infer<typeof scenarioStateSchema>;
export type RawScenarioInputs = z.infer<typeof rawScenarioInputsSchema>;
export type NormalizedScenarioInputs = z.infer<typeof normalizedScenarioInputsSchema>;
export type ScenarioResults = z.infer<typeof scenarioResultsSchema>;

export const scenarioFormulaVersion: ScenarioState["formulaVersion"] = 1;

export type ScenarioCalculation =
  | { valid: false; invalidFields: (keyof RawScenarioInputs)[] }
  | { valid: true; inputs: NormalizedScenarioInputs; results: ScenarioResults };

function invalidFields(error: z.ZodError<RawScenarioInputs | NormalizedScenarioInputs>): ScenarioCalculation {
  const problems = z.flattenError(error).fieldErrors;
  return {
    valid: false,
    invalidFields: rawScenarioInputsSchema.keyof().options.filter((field) => problems[field]),
  };
}

function parseInteger(raw: string): number {
  // Leading zeroes are valid. Whitespace, signs, decimals, and exponent notation are not.
  return raw.length > 0 && !/[^0-9]/u.test(raw) ? Number(raw) : Number.NaN;
}

function estimateFailures(requests: number, rateBps: number): number {
  // The largest supported numerator is 10^13, within the safe integer range.
  return Math.floor((requests * rateBps + 5_000) / 10_000);
}

export function calculateScenario(raw: unknown): ScenarioCalculation {
  const draft = rawScenarioInputsSchema.safeParse(raw);
  if (!draft.success) return invalidFields(draft.error);

  const normalized = normalizedScenarioInputsSchema.safeParse({
    requests: parseInteger(draft.data.requests),
    currentRateBps: parseInteger(draft.data.currentRateBps),
    rollbackRateBps: parseInteger(draft.data.rollbackRateBps),
    targetedMitigationRateBps: parseInteger(draft.data.targetedMitigationRateBps),
  });
  if (!normalized.success) return invalidFields(normalized.error);

  const inputs = normalized.data;
  const currentEstimatedFailures = estimateFailures(inputs.requests, inputs.currentRateBps);
  const rollbackFailures = estimateFailures(inputs.requests, inputs.rollbackRateBps);
  const mitigationFailures = estimateFailures(inputs.requests, inputs.targetedMitigationRateBps);
  return {
    valid: true,
    inputs,
    results: {
      currentEstimatedFailures,
      rollback: {
        estimatedFailures: rollbackFailures,
        avoidedFailures: currentEstimatedFailures - rollbackFailures,
      },
      targetedMitigation: {
        estimatedFailures: mitigationFailures,
        avoidedFailures: currentEstimatedFailures - mitigationFailures,
      },
    },
  };
}
