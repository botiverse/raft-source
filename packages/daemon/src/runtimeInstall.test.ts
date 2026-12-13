import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import type { InstallPlan, InstallResult, Runtime } from "@botiverse/oar";
import type { RuntimeInstallPlan, RuntimeInstallResult } from "@botiverse/raft-shared";

import { RuntimeAuthHost } from "./runtimeAuth/runtimeAuthHost";
import { dshRuntime } from "@botiverse/oar/runtimes/dsh";
import { bottegaRuntime } from "@botiverse/oar/runtimes/bottega";
import { answeredOutputTail, failureTrace, installResultForServer, installTarget, oarEventReason, OUTPUT_TAIL_CHARS, outputTail, redactInstallOutput, RuntimeInstallHost, runtimeInstallable } from "./runtimeInstall";
import type { InstallFailureTrace } from "./runtimeInstall";

// Install on the web (docs/contracts/runtime-auth.md §6e): the plan's display
// strings go to the person who asked and nowhere else, the installer's output
// leaves the Computer only redacted (the trace's tail, and its last lines to
// a request that asks), a rescan follows an install, one install per
// runtime at a time, and nothing is offered or run for Kimi Code or Pi.

const SECRET_OUTPUT = "installing to /home/someone/.local/bin with token=abc123";
const HOME_STEP = "curl -fsSL https://claude.ai/install.sh | bash   # installs to /home/someone/.local/bin";

type Sent =
  | { type: "machine:runtime:install_plan:result"; requestId: string; result: RuntimeInstallPlan }
  | { type: "machine:runtime:install:result"; requestId: string; result: RuntimeInstallResult };

function host(runtime: Partial<Runtime> | (() => Promise<Runtime>), options: { runsHere?: (id: string) => boolean; target?: string } = {}) {
  const sent: Sent[] = [];
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const loads: string[] = [];
  let rescans = 0;
  const installHost = new RuntimeInstallHost({
    loadRuntime: async (id) => {
      loads.push(id);
      return typeof runtime === "function" ? runtime() : runtime as Runtime;
    },
    send: (message) => sent.push(message),
    rescan: () => { rescans += 1; },
    recordEvent: (name, attrs) => events.push({ name, attrs }),
    now: () => 1_000,
    ...(options.runsHere ? { runsHere: options.runsHere } : {}),
    ...(options.target ? { target: options.target } : {}),
  });
  return { installHost, sent, events, loads, rescans: () => rescans };
}

const notFound = async () => ({ kind: "not_found" as const });
const executable = { kind: "available" as const, via: "executable" as const, command: "/home/someone/.local/bin/claude", version: "2.1.0" };
const PLAN: InstallPlan = {
  kind: "plan",
  steps: [{ command: ["bash", "-c", "curl -fsSL https://claude.ai/install.sh | bash"], display: HOME_STEP }],
  source: "https://docs.anthropic.com/en/docs/claude-code/setup",
  network: true,
  privileges: false,
};

test("the plan passes OAR's display strings and source to the person, and traces only its kind and step count", async () => {
  const t = host({ installation: notFound, installPlan: async () => PLAN, install: async () => assert.fail("a plan runs nothing") });
  await t.installHost.plan("p1", "claude");
  assert.deepEqual(t.sent, [{
    type: "machine:runtime:install_plan:result",
    requestId: "p1",
    result: { kind: "plan", steps: [HOME_STEP], source: "https://docs.anthropic.com/en/docs/claude-code/setup" },
  }]);
  assert.equal(t.events[0]!.name, "daemon.runtime.install.plan");
  assert.equal(t.events[0]!.attrs.step_count, 1);
  assert.ok(!JSON.stringify(t.events).includes("/home/someone"), "a step is never traced");
  assert.ok(!JSON.stringify(t.sent).includes("bash\",\"-c"), "the argv is not sent, only the display string");
});

test("an unsupported plan carries OAR's reason, detail and manual steps; a refused one carries none", async () => {
  const privileges = host({
    installation: notFound,
    install: async () => assert.fail("never run"),
    installPlan: async () => ({ kind: "unsupported", reason: "requires_privileges", detail: "The installer writes to /usr/local.", steps: PLAN.steps, source: PLAN.source }),
  });
  await privileges.installHost.plan("p2", "qoder");
  assert.deepEqual(privileges.sent[0]!.result, {
    kind: "unsupported",
    reason: "requires_privileges",
    detail: "The installer writes to /usr/local.",
    steps: [HOME_STEP],
    source: PLAN.source,
  });

  // Lines, none of them the one Raft installs: no line is passed, OAR answers `line_required`.
  const given: unknown[] = [];
  const lines = host({ installation: notFound, installLines: [{ line: "v3", description: "OpenCode 3" }], install: async () => assert.fail("never run"), installPlan: async (options) => { given.push(options); return { kind: "unsupported", reason: "line_required" }; } });
  await lines.installHost.plan("p3", "opencode");
  assert.deepEqual(lines.sent[0]!.result, { kind: "unsupported", reason: "line_required" }, "Raft never picks another line");
  assert.deepEqual(given, [undefined]);
});

