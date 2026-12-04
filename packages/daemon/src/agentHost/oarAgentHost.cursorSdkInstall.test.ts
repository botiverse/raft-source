// #116: Cursor on the OAR host of a single-file (SEA) Computer, before and
// while the pinned Cursor SDK is installed (runtimeNative/cursorSdk.ts): a
// start fires the install and runs on the Cursor CLI driver, except an agent
// whose session is already the SDK's, or a Computer without the Cursor CLI,
// which fails with the session kept and is woken through the Server once the
// SDK is ready.
import assert from "node:assert/strict";
import path from "node:path";
import type { AuthStatus } from "@botiverse/oar";
import { harness, makeConfig, message, request, until } from "../testing/oarAgentHostHarness";
import type { CursorSdkResolution } from "../runtimeNative/cursorSdk";
import { CURSOR_SDK_INSTALLING_AGENT_TEXT, cursorSdkFailedAgentText } from "../runtimeNative/cursorSdkText";
import type { CursorSdkInstallDeps, OarAgentHostDeps } from "./oarAgentHost";
import { cursorOarLaunch, cursorSdkLoadFailureCause } from "./oarCursorLaunch";

const SDK_SESSION = "agent-0b9e8f2a-5c1d-4e7f-9a3b-2d6c8e4f1a07";
const CLI_SESSION = "0b9e8f2a-5c1d-4e7f-9a3b-2d6c8e4f1a07";
const READY: CursorSdkResolution = { kind: "available", version: "1.4.1", dir: "/raft/computer/runtimes/cursor/1.4.1", entry: "/raft/computer/runtimes/cursor/1.4.1/node_modules/@cursor/sdk/dist/esm/index.js" };

class FakeInstall implements CursorSdkInstallDeps {
  ensureCalls = 0;
  startFailures: string[] = [];
  verify: { promise: Promise<void>; resolve: () => void } | null = null;
  constructor(public current: CursorSdkResolution) {}
  status(): CursorSdkResolution {
    return this.current;
  }
  ensureInstalled(): Promise<CursorSdkResolution> {
    this.ensureCalls += 1;
    return Promise.resolve(this.current);
  }
  settled(): Promise<void> {
    return this.verify?.promise ?? Promise.resolve();
  }
  reportStartFailure(cause: string): void {
    this.startFailures.push(cause);
  }
  startSuccesses = 0;
  reportStartSucceeded(): void {
    this.startSuccesses += 1;
  }
}

function deps(install: FakeInstall, extra: Partial<OarAgentHostDeps> = {}): Partial<OarAgentHostDeps> {
  return {
    prepareLaunch: async (ctx) => cursorOarLaunch(ctx, { env: { HOME: "/home/me", PATH: "/usr/bin", SHELL: "/bin/sh" } }),
    cursorSdkInstall: install,
    cursorAuthStatus: async (): Promise<AuthStatus> => ({ kind: "logged_in", source: "Cursor.auth.status" }),
    cursorCliOnPath: () => true,
    ...extra,
  };
}

const cursorConfig = (overrides: Parameters<typeof makeConfig>[0] = {}) => makeConfig({ runtime: "cursor", ...overrides });

test("supports(): before the SDK is ready a start fires the install and stays on the Cursor CLI, unless its session is the SDK's", async () => {
  const install = new FakeInstall({ kind: "unavailable", cause: "not_installed" });
  const h = await harness({ deps: deps(install) });
  try {
    assert.deepEqual(h.host.supports(request({ config: cursorConfig() })), { ok: false, reason: "cursor_sdk_not_installed" });
    assert.deepEqual(h.host.supports(request({ config: cursorConfig({ sessionId: CLI_SESSION }) })), { ok: false, reason: "cursor_sdk_not_installed" });
    assert.equal(install.ensureCalls, 2, "fired, not awaited");
    // The CLI cannot resume an SDK session: the launch keeps it (below).
    assert.deepEqual(h.host.supports(request({ config: cursorConfig({ sessionId: SDK_SESSION }) })), { ok: true });

    install.current = { kind: "unavailable", cause: "installing" };
    assert.deepEqual(h.host.supports(request({ config: cursorConfig() })), { ok: false, reason: "cursor_sdk_installing" });

    install.current = READY;
    assert.deepEqual(h.host.supports(request({ config: cursorConfig() })), { ok: true });
  } finally {
    await h.cleanup();
  }
});

