import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { BasicTracer, type TraceLogEvent } from "@botiverse/raft-shared";
import { nodeDiagDecision, startNodeDiagFromEnv, toDiagEvent } from "./nodeDiag";

const noopTracer = () => new BasicTracer({ sink: { record: () => undefined } });
const STAGING = { NODE_ENV: "production", DEPLOYMENT_ENV: "staging", NODE_DIAG_DIR: "/tmp/nd" };

test("production never loads node-diag, whatever NODE_DIAG_DIR says", () => {
  for (const env of [
    { ...STAGING, DEPLOYMENT_ENV: "production" },
    { ...STAGING, DEPLOYMENT_ENV: "Production" },
    { ...STAGING, DEPLOYMENT_ENV: "prod" },
    { NODE_ENV: "production", NODE_DIAG_DIR: "/tmp/nd" }, // no DEPLOYMENT_ENV: treated as production
  ]) {
    assert.deepEqual(nodeDiagDecision(env, "linux", "x64"), { load: false, reason: "production" }, JSON.stringify(env));
  }
  let loaded = false;
  const handle = startNodeDiagFromEnv(noopTracer(), { ...STAGING, DEPLOYMENT_ENV: "production" }, {
    platform: "linux",
    arch: "x64",
    load: () => {
      loaded = true;
      throw new Error("must not be called");
    },
  });
  assert.equal(handle, null);
  assert.equal(loaded, false, "the loader is not even called in production");
});

test("only staging (or local dev) with NODE_DIAG_DIR on linux x64 loads", () => {
  assert.deepEqual(nodeDiagDecision(STAGING, "linux", "x64"), { load: true, dir: "/tmp/nd", arch: "x64" });
  assert.deepEqual(nodeDiagDecision(STAGING, "linux", "arm64"), { load: false, reason: "platform" }); // no arm64 binary vendored
  assert.deepEqual(nodeDiagDecision({ ...STAGING, NODE_DIAG_DIR: " " }, "linux", "x64"), { load: false, reason: "no_dir" });
  assert.deepEqual(nodeDiagDecision({ ...STAGING, DEPLOYMENT_ENV: "release-qa" }, "linux", "x64"), { load: false, reason: "environment" });
  assert.deepEqual(nodeDiagDecision(STAGING, "darwin", "arm64"), { load: false, reason: "platform" });
  assert.deepEqual(nodeDiagDecision(STAGING, "linux", "ia32"), { load: false, reason: "platform" });
  assert.deepEqual(nodeDiagDecision({ NODE_DIAG_DIR: "/tmp/nd" }, "linux", "x64"), { load: true, dir: "/tmp/nd", arch: "x64" });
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
