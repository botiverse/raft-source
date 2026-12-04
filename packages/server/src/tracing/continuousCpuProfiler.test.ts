import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import pprof from "@datadog/pprof";
import { BasicTracer, type TraceLogEvent } from "@botiverse/raft-shared";
import { afterEach, test } from "vitest";
import { captureTimedCpuProfile, tryAcquireCpuProfiler } from "../lib/cpuProfileCapture";
import { register } from "../metrics";
import type { StorageBackend } from "../services/storageService";
import { cpuProfileSummaryEnabled } from "./cpuProfileSummary";
import {
  buildContinuousCpuProfileR2Key,
  CONTINUOUS_CPU_PROFILE_SAMPLING_INTERVAL_US,
  continuousCpuProfileBucket,
  continuousCpuProfileUploadR2Enabled,
  formatPprofLocation,
  isContinuousCpuProfileSelected,
  isContinuousCpuProfilerActive,
  parseContinuousCpuProfilePercent,
  type PprofProfileFunction,
  type PprofProfileLike,
  type PprofProfileLocation,
  type PprofProfileSample,
  startContinuousCpuProfiler,
  startContinuousCpuProfilerFromEnv,
  stopContinuousCpuProfiler,
  summarizePprofProfile,
} from "./continuousCpuProfiler";

afterEach(() => {
  stopContinuousCpuProfiler();
  if (pprof.time.isStarted()) {
    pprof.time.stop(false);
  }
});

function spinCpuForProfileTest(durationMs: number): number {
  const deadline = Date.now() + durationMs;
  let acc = 0;
  while (Date.now() < deadline) {
    for (let i = 1; i <= 5_000; i += 1) {
      acc += Math.sqrt(i);
    }
  }
  return acc;
}

function createFakeStorage(
  putImpl?: (key: string, data: Buffer, contentType: string) => Promise<void>,
): {
  storage: StorageBackend;
  puts: Array<{ key: string; data: Buffer; contentType: string }>;
} {
  const puts: Array<{ key: string; data: Buffer; contentType: string }> = [];
  const storage: StorageBackend = {
    put: async (key, data, contentType) => {
      if (putImpl) {
        await putImpl(key, data, contentType);
      }
      puts.push({ key, data, contentType });
    },
    get: async () => {
      throw new Error("unused");
    },
    delete: async () => {
      throw new Error("unused");
    },
  };
  return { storage, puts };
}

function createEventCollector(): { tracer: BasicTracer; events: TraceLogEvent[] } {
  const events: TraceLogEvent[] = [];
  const tracer = new BasicTracer({
    sink: {
      record: () => undefined,
      recordLogEvent: (event) => {
        events.push(event);
      },
    },
  });
  return { tracer, events };
}

test("deterministic SHA-256 bucketing handles 0%, 17%, 100%, and invalid inputs", () => {
  assert.equal(parseContinuousCpuProfilePercent({}), 0);
  assert.equal(parseContinuousCpuProfilePercent({ CONTINUOUS_CPU_PROFILE_PERCENT: "" }), 0);
  assert.equal(parseContinuousCpuProfilePercent({ CONTINUOUS_CPU_PROFILE_PERCENT: "0" }), 0);
  assert.equal(parseContinuousCpuProfilePercent({ CONTINUOUS_CPU_PROFILE_PERCENT: "-5" }), 0);
  assert.equal(parseContinuousCpuProfilePercent({ CONTINUOUS_CPU_PROFILE_PERCENT: "17.5" }), 0);
  assert.equal(parseContinuousCpuProfilePercent({ CONTINUOUS_CPU_PROFILE_PERCENT: "101" }), 0);
  assert.equal(parseContinuousCpuProfilePercent({ CONTINUOUS_CPU_PROFILE_PERCENT: "abc" }), 0);
  assert.equal(parseContinuousCpuProfilePercent({ CONTINUOUS_CPU_PROFILE_PERCENT: "17" }), 17);
  assert.equal(parseContinuousCpuProfilePercent({ CONTINUOUS_CPU_PROFILE_PERCENT: "100" }), 100);

  for (let i = 0; i < 50; i += 1) {
    const instanceId = `ecs:task-${i}`;
    assert.equal(isContinuousCpuProfileSelected({}, instanceId), false);
    assert.equal(isContinuousCpuProfileSelected({ CONTINUOUS_CPU_PROFILE_PERCENT: "0" }, instanceId), false);
    assert.equal(isContinuousCpuProfileSelected({ CONTINUOUS_CPU_PROFILE_PERCENT: "100" }, instanceId), true);
    const expectedBucket = createHash("sha256").update(instanceId).digest().readUInt32BE(0) % 100;
    assert.equal(continuousCpuProfileBucket(instanceId), expectedBucket);
    assert.equal(
      isContinuousCpuProfileSelected({ CONTINUOUS_CPU_PROFILE_PERCENT: "17" }, instanceId),
      expectedBucket < 17,
    );
  }

  const fleet = Array.from({ length: 600 }, (_, i) =>
    isContinuousCpuProfileSelected({ CONTINUOUS_CPU_PROFILE_PERCENT: "17" }, `ecs:canary-${i}`),
  );
  const selectedCount = fleet.filter(Boolean).length;
  assert.ok(selectedCount >= 75 && selectedCount <= 135, `expected ~17% of 600, got ${selectedCount}`);
  assert.equal(
    isContinuousCpuProfileSelected({ CONTINUOUS_CPU_PROFILE_PERCENT: "17" }, "ecs:canary-42"),
    fleet[42],
  );
});

