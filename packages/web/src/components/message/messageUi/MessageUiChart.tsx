import { useLayoutEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Text, helperText } from "@botiverse/raft-ui";
import { chartTicks, readChartProps } from "./chartContract";
import type { ChartFormat, ChartSpec, ChartType } from "./chartContract";
import type { MessageId } from "../../../i18n/messages/en";

// The chart a generated view may use (`<Chart>`, chartContract.ts). raft-ui
// has no chart component and the repo no chart library: hand-drawn SVG on
// design-system tokens, as the Usage tab's bars are (AgentUsageDayBars).
// Raft draws every mark, so a view gives it data only: no events, no
// children, no style. Whatever a view passes is read by readChartProps; a
// chart that can't be drawn is one line saying why, never a throw.
//
// One hue per series, in a fixed order that follows the series' position in
// `y` (never its rank): steps of raft-ui's palette, the same in light and
// dark, chosen with the data-viz palette check (neighbours stay apart under
// protan and deutan simulation; each is at least 3:1 on the card in dark, and
// in light all but cyan, 2.9:1, which is why two or more series always have a
// legend and every chart a table for screen readers).
const SERIES_COLORS = [
  "var(--palette-lavender-600)",
  "var(--palette-orange-600)",
  "var(--palette-pink-500)",
  "var(--palette-yellow-600)",
  "var(--palette-cyan-500)",
  "var(--palette-red-500)",
] as const;

const KIND_LABEL = {
  line: "message.messageUi.chart.kind.line",
  bar: "message.messageUi.chart.kind.bar",
  area: "message.messageUi.chart.kind.area",
} as const satisfies Record<ChartType, MessageId>;

const FALLBACK_WIDTH = 480; // before the first measure, and where nothing measures (tests)
const MIN_WIDTH = 200;
const TOP = 8;
const RIGHT = 8;
const BOTTOM = 24;
const TICK_CHAR = 6.7; // an 11px mono digit
const X_LABEL_SLOT = 56;
const X_LABEL_CHARS = 9;
const MARKERS_UP_TO = 40; // rows; past it a line has no dots

function useWidth(): [(element: HTMLDivElement | null) => void, number] {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!element) return;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [setElement, width];
}

function useValueFormat(format: ChartFormat): (value: number) => string {
  const { formatNumber } = useIntl();
  return useMemo(() => {
    if (format === "compact") return (value) => formatNumber(value, { notation: "compact", maximumFractionDigits: 1 });
    if (format === "percent") return (value) => `${formatNumber(value, { maximumFractionDigits: 1 })}%`;
    return (value) => formatNumber(value, { maximumFractionDigits: 2 });
  }, [format, formatNumber]);
}

/** The value axis: from zero for bars and areas (and for lines that sit near it), else around the data. */
function valueDomain(spec: ChartSpec): { ticks: number[]; low: number; high: number } {
  const values: number[] = [];
  if (spec.stacked) {
    spec.labels.forEach((_, row) => values.push(spec.series.reduce((sum, one) => sum + (one.values[row] ?? 0), 0)));
  } else {
    for (const one of spec.series) for (const value of one.values) if (value !== null) values.push(value);
  }
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (spec.type !== "line" || (low >= 0 && low < high * 0.6) || (high <= 0 && high > low * 0.6)) {
    low = Math.min(0, low);
    high = Math.max(0, high);
  }
  if (low === high) {
    if (low === 0) high = 1;
    else if (low > 0) low = 0;
    else high = 0;
  }
  const ticks = chartTicks(low, high);
  return { ticks, low: Math.min(low, ticks[0]!), high: Math.max(high, ticks[ticks.length - 1]!) };
}

/** A bar from the baseline `from` to its value `to`, rounded at the value's end only. */
function barPath(x: number, from: number, to: number, width: number): string {
  const radius = Math.min(4, width / 2, Math.abs(to - from));
  const turn = to < from ? radius : -radius;
  return `M${x},${from}V${to + turn}Q${x},${to} ${x + radius},${to}H${x + width - radius}Q${x + width},${to} ${x + width},${to + turn}V${from}Z`;
}

