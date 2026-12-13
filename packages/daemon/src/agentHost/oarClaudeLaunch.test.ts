import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hydrateRuntimeConfig, RUNTIME_CONFIG_VERSION, runtimeConfigToLaunchFields, type AgentConfig } from "@botiverse/raft-shared";
import { CONTINUATION_ANSWER_TOOL_NAME, RAFT_CONTINUATION_TOOL_ENV } from "@botiverse/raft-shared/src/continuations/index";
import { CLAUDE_CODE_ENTRYPOINT, CLAUDE_DISALLOWED_TOOLS, type SpawnContext } from "../drivers/index";
import { loadOarSessionRuntime, oarInstalledSessionCapabilities } from "../oarLoader";
import {
  buildOarClaudeProviderIsolationEnv,
  isOarClaudeVersion,
  OAR_CLAUDE_MIN_VERSION,
  prepareClaudeOarLaunch,
  type PrepareClaudeOarLaunchDeps,
} from "./oarClaudeLaunch";
import { OarLaunchDeclined } from "./oarLaunch";
import { parseWorkerName, workerKey } from "../worker/workerIdentity";
import type { Runtime } from "@botiverse/oar";

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "ClaudeTest",
    displayName: null,
    description: null,
    runtime: "claude",
    model: "sonnet",
    reasoningEffort: null,
    envVars: null,
    sessionId: null,
    serverUrl: "https://raft.example.com",
    authToken: "",
    agentCredentialKey: "agent-key-1",
    ...overrides,
  };
}

function makeSpawnContext(workingDirectory: string, configOverrides: Partial<AgentConfig> = {}, prompt = "hello from raft"): SpawnContext {
  return {
    agentId: "agent-claude-1",
    config: makeConfig(configOverrides),
    workingDirectory,
    prompt,
    standingPrompt: "You are a Raft agent.",
    slockCliPath: "/usr/local/bin/raft",
    daemonApiKey: "daemon-key-1",
    launchId: "launch-claude-1",
  };
}

function withTempDir(run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "raft-oar-claude-"));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function fakeTransport(
  inherited: NodeJS.ProcessEnv,
): NonNullable<PrepareClaudeOarLaunchDeps["prepareTransport"]> {
  return async (ctx, extraEnv) => {
    const spawnEnv: Record<string, string | undefined> = { ...inherited };
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete spawnEnv[k];
      else spawnEnv[k] = v;
    }
    // Mirror real prepareCliTransport: materialize envVars from hydrated runtimeConfig.
    const launchFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(ctx.config));
    for (const [k, v] of Object.entries(launchFields.envVars ?? {})) {
      spawnEnv[k] = v;
    }
    return { slockDir: path.join(ctx.workingDirectory, ".slock"), spawnEnv };
  };
}

