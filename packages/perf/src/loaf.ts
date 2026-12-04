/**
 * Chrome Long Animation Frame (LoAF) script attribution helper (#proj-frontend:#113).
 *
 * Shared across `load.ts` and `measure.ts` so everyday local and Browser Run
 * reports expose slow-script attribution, blocking duration, render/layout tail
 * duration, and forced-layout time without running heavy V8 CPU profiling.
 *
 * Pure summarization logic here, pinned by `src/loaf.test.ts`.
 */

export interface RawLoafScript {
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
  invoker?: string;
  invokerType?: string;
  duration: number;
  executionStart?: number;
  forcedStyleAndLayoutDuration?: number;
}

export interface RawLoafEntry {
  startTime: number;
  duration: number;
  blockingDuration?: number;
  renderStart?: number;
  styleAndLayoutStart?: number;
  firstUIEventTimestamp?: number;
  scripts?: RawLoafScript[];
}

export interface LoafScriptAttribution {
  /** Sanitized basename + function/invoker label (query strings and hashes stripped). */
  script: string;
  invokerType: string | null;
  totalMs: number;
  maxMs: number;
  count: number;
  forcedStyleAndLayoutMs: number;
  sourceCharPosition: number | null;
}

export interface LoafSummary {
  /** Number of long animation frames (>= 50 ms) overlapping the measurement window. */
  count: number;
  /** Total duration of LoAFs inside the measurement window (ms). */
  totalMs: number;
  /** Total blocking duration across LoAFs inside the window (ms). */
  blockingMs: number;
  /** Longest single LoAF overlapping the window (ms). */
  maxMs: number;
  /** Attributed script execution time inside those LoAFs (ms). */
  scriptMs: number;
  /** Render/style+layout tail time `(end - styleAndLayoutStart)` inside those LoAFs (ms). */
  styleAndLayoutMs: number;
  /** Forced synchronous style+layout duration reported on scripts inside those LoAFs (ms). */
  forcedStyleAndLayoutMs: number;
  /** Bounded top slow scripts ranked by total attributed duration. */
  topScripts: LoafScriptAttribution[];
}

export interface LoafAggregateScript {
  script: string;
  invokerType: string | null;
  /** Number of runs in which this script appeared among the top scripts. */
  loads: number;
  /** Median total attributed ms across the runs where this script appeared. */
  medianTotalMs: number;
  /** Maximum single-script ms observed across runs. */
  maxMs: number;
  /** Median forced style+layout ms across runs where this script appeared. */
  medianForcedLayoutMs: number;
}

export interface LoafAggregateSummary {
  loads: number;
  count: number | null;
  totalMs: number | null;
  blockingMs: number | null;
  maxMs: number | null;
  scriptMs: number | null;
  styleAndLayoutMs: number | null;
  forcedStyleAndLayoutMs: number | null;
  topScripts: LoafAggregateScript[];
}

const MAX_LABEL_LEN = 120;

/**
 * Strip query strings, hashes, and origins from URL-like strings so LoAF labels
 * are concise (`app-shell-Ab12.js`) and never leak URL tokens or signed queries.
 */
