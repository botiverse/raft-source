import os from "node:os";
import v8 from "node:v8";
import {
  constants as perfConstants,
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
  type EventLoopUtilization,
} from "node:perf_hooks";
import type { Tracer } from "@botiverse/raft-shared";
import { cpuProfilerActiveSince } from "../lib/cpuProfileCapture";
import { isContinuousCpuProfilerActive } from "./continuousCpuProfiler";

// Every interval, one `server.event_loop.delay` event per process: how late
// timers fired (delay percentiles) and how busy the loop was (utilization).
// A query that takes 0.04ms in Postgres but shows a 700ms hold on
// server.db.connection points at a busy loop delaying the result callback;
// these events let that be checked per instance and per minute. Tasks serving
// the same requests can differ twofold in utilization, so each event also says
// what the process itself spent (CPU, GC), on what CPU, and what it holds
// (`load`: connections) and how big its heap is (`heap_*`, `old_space_*`,
// `rss_bytes`), so a heap growing over hours can be told apart from plain load
// (12-07: task ca9eb473 climbed in GC pause and utilization with no heap
// reading beside them). GC is also split by kind (`gc_scavenge_*`,
// `gc_mark_compact_*`, `gc_other_*`; the three sum to `gc_count` /
// `gc_pause_ms`): many short scavenges point at short-lived allocation, long
// mark-compacts at objects held for long. All process-local, so readings need
// no AWS access.
export const EVENT_LOOP_SAMPLE_INTERVAL_MS = 10_000;

const NS_PER_MS = 1e6;

export interface EventLoopDelaySample {
  interval_ms: number;
  delay_p50_ms: number;
  delay_p99_ms: number;
  delay_max_ms: number;
  delay_mean_ms: number;
  utilization: number;
}

export type ProcessLoadAttrs = Record<string, number>;

export interface ProcessCpuGcSample {
  /** CPU time over wall time for this process; 1 is one core fully used. */
  cpu_cores_used: number;
  gc_count: number;
  gc_pause_ms: number;
  "host.cpu.model.name": string;
}

export type GcKindGroup = "scavenge" | "mark_compact" | "other";

/** Count and raw pause (ms) of the GC entries of one kind group in one interval. */
export type GcKindTotals = Record<GcKindGroup, { count: number; pauseMs: number }>;

export interface ProcessGcKindSample {
  gc_scavenge_count: number;
  gc_scavenge_pause_ms: number;
  gc_mark_compact_count: number;
  gc_mark_compact_pause_ms: number;
  gc_other_count: number;
  gc_other_pause_ms: number;
}

const GC_KIND_GROUPS: readonly GcKindGroup[] = ["scavenge", "mark_compact", "other"];

/** Minor GC is a scavenge, major is a mark-compact; incremental marking, weak callbacks and anything else is other. */
export function gcKindGroup(kind: number | undefined): GcKindGroup {
  if (kind === perfConstants.NODE_PERFORMANCE_GC_MINOR) return "scavenge";
  if (kind === perfConstants.NODE_PERFORMANCE_GC_MAJOR) return "mark_compact";
  return "other";
}

export function emptyGcKindTotals(): GcKindTotals {
  return { scavenge: { count: 0, pauseMs: 0 }, mark_compact: { count: 0, pauseMs: 0 }, other: { count: 0, pauseMs: 0 } };
}

/**
 * Splits the interval's GC into kind groups that sum exactly to the totals
 * `toCpuGcSample` reports: counts are integers, and pauses are apportioned in
 * the same 0.1 ms steps `gc_pause_ms` is rounded to (largest remainder), so
 * rounding each group on its own cannot make the parts miss the total.
 */
export function toGcKindSample(totals: GcKindTotals, gcPauseMs: number): ProcessGcKindSample {
  const scaled = GC_KIND_GROUPS.map((group) => Math.max(0, totals[group].pauseMs * 10));
  const tenths = scaled.map((value) => Math.floor(value));
  // Largest fractional part first gets the tenths still owed; a shortfall
  // (float noise only) is taken back from the smallest, never below zero.
  const order = [0, 1, 2].sort((a, b) => scaled[b]! - tenths[b]! - (scaled[a]! - tenths[a]!));
  let owed = Math.round(gcPauseMs * 10) - tenths.reduce((sum, value) => sum + value, 0);
  for (let step = 0; owed !== 0 && step < 30; step += 1) {
    const at = owed > 0 ? order[step % 3]! : order[2 - (step % 3)]!;
    if (owed > 0) {
      tenths[at]! += 1;
      owed -= 1;
    } else if (tenths[at]! > 0) {
      tenths[at]! -= 1;
      owed += 1;
    }
  }
  return {
    gc_scavenge_count: totals.scavenge.count,
    gc_scavenge_pause_ms: tenths[0]! / 10,
    gc_mark_compact_count: totals.mark_compact.count,
    gc_mark_compact_pause_ms: tenths[1]! / 10,
    gc_other_count: totals.other.count,
    gc_other_pause_ms: tenths[2]! / 10,
  };
}

export interface ProcessHeapSample {
  heap_used_bytes: number;
  heap_total_bytes: number;
  heap_size_limit_bytes: number;
  external_bytes: number;
  old_space_used_bytes: number;
  old_space_size_bytes: number;
  rss_bytes: number;
}