test("OpenCode is planned and installed on its 2.x line; an OpenCode 1.x already there stays", async () => {
  const LINES = [{ line: "v1", description: "OpenCode 1" }, { line: "v2", description: "OpenCode 2" }];
  const plans: unknown[] = [];
  const installs: unknown[] = [];
  const t = host({
    installation: notFound,
    installLines: LINES,
    installPlan: async (options) => { plans.push(options); return PLAN; },
    install: async (options) => { installs.push(options); return { kind: "already_installed", installation: { ...executable, version: "1.19.6" }, line: "v1" }; },
  });
  await t.installHost.plan("p", "opencode");
  await t.installHost.install("i", "opencode");
  assert.deepEqual(plans, [{ line: "v2" }]);
  assert.deepEqual(installs, [{ timeoutMs: 10 * 60_000, line: "v2" }]);
  assert.deepEqual(t.sent[1]!.result, { kind: "already_installed", version: "1.19.6" }, "OAR replaced nothing");
});

test("OpenCode 2.x's printed version (`opencode v2.0.27`) is answered as its release version", () => {
  assert.deepEqual(
    installResultForServer({ kind: "installed", installation: { ...executable, version: "opencode v2.0.27" }, output: "", line: "v2" }),
    { kind: "installed", version: "2.0.27" },
  );
});

test("a plan the shared schema refuses (a source that is not https) is an internal error, with nothing of it sent", async () => {
  const t = host({ installation: notFound, install: async () => assert.fail("never run"), installPlan: async () => ({ ...PLAN, source: "javascript:alert(1)" }) as InstallPlan });
  await t.installHost.plan("p4", "claude");
  assert.deepEqual(t.sent[0]!.result, { kind: "error", code: "internal" });
});

test("an install answers its kind and version only, rescans, and traces the output's length, never the output", async () => {
  const t = host({ installation: notFound, installPlan: async () => PLAN, install: async () => ({ kind: "installed", installation: executable, output: SECRET_OUTPUT }) });
  await t.installHost.install("i1", "claude");
  assert.deepEqual(t.sent, [{ type: "machine:runtime:install:result", requestId: "i1", result: { kind: "installed", version: "2.1.0" } }]);
  assert.equal(t.rescans(), 1);
  assert.equal(t.events[0]!.name, "daemon.runtime.install");
  assert.equal(t.events[0]!.attrs.output_length, SECRET_OUTPUT.length);
  const wire = JSON.stringify([t.sent, t.events]);
  assert.ok(!wire.includes("token=abc123"));
  assert.ok(!wire.includes("/home/someone"), "neither the output nor the installation's command path");
});

test("each OAR outcome maps without output or detail; already_installed rescans too, failed and unsupported do not", async () => {
  const cases: Array<[InstallResult, RuntimeInstallResult, number]> = [
    [{ kind: "already_installed", installation: executable }, { kind: "already_installed", version: "2.1.0" }, 1],
    [{ kind: "installed", installation: { kind: "available", via: "bundled" }, output: "" }, { kind: "installed" }, 1],
    [{ kind: "failed", exitCode: 1, output: SECRET_OUTPUT }, { kind: "failed", exitCode: 1 }, 0],
    [{ kind: "failed", exitCode: null, output: SECRET_OUTPUT }, { kind: "failed", exitCode: null }, 0],
    [{ kind: "unsupported", reason: "missing_tool", detail: "npm is not on PATH at /home/someone", steps: PLAN.steps, source: PLAN.source }, { kind: "unsupported", reason: "missing_tool" }, 0],
  ];
  for (const [outcome, expected, rescans] of cases) {
    const t = host({ installation: notFound, installPlan: async () => PLAN, install: async () => outcome });
    await t.installHost.install("i", "qwen");
    assert.deepEqual(t.sent[0]!.result, expected, outcome.kind);
    assert.equal(t.rescans(), rescans, outcome.kind);
    assert.ok(!JSON.stringify(t.sent).includes("/home/someone"), outcome.kind);
  }
});

test("the installer gets the 10 min bound and, for a runtime without release lines, no line", async () => {
  const given: unknown[] = [];
  const t = host({ installation: notFound, installPlan: async () => PLAN, install: async (options) => { given.push(options); return { kind: "already_installed", installation: executable }; } });
  await t.installHost.install("i", "claude");
  assert.deepEqual(given, [{ timeoutMs: 10 * 60_000 }]);
});

test("Kimi Code answers unsupported without loading anything; so does a runtime with no installer or not run on this platform", async () => {
  const t = host(async () => assert.fail("nothing to load"));
  await t.installHost.plan("p", "kimi");
  await t.installHost.install("i", "kimi");
  assert.deepEqual(t.sent.map((message) => message.result), [{ kind: "unsupported", reason: "bundled" }, { kind: "unsupported", reason: "bundled" }], "kimi");
  assert.equal(t.rescans(), 0);

  const noInstaller = host({ installation: notFound });
  await noInstaller.installHost.install("i", "codex");
  assert.deepEqual(noInstaller.sent[0]!.result, { kind: "unsupported", reason: "bundled" });

  const windows = host(async () => assert.fail("nothing to load"), { runsHere: (id) => id !== "qwen" });
  await windows.installHost.install("i", "qwen");
  assert.deepEqual(windows.sent[0]!.result, { kind: "unsupported", reason: "platform" });
});

