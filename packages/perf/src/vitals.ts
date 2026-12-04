/**
 * Chrome's `web-vitals` v6.2.3 library (attribution build + soft navigation
 * support) as a page init script, shared by `measure.ts`, `load.ts`, and
 * `interact.ts` (#proj-frontend:#113).
 *
 * The package exports only its module builds; the IIFE builds sit next to the
 * CommonJS entry in `dist/` (`web-vitals` is pinned exactly in `package.json`,
 * so a layout change fails here, loudly).
 *
 * Pure normalization helpers are pinned by `src/vitals.test.ts`.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { sanitizeLoafLocation } from "./loaf";

export interface WebVitalsSourceOptions {
  /** Load the `web-vitals.attribution.iife.js` build (default true). */
  attribution?: boolean;
}

/** Throws when the browser build cannot be read. */
export function webVitalsSource(options: WebVitalsSourceOptions = {}): string {
  const filename = options.attribution === false ? "web-vitals.iife.js" : "web-vitals.attribution.iife.js";
  return readFileSync(join(dirname(createRequire(import.meta.url).resolve("web-vitals")), filename), "utf8");
}

/**
 * One init script: the library, then `hook`. Playwright wraps an init script in
 * a function, so the IIFE's `var webVitals` is scoped to it, not global: the
 * hook must be in the same script, after a newline (the IIFE ends with a
 * sourceMappingURL line comment).
 */
export function vitalsInitScript(hook: string, options: WebVitalsSourceOptions = {}): string {
  return `${webVitalsSource(options)}\n${hook}`;
}

export interface LcpAttributionSummary {
  target: string | null;
  url: string | null;
  ttfbMs: number | null;
  resourceLoadDelayMs: number | null;
  resourceLoadDurationMs: number | null;
  elementRenderDelayMs: number | null;
}

export interface ClsAttributionSummary {
  largestShiftTarget: string | null;
  largestShiftValue: number | null;
  largestShiftTimeMs: number | null;
  loadState: string | null;
}

export interface FcpAttributionSummary {
  ttfbMs: number | null;
  firstByteToFcpMs: number | null;
  loadState: string | null;
}

export interface TtfbAttributionSummary {
  waitingMs: number | null;
  cacheMs: number | null;
  dnsMs: number | null;
  connectionMs: number | null;
  requestMs: number | null;
}

export interface InpAttributionSummary {
  interactionTarget: string | null;
  interactionType: string | null;
  interactionTimeMs: number | null;
  inputDelayMs: number | null;
  processingDurationMs: number | null;
  presentationDelayMs: number | null;
  loadState: string | null;
  longestScript: string | null;
  longestScriptMs: number | null;
}

export interface VitalsAttributionSummary {
  lcp?: LcpAttributionSummary;
  cls?: ClsAttributionSummary;
  fcp?: FcpAttributionSummary;
  ttfb?: TtfbAttributionSummary;
  inp?: InpAttributionSummary;
}

export interface SoftNavVitals {
  navigationId: number;
  /** Redacted pathname of the soft-navigated route (query/hash stripped, UUIDs replaced with `:id`). */
  path: string | null;
  /** Soft navigation start time on the page's monotonic clock (ms). */
  startMs: number | null;
  lcpMs: number | null;
  fcpMs: number | null;
  cls: number | null;
  inpMs: number | null;
  lcpTarget: string | null;
  lcpElementRenderDelayMs: number | null;
  clsTarget: string | null;
  inpTarget: string | null;
}

export interface LcpAttributionAggregate {
  loads: number;
  target: string | null;
  url: string | null;
  ttfbMs: number | null;
  resourceLoadDelayMs: number | null;
  resourceLoadDurationMs: number | null;
  elementRenderDelayMs: number | null;
}

export interface VitalsCollectorOptions {
  /** Also register `onINP` (useful for `measure` and `interact`). */
  includeInp?: boolean;
  /** Pass `{ reportSoftNavs: true }` and record soft-navigation metrics separately in `window.__perfSoftNavs`. */
  reportSoftNavs?: boolean;
}

/**
 * In-page hook paired with `web-vitals.attribution.iife.js`.
 *
 * Critically, soft-navigation emissions (`metric.navigationType === "soft-navigation"`)
 * are routed to `window.__perfSoftNavs` and NEVER overwrite `window.__perfVitals` or
 * `window.__perfVitalsAttribution`, preserving hard-load baseline continuity even on
 * SPAs that redirect or rewrite `location` during boot.
 */