type HeapStats = Pick<v8.HeapInfo, "used_heap_size" | "total_heap_size" | "heap_size_limit" | "external_memory">;
type HeapSpaceStats = Pick<v8.HeapSpaceInfo, "space_name" | "space_used_size" | "space_size">;

export function toHeapSample(heap: HeapStats, spaces: readonly HeapSpaceStats[], rss: number): ProcessHeapSample {
  const int = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n) : 0);
  const oldSpace = spaces.find((space) => space.space_name === "old_space");
  return {
    heap_used_bytes: int(heap.used_heap_size),
    heap_total_bytes: int(heap.total_heap_size),
    heap_size_limit_bytes: int(heap.heap_size_limit),
    external_bytes: int(heap.external_memory),
    old_space_used_bytes: int(oldSpace?.space_used_size),
    old_space_size_bytes: int(oldSpace?.space_size),
    rss_bytes: int(rss),
  };
}

// One call of each per tick; a failing read must not lose the sample it rides on.
function readHeap(): ProcessHeapSample | Record<string, never> {
  try {
    return toHeapSample(v8.getHeapStatistics(), v8.getHeapSpaceStatistics(), process.memoryUsage.rss());
  } catch {
    return {};
  }
}

export function startEventLoopDelaySampler(
  tracer: Tracer,
  intervalMs: number = EVENT_LOOP_SAMPLE_INTERVAL_MS,
  load?: () => ProcessLoadAttrs,
  onSample?: (sample: EventLoopDelaySample, profiling: boolean) => void,
  continuousProfiling: boolean | (() => boolean) = isContinuousCpuProfilerActive,
): () => void {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let lastUtilization: EventLoopUtilization = performance.eventLoopUtilization();
  let lastCpu = process.cpuUsage();
  let lastCpuAt = performance.now();
  let gcCount = 0;
  let gcPauseMs = 0;
  let gcByKind = emptyGcKindTotals();
  const gcObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gcCount += 1;
      gcPauseMs += entry.duration;
      // `gc` entries carry `detail.kind` (Node >= 16); the typings do not declare it.
      const kind = (entry as { detail?: { kind?: number } | null }).detail?.kind;
      const group = gcByKind[gcKindGroup(kind)];
      group.count += 1;
      group.pauseMs += entry.duration;
    }
  });
  gcObserver.observe({ entryTypes: ["gc"] });
  const cpuModel = os.cpus()[0]?.model ?? "unknown";
  const timer = setInterval(() => {
    try {
      const utilization = performance.eventLoopUtilization(lastUtilization);
      lastUtilization = performance.eventLoopUtilization();
      const sample = toSample(histogram, utilization, intervalMs);
      histogram.reset();
      const now = performance.now();
      const cpu = process.cpuUsage(lastCpu);
      const cpuGc = toCpuGcSample(cpu, now - lastCpuAt, gcCount, gcPauseMs, cpuModel);
      const gcKinds = toGcKindSample(gcByKind, gcPauseMs);
      // A CPU profile raises utilization and stalls the loop by itself: these
      // readings say so, and must not be read as the load of the task.
      const profiling = cpuProfilerActiveSince(lastCpuAt);
      const continuous = typeof continuousProfiling === "function" ? continuousProfiling() : continuousProfiling;
      lastCpu = process.cpuUsage();
      lastCpuAt = now;
      gcCount = 0;
      gcPauseMs = 0;
      gcByKind = emptyGcKindTotals();
      tracer.emitEvent("server.event_loop.delay", {
        surface: "server",
        attrs: {
          ...sample,
          ...cpuGc,
          ...gcKinds,
          ...readLoad(load),
          ...readHeap(),
          continuous_profiling: continuous,
          ...(profiling ? { profiling: true } : {}),
        },
      });
      onSample?.(sample, profiling);
    } catch {
      // Sampling must never affect the process.
    }
  }, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    histogram.disable();
    gcObserver.disconnect();
  };
}

export function toCpuGcSample(
  cpu: { user: number; system: number },
  wallMs: number,
  gcCount: number,
  gcPauseMs: number,
  cpuModel: string,
): ProcessCpuGcSample {
  const cpuMs = (cpu.user + cpu.system) / 1000;
  return {
    cpu_cores_used: wallMs > 0 ? Math.round((cpuMs / wallMs) * 1000) / 1000 : 0,
    gc_count: gcCount,
    gc_pause_ms: Math.round(gcPauseMs * 10) / 10,
    "host.cpu.model.name": cpuModel,
  };
}

// A broken load reader must not lose the sample it rides on.
function readLoad(load: (() => ProcessLoadAttrs) | undefined): ProcessLoadAttrs {
  if (!load) return {};
  try {
    return load();
  } catch {
    return {};
  }
}

export function toSample(
  histogram: { percentile(p: number): number; max: number; mean: number },
  utilization: Pick<EventLoopUtilization, "utilization">,
  intervalMs: number,
): EventLoopDelaySample {
  const round = (ns: number) => (Number.isFinite(ns) ? Math.round((ns / NS_PER_MS) * 10) / 10 : 0);
  return {
    interval_ms: intervalMs,
    delay_p50_ms: round(histogram.percentile(50)),
    delay_p99_ms: round(histogram.percentile(99)),
    delay_max_ms: round(histogram.max),
    delay_mean_ms: round(histogram.mean),
    utilization: Math.round(utilization.utilization * 1000) / 1000,
  };
}
