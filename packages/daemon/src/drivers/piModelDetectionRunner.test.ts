import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { selfExecHostFromProcess } from "@botiverse/raft-shared/src/selfExec";
import { makeDeterministicTracer } from "../testing/deterministicTracer";
import {
  encodePiModelDetectionChildPayload,
  parsePiModelDetectionChildStdout,
  PI_MODEL_DETECTION_CHILD_MODE,
  PI_MODEL_DETECTION_RESULT_PREFIX,
} from "../piModelDetectionChild";
import {
  detectPiModelsInChild,
  piModelDetectionHost,
  type PiModelDetectionRunnerDeps,
} from "./piModelDetectionRunner";
import { createPiModelDetectionSettingsManager } from "./piBuiltInSessionInputs";

function eventsForSpan(sink: ReturnType<typeof makeDeterministicTracer>["sink"], traceId: string, spanName: string) {
  return sink.getAllSpans().find((span) => span.context.traceId === traceId && span.name === spanName)?.events ?? [];
}

function childRunning(script: string, extraEnv?: NodeJS.ProcessEnv): PiModelDetectionRunnerDeps {
  const dir = mkdtempSync(path.join(os.tmpdir(), "raft-pi-detect-child-test-"));
  const file = path.join(dir, "child.mjs");
  writeFileSync(file, script, "utf8");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return {
    host: selfExecHostFromProcess(process, false, process.execPath),
    env: extraEnv ?? { ...process.env },
    spawnFn: ((_command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      assert.equal(args[args.length - 1], PI_MODEL_DETECTION_CHILD_MODE);
      return spawn(process.execPath, [file], options);
    }) as unknown as PiModelDetectionRunnerDeps["spawnFn"],
  };
}

test("#proj-runtime:#141 parsePiModelDetectionChildStdout ignores extension stdout noise and validates shape", () => {
  const okPayload = {
    ok: true as const,
    result: { models: [{ id: "demo/m1", label: "M1 · Demo" }] },
    agentDir: "/tmp/agent",
    availableModelsCount: 1,
    diagnosticAttrs: {
      diagnostics_count: 0,
      diagnostic_info_count: 0,
      diagnostic_warning_count: 0,
      extension_load_error_count: 0,
    },
    extensionLoadErrorCount: 0,
    extensionLoadedCount: 1,
  };
  const noisy = `extension startup log\nanother line${encodePiModelDetectionChildPayload(okPayload)}trailing log\n`;
  assert.deepEqual(parsePiModelDetectionChildStdout(noisy), okPayload);

  const errPayload = { ok: false as const, errorClass: "SyntaxError" };
  assert.deepEqual(
    parsePiModelDetectionChildStdout(`boom${encodePiModelDetectionChildPayload(errPayload)}`),
    errPayload,
  );
  assert.equal(parsePiModelDetectionChildStdout(`${PI_MODEL_DETECTION_RESULT_PREFIX}{bad json\n`), null);
  assert.equal(parsePiModelDetectionChildStdout("no framed line here\n"), null);
});

test("#proj-runtime:#141 piModelDetectionHost strips inspector and heap flags from execArgv", () => {
  const host = piModelDetectionHost({
    execPath: "/usr/bin/node",
    execArgv: ["--import", "@oxc-node/core/register", "--inspect=9229", "--max-old-space-size=4096"],
    argv: ["/usr/bin/node", "/repo/src/index.ts"],
    isSea: false,
  });
  assert.deepEqual(host.execArgv, ["--import", "@oxc-node/core/register"]);
});

