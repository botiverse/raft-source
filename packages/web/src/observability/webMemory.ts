/**
 * slock.web.memory — the page's JS heap and size over a long session.
 *
 * Chromium only: `performance.memory` (non-standard) is feature-detected once
 * at start with `"memory" in performance`, without calling its getter (a read
 * starts Chromium's 20-minute cache, see below); without it nothing is
 * scheduled and nothing is sent. Heap values are read only when sampling. The first
 * sample (`sample = 'startup'`) is taken 60 s after start, the same delay as
 * `desktop.memory`, so most tabs (even short ones) send one and the two
 * families line up by `uptime_min`; then one every 10 minutes (`periodic`).
 *
 * Hidden tabs are sampled too and marked `visibility = 'hidden'`: background
 * tabs are the long-lived ones whose growth this is for, and skipping them
 * would bias the long-uptime buckets. A 10-minute timer is unaffected by
 * Chrome's background timer throttling (at most once a minute).
 *
 * Gating is exactly `slock.web.jank`'s: the same `emitWebEvent` transport, so
 * nothing is sent without `VITE_WEB_TRACE_URL`, under privacy mode, or past the
 * content-safety drop rules; no sampling flag (jank has none). Before measuring,
 * each tick asks `webTraceCanQueue()` (the transport's own queue check) so no
 * DOM walk happens when the record would be dropped.
 *
 * Numbers and closed enums only: heap sizes in MB, element and message-row
 * counts (`domCounts.ts`), and jank's `route_kind` / `active_surface`
 * classifiers. No ids, paths, selectors or text.
 *
 * Caveat: without cross-origin isolation Chromium quantizes the heap values and
 * refreshes them at most every 20 minutes, the first read (the 60 s sample)
 * starting the cycle. So with the 10-minute cadence about every other periodic
 * sample repeats the previous heap value; DOM and message counts are fresh on
 * every sample. Read heap trends over `uptime_min`, not sample-to-sample deltas.
 */

import { machineTraceAttrs } from "./machineInfo";
import { countRenderedMessages, domNodeCount, resolveDocument } from "./domCounts";
import { classifyActiveSurface, classifyRouteKind, formFactor } from "./webJank";
import type { WebJankActiveSurface, WebJankRouteKind } from "./webJank";
import { clientPlatformHint } from "../utils/clientPlatformHint";
import { authBootBrowserBucketFromUserAgent, emitWebEvent, webTraceCanQueue } from "../utils/webAuthTrace";

type WebMemoryTraceEventName = "slock.web.memory";
const WEB_MEMORY_EVENT: WebMemoryTraceEventName = "slock.web.memory";

export const WEB_MEMORY_STARTUP_DELAY_MS = 60_000;
export const WEB_MEMORY_INTERVAL_MS = 10 * 60_000;

export type WebMemorySample = "startup" | "periodic";

export interface WebMemoryAttrs extends Record<string, unknown> {
  sample: WebMemorySample;
  uptime_min: number;
  js_heap_used_mb: number;
  js_heap_total_mb: number;
  js_heap_limit_mb: number;
  dom_node_count: number | null;
  message_count: number | null;
  route_kind: WebJankRouteKind;
  active_surface: WebJankActiveSurface;
  visibility: "visible" | "hidden";
  browser_family: string;
  form_factor: "phone" | "computer";
  platform: string;
}

/** Chromium's `performance.memory` (bytes). */
export interface PerformanceMemoryLike {
  usedJSHeapSize?: unknown;
  totalJSHeapSize?: unknown;
  jsHeapSizeLimit?: unknown;
}

export interface JsHeapMb {
  used: number;
  total: number;
  limit: number;
}

type WebMemoryEmitter = (name: WebMemoryTraceEventName, attrs: WebMemoryAttrs) => void;

const BYTES_PER_MB = 1024 * 1024;

function bytesToMb(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value / BYTES_PER_MB) : null;
}

/** The parts of `performance` this reads (`memory` is Chromium's, non-standard). */
export interface PerformanceWithMemoryLike {
  memory?: PerformanceMemoryLike;
  now?: () => number;
}

function defaultPerformance(): PerformanceWithMemoryLike | null {
  return typeof performance === "undefined" ? null : (performance as unknown as PerformanceWithMemoryLike);
}

/** Whether `performance.memory` exists, checked without calling its getter (a read starts Chromium's 20-minute cache). */
export function hasPerformanceMemory(perf: PerformanceWithMemoryLike | null | undefined): boolean {
  try {
    return typeof perf === "object" && perf !== null && "memory" in perf;
  } catch {
    return false;
  }
}