test("continuous selection suppresses legacy saturation-triggered cpuProfileSummary on the same instance", () => {
  const envSelected = {
    CONTINUOUS_CPU_PROFILE_PERCENT: "100",
    CPU_PROFILE_SUMMARY_PERCENT: "100",
  };
  assert.equal(cpuProfileSummaryEnabled(envSelected, "ecs:any-task"), false);

  const envDisabled = {
    CONTINUOUS_CPU_PROFILE_PERCENT: "0",
    CPU_PROFILE_SUMMARY_PERCENT: "100",
  };
  assert.equal(cpuProfileSummaryEnabled(envDisabled, "ecs:any-task"), true);
});

test("summarizePprofProfile extracts Top-30 self-sample shares, idle/gc/program/omitted shares, and strips host paths", () => {
  const strings = ["", "sample", "count", "wall", "nanoseconds"];
  const addStr = (s: string) => {
    const existing = strings.indexOf(s);
    if (existing >= 0) return existing;
    strings.push(s);
    return strings.length - 1;
  };

  const functions: PprofProfileFunction[] = [];
  const locations: PprofProfileLocation[] = [];
  const samples: PprofProfileSample[] = [];

  const addLeafSample = (fnName: string, filename: string, line: number, hits: number) => {
    const fnId = functions.length + 1;
    functions.push({
      id: fnId,
      name: addStr(fnName),
      systemName: addStr(fnName),
      filename: addStr(filename),
    });
    const locId = locations.length + 1;
    locations.push({
      id: locId,
      line: [{ functionId: fnId, line }],
    });
    samples.push({
      locationId: [locId],
      value: [hits, hits * 10_000_000],
    });
  };

  // 32 regular JS functions (hits 32 down to 1 -> sum = 528; top 30 = 32..3 -> sum = 525; omitted 2+1 = 3).
  for (let rank = 1; rank <= 32; rank += 1) {
    const hits = 33 - rank;
    const filename =
      rank === 1
        ? "/home/ssm-user/scratch/slock-cont-pprof/packages/server/src/services/messageService.ts"
        : rank === 2
          ? "/app/node_modules/.pnpm/pg@8.20.0/node_modules/pg/lib/client.js"
          : rank === 3
            ? "node:internal/streams/readable"
            : `/Users/dev/private-checkout/custom/module${rank}.js`;
    addLeafSample(`fn_${rank}`, filename, rank * 10, hits);
  }
  // GC: 50 hits; (program): 22 hits -> recordedHits = 528 + 50 + 22 = 600.
  addLeafSample("Garbage Collection", "", 0, 50);
  addLeafSample("(program)", "", 0, 22);

  // Window = 1000 ticks of 10ms -> 400 unlabelled idle ticks stripped by pprof serializer.
  const syntheticProfile: PprofProfileLike = {
    stringTable: { strings },
    function: functions,
    location: locations,
    sample: samples,
    durationNanos: 10_000_000_000,
    period: 10_000_000,
  };

  const summary = summarizePprofProfile(syntheticProfile);
  assert.equal(summary.sample_count, 1000);
  assert.equal(summary.node_count, 34);
  assert.equal(summary.idle_share, 0.4);
  assert.equal(summary.gc_share, 0.05);
  assert.equal(summary.program_share, 0.022);
  assert.equal(summary.omitted_share, 0.003);

  const top = JSON.parse(summary.top_functions) as Array<{ fn: string; at: string; share: number }>;
  assert.equal(top.length, 30);
  assert.deepEqual(top[0], {
    fn: "fn_1",
    at: "packages/server/src/services/messageService.ts:10",
    share: 0.032,
  });
  assert.deepEqual(top[1], {
    fn: "fn_2",
    at: "pg/lib/client.js:20",
    share: 0.031,
  });
  assert.deepEqual(top[2], {
    fn: "fn_3",
    at: "node:internal/streams/readable:30",
    share: 0.03,
  });
  assert.equal(top[29]?.fn, "fn_30");
  assert.doesNotMatch(summary.top_functions, /ssm-user|\/Users\/dev|\/home\//);
  assert.equal(
    formatPprofLocation("/Users/alice/secret-host/dir/sub/worker.ts", 19, "/workspace/other"),
    "dir/sub/worker.ts:19",
  );
});

test("real @datadog/pprof start, seamless stop(true) cut, gzipped encode, R2 upload, metrics, and Top-30 OTel log", async () => {
  const { tracer, events } = createEventCollector();
  const { storage, puts } = createFakeStorage();
  const fixedCutDate = new Date("2026-11-23T04:05:12.345Z");

  const beforeMetrics = await register.metrics();
  const okCountBefore =
    Number(/slock_cpu_profile_uploads_total\{[^}]*outcome="ok"[^}]*\} (\d+)/.exec(beforeMetrics)?.[1] ?? 0);
  const cutCountBefore =
    Number(/slock_cpu_profile_cut_duration_seconds_count(?:\{[^}]*\})? (\d+)/.exec(beforeMetrics)?.[1] ?? 0);

  const controller = startContinuousCpuProfilerFromEnv(tracer, {
    env: {
      CONTINUOUS_CPU_PROFILE_PERCENT: "100",
      CONTINUOUS_CPU_PROFILE_UPLOAD_R2: "true",
      S3_OPS_PROFILE_BUCKET: "raft-ops-continuous-test",
      DEPLOYMENT_ENV: "staging",
    },
    serviceInstanceId: "ecs:0123abcd",
    serviceVersion: "staging-2a583382",
    windowMs: 120,
    samplingIntervalUs: CONTINUOUS_CPU_PROFILE_SAMPLING_INTERVAL_US,
    getStorage: () => storage,
    now: () => fixedCutDate,
  });

  assert.ok(controller);
  assert.equal(isContinuousCpuProfilerActive(), true);
  assert.equal(pprof.time.isStarted(), true);

  // Burn CPU for >120ms, then yield so the 120ms interval timer fires `stop(true)`
  // and immediately restarts pprof for the next window.
  const acc = spinCpuForProfileTest(140);
  assert.ok(acc > 0);
  await new Promise((resolve) => setTimeout(resolve, 40));

  // Seamless double-buffered transition: profiler remains active across `stop(true)`.
  assert.equal(pprof.time.isStarted(), true);
  assert.equal(isContinuousCpuProfilerActive(), true);

  await controller.flushPending();
  stopContinuousCpuProfiler();
  assert.equal(pprof.time.isStarted(), false);
  assert.equal(isContinuousCpuProfilerActive(), false);

  assert.ok(puts.length >= 1, `expected at least 1 R2 upload, got ${puts.length}`);
  const uploaded = puts[0]!;
  const expectedKey =
    "ops/cpu-profiles-continuous/staging/2026-11-23/04/staging-2a583382_ecs_0123abcd_2026-11-23T04-05Z.pb.gz";
  assert.equal(uploaded.key, expectedKey);
  assert.equal(uploaded.contentType, "application/gzip");
  assert.equal(uploaded.data[0], 0x1f);
  assert.equal(uploaded.data[1], 0x8b);
  const gunzipped = gunzipSync(uploaded.data);
  assert.ok(gunzipped.byteLength > 0, "gunzipped pprof protobuf should be non-empty");

  const summaryEvents = events.filter((e) => e.name === "server.cpu_profile.summary");
  assert.ok(summaryEvents.length >= 1, "expected server.cpu_profile.summary OTel log event");
  const attrs = summaryEvents[0]!.attrs as Record<string, unknown>;
  assert.equal(attrs.mode, "continuous_pprof");
  assert.equal(attrs.service_version, "staging-2a583382");
  assert.equal(attrs.window_ms, 120);
  assert.equal(attrs.sampling_interval_us, 10_000);
  assert.equal(typeof attrs["host.cpu.model.name"], "string");
  assert.ok((attrs.sample_count as number) > 0, `expected sample_count > 0, got ${String(attrs.sample_count)}`);
  assert.ok((attrs.node_count as number) > 0);
  assert.equal(typeof attrs.idle_share, "number");
  assert.equal(typeof attrs.gc_share, "number");
  assert.equal(typeof attrs.program_share, "number");
  assert.equal(typeof attrs.omitted_share, "number");
  assert.equal(typeof attrs.cut_ms, "number");
  assert.equal(typeof attrs.summarize_ms, "number");
  assert.equal(typeof attrs.encode_ms, "number");
  assert.equal(attrs.pprof_bytes, uploaded.data.byteLength);
  assert.equal(attrs.r2_key, expectedKey);
  assert.equal(attrs.upload_outcome, "ok");

  const topFunctions = JSON.parse(attrs.top_functions as string) as Array<{
    fn: string;
    at: string;
    share: number;
  }>;
  assert.ok(topFunctions.length >= 1);
  assert.ok(
    topFunctions.some(
      (entry) =>
        entry.fn.includes("spinCpuForProfileTest") &&
        entry.at.startsWith("packages/server/src/tracing/continuousCpuProfiler.test.ts:"),
    ),
    `expected spinCpuForProfileTest with repo-relative path in top_functions: ${attrs.top_functions as string}`,
  );
  assert.doesNotMatch(attrs.top_functions as string, /\/home\/ssm-user/);

  const afterMetrics = await register.metrics();
  const okCountAfter =
    Number(/slock_cpu_profile_uploads_total\{[^}]*outcome="ok"[^}]*\} (\d+)/.exec(afterMetrics)?.[1] ?? 0);
  const cutCountAfter =
    Number(/slock_cpu_profile_cut_duration_seconds_count(?:\{[^}]*\})? (\d+)/.exec(afterMetrics)?.[1] ?? 0);
  assert.ok(okCountAfter > okCountBefore);
  assert.ok(cutCountAfter > cutCountBefore);
});