test("prepareClaudeOarLaunch builds a default OAR Claude launch matching legacy invariants and accepted by real claudeRuntime", async () => {
  await withTempDir(async (cwd) => {
    const claudeRuntime = await loadOarSessionRuntime("claude");
    const inherited: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/tester",
      CLAUDECODE: "1",
      CLAUDE_CODE_CHILD_SESSION: "1",
      CLAUDE_CODE_MESSAGING_TOKEN: "parent-msg-token",
      ANTHROPIC_API_KEY: "host-key-kept-for-default-provider",
    };
    const launch = await prepareClaudeOarLaunch(makeSpawnContext(cwd), {
      loadRuntime: async () => claudeRuntime,
      resolveCommand: async () => "/usr/local/bin/claude",
      prepareTransport: fakeTransport(inherited),
      prepareManagedMcp: async () => ({
        endpoint: { name: "raft_managed_mcp", url: "http://127.0.0.1:4321/mcp", endpointUrl: "http://127.0.0.1:4321/mcp", token: "tok-1" },
        hasContinuationRunner: true,
      }),
      inheritedEnv: inherited,
      platform: "linux",
    });

    assert.equal(launch.runtimeId, "claude");
    assert.equal(launch.busyDelivery, "now");
    assert.deepEqual(launch.installation, { kind: "available", via: "executable", command: "/usr/local/bin/claude" });
    assert.equal(launch.options.cwd, cwd);
    assert.equal(launch.options.model, "sonnet");
    assert.equal(launch.options.appendSystemPrompt, "You are a Raft agent.");
    assert.equal(launch.options.systemPrompt, undefined);
    assert.equal(launch.options.serviceTier, undefined);
    assert.equal(launch.options.effort, undefined);
    assert.equal(launch.options.effortFallback, undefined, "effortFallback must be omitted when effort is unset");
    assert.equal(launch.options.userConfiguration, undefined);
    assert.deepEqual(launch.options.disallowedTools, CLAUDE_DISALLOWED_TOOLS.split(","));
    assert.equal(launch.options.env?.CLAUDECODE, null, "strips inherited CLAUDECODE");
    assert.equal(launch.options.env?.CLAUDE_CODE_CHILD_SESSION, null, "strips inherited Claude parent-session markers");
    assert.equal(launch.options.env?.CLAUDE_CODE_MESSAGING_TOKEN, null, "strips inherited parent messaging token");
    assert.equal(launch.options.env?.CLAUDE_CODE_ENTRYPOINT, CLAUDE_CODE_ENTRYPOINT);
    assert.equal(launch.options.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
    assert.equal(launch.options.env?.[RAFT_CONTINUATION_TOOL_ENV], CONTINUATION_ANSWER_TOOL_NAME);
    assert.equal(launch.options.env?.ANTHROPIC_API_KEY, "host-key-kept-for-default-provider", "default provider preserves inherited host auth");
    assert.deepEqual(launch.options.mcpServers, [{
      name: "raft_managed_mcp",
      type: "http",
      url: "http://127.0.0.1:4321/mcp",
      headers: { Authorization: "Bearer tok-1" },
    }]);

    // Every option we set must be accepted by OAR 0.123+'s real claudeRuntime.
    const refused = oarInstalledSessionCapabilities(claudeRuntime, launch.installation).refusedSessionOptions ?? {};
    for (const key of Object.keys(launch.options) as Array<keyof typeof refused>) {
      assert.equal(refused[key], undefined, `option ${String(key)} must not be refused by claudeRuntime`);
    }
    assert.equal(refused.mcpServerCredentials, undefined);
  });
});

test("prepareClaudeOarLaunch turns Claude Code's silent-turn reminder off for a Worker and leaves an agent's own launch as it was", async () => {
  // #raft-airwing-1:#35: "The user hasn't heard from you in a while" has no audience inside a Worker.
  await withTempDir(async (cwd) => {
    const claudeRuntime = await loadOarSessionRuntime("claude");
    const launchFor = (ctx: SpawnContext, inherited: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: "/home/tester" }) => prepareClaudeOarLaunch(ctx, {
      loadRuntime: async () => claudeRuntime,
      resolveCommand: async () => "/usr/local/bin/claude",
      prepareTransport: fakeTransport(inherited),
      prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
      inheritedEnv: inherited,
      platform: "linux",
    });
    const asWorker = (ctx: SpawnContext): SpawnContext => ({
      ...ctx,
      worker: { key: workerKey("agent-claude-1", parseWorkerName("w1")!), cliStateDir: path.join(cwd, "w1-cli-state") },
    });
    const deepseek: Partial<AgentConfig> = {
      runtimeConfig: {
        version: RUNTIME_CONFIG_VERSION,
        runtime: "claude",
        model: { kind: "custom", name: "deepseek-v4-pro" },
        mode: { kind: "default" },
        provider: { kind: "custom", apiUrl: "https://api.deepseek.com/anthropic", authType: "api_key", apiKey: "sk-deepseek-test" },
      },
    } as Partial<AgentConfig>;

    const own = await launchFor(makeSpawnContext(cwd));
    assert.equal(own.options.env?.CLAUDE_CODE_SILENT_TURN_REMINDER, undefined, "an agent's own launch is left to Claude Code");
    const ownDeepseek = await launchFor(makeSpawnContext(cwd, deepseek));
    assert.equal(ownDeepseek.options.env?.CLAUDE_CODE_SILENT_TURN_REMINDER, undefined, "an agent's own DeepSeek launch too");

    const worker = await launchFor(asWorker(makeSpawnContext(cwd)));
    assert.equal(worker.options.env?.CLAUDE_CODE_SILENT_TURN_REMINDER, "0", "a Worker's launch turns the reminder off");
    const workerDeepseek = await launchFor(asWorker(makeSpawnContext(cwd, deepseek)));
    assert.equal(workerDeepseek.options.env?.CLAUDE_CODE_SILENT_TURN_REMINDER, "0", "so does a Worker's Claude Code launch on DeepSeek");

    const operatorOn = await launchFor(asWorker(makeSpawnContext(cwd)), { PATH: "/usr/bin:/bin", HOME: "/home/tester", CLAUDE_CODE_SILENT_TURN_REMINDER: "1" });
    assert.notEqual(operatorOn.options.env?.CLAUDE_CODE_SILENT_TURN_REMINDER, "0", "the operator's own value is never overridden");
    assert.notEqual(operatorOn.options.env?.CLAUDE_CODE_SILENT_TURN_REMINDER, null, "nor stripped");
    const envVarsOn = await launchFor(asWorker(makeSpawnContext(cwd, { envVars: { CLAUDE_CODE_SILENT_TURN_REMINDER: "1" } })));
    assert.equal(envVarsOn.options.env?.CLAUDE_CODE_SILENT_TURN_REMINDER, "1", "nor is the agent's own envVars value");
  });
});

