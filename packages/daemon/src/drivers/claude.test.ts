import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { buildClaudeProviderIsolationEnv, ClaudeDriver } from "./claude";
import { buildClaudeManagedMcpConfig } from "./claudeLaunch";
import { CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS, LEGACY_CLAUDE_PROVIDER_CONFIG_DIR } from "./claudeProviderIsolation";
import { subscribeDaemonLogs, type DaemonLogEvent } from "../logger";
import type { SpawnContext } from "./types";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { __resetManagedMcpRuntimeProxyForTest } from "../managedMcpRuntimeProxy";
import { parseWorkerName, workerKey } from "../worker/workerIdentity";

const driver = new ClaudeDriver();
const config = {
  name: "hao",
  displayName: "Hao",
  description: "runtime tester",
  model: "sonnet",
  runtime: "claude",
  reasoningEffort: null,
  envVars: null,
  sessionId: null,
  serverUrl: "https://api.slock.ai",
  authToken: null,
};

test("claude driver delegates parseLine to ClaudeEventNormalizer", () => {
  // Per-parse-case behavior lives in claudeEventNormalizer.test.ts. This test
  // pins only that `driver.parseLine` is a thin delegate to the normalizer —
  // a representative tool_result event round-trips through the public driver
  // surface to its normalized ParsedEvent shape.
  const events = driver.parseLine(JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_delegation_check", content: "ok" }],
    },
  }));

  assert.deepEqual(events, [
    { kind: "tool_output", name: "toolu_delegation_check", callId: "toolu_delegation_check", ok: true },
  ]);
});