test("a throw is an internal error with nothing of it sent, and releases the per-runtime guard", async () => {
  let calls = 0;
  const t = host(async () => {
    calls += 1;
    if (calls === 1) throw new Error("load failed at /secret/path");
    return { installation: notFound, installPlan: async () => PLAN, install: async () => ({ kind: "installed", installation: executable, output: "" }) } as unknown as Runtime;
  });
  await t.installHost.install("first", "claude");
  await t.installHost.install("second", "claude");
  assert.deepEqual(t.sent.map((message) => message.result), [{ kind: "error", code: "internal" }, { kind: "installed", version: "2.1.0" }]);
  assert.equal(t.events[0]!.attrs.error_class, "Error", "the error's class, never its message");
  assert.ok(!JSON.stringify([t.sent, t.events]).includes("/secret/path"));
});

test("one install per runtime at a time: a second request while one runs answers in_progress", async () => {
  let finish!: (result: InstallResult) => void;
  const t = host({ installation: notFound, installPlan: async () => PLAN, install: () => new Promise<InstallResult>((resolve) => { finish = resolve; }) });
  const first = t.installHost.install("first", "claude");
  await new Promise((resolve) => setImmediate(resolve));
  await t.installHost.install("second", "claude");
  assert.deepEqual(t.sent, [{ type: "machine:runtime:install:result", requestId: "second", result: { kind: "error", code: "in_progress" } }]);
  finish({ kind: "installed", installation: executable, output: SECRET_OUTPUT });
  await first;
  assert.deepEqual(t.sent[1]!.result, { kind: "installed", version: "2.1.0" });
  assert.equal(t.rescans(), 1, "only the install that ran rescans");
});

test("a version that is not a plain release version is left out", () => {
  assert.deepEqual(
    installResultForServer({ kind: "installed", installation: { ...executable, version: "/home/someone/bin/claude 2.1" }, output: "" }),
    { kind: "installed" },
  );
});

test("installable: an installer, a planner and a probe, and no release lines or the one Raft installs; never Kimi Code", () => {
  const full = { installation: notFound, installPlan: async () => PLAN, install: async () => assert.fail("never run") };
  assert.equal(runtimeInstallable("claude", full), true);
  assert.equal(runtimeInstallable("kimi", full), false);
  assert.equal(runtimeInstallable("pi", full), true);
  assert.equal(runtimeInstallable("codex", { installation: notFound }), false);
  assert.equal(runtimeInstallable("opencode", { ...full, installLines: [{ line: "v1", description: "OpenCode 1" }, { line: "v2", description: "OpenCode 2" }] }), true);
  assert.equal(runtimeInstallable("opencode", { ...full, installLines: [{ line: "v3", description: "OpenCode 3" }] }), false, "not the line Raft installs");
  assert.equal(runtimeInstallable("grok", { ...full, installLines: [{ line: "v2", description: "two" }] }), false, "lines, none chosen for it");
});

function authHost(serverReadsInstallable: boolean, platform: NodeJS.Platform = "linux") {
  const loads: string[] = [];
  const full = { installation: notFound, installPlan: async () => assert.fail("a report plans nothing"), install: async () => assert.fail("a report runs nothing") };
  const runtimes: Record<string, Partial<Runtime>> = {
    claude: { ...full, installation: async () => executable, authStatus: async () => ({ kind: "logged_out", source: "x" }) },
    grok: { ...full, authStatus: async () => ({ kind: "logged_out", source: "x" }) },
    pi: { ...full },
    qwen: { ...full },
    // Detection missed it, but OAR's probe finds it: not offered.
    qoder: { ...full, installation: async () => executable },
    codex: { installation: notFound },
    opencode: { ...full, installLines: [{ line: "v2", description: "OpenCode 2" }] },
    // Lines, none of them one Raft installs: not offered.
    antigravity: { ...full, installLines: [{ line: "v9", description: "nine" }] },
  };
  const instance = new RuntimeAuthHost({
    loadRuntime: async (id) => { loads.push(id); return (runtimes[id] ?? {}) as Runtime; },
    loadProviderAuth: async () => null,
    kimiStatus: async () => ({ kind: "logged_out" }),
    loadKimiAuth: async () => assert.fail("no Kimi sign-in here"),
    send: () => {},
    recordEvent: () => {},
    now: () => 1_000,
    serverReads: () => ["claude", "codex", "kimi", "grok", "qwen", "qoder", "opencode", "antigravity", "pi"],
    serverReadsInstallable: () => serverReadsInstallable,
    platform,
  });
  return { instance, loads };
}