test("prepareClaudeOarLaunch maps fast mode, effort, model, and resume onto OAR SessionOptions", async () => {
  await withTempDir(async (cwd) => {
    const claudeRuntime = await loadOarSessionRuntime("claude");
    const launch = await prepareClaudeOarLaunch(makeSpawnContext(cwd, {
      sessionId: "sess-claude-42",
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        model: { kind: "preset", id: "opus" },
        reasoningEffort: "high",
        mode: { kind: "fast" },
      },
    }), {
      loadRuntime: async () => claudeRuntime,
      resolveCommand: async () => "/Users/tester/.local/bin/claude",
      prepareTransport: fakeTransport({ PATH: "/usr/bin" }),
      prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
      inheritedEnv: { PATH: "/usr/bin" },
      platform: "darwin",
    });

    assert.equal(launch.options.model, "opus");
    assert.equal(launch.options.effort, "high");
    assert.equal(launch.options.effortFallback, "any");
    assert.equal(launch.options.serviceTier, "fast");
    assert.equal(launch.options.serviceTierFallback, "default");
    assert.equal(launch.options.resume, "sess-claude-42");
    assert.equal(launch.options.mcpServers, undefined);
    assert.equal(launch.options.env?.[RAFT_CONTINUATION_TOOL_ENV], undefined);
  });
});