test("supports(): a host the installer refuses (not Linux, an unpinned arch, an old Node) never fires it", async () => {
  for (const cause of ["unsupported_platform", "unsupported_target", "node_too_old"] as const) {
    const install = new FakeInstall({ kind: "unavailable", cause });
    const h = await harness({ deps: deps(install) });
    try {
      assert.deepEqual(h.host.supports(request({ config: cursorConfig({ sessionId: SDK_SESSION }) })), { ok: false, reason: `cursor_sdk_${cause}` });
      assert.equal(install.ensureCalls, 0, cause);
    } finally {
      await h.cleanup();
    }
  }
});

test("an SDK session while the SDK is being set up: the start fails with the session kept, nothing loads the SDK, and it is woken once the SDK is ready", async () => {
  const install = new FakeInstall({ kind: "unavailable", cause: "installing" });
  let statusReads = 0;
  const wakes: Array<[string, string, string]> = [];
  const h = await harness({
    deps: deps(install, {
      cursorAuthStatus: async () => { statusReads += 1; return { kind: "logged_in", source: "Cursor.auth.status" }; },
      requestRuntimeInstalledWake: (agentId, runtimeId, version) => { wakes.push([agentId, runtimeId, version]); },
    }),
  });
  try {
    const outcome = await h.host.start(request({ config: cursorConfig({ sessionId: SDK_SESSION }), wakeMessage: message("m-1") }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind !== "fallback") return;
    assert.equal(outcome.reason, "cursor_sdk_installing");
    assert.equal(outcome.failHere, CURSOR_SDK_INSTALLING_AGENT_TEXT);
    // Not counted by the server's wake breaker: messages during the install never pause the agent.
    assert.equal(outcome.failHereReason, "runtime_install_pending");
    assert.equal(outcome.request.config.sessionId, SDK_SESSION, "kept");
    assert.equal(statusReads, 0, "no SDK child before the install is verified");
    assert.equal(h.opened.length, 0);
    assert.equal(install.ensureCalls, 1);

    install.current = READY;
    h.host.cursorSdkReady("1.4.1");
    assert.deepEqual(wakes, [["agent-1", "cursor", "1.4.1"]]);
    assert.ok(h.events.some((event) => event.name === "daemon.agent.oar.cursor_sdk_wake"));
    // Once only.
    h.host.cursorSdkReady("1.4.1");
    assert.equal(wakes.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("an SDK session started with nothing waiting is not woken when the SDK becomes ready", async () => {
  const install = new FakeInstall({ kind: "unavailable", cause: "not_installed" });
  const wakes: string[] = [];
  const h = await harness({ deps: deps(install, { requestRuntimeInstalledWake: (agentId) => { wakes.push(agentId); } }) });
  try {
    const outcome = await h.host.start(request({ config: cursorConfig({ sessionId: SDK_SESSION }) }));
    assert.equal(outcome.kind === "fallback" && outcome.failHere, CURSOR_SDK_INSTALLING_AGENT_TEXT);
    h.host.cursorSdkReady("1.4.1");
    assert.deepEqual(wakes, []);
  } finally {
    await h.cleanup();
  }
});

test("an SDK session after the setup failed: the start fails naming what failed and the one action", async () => {
  const failure = { step: "download" as const, reason: "no_response", retries: true, retryAt: Date.now() + 60 * 60_000 };
  const install = new FakeInstall({ kind: "unavailable", cause: "install_failed", failure });
  const h = await harness({ deps: deps(install) });
  try {
    const outcome = await h.host.start(request({ config: cursorConfig({ sessionId: SDK_SESSION }), wakeMessage: message("m-1") }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind !== "fallback") return;
    assert.equal(outcome.reason, "cursor_sdk_install_failed");
    assert.equal(outcome.failHereReason, "runtime_install_pending", "retried later by the Computer: not counted either");
    assert.ok(outcome.failHere?.startsWith(cursorSdkFailedAgentText(failure).split(" Raft tries")[0]!));
    assert.match(outcome.failHere ?? "", /the download from the npm registry didn't complete/);
    assert.match(outcome.failHere ?? "", /use Restart on this Computer's page in Raft \(its agents restart too\)/);
  } finally {
    await h.cleanup();
  }
});

test("a fresh Cursor start that reaches the launch before the SDK is ready runs on the Cursor CLI driver", async () => {
  const install = new FakeInstall({ kind: "unavailable", cause: "not_installed" });
  const h = await harness({ deps: deps(install) });
  try {
    const outcome = await h.host.start(request({ config: cursorConfig({ sessionId: CLI_SESSION }) }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind !== "fallback") return;
    assert.equal(outcome.reason, "cursor_sdk_not_installed");
    assert.equal(outcome.failHere, undefined);
    assert.equal(outcome.request.config.sessionId, CLI_SESSION);
  } finally {
    await h.cleanup();
  }
});

// #proj-runtime:#116 QA: a first Cursor start on a SEA with no Cursor CLI was
// handed to the driver, which crashed (counted) seconds before the SDK
// finished installing. Teeth: drop the `cursorCliPresent` checks in
// `cursorSupport` / `cursorSdkGate` -> RED.
test("no Cursor CLI, SDK not installed: a fresh start stays here, fails uncounted with the session kept, and is woken once the SDK is ready", async () => {
  const install = new FakeInstall({ kind: "unavailable", cause: "not_installed" });
  const wakes: Array<[string, string, string]> = [];
  const looked: Array<{ agentId: string; cwd: string }> = [];
  const h = await harness({
    deps: deps(install, {
      cursorCliOnPath: (req, cwd) => { looked.push({ agentId: req.agentId, cwd }); return false; },
      requestRuntimeInstalledWake: (agentId, runtimeId, version) => { wakes.push([agentId, runtimeId, version]); },
    }),
  });
  try {
    for (const sessionId of [null, CLI_SESSION]) {
      assert.deepEqual(h.host.supports(request({ config: cursorConfig({ sessionId }) })), { ok: true }, "not routed to the Cursor CLI driver");
    }
    assert.deepEqual(looked[0], { agentId: "agent-1", cwd: path.join(h.dataDir, "agent-1") }, "looked up where the driver would spawn it");

    const outcome = await h.host.start(request({ config: cursorConfig({ sessionId: CLI_SESSION }), wakeMessage: message("m-1") }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind !== "fallback") return;
    assert.equal(outcome.reason, "cursor_sdk_installing");
    assert.equal(outcome.failHere, CURSOR_SDK_INSTALLING_AGENT_TEXT, "the router fails it instead of the driver crashing on a missing cursor-agent");
    assert.equal(outcome.failHereReason, "runtime_install_pending", "not counted by the server's wake breaker");
    assert.equal(outcome.request.config.sessionId, CLI_SESSION, "kept");
    assert.equal(h.opened.length, 0);
    assert.ok(install.ensureCalls >= 1, "the install is fired");

    install.current = READY;
    h.host.cursorSdkReady("1.4.1");
    assert.deepEqual(wakes, [["agent-1", "cursor", "1.4.1"]]);
  } finally {
    await h.cleanup();
  }
});

test("Cursor CLI present (or a CLI lookup that throws), SDK not installed: a fresh start still fires the install and runs on the Cursor CLI driver", async () => {
  for (const cursorCliOnPath of [() => true, () => { throw new Error("EACCES"); }]) {
    const install = new FakeInstall({ kind: "unavailable", cause: "not_installed" });
    const wakes: string[] = [];
    const h = await harness({ deps: deps(install, { cursorCliOnPath, requestRuntimeInstalledWake: (agentId) => { wakes.push(agentId); } }) });
    try {
      assert.deepEqual(h.host.supports(request({ config: cursorConfig({ sessionId: CLI_SESSION }) })), { ok: false, reason: "cursor_sdk_not_installed" });
      assert.equal(install.ensureCalls, 1);
      const outcome = await h.host.start(request({ config: cursorConfig({ sessionId: CLI_SESSION }), wakeMessage: message("m-1") }));
      assert.equal(outcome.kind, "fallback");
      if (outcome.kind !== "fallback") return;
      assert.equal(outcome.reason, "cursor_sdk_not_installed");
      assert.equal(outcome.failHere, undefined);
      assert.equal(outcome.failHereReason, undefined);
      h.host.cursorSdkReady("1.4.1");
      assert.deepEqual(wakes, [], "ran on the driver: nothing to wake");
    } finally {
      await h.cleanup();
    }
  }
});

test("no Cursor CLI after the setup failed: a fresh start fails here naming what failed and the one action, uncounted", async () => {
  const failure = { step: "download" as const, reason: "no_response", retries: true, retryAt: Date.now() + 60 * 60_000 };
  const install = new FakeInstall({ kind: "unavailable", cause: "install_failed", failure });
  const h = await harness({ deps: deps(install, { cursorCliOnPath: () => false }) });
  try {
    assert.deepEqual(h.host.supports(request({ config: cursorConfig() })), { ok: true });
    const outcome = await h.host.start(request({ config: cursorConfig(), wakeMessage: message("m-1") }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind !== "fallback") return;
    assert.equal(outcome.reason, "cursor_sdk_install_failed");
    assert.equal(outcome.failHereReason, "runtime_install_pending");
    assert.match(outcome.failHere ?? "", /the download from the npm registry didn't complete/);
    assert.match(outcome.failHere ?? "", /use Restart on this Computer's page in Raft \(its agents restart too\)/);
  } finally {
    await h.cleanup();
  }
});

test("a start during the startup verify waits for it (local hashing), then runs on OAR", async () => {
  const install = new FakeInstall({ kind: "unavailable", cause: "verifying" });
  let resolve!: () => void;
  install.verify = { promise: new Promise<void>((done) => { resolve = done; }), resolve: () => resolve() };
  const h = await harness({ deps: deps(install) });
  try {
    const started = h.host.start(request({ config: cursorConfig({ sessionId: SDK_SESSION }), wakeMessage: message("m-1") }));
    await new Promise((done) => setTimeout(done, 10));
    assert.equal(h.opened.length, 0);
    install.current = READY;
    resolve();
    assert.deepEqual(await started, { kind: "started" });
    await until(() => h.opened.length === 1, "opened");
    assert.equal(install.ensureCalls, 0);
  } finally {
    await h.cleanup();
  }
});

test("a child that cannot load the installed SDK is reported (no re-download until the tree changes)", async () => {
  const install = new FakeInstall(READY);
  const h = await harness({
    deps: deps(install, {
      openSession: async () => {
        throw new Error("cursor could not load @cursor/sdk in its child process: libc.so.6: version GLIBC_2.38 not found", { cause: Object.assign(new Error("dlopen"), { code: "ERR_DLOPEN_FAILED" }) });
      },
    }),
  });
  try {
    const outcome = await h.host.start(request({ config: cursorConfig() }));
    assert.equal(outcome.kind, "fallback");
    assert.deepEqual(install.startFailures, ["ERR_DLOPEN_FAILED"]);
  } finally {
    await h.cleanup();
  }
});

test("cursorSdkLoadFailureCause: OAR's load failure only, as a closed code", () => {
  assert.equal(cursorSdkLoadFailureCause(new Error("cursor could not load @cursor/sdk in its child process: x", { cause: { code: "ERR_MODULE_NOT_FOUND" } })), "ERR_MODULE_NOT_FOUND");
  assert.equal(cursorSdkLoadFailureCause(new Error("cursor could not load @cursor/sdk in its child process: cursor's SDK child process exited with code 1")), "sdk_load_failed");
  assert.equal(cursorSdkLoadFailureCause(new Error("wrapped", { cause: new Error("cursor could not load @cursor/sdk in its child process: x") })), "sdk_load_failed");
  assert.equal(cursorSdkLoadFailureCause(new Error("cursor could not load @cursor/sdk in its child process: x", { cause: { code: "a path /x" } })), "sdk_load_failed");
  const notFound = new Error("agent not found");
  notFound.name = "SessionNotFoundError";
  assert.equal(cursorSdkLoadFailureCause(notFound), null);
  assert.equal(cursorSdkLoadFailureCause("text"), null);
});

test("an SDK session whose installed SDK could not load fails as an ordinary (counted) start failure", async () => {
  const install = new FakeInstall({ kind: "unavailable", cause: "start_failed", failure: { step: "start", reason: "ERR_DLOPEN_FAILED", retries: false } });
  const h = await harness({ deps: deps(install) });
  try {
    const outcome = await h.host.start(request({ config: cursorConfig({ sessionId: SDK_SESSION }), wakeMessage: message("m-1") }));
    assert.equal(outcome.kind === "fallback" && outcome.reason, "cursor_sdk_start_failed");
    assert.equal(outcome.kind === "fallback" ? outcome.failHereReason : "x", undefined);
    assert.match(outcome.kind === "fallback" ? outcome.failHere ?? "" : "", /Cursor's files on this Computer couldn't be loaded/);
  } finally {
    await h.cleanup();
  }
});

test("B1: when the install fails, an agent told to wait is woken once; its next start says what failed and does not wait again", async () => {
  const install = new FakeInstall({ kind: "unavailable", cause: "installing" });
  const wakes: string[] = [];
  const h = await harness({ deps: deps(install, { requestRuntimeInstalledWake: (agentId) => { wakes.push(agentId); } }) });
  try {
    const first = await h.host.start(request({ config: cursorConfig({ sessionId: SDK_SESSION }), wakeMessage: message("m-1") }));
    assert.equal(first.kind === "fallback" && first.failHere, CURSOR_SDK_INSTALLING_AGENT_TEXT);

    const failure = { step: "download" as const, reason: "no_response", retries: true, retryAt: Date.now() + 60 * 60_000 };
    install.current = { kind: "unavailable", cause: "install_failed", failure };
    h.host.cursorSdkInstallFailed("1.4.1");
    assert.deepEqual(wakes, ["agent-1"]);
    assert.ok(h.events.some((event) => event.name === "daemon.agent.oar.cursor_sdk_wake" && event.attrs.outcome === "failed"));

    // The Server's start for that wake: the failure text, uncounted, and no new wait.
    const second = await h.host.start(request({ launchId: "launch-2", config: cursorConfig({ sessionId: SDK_SESSION }), wakeMessage: message("m-1") }));
    assert.equal(second.kind, "fallback");
    if (second.kind !== "fallback") return;
    assert.equal(second.reason, "cursor_sdk_install_failed");
    assert.equal(second.failHereReason, "runtime_install_pending");
    assert.match(second.failHere ?? "", /the download from the npm registry didn't complete; check this Computer's network/);
    h.host.cursorSdkInstallFailed("1.4.1");
    h.host.cursorSdkReady("1.4.1");
    assert.deepEqual(wakes, ["agent-1"], "no loop: woken once per failed install");
  } finally {
    await h.cleanup();
  }
});

test("S2: a session whose child loaded the SDK reports it (ends a run of transient load failures)", async () => {
  const install = new FakeInstall(READY);
  const h = await harness({ deps: deps(install) });
  try {
    assert.deepEqual(await h.host.start(request({ config: cursorConfig() })), { kind: "started" });
    await until(() => install.startSuccesses === 1, "reported");
  } finally {
    await h.cleanup();
  }
});
