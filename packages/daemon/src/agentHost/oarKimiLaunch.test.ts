import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Runtime } from "@botiverse/oar";
import type { AgentConfig } from "@botiverse/raft-shared";
import type { SpawnContext } from "../drivers/types";
import { loadOarSessionRuntime } from "../oarLoader";
import type { KimiNativeInstallTrigger, KimiNativeResolution } from "../runtimeNative/kimiNative";
import { OarLaunchDeclined } from "./oarLaunch";
import { kimiNativeStartFailureCause, prepareKimiOarLaunch } from "./oarKimiLaunch";

function makeSpawnContext(workingDirectory: string, overrides: Partial<AgentConfig> = {}): SpawnContext {
  const config: AgentConfig = {
    name: "kimi-agent",
    displayName: "Kimi Agent",
    description: "test",
    model: "kimi-for-coding",
    runtime: "kimi-sdk",
    reasoningEffort: null,
    envVars: null,
    sessionId: null,
    serverUrl: "https://raft.example.com",
    authToken: "",
    agentCredentialKey: "secret-key",
    ...overrides,
  };
  return {
    agentId: "agent-kimi-1",
    launchId: "launch-kimi-1",
    processInstanceId: "proc-kimi-1",
    config,
    standingPrompt: "You are Kimi on Raft.",
    prompt: "hello",
    workingDirectory,
    slockCliPath: "/usr/local/bin/raft",
    daemonApiKey: "daemon-key",
  };
}

function fakeTransport(dir: string, extraEnv: Record<string, string> = {}): () => Promise<{ slockDir: string; slockHome: string; wrapperPath: string; spawnEnv: Record<string, string> }> {
  return async () => ({
    slockDir: path.join(dir, "slock-bin"),
    slockHome: path.join(dir, "slock-home"),
    wrapperPath: path.join(dir, "slock-bin", "raft"),
    spawnEnv: {
      PATH: `${path.join(dir, "slock-bin")}${path.delimiter}/usr/bin`,
      NO_COLOR: "1",
      KIMI_CODE_HOME: path.join(dir, "kimi-home"),
      ...extraEnv,
    },
  });
}

