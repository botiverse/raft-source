import assert from "node:assert/strict";
import { harness, makeConfig, request, until } from "../testing/oarAgentHostHarness";
import type { OarLaunch } from "./oarLaunch";

const kimiConfig = (overrides: Parameters<typeof makeConfig>[0] = {}) => makeConfig({
  runtime: "kimi-sdk",
  model: "kimi-for-coding",
  ...overrides,
});

const kimiLaunch = (cwd: string, resume?: string | null): OarLaunch => ({
  runtimeId: "kimi",
  installation: { kind: "available", via: "executable", command: "/opt/kimi/2.7.2-botiverse.1/kimi", version: "2.7.2-botiverse.1" },
  options: {
    cwd,
    env: {},
    appendSystemPrompt: "standing prompt",
    ...(resume ? { resume } : {}),
  },
  busyDelivery: "now",
});

test("#oar-raft:#66: OarAgentHost.supports gates kimi-sdk on kimiNativeSupportedTarget across Linux, macOS, and Windows", async () => {
  const linuxOk = await harness({ deps: { platform: "linux", kimiNativeSupportedTarget: () => true } });
  const darwinOk = await harness({ deps: { platform: "darwin", kimiNativeSupportedTarget: () => true } });
  const winOk = await harness({ deps: { platform: "win32", kimiNativeSupportedTarget: () => true } });
  const unsupported = await harness({ deps: { platform: "linux", kimiNativeSupportedTarget: () => false } });
  try {
    assert.deepEqual(linuxOk.host.supports(request({ config: kimiConfig() })), { ok: true });
    assert.deepEqual(darwinOk.host.supports(request({ config: kimiConfig() })), { ok: true });
    assert.deepEqual(winOk.host.supports(request({ config: kimiConfig() })), { ok: true });
    assert.deepEqual(unsupported.host.supports(request({ config: kimiConfig() })), { ok: false, reason: "kimi_native_target_unsupported" });
    // Deprecated `kimi` CLI runtime stays off OAR.
    assert.deepEqual(linuxOk.host.supports(request({ config: makeConfig({ runtime: "kimi" }) })), { ok: false, reason: "runtime_not_hosted:kimi" });
  } finally {
    await Promise.all([linuxOk.cleanup(), darwinOk.cleanup(), winOk.cleanup(), unsupported.cleanup()]);
  }
});

test("#oar-raft:#65: OarAgentHost reports native kimi start failures on binary spawn errors and hands back to legacy without blaming auth/session errors", async () => {
  const reported: string[] = [];
  let openError: Error | null = Object.assign(new Error("spawn /path/kimi EACCES"), { code: "EACCES" });
  const h = await harness({
    deps: {
      platform: "win32",
      kimiNativeSupportedTarget: () => true,
      prepareLaunch: async (ctx) => kimiLaunch(ctx.workingDirectory, ctx.config.sessionId),
      openSession: async () => { throw openError!; },
      reportKimiNativeStartFailure: (cause) => { reported.push(cause); },
    },
  });
  try {
    const blocked = await h.host.start(request({ agentId: "agent-kimi-1", launchId: "l-1", config: kimiConfig() }));
    assert.equal(blocked.kind, "fallback");
    assert.deepEqual(reported, ["EACCES"]);

    // Post-boot auth error must hand back to legacy WITHOUT calling reportKimiNativeStartFailure.
    openError = Object.assign(new Error("Kimi authentication is not configured"), { name: "RuntimeFailureError" });
    const authFail = await h.host.start(request({ agentId: "agent-kimi-1", launchId: "l-2", config: kimiConfig() }));
    assert.equal(authFail.kind, "fallback");
    assert.deepEqual(reported, ["EACCES"], "auth error must not trigger reportKimiNativeStartFailure");

    // Post-boot SessionNotFoundError on resume must hand back without invalidating or blaming the binary.
    openError = Object.assign(new Error("session missing"), { name: "SessionNotFoundError" });
    const missingSess = await h.host.start(request({ agentId: "agent-kimi-1", launchId: "l-3", config: kimiConfig({ sessionId: "legacy-sess-1" }) }));
    assert.equal(missingSess.kind, "fallback");
    assert.deepEqual(reported, ["EACCES"], "session not found must not trigger reportKimiNativeStartFailure");
  } finally {
    await h.cleanup();
  }
});

test("#oar-raft:#66: OarAgentHost passes OAR runtimeId ('kimi') to observe.classifyTool for kimi-sdk agents", async () => {
  const classifiedRuntimes: string[] = [];
  const h = await harness({
    turn: async (turn) => {
      await turn.tool("Shell", JSON.stringify({ command: "echo hi" }), () => "hi");
      turn.say("done");
    },
    deps: {
      platform: "linux",
      kimiNativeSupportedTarget: () => true,
      prepareLaunch: async (ctx) => kimiLaunch(ctx.workingDirectory),
      loadObserve: async () => {
        const observe = await import("@botiverse/oar/observe");
        return {
          ...observe,
          classifyTool: (runtime, tool, input) => {
            classifiedRuntimes.push(runtime);
            return observe.classifyTool(runtime, tool, input);
          },
        };
      },
    },
  });
  try {
    const started = await h.host.start(request({ agentId: "agent-kimi-tool", launchId: "l-tool", config: kimiConfig() }));
    assert.deepEqual(started, { kind: "started" });
    await until(() => classifiedRuntimes.length > 0, "classifyTool invoked");
    await h.host.stopAgent("agent-kimi-tool", { wait: true });
    assert.ok(classifiedRuntimes.length > 0 && classifiedRuntimes.every((id) => id === "kimi"), `expected classifyTool runtime "kimi", got ${JSON.stringify(classifiedRuntimes)}`);
  } finally {
    await h.cleanup();
  }
});