export function vitalsCollectorHook(options: VitalsCollectorOptions = {}): string {
  const includeInp = options.includeInp === true;
  const reportSoftNavs = options.reportSoftNavs === true;
  return `;(() => {
  const v = (window.__perfVitals = {});
  const attr = (window.__perfVitalsAttribution = {});
  const soft = (window.__perfSoftNavs = {});
  const extractAttr = (name, a) => {
    if (!a || typeof a !== "object") return null;
    if (name === "lcp") {
      return {
        target: typeof a.target === "string" ? a.target : null,
        url: typeof a.url === "string" ? a.url : null,
        timeToFirstByte: typeof a.timeToFirstByte === "number" ? a.timeToFirstByte : null,
        resourceLoadDelay: typeof a.resourceLoadDelay === "number" ? a.resourceLoadDelay : null,
        resourceLoadDuration: typeof a.resourceLoadDuration === "number" ? a.resourceLoadDuration : null,
        elementRenderDelay: typeof a.elementRenderDelay === "number" ? a.elementRenderDelay : null,
      };
    }
    if (name === "cls") {
      return {
        largestShiftTarget: typeof a.largestShiftTarget === "string" ? a.largestShiftTarget : null,
        largestShiftValue: typeof a.largestShiftValue === "number" ? a.largestShiftValue : null,
        largestShiftTime: typeof a.largestShiftTime === "number" ? a.largestShiftTime : null,
        loadState: typeof a.loadState === "string" ? a.loadState : null,
      };
    }
    if (name === "fcp") {
      return {
        timeToFirstByte: typeof a.timeToFirstByte === "number" ? a.timeToFirstByte : null,
        firstByteToFCP: typeof a.firstByteToFCP === "number" ? a.firstByteToFCP : null,
        loadState: typeof a.loadState === "string" ? a.loadState : null,
      };
    }
    if (name === "ttfb") {
      return {
        waitingDuration: typeof a.waitingDuration === "number" ? a.waitingDuration : null,
        cacheDuration: typeof a.cacheDuration === "number" ? a.cacheDuration : null,
        dnsDuration: typeof a.dnsDuration === "number" ? a.dnsDuration : null,
        connectionDuration: typeof a.connectionDuration === "number" ? a.connectionDuration : null,
        requestDuration: typeof a.requestDuration === "number" ? a.requestDuration : null,
      };
    }
    if (name === "inp") {
      const ls = a.longestScript && typeof a.longestScript === "object" ? a.longestScript : null;
      const lsEntry = ls && ls.entry && typeof ls.entry === "object" ? ls.entry : null;
      return {
        interactionTarget: typeof a.interactionTarget === "string" ? a.interactionTarget : null,
        interactionType: typeof a.interactionType === "string" ? a.interactionType : null,
        interactionTime: typeof a.interactionTime === "number" ? a.interactionTime : null,
        inputDelay: typeof a.inputDelay === "number" ? a.inputDelay : null,
        processingDuration: typeof a.processingDuration === "number" ? a.processingDuration : null,
        presentationDelay: typeof a.presentationDelay === "number" ? a.presentationDelay : null,
        loadState: typeof a.loadState === "string" ? a.loadState : null,
        longestScript: lsEntry
          ? {
              sourceURL: typeof lsEntry.sourceURL === "string" ? lsEntry.sourceURL : "",
              sourceFunctionName: typeof lsEntry.sourceFunctionName === "string" ? lsEntry.sourceFunctionName : "",
              invoker: typeof lsEntry.invoker === "string" ? lsEntry.invoker : "",
              duration: typeof lsEntry.duration === "number" ? lsEntry.duration : null,
            }
          : null,
      };
    }
    return null;
  };
  const keep = (name) => (m) => {
    if (!m || typeof m.value !== "number") return;
    const snap = extractAttr(name, m.attribution);
    if (m.navigationType === "soft-navigation") {
      const id = String(typeof m.navigationId === "number" ? m.navigationId : 0);
      const rec = soft[id] || (soft[id] = {
        navigationId: typeof m.navigationId === "number" ? m.navigationId : 0,
        navigationURL: typeof m.navigationURL === "string" ? m.navigationURL : null,
        navigationStartTime: typeof m.navigationStartTime === "number" ? m.navigationStartTime : null,
        vitals: {},
        attribution: {},
      });
      if (!rec.navigationURL && typeof m.navigationURL === "string") rec.navigationURL = m.navigationURL;
      if (rec.navigationStartTime == null && typeof m.navigationStartTime === "number") rec.navigationStartTime = m.navigationStartTime;
      rec.vitals[name] = m.value;
      if (snap) rec.attribution[name] = snap;
      return;
    }
    v[name] = m.value;
    if (snap) attr[name] = snap;
  };
  const opts = ${reportSoftNavs ? "{ reportAllChanges: true, reportSoftNavs: true }" : "{ reportAllChanges: true }"};
  webVitals.onLCP(keep("lcp"), opts);
  webVitals.onCLS(keep("cls"), opts);
  webVitals.onFCP(keep("fcp"), opts);
  webVitals.onTTFB(keep("ttfb"), opts);${includeInp ? "\n  webVitals.onINP(keep(\"inp\"), opts);" : ""}
})();`;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MAX_TARGET_LEN = 160;

const roundMs = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;

const roundCls = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value * 10000) / 10000 : null;