test("#oar-raft:#66: prepareKimiOarLaunch against real OAR 0.130.0 Kimi KAP runtime passes version, appendSystemPrompt, model, effort, resume, env, and managed MCP", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "oar-kimi-launch-"));
  const cwd = path.join(tmp, "work");
  const realKimiRuntime = await loadOarSessionRuntime("kimi");
  const ensuredHomes: string[] = [];
  try {
    const launch = await prepareKimiOarLaunch(
      makeSpawnContext(cwd, {
        model: "kimi-for-coding",
        reasoningEffort: "high",
        sessionId: "kimi-sess-42",
      }),
      {
        resolveNative: async () => ({
          kind: "available",
          command: path.join(tmp, "runtimes", "kimi", "2.7.2-botiverse.1", "kimi"),
          version: "2.7.2-botiverse.1",
        }),
        loadRuntime: async () => realKimiRuntime,
        prepareTransport: fakeTransport(tmp),
        prepareManagedMcp: async () => ({
          name: "raftmcp",
          url: "http://127.0.0.1:4242/mcp/tok-kimi",
          endpointUrl: "http://127.0.0.1:4242/mcp",
          token: "tok-kimi",
        }),
        ensureHomeDir: (dir) => { ensuredHomes.push(dir); },
        inheritedEnv: { PATH: "/usr/bin", DAEMON_SECRET: "strip-me" },
        platform: "linux",
      },
    );

    assert.equal(launch.runtimeId, "kimi");
    assert.deepEqual(launch.installation, {
      kind: "available",
      via: "executable",
      command: path.join(tmp, "runtimes", "kimi", "2.7.2-botiverse.1", "kimi"),
      version: "2.7.2-botiverse.1",
    });
    assert.equal(launch.busyDelivery, "now", "OAR 0.130.0 KAP version 2.7.2-botiverse.1 supports steering");
    assert.equal(launch.options.cwd, cwd);
    assert.equal(launch.options.appendSystemPrompt, "You are Kimi on Raft.");
    assert.equal(launch.options.systemPrompt, undefined);
    assert.equal(launch.options.model, "kimi-for-coding");
    assert.equal(launch.options.effort, "high");
    assert.equal(launch.options.resume, "kimi-sess-42");
    assert.equal(launch.options.mcpServers?.length, 1);
    assert.equal(launch.options.mcpServers?.[0]?.name, "raftmcp");
    assert.equal(launch.options.env?.DAEMON_SECRET, null, "unrelated daemon secrets stripped");
    assert.equal(launch.options.env?.KIMI_CODE_HOME, path.join(tmp, "kimi-home"));
    assert.equal(launch.options.env?.NO_COLOR, "1");
    assert.deepEqual(ensuredHomes, [path.join(tmp, "kimi-home")]);

    // Default model omits options.model while still preserving effort.
    const defaultModel = await prepareKimiOarLaunch(
      makeSpawnContext(cwd, { model: "default", reasoningEffort: "low" }),
      {
        resolveNative: async () => ({
          kind: "available",
          command: path.join(tmp, "runtimes", "kimi", "2.7.2-botiverse.1", "kimi"),
          version: "2.7.2-botiverse.1",
        }),
        loadRuntime: async () => realKimiRuntime,
        prepareTransport: fakeTransport(tmp),
        prepareManagedMcp: async () => null,
        ensureHomeDir: () => {},
        inheritedEnv: { PATH: "/usr/bin" },
        platform: "linux",
      },
    );
    assert.equal(defaultModel.options.model, undefined);
    assert.equal(defaultModel.options.effort, "low");
    assert.equal(defaultModel.options.mcpServers, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("#oar-raft:#66: unavailable native kimi fires non-blocking ensureKimiNativeInstalled and declines cleanly without transport/MCP side effects", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "oar-kimi-unavail-"));
  try {
    for (const cause of ["not_installed", "hash_mismatch", "start_failed", "install_backoff"] as const) {
      const triggers: KimiNativeInstallTrigger[] = [];
      let sideEffects = 0;
      // Never resolves — proves prepareKimiOarLaunch never awaits the install.
      const neverSettlingInstall = new Promise<KimiNativeResolution>(() => {});
      await assert.rejects(
        prepareKimiOarLaunch(makeSpawnContext(tmp), {
          resolveNative: async () => ({ kind: "unavailable", cause }),
          ensureInstalled: ({ trigger }) => {
            triggers.push(trigger);
            return neverSettlingInstall;
          },
          prepareTransport: async () => { sideEffects += 1; return fakeTransport(tmp)(); },
          prepareManagedMcp: async () => { sideEffects += 1; return null; },
        }),
        (err: unknown) => err instanceof OarLaunchDeclined && err.reason === `kimi_native_${cause}`,
      );
      assert.deepEqual(triggers, ["oar_launch"]);
      assert.equal(sideEffects, 0, "unavailable native binary must not prepare transport or MCP proxy");
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("#oar-raft:#66: prepareKimiOarLaunch declines on runtime mismatch, unpatched non-KAP version, or refused managed MCP", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "oar-kimi-decline-"));
  const realKimiRuntime = await loadOarSessionRuntime("kimi");
  try {
    // Deprecated `kimi` CLI runtime is never accepted by kimi-sdk OAR launch.
    await assert.rejects(
      prepareKimiOarLaunch(makeSpawnContext(tmp, { runtime: "kimi" }), {
        resolveNative: async () => { throw new Error("must not resolve native on mismatch"); },
      }),
      (err: unknown) => err instanceof OarLaunchDeclined && err.reason === "kimi_runtime_mismatch",
    );

    // Unpatched official 2.7.2 fails OAR's KAP version check and refuses appendSystemPrompt -> decline cleanly.
    let sideEffects = 0;
    await assert.rejects(
      prepareKimiOarLaunch(makeSpawnContext(tmp), {
        resolveNative: async () => ({ kind: "available", command: "/bin/kimi", version: "2.7.2" }),
        loadRuntime: async () => realKimiRuntime,
        prepareTransport: async () => { sideEffects += 1; return fakeTransport(tmp)(); },
        prepareManagedMcp: async () => { sideEffects += 1; return null; },
      }),
      (err: unknown) => err instanceof OarLaunchDeclined && err.reason === "kimi_kap_unsupported",
    );
    assert.equal(sideEffects, 0);

    // Refused mcpServers or mcpServerCredentials -> plain decline, no silent tool drop.
    for (const refusal of [
      { mcpServerCredentials: "credentialed MCP refused" },
      { mcpServers: "MCP servers refused" },
    ]) {
      const refusingRuntime = {
        ...realKimiRuntime,
        sessionCapabilities: () => ({
          steer: true,
          images: true,
          refusedSessionOptions: refusal,
        }),
      } as unknown as Runtime;
      await assert.rejects(
        prepareKimiOarLaunch(makeSpawnContext(tmp), {
          resolveNative: async () => ({ kind: "available", command: "/bin/kimi", version: "2.7.2-botiverse.1" }),
          loadRuntime: async () => refusingRuntime,
          prepareTransport: async () => { sideEffects += 1; return fakeTransport(tmp)(); },
          prepareManagedMcp: async () => { sideEffects += 1; return null; },
        }),
        (err: unknown) => err instanceof OarLaunchDeclined && err.reason === "kimi_managed_mcp_refused",
      );
      assert.equal(sideEffects, 0);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("#oar-raft:#65: kimiNativeStartFailureCause classifies binary spawn/boot errors vs post-boot session/auth/model errors", () => {
  const enoent = Object.assign(new Error("spawn /secret/path/kimi ENOENT"), { code: "ENOENT" });
  assert.equal(kimiNativeStartFailureCause(enoent), "ENOENT");
  const eacces = Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
  assert.equal(kimiNativeStartFailureCause(eacces), "EACCES");
  assert.equal(kimiNativeStartFailureCause(new Error("Kimi KAP server did not become ready within 30000 ms")), "Error");
  assert.equal(kimiNativeStartFailureCause("raw string"), "non_error");

  for (const name of [
    "AbortError",
    "KapApiError",
    "ModelConfirmationError",
    "ResumeCwdError",
    "RuntimeFailureError",
    "SessionNotFoundError",
    "SessionUnavailableError",
    "UnsupportedOptionError",
  ]) {
    const err = new Error("session/auth/model failure");
    err.name = name;
    assert.equal(kimiNativeStartFailureCause(err), null, `${name} must not blame the pinned binary`);
  }
});