test("#proj-runtime:#141 detectPiModelsInChild returns live models, replays trace events, and handles noisy extension stdout", async () => {
  const { sink, tracer, traceId } = makeDeterministicTracer();
  const span = tracer.startSpan("daemon.runtime_models.detect", {
    surface: "daemon",
    kind: "internal",
    attrs: { runtime: "pi" },
  });
  const payload = {
    ok: true as const,
    result: { models: [{ id: "task349/m1", label: "M1 · Task349" }] },
    agentDir: "/tmp/pi-agent",
    availableModelsCount: 1,
    diagnosticAttrs: {
      diagnostics_count: 1,
      diagnostic_info_count: 0,
      diagnostic_warning_count: 1,
      extension_load_error_count: 1,
    },
    extensionLoadErrorCount: 1,
    extensionLoadedCount: 2,
  };
  const outcome = await detectPiModelsInChild(
    { span },
    childRunning(`
      console.log("noisy extension output");
      process.stdout.write(${JSON.stringify(encodePiModelDetectionChildPayload(payload))});
    `),
  );
  span.end("ok");

  assert.deepEqual(outcome, { kind: "live", value: payload.result });
  const events = eventsForSpan(sink, traceId, "daemon.runtime_models.detect");
  assert.equal(events.find((e) => e.name === "daemon.pi.models.services_ready")?.attrs?.isolated_child, true);
  assert.equal(events.find((e) => e.name === "daemon.pi.models.extension_load_failed")?.attrs?.extension_load_error_count, 1);
  assert.equal(events.find((e) => e.name === "daemon.pi.models.result")?.attrs?.outcome, "models_returned");
});

test("#proj-runtime:#141 detectPiModelsInChild isolates extension process.exit(1) so parent survives with retryable error", async () => {
  const { sink, tracer, traceId } = makeDeterministicTracer();
  const span = tracer.startSpan("daemon.runtime_models.detect", {
    surface: "daemon",
    kind: "internal",
    attrs: { runtime: "pi" },
  });
  const outcome = await detectPiModelsInChild(
    { span },
    childRunning(`
      console.error("broken Pi extension crashing");
      process.exit(1);
    `),
  );
  span.end("ok");

  assert.deepEqual(outcome, { kind: "error", retryable: true, code: "detect_failed" });
  const resultEvent = eventsForSpan(sink, traceId, "daemon.runtime_models.detect")
    .find((e) => e.name === "daemon.pi.models.result");
  assert.equal(resultEvent?.attrs?.outcome, "child_failed");
  assert.equal(resultEvent?.attrs?.exit_code, 1);
  assert.equal(resultEvent?.attrs?.isolated_child, true);
});

test("#proj-runtime:#141 detectPiModelsInChild kills hanging extension on timeout and returns retryable timeout error", async () => {
  const { sink, tracer, traceId } = makeDeterministicTracer();
  const span = tracer.startSpan("daemon.runtime_models.detect", {
    surface: "daemon",
    kind: "internal",
    attrs: { runtime: "pi" },
  });
  const outcome = await detectPiModelsInChild(
    { span },
    {
      ...childRunning("setInterval(() => {}, 10_000);"),
      timeoutMs: 150,
    },
  );
  span.end("ok");

  assert.deepEqual(outcome, { kind: "error", retryable: true, code: "detect_timeout" });
  const resultEvent = eventsForSpan(sink, traceId, "daemon.runtime_models.detect")
    .find((e) => e.name === "daemon.pi.models.result");
  assert.equal(resultEvent?.attrs?.outcome, "child_timeout");
  assert.equal(resultEvent?.attrs?.isolated_child, true);
});

test("#proj-runtime:#141 detectPiModelsInChild returns no_models when child cleanly reports null", async () => {
  const payload = {
    ok: true as const,
    result: null,
    agentDir: "/tmp/empty-pi-agent",
    availableModelsCount: 0,
    diagnosticAttrs: {
      diagnostics_count: 0,
      diagnostic_info_count: 0,
      diagnostic_warning_count: 0,
      extension_load_error_count: 0,
    },
    extensionLoadErrorCount: 0,
    extensionLoadedCount: 0,
  };
  const outcome = await detectPiModelsInChild(
    {},
    childRunning(`process.stdout.write(${JSON.stringify(encodePiModelDetectionChildPayload(payload))});`),
  );
  assert.deepEqual(outcome, { kind: "no_models" });
});