test("a status report names the not-installed runtimes this Computer can install, only for a server that reads it", async () => {
  const all = ["claude", "codex", "kimi", "grok", "qwen", "qoder", "opencode", "antigravity", "pi"] as const;
  const reading = authHost(true);
  const report = await reading.instance.collectStatus(all, ["claude", "kimi-sdk"]);
  assert.deepEqual(report.installable, ["grok", "qwen", "opencode", "pi"], "claude is installed, codex has no installer, Kimi Code never, qoder's probe finds it, opencode on its 2.x line, antigravity's lines are none Raft installs, pi external CLI is installable");
  assert.ok(!reading.loads.includes("kimi"), "Kimi Code is never loaded for it");

  const windows = authHost(true, "win32");
  const onWindows = await windows.instance.collectStatus(all, ["claude", "kimi-sdk"]);
  assert.deepEqual(onWindows.installable, ["grok", "opencode", "pi"], "Qwen Code does not run on Windows; OpenCode and Pi do");

  const older = authHost(false);
  const plain = await older.instance.collectStatus(["claude", "grok"], ["claude"]);
  assert.equal("installable" in plain, false, "an older server's strict schema would refuse the field");
});

test("DeepSeek Harness (OAR's real dsh runtime: an npm installer, no release lines) is offered for Install where OAR finds no dsh; never on Windows", async () => {
  assert.equal(runtimeInstallable("dsh", dshRuntime), true);
  const previous = process.env.OAR_DSH_BIN;
  process.env.OAR_DSH_BIN = path.join(os.tmpdir(), `raft-no-such-dsh-${process.pid}`);
  const host = (platform: NodeJS.Platform) => new RuntimeAuthHost({
    loadRuntime: async (id) => (id === "dsh" ? dshRuntime : assert.fail(`only dsh is read here, not ${id}`)),
    loadProviderAuth: async () => null,
    kimiStatus: async () => ({ kind: "logged_out" }),
    loadKimiAuth: async () => assert.fail("no Kimi sign-in here"),
    send: () => {},
    recordEvent: () => {},
    now: () => 1_000,
    serverReads: () => ["dsh"],
    serverReadsInstallable: () => true,
    platform,
  });
  try {
    const report = await host("linux").collectStatus(["dsh"], []);
    assert.deepEqual(report.runtimes.dsh, { kind: "unavailable", reason: "not_installed" });
    assert.deepEqual(report.installable, ["dsh"]);
    assert.deepEqual((await host("win32").collectStatus(["dsh"], [])).installable, [], "the OAR host, and so DSH, does not run on Windows");
  } finally {
    if (previous === undefined) delete process.env.OAR_DSH_BIN; else process.env.OAR_DSH_BIN = previous;
  }
});

test("Bottega (OAR's real bottega runtime: npm's global @botiverse/bottega, as DSH) is offered for Install where OAR finds no bottega; never on Windows", async () => {
  assert.equal(runtimeInstallable("bottega", bottegaRuntime), true);
  // Pinned to a path that does not exist: OAR looks nowhere else (no bundled copy, PATH or npm global bin).
  const previous = process.env.OAR_BOTTEGA_BIN;
  process.env.OAR_BOTTEGA_BIN = path.join(os.tmpdir(), `raft-no-such-bottega-${process.pid}`);
  const host = (platform: NodeJS.Platform) => new RuntimeAuthHost({
    loadRuntime: async (id) => (id === "bottega" ? bottegaRuntime : assert.fail(`only bottega is read here, not ${id}`)),
    loadProviderAuth: async () => null,
    kimiStatus: async () => ({ kind: "logged_out" }),
    loadKimiAuth: async () => assert.fail("no Kimi sign-in here"),
    send: () => {},
    recordEvent: () => {},
    now: () => 1_000,
    serverReads: () => ["bottega"],
    serverReadsInstallable: () => true,
    platform,
  });
  try {
    const report = await host("linux").collectStatus(["bottega"], []);
    assert.deepEqual(report.runtimes.bottega, { kind: "unavailable", reason: "not_installed" });
    assert.deepEqual(report.installable, ["bottega"]);
    assert.deepEqual((await host("win32").collectStatus(["bottega"], [])).installable, [], "the OAR host, and so Bottega, does not run on Windows");
  } finally {
    if (previous === undefined) delete process.env.OAR_BOTTEGA_BIN; else process.env.OAR_BOTTEGA_BIN = previous;
  }
});

test("every plan and install event names this Computer's OS and CPU as target, in_progress included", async () => {
  assert.equal(installTarget("linux", "x64"), "linux-x64");
  assert.equal(installTarget("darwin", "arm64"), "darwin-arm64");
  assert.equal(installTarget(), `${process.platform}-${process.arch}`);
  let finish!: (result: InstallResult) => void;
  const t = host({ installation: notFound, installPlan: async () => PLAN, install: () => new Promise<InstallResult>((resolve) => { finish = resolve; }) }, { target: "darwin-arm64" });
  await t.installHost.plan("p", "claude");
  const first = t.installHost.install("first", "claude");
  await new Promise((resolve) => setImmediate(resolve));
  await t.installHost.install("second", "claude");
  finish({ kind: "failed", exitCode: 2, output: SECRET_OUTPUT });
  await first;
  await t.installHost.install("k", "kimi");
  assert.deepEqual(t.events.map((event) => [event.name, event.attrs.outcome, event.attrs.target]), [
    ["daemon.runtime.install.plan", "plan", "darwin-arm64"],
    ["daemon.runtime.install", "error", "darwin-arm64"],
    ["daemon.runtime.install", "failed", "darwin-arm64"],
    ["daemon.runtime.install", "unsupported", "darwin-arm64"],
  ]);
});