test("pauses continuous pprof before on-demand 1ms inspector capture and resumes in finally", async () => {
  const { tracer } = createEventCollector();
  const controller = startContinuousCpuProfiler(tracer, {
    env: { CONTINUOUS_CPU_PROFILE_UPLOAD_R2: "false" },
    serviceInstanceId: "ecs:coexist",
    windowMs: 60_000,
  });
  assert.ok(controller);
  assert.equal(pprof.time.isStarted(), true);
  assert.equal(isContinuousCpuProfilerActive(), true);

  // 1. Exclusive acquire pauses continuous pprof even if caller's capture throws,
  //    and releasing in `finally` resumes continuous pprof cleanly.
  const release = tryAcquireCpuProfiler();
  assert.ok(release);
  assert.equal(pprof.time.isStarted(), false);
  assert.equal(isContinuousCpuProfilerActive(), false);
  try {
    throw new Error("simulated capture error");
  } catch {
    // Expected.
  } finally {
    release();
  }
  assert.equal(pprof.time.isStarted(), true);
  assert.equal(isContinuousCpuProfilerActive(), true);

  // 2. Full real `captureTimedCpuProfile` (node:inspector 1ms) while continuous pprof is active.
  const releaseForReal = tryAcquireCpuProfiler();
  assert.ok(releaseForReal);
  try {
    assert.equal(pprof.time.isStarted(), false);
    const { profile } = await captureTimedCpuProfile(25, { samplingIntervalUs: 1_000 });
    assert.ok(profile.nodes.length > 0);
  } finally {
    releaseForReal();
  }
  assert.equal(pprof.time.isStarted(), true);
  assert.equal(isContinuousCpuProfilerActive(), true);

  stopContinuousCpuProfiler();
  assert.equal(pprof.time.isStarted(), false);
});