/** The JS heap in MB from `performance.memory`; `null` where it is absent (non-Chromium) or unreadable. */
export function readJsHeapMb(memory: PerformanceMemoryLike | null | undefined): JsHeapMb | null {
  try {
    if (!memory || typeof memory !== "object") return null;
    const used = bytesToMb(memory.usedJSHeapSize);
    const total = bytesToMb(memory.totalJSHeapSize);
    const limit = bytesToMb(memory.jsHeapSizeLimit);
    if (used === null || total === null || limit === null) return null;
    return { used, total, limit };
  } catch {
    return null;
  }
}

/** One sample's attributes; `null` when the heap cannot be read (then nothing is sent). */
export function buildWebMemoryAttrs(
  sample: WebMemorySample,
  options: { memory?: PerformanceMemoryLike | null; uptimeMs?: number; doc?: Document | null } = {},
): WebMemoryAttrs | null {
  const heap = readJsHeapMb("memory" in options ? options.memory : defaultPerformance()?.memory);
  if (!heap) return null;
  const targetDoc = resolveDocument(options.doc);
  const uptimeMs = options.uptimeMs ?? defaultPerformance()?.now?.() ?? 0;
  return {
    sample,
    uptime_min: Number.isFinite(uptimeMs) ? Math.max(0, Math.round(uptimeMs / 60_000)) : 0,
    js_heap_used_mb: heap.used,
    js_heap_total_mb: heap.total,
    js_heap_limit_mb: heap.limit,
    dom_node_count: domNodeCount(targetDoc),
    message_count: countRenderedMessages(targetDoc),
    route_kind: classifyRouteKind(),
    active_surface: classifyActiveSurface(targetDoc),
    visibility: targetDoc?.visibilityState === "hidden" ? "hidden" : "visible",
    browser_family: authBootBrowserBucketFromUserAgent(typeof navigator === "undefined" ? null : navigator.userAgent),
    form_factor: formFactor(),
    platform: clientPlatformHint(),
  };
}

const defaultEmitter: WebMemoryEmitter = (name, attrs) => {
  emitWebEvent(name, { ...attrs, ...machineTraceAttrs() });
};

let emitter: WebMemoryEmitter = defaultEmitter;
let canQueue: () => boolean = webTraceCanQueue;
let performanceOverride: (() => PerformanceWithMemoryLike | null | undefined) | undefined;
let started = false;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;

function currentPerformance(): PerformanceWithMemoryLike | null | undefined {
  return performanceOverride ? performanceOverride() : defaultPerformance();
}

function takeSample(sample: WebMemorySample): void {
  try {
    if (!canQueue()) return;
    const attrs = buildWebMemoryAttrs(sample, { memory: currentPerformance()?.memory });
    if (attrs) emitter(WEB_MEMORY_EVENT, attrs);
  } catch {
    // Telemetry must never affect the app.
  }
}

/**
 * Start sampling once per page load. No-ops outside a browser and where
 * `performance.memory` is absent (only Chromium has it).
 */
export function startWebMemory(): void {
  if (started) return;
  if (typeof document === "undefined" || typeof window === "undefined") return;
  started = true;
  try {
    if (!hasPerformanceMemory(currentPerformance())) return;
    startupTimer = setTimeout(() => {
      startupTimer = null;
      takeSample("startup");
      intervalTimer = setInterval(() => takeSample("periodic"), WEB_MEMORY_INTERVAL_MS);
    }, WEB_MEMORY_STARTUP_DELAY_MS);
  } catch {
    // Clean no-op.
  }
}

/** Clear the timers (safe to call any number of times); a later `startWebMemory()` starts again. */
export function stopWebMemory(): void {
  if (startupTimer !== null) clearTimeout(startupTimer);
  if (intervalTimer !== null) clearInterval(intervalTimer);
  startupTimer = null;
  intervalTimer = null;
  started = false;
}

/** Test seam: stop, reset, and optionally inject the emitter, the queue gate and `performance`. */
export function __resetWebMemoryForTest(options?: {
  emitter?: WebMemoryEmitter | null;
  canQueue?: (() => boolean) | null;
  performance?: (() => PerformanceWithMemoryLike | null | undefined) | null;
}): void {
  stopWebMemory();
  emitter = options?.emitter ?? defaultEmitter;
  canQueue = options?.canQueue ?? webTraceCanQueue;
  performanceOverride = options?.performance ?? undefined;
}