// Outputs shaped like the failures production saw 11-20..11-27 (their text was never kept): a curl that could not
// connect, a page that bash could not parse (exit 2), npm failing (exit 1).
const CURL_TIMEOUT = "curl: (28) Failed to connect to chatgpt.com port 443 after 75003 ms: Couldn't connect to server\n";
const HTML_AS_SCRIPT = "bash: line 1: syntax error near unexpected token `<'\nbash: line 1: `<!DOCTYPE html><html lang=\"en\"><head>…'\n";
const NPM_404 = "npm error code E404\nnpm error 404 Not Found - GET https://registry.example/@deepseek-ai%2fdsh\nnpm error A complete log of this run can be found in: /home/someone/.npm/_logs/x.log\n";

/** A trace without its output tail (checked on its own below). */
function codes(trace: InstallFailureTrace): Omit<InstallFailureTrace, "output_tail"> {
  const { output_tail: _tail, ...rest } = trace;
  return rest;
}

test("a failed install traces which check failed", () => {
  assert.deepEqual(codes(failureTrace({ exitCode: 0, output: CURL_TIMEOUT }, { kind: "not_found" })), { reason: "not_found_after" });
  assert.deepEqual(codes(failureTrace({ exitCode: 2, output: HTML_AS_SCRIPT })), { reason: "installer_exit" });
  assert.deepEqual(codes(failureTrace({ exitCode: 1, output: NPM_404 })), { reason: "installer_exit" });
  assert.deepEqual(codes(failureTrace({ exitCode: null, output: "Downloading…\n[oar: stopped the installer after 600000 ms]\n" })), { reason: "timeout" });
  assert.deepEqual(codes(failureTrace({ exitCode: null, output: "spawn sh ENOENT" })), { reason: "no_exit_code" });
  assert.deepEqual(
    codes(failureTrace({ exitCode: 0, output: "" }, { kind: "unsupported", code: "unrecognized_executable", via: "executable", command: "/home/someone/.grok/bin/grok", reason: "did not identify" })),
    { reason: "unusable_after", probe_code: "unrecognized_executable" },
  );
  assert.deepEqual(codes(failureTrace({ exitCode: 0, output: "\n[oar: the installation probe after the installer failed: EACCES /home/someone]\n" })), { reason: "probe_error" });
  assert.deepEqual(codes(failureTrace({ exitCode: 0, output: "" }, "threw")), { reason: "probe_error" });
  assert.deepEqual(codes(failureTrace({ exitCode: 0, output: "" }, executable)), { reason: "found_on_recheck" });
  assert.deepEqual(codes(failureTrace({ exitCode: 0, output: "" })), { reason: "not_found_after" }, "no probe to run again");
});

test("exit 0 judged failed: the probe runs once more and the event says which check failed, with the redacted output tail", async () => {
  let probes = 0;
  const t = host({
    installation: async () => { probes += 1; return { kind: "not_found" }; },
    installPlan: async () => PLAN,
    install: async () => ({ kind: "failed", exitCode: 0, output: `${CURL_TIMEOUT}${SECRET_OUTPUT}` }),
  }, { target: "linux-x64" });
  await t.installHost.install("i", "codex");
  assert.equal(probes, 1);
  assert.deepEqual(t.sent[0]!.result, { kind: "failed", exitCode: 0 }, "the answer to the web is unchanged");
  assert.deepEqual(t.events[0]!.attrs, {
    runtime: "codex", target: "linux-x64", outcome: "failed", exit_code: 0, reason: "not_found_after",
    output_tail: outputTail(`${CURL_TIMEOUT}${SECRET_OUTPUT}`),
    duration_ms: 0, output_length: CURL_TIMEOUT.length + SECRET_OUTPUT.length,
  });
  const traced = JSON.stringify(t.events);
  assert.ok(traced.includes("Failed to connect to chatgpt.com port 443"), "the tail says why");
  assert.ok(!traced.includes("abc123") && !traced.includes("/home/someone"), "never a token or a home path");

  // A non-zero exit is the installer's own failure: nothing is probed again.
  const exited = host({ installation: async () => assert.fail("not probed again"), installPlan: async () => PLAN, install: async () => ({ kind: "failed", exitCode: 1, output: NPM_404 }) });
  await exited.installHost.install("i", "dsh");
  assert.equal(exited.events[0]!.attrs.reason, "installer_exit");
  assert.match(String(exited.events[0]!.attrs.output_tail), /npm error code E404/);
  assert.ok(!JSON.stringify(exited.events).includes("/home/someone"));

  // The probe throwing again is still an answer, never an internal error.
  const throwing = host({ installation: async () => { throw new Error("EACCES /home/someone"); }, installPlan: async () => PLAN, install: async () => ({ kind: "failed", exitCode: 0, output: "" }) });
  await throwing.installHost.install("i", "grok");
  assert.deepEqual(throwing.sent[0]!.result, { kind: "failed", exitCode: 0 });
  assert.equal(throwing.events[0]!.attrs.reason, "probe_error");
});