test("R2 upload handles skipped (UPLOAD_R2=false or bucket unset) and error outcomes while still emitting ScopeDB summary", async () => {
  assert.equal(continuousCpuProfileUploadR2Enabled({}), true);
  assert.equal(continuousCpuProfileUploadR2Enabled({ CONTINUOUS_CPU_PROFILE_UPLOAD_R2: "true" }), true);
  assert.equal(continuousCpuProfileUploadR2Enabled({ CONTINUOUS_CPU_PROFILE_UPLOAD_R2: "false" }), false);
  assert.equal(continuousCpuProfileUploadR2Enabled({ CONTINUOUS_CPU_PROFILE_UPLOAD_R2: "0" }), false);

  assert.equal(
    buildContinuousCpuProfileR2Key({
      deploymentEnv: "production",
      serviceVersion: "1.30.0",
      serviceInstanceId: "ecs:task-9",
      at: new Date("2026-11-23T19:42:59.999Z"),
    }),
    "ops/cpu-profiles-continuous/production/2026-11-23/19/1.30.0_ecs_task-9_2026-11-23T19-42Z.pb.gz",
  );

  // Case 1: CONTINUOUS_CPU_PROFILE_UPLOAD_R2=false skips upload cleanly even when bucket & storage exist.
  {
    const { tracer, events } = createEventCollector();
    const { storage, puts } = createFakeStorage();
    const controller = startContinuousCpuProfiler(tracer, {
      env: {
        CONTINUOUS_CPU_PROFILE_UPLOAD_R2: "false",
        S3_OPS_PROFILE_BUCKET: "raft-ops-bucket",
      },
      serviceInstanceId: "ecs:skip-flag",
      windowMs: 60,
      getStorage: () => storage,
    });
    assert.ok(controller);
    spinCpuForProfileTest(75);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await controller.flushPending();
    stopContinuousCpuProfiler();

    assert.equal(puts.length, 0);
    assert.ok(events.length >= 1);
    const attrs = events[0]!.attrs as Record<string, unknown>;
    assert.equal(attrs.upload_outcome, "skipped");
    assert.equal(attrs.r2_key, "");
    assert.ok((attrs.pprof_bytes as number) > 0);
  }

  // Case 2: S3_OPS_PROFILE_BUCKET unset skips upload cleanly with default UPLOAD_R2=true.
  {
    const { tracer, events } = createEventCollector();
    const { storage, puts } = createFakeStorage();
    const controller = startContinuousCpuProfiler(tracer, {
      env: {},
      serviceInstanceId: "ecs:skip-no-bucket",
      windowMs: 60,
      getStorage: () => storage,
    });
    assert.ok(controller);
    spinCpuForProfileTest(75);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await controller.flushPending();
    stopContinuousCpuProfiler();

    assert.equal(puts.length, 0);
    assert.ok(events.length >= 1);
    const attrs = events[0]!.attrs as Record<string, unknown>;
    assert.equal(attrs.upload_outcome, "skipped");
    assert.equal(attrs.r2_key, "");
  }

  // Case 3: Storage PutObject failure records upload_outcome = "error" and still emits ScopeDB summary.
  {
    const { tracer, events } = createEventCollector();
    const { storage } = createFakeStorage(async () => {
      throw new Error("r2 unavailable");
    });
    const controller = startContinuousCpuProfiler(tracer, {
      env: {
        S3_OPS_PROFILE_BUCKET: "raft-ops-bucket",
        DEPLOYMENT_ENV: "staging",
      },
      serviceInstanceId: "ecs:upload-err",
      serviceVersion: "staging-deadbeef",
      windowMs: 60,
      getStorage: () => storage,
      now: () => new Date("2026-11-23T05:00:00.000Z"),
    });
    assert.ok(controller);
    spinCpuForProfileTest(75);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await controller.flushPending();
    stopContinuousCpuProfiler();

    assert.ok(events.length >= 1);
    const attrs = events[0]!.attrs as Record<string, unknown>;
    assert.equal(attrs.upload_outcome, "error");
    assert.equal(
      attrs.r2_key,
      "ops/cpu-profiles-continuous/staging/2026-11-23/05/staging-deadbeef_ecs_upload-err_2026-11-23T05-00Z.pb.gz",
    );
  }
});
