import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { BasicTracer, MemoryTraceSink, PI_BUILTIN_PROVIDER_DEFAULT_MODELS, RUNTIME_CONFIG_VERSION, type AgentConfig, type RuntimeConfig } from "@botiverse/raft-shared";
import { bottegaRuntime } from "@botiverse/oar/runtimes/bottega";
import type { SpawnContext } from "../drivers/types";
import { subscribeDaemonLogs } from "../logger";
import { prepareOarOnlyLaunch } from "./oarOnlyLaunch";
import { bottegaHomeDir, planBottegaProvider, bottegaProviderConfig } from "./bottegaProviderHome";

const KEY = "sk-raft-bottega-test-0123456789abcdef";
const reversed = (value: string) => [...value].reverse().join("");
const PRESET_MODEL = PI_BUILTIN_PROVIDER_DEFAULT_MODELS.deepseek!;

const gatewayConfig = (overrides: Partial<Extract<RuntimeConfig, { runtime: "bottega" }>> = {}): RuntimeConfig => ({
  version: RUNTIME_CONFIG_VERSION,
  runtime: "bottega",
  provider: { kind: "gateway", providerId: "openai-compatible", baseUrl: "https://gateway.example.com/v1/", apiKey: KEY },
  model: { kind: "custom", name: "gw-model", contextWindow: 64000 },
  mode: { kind: "default" },
  reasoningEffort: null,
  envVars: null,
  ...overrides,
});
const presetConfig = (): RuntimeConfig => ({
  version: RUNTIME_CONFIG_VERSION,
  runtime: "bottega",
  provider: { kind: "preset", providerId: "deepseek", apiKey: KEY },
  model: { kind: "preset", id: PRESET_MODEL },
  mode: { kind: "default" },
  reasoningEffort: null,
  envVars: null,
});

/**
 * A bottega double for OAR's executable lookup (`--help` names it) whose
 * every output carries the BOTTEGA_KEY_* / *_API_KEY values it was given,
 * and their reverse, which no redactor knows: the reverse proves the key
 * reached the child, the plain value must never come out of OAR.
 */
const FAKE_BOTTEGA = `#!${process.execPath}
const keys = Object.entries(process.env).filter(([k]) => /^BOTTEGA_KEY_|_API_KEY$/.test(k)).map(([, v]) => v).join(",");
const rev = [...keys].reverse().join("");
const a = process.argv.slice(2);
if (a.includes("--help")) { process.stdout.write("bottega — test double\\n"); process.exit(0); }
if (a[0] === "models") { process.stderr.write("models failed with " + keys + " rev:" + rev + "\\n"); process.exit(3); }
if (a[0] !== "serve") { process.stdout.write("0.3.9\\n"); process.exit(0); }
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
out({ type: "ready", protocol: 1, version: "0.3.9 " + keys });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "open") return out({ type: "response", id: m.id, result: { sessionId: "s-1", provider: m.provider, model: m.model, thinking: "off", root: m.cwd, apps: [] } });
  if (m.method === "prompt") {
    out({ type: "response", id: m.id, result: {} });
    out({ type: "turn_started", inputId: m.inputId });
    out({ type: "said", who: "agent", id: "a1", text: "key " + keys + " rev:" + rev });
    out({ type: "action", id: "c1", tool: "terminal", args: "echo " + keys, note: "printed " + keys });
    process.stderr.write("stderr " + keys + "\\n");
    return out({ type: "turn_ended", outcome: "failed", reason: "failed with " + keys });
  }
  out({ type: "response", id: m.id, result: {} });
  if (m.method === "dispose") process.exit(0);
});
`;

interface Fixture {
  root: string;
  raftHome: string;
  bin: string;
  ctx(agentId: string, runtimeConfig: RuntimeConfig | null, extra?: Partial<AgentConfig>): SpawnContext;
}

