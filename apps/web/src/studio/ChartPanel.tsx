import { type ChangeEvent, useId, useMemo, useState } from "react";
import {
  Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import {
  type CheckoutDataset, type EntityPatch, chartColorSchema, chartStateSchema,
  serviceFilterSchema, utcTimestampSchema,
} from "@relaydesk/contracts";
import {
  type ChartDatum, type ChartEntity, type ChartOperationalState, type ChartRange, type ChartService,
  chartLabels, chartRows, latencySeries, rangeWithin, serviceLabels, summarizeChartRows,
} from "./chart-data.js";
import "./chart.css";

type OperationalPatch = Partial<ChartOperationalState>;

export type ChartPanelProps = {
  chart: ChartEntity | null;
  charts: readonly ChartEntity[];
  dataset: CheckoutDataset | null;
  operational: ChartOperationalState;
  readOnly: boolean;
  onOperationalChange(patch: OperationalPatch): void;
  onStyleChange(chartId: string, patch: EntityPatch<"chart">): void;
};

const colors = {
  blue: "#1d4ed8", indigo: "#4338ca", cyan: "#0e7490", teal: "#0f766e", amber: "#a05407", rose: "#be123c",
} satisfies Record<ChartEntity["state"]["color"], string>;

const number = new Intl.NumberFormat("en-US");
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });

function dateInputValue(utc: string): string {
  return new Date(utc).toISOString().slice(0, -1);
}

function utcValue(value: string): string | undefined {
  const parsed = utcTimestampSchema.safeParse(`${value}Z`);
  return parsed.success && Number.isFinite(Date.parse(parsed.data)) ? new Date(parsed.data).toISOString() : undefined;
}

function readUtcControl(input: HTMLInputElement | null, expected: string): string | undefined {
  const actual = input ? utcValue(input.value) : undefined;
  return actual !== undefined && Date.parse(actual) === Date.parse(expected) ? expected : actual;
}

export function readChartControls(root: ParentNode, state: ChartOperationalState, current: ChartEntity | null): unknown {
  const select = (name: string) => root.querySelector<HTMLSelectElement>(`select[data-chart-control="${name}"]`);
  const input = (name: string) => root.querySelector<HTMLInputElement>(`input[data-chart-control="${name}"]`);
  const chartId = select("kind")?.value;
  const series = select("series")?.value;
  const useZoom = input("use-zoom")?.checked;
  const zoomBounds = state.zoom ?? state.filters;
  return {
    selectedChartId: chartId === "" ? null : chartId,
    selectedSeries: series === "" ? null : series,
    filters: {
      service: select("service")?.value,
      start: readUtcControl(input("filter-start"), state.filters.start),
      end: readUtcControl(input("filter-end"), state.filters.end),
    },
    zoom: useZoom === true
      ? { start: readUtcControl(input("zoom-start"), zoomBounds.start), end: readUtcControl(input("zoom-end"), zoomBounds.end) }
      : useZoom === false ? null : undefined,
    style: chartId === "" || current === null ? null : {
      chartId: root.querySelector<HTMLFieldSetElement>("fieldset[data-chart-style-id]")?.dataset.chartStyleId,
      title: input("title")?.value,
      color: select("color")?.value,
      toggles: { showGrid: input("grid")?.checked, showLegend: input("legend")?.checked },
    },
  };
}

type RangeFieldsProps = {
  name: "filter" | "zoom";
  range: ChartRange;
  bounds: ChartRange | null;
  disabled: boolean;
  onChange(range: ChartRange): void;
};

function RangeFields({ name, range, bounds, disabled, onChange }: RangeFieldsProps) {
  const messageId = useId();
  const start = dateInputValue(range.start);
  const end = dateInputValue(range.end);
  const [draft, setDraft] = useState<{ base: ChartRange; start: string; end: string } | null>(null);
  const latest = draft?.base.start === range.start && draft.base.end === range.end ? draft : null;
  const values = latest ?? { start, end };
  const pendingStart = utcValue(values.start);
  const pendingEnd = utcValue(values.end);
  const invalid = latest !== null && (
    !pendingStart || !pendingEnd || !bounds || !rangeWithin({ start: pendingStart, end: pendingEnd }, bounds)
  );
  const rangeLabel = name === "filter" ? "Filter" : "Zoom";

  function update(edge: "start" | "end", value: string) {
    const next = { ...values, [edge]: value };
    setDraft({ base: range, ...next });
    const nextStart = utcValue(next.start);
    const nextEnd = utcValue(next.end);
    if (nextStart && nextEnd && bounds && rangeWithin({ start: nextStart, end: nextEnd }, bounds)) {
      onChange({ start: nextStart, end: nextEnd });
    }
  }

  return (
    <>
      <div className="chart-fields">
        <label>
          {rangeLabel} start (UTC)
          <input type="datetime-local" step="0.001" data-chart-control={`${name}-start`}
            value={values.start} min={bounds ? dateInputValue(bounds.start) : undefined}
            max={bounds ? dateInputValue(bounds.end) : undefined}
            disabled={disabled} aria-invalid={invalid} aria-describedby={invalid ? messageId : undefined}
            onChange={(event) => update("start", event.currentTarget.value)} />
        </label>
        <label>
          {rangeLabel} end (UTC)
          <input type="datetime-local" step="0.001" data-chart-control={`${name}-end`}
            value={values.end} min={bounds ? dateInputValue(bounds.start) : undefined}
            max={bounds ? dateInputValue(bounds.end) : undefined}
            disabled={disabled} aria-invalid={invalid} aria-describedby={invalid ? messageId : undefined}
            onChange={(event) => update("end", event.currentTarget.value)} />
        </label>
      </div>
      {invalid && !disabled && (
        <p className="chart-validation" id={messageId}>
          Enter a start before the end, within the {name === "filter" ? "dataset" : "filter"} range.
        </p>
      )}
    </>
  );
}