const cleanString = (value: unknown, maxLen = MAX_TARGET_LEN): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
};

/** Redact a URL to its pathname with query/hash removed and UUIDs replaced by `:id`. */
export function redactUrlPath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw, "https://placeholder.invalid");
    return u.pathname.replace(UUID_RE, ":id").slice(0, MAX_TARGET_LEN) || "/";
  } catch {
    const noQuery = raw.split(/[?#]/, 1)[0] ?? "";
    return noQuery.replace(UUID_RE, ":id").slice(0, MAX_TARGET_LEN) || null;
  }
}

/** Sanitize a media/resource URL (host + redacted pathname, no query string or hash). */
export function redactResourceUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw);
    const path = u.pathname.replace(UUID_RE, ":id");
    return `${u.host}${path}`.slice(0, MAX_TARGET_LEN);
  } catch {
    return sanitizeLoafLocation(raw) || null;
  }
}

/** Normalize raw in-page `__perfVitalsAttribution` into a clean, redacted summary. */
export function normalizeVitalsAttribution(raw: unknown): VitalsAttributionSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, Record<string, unknown> | undefined>;
  const out: VitalsAttributionSummary = {};

  if (rec.lcp && typeof rec.lcp === "object") {
    out.lcp = {
      target: cleanString(rec.lcp.target),
      url: redactResourceUrl(rec.lcp.url),
      ttfbMs: roundMs(rec.lcp.timeToFirstByte),
      resourceLoadDelayMs: roundMs(rec.lcp.resourceLoadDelay),
      resourceLoadDurationMs: roundMs(rec.lcp.resourceLoadDuration),
      elementRenderDelayMs: roundMs(rec.lcp.elementRenderDelay),
    };
  }
  if (rec.cls && typeof rec.cls === "object") {
    out.cls = {
      largestShiftTarget: cleanString(rec.cls.largestShiftTarget),
      largestShiftValue: roundCls(rec.cls.largestShiftValue),
      largestShiftTimeMs: roundMs(rec.cls.largestShiftTime),
      loadState: cleanString(rec.cls.loadState, 40),
    };
  }
  if (rec.fcp && typeof rec.fcp === "object") {
    out.fcp = {
      ttfbMs: roundMs(rec.fcp.timeToFirstByte),
      firstByteToFcpMs: roundMs(rec.fcp.firstByteToFCP),
      loadState: cleanString(rec.fcp.loadState, 40),
    };
  }
  if (rec.ttfb && typeof rec.ttfb === "object") {
    out.ttfb = {
      waitingMs: roundMs(rec.ttfb.waitingDuration),
      cacheMs: roundMs(rec.ttfb.cacheDuration),
      dnsMs: roundMs(rec.ttfb.dnsDuration),
      connectionMs: roundMs(rec.ttfb.connectionDuration),
      requestMs: roundMs(rec.ttfb.requestDuration),
    };
  }
  if (rec.inp && typeof rec.inp === "object") {
    const ls = rec.inp.longestScript as Record<string, unknown> | null | undefined;
    const scriptSource = ls ? sanitizeLoafLocation(typeof ls.sourceURL === "string" ? ls.sourceURL : undefined) : "";
    const scriptBy = ls
      ? sanitizeLoafLocation(
          (typeof ls.sourceFunctionName === "string" && ls.sourceFunctionName) ||
            (typeof ls.invoker === "string" ? ls.invoker : undefined),
        )
      : "";
    const scriptLabel = `${scriptSource}${scriptBy && scriptBy !== scriptSource ? ` ${scriptBy}` : ""}`.trim() || null;
    out.inp = {
      interactionTarget: cleanString(rec.inp.interactionTarget),
      interactionType: cleanString(rec.inp.interactionType, 32),
      interactionTimeMs: roundMs(rec.inp.interactionTime),
      inputDelayMs: roundMs(rec.inp.inputDelay),
      processingDurationMs: roundMs(rec.inp.processingDuration),
      presentationDelayMs: roundMs(rec.inp.presentationDelay),
      loadState: cleanString(rec.inp.loadState, 40),
      longestScript: scriptLabel,
      longestScriptMs: ls ? roundMs(ls.duration) : null,
    };
  }
  return Object.keys(out).length ? out : null;
}