test("claude driver delegates buildClaudeArgs to launch config builder", () => {
  const args = driver.buildClaudeArgs(config as any, {
    standingPromptFilePath: "/tmp/slock-agent/.slock/claude-system-prompt.md",
  });

  assert.ok(args.includes("--append-system-prompt-file"));
  assert.equal(
    args[args.indexOf("--append-system-prompt-file") + 1],
    "/tmp/slock-agent/.slock/claude-system-prompt.md",
  );
  assert.ok(args.includes("--include-partial-messages"));
  // Inline fallback path is intentionally deleted; only file path is supported.
  assert.ok(!args.includes("--append-system-prompt"));
  assert.ok(!args.includes("--system-prompt-file"));
  assert.ok(!args.includes("--system-prompt"));
  assert.ok(!args.includes("--mcp-config"));
  assert.ok(!args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--runtime-actions-only"));
});

test("claude managed MCP config preserves explicitly requested local MCP servers", () => {
  const configPath = "/tmp/private/claude-mcp.json";
  assert.deepEqual(buildClaudeManagedMcpConfig({
    name: "raftmanagedabc123",
    url: "http://127.0.0.1:43123/mcp/opaque",
  }), {
    mcpServers: {
      raftmanagedabc123: {
        type: "http",
        url: "http://127.0.0.1:43123/mcp/opaque",
      },
    },
  });
  const args = driver.buildClaudeArgs(config as any, {
    standingPromptFilePath: "/tmp/system.md",
    managedMcpConfigPath: configPath,
  });
  assert.deepEqual(args.slice(-2), ["--mcp-config", configPath]);
  assert.ok(!args.includes("--strict-mcp-config"));
});

test("claude driver spawn executes configured command wrapper with stream-json launch args", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-command-"));
  const capturePath = path.join(tmp, "capture.json");
  const fakeClaudePath = path.join(tmp, "fake-claude.mjs");
  try {
    writeFileSync(
      fakeClaudePath,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const capturePath = ${JSON.stringify(capturePath)};
let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  body += chunk;
  writeFileSync(capturePath, JSON.stringify({ argv: process.argv.slice(2), stdin: body, entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT, autoMemory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY }));
  process.exit(0);
});
setTimeout(() => {
  writeFileSync(capturePath, JSON.stringify({ argv: process.argv.slice(2), stdin: body, timeout: true }));
  process.exit(0);
}, 500);
`,
      { mode: 0o755 },
    );

    // A daemon launched from inside another Claude Code session inherits this.
    const inheritedEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;
    process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli";
    let result: Awaited<ReturnType<typeof driver.spawn>>;
    try {
      result = await driver.spawn(makeSpawnContext(tmp, {
        runtimeConfig: {
          version: 1,
          runtime: "claude",
          provider: { kind: "default" },
          model: { kind: "preset", id: "sonnet" },
          mode: { kind: "default" },
          command: fakeClaudePath,
        },
      }));
    } finally {
      if (inheritedEntrypoint === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
      else process.env.CLAUDE_CODE_ENTRYPOINT = inheritedEntrypoint;
    }
    await once(result.process, "exit");

    const capture = JSON.parse(readFileSync(capturePath, "utf8")) as {
      argv: string[];
      stdin: string;
      entrypoint?: string;
      autoMemory?: string;
      timeout?: boolean;
    };
    assert.equal(capture.timeout, undefined);
    assert.equal(capture.entrypoint, "raft", "the session is labelled raft, overriding an inherited sdk-cli");
    assert.equal(capture.autoMemory, "1", "Claude Code auto memory is off; the workspace MEMORY.md is the only one");
    assert.equal(capture.argv[capture.argv.indexOf("--input-format") + 1], "stream-json");
    assert.equal(capture.argv[capture.argv.indexOf("--output-format") + 1], "stream-json");
    assert.equal(capture.argv[capture.argv.indexOf("--model") + 1], "sonnet");
    assert.equal(capture.argv.includes("-p"), false);

    const stdinMessage = JSON.parse(capture.stdin.trim());
    assert.equal(stdinMessage.type, "user");
    assert.deepEqual(stdinMessage.message.content, [{ type: "text", text: "hello" }]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("claude driver launches a Worker with Claude Code's silent-turn reminder off and leaves an agent's own launch as it was", async () => {
  // #raft-airwing-1:#35: "The user hasn't heard from you in a while" has no audience inside a Worker.
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-worker-reminder-"));
  const fakeClaudePath = path.join(tmp, "fake-claude.mjs");
  const inherited = process.env.CLAUDE_CODE_SILENT_TURN_REMINDER;
  delete process.env.CLAUDE_CODE_SILENT_TURN_REMINDER;
  try {
    writeFileSync(
      fakeClaudePath,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.stdin.on("data", () => {
  writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({ reminder: process.env.CLAUDE_CODE_SILENT_TURN_REMINDER ?? null }));
  process.exit(0);
});
`,
      { mode: 0o755 },
    );
    const launchAndCapture = async (name: string, worker: SpawnContext["worker"]) => {
      const workDir = path.join(tmp, name);
      mkdirSync(workDir);
      const capturePath = path.join(tmp, `${name}.json`);
      const ctx = makeSpawnContext(workDir, {
        runtimeConfig: {
          version: 1,
          runtime: "claude",
          provider: { kind: "default" },
          model: { kind: "preset", id: "sonnet" },
          mode: { kind: "default" },
          command: fakeClaudePath,
          envVars: { CAPTURE_PATH: capturePath },
        },
      });
      const result = await driver.spawn(worker ? { ...ctx, worker } : ctx);
      await once(result.process, "exit");
      return (JSON.parse(readFileSync(capturePath, "utf8")) as { reminder: string | null }).reminder;
    };

    assert.equal(await launchAndCapture("agent", undefined), null, "an agent's own launch is left to Claude Code");
    assert.equal(
      await launchAndCapture("worker", { key: workerKey("agent-1", parseWorkerName("w1")!), cliStateDir: path.join(tmp, "w1-cli-state") }),
      "0",
      "a Worker's launch turns the reminder off",
    );
    process.env.CLAUDE_CODE_SILENT_TURN_REMINDER = "1";
    assert.equal(
      await launchAndCapture("worker-operator", { key: workerKey("agent-1", parseWorkerName("w2")!), cliStateDir: path.join(tmp, "w2-cli-state") }),
      "1",
      "the operator's own value is never overridden",
    );
  } finally {
    if (inherited === undefined) delete process.env.CLAUDE_CODE_SILENT_TURN_REMINDER;
    else process.env.CLAUDE_CODE_SILENT_TURN_REMINDER = inherited;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("claude driver preserves an old carrier's visible Opus 5 rejection without fallback", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-opus-5-old-carrier-"));
  const capturePath = path.join(tmp, "capture.json");
  const fakeClaudePath = path.join(tmp, "fake-claude.mjs");
  try {
    writeFileSync(
      fakeClaudePath,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.stdin.on("data", () => {
  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ argv: process.argv.slice(2) }));
  process.stderr.write("Claude Code 2.1.204 does not support model claude-opus-5; upgrade to 2.1.219 or later\\n");
  process.exit(1);
});
`,
      { mode: 0o755 },
    );

    const result = await driver.spawn(makeSpawnContext(tmp, {
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "default" },
        model: { kind: "preset", id: "claude-opus-5" },
        mode: { kind: "default" },
        command: fakeClaudePath,
      },
    }));
    let stderr = "";
    result.process.stderr?.setEncoding("utf8");
    result.process.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const [exitCode] = await once(result.process, "exit");

    const capture = JSON.parse(readFileSync(capturePath, "utf8")) as { argv: string[] };
    assert.equal(capture.argv[capture.argv.indexOf("--model") + 1], "claude-opus-5");
    assert.equal(capture.argv.includes("claude-opus-4-8"), false);
    assert.equal(exitCode, 1);
    assert.match(stderr, /2\.1\.204 does not support model claude-opus-5/);
    assert.match(stderr, /2\.1\.219 or later/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("claude launch continues without managed MCP config when discovery is forbidden", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-mcp-fail-soft-"));
  const capturePath = path.join(tmp, "capture.json");
  const fakeClaudePath = path.join(tmp, "fake-claude.mjs");
  const originalFetch = globalThis.fetch;
  const logEvents: DaemonLogEvent[] = [];
  const unsubscribe = subscribeDaemonLogs((event) => logEvents.push(event));
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      code: "capability_not_authorized",
    }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
    writeFileSync(
      fakeClaudePath,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.stdin.on("data", () => {
  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ argv: process.argv.slice(2) }));
  process.exit(0);
});
`,
      { mode: 0o755 },
    );

    const result = await driver.spawn(makeSpawnContext(tmp, {
      agentCredentialKey: "sk_agent_test",
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "default" },
        model: { kind: "preset", id: "sonnet" },
        mode: { kind: "default" },
        command: fakeClaudePath,
      },
    }));
    await once(result.process, "exit");

    const capture = JSON.parse(readFileSync(capturePath, "utf8")) as { argv: string[] };
    assert.equal(capture.argv.includes("--mcp-config"), false);
    assert.ok(logEvents.some((event) =>
      event.level === "WARN"
      && event.message.includes("Managed MCP discovery unavailable for this session")
      && event.message.includes("reason=discovery_failed,http_status=403")
      && !event.message.includes("sk_agent_test"),
    ));
  } finally {
    globalThis.fetch = originalFetch;
    unsubscribe();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// The answer tool (continuations_pilot_v0) end to end through the driver: the
// launch's managed MCP server lists answer_continuation and the runtime gets
// RAFT_CONTINUATION_TOOL only with the flag on; the tool runs this launch's
// own `raft` wrapper (here over a fake CLI that prints what it was given),
// as this agent, with RAFT_CONTINUATION_VIA=tool. Off: neither.
async function spawnWithAnswerTool(continuationTool: boolean) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-answer-tool-"));
  const capturePath = path.join(tmp, "capture.json");
  const fakeClaudePath = path.join(tmp, "fake-claude.mjs");
  const fakeCliPath = path.join(tmp, "fake-cli.mjs");
  writeFileSync(fakeCliPath, `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), agent: process.env.SLOCK_AGENT_ID, via: process.env.RAFT_CONTINUATION_VIA, tool: process.env.RAFT_CONTINUATION_TOOL }) + "\\n");\n`);
  writeFileSync(
    fakeClaudePath,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const at = argv.indexOf("--mcp-config");
process.stdin.on("data", () => {
  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ tool: process.env.RAFT_CONTINUATION_TOOL ?? null, via: process.env.RAFT_CONTINUATION_VIA ?? null, mcp: at >= 0 ? JSON.parse(readFileSync(argv[at + 1], "utf8")) : null }));
  process.exit(0);
});
`,
    { mode: 0o755 },
  );
  const result = await driver.spawn({
    ...makeSpawnContext(tmp, {
      agentCredentialKey: "sk_agent_test",
      ...(continuationTool ? { continuationTool: true } : {}),
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "default" },
        model: { kind: "preset", id: "sonnet" },
        mode: { kind: "default" },
        command: fakeClaudePath,
      },
    }),
    slockHome: path.join(tmp, "home"),
    slockCliPath: fakeCliPath,
  });
  await once(result.process, "exit");
  const capture = JSON.parse(readFileSync(capturePath, "utf8")) as {
    tool: string | null;
    via: string | null;
    mcp: { mcpServers: Record<string, { url: string }> } | null;
  };
  return { tmp, capture };
}

/** The Server's (empty) managed MCP catalog; loopback (the proxy itself) goes through. */
function mockCatalogFetch(): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return originalFetch(input, init);
    return new Response(JSON.stringify({ catalogVersion: 1, tools: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

async function withManagedMcp<T>(url: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "claude-answer-tool-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

test("continuations_pilot_v0 on: the launch lists answer_continuation, sets RAFT_CONTINUATION_TOOL, and the tool runs this launch's raft as this agent", async () => {
  const restoreFetch = mockCatalogFetch();
  const { tmp, capture } = await spawnWithAnswerTool(true);
  try {
    assert.equal(capture.tool, "answer_continuation");
    assert.equal(capture.via, null, "RAFT_CONTINUATION_VIA is only for the raft the tool runs");
    const [server] = Object.values(capture.mcp?.mcpServers ?? {});
    assert.ok(server);
    await withManagedMcp(server.url, async (client) => {
      assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["answer_continuation"]);
      const result = await client.callTool({ name: "answer_continuation", arguments: { id: "k7q2m3x9ab", choice: "a" } }) as { isError?: boolean; content: Array<{ text?: string }> };
      assert.equal(result.isError, undefined, JSON.stringify(result));
      assert.deepEqual(JSON.parse(result.content[0]!.text!), { argv: ["__continue", "k7q2m3x9ab", "a"], agent: "agent-1", via: "tool", tool: "answer_continuation" });
    });
  } finally {
    restoreFetch();
    await __resetManagedMcpRuntimeProxyForTest();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("continuations_pilot_v0 off: no tool listed and no RAFT_CONTINUATION_TOOL", async () => {
  const restoreFetch = mockCatalogFetch();
  const { tmp, capture } = await spawnWithAnswerTool(false);
  try {
    assert.equal(capture.tool, null);
    const [server] = Object.values(capture.mcp?.mcpServers ?? {});
    assert.ok(server);
    await withManagedMcp(server.url, async (client) => {
      assert.deepEqual((await client.listTools()).tools, []);
    });
  } finally {
    restoreFetch();
    await __resetManagedMcpRuntimeProxyForTest();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("claude driver blocks oversized daemon-owned startup payload before command launch", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-input-cap-"));
  const capturePath = path.join(tmp, "capture.json");
  const fakeClaudePath = path.join(tmp, "fake-claude.mjs");
  try {
    writeFileSync(
      fakeClaudePath,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(capturePath)}, "spawned");
process.exit(0);
`,
      { mode: 0o755 },
    );

    const ctx = makeSpawnContext(tmp, {
      model: "claude-fable-5",
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "default" },
        model: { kind: "custom", name: "claude-fable-5" },
        mode: { kind: "default" },
        command: fakeClaudePath,
      },
    });
    ctx.prompt = "x".repeat(3_000_000);

    await assert.rejects(
      () => driver.spawn(ctx),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.name, "ClaudeStartupPayloadTooLargeError");
        assert.match(err.message, /INPUT_TOO_LARGE/);
        assert.match(err.message, /daemon-owned startup payload/);
        assert.match(err.message, /claude-fable-5/);
        return true;
      },
    );
    assert.throws(() => readFileSync(capturePath, "utf8"), /ENOENT/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

async function spawnCustomProviderCapture(provider: Record<string, unknown>) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-command-"));
  const capturePath = path.join(tmp, "capture.json");
  const fakeClaudePath = path.join(tmp, "fake-claude.mjs");
  const previousProviderEnv = new Map<string, string | undefined>();
  try {
    for (const key of CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS) {
      previousProviderEnv.set(key, process.env[key]);
      process.env[key] = `host-${key}`;
    }
    writeFileSync(
      fakeClaudePath,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const capturePath = ${JSON.stringify(capturePath)};
const clearedKeys = ${JSON.stringify(CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS)};
process.stdin.on("data", () => {
  writeFileSync(capturePath, JSON.stringify({
    hostProviderEnvPresent: Object.fromEntries(clearedKeys.map((key) => [
      key,
      Object.prototype.hasOwnProperty.call(process.env, key) && process.env[key] === "host-" + key,
    ])),
    anthropicApiKey: process.env.ANTHROPIC_API_KEY,
    anthropicAuthToken: process.env.ANTHROPIC_AUTH_TOKEN,
    anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL,
  }));
  process.exit(0);
});
`,
      { mode: 0o755 },
    );

    const result = await driver.spawn(makeSpawnContext(tmp, {
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider,
        model: { kind: "preset", id: "sonnet" },
        mode: { kind: "default" },
        reasoningEffort: null,
        command: fakeClaudePath,
      },
    }));
    await once(result.process, "exit");

    return JSON.parse(readFileSync(capturePath, "utf8")) as {
      hostProviderEnvPresent: Record<string, boolean>;
      anthropicApiKey?: string;
      anthropicAuthToken?: string;
      anthropicBaseUrl?: string;
    };
  } finally {
    for (const key of CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS) {
      const previous = previousProviderEnv.get(key);
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("claude custom provider spawn clears inherited Claude provider env", async () => {
  const capture = await spawnCustomProviderCapture({ kind: "custom", apiUrl: "https://gateway.example.test/v1", apiKey: "sk-ant-test" });
  for (const key of CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS) {
    assert.equal(capture.hostProviderEnvPresent[key], false, `host ${key} should not reach the runtime`);
  }
  assert.equal(capture.anthropicApiKey, "sk-ant-test");
  assert.equal(capture.anthropicAuthToken, undefined);
  assert.equal(capture.anthropicBaseUrl, "https://gateway.example.test/v1");
});

test("claude custom provider with a Bearer token sends ANTHROPIC_AUTH_TOKEN and no host ANTHROPIC_API_KEY", async () => {
  const capture = await spawnCustomProviderCapture({
    kind: "custom",
    apiUrl: "https://gateway.example.test/v1",
    apiKey: "bearer-test",
    authType: "auth_token",
  });
  for (const key of CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS) {
    assert.equal(capture.hostProviderEnvPresent[key], false, `host ${key} should not reach the runtime`);
  }
  assert.equal(capture.anthropicAuthToken, "bearer-test");
  assert.equal(capture.anthropicApiKey, undefined);
  assert.equal(capture.anthropicBaseUrl, "https://gateway.example.test/v1");
});

test("claude custom provider warns once when legacy isolated config dir exists", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-command-"));
  const fakeClaudePath = path.join(tmp, "fake-claude.mjs");
  const legacyClaudeDir = path.join(tmp, LEGACY_CLAUDE_PROVIDER_CONFIG_DIR);
  const logEvents: DaemonLogEvent[] = [];
  const unsubscribe = subscribeDaemonLogs((event) => {
    logEvents.push(event);
  });
  try {
    mkdirSync(legacyClaudeDir, { recursive: true });
    writeFileSync(path.join(legacyClaudeDir, "settings.json"), "{}\n");
    writeFileSync(
      fakeClaudePath,
      `#!/usr/bin/env node
process.stdin.on("data", () => {
  process.exit(0);
});
`,
      { mode: 0o755 },
    );

    const spawnConfig = {
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "custom", apiUrl: "https://gateway.example.test/v1", apiKey: "sk-ant-test" },
        model: { kind: "preset", id: "sonnet" },
        mode: { kind: "default" },
        reasoningEffort: null,
        command: fakeClaudePath,
      },
    };
    const first = await driver.spawn(makeSpawnContext(tmp, spawnConfig));
    await once(first.process, "exit");
    const second = await driver.spawn(makeSpawnContext(tmp, spawnConfig));
    await once(second.process, "exit");

    const warnings = logEvents.filter((event) =>
      event.level === "WARN"
      && event.message.includes(`Legacy Claude custom-provider config directory ${LEGACY_CLAUDE_PROVIDER_CONFIG_DIR} is no longer used`)
    );
    assert.equal(warnings.length, 1);
  } finally {
    unsubscribe();
    rmSync(tmp, { recursive: true, force: true });
  }
});

function makeSpawnContext(workDir: string, configOverrides: Record<string, unknown> = {}): SpawnContext {
  return {
    agentId: "agent-1",
    launchId: "launch-1",
    config: {
      ...config,
      ...configOverrides,
    } as any,
    standingPrompt: "standing prompt",
    prompt: "hello",
    workingDirectory: workDir,
    slockCliPath: "/fake/slock-cli.js",
    daemonApiKey: "daemon-key",
  };
}

test("claude custom provider launch only clears inherited provider env", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-provider-"));
  try {
    const env = buildClaudeProviderIsolationEnv(makeSpawnContext(tmp, {
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "custom", apiUrl: "https://gateway.example.test/v1", apiKey: "sk-ant-test" },
        model: { kind: "preset", id: "opus" },
        mode: { kind: "default" },
        reasoningEffort: null,
        envVars: null,
      },
    }));

    assert.equal(Object.prototype.hasOwnProperty.call(env, "HOME"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(env, "USERPROFILE"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(env, "CLAUDE_CONFIG_DIR"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(env, "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"), false);
    for (const key of CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS) {
      // The provider sets ANTHROPIC_API_KEY itself, so that one is not cleared.
      if (key === "ANTHROPIC_API_KEY") continue;
      assert.equal(Object.prototype.hasOwnProperty.call(env, key), true, `${key} should be cleared`);
      assert.equal(env[key], undefined);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("claude custom provider launch preserves explicit provider env overrides", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-provider-"));
  try {
    const env = buildClaudeProviderIsolationEnv(makeSpawnContext(tmp, {
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "custom", apiUrl: "https://gateway.example.test/v1", apiKey: "sk-ant-test" },
        model: { kind: "preset", id: "opus" },
        mode: { kind: "default" },
        reasoningEffort: null,
        envVars: {
          ANTHROPIC_AUTH_TOKEN: "explicit-token",
          CLAUDE_CODE_USE_BEDROCK: "1",
          ANTHROPIC_MODEL: "explicit-model",
        },
      },
    }));

    assert.equal(Object.prototype.hasOwnProperty.call(env, "ANTHROPIC_AUTH_TOKEN"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(env, "CLAUDE_CODE_USE_BEDROCK"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(env, "ANTHROPIC_MODEL"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(env, "AWS_BEARER_TOKEN_BEDROCK"), true);
    assert.equal(env.AWS_BEARER_TOKEN_BEDROCK, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("claude default provider launch keeps host Claude account state available", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "slock-claude-provider-"));
  try {
    const env = buildClaudeProviderIsolationEnv(makeSpawnContext(tmp, {
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "default" },
        model: { kind: "preset", id: "opus" },
        mode: { kind: "default" },
        reasoningEffort: null,
        envVars: null,
      },
    }));

    assert.deepEqual(env, {});
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── task #1277, B-group: the claude launch resolves its command under the start attempt's cancel ──

import { chmodSync as chmodSyncLC, existsSync as existsSyncLC, mkdirSync as mkdirSyncLC, mkdtempSync as mkdtempSyncLC, rmSync as rmSyncLC, writeFileSync as writeFileSyncLC } from "node:fs";
import osLC from "node:os";
import pathLC from "node:path";
test("task #1277 (launch): a claude spawn with an already-cancelled launch signal creates no child; a cancel during a slow installation probe does the same", async () => {
  if (process.platform === "win32") return;
  const root = mkdtempSyncLC(pathLC.join(osLC.tmpdir(), "claude-launch-cancel-"));
  const previousPath = process.env.PATH;
  try {
    const binDir = pathLC.join(root, "bin");
    mkdirSyncLC(binDir, { recursive: true });
    const argvFile = pathLC.join(root, "argv.txt");
    // OAR's installation probe runs `claude --version` (slowly here); any other run records its argv.
    writeFileSyncLC(pathLC.join(binDir, "claude"), `#!/bin/sh\nif [ "$1" = "--version" ]; then sleep 0.4; echo '2.1.300 (Claude Code)'; exit 0; fi\nprintf '%s\\n' "$@" > '${argvFile}'\n`);
    chmodSyncLC(pathLC.join(binDir, "claude"), 0o755);
    process.env.PATH = `${binDir}${pathLC.delimiter}${previousPath ?? ""}`;
    const workDir = pathLC.join(root, "work");
    mkdirSyncLC(workDir, { recursive: true });
    const isAbort = (error: unknown) => error instanceof Error && (error as { code?: unknown }).code === "ABORT_ERR";
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(new ClaudeDriver().spawn({ ...makeSpawnContext(workDir), launchSignal: pre.signal }), isAbort);
    assert.equal(existsSyncLC(argvFile), false, "no claude child was started");
    const mid = new AbortController();
    setTimeout(() => mid.abort(), 100);
    await assert.rejects(new ClaudeDriver().spawn({ ...makeSpawnContext(workDir), launchSignal: mid.signal }), isAbort);
    assert.equal(existsSyncLC(argvFile), false, "no claude child was started after the cancel");
  } finally {
    process.env.PATH = previousPath;
    rmSyncLC(root, { recursive: true, force: true });
  }
});