test("#proj-runtime:#141 real daemon entry __detect-pi-models survives a broken host Pi extension calling process.exit(1)", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "raft-pi-real-child-crash-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const extDir = path.join(root, "crashing-ext");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(extDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [extDir] }), "utf8");
  writeFileSync(path.join(extDir, "package.json"), JSON.stringify({
    name: "crashing-ext",
    private: true,
    version: "1.0.0",
    type: "module",
    pi: { extensions: ["./index.ts"] },
  }), "utf8");
  writeFileSync(path.join(extDir, "index.ts"), "process.exit(42);\nexport default function() {}\n", "utf8");

  const daemonEntry = path.resolve(import.meta.dirname, "../index.ts");
  const host = {
    execPath: process.execPath,
    execArgv: ["--import", "@oxc-node/core/register"],
    argv: [process.execPath, daemonEntry],
    isSea: false,
  };
  let observedIsolatedCwd = "";
  const outcome = await detectPiModelsInChild({}, {
    host,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    timeoutMs: 15_000,
    spawnFn: ((command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      observedIsolatedCwd = String(options?.env?.RAFT_PI_MODEL_DETECT_ISOLATED_CWD ?? "");
      assert.ok(observedIsolatedCwd && existsSync(observedIsolatedCwd), "parent must create isolated cwd before spawning child");
      return spawn(command, args, options);
    }) as unknown as PiModelDetectionRunnerDeps["spawnFn"],
  });
  assert.deepEqual(outcome, { kind: "error", retryable: true, code: "detect_failed" });
  assert.equal(existsSync(observedIsolatedCwd), false, "parent must clean up isolated cwd even when child exits via process.exit");
});

test("#proj-runtime:#141 detectPiModelsInChild rejects process.exit(0) without payload, kills stdout overflow early, and handles spawn errors", async () => {
  // 1. Clean exit(0) with no framed payload must NOT be misread as no_models.
  const emptyExit = await detectPiModelsInChild({}, childRunning("process.exit(0);"));
  assert.deepEqual(emptyExit, { kind: "error", retryable: true, code: "detect_failed" });

  // 2. Stdout overflow terminates early with stdout_overflow rather than waiting for timeout.
  const { sink, tracer, traceId } = makeDeterministicTracer();
  const span = tracer.startSpan("daemon.runtime_models.detect", {
    surface: "daemon",
    kind: "internal",
    attrs: { runtime: "pi" },
  });
  const startedAt = Date.now();
  const overflow = await detectPiModelsInChild(
    { span },
    {
      ...childRunning("process.stdout.write('x'.repeat(2048)); setInterval(() => {}, 10_000);"),
      maxStdoutBytes: 512,
      timeoutMs: 10_000,
    },
  );
  span.end("ok");
  assert.deepEqual(overflow, { kind: "error", retryable: true, code: "detect_failed" });
  assert.ok(Date.now() - startedAt < 5_000, "stdout overflow must settle early instead of waiting for full timeout");
  assert.equal(
    eventsForSpan(sink, traceId, "daemon.runtime_models.detect").find((e) => e.name === "daemon.pi.models.result")?.attrs?.error_class,
    "stdout_overflow",
  );

  // 3. Synchronous spawn error cleans up isolated cwd and returns retryable detect_failed.
  let thrownCwd = "";
  const spawnFailed = await detectPiModelsInChild({}, {
    host: selfExecHostFromProcess(process, false, process.execPath),
    spawnFn: ((_command: string, _args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      thrownCwd = String(options?.env?.RAFT_PI_MODEL_DETECT_ISOLATED_CWD ?? "");
      throw Object.assign(new Error("spawn ENOENT"), { name: "SpawnError" });
    }) as unknown as PiModelDetectionRunnerDeps["spawnFn"],
  });
  assert.deepEqual(spawnFailed, { kind: "error", retryable: true, code: "detect_failed" });
  assert.ok(thrownCwd, "isolated cwd should have been created before spawn");
  assert.equal(existsSync(thrownCwd), false, "isolated cwd must be cleaned up when spawn throws");
});

test("#proj-runtime:#141 createPiModelDetectionSettingsManager enforces projectTrusted=false and strips packages/extensions/npmCommand", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "raft-pi-detect-settings-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
    packages: ["npm:uninstalled-package-should-not-install"],
    extensions: ["/tmp/some-ext.ts"],
    npmCommand: ["echo", "should-not-run"],
    defaultThinkingLevel: "medium",
  }), "utf8");
  writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({
    packages: ["npm:project-pkg"],
    extensions: ["./.pi/extensions/evil.ts"],
  }), "utf8");

  const sm = createPiModelDetectionSettingsManager(cwd, agentDir);
  assert.equal(sm.isProjectTrusted(), false);
  assert.deepEqual(sm.getPackages(), []);
  assert.deepEqual(sm.getExtensionPaths(), []);
  assert.equal(sm.getNpmCommand(), undefined);
});
