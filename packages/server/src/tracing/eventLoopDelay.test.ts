import assert from "node:assert/strict";
import { test } from "vitest";
import { BasicTracer, type TraceLogEvent } from "@botiverse/raft-shared";
import { constants as perfConstants } from "node:perf_hooks";
import {
  emptyGcKindTotals,
  gcKindGroup,
  startEventLoopDelaySampler,
  toCpuGcSample,
  toGcKindSample,
  toHeapSample,
  toSample,
} from "./eventLoopDelay";

test("toSample converts nanoseconds to rounded milliseconds", () => {
  const sample = toSample(
    { percentile: (p) => (p === 50 ? 1_234_567 : 98_765_432), max: 250_000_000, mean: 2_500_000 },
    { utilization: 0.73456 },
    10_000,
  );
  assert.deepEqual(sample, {
    interval_ms: 10_000,
    delay_p50_ms: 1.2,
    delay_p99_ms: 98.8,
    delay_max_ms: 250,
    delay_mean_ms: 2.5,
    utilization: 0.735,
  });
});

/**
 * Wait for the sampler's timer to produce what a test needs instead of
 * sleeping a fixed multiple of its interval: on a loaded CI runner timers
 * fire late, so a fixed wait sometimes saw one event where two were due.
 */
async function waitFor(done: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("the sampler emits one server.event_loop.delay event per interval", async () => {
  const events: TraceLogEvent[] = [];
  const tracer = new BasicTracer({ sink: { record: () => undefined, recordLogEvent: (event) => { events.push(event); } } });
  const stop = startEventLoopDelaySampler(tracer, 30);
  await waitFor(() => events.length >= 2);
  stop();
  assert.ok(events.length >= 2, `got ${events.length} events`);
  const event = events[0]!;
  assert.equal(event.name, "server.event_loop.delay");
  assert.equal(event.surface, "server");
  for (const key of ["delay_p50_ms", "delay_p99_ms", "delay_max_ms", "delay_mean_ms", "utilization"]) {
    assert.equal(typeof event.attrs?.[key], "number", key);
  }
  assert.equal(event.attrs?.continuous_profiling, false);
  for (const key of [
    "heap_used_bytes",
    "heap_total_bytes",
    "heap_size_limit_bytes",
    "external_bytes",
    "old_space_used_bytes",
    "old_space_size_bytes",
    "rss_bytes",
  ]) {
    const value: unknown = event.attrs?.[key];
    assert.equal(typeof value, "number", key);
    assert.ok(Number.isInteger(value), `${key} is an integer`);
  }
  assert.ok((event.attrs?.heap_used_bytes as number) > 0);
  assert.ok((event.attrs?.old_space_used_bytes as number) > 0);
  assert.ok((event.attrs?.rss_bytes as number) > 0);
});

test("toHeapSample reads old_space, rounds to integers, and zeroes what is missing", () => {
  const heap = { used_heap_size: 10.4, total_heap_size: 20, heap_size_limit: 4_096, external_memory: 3 };
  assert.deepEqual(
    toHeapSample(heap, [
      { space_name: "new_space", space_used_size: 1, space_size: 2 },
      { space_name: "old_space", space_used_size: 7.6, space_size: 9 },
    ], 123.2),
    {
      heap_used_bytes: 10,
      heap_total_bytes: 20,
      heap_size_limit_bytes: 4_096,
      external_bytes: 3,
      old_space_used_bytes: 8,
      old_space_size_bytes: 9,
      rss_bytes: 123,
    },
  );
  const noOld = toHeapSample(heap, [], Number.NaN);
  assert.equal(noOld.old_space_used_bytes, 0);
  assert.equal(noOld.old_space_size_bytes, 0);
  assert.equal(noOld.rss_bytes, 0);
});

test("the sampler tags continuous_profiling when continuous pprof sampling is active", async () => {
  const events: TraceLogEvent[] = [];
  const tracer = new BasicTracer({ sink: { record: () => undefined, recordLogEvent: (event) => { events.push(event); } } });
  let active = true;
  const stop = startEventLoopDelaySampler(tracer, 25, undefined, undefined, () => active);
  await waitFor(() => events.some((e) => e.attrs?.continuous_profiling === true));
  active = false;
  await waitFor(() => events.some((e) => e.attrs?.continuous_profiling === false));
  stop();
  assert.ok(events.some((e) => e.attrs?.continuous_profiling === true));
  assert.ok(events.some((e) => e.attrs?.continuous_profiling === false));
});

test("toCpuGcSample reports CPU as cores used over the wall interval", () => {
  assert.deepEqual(toCpuGcSample({ user: 6_000_000, system: 1_500_000 }, 10_000, 4, 12.34, "Intel Xeon"), {
    cpu_cores_used: 0.75,
    gc_count: 4,
    gc_pause_ms: 12.3,
    "host.cpu.model.name": "Intel Xeon",
  });
  assert.equal(toCpuGcSample({ user: 1, system: 1 }, 0, 0, 0, "x").cpu_cores_used, 0);
});

const tenths = (ms: number) => Math.round(ms * 10);

function assertGcKindsSumToTotals(attrs: Record<string, unknown>): void {
  const num = (key: string) => {
    const value = attrs[key];
    assert.equal(typeof value, "number", key);
    return value as number;
  };
  assert.equal(
    num("gc_scavenge_count") + num("gc_mark_compact_count") + num("gc_other_count"),
    num("gc_count"),
    "gc kind counts sum to gc_count",
  );
  assert.equal(
    tenths(num("gc_scavenge_pause_ms")) + tenths(num("gc_mark_compact_pause_ms")) + tenths(num("gc_other_pause_ms")),
    tenths(num("gc_pause_ms")),
    "gc kind pauses sum to gc_pause_ms",
  );
}

test("gcKindGroup maps minor GC to scavenge, major to mark-compact, the rest to other", () => {
  assert.equal(gcKindGroup(perfConstants.NODE_PERFORMANCE_GC_MINOR), "scavenge");
  assert.equal(gcKindGroup(perfConstants.NODE_PERFORMANCE_GC_MAJOR), "mark_compact");
  assert.equal(gcKindGroup(perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL), "other");
  assert.equal(gcKindGroup(perfConstants.NODE_PERFORMANCE_GC_WEAKCB), "other");
  assert.equal(gcKindGroup(undefined), "other");
});

test("the GC kind groups sum exactly to gc_count and gc_pause_ms", () => {
  // Rounded alone, each 0.04 ms group would be 0 while the 0.12 ms total is 0.1.
  const small = emptyGcKindTotals();
  for (const group of ["scavenge", "mark_compact", "other"] as const) small[group] = { count: 1, pauseMs: 0.04 };
  assert.deepEqual(toGcKindSample(small, 0.12), {
    gc_scavenge_count: 1,
    gc_scavenge_pause_ms: 0.1,
    gc_mark_compact_count: 1,
    gc_mark_compact_pause_ms: 0,
    gc_other_count: 1,
    gc_other_pause_ms: 0,
  });
  assert.deepEqual(toGcKindSample(emptyGcKindTotals(), 0), {
    gc_scavenge_count: 0,
    gc_scavenge_pause_ms: 0,
    gc_mark_compact_count: 0,
    gc_mark_compact_pause_ms: 0,
    gc_other_count: 0,
    gc_other_pause_ms: 0,
  });

  // Accumulate random intervals the way the observer does and check every one.
  let seed = 18_490;
  const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
  const kinds = [
    perfConstants.NODE_PERFORMANCE_GC_MINOR,
    perfConstants.NODE_PERFORMANCE_GC_MAJOR,
    perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL,
    perfConstants.NODE_PERFORMANCE_GC_WEAKCB,
  ];
  for (let interval = 0; interval < 2_000; interval += 1) {
    const totals = emptyGcKindTotals();
    let gcCount = 0;
    let gcPauseMs = 0;
    const entries = Math.floor(random() * 40);
    for (let i = 0; i < entries; i += 1) {
      const duration = random() < 0.2 ? random() * 300 : random() * 2;
      const group = totals[gcKindGroup(kinds[Math.floor(random() * kinds.length)])];
      gcCount += 1;
      gcPauseMs += duration;
      group.count += 1;
      group.pauseMs += duration;
    }
    const sample = { ...toCpuGcSample({ user: 0, system: 0 }, 10_000, gcCount, gcPauseMs, "x"), ...toGcKindSample(totals, gcPauseMs) };
    assertGcKindsSumToTotals(sample);
    for (const key of ["gc_scavenge_pause_ms", "gc_mark_compact_pause_ms", "gc_other_pause_ms"] as const) {
      assert.ok(sample[key] >= 0, key);
    }
  }
});

test("the sampler's GC kind fields sum to its gc totals", async () => {
  const events: TraceLogEvent[] = [];
  const tracer = new BasicTracer({ sink: { record: () => undefined, recordLogEvent: (event) => { events.push(event); } } });
  const stop = startEventLoopDelaySampler(tracer, 30);
  let garbage: unknown[] = [];
  await waitFor(() => {
    // Short-lived allocation so the intervals see some scavenges.
    for (let i = 0; i < 20_000; i += 1) garbage.push({ i, s: `x${i}` });
    garbage = [];
    return events.length >= 3;
  });
  stop();
  assert.ok(events.length >= 3, `got ${events.length} events`);
  for (const event of events) assertGcKindsSumToTotals(event.attrs as Record<string, unknown>);
});

test("the sampler carries the load reader's counts, and survives one that throws", async () => {
  for (const [load, expected] of [
    [() => ({ machine_connections: 7 }), 7],
    [() => { throw new Error("boom"); }, undefined],
  ] as const) {
    const events: TraceLogEvent[] = [];
    const tracer = new BasicTracer({ sink: { record: () => undefined, recordLogEvent: (event) => { events.push(event); } } });
    const stop = startEventLoopDelaySampler(tracer, 20, load);
    await new Promise((resolve) => setTimeout(resolve, 60));
    stop();
    assert.ok(events.length >= 1);
    const attrs = events[0]!.attrs as Record<string, unknown>;
    assert.equal(attrs.machine_connections, expected);
    assert.equal(typeof attrs.cpu_cores_used, "number");
    assert.equal(typeof attrs["host.cpu.model.name"], "string");
  }
});