test("task #25 step 2: ClaudeDriver encodes the stream-json interrupt control request", () => {
  const driver = new ClaudeDriver();
  assert.deepEqual(JSON.parse(driver.encodeInterruptRequest()), {
    type: "control_request",
    request_id: "raft-interrupt-1",
    request: { subtype: "interrupt" },
  });
  assert.equal(JSON.parse(driver.encodeInterruptRequest()).request_id, "raft-interrupt-2");
});

test("#proj-runtime:#41: claude driver stops one subagent with stop_task by its task id; its answer is not an event", () => {
  const driver = new ClaudeDriver();
  const first = JSON.parse(driver.encodeSubagentInterruptRequest("a95d2fee03aad9ac2"));
  assert.deepEqual(first, { type: "control_request", request_id: "raft-stop-task-1", request: { subtype: "stop_task", task_id: "a95d2fee03aad9ac2" } });
  assert.equal(JSON.parse(driver.encodeSubagentInterruptRequest("b")).request_id, "raft-stop-task-2", "each request has its own id");
  // As captured on 2.1.304: the success answer, and the stopped task's own end.
  assert.deepEqual(driver.parseLine(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "raft-stop-task-1", response: {} } })), []);
  const ended = driver.parseLine(JSON.stringify({ type: "system", subtype: "task_notification", task_id: "a95d2fee03aad9ac2", tool_use_id: "toolu_spawn1", status: "stopped" }));
  assert.deepEqual(ended.map((event) => [event.kind, (event as { taskStatus?: string }).taskStatus]), [["subagent_progress", "stopped"]]);
});

