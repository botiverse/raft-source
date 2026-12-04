// Cursor on OAR (#oar-raft:#10): the launch Raft hands OAR's Cursor runtime.
// No network: managed MCP is given as a fixed endpoint, and the one prepared
// launch below has no runner credential, so no tool catalog is fetched.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCursorRuntime } from "@botiverse/oar/runtimes/cursor";
import type { AgentConfig } from "@botiverse/raft-shared";
import type { SpawnContext } from "../drivers/types";
import { buildCliTransportDir } from "../drivers/cliTransport";
import { cursorRuntimeOptions, cursorSdkAdvertised, cursorSdkAvailable } from "../oarLoader";
import { isCursorSdkSessionId, runtimeHostSessionDrop } from "../runtimeSpec";
import { oarLaunchNeedsStandingPromptInFirstInput, prependOarFirstInputStandingPrompt } from "./oarLaunch";
import {
  CURSOR_CHILD_INHERITED_ENV,
  cursorAuthEnv,
  cursorChildEnv,
  cursorOarLaunch,
  cursorSdkModel,
  cursorSdkModelSelection,
  cursorSdkAuthFile,
  cursorSdkCredentialPresent,
  cursorSdkSignIn,
  prepareCursorOarLaunch,
} from "./oarCursorLaunch";

const SDK_SESSION = "agent-0b9e8f2a-5c1d-4e7f-9a3b-2d6c8e4f1a07";
const CLI_SESSION = "0b9e8f2a-5c1d-4e7f-9a3b-2d6c8e4f1a07";
const ENV = { HOME: "/home/me", PATH: "/raft/bin:/usr/bin", SHELL: "/bin/sh", SLOCK_AGENT_ID: "agent-1" };

const ctx = (overrides: Partial<AgentConfig> = {}, extra: Partial<SpawnContext> = {}): SpawnContext => ({
  agentId: "agent-1",
  config: {
    name: "c", displayName: null, description: null, model: "default", runtime: "cursor", reasoningEffort: null,
    envVars: null, sessionId: null, serverUrl: "http://localhost:3001", authToken: "", ...overrides,
  },
  standingPrompt: "standing instructions",
  prompt: "first input",
  workingDirectory: "/work/agent-1",
  slockCliPath: "/bin/raft",
  daemonApiKey: "sk_machine_test",
  ...extra,
});

test("a cursor launch: cwd, the child's env, model, serviceTier and an SDK resume only; no system prompt, effort or launch args; steers", () => {
  const launch = cursorOarLaunch(ctx({ model: "claude-4.5-sonnet", reasoningEffort: "high", sessionId: SDK_SESSION }), { env: ENV });
  assert.deepEqual(launch, {
    runtimeId: "cursor",
    installation: { kind: "available", via: "bundled" },
    options: { cwd: "/work/agent-1", env: ENV, model: "claude-4.5-sonnet", serviceTier: "default", resume: SDK_SESSION },
    busyDelivery: "now",
    standingPromptInFirstInput: true,
  });
  for (const refused of ["systemPrompt", "appendSystemPrompt", "effort", "launchArgs", "serviceTierFallback"]) {
    assert.equal(refused in launch.options, false, refused);
  }
});

test("a Cursor CLI session id is never resumed through the SDK", () => {
  assert.equal(cursorOarLaunch(ctx({ sessionId: CLI_SESSION }), { env: ENV }).options.resume, undefined);
  assert.equal(cursorOarLaunch(ctx({ sessionId: null }), { env: ENV }).options.resume, undefined);
});

