import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, vi } from "vitest";
import { BasicTracer, type TraceLogEvent } from "@botiverse/raft-shared";
import { startProductionDiagTrial, nodeDiagDecision, startNodeDiagFromEnv, toDiagEvent } from "./nodeDiag";

const noopTracer = () => new BasicTracer({ sink: { record: () => undefined } });
const STAGING = { NODE_ENV: "production", DEPLOYMENT_ENV: "staging", NODE_DIAG_DIR: "/tmp/nd" };

test("the ordinary loader refuses production, whatever NODE_DIAG_DIR says", () => {
  for (const env of [
    { ...STAGING, DEPLOYMENT_ENV: "production" },
    { ...STAGING, DEPLOYMENT_ENV: "Production" },
    { ...STAGING, DEPLOYMENT_ENV: "prod" },
    { NODE_ENV: "production", NODE_DIAG_DIR: "/tmp/nd" }, // no DEPLOYMENT_ENV: treated as production
  ]) {
    for (const arch of ["x64", "arm64"]) {
      assert.deepEqual(nodeDiagDecision(env, "linux", arch), { load: false, reason: "production" }, JSON.stringify(env));
    }
  }
  let loaded = false;
  const handle = startNodeDiagFromEnv(noopTracer(), { ...STAGING, DEPLOYMENT_ENV: "production" }, {
    platform: "linux",
    arch: "arm64",
    load: () => {
      loaded = true;
      throw new Error("must not be called");
    },
  });
  assert.equal(handle, null);
  assert.equal(loaded, false, "the loader is not even called in production");
});

test("only staging (or local dev) with NODE_DIAG_DIR on linux x64 or arm64 loads", () => {
  assert.deepEqual(nodeDiagDecision(STAGING, "linux", "x64"), { load: true, dir: "/tmp/nd", arch: "x64" });
  assert.deepEqual(nodeDiagDecision(STAGING, "linux", "arm64"), { load: true, dir: "/tmp/nd", arch: "arm64" });
  assert.deepEqual(nodeDiagDecision({ ...STAGING, NODE_DIAG_DIR: " " }, "linux", "x64"), { load: false, reason: "no_dir" });
  assert.deepEqual(nodeDiagDecision({ ...STAGING, DEPLOYMENT_ENV: "release-qa" }, "linux", "x64"), { load: false, reason: "environment" });
  assert.deepEqual(nodeDiagDecision(STAGING, "darwin", "arm64"), { load: false, reason: "platform" });
  assert.deepEqual(nodeDiagDecision(STAGING, "linux", "ia32"), { load: false, reason: "platform" });
  assert.deepEqual(nodeDiagDecision({ NODE_DIAG_DIR: "/tmp/nd" }, "linux", "x64"), { load: true, dir: "/tmp/nd", arch: "x64" });
});

test("staging selects the arm64 loader and closes it on shutdown", () => {
  let stopped = false;
  let selected = "";
  const handle = startNodeDiagFromEnv(noopTracer(), STAGING, {
    platform: "linux", arch: "arm64",
    load: (arch) => {
      selected = arch;
      return { start() {}, stop() { stopped = true; } };
    },
  });
  assert.equal(selected, "arm64");
  assert.ok(handle);
  handle.stop();
  assert.equal(stopped, true);
});

test("stall_end keeps zero throttling distinct from unavailable counters", () => {
  const counters = { cgroup_window_ms: 405, cgroup_periods: 4, cgroup_throttled_periods: 0, cgroup_throttled_us: 0 };
  assert.deepEqual(toDiagEvent(JSON.stringify({ type: "stall_end", ...counters, cgroup_path: "/private" }))?.attrs, counters);
  assert.deepEqual(toDiagEvent('{"type":"stall_end","stall_ms":315,"cgroup_throttled_us":null}')?.attrs, { stall_ms: 315 });
  assert.deepEqual(toDiagEvent(JSON.stringify({ type: "stall_start", ...counters }))?.attrs, {});
});

