import assert from "node:assert/strict";
import { test } from "vitest";
import type { AgentConfig } from "@botiverse/raft-shared";
import type { SpawnContext } from "../drivers/types";
import { antigravityOarLaunch, resolveAntigravityOarCommand, resolveAntigravityOarInstallation } from "./oarAntigravityLaunch";
import { OarLaunchDeclined } from "./oarLaunch";
import { RuntimeInstallationSetupError } from "../spawnFailureErrors";
import { loadOarSessionRuntime } from "../oarLoader";

const ctx = (overrides: Partial<AgentConfig> = {}): SpawnContext => ({
  agentId: "agent-1",
  config: {
    name: "a", displayName: null, description: null, model: "default", runtime: "antigravity", reasoningEffort: null,
    envVars: null, sessionId: null, serverUrl: "http://localhost:3001", authToken: "", ...overrides,
  },
  standingPrompt: "standing instructions",
  prompt: "first input",
  workingDirectory: "/work/agent-1",
} as SpawnContext);

const plan = { command: "/bin/agy", env: { NO_COLOR: "1", KEPT: "yes" } };

test("a fresh launch: the driver's command and environment, the standing prompt appended, and steering", () => {
  const launch = antigravityOarLaunch(ctx(), plan, { KEPT: "yes", SSH_TTY: "/dev/pts/1" });
  assert.equal(launch.runtimeId, "antigravity");
  assert.deepEqual(launch.installation, { kind: "available", via: "executable", command: "/bin/agy" });
  assert.equal(launch.busyDelivery, "now");
  assert.equal(launch.newSessionOnResumeNotListed, true, "a session agy does not list starts a new OAR session");
  assert.equal(launch.newSessionOnResumeConfirmedElsewhere, true, "a session agy lists under another folder starts a new OAR session (#151)");
  assert.deepEqual(launch.options, {
    cwd: "/work/agent-1",
    // A daemon variable the launch doesn't carry is removed: `agy` picks its token store by SSH_*.
    env: { NO_COLOR: "1", KEPT: "yes", SSH_TTY: null },
    appendSystemPrompt: "standing instructions",
  });
});

test("a model and a session to resume are passed; the runtime's default model is not", () => {
  const launch = antigravityOarLaunch(ctx({ model: "gemini-pro", sessionId: "session-1" }), plan, {});
  assert.equal(launch.options.model, "gemini-pro");
  assert.equal(launch.options.resume, "session-1");
  assert.equal(antigravityOarLaunch(ctx({ model: "default" }), plan, {}).options.model, undefined);
});

test("a chosen reasoning effort is the session's effort; none leaves agy's own thought level", () => {
  const launch = antigravityOarLaunch(ctx({ model: "gemini-3.8-flash", reasoningEffort: "high" }), plan, {});
  assert.equal(launch.options.model, "gemini-3.8-flash");
  assert.equal(launch.options.effort, "high");
  assert.equal("effort" in antigravityOarLaunch(ctx({ model: "gemini-3.8-flash" }), plan, {}).options, false);
  // agy's configured default: its model and so its level are agy's; an effort is never passed.
  assert.equal("effort" in antigravityOarLaunch(ctx({ model: "default", reasoningEffort: "high" }), plan, {}).options, false);
});

test("OAR refuses none of what the launch sets", async () => {
  const { oarInstalledSessionCapabilities } = await import("../oarLoader");
  const runtime = await loadOarSessionRuntime("antigravity");
  const launch = antigravityOarLaunch(ctx({ model: "m", reasoningEffort: "low", sessionId: "s" }), plan, {});
  const refused = Object.keys(oarInstalledSessionCapabilities(runtime, launch.installation).refusedSessionOptions ?? {});
  for (const option of Object.keys(launch.options)) {
    assert.equal(refused.includes(option), false, option);
  }
});

test("managed MCP never goes through ACP here: OAR refuses a credentialed entry, and Raft's always carries the launch token (#oar-raft:#8)", async () => {
  const { oarInstalledSessionCapabilities } = await import("../oarLoader");
  const runtime = await loadOarSessionRuntime("antigravity");
  const launch = antigravityOarLaunch(ctx({ model: "m", sessionId: "s" }), plan, {});
  assert.ok(Object.keys(oarInstalledSessionCapabilities(runtime, launch.installation).refusedSessionOptions ?? {}).includes("mcpServerCredentials"));
  assert.equal("mcpServers" in launch.options, false);
});