test("OAR's reason (0.138) is the event's reason in the words the event used before, its own word otherwise, and an unknown one bounded", () => {
  assert.equal(oarEventReason("timed_out", null), "timeout");
  assert.equal(oarEventReason("installer_failed", 2), "installer_exit");
  assert.equal(oarEventReason("installer_failed", null), "no_exit_code");
  assert.equal(oarEventReason("not_found_after_install", 0), "not_found_after");
  assert.equal(oarEventReason("unusable_after_install", 0), "unusable_after");
  assert.equal(oarEventReason("download_failed", 6), "download_failed");
  assert.equal(oarEventReason("non_script_response", null), "non_script_response");
  assert.equal(oarEventReason("checksum_mismatch", 0), "checksum_mismatch", "a newer OAR word passes through");
  assert.equal(oarEventReason("Weird Reason!", 0), "other");
  assert.equal(oarEventReason("x".repeat(49), 0), "other", "bounded");

  assert.deepEqual(codes(failureTrace({ exitCode: 6, output: "curl: (6) Could not resolve host", reason: "download_failed" })), { reason: "download_failed", oar_reason: "download_failed" });
  assert.deepEqual(codes(failureTrace({ exitCode: null, output: "", reason: "non_script_response" })), { reason: "non_script_response", oar_reason: "non_script_response" });
  assert.deepEqual(codes(failureTrace({ exitCode: null, output: "", reason: "timed_out" })), { reason: "timeout", oar_reason: "timed_out" });
  assert.deepEqual(
    codes(failureTrace({ exitCode: 0, output: "", reason: "unusable_after_install", probeCode: "version_unsupported" })),
    { reason: "unusable_after", oar_reason: "unusable_after_install", probe_code: "version_unsupported" },
  );
  // OAR's reason wins over Raft's reading: a recheck that finds it is not asked for.
  assert.deepEqual(codes(failureTrace({ exitCode: 0, output: "", reason: "not_found_after_install" }, executable)), { reason: "not_found_after", oar_reason: "not_found_after_install" });
  assert.deepEqual(codes(failureTrace({ exitCode: 0, output: "", reason: "Weird Reason!" })), { reason: "other", oar_reason: "other" });
});

test("with OAR's reason nothing is probed again, and the answer carries it only when the request asks", async () => {
  const outcome: InstallResult = { kind: "failed", reason: "non_script_response", exitCode: null, output: "<!DOCTYPE html>" };
  const asked = host({ installation: async () => assert.fail("not probed again"), installPlan: async () => PLAN, install: async () => outcome }, { target: "linux-x64" });
  await asked.installHost.install("i", "claude", { failureReason: true });
  assert.deepEqual(asked.sent[0]!.result, { kind: "failed", exitCode: null, reason: "non_script_response" });
  assert.equal(asked.events[0]!.attrs.reason, "non_script_response");
  assert.equal(asked.events[0]!.attrs.oar_reason, "non_script_response");

  // An older server or page does not read it: the answer stays as before, the event still says it.
  const notAsked = host({ installation: async () => assert.fail("not probed again"), installPlan: async () => PLAN, install: async () => outcome });
  await notAsked.installHost.install("i", "claude");
  assert.deepEqual(notAsked.sent[0]!.result, { kind: "failed", exitCode: null });
  assert.equal(notAsked.events[0]!.attrs.reason, "non_script_response");

  // Exit 0 and no reason from OAR (its probe threw): Raft's own reading, as before.
  const noReason = host({ installation: async () => ({ kind: "not_found" }), installPlan: async () => PLAN, install: async () => ({ kind: "failed", exitCode: 0, output: "" }) });
  await noReason.installHost.install("i", "codex", { failureReason: true });
  assert.deepEqual(noReason.sent[0]!.result, { kind: "failed", exitCode: 0 });
  assert.equal(noReason.events[0]!.attrs.reason, "not_found_after");
  assert.equal(noReason.events[0]!.attrs.oar_reason, undefined);

  // A reason the shared pattern refuses is answered as `other`, never dropped into an internal error.
  assert.deepEqual(installResultForServer({ kind: "failed", reason: "Weird Reason!", exitCode: 1, output: "" }, { failureReason: true }), { kind: "failed", exitCode: 1, reason: "other" });
  assert.deepEqual(installResultForServer({ kind: "failed", reason: "download_failed", exitCode: 7, output: "" }), { kind: "failed", exitCode: 7 });
});