function ChartPreferences({ chart, readOnly, onStyleChange }: Pick<ChartPanelProps, "readOnly" | "onStyleChange"> & { chart: ChartEntity }) {
  const { title, color, toggles } = chart.state;
  const messageId = useId();
  const [draftTitle, setDraftTitle] = useState<string | null>(null);

  function updateTitle(event: ChangeEvent<HTMLInputElement>) {
    const parsed = chartStateSchema.shape.title.safeParse(event.currentTarget.value);
    setDraftTitle(parsed.success ? null : event.currentTarget.value);
    if (parsed.success && parsed.data !== title) onStyleChange(chart.entityId, { title: parsed.data });
  }

  return (
    <fieldset className="chart-group" disabled={readOnly} data-chart-style-id={chart.entityId}>
      <legend>Chart style</legend>
      <div className="chart-fields">
        <label>
          Chart title
          <input data-chart-control="title" value={draftTitle ?? title} onChange={updateTitle}
            aria-invalid={draftTitle !== null} aria-describedby={draftTitle !== null ? messageId : undefined} />
        </label>
        <label>
          Chart color
          <select aria-label="Chart color" data-chart-control="color" value={color} onChange={(event) => {
            const next = chartColorSchema.parse(event.currentTarget.value);
            if (next !== color) onStyleChange(chart.entityId, { color: next });
          }}>
            {chartColorSchema.options.map((token) => <option key={token} value={token}>{token[0]?.toUpperCase()}{token.slice(1)}</option>)}
          </select>
        </label>
      </div>
      {draftTitle !== null && <p className="chart-validation" id={messageId}>Use 1–80 characters for the chart title.</p>}
      <div className="chart-checks">
        <label>
          <input type="checkbox" checked={toggles.showGrid} data-chart-control="grid"
            onChange={(event) => onStyleChange(chart.entityId, { toggles: { ...toggles, showGrid: event.currentTarget.checked } })} />
          Show grid
        </label>
        <label>
          <input type="checkbox" checked={toggles.showLegend} data-chart-control="legend"
            onChange={(event) => onStyleChange(chart.entityId, { toggles: { ...toggles, showLegend: event.currentTarget.checked } })} />
          Show legend
        </label>
      </div>
    </fieldset>
  );
}

function Filters({ dataset, operational, readOnly, onOperationalChange }: Omit<ChartPanelProps, "chart" | "charts" | "onStyleChange">) {
  const { filters, zoom, selectedSeries } = operational;
  const [preset, setPreset] = useState(0);

  function updateRange(range: ChartRange) {
    if (range.start === filters.start && range.end === filters.end) return;
    onOperationalChange({
      filters: { ...filters, ...range },
      ...(zoom && !rangeWithin(zoom, range) ? { zoom: null } : {}),
    });
  }

  return (
    <>
      <fieldset className="chart-group" disabled={readOnly}>
        <legend>Filters</legend>
        <div className="chart-fields">
          <label>
            Service
            <select aria-label="Service" data-chart-control="service" value={filters.service} onChange={(event) => {
              onOperationalChange({ filters: { ...filters, service: serviceFilterSchema.parse(event.currentTarget.value) } });
            }}>
              {serviceFilterSchema.options.map((service) => <option key={service} value={service}>{serviceLabels[service]}</option>)}
            </select>
          </label>
          <label>
            Highlight P95 series
            <select aria-label="Highlight P95 series" data-chart-control="series" value={selectedSeries ?? ""} onChange={(event) => {
              const value = event.currentTarget.value;
              onOperationalChange({ selectedSeries: value === "" ? null : serviceFilterSchema.parse(value) });
            }}>
              <option value="">No highlight</option>
              {serviceFilterSchema.options.map((service) => <option key={service} value={service}>{serviceLabels[service]}</option>)}
            </select>
          </label>
        </div>
        <RangeFields key={preset} name="filter" range={filters} bounds={dataset} disabled={dataset === null} onChange={updateRange} />
        {dataset && (
          <div className="chart-presets">
            <button type="button" onClick={() => {
              setPreset((previous) => previous + 1);
              updateRange({ start: dataset.start, end: dataset.end });
            }}>Full dataset</button>
            <button type="button" onClick={() => {
              setPreset((previous) => previous + 1);
              updateRange({ start: dataset.demoSlice.start, end: dataset.demoSlice.end });
            }}>Incident window</button>
          </div>
        )}
      </fieldset>
      <fieldset className="chart-group" disabled={readOnly || dataset === null}>
        <legend>Time zoom</legend>
        <div className="chart-checks">
          <label>
            <input type="checkbox" data-chart-control="use-zoom" checked={zoom !== null} onChange={(event) => {
              onOperationalChange({ zoom: event.currentTarget.checked ? { start: filters.start, end: filters.end } : null });
            }} />
            Use zoom range
          </label>
        </div>
        <RangeFields key={zoom === null ? "off" : "on"} name="zoom" range={zoom ?? filters} bounds={filters}
          disabled={zoom === null} onChange={(range) => onOperationalChange({ zoom: range })} />
      </fieldset>
    </>
  );
}