test("prepareClaudeOarLaunch isolates custom providers (auth_token + api_key, envVars=null) without stripping ambient cloud CLI env", async () => {
  await withTempDir(async (cwd) => {
    const claudeRuntime = await loadOarSessionRuntime("claude");
    const inherited: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "host-api-key",
      ANTHROPIC_AUTH_TOKEN: "host-auth-token",
      ANTHROPIC_CUSTOM_HEADERS: "X-Host: secret",
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_BEARER_TOKEN_BEDROCK: "host-bedrock-token",
      CLAUDE_CODE_USE_CCR_V2: "1",
      AWS_ACCESS_KEY_ID: "AKIA_AMBIENT_TOOL_KEY",
      GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp/creds.json",
    };

    // Case 1: auth_token + custom model + fast mode, with ctx.config.envVars = null
    const authTokenCtx = makeSpawnContext(cwd, {
      envVars: null,
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        model: { kind: "custom", name: "deepseek-v4" },
        mode: { kind: "fast" },
        provider: {
          kind: "custom",
          apiUrl: "https://custom.example.com/anthropic",
          authType: "auth_token",
          apiKey: "custom-provider-token",
        },
      },
    });

    const isolation = buildOarClaudeProviderIsolationEnv(authTokenCtx, claudeRuntime);
    assert.equal("ANTHROPIC_API_KEY" in isolation, true);
    assert.equal(isolation.ANTHROPIC_API_KEY, undefined);
    assert.equal("ANTHROPIC_CUSTOM_HEADERS" in isolation, true);
    assert.equal("AWS_BEARER_TOKEN_BEDROCK" in isolation, true);
    assert.equal("CLAUDE_CODE_USE_CCR_V2" in isolation, true);
    assert.equal("ANTHROPIC_AUTH_TOKEN" in isolation, false, "explicit provider auth token is kept");
    assert.equal("ANTHROPIC_BASE_URL" in isolation, false, "explicit provider base url is kept");
    assert.equal("AWS_ACCESS_KEY_ID" in isolation, false, "ambient AWS CLI env is not stripped for bash tools");
    assert.equal("GOOGLE_APPLICATION_CREDENTIALS" in isolation, false, "ambient GCP CLI env is not stripped for bash tools");

    const authTokenLaunch = await prepareClaudeOarLaunch(authTokenCtx, {
      loadRuntime: async () => claudeRuntime,
      resolveCommand: async () => "/usr/local/bin/claude",
      prepareTransport: fakeTransport(inherited),
      prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
      inheritedEnv: inherited,
      platform: "linux",
    });

    assert.deepEqual(authTokenLaunch.options.userConfiguration, { exclude: ["settings"] });
    assert.equal(authTokenLaunch.options.serviceTier, "fast");
    assert.equal(authTokenLaunch.options.model, "deepseek-v4");
    assert.equal(authTokenLaunch.options.env?.ANTHROPIC_AUTH_TOKEN, "custom-provider-token");
    assert.equal(authTokenLaunch.options.env?.ANTHROPIC_BASE_URL, "https://custom.example.com/anthropic");
    assert.equal(authTokenLaunch.options.env?.ANTHROPIC_API_KEY, null);
    assert.equal(authTokenLaunch.options.env?.ANTHROPIC_CUSTOM_HEADERS, null);
    assert.equal(authTokenLaunch.options.env?.CLAUDE_CODE_USE_BEDROCK, null);
    assert.equal(authTokenLaunch.options.env?.AWS_BEARER_TOKEN_BEDROCK, null);
    assert.equal(authTokenLaunch.options.env?.CLAUDE_CODE_USE_CCR_V2, null);
    assert.equal(authTokenLaunch.options.env?.AWS_ACCESS_KEY_ID, "AKIA_AMBIENT_TOOL_KEY");
    assert.equal(authTokenLaunch.options.env?.GOOGLE_APPLICATION_CREDENTIALS, "/etc/gcp/creds.json");

    // Case 2: api_key custom provider with envVars = null
    const apiKeyCtx = makeSpawnContext(cwd, {
      envVars: null,
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        model: { kind: "preset", id: "sonnet" },
        mode: { kind: "default" },
        provider: {
          kind: "custom",
          apiUrl: "https://api-key-provider.example.com",
          authType: "api_key",
          apiKey: "sk-custom-api-key",
        },
      },
    });
    const apiKeyLaunch = await prepareClaudeOarLaunch(apiKeyCtx, {
      loadRuntime: async () => claudeRuntime,
      resolveCommand: async () => "/usr/local/bin/claude",
      prepareTransport: fakeTransport(inherited),
      prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
      inheritedEnv: inherited,
      platform: "linux",
    });
    assert.equal(apiKeyLaunch.options.env?.ANTHROPIC_API_KEY, "sk-custom-api-key");
    assert.equal(apiKeyLaunch.options.env?.ANTHROPIC_BASE_URL, "https://api-key-provider.example.com");
    assert.equal(apiKeyLaunch.options.env?.ANTHROPIC_AUTH_TOKEN, null);
  });
});

test("prepareClaudeOarLaunch enforces startup payload budget and declines cleanly on mismatch or missing CLI", async () => {
  await withTempDir(async (cwd) => {
    const claudeRuntime = await loadOarSessionRuntime("claude");
    await assert.rejects(
      prepareClaudeOarLaunch(makeSpawnContext(cwd, { runtime: "codex" }), {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => "/usr/local/bin/claude",
      }),
      (err: unknown) => err instanceof OarLaunchDeclined && err.reason === "claude_runtime_mismatch",
    );
    await assert.rejects(
      prepareClaudeOarLaunch(makeSpawnContext(cwd), {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => null,
      }),
      (err: unknown) => err instanceof OarLaunchDeclined && err.reason === "claude_not_found",
    );
    await assert.rejects(
      prepareClaudeOarLaunch(makeSpawnContext(cwd, {}, "x".repeat(900_000)), {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => "/usr/local/bin/claude",
      }),
      /startup/i,
    );
  });
});