test("model ids and serviceTier: default/auto omit both, trailing -fast uses fast tier, every other named model uses default tier", () => {
  assert.deepEqual(cursorSdkModelSelection("default"), { model: null, serviceTier: null });
  assert.deepEqual(cursorSdkModelSelection("auto"), { model: null, serviceTier: null });
  assert.deepEqual(cursorSdkModelSelection("Auto"), { model: null, serviceTier: null });
  assert.deepEqual(cursorSdkModelSelection(""), { model: null, serviceTier: null });
  assert.deepEqual(cursorSdkModelSelection(null), { model: null, serviceTier: null });
  assert.deepEqual(cursorSdkModelSelection("composer-2"), { model: "composer-2", serviceTier: "default" });
  assert.deepEqual(cursorSdkModelSelection("composer-2.5"), { model: "composer-2.5", serviceTier: "default" });
  assert.deepEqual(cursorSdkModelSelection("composer-2-fast"), { model: "composer-2", serviceTier: "fast" });
  assert.deepEqual(cursorSdkModelSelection("Composer-2-Fast"), { model: "Composer-2", serviceTier: "fast" });
  assert.deepEqual(cursorSdkModelSelection("gpt-5.3-codex-fast"), { model: "gpt-5.3-codex", serviceTier: "fast" });
  assert.deepEqual(cursorSdkModelSelection("grok-code-fast-1"), { model: "grok-code-fast-1", serviceTier: "default" });
  assert.deepEqual(cursorSdkModelSelection("gpt-5.5"), { model: "gpt-5.5", serviceTier: "default" });

  assert.equal(cursorSdkModel("default"), null);
  assert.equal(cursorSdkModel("composer-2"), "composer-2");
  assert.equal(cursorSdkModel("composer-2-fast"), "composer-2");
  assert.equal(cursorSdkModel("gpt-5.5"), "gpt-5.5");

  const autoLaunch = cursorOarLaunch(ctx({ model: "auto" }), { env: ENV }).options;
  assert.equal("model" in autoLaunch, false);
  assert.equal("serviceTier" in autoLaunch, false);
  assert.equal("serviceTierFallback" in autoLaunch, false);

  const standardLaunch = cursorOarLaunch(ctx({ model: "composer-2" }), { env: ENV }).options;
  assert.equal(standardLaunch.model, "composer-2");
  assert.equal(standardLaunch.serviceTier, "default");
  assert.equal("serviceTierFallback" in standardLaunch, false);

  const fastLaunch = cursorOarLaunch(ctx({ model: "composer-2-fast" }), { env: ENV }).options;
  assert.equal(fastLaunch.model, "composer-2");
  assert.equal(fastLaunch.serviceTier, "fast");
  assert.equal("serviceTierFallback" in fastLaunch, false);

  const otherLaunch = cursorOarLaunch(ctx({ model: "gpt-5.5" }), { env: ENV }).options;
  assert.equal(otherLaunch.model, "gpt-5.5");
  assert.equal(otherLaunch.serviceTier, "default");
  assert.equal("serviceTierFallback" in otherLaunch, false);
});

test("real OAR Cursor subprocess runtime accepts every option cursorOarLaunch emits (including serviceTier and credentialed managed MCP)", () => {
  const realCursor = createCursorRuntime({ execution: "subprocess", sdkModule: "file:///unused/cursor-sdk.mjs", envBase: "clean" });
  const refused = realCursor.refusedSessionOptions ?? {};
  const managedMcp = { name: "rmAbc123", url: "http://127.0.0.1:4100/mcp/cursor-token", endpointUrl: "http://127.0.0.1:4100/mcp", token: "cursor-token" };

  assert.equal(refused.mcpServers, undefined, "OAR Cursor must accept mcpServers");
  assert.equal(refused.mcpServerCredentials, undefined, "OAR Cursor must accept credentialed managed MCP headers");
  assert.equal(refused.serviceTier, undefined, "OAR 0.136.0 Cursor must accept serviceTier");
  assert.notEqual(refused.serviceTierFallback, undefined, "OAR 0.136.0 Cursor refuses serviceTierFallback");

  for (const model of ["composer-2", "composer-2-fast", "claude-4.5-sonnet", "auto"]) {
    const launch = cursorOarLaunch(ctx({ model, sessionId: SDK_SESSION }), { env: ENV, managedMcp });
    for (const key of Object.keys(launch.options)) {
      assert.equal(
        (refused as Record<string, unknown>)[key],
        undefined,
        `cursorOarLaunch(${model}) emits option "${key}" which real OAR Cursor refuses`,
      );
    }
  }
});

