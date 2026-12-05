import {
  calculateScenario,
  normalizedScenarioInputsSchema,
  type RawScenarioInputs,
  scenarioFormulaVersion,
  scenarioOptionSchema,
  scenarioStateSchema,
  type ScenarioState,
} from "@relaydesk/contracts";
import { useId, useState } from "react";
import "./scenario.css";

type Option = keyof ScenarioState["labels"];

const rawFields = [
  { key: "requests", label: "Request count" },
  { key: "currentRateBps", label: "Current failure rate (bps)" },
  { key: "rollbackRateBps", label: "Rollback failure rate (bps)" },
  { key: "targetedMitigationRateBps", label: "Targeted mitigation failure rate (bps)" },
] as const satisfies ReadonlyArray<{ key: keyof RawScenarioInputs; label: string }>;

const optionNames: Record<Option, string> = {
  rollback: "Rollback",
  targetedMitigation: "Targeted mitigation",
};

const formatInteger = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const rawInputLimit = 32;

function capCharacters(value: string, limit: number): string {
  const characters = Array.from(value);
  return characters.length <= limit ? value : characters.slice(0, limit).join("");
}

export type ScenarioPanelProps = {
  scenario: ScenarioState;
  disabled: boolean;
  datasetDefaults: Pick<RawScenarioInputs, "requests" | "currentRateBps"> | null;
  onPatch: (patch: Partial<Omit<ScenarioState, "formulaVersion">>) => void;
};

export function readScenarioControls(root: ParentNode): unknown {
  const readValue = (name: string) => root.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    `[name="scenario-${name}"]`,
  )?.value;
  const selectedOption = readValue("option");
  const formulaMarker = root.querySelector<HTMLElement>("[data-scenario-formula-version]");
  const formulaVersion = formulaMarker?.dataset.scenarioFormulaVersion;
  const state = scenarioStateSchema.safeParse({
    raw: Object.fromEntries(rawFields.map(({ key }) => [key, readValue(key)])),
    labels: Object.fromEntries(scenarioOptionSchema.options.map((option) => [option, readValue(`label-${option}`)])),
    selectedOption: selectedOption === "" ? null : selectedOption,
    assumptions: readValue("assumptions"),
    formulaVersion: formulaVersion === String(scenarioFormulaVersion) ? scenarioFormulaVersion : undefined,
  });
  return state.success ? state.data : null;
}

export function ScenarioPanel({ scenario, disabled, datasetDefaults, onPatch }: ScenarioPanelProps) {
  const id = useId();
  const [oversizedField, setOversizedField] = useState<keyof RawScenarioInputs | null>(null);
  const calculation = calculateScenario(scenario.raw);
  const results = calculation.valid ? calculation.results : null;

  return (
    <section id="scenario-editor" className="card scenario-panel" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>Scenario calculator</h2>
      <p className="quiet" id={`${id}-rate-help`}>Use whole numbers. 100 basis points (bps) equal 1%.</p>
      {datasetDefaults ? (
        <div className="scenario-defaults">
          <p className="quiet">
            Current filters contain {formatInteger.format(Number(datasetDefaults.requests))} requests at a rounded
            failure rate of {formatInteger.format(Number(datasetDefaults.currentRateBps))} bps.
          </p>
          <button className="button button-secondary" type="button" disabled={disabled}
            onClick={() => {
              setOversizedField(null);
              onPatch({ raw: { ...scenario.raw, ...datasetDefaults } });
            }}>
            Use dataset defaults
          </button>
        </div>
      ) : <p className="quiet">Dataset defaults are unavailable for the current filters.</p>}

      <fieldset className="scenario-grid" disabled={disabled}>
        <legend>Failure rate assumptions</legend>
        {rawFields.map(({ key, label }) => {
          const invalid = !calculation.valid && calculation.invalidFields.includes(key);
          const oversized = oversizedField === key;
          const showError = oversized || (invalid && scenario.raw[key] !== "");
          const max = normalizedScenarioInputsSchema.shape[key].maxValue;
          return (
            <div className="scenario-field" key={key}>
              <label htmlFor={`${id}-${key}`}>{label}</label>
              <input
                id={`${id}-${key}`} name={`scenario-${key}`} type="text" inputMode="numeric"
                value={scenario.raw[key]} aria-invalid={showError || undefined}
                aria-describedby={showError ? `${id}-${key}-error` : `${id}-rate-help`}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (Array.from(value).length > rawInputLimit) {
                    setOversizedField(key);
                    return;
                  }
                  setOversizedField(null);
                  onPatch({ raw: { ...scenario.raw, [key]: value } });
                }}
              />
              {showError && (
                <p className="error-message" id={`${id}-${key}-error`}>
                  {oversized
                    ? `Use up to ${rawInputLimit} characters. The previous value was kept.`
                    : `Enter a whole number from 0 to ${max?.toLocaleString("en-US")}.`}
                </p>
              )}
            </div>
          );
        })}
      </fieldset>

      <fieldset className="scenario-grid" disabled={disabled}>
        <legend>Option details</legend>
        {scenarioOptionSchema.options.map((option) => (
          <label className="scenario-field" key={option}>
            {optionNames[option]} label (optional)
            <input name={`scenario-label-${option}`} value={scenario.labels[option]} onChange={(event) => {
              const value = capCharacters(event.currentTarget.value, 80);
              onPatch({ labels: { ...scenario.labels, [option]: value } });
            }} />
          </label>
        ))}
        <label className="scenario-field">
          Preferred option
          <select name="scenario-option" aria-label="Preferred option" value={scenario.selectedOption ?? ""} onChange={(event) => {
            const value = event.currentTarget.value;
            const option = scenarioOptionSchema.safeParse(value);
            if (option.success || value === "") onPatch({ selectedOption: option.success ? option.data : null });
          }}>
            <option value="">Select an option</option>
            {scenarioOptionSchema.options.map((option) => (
              <option key={option} value={option}>{optionNames[option]}</option>
            ))}
          </select>
        </label>
        <label className="scenario-field scenario-assumptions">
          Assumptions
          <textarea name="scenario-assumptions" aria-label="Assumptions" rows={3} value={scenario.assumptions} onChange={(event) => {
            onPatch({ assumptions: capCharacters(event.currentTarget.value, 1_000) });
          }} />
        </label>
      </fieldset>

      <div className="scenario-summary">
        <h3>Estimated failures</h3>
        {results ? (
          <>
            <p>Current estimate <strong>{formatInteger.format(results.currentEstimatedFailures)}</strong></p>
            <dl className="scenario-grid">
              {scenarioOptionSchema.options.map((option) => {
                const { estimatedFailures, avoidedFailures } = results[option];
                return (
                  <div className="scenario-estimate" key={option}>
                    <dt>{optionNames[option]}{scenario.labels[option] && ` (${scenario.labels[option]})`}</dt>
                    <dd>
                      <strong>{formatInteger.format(estimatedFailures)}</strong> estimated failures
                      <span className={avoidedFailures < 0 ? "error-message" : "quiet"}>
                        {formatInteger.format(avoidedFailures)} failures avoided
                        {avoidedFailures < 0 && " (more failures)"}
                      </span>
                    </dd>
                  </div>
                );
              })}
            </dl>
          </>
        ) : <p className="quiet">Enter a valid request count and all three rates to see estimates.</p>}
        <p className="quiet" data-scenario-formula-version={scenarioFormulaVersion}>
          Formula v{scenarioFormulaVersion} multiplies requests by the rate in bps, divides by 10,000, and rounds
          half up. Failures avoided equals the current estimate minus the option estimate.
        </p>
      </div>
    </section>
  );
}