test("#oar-raft:#64: prepareClaudeOarLaunch against real OAR 0.130.0 Claude runtime admits credentialed managed MCP including Windows", async () => {
  await withTempDir(async (cwd) => {
    const realClaudeRuntime = await loadOarSessionRuntime("claude");
    // OAR 0.130.0 (#1160) hands Claude MCP config via private temp file deleted after initialize on non-FIFO/Windows.
    assert.equal(realClaudeRuntime.refusedSessionOptions?.mcpServers, undefined);
    assert.equal(realClaudeRuntime.refusedSessionOptions?.mcpServerCredentials, undefined);

    const inherited: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32", USERPROFILE: "C:\\Users\\u" };
    const launch = await prepareClaudeOarLaunch(makeSpawnContext(cwd), {
      loadRuntime: async () => realClaudeRuntime,
      resolveCommand: async () => "C:\\Users\\u\\.local\\bin\\claude.exe",
      prepareTransport: fakeTransport(inherited),
      prepareManagedMcp: async () => ({
        endpoint: {
          name: "raftmcp",
          url: "http://127.0.0.1:4242/mcp/tok-claude-win",
          endpointUrl: "http://127.0.0.1:4242/mcp",
          token: "tok-claude-win",
        },
        hasContinuationRunner: false,
      }),
      inheritedEnv: inherited,
      platform: "win32",
    });
    assert.equal(launch.runtimeId, "claude");
    assert.equal(launch.options.mcpServers?.length, 1);
    assert.equal(launch.options.mcpServers?.[0]?.name, "raftmcp");
  });
});

test("#oar-raft:#64: prepareClaudeOarLaunch declines to legacy when OAR refuses mcpServers or mcpServerCredentials (no silent tool drop)", async () => {
  await withTempDir(async (cwd) => {
    const baseRuntime = await loadOarSessionRuntime("claude");
    for (const refusal of [
      { mcpServerCredentials: "credentialed MCP refused on this installation" },
      { mcpServers: "MCP servers refused on this installation" },
    ]) {
      const refusingRuntime = {
        ...baseRuntime,
        sessionCapabilities: () => ({
          ...(baseRuntime.sessionCapabilities?.({ kind: "available", via: "executable", command: "/usr/local/bin/claude" }) ?? {}),
          refusedSessionOptions: refusal,
        }),
      };
      let sideEffects = 0;
      await assert.rejects(
        prepareClaudeOarLaunch(makeSpawnContext(cwd), {
          loadRuntime: async () => refusingRuntime,
          resolveCommand: async () => "/usr/local/bin/claude",
          prepareTransport: async () => { sideEffects += 1; return { slockDir: cwd, spawnEnv: {} }; },
          prepareManagedMcp: async () => { sideEffects += 1; return { endpoint: null, hasContinuationRunner: false }; },
        }),
        (err: unknown) => err instanceof OarLaunchDeclined && err.reason === "claude_managed_mcp_refused",
      );
      assert.equal(sideEffects, 0, "declined launch must not prepare transport or managed MCP");
    }
  });
});

test("#oar-raft:#64: prepareClaudeOarLaunch falls back to OAR installation probe when PATH lookup misses (e.g. Windows native installer) and preserves version", async () => {
  await withTempDir(async (cwd) => {
    const claudeRuntime = await loadOarSessionRuntime("claude");
    const inherited: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32", USERPROFILE: "C:\\Users\\tester" };
    const probedEnvs: Array<Record<string, string | null>> = [];
    const launch = await prepareClaudeOarLaunch(
      makeSpawnContext(cwd, { envVars: { CUSTOM_HINT: "1" } }),
      {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => null,
        readInstallation: async (env) => {
          probedEnvs.push(env);
          return {
            kind: "available",
            via: "executable",
            command: "C:\\Users\\tester\\.local\\bin\\claude.exe",
            version: " 2.1.280 ",
          };
        },
        prepareTransport: fakeTransport(inherited),
        prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
        inheritedEnv: inherited,
        platform: "win32",
      },
    );
    assert.deepEqual(launch.installation, {
      kind: "available",
      via: "executable",
      command: "C:\\Users\\tester\\.local\\bin\\claude.exe",
      version: "2.1.280",
    });
    assert.equal(probedEnvs[0]?.USERPROFILE, "C:\\Users\\tester");
    assert.equal(probedEnvs[0]?.CUSTOM_HINT, "1");

    // When an explicit command is configured, readInstallation must not be consulted if resolveCommand fails.
    let probeCalls = 0;
    await assert.rejects(
      prepareClaudeOarLaunch(
        makeSpawnContext(cwd, {
          runtimeConfig: {
            version: 1,
            runtime: "claude",
            provider: { kind: "default" },
            model: { kind: "preset", id: "sonnet" },
            mode: { kind: "default" },
            command: "C:\\custom\\claude.exe",
          } as unknown as AgentConfig["runtimeConfig"],
        }),
        {
          loadRuntime: async () => claudeRuntime,
          resolveCommand: async () => null,
          readInstallation: async () => {
            probeCalls += 1;
            return { kind: "available", via: "executable", command: "C:\\Users\\tester\\.local\\bin\\claude.exe" };
          },
          prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
          platform: "win32",
        },
      ),
      (err: unknown) => err instanceof OarLaunchDeclined && err.reason === "claude_not_found",
    );
    assert.equal(probeCalls, 0);
  });
});