test("#oar-raft:#67: ClaudeDriver auto-declines MCP elicitation control_request (form and url) and ignores unrelated lines", () => {
  const driver = new ClaudeDriver();
  const formLine = JSON.stringify({
    type: "control_request",
    request_id: "req-form-1",
    request: {
      subtype: "elicitation",
      mcp_server_name: "probe",
      message: "Confirm?",
      mode: "form",
      requested_schema: { type: "object", properties: { ok: { type: "boolean" } } },
    },
  });
  const urlLine = JSON.stringify({
    type: "control_request",
    request_id: "req-url-2",
    request: {
      subtype: "elicitation",
      mcp_server_name: "probe",
      message: "Approve?",
      mode: "url",
      url: "https://example.com/a",
      elicitation_id: "u1",
    },
  });
  assert.deepEqual(JSON.parse(driver.encodeControlResponse(formLine)!), {
    type: "control_response",
    response: { subtype: "success", request_id: "req-form-1", response: { action: "decline" } },
  });
  assert.deepEqual(JSON.parse(driver.encodeControlResponse(urlLine)!), {
    type: "control_response",
    response: { subtype: "success", request_id: "req-url-2", response: { action: "decline" } },
  });
  assert.equal(driver.encodeControlResponse(JSON.stringify({ type: "control_request", request_id: "r3", request: { subtype: "can_use_tool" } })), null);
  assert.equal(driver.encodeControlResponse(JSON.stringify({ type: "control_request", request_id: "", request: { subtype: "elicitation" } })), null);
  assert.equal(driver.encodeControlResponse(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "r4" } })), null);
  assert.equal(driver.encodeControlResponse("not json with \"control_request\""), null);
  assert.equal(driver.encodeControlResponse(JSON.stringify({ type: "system", subtype: "init" })), null);
});