/** A line through the points, broken where a row has no value. */
function linePath(points: ({ x: number; y: number } | null)[]): string {
  let path = "";
  let drawing = false;
  for (const point of points) {
    if (!point) {
      drawing = false;
      continue;
    }
    path += `${drawing ? "L" : "M"}${point.x.toFixed(1)},${point.y.toFixed(1)}`;
    drawing = true;
  }
  return path;
}

function short(text: string, chars: number): string {
  return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
}

function Swatch({ color }: { color: string }) {
  return <span aria-hidden="true" className="inline-block size-2.5 shrink-0 rounded-[3px]" style={{ background: color }} />;
}

function ChartPlot({ spec }: { spec: ChartSpec }) {
  const { formatMessage, formatList } = useIntl();
  const formatValue = useValueFormat(spec.format);
  const [measure, measured] = useWidth();
  const width = Math.max(MIN_WIDTH, measured || FALLBACK_WIDTH);
  const { height, series, labels } = spec;
  const rows = labels.length;

  const { ticks, low, high } = valueDomain(spec);
  const tickLabels = ticks.map(formatValue);
  const left = Math.min(72, Math.max(28, Math.max(...tickLabels.map((label) => label.length)) * TICK_CHAR + 10));
  const plotWidth = width - left - RIGHT;
  const plotHeight = height - TOP - BOTTOM;
  const yOf = (value: number) => TOP + plotHeight * (1 - (value - low) / (high - low));
  const band = plotWidth / rows;
  const xOf = (row: number) => left + band * (row + 0.5);
  const baseline = yOf(Math.min(Math.max(0, low), high));
  const labelEvery = Math.max(1, Math.ceil(rows / Math.max(1, Math.floor(plotWidth / X_LABEL_SLOT))));
  const markName = (name: string, row: number, value: number) => formatMessage(
    { id: "message.messageUi.chart.mark" },
    { series: name, label: labels[row] || String(row + 1), value: formatValue(value) },
  );

  const marks: ReactNode[] = [];
  if (spec.type === "bar") {
    const group = Math.min(band * 0.72, spec.stacked ? 40 : 40 * series.length);
    const gap = !spec.stacked && group / series.length >= 5 ? 2 : 0;
    const barWidth = spec.stacked ? group : Math.max(1, (group - gap * (series.length - 1)) / series.length);
    labels.forEach((_, row) => {
      let stackedTo = 0;
      series.forEach((one, index) => {
        const value = one.values[row];
        if (value === null || value === undefined) return;
        const x = xOf(row) - group / 2 + (spec.stacked ? 0 : index * (barWidth + gap));
        const from = spec.stacked ? yOf(stackedTo) : baseline;
        const to = spec.stacked ? yOf(stackedTo + value) : yOf(value);
        stackedTo += value;
        if (from === to) return;
        // A stacked segment stops 2px short of the next one: the card shows between them.
        const path = spec.stacked
          ? `M${x},${from}H${x + barWidth}V${Math.min(from, to + 2)}H${x}Z`
          : barPath(x, from, to, barWidth);
        marks.push(
          <path key={`${one.key}:${row}`} d={path} fill={SERIES_COLORS[index]} data-chart-mark="bar" data-series={one.key}>
            <title>{markName(one.key, row, value)}</title>
          </path>,
        );
      });
    });
  } else {
    const floors = labels.map(() => 0);
    series.forEach((one, index) => {
      const color = SERIES_COLORS[index];
      const points = one.values.map((value, row) => {
        if (spec.stacked) return { x: xOf(row), y: yOf(floors[row]! + (value ?? 0)) };
        return value === null ? null : { x: xOf(row), y: yOf(value) };
      });
      if (spec.type === "area") {
        // One filled shape per unbroken run, down to the baseline (or to the series under it).
        let run: number[] = [];
        const close = () => {
          if (run.length > 0) {
            const top = run.map((row) => `${points[row]!.x.toFixed(1)},${points[row]!.y.toFixed(1)}`);
            const bottom = run.slice().reverse().map((row) => `${xOf(row).toFixed(1)},${(spec.stacked ? yOf(floors[row]!) : baseline).toFixed(1)}`);
            marks.push(
              <polygon key={`${one.key}:area:${run[0]}`} points={[...top, ...bottom].join(" ")} fill={color} opacity={spec.stacked ? 0.45 : 0.18} data-chart-mark="area" data-series={one.key} />,
            );
          }
          run = [];
        };
        points.forEach((point, row) => (point ? run.push(row) : close()));
        close();
      }
      marks.push(
        <path key={`${one.key}:line`} d={linePath(points)} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" data-chart-mark="line" data-series={one.key} />,
      );
      if (rows <= MARKERS_UP_TO) {
        points.forEach((point, row) => {
          const value = one.values[row];
          if (!point || value === null || value === undefined) return;
          marks.push(
            <circle key={`${one.key}:${row}`} cx={point.x} cy={point.y} r={3} fill={color} stroke="var(--layer-card)" strokeWidth={1.5} data-chart-mark="point" data-series={one.key}>
              <title>{markName(one.key, row, value)}</title>
            </circle>,
          );
        });
      }
      if (spec.stacked) one.values.forEach((value, row) => { floors[row] = floors[row]! + (value ?? 0); });
    });
  }

  const kind = formatMessage({ id: KIND_LABEL[spec.type] });
  const summary = formatMessage(
    { id: "message.messageUi.chart.summary" },
    { kind, series: formatList(series.map((one) => one.key), { type: "conjunction" }), rows },
  );
  const name = spec.title ? `${spec.title}. ${summary}` : summary;

  return (
    <div ref={measure} className="flex min-w-0 flex-col gap-2 font-sans text-foreground" data-message-ui-chart={spec.type}>
      {spec.title ? <div className="text-callout font-semibold wrap-break-word">{spec.title}</div> : null}
      {spec.yLabel ? <div className="text-caption wrap-break-word" data-chart-y-label="">{spec.yLabel}</div> : null}
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={name} className="block max-w-full">
        {ticks.map((tick, index) => (
          <g key={tick} data-chart-tick="y">
            <line x1={left} x2={width - RIGHT} y1={Math.round(yOf(tick)) + 0.5} y2={Math.round(yOf(tick)) + 0.5} stroke={tick === 0 ? "var(--line-strong)" : "var(--line-hairline)"} />
            <text x={left - 6} y={yOf(tick) + 4} textAnchor="end" className="fill-foreground font-mono text-[11px]">{tickLabels[index]}</text>
          </g>
        ))}
        {marks}
        {labels.map((label, row) => (row % labelEvery === 0 && label ? (
          <text key={row} x={xOf(row)} y={height - 7} textAnchor="middle" className="fill-foreground font-sans text-[11px]" data-chart-tick="x">
            {short(label, X_LABEL_CHARS)}
          </text>
        ) : null))}
      </svg>
      {series.length > 1 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption" data-chart-legend="">
          {series.map((one, index) => (
            <span key={one.key} className="inline-flex min-w-0 items-center gap-1.5">
              <Swatch color={SERIES_COLORS[index]!} />
              <span className="min-w-0 truncate">{one.key}</span>
            </span>
          ))}
        </div>
      ) : null}
      {spec.totalRows > rows ? (
        <Text.Sans size="caption" variant="muted" data-chart-truncated="">
          {helperText(formatMessage({ id: "message.messageUi.chart.truncated" }, { shown: rows, total: spec.totalRows }), { why: "consequence", about: "generated view" })}
        </Text.Sans>
      ) : null}
      {/* The same numbers for a screen reader: the marks above are one image. */}
      <table className="sr-only">
        <caption>{name}</caption>
        <thead>
          <tr>
            <th scope="col">{formatMessage({ id: "message.messageUi.chart.category" })}</th>
            {series.map((one) => <th key={one.key} scope="col">{one.key}</th>)}
          </tr>
        </thead>
        <tbody>
          {labels.map((label, row) => (
            <tr key={row}>
              <th scope="row">{label || row + 1}</th>
              {series.map((one) => {
                const value = one.values[row];
                return <td key={one.key}>{value === null || value === undefined ? "" : formatValue(value)}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** `<Chart>` in a generated view. Its props are whatever the view passed. */
export function MessageUiChart(props: Record<string, unknown>) {
  const { formatMessage } = useIntl();
  const read = readChartProps(props);
  if (!read.ok) {
    return (
      <p role="note" className="m-0 font-sans text-caption text-foreground" data-message-ui-chart="invalid">
        {formatMessage({ id: "message.messageUi.chart.invalid" }, { reason: read.reason })}
      </p>
    );
  }
  return <ChartPlot spec={read.spec} />;
}