test("prepareClaudeOarLaunch launches the command of OAR's own installation; a cancelled start rejects rather than reading as not found", async () => {
  await withTempDir(async (cwd) => {
    const claudeRuntime = await loadOarSessionRuntime("claude");
    let probes = 0;
    const withInstallation = (installation: Runtime["installation"]): Runtime => Object.assign(Object.create(Object.getPrototypeOf(claudeRuntime)), claudeRuntime, { installation });
    const runtime = withInstallation(async () => {
      probes += 1;
      return { kind: "available", via: "executable", command: "/home/tester/.local/bin/claude", version: "2.1.300 (Claude Code)" };
    });
    const launch = await prepareClaudeOarLaunch(makeSpawnContext(cwd), {
      loadRuntime: async () => runtime,
      prepareTransport: fakeTransport({ PATH: "/usr/bin" }),
      prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
      inheritedEnv: { PATH: "/usr/bin" },
      platform: "linux",
    });
    assert.equal(launch.installation.via === "executable" ? launch.installation.command : null, "/home/tester/.local/bin/claude");
    assert.equal(launch.installation.via === "executable" ? launch.installation.version : null, "2.1.300 (Claude Code)");
    assert.equal(probes, 1);

    // A claude that is not Claude Code is never launched: the start declines as not found.
    const node = withInstallation(async () => ({ kind: "unsupported", code: "unrecognized_executable", via: "executable", command: "/usr/local/bin/claude", reason: "did not identify as Claude Code" }));
    await assert.rejects(
      prepareClaudeOarLaunch(makeSpawnContext(cwd), { loadRuntime: async () => node, platform: "linux" }),
      (err: unknown) => err instanceof OarLaunchDeclined && err.reason === "claude_not_found",
    );

    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      prepareClaudeOarLaunch({ ...makeSpawnContext(cwd), launchSignal: cancelled.signal }, { loadRuntime: async () => runtime, platform: "linux" }),
      (err: unknown) => !(err instanceof OarLaunchDeclined) && (err as { code?: unknown }).code === "ABORT_ERR",
    );
  });
});