test("real OAR 0.136.0 Cursor sends explicit params.fast=false for standard models, params.fast=true for -fast ids, and no-op for non-fast models (#proj-runtime:#116)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "oar-cursor-service-tier-"));
  const logFile = path.join(root, "sdk-calls.jsonl");
  const fakeSdkPath = path.join(root, "fake-cursor-sdk.mjs");
  await writeFile(
    fakeSdkPath,
    `import { appendFileSync } from "node:fs";
const LOG_FILE = ${JSON.stringify(logFile)};
const MODELS = [
  {
    id: "composer-2",
    displayName: "Composer 2",
    aliases: [],
    parameters: [{ id: "fast", displayName: "Fast", values: [{ value: "false", displayName: "Off" }, { value: "true", displayName: "On" }] }],
    variants: [
      { params: [{ id: "fast", value: "false" }], displayName: "Composer 2", isDefault: false },
      { params: [{ id: "fast", value: "true" }], displayName: "Composer 2 Fast", isDefault: true },
    ],
  },
  {
    id: "composer-2.5",
    displayName: "Composer 2.5",
    aliases: [],
    parameters: [{ id: "fast", displayName: "Fast", values: [{ value: "false", displayName: "Off" }, { value: "true", displayName: "On" }] }],
    variants: [
      { params: [{ id: "fast", value: "false" }], displayName: "Composer 2.5", isDefault: false },
      { params: [{ id: "fast", value: "true" }], displayName: "Composer 2.5 Fast", isDefault: true },
    ],
  },
  {
    id: "claude-sonnet-4-5",
    displayName: "Claude Sonnet 4.5",
    aliases: [],
    parameters: [],
    variants: [],
  },
];
export const Cursor = {
  models: {
    async list() { return MODELS; },
  },
  auth: {
    async status() { return { status: "logged-in", email: "qa@example.com" }; },
  },
};
export const Agent = {
  async create(options) {
    appendFileSync(LOG_FILE, JSON.stringify({ op: "create", model: options.model }) + "\\n");
    return {
      agentId: "agent-00000000-0000-4000-8000-000000000001",
      model: options.model,
      async send() { throw new Error("unexpected send"); },
      close() {},
    };
  },
  async resume() { throw new Error("unexpected resume"); },
  async listRuns() { return { items: [] }; },
};
`,
    "utf8",
  );

  try {
    const runtime = createCursorRuntime({
      execution: "subprocess",
      sdkModule: pathToFileURL(fakeSdkPath).href,
      envBase: "clean",
    });
    const childEnv = { ...ENV, HOME: root, CURSOR_API_KEY: "test-key" };

    for (const configuredModel of ["composer-2", "composer-2-fast", "composer-2.5", "composer-2.5-fast", "claude-sonnet-4-5"]) {
      const launch = cursorOarLaunch(ctx({ model: configuredModel }, { workingDirectory: root }), { env: childEnv });
      const session = await runtime.session(launch.installation, launch.options);
      await session.dispose();
    }

    const calls = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { op: string; model: { id: string; params?: Array<{ id: string; value: string }> } });

    assert.deepEqual(calls, [
      { op: "create", model: { id: "composer-2", params: [{ id: "fast", value: "false" }] } },
      { op: "create", model: { id: "composer-2", params: [{ id: "fast", value: "true" }] } },
      { op: "create", model: { id: "composer-2.5", params: [{ id: "fast", value: "false" }] } },
      { op: "create", model: { id: "composer-2.5", params: [{ id: "fast", value: "true" }] } },
      { op: "create", model: { id: "claude-sonnet-4-5" } },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("managed MCP goes as a session MCP server with the token in a bearer header, never in the URL or the environment", () => {
  const managedMcp = { name: "rmAbc123", url: "http://127.0.0.1:4100/mcp/cursor-token", endpointUrl: "http://127.0.0.1:4100/mcp", token: "cursor-token" };
  const launch = cursorOarLaunch(ctx({ sessionId: SDK_SESSION }), { env: ENV, managedMcp });
  assert.deepEqual(launch.options.mcpServers, [
    { name: "rmAbc123", type: "http", url: "http://127.0.0.1:4100/mcp", headers: { Authorization: "Bearer cursor-token" } },
  ]);
  assert.equal(launch.options.resume, SDK_SESSION, "given again on resume");
  assert.equal(JSON.stringify(launch.options.env).includes("cursor-token"), false);
  assert.equal("mcpServers" in cursorOarLaunch(ctx(), { env: ENV, managedMcp: null }).options, false);
});

test("the child's environment: the daemon variables a shell and Node need, SHELL=/bin/sh, then the launch's own, which win", () => {
  const daemon = {
    HOME: "/home/me", PATH: "/usr/bin", TMPDIR: "/tmp/me", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", USER: "me", LOGNAME: "me",
    HTTPS_PROXY: "http://proxy:3128", CURSOR_API_KEY: "daemon-key", SHELL: "/usr/bin/zsh",
    SLOCK_DAEMON_API_KEY_FILE: "/home/me/.raft/daemon-key", OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel", RAFT_PROFILE: "dev",
  };
  const env = cursorChildEnv(daemon, { PATH: "/raft/wrapper:/usr/bin", SLOCK_AGENT_ID: "agent-1", OPENAI_API_KEY: "agent-var" });
  assert.deepEqual(env, {
    HOME: "/home/me", PATH: "/raft/wrapper:/usr/bin", TMPDIR: "/tmp/me", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", USER: "me", LOGNAME: "me",
    HTTPS_PROXY: "http://proxy:3128", CURSOR_API_KEY: "daemon-key", SHELL: "/bin/sh",
    SLOCK_AGENT_ID: "agent-1", OPENAI_API_KEY: "agent-var",
  });
  assert.ok(CURSOR_CHILD_INHERITED_ENV.every((name) => !name.startsWith("SLOCK_") && !name.startsWith("RAFT_")), "no Raft or daemon variable is inherited by name");
  // The agent's own SHELL or key wins over the defaults.
  assert.equal(cursorChildEnv(daemon, { SHELL: "/bin/bash" }).SHELL, "/bin/bash");
  assert.equal(cursorChildEnv(daemon, { CURSOR_API_KEY: "agent-key" }).CURSOR_API_KEY, "agent-key");
});

test("a sign-in read runs in the agent's environment: its CURSOR_API_KEY and HOME over the daemon's", () => {
  const daemon = { HOME: "/home/me", PATH: "/usr/bin", CURSOR_API_KEY: "daemon-key", SLOCK_DAEMON_API_KEY_FILE: "/k" };
  assert.deepEqual(cursorAuthEnv(null, daemon), { HOME: "/home/me", PATH: "/usr/bin", CURSOR_API_KEY: "daemon-key", SHELL: "/bin/sh" });
  assert.deepEqual(cursorAuthEnv({ CURSOR_API_KEY: "agent-key", HOME: "/home/agent" }, daemon), { HOME: "/home/agent", PATH: "/usr/bin", CURSOR_API_KEY: "agent-key", SHELL: "/bin/sh" });
});

test("a prepared cursor launch writes no workspace .cursor/mcp.json (the legacy driver's token-in-URL file)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "oar-cursor-launch-"));
  try {
    const workingDirectory = path.join(root, "agent-1");
    // No runner credential: no proxy and no tool catalog request.
    const launch = await prepareCursorOarLaunch(ctx({}, { workingDirectory, slockHome: path.join(root, "home"), slockCliPath: process.execPath }));
    assert.equal(launch.runtimeId, "cursor");
    assert.equal(existsSync(path.join(workingDirectory, ".cursor", "mcp.json")), false);
    assert.equal("mcpServers" in launch.options, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the SDK is signed in with its stored login or CURSOR_API_KEY, signed out only on a definite logged_out", () => {
  assert.equal(cursorSdkSignIn({ kind: "logged_in", source: "Cursor.auth.status" }), "signed_in");
  assert.equal(cursorSdkSignIn({ kind: "unknown", configured: ["environment: CURSOR_API_KEY"], source: "Cursor.auth.status" }), "signed_in");
  assert.equal(cursorSdkSignIn({ kind: "logged_out", source: "Cursor.auth.status" }), "signed_out");
  assert.equal(cursorSdkSignIn({ kind: "unknown", detail: "Cursor.auth.status did not answer" }), "unknown", "a late or failed read is not signed out");
});

test("no CURSOR_API_KEY and no SDK auth file: no sign-in to look for, without loading the SDK", () => {
  const seen: string[] = [];
  const exists = (present: boolean) => (file: string) => { seen.push(file); return present; };
  assert.equal(cursorSdkCredentialPresent({ env: {}, homeDir: "/home/me", exists: exists(false) }), false);
  assert.deepEqual(seen, [path.join("/home/me", ".cursor", "sdk", "auth.json")]);
  assert.equal(cursorSdkAuthFile("/home/me"), path.join("/home/me", ".cursor", "sdk", "auth.json"));
  assert.equal(cursorSdkCredentialPresent({ env: {}, homeDir: "/home/me", exists: exists(true) }), true);
  assert.equal(cursorSdkCredentialPresent({ env: { CURSOR_API_KEY: "key" }, homeDir: "/home/me", exists: exists(false) }), true);
});

test("the Cursor SDK runs here: only on Linux, where the SDK resolves beside the daemon or (SEA) the pinned install is verified", () => {
  const found = () => "file:///opt/raft/node_modules/@cursor/sdk/dist/index.js";
  const missing = () => { throw Object.assign(new Error("Cannot find package '@cursor/sdk'"), { code: "ERR_MODULE_NOT_FOUND" }); };
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: false, resolve: found }), true);
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: false, resolve: missing }), false);
  // #116: a SEA has no node_modules; it runs the SDK it installed once that is verified (cursorSdk.ts).
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: true, resolve: found, sdkReady: () => false }), false);
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: true, resolve: missing, sdkReady: () => true }), true);
  assert.equal(cursorSdkAvailable({ platform: "darwin", sea: true, sdkReady: () => true }), false);
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: true, nodeVersion: "22.12.0", sdkReady: () => true }), false);
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: undefined, resolve: found }), false, "an unanswered SEA probe is not a yes");
  assert.equal(cursorSdkAvailable({ platform: "darwin", sea: false, resolve: found }), false);
  assert.equal(cursorSdkAvailable({ platform: "win32", sea: false, resolve: found }), false);
  // The SDK's child runs on the daemon's own Node; @cursor/sdk 1.4.1 needs 22.13 or newer.
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: false, nodeVersion: "22.12.0", resolve: found }), false);
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: false, nodeVersion: "20.19.0", resolve: found }), false);
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: false, nodeVersion: "22.13.0", resolve: found }), true);
  assert.equal(cursorSdkAvailable({ platform: "linux", sea: false, nodeVersion: "24.1.0", resolve: found }), true);
});

