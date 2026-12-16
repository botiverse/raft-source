// The one component a generated view may use besides HTML, CSS and SVG
// (docs/contracts/message-gen-ui.md; the name and its rules are
// MESSAGE_UI_COMPONENT_POLICY in packages/shared messageUi.ts): what an agent
// writes (`CHART_SIGNATURE`, shown to it with the authoring guide) and how the
// web reads it (`readChartProps`). Its props are an agent's: every one is
// checked here, and a chart that can't be drawn says why instead of throwing.
//
// No React and no web imports, so this file can move to packages/shared when
// the agent guide needs it.

export const CHART_TYPES = ["line", "bar", "area"] as const;
export type ChartType = (typeof CHART_TYPES)[number];
export const CHART_FORMATS = ["number", "percent", "compact"] as const;
export type ChartFormat = (typeof CHART_FORMATS)[number];

export const CHART_LIMITS = {
  /** Rows drawn; the rest are left out and the chart says so. */
  maxRows: 500,
  maxSeries: 6,
  minHeight: 120,
  maxHeight: 360,
  defaultHeight: 220,
  /** Characters kept of a title, an axis label or a series name. */
  maxLabelLength: 120,
} as const;

/** The props as an agent writes them, for the authoring guide (Sprout's `signature`). */
export const CHART_SIGNATURE = [
  'type: "line" | "bar" | "area"',
  `data: Array<Record<string, string | number>> (at most ${CHART_LIMITS.maxRows} rows)`,
  "x: string (the key of each row's label)",
  `y: string | string[] (1 to ${CHART_LIMITS.maxSeries} keys of numeric values, one series each)`,
  "title?: string",
  `height?: number (${CHART_LIMITS.minHeight} to ${CHART_LIMITS.maxHeight}, default ${CHART_LIMITS.defaultHeight})`,
  "stacked?: boolean (bar and area; values must not be negative)",
  "yLabel?: string",
  'format?: "number" | "percent" | "compact" (percent: 42 reads 42%)',
].join(", ");

export const CHART_DESCRIPTION = "A line, bar or area chart of rows of data, drawn by Raft in its own colours: no events, no children, no style.";

export interface ChartSpec {
  type: ChartType;
  /** The label of each row, in order. */
  labels: string[];
  /** One per `y` key; `values[i]` is row i's value, null where the row has none. */
  series: { key: string; values: (number | null)[] }[];
  title: string | null;
  yLabel: string | null;
  height: number;
  stacked: boolean;
  format: ChartFormat;
  /** Rows the data had; more than `labels.length` when the cap cut it. */
  totalRows: number;
}

export type ChartRead = { ok: true; spec: ChartSpec } | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function label(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text ? text.slice(0, CHART_LIMITS.maxLabelLength) : null;
}

function numberOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The chart to draw for the props a view gave, or why none can be drawn. The
 * reason is a short English sentence for the view's author: a reader sees it
 * after "Chart can't be drawn:".
 */
export function readChartProps(props: unknown): ChartRead {
  if (!isRecord(props)) return { ok: false, reason: "no props" };
  const type = props.type;
  if (typeof type !== "string" || !(CHART_TYPES as readonly string[]).includes(type)) {
    return { ok: false, reason: 'type must be "line", "bar" or "area"' };
  }
  if (!Array.isArray(props.data) || props.data.length === 0) return { ok: false, reason: "data must be a list of rows with at least one row" };
  const rows = props.data.slice(0, CHART_LIMITS.maxRows);
  if (!rows.every(isRecord)) return { ok: false, reason: "every row of data must be an object" };
  const x = props.x;
  if (typeof x !== "string" || !x) return { ok: false, reason: "x must be the key of each row's label" };
  const keys = typeof props.y === "string" ? [props.y] : props.y;
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key): key is string => typeof key === "string" && key.length > 0)) {
    return { ok: false, reason: "y must be a key, or a list of keys, of numeric values" };
  }
  if (keys.length > CHART_LIMITS.maxSeries) return { ok: false, reason: `y takes at most ${CHART_LIMITS.maxSeries} series` };
  if (new Set(keys).size !== keys.length) return { ok: false, reason: "y names a key twice" };

  const series = keys.map((key) => ({
    key: key.slice(0, CHART_LIMITS.maxLabelLength),
    values: rows.map((row) => (Object.hasOwn(row, key) ? numberOf(row[key]) : null)),
  }));
  const empty = series.find((one) => one.values.every((value) => value === null));
  if (empty) return { ok: false, reason: `no row has a number under "${empty.key}"` };
  const stacked = props.stacked === true && type !== "line" && series.length > 1;
  if (stacked && series.some((one) => one.values.some((value) => value !== null && value < 0))) {
    return { ok: false, reason: "a stacked chart takes no negative values" };
  }

  const height = typeof props.height === "number" && Number.isFinite(props.height)
    ? Math.min(CHART_LIMITS.maxHeight, Math.max(CHART_LIMITS.minHeight, Math.round(props.height)))
    : CHART_LIMITS.defaultHeight;
  const format = typeof props.format === "string" && (CHART_FORMATS as readonly string[]).includes(props.format)
    ? (props.format as ChartFormat)
    : "number";
  return {
    ok: true,
    spec: {
      type: type as ChartType,
      labels: rows.map((row) => {
        const value = Object.hasOwn(row, x) ? row[x] : undefined;
        return typeof value === "string" || typeof value === "number" ? String(value).slice(0, CHART_LIMITS.maxLabelLength) : "";
      }),
      series,
      title: label(props.title),
      yLabel: label(props.yLabel),
      height,
      stacked,
      format,
      totalRows: props.data.length,
    },
  };
}

/** Round axis values covering `min` to `max`, about `count` of them. */
export function chartTicks(min: number, max: number, count = 4): number[] {
  if (!(max > min)) return [min];
  const raw = (max - min) / Math.max(1, count);
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((factor) => factor * magnitude).find((candidate) => candidate >= raw) ?? raw;
  const first = Math.floor(min / step) * step;
  const ticks: number[] = [];
  for (let tick = first; tick < max + step - step * 1e-9 && ticks.length < 12; tick += step) {
    ticks.push(Number(tick.toPrecision(12)));
  }
  return ticks;
}