test("the output tail is the redacted last 2 KB: tokens, URL queries, e-mail addresses and home paths masked, escapes dropped", () => {
  assert.equal(outputTail(""), undefined);
  assert.equal(outputTail("\u001b[31m\n  \u001b[0m"), undefined);
  const output = [
    "x".repeat(10_000),
    "\u001b[31mDownloading https://releases.example/codex.tar.gz?X-Amz-Signature=deadbeefcafe&token=s3cr3t\u001b[0m",
    "Authorization: Bearer sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "GITHUB_TOKEN=ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "installing for someone@example.com into /home/someone/.local/bin and /Users/someone/.codex",
    "npm error code E404",
  ].join("\n");
  const tail = outputTail(output)!;
  assert.ok(tail.length <= OUTPUT_TAIL_CHARS);
  assert.ok(tail.endsWith("npm error code E404"), "the end is kept");
  assert.ok(tail.includes("https://releases.example/codex.tar.gz"), "a URL keeps its host and path");
  for (const secret of ["deadbeefcafe", "s3cr3t", "sk-ant-api03-AAAA", "ghp_AAAA", "someone@example.com", "/home/someone", "/Users/someone", "\u001b"]) {
    assert.ok(!tail.includes(secret), secret);
  }
  // A long single line (claude's installer running an HTML page): only its end, bounded.
  assert.equal(outputTail(`bash: line 1: \`<!DOCTYPE html>${"<div class=\"x\">".repeat(20_000)}'`)!.length, OUTPUT_TAIL_CHARS);
});

test("the output tail masks the credentials an installer may print: URL user info, npm auth, Authorization, token shapes, secret assignments", () => {
  const NPM_TOKEN = `npm_${"A1b2C3d4E5".repeat(4)}`;
  const GHP = `ghp_${"Z9y8X7w6V5".repeat(4)}`;
  const HEX = "0123456789abcdef".repeat(4);
  const B64 = "QWxhZGRpbjpvcGVuIHNlc2FtZQ9876543210xyz";
  const cases: Array<[input: string, secrets: string[], kept: string]> = [
    ["npm error GET https://alice:hunter2pw@registry.example.com/@deepseek-ai%2fdsh", ["alice", "hunter2pw"], "/@deepseek-ai%2fdsh"],
    ["fetching https://tok3nOnlyValue99@github.example/org/repo.git", ["tok3nOnlyValue99"], "/org/repo.git"],
    ["git clone git+ssh://deploytok3n77@10.0.0.5/org/repo.git", ["deploytok3n77"], "10.0.0.5/org/repo.git"],
    ["redis://:p4ssw0rd!@cache.internal:6379", ["p4ssw0rd!"], "cache.internal:6379"],
    ["postgres://app:s3cr3tpw@db.internal/app", ["s3cr3tpw"], "db.internal/app"],
    [`//registry.npmjs.org/:_authToken=${NPM_TOKEN}`, [NPM_TOKEN, "A1b2C3d4E5"], "_authToken="],
    ["//npm.example/:_auth=YWxpY2U6aHVudGVyMg==", ["YWxpY2U6aHVudGVyMg"], "_auth="],
    ["//npm.example/:_password=aHVudGVyMg==", ["aHVudGVyMg"], "_password="],
    ["Authorization: Bearer abcdefgh12345678ijkl", ["abcdefgh12345678ijkl"], "Authorization: "],
    ["authorization: token ghx0123456789abcdefgh", ["ghx0123456789abcdefgh"], "authorization: token "],
    ["curl -H 'Bearer eyAbCdEfGh1234567890'", ["eyAbCdEfGh1234567890"], "curl -H"],
    [`using ${NPM_TOKEN} from env`, [NPM_TOKEN], "from env"],
    [`GITHUB_TOKEN set: ${GHP}`, [GHP], "GITHUB_TOKEN set:"],
    [`token=${HEX}`, [HEX], "token="],
    [`key=${B64}`, [B64], "key="],
    [`signing-key: ${B64}`, [B64], "signing-key: "],
    [`password=${B64}`, [B64], "password="],
    [`--token ${B64}`, [B64], "--token "],
    [`checksum ${HEX}`, [HEX], "checksum"],
  ];
  for (const [input, secrets, kept] of cases) {
    const tail = outputTail(`npm error code E401\n${input}\nnpm error A complete log`)!;
    for (const secret of secrets) assert.ok(!tail.includes(secret), `${input} -> ${tail}`);
    assert.ok(tail.includes(kept), `${input} keeps ${kept}: ${tail}`);
    assert.ok(tail.includes("npm error code E401"), "the lines around it stay readable");
  }
  // Ordinary installer lines stay readable.
  for (const plain of ["sort key: name", "added 12 packages in 3s", "npm error 404 Not Found - GET https://registry.npmjs.org/@deepseek-ai%2fdsh", "ssh: connect to host 10.0.0.5 port 22: Connection refused"]) {
    assert.equal(redactInstallOutput(plain), plain);
  }
});