test("resolveAntigravityOarCommand prefers OAR's resolved executable, declines unsupported installs, and falls back when unavailable", async () => {
  const windowsExe = "C:\\Users\\user\\AppData\\Local\\agy\\bin\\agy.exe";
  assert.equal(
    await resolveAntigravityOarCommand({}, {
      readInstallation: async () => ({ kind: "available", via: "executable", command: windowsExe, version: "1.5.11" }),
      fallbackResolve: () => "fallback-agy",
    }),
    windowsExe,
  );
  await assert.rejects(
    resolveAntigravityOarCommand({}, {
      readInstallation: async () => ({ kind: "unsupported", code: "version_unsupported", via: "executable", command: windowsExe, reason: "too old" }),
      fallbackResolve: () => "fallback-agy",
    }),
    (err: unknown) => err instanceof OarLaunchDeclined && err.reason === "antigravity_installation_unsupported:version_unsupported",
  );
  await assert.rejects(
    resolveAntigravityOarCommand({}, {
      readInstallation: async () => ({ kind: "unsupported", code: "readiness_failed", via: "executable", command: "/usr/local/bin/agy", reason: "unusable install" }),
      fallbackResolve: () => "fallback-agy",
    }),
    // A setup problem is not handed to the legacy host's same executable: the start fails as runtime_config_invalid.
    (err: unknown) => err instanceof RuntimeInstallationSetupError && err.code === "runtime_config_invalid" && err.setupCode === "readiness_failed",
  );
  assert.equal(
    await resolveAntigravityOarCommand({}, {
      readInstallation: async () => ({ kind: "not_found" }),
      fallbackResolve: () => "fallback-agy",
    }),
    "fallback-agy",
  );
  assert.equal(
    await resolveAntigravityOarCommand({}, {
      readInstallation: async () => { throw new Error("probe boom"); },
      fallbackResolve: () => "fallback-agy",
    }),
    "fallback-agy",
  );
});

test("resolveAntigravityOarInstallation preserves detected version and antigravityOarLaunch forwards it onto installation", async () => {
  const detected = await resolveAntigravityOarInstallation({}, {
    readInstallation: async () => ({ kind: "available", via: "executable", command: "/usr/local/bin/agy", version: "1.5.14" }),
    fallbackResolve: () => "fallback-agy",
  });
  assert.deepEqual(detected, { command: "/usr/local/bin/agy", version: "1.5.14" });

  const launchWithVersion = antigravityOarLaunch(ctx(), { command: detected.command, env: plan.env, version: detected.version }, {});
  assert.deepEqual(launchWithVersion.installation, {
    kind: "available",
    via: "executable",
    command: "/usr/local/bin/agy",
    version: "1.5.14",
  });

  const withoutVersion = await resolveAntigravityOarInstallation({}, {
    readInstallation: async () => ({ kind: "available", via: "executable", command: "/usr/local/bin/agy" }),
    fallbackResolve: () => "fallback-agy",
  });
  assert.deepEqual(withoutVersion, { command: "/usr/local/bin/agy" });
  assert.equal("version" in withoutVersion, false);

  const blankVersion = await resolveAntigravityOarInstallation({}, {
    readInstallation: async () => ({ kind: "available", via: "executable", command: "/usr/local/bin/agy", version: "   " }),
    fallbackResolve: () => "fallback-agy",
  });
  assert.deepEqual(blankVersion, { command: "/usr/local/bin/agy" });
  assert.equal("version" in blankVersion, false);
  assert.equal("version" in antigravityOarLaunch(ctx(), { command: "/usr/local/bin/agy", env: plan.env, version: "  " }, {}).installation, false);

  const fallback = await resolveAntigravityOarInstallation({}, {
    readInstallation: async () => ({ kind: "not_found" }),
    fallbackResolve: () => "fallback-agy",
  });
  assert.deepEqual(fallback, { command: "fallback-agy" });
  assert.equal("version" in fallback, false);
});