/** Normalize `window.__perfSoftNavs` records into ordered, redacted `SoftNavVitals[]`. */
export function normalizeSoftNavVitals(
  rawMap: unknown,
  options: { sinceStartMs?: number; untilStartMs?: number } = {},
): SoftNavVitals[] {
  if (!rawMap || typeof rawMap !== "object") return [];
  const since = options.sinceStartMs ?? Number.NEGATIVE_INFINITY;
  const until = options.untilStartMs ?? Number.POSITIVE_INFINITY;
  const list: SoftNavVitals[] = [];

  for (const raw of Object.values(rawMap as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as {
      navigationId?: unknown;
      navigationURL?: unknown;
      navigationStartTime?: unknown;
      vitals?: Record<string, unknown>;
      attribution?: Record<string, Record<string, unknown> | undefined>;
    };
    const startMs = roundMs(item.navigationStartTime);
    if (startMs != null && (startMs < since || startMs > until)) continue;
    const vitals = item.vitals ?? {};
    const attribution = normalizeVitalsAttribution(item.attribution);
    const lcpMs = roundMs(vitals.lcp);
    const fcpMs = roundMs(vitals.fcp);
    const cls = roundCls(vitals.cls);
    const inpMs = roundMs(vitals.inp);
    if (lcpMs == null && fcpMs == null && cls == null && inpMs == null) continue;
    list.push({
      navigationId: typeof item.navigationId === "number" && Number.isFinite(item.navigationId) ? item.navigationId : 0,
      path: redactUrlPath(item.navigationURL),
      startMs,
      lcpMs,
      fcpMs,
      cls,
      inpMs,
      lcpTarget: attribution?.lcp?.target ?? null,
      lcpElementRenderDelayMs: attribution?.lcp?.elementRenderDelayMs ?? null,
      clsTarget: attribution?.cls?.largestShiftTarget ?? null,
      inpTarget: attribution?.inp?.interactionTarget ?? null,
    });
  }
  return list.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0) || a.navigationId - b.navigationId);
}

function medianInt(values: readonly (number | null | undefined)[]): number | null {
  const valid = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = valid.length >> 1;
  const raw = valid.length % 2 ? valid[mid]! : (valid[mid - 1]! + valid[mid]!) / 2;
  return Math.round(raw);
}

function dominantValue(values: readonly (string | null | undefined)[]): string | null {
  const counts = new Map<string, number>();
  for (const v of values) {
    if (!v) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}

/** Aggregate per-load LCP attribution across runs into dominant target/URL and median sub-parts. */
export function summarizeLcpAttribution(
  runs: readonly (VitalsAttributionSummary | null | undefined)[],
): LcpAttributionAggregate | null {
  const lcps = runs.map((r) => r?.lcp).filter((l): l is LcpAttributionSummary => l != null);
  if (!lcps.length) return null;
  return {
    loads: lcps.length,
    target: dominantValue(lcps.map((l) => l.target)),
    url: dominantValue(lcps.map((l) => l.url)),
    ttfbMs: medianInt(lcps.map((l) => l.ttfbMs)),
    resourceLoadDelayMs: medianInt(lcps.map((l) => l.resourceLoadDelayMs)),
    resourceLoadDurationMs: medianInt(lcps.map((l) => l.resourceLoadDurationMs)),
    elementRenderDelayMs: medianInt(lcps.map((l) => l.elementRenderDelayMs)),
  };
}