test("only stall events are forwarded, with their listed scalar fields", () => {
  assert.deepEqual(
    toDiagEvent('{"type":"stall_end","t":1,"stall_ms":1516,"profile":"stall-1.cpuprofile","profile_start_ms":1.9,"samples":440,"top_fn":"hot","extra":{"x":1}}'),
    { name: "server.diag.stall_end", attrs: { stall_ms: 1516, profile: "stall-1.cpuprofile", profile_start_ms: 1.9, samples: 440, top_fn: "hot" } },
  );
  assert.deepEqual(
    toDiagEvent('{"type":"stall_end","t":1,"stall_ms":690,"profile":"stall-2.cpuprofile","profile_start_ms":385.2,"start_wait_ms":384.1,"start_call_ms":1.2,"gc_ms":619.7,"gc_before_profile_ms":619.7,"in_gc_at_detect":true,"samples":3,"top_fn":"(garbage collector)"}'),
    { name: "server.diag.stall_end", attrs: { stall_ms: 690, profile: "stall-2.cpuprofile", profile_start_ms: 385.2, start_wait_ms: 384.1, start_call_ms: 1.2, gc_ms: 619.7, gc_before_profile_ms: 619.7, in_gc_at_detect: true, samples: 3, top_fn: "(garbage collector)" } },
  );
  assert.deepEqual(toDiagEvent('{"type":"stall_start","t":1,"age_ms":204}'), { name: "server.diag.stall_start", attrs: { age_ms: 204 } });
  assert.equal(toDiagEvent('{"type":"metrics","rss_mb":1}'), null);
  assert.equal(toDiagEvent("not json"), null);
});

test("a load failure logs and returns null; events written by the module reach the tracer", async () => {
  const linux = { platform: "linux" as const, arch: "x64" };
  assert.equal(startNodeDiagFromEnv(noopTracer(), STAGING, { ...linux, load: () => { throw new Error("boom"); } }), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-diag-test-"));
  const events: TraceLogEvent[] = [];
  const tracer = new BasicTracer({ sink: { record: () => undefined, recordLogEvent: (event) => { events.push(event); } } });
  let stopped = false;
  const fake = {
    start: (opts: Record<string, unknown>) => {
      fs.writeFileSync(path.join(String(opts.dir), "events.jsonl"),
        '{"type":"metrics","rss_mb":1}\n{"type":"stall_start","age_ms":250}\n{"type":"stall_end","stall_ms":900,"top_fn":"f"}\n');
    },
    stop: () => { stopped = true; },
  };
  const handle = startNodeDiagFromEnv(tracer, { ...STAGING, NODE_DIAG_DIR: dir }, { ...linux, load: () => fake, pollMs: 20 });
  assert.ok(handle);
  await new Promise((resolve) => setTimeout(resolve, 80));
  handle.stop();
  assert.equal(stopped, true);
  assert.deepEqual(events.map((e) => e.name), ["server.diag.started", "server.diag.stall_start", "server.diag.stall_end"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the production trial requires one successful claim and stops after 30 minutes", async () => {
  const env = { DEPLOYMENT_ENV: "production", NODE_DIAG_TRIAL: "single-56-v1" };
  const tracer = noopTracer();
  let starts = 0;
  let stops = 0;
  let claims = 0;
  const load = () => ({ start() { starts++; }, stop() { stops++; } });
  const claim = async () => ++claims === 1;
  vi.useFakeTimers();
  try {
    await startProductionDiagTrial(tracer, STAGING, claim, load, "linux", "arm64");
    await startProductionDiagTrial(tracer, { ...env, NODE_DIAG_TRIAL: "true" }, claim, load, "linux", "arm64");
    await startProductionDiagTrial(tracer, env, claim, load, "linux", "x64");
    await startProductionDiagTrial(tracer, env, async () => { throw new Error(); }, load, "linux", "arm64");
    assert.equal(claims, 0);
    assert.equal(starts, 0);
    await Promise.all(Array.from({ length: 9 }, () =>
      startProductionDiagTrial(tracer, env, claim, load, "linux", "arm64")));
    assert.equal(starts, 1);
    vi.advanceTimersByTime(1_799_999);
    assert.equal(stops, 0);
    vi.advanceTimersByTime(1);
    assert.equal(stops, 1);
  } finally {
    vi.useRealTimers();
  }
});