test("prepareClaudeOarLaunch strips inherited CLAUDE_CODE_EFFORT_LEVEL when reasoningEffort is configured (#raft-feature-flag:#41)", async () => {
  await withTempDir(async (cwd) => {
    const claudeRuntime = await loadOarSessionRuntime("claude");
    const inherited = { PATH: "/usr/bin", CLAUDE_CODE_EFFORT_LEVEL: "medium" };

    // 1. Agent sets reasoningEffort="high": inherited CLAUDE_CODE_EFFORT_LEVEL is stripped via null overlay.
    const withEffort = await prepareClaudeOarLaunch(
      makeSpawnContext(cwd, {
        runtimeConfig: {
          version: RUNTIME_CONFIG_VERSION,
          runtime: "claude",
          provider: { kind: "default" },
          model: { kind: "preset", id: "claude-opus-5[1m]" },
          mode: { kind: "default" },
          reasoningEffort: "high",
        },
      }),
      {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => "/usr/local/bin/claude",
        prepareTransport: fakeTransport(inherited),
        prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
        inheritedEnv: inherited,
        platform: "darwin",
      },
    );
    assert.equal(withEffort.options.effort, "high");
    assert.equal(withEffort.options.env?.CLAUDE_CODE_EFFORT_LEVEL, null);

    // 2. Agent does not configure reasoningEffort: inherited host value is left alone.
    const withoutEffort = await prepareClaudeOarLaunch(
      makeSpawnContext(cwd),
      {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => "/usr/local/bin/claude",
        prepareTransport: fakeTransport(inherited),
        prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
        inheritedEnv: inherited,
        platform: "darwin",
      },
    );
    assert.equal(withoutEffort.options.effort, undefined);
    assert.equal(withoutEffort.options.env?.CLAUDE_CODE_EFFORT_LEVEL, "medium");

    // 3. Agent explicitly sets CLAUDE_CODE_EFFORT_LEVEL in envVars: explicit env wins.
    const explicitOverride = await prepareClaudeOarLaunch(
      makeSpawnContext(cwd, {
        runtimeConfig: {
          version: RUNTIME_CONFIG_VERSION,
          runtime: "claude",
          provider: { kind: "default" },
          model: { kind: "preset", id: "claude-opus-5[1m]" },
          mode: { kind: "default" },
          reasoningEffort: "high",
          envVars: { CLAUDE_CODE_EFFORT_LEVEL: "low" },
        },
      }),
      {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => "/usr/local/bin/claude",
        prepareTransport: fakeTransport(inherited),
        prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
        inheritedEnv: inherited,
        platform: "darwin",
      },
    );
    assert.equal(explicitOverride.options.env?.CLAUDE_CODE_EFFORT_LEVEL, "low");

    // 4. Empty/whitespace CLAUDE_CODE_EFFORT_LEVEL in envVars does not block stripping.
    const emptyOverride = await prepareClaudeOarLaunch(
      makeSpawnContext(cwd, {
        runtimeConfig: {
          version: RUNTIME_CONFIG_VERSION,
          runtime: "claude",
          provider: { kind: "default" },
          model: { kind: "preset", id: "claude-opus-5[1m]" },
          mode: { kind: "default" },
          reasoningEffort: "high",
          envVars: { CLAUDE_CODE_EFFORT_LEVEL: "   " },
        },
      }),
      {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => "/usr/local/bin/claude",
        prepareTransport: fakeTransport(inherited),
        prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
        inheritedEnv: inherited,
        platform: "darwin",
      },
    );
    assert.equal(emptyOverride.options.env?.CLAUDE_CODE_EFFORT_LEVEL, null);

    // 5. Windows case-insensitive inherited `claude_code_effort_level` is stripped to null.
    const winInherited = { PATH: "C:\\Windows", claude_code_effort_level: "medium" };
    const winWithEffort = await prepareClaudeOarLaunch(
      makeSpawnContext(cwd, {
        runtimeConfig: {
          version: RUNTIME_CONFIG_VERSION,
          runtime: "claude",
          provider: { kind: "default" },
          model: { kind: "preset", id: "claude-opus-5[1m]" },
          mode: { kind: "default" },
          reasoningEffort: "high",
        },
      }),
      {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => "C:\\Users\\tester\\.local\\bin\\claude.exe",
        prepareTransport: fakeTransport(winInherited),
        prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
        inheritedEnv: winInherited,
        platform: "win32",
      },
    );
    assert.equal(winWithEffort.options.env?.claude_code_effort_level, null);
  });
});

test("isOarClaudeVersion enforces the 2.1.280 get_status floor (#raft-feature-flag:#85)", () => {
  assert.equal(OAR_CLAUDE_MIN_VERSION, "2.1.280");
  for (const ok of ["2.1.280", "2.1.280 (Claude Code)", "2.1.326 (Claude Code)", "2.2.0", "3.0.0"]) {
    assert.equal(isOarClaudeVersion(ok), true, ok);
  }
  for (const bad of ["2.1.279", "2.1.278 (Claude Code)", "2.1.114 (Claude Code)", "2.0.76", "1.0.88", "unknown", "", null, undefined]) {
    assert.equal(isOarClaudeVersion(bad), false, String(bad));
  }
});