function displayUtc(time: number): string {
  return `${new Date(time).toISOString().slice(0, -1).replace("T", " ").replace(/\.000$/, "")} UTC`;
}

function formatMetric(value: number | null, kind: ChartEntity["kind"]): string {
  if (value === null) return "Unavailable";
  if (kind === "errorRate") return percent.format(value);
  return kind === "latency" ? `${number.format(value)} ms` : number.format(value);
}

function ChartPlot({ rows, chart, service, selectedSeries }: {
  rows: ChartDatum[]; chart: ChartEntity; service: ChartService; selectedSeries: ChartOperationalState["selectedSeries"];
}) {
  const { kind, state } = chart;
  const color = colors[state.color];
  const lines = latencySeries(service);
  const firstTime = rows[0]?.time ?? 0;
  const lastTime = rows.at(-1)?.time ?? 0;
  const pad = firstTime === lastTime || kind === "requestVolume" ? 30_000 : 0;
  const domain: [number, number] = [firstTime - pad, lastTime + pad];
  const highlighted = (service: ChartService) => selectedSeries === "all" || selectedSeries === service;
  const xAxis = (
    <XAxis dataKey="time" type="number" domain={domain} ticks={rows.map((row) => row.time)} scale="time"
      tickFormatter={(time: number) => new Date(time).toISOString().slice(11, 16)}
      tick={{ fill: "#475569", fontSize: 12 }} minTickGap={26} />
  );
  const yAxis = (
    <YAxis width={62} allowDecimals={kind === "errorRate"} tick={{ fill: "#475569", fontSize: 12 }}
      tickFormatter={(value: number) => formatMetric(value, kind)} />
  );
  const grid = state.toggles.showGrid ? <CartesianGrid stroke="#dce3ee" vertical={false} /> : null;
  const tooltip = <Tooltip formatter={(value: number | undefined) => formatMetric(value ?? null, kind)}
    labelFormatter={(time) => displayUtc(Number(time))} />;
  const chartBox = kind === "requestVolume" ? (
    <BarChart data={rows} accessibilityLayer={false} margin={{ top: 12, right: 12 }}>
      {grid}{xAxis}{yAxis}{tooltip}
      <Bar dataKey="requests" name="Requests" fill={color} isAnimationActive={false}
        maxBarSize={28} radius={[3, 3, 0, 0]} />
    </BarChart>
  ) : (
    <LineChart data={rows} accessibilityLayer={false} margin={{ top: 12, right: 12 }}>
      {grid}{xAxis}{yAxis}{tooltip}
      {kind === "errorRate" ? (
        <Line dataKey="errorRate" name="Error rate" stroke={color} strokeWidth={2.5}
          dot={rows.length === 1} isAnimationActive={false} />
      ) : lines.map(({ service, key }) => (
        <Line key={key} dataKey={key} name={serviceLabels[service]} stroke={color}
          strokeWidth={highlighted(service) ? 4 : 2.5} strokeDasharray={service === "payment" ? "6 4" : "none"}
          dot={rows.length === 1} isAnimationActive={false} />
      ))}
    </LineChart>
  );

  return (
    <div aria-hidden="true">
      <div className="chart-plot">
        <ResponsiveContainer width="100%" height="100%">{chartBox}</ResponsiveContainer>
      </div>
      {state.toggles.showLegend && (
        <ul className="chart-legend" style={{ color }}>
          {kind === "latency" ? lines.map(({ key, service }) => (
            <li key={key} data-series={service} data-highlight={highlighted(service)}>
              <span />{serviceLabels[service]}
            </li>
          )) : <li data-series={kind}><span />{chartLabels[kind]}</li>}
        </ul>
      )}
    </div>
  );
}