export function sanitizeLoafLocation(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const urlMatch = /^(?:blob:)?(?:https?|app|file):\/\//i.test(trimmed);
  if (urlMatch) {
    const cleaned = trimmed.replace(/^blob:/i, "");
    try {
      const u = new URL(cleaned);
      const segments = u.pathname.split("/").filter(Boolean);
      const base = segments.at(-1) ?? u.host;
      return base.slice(0, MAX_LABEL_LEN);
    } catch {
      const noQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
      return (noQuery.split("/").filter(Boolean).at(-1) ?? noQuery).slice(0, MAX_LABEL_LEN);
    }
  }

  // Non-URL invokers (e.g. `IMG[src=https://...?token=...]`) can embed URLs: strip any `?query`/`#hash`.
  return trimmed
    .replace(/https?:\/\/[^\s"'<>)\]]+/gi, (match) => {
      try {
        const u = new URL(match);
        const seg = u.pathname.split("/").filter(Boolean).at(-1);
        return seg || u.host;
      } catch {
        return match.split(/[?#]/, 1)[0] ?? "";
      }
    })
    .slice(0, MAX_LABEL_LEN);
}

/** Format a LoAF `PerformanceScriptTiming` entry into a compact, readable `file fnOrInvoker` label. */
export function formatLoafScriptLabel(
  script: Pick<RawLoafScript, "sourceURL" | "sourceFunctionName" | "invoker" | "invokerType">,
): string {
  const source = sanitizeLoafLocation(script.sourceURL);
  const by = sanitizeLoafLocation(script.sourceFunctionName || script.invoker);
  const combined = `${source}${by && by !== source ? ` ${by}` : ""}`.trim();
  if (combined) return combined.slice(0, MAX_LABEL_LEN);
  return (script.invokerType?.trim() || "(anonymous)").slice(0, MAX_LABEL_LEN);
}

/**
 * Summarize raw LoAF entries within `[startMs, endMs]`, clipping straddling
 * frames to the measurement window and ranking top slow scripts.
 */
export function summarizeLoaf(
  entries: readonly RawLoafEntry[],
  options: { startMs?: number; endMs?: number | null; maxScripts?: number } = {},
): LoafSummary {
  const startMs = options.startMs ?? 0;
  const endMs = options.endMs == null || !Number.isFinite(options.endMs) ? Number.POSITIVE_INFINITY : options.endMs;
  const maxScripts = options.maxScripts ?? 5;

  let count = 0;
  let totalMs = 0;
  let blockingMs = 0;
  let maxMs = 0;
  let scriptMs = 0;
  let styleAndLayoutMs = 0;
  let forcedStyleAndLayoutMs = 0;

  interface ScriptBucket {
    script: string;
    invokerType: string | null;
    totalMs: number;
    maxMs: number;
    count: number;
    forcedStyleAndLayoutMs: number;
    sourceCharPosition: number | null;
    maxForPos: number;
  }
  const byScript = new Map<string, ScriptBucket>();

  for (const entry of entries) {
    if (!Number.isFinite(entry.startTime) || !Number.isFinite(entry.duration) || entry.duration <= 0) continue;
    const entryStart = Math.max(0, entry.startTime);
    const entryEnd = entryStart + entry.duration;
    const overlapStart = Math.max(entryStart, startMs);
    const overlapEnd = Math.min(entryEnd, endMs);
    const overlap = overlapEnd - overlapStart;
    if (overlap <= 0) continue;

    count += 1;
    totalMs += overlap;
    if (overlap > maxMs) maxMs = overlap;

    const rawBlocking =
      typeof entry.blockingDuration === "number" && Number.isFinite(entry.blockingDuration)
        ? Math.max(0, entry.blockingDuration)
        : Math.max(0, entry.duration - 50);
    blockingMs += Math.min(overlap, rawBlocking);

    if (
      typeof entry.styleAndLayoutStart === "number" &&
      Number.isFinite(entry.styleAndLayoutStart) &&
      entry.styleAndLayoutStart > 0 &&
      entry.styleAndLayoutStart < entryEnd
    ) {
      const layoutStart = Math.max(entry.styleAndLayoutStart, startMs);
      const layoutEnd = Math.min(entryEnd, endMs);
      if (layoutEnd > layoutStart) {
        styleAndLayoutMs += layoutEnd - layoutStart;
      }
    }

    for (const s of entry.scripts ?? []) {
      if (!Number.isFinite(s.duration) || s.duration <= 0) continue;
      let dur = Math.min(s.duration, overlap);
      if (typeof s.executionStart === "number" && Number.isFinite(s.executionStart) && s.executionStart >= 0) {
        const sStart = Math.max(s.executionStart, startMs);
        const sEnd = Math.min(s.executionStart + s.duration, endMs);
        dur = sEnd - sStart;
        if (dur <= 0) continue;
      }
      scriptMs += dur;
      const forced =
        typeof s.forcedStyleAndLayoutDuration === "number" && Number.isFinite(s.forcedStyleAndLayoutDuration)
          ? Math.min(dur, Math.max(0, s.forcedStyleAndLayoutDuration))
          : 0;
      forcedStyleAndLayoutMs += forced;

      const label = formatLoafScriptLabel(s);
      const invokerType = typeof s.invokerType === "string" && s.invokerType.trim() ? s.invokerType.trim() : null;
      const key = `${label}\0${invokerType ?? ""}`;
      const charPos =
        typeof s.sourceCharPosition === "number" && Number.isInteger(s.sourceCharPosition) && s.sourceCharPosition >= 0
          ? s.sourceCharPosition
          : null;
      const existing = byScript.get(key);
      if (existing) {
        existing.totalMs += dur;
        existing.count += 1;
        existing.forcedStyleAndLayoutMs += forced;
        if (dur > existing.maxMs) existing.maxMs = dur;
        if (charPos != null && dur >= existing.maxForPos) {
          existing.sourceCharPosition = charPos;
          existing.maxForPos = dur;
        }
      } else {
        byScript.set(key, {
          script: label,
          invokerType,
          totalMs: dur,
          maxMs: dur,
          count: 1,
          forcedStyleAndLayoutMs: forced,
          sourceCharPosition: charPos,
          maxForPos: dur,
        });
      }
    }
  }

  const topScripts: LoafScriptAttribution[] = [...byScript.values()]
    .map((b) => ({
      script: b.script,
      invokerType: b.invokerType,
      totalMs: Math.round(b.totalMs),
      maxMs: Math.round(b.maxMs),
      count: b.count,
      forcedStyleAndLayoutMs: Math.round(b.forcedStyleAndLayoutMs),
      sourceCharPosition: b.sourceCharPosition,
    }))
    .filter((b) => b.totalMs > 0)
    .sort((a, b) => b.totalMs - a.totalMs || b.maxMs - a.maxMs || a.script.localeCompare(b.script))
    .slice(0, maxScripts);

  return {
    count,
    totalMs: Math.round(totalMs),
    blockingMs: Math.round(blockingMs),
    maxMs: Math.round(maxMs),
    scriptMs: Math.round(scriptMs),
    styleAndLayoutMs: Math.round(styleAndLayoutMs),
    forcedStyleAndLayoutMs: Math.round(forcedStyleAndLayoutMs),
    topScripts,
  };
}

function medianInt(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const raw = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(raw);
}

/** Aggregate per-load `LoafSummary` records across runs into medians and recurring top scripts. */
export function mergeLoafSummaries(
  runs: readonly (LoafSummary | null | undefined)[],
  maxScripts = 5,
): LoafAggregateSummary | null {
  const valid = runs.filter((r): r is LoafSummary => r != null);
  if (!valid.length) return null;

  interface AggBucket {
    script: string;
    invokerType: string | null;
    totals: number[];
    forced: number[];
    maxMs: number;
  }
  const byScript = new Map<string, AggBucket>();
  for (const run of valid) {
    for (const s of run.topScripts) {
      const key = `${s.script}\0${s.invokerType ?? ""}`;
      const existing = byScript.get(key);
      if (existing) {
        existing.totals.push(s.totalMs);
        existing.forced.push(s.forcedStyleAndLayoutMs);
        if (s.maxMs > existing.maxMs) existing.maxMs = s.maxMs;
      } else {
        byScript.set(key, {
          script: s.script,
          invokerType: s.invokerType,
          totals: [s.totalMs],
          forced: [s.forcedStyleAndLayoutMs],
          maxMs: s.maxMs,
        });
      }
    }
  }

  const topScripts: LoafAggregateScript[] = [...byScript.values()]
    .map((b) => ({
      script: b.script,
      invokerType: b.invokerType,
      loads: b.totals.length,
      medianTotalMs: medianInt(b.totals) ?? 0,
      maxMs: b.maxMs,
      medianForcedLayoutMs: medianInt(b.forced) ?? 0,
    }))
    .sort((a, b) => b.loads - a.loads || b.medianTotalMs - a.medianTotalMs || b.maxMs - a.maxMs || a.script.localeCompare(b.script))
    .slice(0, maxScripts);

  return {
    loads: valid.length,
    count: medianInt(valid.map((r) => r.count)),
    totalMs: medianInt(valid.map((r) => r.totalMs)),
    blockingMs: medianInt(valid.map((r) => r.blockingMs)),
    maxMs: medianInt(valid.map((r) => r.maxMs)),
    scriptMs: medianInt(valid.map((r) => r.scriptMs)),
    styleAndLayoutMs: medianInt(valid.map((r) => r.styleAndLayoutMs)),
    forcedStyleAndLayoutMs: medianInt(valid.map((r) => r.forcedStyleAndLayoutMs)),
    topScripts,
  };
}

/**
 * Self-contained browser init script that records bounded `long-animation-frame`
 * entries onto `window.__perfLoafEntries` and flags support on `window.__perfLoafSupported`.
 */
export function loafObserverInitScript(maxEntries = 500): string {
  return `;(() => {
  window.__perfLoafEntries = [];
  window.__perfLoafSupported = false;
  if (typeof PerformanceObserver !== "function") return;
  const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
    && PerformanceObserver.supportedEntryTypes.includes("long-animation-frame");
  if (!supported) return;
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (window.__perfLoafEntries.length >= ${Math.max(1, Math.floor(maxEntries))}) break;
        const scripts = Array.isArray(entry.scripts)
          ? [...entry.scripts]
              .sort((a, b) => (b.duration || 0) - (a.duration || 0))
              .slice(0, 10)
              .map((s) => ({
                sourceURL: typeof s.sourceURL === "string" ? s.sourceURL : "",
                sourceFunctionName: typeof s.sourceFunctionName === "string" ? s.sourceFunctionName : "",
                sourceCharPosition: typeof s.sourceCharPosition === "number" ? s.sourceCharPosition : -1,
                invoker: typeof s.invoker === "string" ? s.invoker : "",
                invokerType: typeof s.invokerType === "string" ? s.invokerType : "",
                duration: typeof s.duration === "number" ? s.duration : 0,
                executionStart: typeof s.executionStart === "number" ? s.executionStart : undefined,
                forcedStyleAndLayoutDuration: typeof s.forcedStyleAndLayoutDuration === "number" ? s.forcedStyleAndLayoutDuration : 0,
              }))
          : [];
        window.__perfLoafEntries.push({
          startTime: entry.startTime,
          duration: entry.duration,
          blockingDuration: typeof entry.blockingDuration === "number" ? entry.blockingDuration : undefined,
          renderStart: typeof entry.renderStart === "number" ? entry.renderStart : undefined,
          styleAndLayoutStart: typeof entry.styleAndLayoutStart === "number" ? entry.styleAndLayoutStart : undefined,
          scripts,
        });
      }
    }).observe({ type: "long-animation-frame", buffered: true });
    window.__perfLoafSupported = true;
  } catch {
    // Browser without LoAF observer support
  }
})();`;
}