test("the answered output tail is the trace's redacted tail cut to its last 20 non-blank lines, and only when the request asks", async () => {
  const output = [...Array.from({ length: 40 }, (_, i) => `line ${i + 1}`), "", "token=s3cr3tValue99", "npm error code E404", ""].join("\n");
  const tail = answeredOutputTail(output)!;
  const lines = tail.split("\n");
  assert.equal(lines.length, 20);
  assert.equal(lines[0], "line 23");
  assert.equal(lines.at(-1), "npm error code E404");
  assert.ok(!tail.includes("s3cr3tValue99"));
  assert.ok(tail.length <= OUTPUT_TAIL_CHARS);
  assert.equal(answeredOutputTail(""), undefined);
  assert.equal(answeredOutputTail("\u001b[0m\n\n"), undefined);
  // Long lines: still bounded by the character cap.
  assert.ok(answeredOutputTail(`${"word ".repeat(5_000)}\nend`)!.length <= OUTPUT_TAIL_CHARS);

  const failed: InstallResult = { kind: "failed", reason: "installer_failed", exitCode: 1, output: NPM_404 };
  const answered = installResultForServer(failed, { failureReason: true, outputTail: true });
  assert.equal(answered.kind, "failed");
  assert.match(String((answered as { outputTail?: string }).outputTail), /npm error code E404/);
  assert.ok(!JSON.stringify(answered).includes("/home/someone"), "home paths masked");
  assert.deepEqual(installResultForServer(failed, { failureReason: true }), { kind: "failed", exitCode: 1, reason: "installer_failed" }, "not asked: no output");
  assert.deepEqual(installResultForServer({ ...failed, output: "" }, { outputTail: true }), { kind: "failed", exitCode: 1 }, "nothing printed: no tail");

  const asked = host({ installation: async () => assert.fail("not probed again"), installPlan: async () => PLAN, install: async () => failed });
  await asked.installHost.install("i", "dsh", { failureReason: true, outputTail: true });
  assert.deepEqual(asked.sent[0]!.result, { kind: "failed", exitCode: 1, reason: "installer_failed", outputTail: answeredOutputTail(NPM_404) });
  const notAsked = host({ installation: async () => assert.fail("not probed again"), installPlan: async () => PLAN, install: async () => failed });
  await notAsked.installHost.install("i", "dsh", { failureReason: true });
  assert.deepEqual(notAsked.sent[0]!.result, { kind: "failed", exitCode: 1, reason: "installer_failed" });
  assert.equal(notAsked.events[0]!.attrs.output_tail, outputTail(NPM_404), "the trace keeps its tail either way");
});

test("the tail never starts with a fragment cut from the middle of a token or path, even when redaction shrinks it", () => {
  const output = `/home/carolxyz/private/${"z".repeat(50)}\n` + `Authorization: Bearer ${"z".repeat(120)}\n`.repeat(60);
  const tail = outputTail(output)!;
  assert.ok(!/^z/u.test(tail), "starts at a line boundary");
  assert.ok(!tail.includes("zzzzzzzz"), "no part of a token survives");
  // One long line with no newline: cut at a word boundary.
  const line = outputTail(`x${"secretpart".repeat(1_000)} tail words end`)!;
  assert.ok(!line.includes("secretpart"));
  assert.equal(line, "tail words end");
});

test("the trace work never changes the failed answer: a probe that throws synchronously is probe_error", async () => {
  const t = host({ installation: (() => { throw new Error("sync /home/someone"); }) as unknown as Runtime["installation"], installPlan: async () => PLAN, install: async () => ({ kind: "failed", exitCode: 0, output: "" }) });
  await t.installHost.install("i", "grok");
  assert.deepEqual(t.sent[0]!.result, { kind: "failed", exitCode: 0 });
  assert.equal(t.events[0]!.attrs.reason, "probe_error");
  // OAR already said its probe threw: no second probe.
  const noted = host({ installation: async () => assert.fail("not probed again"), installPlan: async () => PLAN, install: async () => ({ kind: "failed", exitCode: 0, output: "\n[oar: the installation probe after the installer failed: x]\n" }) });
  await noted.installHost.install("i", "grok");
  assert.equal(noted.events[0]!.attrs.reason, "probe_error");
});

test("every attribute these events record is in the daemon's trace contract, which drops any other", async () => {
  const { DAEMON_CORE_TRACE_ATTR_CONTRACTS } = await import("./core");
  const failed = host({ installation: notFound, installPlan: async () => PLAN, install: async () => ({ kind: "failed", exitCode: 0, output: SECRET_OUTPUT }) }, { target: "linux-x64" });
  await failed.installHost.plan("p", "claude");
  await failed.installHost.install("i", "claude");
  const unusable = host({ installation: async () => ({ kind: "unsupported", code: "readiness_failed", via: "executable", command: "/x", reason: "r" }), installPlan: async () => PLAN, install: async () => ({ kind: "failed", exitCode: 0, output: "" }) });
  await unusable.installHost.install("i", "grok");
  const broken = host(async () => { throw new Error("x"); });
  await broken.installHost.install("i", "claude");
  const typed = host({ installation: notFound, installPlan: async () => PLAN, install: async () => ({ kind: "failed", reason: "unusable_after_install", probeCode: "readiness_failed", exitCode: 0, output: SECRET_OUTPUT }) });
  await typed.installHost.install("i", "grok", { failureReason: true });
  assert.equal(typed.events[0]!.attrs.oar_reason, "unusable_after_install");
  for (const event of [...failed.events, ...unusable.events, ...broken.events, ...typed.events]) {
    const allowed = DAEMON_CORE_TRACE_ATTR_CONTRACTS[event.name as keyof typeof DAEMON_CORE_TRACE_ATTR_CONTRACTS]?.spanAttrs as readonly string[] | undefined;
    assert.ok(allowed, event.name);
    for (const key of Object.keys(event.attrs)) assert.ok(allowed.includes(key), `${event.name}: ${key}`);
  }
});