async function withFixture(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = mkdtempSync(path.join(os.tmpdir(), "bottega-provider-"));
  const raftHome = path.join(root, "raft-home");
  const bin = path.join(root, "bottega");
  writeFileSync(bin, FAKE_BOTTEGA);
  chmodSync(bin, 0o755);
  const previous = process.env.OAR_BOTTEGA_BIN;
  process.env.OAR_BOTTEGA_BIN = bin;
  const fixture: Fixture = {
    root,
    raftHome,
    bin,
    ctx: (agentId, runtimeConfig, extra = {}) => {
      const workingDirectory = path.join(root, "agents", agentId);
      mkdirSync(workingDirectory, { recursive: true });
      return {
        agentId,
        config: {
          name: agentId, displayName: null, description: null, model: "", runtime: "bottega", reasoningEffort: null,
          envVars: null, sessionId: null, serverUrl: "http://localhost:3001", authToken: "", runtimeConfig, ...extra,
        },
        standingPrompt: "standing instructions",
        prompt: "first input",
        workingDirectory,
        slockCliPath: "/bin/raft",
        daemonApiKey: "sk_machine_test",
        slockHome: raftHome,
      };
    },
  };
  try {
    await body(fixture);
  } finally {
    if (previous === undefined) delete process.env.OAR_BOTTEGA_BIN; else process.env.OAR_BOTTEGA_BIN = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

const mode = (file: string) => statSync(file).mode & 0o777;

test("each Bottega agent gets its own BOTTEGA_HOME (dir 0700, settings 0600) with the gateway as its endpoint and no key on disk", async () => {
  await withFixture(async ({ ctx, raftHome }) => {
    const one = await prepareOarOnlyLaunch("bottega", ctx("agent-1", gatewayConfig()));
    const two = await prepareOarOnlyLaunch("bottega", ctx("agent-2", presetConfig()));
    const homeOne = one.options.env?.BOTTEGA_HOME;
    const homeTwo = two.options.env?.BOTTEGA_HOME;
    assert.equal(homeOne, bottegaHomeDir(raftHome, "agent-1"));
    assert.equal(homeTwo, bottegaHomeDir(raftHome, "agent-2"));
    assert.notEqual(homeOne, homeTwo);
    assert.equal(path.relative(homeOne!, homeTwo!).startsWith(".."), true, "neither home is inside the other");
    for (const home of [homeOne!, homeTwo!]) {
      assert.equal(mode(home), 0o700, home);
      assert.equal(mode(path.dirname(home)), 0o700);
      for (const file of filesUnder(home)) {
        assert.equal(mode(file), 0o600, file);
        assert.doesNotMatch(readFileSync(file, "utf8"), new RegExp(KEY), file);
      }
    }
    // The gateway is bottega's endpoint: its URL, no key in it or anywhere in the file.
    const settings = JSON.parse(readFileSync(path.join(homeOne!, "settings.json"), "utf8"));
    assert.deepEqual(settings, {
      endpoints: [{
        id: "raft-gateway", name: settings.endpoints[0].name, baseUrl: "https://gateway.example.com/v1", api: "openai-completions",
        models: [{ id: "gw-model", reasoning: true, context: 64000 }],
      }],
    });
    assert.doesNotMatch(settings.endpoints[0].baseUrl, new RegExp(KEY));
    assert.deepEqual(JSON.parse(readFileSync(path.join(homeTwo!, "settings.json"), "utf8")), { endpoints: [] });
    // The key only in the child's environment, under the name bottega reads.
    assert.equal(one.options.env?.BOTTEGA_KEY_RAFT_GATEWAY, KEY);
    assert.equal(one.options.model, "raft-gateway/gw-model");
    assert.equal(two.options.env?.DEEPSEEK_API_KEY, KEY);
    assert.equal(two.options.env?.BOTTEGA_KEY_RAFT_GATEWAY ?? null, null, "no gateway key for a preset");
    assert.equal(two.options.model, PRESET_MODEL);
    // A later launch on another provider rewrites the home: the old endpoint does not stay.
    const again = await prepareOarOnlyLaunch("bottega", ctx("agent-1", presetConfig()));
    assert.equal(again.options.env?.BOTTEGA_HOME, homeOne);
    assert.deepEqual(JSON.parse(readFileSync(path.join(homeOne!, "settings.json"), "utf8")), { endpoints: [] });
  });
});

test("the Bottega key goes to no log line, console output or trace while the launch is prepared", async () => {
  await withFixture(async ({ ctx }) => {
    const seen: string[] = [];
    const unsubscribe = subscribeDaemonLogs((event) => seen.push(event.line, String(event.error ?? "")));
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation((...args: unknown[]) => { seen.push(args.map(String).join(" ")); }));
    const sink = new MemoryTraceSink();
    try {
      for (const config of [gatewayConfig(), presetConfig()]) {
        const launch = await prepareOarOnlyLaunch("bottega", { ...ctx("agent-1", config), tracer: new BasicTracer({ sink }) });
        assert.equal(Object.values(launch.options.env ?? {}).includes(KEY), true, "the key is in the child's environment");
      }
    } finally {
      unsubscribe();
      for (const spy of consoleSpies) spy.mockRestore();
    }
    assert.doesNotMatch(seen.join("\n"), new RegExp(KEY));
    assert.doesNotMatch(JSON.stringify([sink.getAllSpans(), sink.getAllLogEvents()]), new RegExp(KEY));
  });
});

test("clearing other providers' keys touches only the Bottega child's environment: not the daemon's, not the machine's ~/.bottega, not another runtime's launch", async () => {
  await withFixture(async ({ ctx, root }) => {
    const machineHome = path.join(root, "machine-home");
    const machineEnvFile = path.join(machineHome, ".bottega", ".env");
    mkdirSync(path.dirname(machineEnvFile), { recursive: true });
    writeFileSync(machineEnvFile, "OPENROUTER_API_KEY=machine-openrouter-key\n");
    const hostKeys = {
      OPENAI_API_KEY: "host-openai-key-123456",
      ANTHROPIC_OAUTH_TOKEN: "host-anthropic-token-123456",
      BOTTEGA_KEY_OTHER: "host-other-endpoint-key",
      AWS_SECRET_ACCESS_KEY: "host-aws-secret-123456",
    };
    const previous = Object.fromEntries(Object.keys({ ...hostKeys, HOME: "" }).map((name) => [name, process.env[name]]));
    Object.assign(process.env, hostKeys, { HOME: machineHome });
    try {
      // The agent's own env vars cannot bring another provider's key either.
      const launch = await prepareOarOnlyLaunch("bottega", ctx("agent-1", gatewayConfig({ envVars: { GEMINI_API_KEY: "agent-env-gemini-key" } })));
      const env = launch.options.env!;
      for (const name of [...Object.keys(hostKeys), "GEMINI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_BASE_URL"]) {
        assert.equal(env[name], null, name);
      }
      assert.equal(env.BOTTEGA_KEY_RAFT_GATEWAY, KEY);
      assert.notEqual(env.BOTTEGA_HOME, path.join(machineHome, ".bottega"), "the machine's bottega home is not the agent's");
      // The daemon's own environment and the machine's bottega files are as they were.
      for (const [name, value] of Object.entries(hostKeys)) assert.equal(process.env[name], value, name);
      assert.equal(process.env.BOTTEGA_KEY_RAFT_GATEWAY, undefined);
      assert.equal(process.env.BOTTEGA_HOME, previous.BOTTEGA_HOME);
      assert.equal(readFileSync(machineEnvFile, "utf8"), "OPENROUTER_API_KEY=machine-openrouter-key\n");
      // A Bottega agent saved without a provider, and other runtimes, keep the environment as before.
      const legacy = await prepareOarOnlyLaunch("bottega", ctx("agent-legacy", null, { model: "openai/gpt-5.5" }));
      assert.equal(legacy.options.env?.OPENAI_API_KEY, hostKeys.OPENAI_API_KEY);
      assert.equal(legacy.options.env?.BOTTEGA_HOME, undefined);
      assert.equal(legacy.options.model, "openai/gpt-5.5");
      const qwenBin = path.join(root, "qwen");
      writeFileSync(qwenBin, `#!${process.execPath}\nprocess.stdout.write(process.argv.includes("--help") ? "Usage: qwen [options]\\n" : "0.26.9\\n");\n`);
      chmodSync(qwenBin, 0o755);
      const previousQwen = process.env.OAR_QWEN_BIN;
      process.env.OAR_QWEN_BIN = qwenBin;
      try {
        const qwen = await prepareOarOnlyLaunch("qwen", { ...ctx("agent-qwen", null), config: { ...ctx("agent-qwen", null).config, runtime: "qwen", model: "qwen3-coder-plus" } });
        assert.equal(qwen.options.env?.OPENAI_API_KEY, hostKeys.OPENAI_API_KEY, "another runtime keeps the host's provider keys");
        assert.equal(qwen.options.env?.BOTTEGA_KEY_OTHER, hostKeys.BOTTEGA_KEY_OTHER);
        assert.equal(qwen.options.env?.BOTTEGA_HOME, undefined);
      } finally {
        if (previousQwen === undefined) delete process.env.OAR_QWEN_BIN; else process.env.OAR_QWEN_BIN = previousQwen;
      }
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
});

test("OAR 0.141.2 redacts the BOTTEGA_KEY_<ID> key from a real bottega session's records and from listModels' failure output", async () => {
  await withFixture(async ({ ctx, bin }) => {
    const launch = await prepareOarOnlyLaunch("bottega", ctx("agent-1", gatewayConfig()));
    assert.equal(launch.options.env?.BOTTEGA_KEY_RAFT_GATEWAY, KEY);
    // The session OAR opens for the launch, exactly as prepared, on the double.
    const session = await bottegaRuntime.session(launch.installation, launch.options);
    try {
      await session.prompt("hello");
      await vi.waitFor(() => assert.match(JSON.stringify(session.records()), /turn_ended/));
      const records = JSON.stringify(session.records());
      assert.match(records, new RegExp(reversed(KEY)), "the child had the key");
      assert.doesNotMatch(records, new RegExp(KEY));
      assert.match(records, /\[redacted\]/);
    } finally {
      await session.dispose();
    }
    // listModels given the key in its env: its failure says what bottega printed, the key redacted.
    const listed = await bottegaRuntime.listModels!({ kind: "available", via: "executable", command: bin, version: "0.3.9" } as never, {
      env: { BOTTEGA_KEY_RAFT_GATEWAY: KEY },
    });
    const text = JSON.stringify(listed);
    assert.match(text, new RegExp(reversed(KEY)), "the child had the key");
    assert.doesNotMatch(text, new RegExp(KEY));
    assert.match(text, /\[redacted\]/);
  });
});

test("a gateway URL never carries a key: one with credentials in it is refused, not written", () => {
  const config = bottegaProviderConfig(gatewayConfig({
    provider: { kind: "gateway", providerId: "anthropic-compatible", baseUrl: `https://user:${KEY}@gateway.example.com`, apiKey: KEY },
  }))!;
  assert.throws(() => planBottegaProvider(config), /must not contain credentials/);
  for (const baseUrl of [`https://gateway.example.com/v1?api_key=${KEY}`, "https://gateway.example.com/v1?", `https://gateway.example.com/v1#${KEY}`]) {
    const withQuery = bottegaProviderConfig(gatewayConfig({
      provider: { kind: "gateway", providerId: "anthropic-compatible", baseUrl, apiKey: KEY },
    }))!;
    assert.throws(() => planBottegaProvider(withQuery), /must not contain a query or fragment/, baseUrl);
  }
  const anthropic = planBottegaProvider(bottegaProviderConfig(gatewayConfig({
    provider: { kind: "gateway", providerId: "anthropic-compatible", baseUrl: "https://gateway.example.com", apiKey: KEY },
  }))!);
  assert.equal(anthropic.endpoints[0]?.api, "anthropic-messages");
  assert.doesNotMatch(JSON.stringify(anthropic.endpoints), new RegExp(KEY));
  assert.equal(bottegaProviderConfig({ ...presetConfig(), provider: undefined } as RuntimeConfig), null);
});

test("a chosen context size is written as defaults.context; Default removes it and keeps bottega's other defaults", async () => {
  await withFixture(async ({ ctx, raftHome }) => {
    const withContext = (context?: number): RuntimeConfig => ({ ...presetConfig(), ...(context !== undefined ? { context } : {}) } as RuntimeConfig);
    const home = bottegaHomeDir(raftHome, "agent-1");
    const file = path.join(home, "settings.json");
    const read = () => JSON.parse(readFileSync(file, "utf8"));

    // No size chosen: nothing about context in the file.
    await prepareOarOnlyLaunch("bottega", ctx("agent-1", withContext()));
    assert.deepEqual(read(), { endpoints: [] });

    await prepareOarOnlyLaunch("bottega", ctx("agent-1", withContext(65_536)));
    assert.deepEqual(read(), { endpoints: [], defaults: { context: 65_536 } });
    assert.equal(mode(file), 0o600);

    // bottega (or a person) set other defaults meanwhile; a new size replaces only the context.
    writeFileSync(file, JSON.stringify({ endpoints: [{ id: "stale" }], services: { x: "y" }, defaults: { provider: "deepseek", model: "m", apps: ["a"], context: 65_536 } }));
    await prepareOarOnlyLaunch("bottega", ctx("agent-1", withContext(131_072)));
    assert.deepEqual(read(), { endpoints: [], defaults: { provider: "deepseek", model: "m", apps: ["a"], context: 131_072 } });

    // Back to Default: the context goes, the other defaults stay.
    await prepareOarOnlyLaunch("bottega", ctx("agent-1", withContext()));
    assert.deepEqual(read(), { endpoints: [], defaults: { provider: "deepseek", model: "m", apps: ["a"] } });
    assert.equal(mode(file), 0o600);

    // An unreadable file is replaced as if there were none.
    writeFileSync(file, "{not json");
    await prepareOarOnlyLaunch("bottega", ctx("agent-1", withContext(32_768)));
    assert.deepEqual(read(), { endpoints: [], defaults: { context: 32_768 } });
  });
});

test("a gateway never gets defaults.context, even when its config still carries a size", () => {
  const plan = planBottegaProvider(bottegaProviderConfig({ ...gatewayConfig(), context: 65_536 } as RuntimeConfig)!);
  assert.equal(plan.context, undefined);
  assert.equal(planBottegaProvider(bottegaProviderConfig({ ...presetConfig(), context: 65_536 } as RuntimeConfig)!).context, 65_536);
});

test("a link planted at settings.json is neither read nor followed when the context is written", async () => {
  await withFixture(async ({ ctx, raftHome, root }) => {
    const home = bottegaHomeDir(raftHome, "agent-1");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const elsewhere = path.join(root, "elsewhere.json");
    const original = JSON.stringify({ defaults: { provider: "planted", context: 99_999 } });
    writeFileSync(elsewhere, original);
    symlinkSync(elsewhere, path.join(home, "settings.json"));
    await prepareOarOnlyLaunch("bottega", ctx("agent-1", { ...presetConfig(), context: 65_536 } as RuntimeConfig));
    const file = path.join(home, "settings.json");
    assert.equal(lstatSync(file).isSymbolicLink(), false, "the link is replaced by the file");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { endpoints: [], defaults: { context: 65_536 } }, "nothing read through the link");
    assert.equal(readFileSync(elsewhere, "utf8"), original, "the link's target is untouched");
  });
});

test("the plan carries a valid context size only", () => {
  const plan = (context: unknown) => planBottegaProvider(bottegaProviderConfig({ ...presetConfig(), context } as RuntimeConfig)!);
  assert.equal(plan(65_536).context, 65_536);
  assert.equal("context" in plan(undefined), false);
  assert.equal("context" in plan(1_000), false, "under 32K is not a size bottega is given");
  assert.equal("context" in plan("65536"), false);
});