test("prepareClaudeOarLaunch routes Claude CLI < 2.1.280 to legacy via prelaunchRoute without running transport/MCP (#raft-feature-flag:#85)", async () => {
  await withTempDir(async (cwd) => {
    const claudeRuntime = await loadOarSessionRuntime("claude");
    const withInstallation = (installation: Runtime["installation"]): Runtime =>
      Object.assign(Object.create(Object.getPrototypeOf(claudeRuntime)), claudeRuntime, { installation });
    let transportCalls = 0;
    let mcpCalls = 0;
    const oldHostRuntime = withInstallation(async () => ({
      kind: "available",
      via: "executable",
      command: "/usr/local/bin/claude",
      version: "2.1.278 (Claude Code)",
    }));

    // 1. Default host installation older than 2.1.280 declines pre-launch with prelaunchRoute: true.
    await assert.rejects(
      prepareClaudeOarLaunch(makeSpawnContext(cwd), {
        loadRuntime: async () => oldHostRuntime,
        prepareTransport: async (ctx, extraEnv) => {
          transportCalls += 1;
          return fakeTransport({ PATH: "/usr/bin" })(ctx, extraEnv);
        },
        prepareManagedMcp: async () => {
          mcpCalls += 1;
          return { endpoint: null, hasContinuationRunner: false };
        },
        inheritedEnv: { PATH: "/usr/bin" },
        platform: "linux",
      }),
      (err: unknown) =>
        err instanceof OarLaunchDeclined
        && err.reason === "claude_version_unsupported"
        && err.prelaunchRoute === true,
    );
    assert.equal(transportCalls, 0, "must not prepare transport for unsupported CLI");
    assert.equal(mcpCalls, 0, "must not start managed MCP proxy for unsupported CLI");

    // 2. Agent-env installation fallback older than 2.1.280 also declines with prelaunchRoute: true.
    await assert.rejects(
      prepareClaudeOarLaunch(makeSpawnContext(cwd, { envVars: { PATH: "/opt/old-claude/bin" } }), {
        loadRuntime: async () => claudeRuntime,
        resolveCommand: async () => null,
        readInstallation: async () => ({
          kind: "available",
          via: "executable",
          command: "/opt/old-claude/bin/claude",
          version: "2.1.274 (Claude Code)",
        }),
        prepareTransport: fakeTransport({ PATH: "/usr/bin" }),
        prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
        inheritedEnv: { PATH: "/usr/bin" },
        platform: "linux",
      }),
      (err: unknown) =>
        err instanceof OarLaunchDeclined
        && err.reason === "claude_version_unsupported"
        && err.prelaunchRoute === true,
    );

    // 3. Explicit custom command older than 2.1.280 is probed via OAR_CLAUDE_BIN and routed pre-launch.
    const probedBins: Array<string | null | undefined> = [];
    const customCmdConfig: Partial<AgentConfig> = {
      runtimeConfig: {
        version: RUNTIME_CONFIG_VERSION,
        runtime: "claude",
        provider: { kind: "default" },
        model: { kind: "preset", id: "sonnet" },
        mode: { kind: "default" },
        command: "/opt/old-claude/claude",
      } as unknown as AgentConfig["runtimeConfig"],
    };
    const probingRuntime = withInstallation(async (opts) => {
      probedBins.push(opts?.env?.OAR_CLAUDE_BIN);
      return {
        kind: "available",
        via: "executable",
        command: "/opt/old-claude/claude",
        version: "2.1.278 (Claude Code)",
      };
    });
    await assert.rejects(
      prepareClaudeOarLaunch(makeSpawnContext(cwd, customCmdConfig), {
        loadRuntime: async () => probingRuntime,
        prepareTransport: fakeTransport({ PATH: "/usr/bin" }),
        prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
        inheritedEnv: { PATH: "/usr/bin" },
        platform: "linux",
      }),
      (err: unknown) =>
        err instanceof OarLaunchDeclined
        && err.reason === "claude_version_unsupported"
        && err.prelaunchRoute === true,
    );
    assert.deepEqual(probedBins, ["/opt/old-claude/claude"]);

    // 4. Explicit custom wrapper script that does not identify as Claude Code is not blocked.
    const wrapperRuntime = withInstallation(async () => ({
      kind: "unsupported",
      code: "unrecognized_executable",
      via: "executable",
      command: "/opt/custom-wrapper/claude",
      reason: "wrapper",
    }));
    const wrapperLaunch = await prepareClaudeOarLaunch(makeSpawnContext(cwd, customCmdConfig), {
      loadRuntime: async () => wrapperRuntime,
      prepareTransport: fakeTransport({ PATH: "/usr/bin" }),
      prepareManagedMcp: async () => ({ endpoint: null, hasContinuationRunner: false }),
      inheritedEnv: { PATH: "/usr/bin" },
      platform: "linux",
    });
    assert.equal(wrapperLaunch.installation.via === "executable" ? wrapperLaunch.installation.command : null, "/opt/old-claude/claude");
  });
});