test("ClaudeDriver.probeAsync reports OAR's installation: a Claude Code install is available, a claude that is not Claude Code is not", async () => {
  const available = new ClaudeDriver({ readInstallation: async () => ({ kind: "available", via: "executable", command: "/usr/local/bin/claude", version: "2.1.300 (Claude Code)" }) });
  assert.deepEqual(await available.probeAsync(), { available: true, version: "2.1.300 (Claude Code)" });
  const missing = new ClaudeDriver({ readInstallation: async () => ({ kind: "not_found" }) });
  assert.deepEqual(await missing.probeAsync(), { available: false, unavailableReason: "not_installed" });
  // #oar-raft:#83: the URL handler's `claude` was a symlink to Node.
  const node = await new ClaudeDriver({
    readInstallation: async () => ({ kind: "unsupported", code: "unrecognized_executable", via: "executable", command: "/Applications/Claude Code URL Handler.app/Contents/MacOS/claude", reason: "did not identify as Claude Code" }),
  }).probeAsync();
  assert.equal(node.available, false);
  assert.equal(node.unavailableReason, "probe_failed");
  const thrown = await new ClaudeDriver({ readInstallation: async () => { throw new Error("boom"); } }).probeAsync();
  assert.equal(thrown.available, false);
  assert.equal(thrown.unavailableReason, "probe_failed");
});