function ChartDataTable({ rows, chart, service }: { rows: ChartDatum[]; chart: ChartEntity; service: ChartService }) {
  const kind = chart.kind;
  const lines = latencySeries(service);
  return (
    <details className="chart-table-details">
      <summary>Chart data table</summary>
      <div className="chart-table-scroll">
        <table>
          <caption>{chart.state.title} by minute</caption>
          <thead>
            <tr>
              <th scope="col">Time (UTC)</th>
              {kind !== "latency" && <th scope="col">Requests</th>}
              {kind === "errorRate" && <><th scope="col">Failures</th><th scope="col">Error rate</th></>}
              {kind === "latency" && lines.map(({ service, key }) => <th key={key} scope="col">{serviceLabels[service]} p95</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.time}>
                <th scope="row"><time dateTime={new Date(row.time).toISOString()}>{displayUtc(row.time)}</time></th>
                {kind !== "latency" && <td>{number.format(row.requests)}</td>}
                {kind === "errorRate" && <td>{number.format(row.failures)}</td>}
                {kind === "errorRate" && <td>{formatMetric(row.errorRate, kind)}</td>}
                {kind === "latency" && lines.map(({ key }) => <td key={key}>{formatMetric(row[key], kind)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function ChartEvidence({ dataset, chart, operational }: Pick<ChartPanelProps, "dataset" | "operational"> & { chart: ChartEntity }) {
  const { filters, zoom, selectedSeries } = operational;
  const rows = useMemo(() => dataset ? chartRows(dataset, filters, zoom) : [], [dataset, filters, zoom]);
  const { requests, failures, errorRate, bucketCount } = summarizeChartRows(rows);
  const titleId = useId();

  return (
    <section className="chart-evidence" id="chart-data" aria-labelledby={titleId} tabIndex={-1}>
      <div className="chart-evidence-header">
        <h2 id={titleId}>{chart.state.title}</h2>
        {dataset && <span>Synthetic dataset v{dataset.version}</span>}
      </div>
      {dataset === null ? <p>The workspace dataset is unavailable. Chart data could not be restored.</p> :
        bucketCount === 0 ? <p>No data in the selected time range.</p> : (
          <>
            <p className="chart-description">
              {serviceLabels[filters.service]} · {number.format(bucketCount)} minute {bucketCount === 1 ? "bucket" : "buckets"}.
              {chart.kind === "errorRate" && (
                <> {number.format(requests)} requests, {number.format(failures)} failures. Error rate {formatMetric(errorRate, chart.kind)}.</>
              )}
              {chart.kind === "requestVolume" && <> {number.format(requests)} requests.</>}
              {chart.kind === "latency" && (filters.service === "all"
                ? " Reported per-minute p95 latency for Checkout (solid) and Payment (dashed)."
                : " Reported per-minute p95 latency.")}
            </p>
            {(chart.kind !== "errorRate" || errorRate !== null) && (
              <ChartPlot rows={rows} chart={chart} service={filters.service} selectedSeries={selectedSeries} />
            )}
            <ChartDataTable rows={rows} chart={chart} service={filters.service} />
          </>
        )}
    </section>
  );
}

export function ChartPanel({ chart, charts, dataset, operational, readOnly, onOperationalChange, onStyleChange }: ChartPanelProps) {
  const selectedId = operational.selectedChartId === null ? "" : chart?.entityId ?? "";

  return (
    <div className="studio-chart">
      <section className="chart-controls" id="chart-controls" aria-label="Chart controls" tabIndex={-1}>
        <label className="chart-kind">
          Chart
          <select aria-label="Chart" data-chart-control="kind" value={selectedId} disabled={readOnly || charts.length === 0}
            onChange={(event) => onOperationalChange({ selectedChartId: event.currentTarget.value || null })}>
            <option value="">{charts[0] ? `Default chart (${chartLabels[charts[0].kind]})` : "No chart available"}</option>
            {charts.map(({ entityId, kind }) => <option key={entityId} value={entityId}>{chartLabels[kind]}</option>)}
          </select>
        </label>
        <Filters dataset={dataset} operational={operational} readOnly={readOnly} onOperationalChange={onOperationalChange} />
        {chart && <ChartPreferences key={chart.entityId} chart={chart} readOnly={readOnly} onStyleChange={onStyleChange} />}
      </section>
      {chart ? <ChartEvidence dataset={dataset} chart={chart} operational={operational} /> : <p>No chart is available.</p>}
    </div>
  );
}

export default ChartPanel;