test("runtime-host:oar:cursor: where the SDK runs, and on a SEA wherever the pinned install could go, before it is downloaded", () => {
  assert.equal(cursorSdkAdvertised({ sea: false, available: () => true }), true);
  assert.equal(cursorSdkAdvertised({ sea: false, available: () => false, supportedTarget: () => true }), false);
  // A Linux x64/arm64 SEA: advertised before the install so the server flag can route the first start, which installs it.
  assert.equal(cursorSdkAdvertised({ sea: true, supportedTarget: () => true, available: () => false }), true);
  // macOS and Windows SEAs (and unpinned arches, old Node): never; Cursor stays on the Cursor CLI there.
  assert.equal(cursorSdkAdvertised({ sea: true, supportedTarget: () => false, available: () => true }), false);
});

test("on a SEA the loader runs only the verified install, through the binary's own __cursor-child", () => {
  assert.throws(() => cursorRuntimeOptions({ sea: true }), /not ready on this Computer \(not_installed\)/u);
  assert.match(cursorRuntimeOptions({ sea: false }).sdkModule, /^file:.*@cursor\/sdk\//u);
  assert.equal(cursorRuntimeOptions({ sea: false }).childProcess, undefined, "outside a SEA: OAR's own node -e child, as before");
});

test("on a Linux SEA the Cursor child is /proc/self/exe: this daemon's own image, through any upgrade that renames the file", () => {
  const ready = () => ({ kind: "available" as const, version: "1.4.1", dir: "/raft/computer/runtimes/cursor/1.4.1", entry: "/raft/computer/runtimes/cursor/1.4.1/node_modules/@cursor/sdk/dist/esm/index.js" });
  const options = cursorRuntimeOptions({ sea: true, platform: "linux", status: ready });
  assert.deepEqual(options.childProcess, { command: "/proc/self/exe", args: ["__cursor-child"] });
  assert.equal(options.sdkModule, "file:///raft/computer/runtimes/cursor/1.4.1/node_modules/@cursor/sdk/dist/esm/index.js");
});

test("Cursor sessions belong to one host: CLI ids to the legacy driver, agent- ids to the SDK", () => {
  assert.equal(isCursorSdkSessionId(SDK_SESSION), true);
  assert.equal(isCursorSdkSessionId(CLI_SESSION), false);
  assert.equal(isCursorSdkSessionId("agent-nope"), false);
  assert.equal(runtimeHostSessionDrop("cursor", CLI_SESSION, "oar"), "runtime_host_changed");
  assert.equal(runtimeHostSessionDrop("cursor", SDK_SESSION, "oar"), null);
  assert.equal(runtimeHostSessionDrop("cursor", SDK_SESSION, "legacy"), "runtime_host_changed");
  assert.equal(runtimeHostSessionDrop("cursor", CLI_SESSION, "legacy"), null);
  assert.equal(runtimeHostSessionDrop("grok", SDK_SESSION, "legacy"), null, "only Cursor");
  assert.equal(runtimeHostSessionDrop("cursor", null, "oar"), null);
});

// Tenny's first test for Cursor on OAR, enabled with OAR 0.101's subprocess
// execution (`envBase: "clean"`): the SDK's child, and so the agent's tool
// shells, get only the launch's environment. What the real tool shell sees
// is OAR's own test (tests/cursor/cursor-subprocess-env.test.ts, fake SDK);
// this pins what Raft hands it.
test("the agent's tool shell does not see daemon-only environment variables", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "oar-cursor-env-"));
  const daemonOnly = { SLOCK_DAEMON_API_KEY_FILE: path.join(root, "daemon-key"), RAFT_PROFILE: "dev", OTEL_EXPORTER_OTLP_HEADERS: "x-secret=1" };
  const saved = Object.fromEntries(Object.keys(daemonOnly).map((name) => [name, process.env[name]]));
  Object.assign(process.env, daemonOnly);
  try {
    const slockHome = path.join(root, "home");
    const launch = await prepareCursorOarLaunch(ctx({ envVars: { OPENAI_API_KEY: "agent-var" } }, { workingDirectory: path.join(root, "agent-1"), slockHome, slockCliPath: process.execPath }));
    const env = launch.options.env;
    assert.ok(env, "the launch hands the tool shells an environment of their own");
    // Daemon-only: the Computer's key file pointer, profile selectors and telemetry settings are absent.
    for (const name of Object.keys(daemonOnly)) assert.equal(name in env, false, name);
    assert.equal(env.SLOCK_AGENT_ID, "agent-1");
    assert.equal(env.OPENAI_API_KEY, "agent-var", "the agent's own env vars");
    assert.equal(env.SHELL, "/bin/sh");
    assert.equal(env.HOME, process.env.HOME);
    // The raft wrapper dir is first on PATH: `raft` resolves without an absolute path.
    assert.equal(env.PATH!.split(path.delimiter)[0], buildCliTransportDir(slockHome, "agent-1", null));
    assert.ok(existsSync(path.join(env.PATH!.split(path.delimiter)[0]!, "raft")));
    assert.equal(Object.values(env).some((value) => value === null), false, "a clean base needs no removals");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("prependOarFirstInputStandingPrompt prepends only for fresh launches declaring standingPromptInFirstInput", () => {
  const nonNativeFresh = { standingPromptInFirstInput: true as const, options: { cwd: "/w" } };
  const nonNativeResumed = { standingPromptInFirstInput: true as const, options: { cwd: "/w", resume: SDK_SESSION } };
  const nativeFresh = { options: { cwd: "/w", systemPrompt: "sp" } };

  assert.equal(oarLaunchNeedsStandingPromptInFirstInput(nonNativeFresh), true);
  assert.equal(oarLaunchNeedsStandingPromptInFirstInput(nonNativeResumed), false);
  assert.equal(oarLaunchNeedsStandingPromptInFirstInput(nonNativeFresh, SDK_SESSION), false);
  assert.equal(oarLaunchNeedsStandingPromptInFirstInput(nativeFresh), false);

  assert.equal(prependOarFirstInputStandingPrompt(nonNativeFresh, "standing", "first"), "standing\n\nfirst");
  assert.equal(prependOarFirstInputStandingPrompt(nonNativeFresh, "", "first"), "first");
  assert.equal(prependOarFirstInputStandingPrompt(nonNativeResumed, "standing", "first"), "first");
  assert.equal(prependOarFirstInputStandingPrompt(nonNativeFresh, "standing", "first", SDK_SESSION), "first");
  assert.equal(prependOarFirstInputStandingPrompt(nativeFresh, "standing", "first"), "first");
});
