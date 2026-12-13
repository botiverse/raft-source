/**
 * RFC 060 OAR host, per start: the agent:start config carries
 * `runtimeHost: "oar"` only when the connected daemon advertised
 * `runtime-host:oar` AND the Server's flag for the agent's runtime
 * (`agent_runtime_oar_<runtime>`) evaluates on (an OAR-only runtime asks for it whatever its flag). An older
 * Computer that never advertised the capability keeps its drivers whatever
 * the flag says; there is no version comparison. Codex has no flag: it
 * needs `runtime-host:oar:codex`. Real DB rows and the real
 * flag evaluation; only the machine socket is stubbed.
 */
import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";

import { DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CLAUDE, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK_WIN32, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_KIMI, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE_WIN32, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI, type ServerToMachineMessage } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { agents, machines, serverMembers, servers, users } from "../db/schema";
import { AgentOrchestrator } from "./agentOrchestrator";
import {
  computerSupportsRuntimeForServer,
  effectiveMachineRuntimesForServer,
  isCursorOarAvailableForComputer,
} from "./machineRuntimeAvailability";
import { computerRuntimeFailures, machineSupportsRuntime } from "../routes/agentMigrationStart";
import {
  AGENT_RUNTIME_OAR_DISABLED_ENV,
  AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS,
  GROK_WINDOWS_OAR_FEATURE_FLAG_KEY,
  OPENCODE_WINDOWS_OAR_FEATURE_FLAG_KEY,
  agentRuntimeOarFeatureFlagKey,
  createFeatureFlag,
  updateFeatureFlag,
} from "./featureFlagService";

const GROK_OAR_FLAG = AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.grok;

afterEach(async () => {
  await closeTestDatabase();
});

class CapturingOrchestrator extends AgentOrchestrator {
  readonly starts: Array<Extract<ServerToMachineMessage, { type: "agent:start" }>> = [];

  protected override async sendToMachine(_machineId: string, msg: ServerToMachineMessage): Promise<boolean> {
    if (msg.type === "agent:start") this.starts.push(msg);
    return true;
  }
}

async function seed(slug: string, runtime: string) {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `${slug}@example.com`,
    name: `OAR Owner ${slug}`,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({ name: "OAR", slug, ownerId: owner!.id }).returning();
  await db.insert(serverMembers).values({ serverId: server!.id, userId: owner!.id, role: "owner" });
  const [machine] = await db.insert(machines).values({
    serverId: server!.id,
    userId: owner!.id,
    name: "oar-mac",
    apiKeyHash: `hash-${slug}`,
  }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server!.id,
    name: "oar-agent",
    status: "inactive",
    runtime,
    model: runtime === "grok" ? "grok-4.5" : runtime === "builtin" ? "deepseek/deepseek-chat" : "sonnet",
    ...(runtime === "builtin" ? {
      runtimeConfig: {
        version: 1,
        runtime: "builtin",
        hostUserState: "forbidden",
        provider: { kind: "preset", providerId: "deepseek", apiKey: "sk-test" },
        model: { kind: "custom", name: "deepseek/deepseek-chat" },
        mode: { kind: "default" },
      },
    } : {}),
    executionMode: "byoc",
    machineId: machine!.id,
  }).returning();
  return { server: server!, machine: machine!, agent: agent! };
}

function bindMachine(orchestrator: AgentOrchestrator, machineId: string, serverId: string, capabilities: string[], version: string): void {
  (orchestrator as any).machineConnections.set(machineId, {
    ws: {},
    machineId,
    serverId,
    principalKind: "computer",
    connectionEpochId: `epoch-${machineId}`,
    heartbeatTimer: null,
    runtimeAccountUsageTimer: null,
    lastPong: Date.now(),
    lastIngressAt: Date.now(),
    daemonVersion: version,
    capabilities: new Set<string>(capabilities),
    runtimes: ["grok", "claude"],
    migrationTransport: null,
    shutdownIntent: null,
    computerVersion: version,
  });
}

async function startConfig(slug: string, options: { capabilities?: string[]; runtime?: string; version?: string } = {}) {
  const { server, machine, agent } = await seed(slug, options.runtime ?? "grok");
  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, machine.id, server.id, options.capabilities ?? [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK], options.version ?? "1.0.53");
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    assert.equal(orchestrator.starts.length, 1);
    return orchestrator.starts[0]!.config;
  } finally {
    await orchestrator.shutdown();
  }
}

test("OAR host: no flag row means the start keeps the daemon's driver", async ({ db: _db }) => {
  assert.equal((await startConfig("oar-missing")).runtimeHost, undefined);
});

test("OAR host: a flag that evaluates off keeps the driver", async ({ db: _db }) => {
  await createFeatureFlag({ key: GROK_OAR_FLAG, randomizationUnit: "server", defaultEnabled: false });
  assert.equal((await startConfig("oar-off")).runtimeHost, undefined);
});

test("OAR host: the flag on and a daemon that advertised runtime-host:oar asks for the OAR host", async ({ db: _db }) => {
  await createFeatureFlag({ key: GROK_OAR_FLAG, randomizationUnit: "server", defaultEnabled: true });
  assert.equal((await startConfig("oar-on")).runtimeHost, "oar");
});

test("OAR host: an old Computer that never advertised runtime-host:oar keeps its driver with the flag on", async ({ db: _db }) => {
  await createFeatureFlag({ key: GROK_OAR_FLAG, randomizationUnit: "server", defaultEnabled: true });
  // Any version, older or newer: only the capability counts.
  assert.equal((await startConfig("oar-old-computer", { capabilities: [], version: "1.0.40" })).runtimeHost, undefined);
  assert.equal((await startConfig("oar-new-version-no-cap", { capabilities: [], version: "9.9.9" })).runtimeHost, undefined);
});

test("OAR host: the server kill switch overrides an enabled flag", async ({ db: _db }) => {
  await createFeatureFlag({ key: GROK_OAR_FLAG, randomizationUnit: "server", defaultEnabled: true });
  const previous = process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
  process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = "1";
  try {
    assert.equal((await startConfig("oar-killed")).runtimeHost, undefined);
  } finally {
    if (previous === undefined) delete process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
    else process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = previous;
  }
});

test("OAR host: the grok flag moves only grok agents; a runtime the OAR host does not run has no flag", async ({ db: _db }) => {
  await createFeatureFlag({ key: GROK_OAR_FLAG, randomizationUnit: "server", defaultEnabled: true });
  assert.equal((await startConfig("oar-claude", { runtime: "claude" })).runtimeHost, undefined);
  assert.equal(agentRuntimeOarFeatureFlagKey("grok"), "agent_runtime_oar_grok");
  assert.equal(agentRuntimeOarFeatureFlagKey("gemini"), null);
  assert.equal(agentRuntimeOarFeatureFlagKey("__proto__"), null);
  assert.equal(agentRuntimeOarFeatureFlagKey(undefined), null);
});

test("OAR host: Codex runs on the OAR host with no flag row wherever the Computer can host it; other runtimes do not follow", async ({ db: _db }) => {
  const ready = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX];
  assert.equal(agentRuntimeOarFeatureFlagKey("codex"), null, "Codex has no OAR host flag (retired, #raft-architecture:#32)");
  assert.equal((await startConfig("oar-codex-on", { runtime: "codex", capabilities: ready })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-codex-flag-grok", { capabilities: ready })).runtimeHost, undefined);
});

test("OAR host: a Computer with runtime-host:oar but not runtime-host:oar:codex keeps the Codex driver", async ({ db: _db }) => {
  // Computers up to 1.0.64 have an unfinished Codex launch behind runtime-host:oar.
  assert.equal((await startConfig("oar-codex-old-computer", { runtime: "codex" })).runtimeHost, undefined);
});

test("OAR host: Antigravity runs on the OAR host with no flag row wherever the daemon advertised runtime-host:oar (#oar-raft:#46)", async ({ db: _db }) => {
  assert.equal(agentRuntimeOarFeatureFlagKey("antigravity"), null, "Antigravity has no OAR host flag (retired, #oar-raft:#46)");
  assert.equal((await startConfig("oar-antigravity-on", { runtime: "antigravity" })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-antigravity-no-host", { runtime: "antigravity", capabilities: [] })).runtimeHost, undefined);
  assert.equal((await startConfig("oar-antigravity-other-grok", { runtime: "grok" })).runtimeHost, undefined);
});

test("OAR host: a Computer with only runtime-host:oar:codex keeps its drivers", async ({ db: _db }) => {
  assert.equal((await startConfig("oar-codex-lone-cap", { runtime: "codex", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX] })).runtimeHost, undefined);
});

test("OAR host: the server kill switch keeps Codex, Antigravity and OpenCode on their drivers", async ({ db: _db }) => {
  const previous = process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
  process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = "1";
  try {
    const ready = [
      DAEMON_CAPABILITY_RUNTIME_HOST_OAR,
      DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX,
      DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE,
    ];
    assert.equal((await startConfig("oar-codex-killed", { runtime: "codex", capabilities: ready })).runtimeHost, undefined);
    assert.equal((await startConfig("oar-antigravity-killed", { runtime: "antigravity", capabilities: ready })).runtimeHost, undefined);
    assert.equal((await startConfig("oar-opencode-killed", { runtime: "opencode", capabilities: ready })).runtimeHost, undefined);
  } finally {
    if (previous === undefined) delete process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
    else process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = previous;
  }
});

test("OAR host: an OAR-only runtime (Qwen Code) always asks for the OAR host from a capable daemon, with no flag", async ({ db: _db }) => {
  // No server flag (xxchan, #proj-runtime:a5762001); an agent on it has nowhere else to run.
  assert.equal((await startConfig("oar-qwen-no-flag", { runtime: "qwen" })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-qwen-no-cap", { runtime: "qwen", capabilities: [] })).runtimeHost, undefined);
  assert.equal(agentRuntimeOarFeatureFlagKey("qwen"), null);
  assert.equal(agentRuntimeOarFeatureFlagKey("qoder"), null);
  assert.equal((await startConfig("oar-dsh-no-flag", { runtime: "dsh" })).runtimeHost, "oar");
  assert.equal(agentRuntimeOarFeatureFlagKey("dsh"), null);
  // Bottega and Muse Code flags admit them at create/switch only; an agent on them runs on the OAR host (their only host) with the flag off too.
  assert.equal(agentRuntimeOarFeatureFlagKey("bottega"), "agent_runtime_oar_bottega");
  assert.equal((await startConfig("oar-bottega-flag-off", { runtime: "bottega" })).runtimeHost, "oar");
  assert.equal(agentRuntimeOarFeatureFlagKey("muse"), "agent_runtime_oar_muse");
  assert.equal((await startConfig("oar-muse-flag-off", { runtime: "muse" })).runtimeHost, "oar");
});

test("OAR host: a Computer with runtime-host:oar but not runtime-host:oar:grok keeps the Grok driver with the flag on (#oar-raft:#4)", async ({ db: _db }) => {
  await createFeatureFlag({ key: GROK_OAR_FLAG, randomizationUnit: "server", defaultEnabled: true });
  assert.equal((await startConfig("oar-grok-no-grok-cap", { capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR] })).runtimeHost, undefined, "1.0.56-1.0.67 advertise only runtime-host:oar");
  assert.equal((await startConfig("oar-grok-cap", { capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK] })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-grok-lone-cap", { capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK] })).runtimeHost, undefined, "the Grok capability alone is not the OAR host");
});

test("OAR host: Windows Grok uses runtime-host:oar:grok:win32 gated behind agent_runtime_oar_grok_windows and falls back when turned off (#proj-raft-computer:#152)", async ({ db: _db }) => {
  const winReady = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK_WIN32];
  // Even if Linux/macOS agent_runtime_oar_grok is on, Windows stays off until agent_runtime_oar_grok_windows is enabled.
  await createFeatureFlag({ key: GROK_OAR_FLAG, randomizationUnit: "server", defaultEnabled: true });
  assert.equal((await startConfig("oar-grok-win-no-flag", { runtime: "grok", capabilities: winReady })).runtimeHost, undefined, "default off on Windows");
  await createFeatureFlag({ key: GROK_WINDOWS_OAR_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  assert.equal((await startConfig("oar-grok-win-on", { runtime: "grok", capabilities: winReady })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-grok-win-lone-cap", { runtime: "grok", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK_WIN32] })).runtimeHost, undefined, "needs runtime-host:oar too");
  assert.equal((await startConfig("oar-grok-win-no-cap", { runtime: "grok", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR] })).runtimeHost, undefined, "older Windows Computer keeps legacy driver");
  // Turning the flag back off routes the next start back to the legacy Grok driver.
  await updateFeatureFlag(GROK_WINDOWS_OAR_FEATURE_FLAG_KEY, { defaultEnabled: false });
  assert.equal((await startConfig("oar-grok-win-rollback", { runtime: "grok", capabilities: winReady })).runtimeHost, undefined, "flag off routes next start back to legacy");
  await updateFeatureFlag(GROK_WINDOWS_OAR_FEATURE_FLAG_KEY, { defaultEnabled: true });
  const previous = process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
  process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = "1";
  try {
    assert.equal((await startConfig("oar-grok-win-killed", { runtime: "grok", capabilities: winReady })).runtimeHost, undefined, "server kill switch overrides Windows Grok flag");
  } finally {
    if (previous === undefined) delete process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
    else process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = previous;
  }
});

test("OAR host: Cursor needs agent_runtime_oar_cursor on and a Computer with runtime-host:oar:cursor (#oar-raft:#10)", async ({ db: _db }) => {
  const cursorReady = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR];
  assert.equal(agentRuntimeOarFeatureFlagKey("cursor"), "agent_runtime_oar_cursor");
  // Flag x capability: only both together ask for the OAR host.
  assert.equal((await startConfig("oar-cursor-no-flag", { runtime: "cursor", capabilities: cursorReady })).runtimeHost, undefined, "default off: no flag row");
  await createFeatureFlag({ key: AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.cursor, randomizationUnit: "server", defaultEnabled: true });
  assert.equal((await startConfig("oar-cursor-on", { runtime: "cursor", capabilities: cursorReady })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-cursor-no-cursor-cap", { runtime: "cursor", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR] })).runtimeHost, undefined, "a Computer without the SDK (macOS, Windows, SEA) keeps the driver");
  assert.equal((await startConfig("oar-cursor-lone-cap", { runtime: "cursor", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR] })).runtimeHost, undefined, "the Cursor capability alone is not the OAR host");
  // The Cursor flag moves no other runtime.
  assert.equal((await startConfig("oar-cursor-flag-grok", { capabilities: [...cursorReady, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK] })).runtimeHost, undefined);
});

test("OAR host: OpenCode runs on the OAR host with no flag row wherever the daemon advertised runtime-host:oar:opencode (#oar-raft:#46)", async ({ db: _db }) => {
  const opencodeReady = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE];
  assert.equal(agentRuntimeOarFeatureFlagKey("opencode"), null, "OpenCode has no OAR host flag (retired, #oar-raft:#46)");
  assert.equal((await startConfig("oar-opencode-on", { runtime: "opencode", capabilities: opencodeReady })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-opencode-no-cap", { runtime: "opencode", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR] })).runtimeHost, undefined, "an older Computer (or Windows) keeps the legacy driver");
  assert.equal((await startConfig("oar-opencode-lone-cap", { runtime: "opencode", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE] })).runtimeHost, undefined, "the OpenCode capability alone is not the OAR host");
  assert.equal((await startConfig("oar-opencode-other-grok", { capabilities: [...opencodeReady, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK] })).runtimeHost, undefined);
});

test("OAR host: Windows OpenCode uses runtime-host:oar:opencode:win32 gated behind agent_runtime_oar_opencode_windows (#oar-raft:#64)", async ({ db: _db }) => {
  const winReady = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE_WIN32];
  assert.equal((await startConfig("oar-opencode-win-no-flag", { runtime: "opencode", capabilities: winReady })).runtimeHost, undefined, "default off on Windows");
  await createFeatureFlag({ key: OPENCODE_WINDOWS_OAR_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  assert.equal((await startConfig("oar-opencode-win-on", { runtime: "opencode", capabilities: winReady })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-opencode-win-lone-cap", { runtime: "opencode", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE_WIN32] })).runtimeHost, undefined, "needs runtime-host:oar too");
  assert.equal((await startConfig("oar-opencode-win-no-cap", { runtime: "opencode", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR] })).runtimeHost, undefined, "older Windows Computer keeps legacy driver");
  const previous = process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
  process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = "1";
  try {
    assert.equal((await startConfig("oar-opencode-win-killed", { runtime: "opencode", capabilities: winReady })).runtimeHost, undefined, "server kill switch overrides Windows OpenCode flag");
  } finally {
    if (previous === undefined) delete process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
    else process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = previous;
  }
});

test("OAR host: Pi routes to OAR whenever a Computer advertises runtime-host:oar:pi (flag retired, #proj-runtime:#124)", async ({ db: _db }) => {
  const piReady = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI];
  assert.equal(agentRuntimeOarFeatureFlagKey("pi"), null, "agent_runtime_oar_pi flag retired");
  assert.equal(agentRuntimeOarFeatureFlagKey("builtin"), null, "builtin stays on BuiltInDriver");
  assert.equal((await startConfig("oar-pi-no-flag", { runtime: "pi", capabilities: piReady })).runtimeHost, "oar", "capability alone routes Pi to OAR");
  assert.equal((await startConfig("oar-pi-no-cap", { runtime: "pi", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR] })).runtimeHost, undefined, "older Computer without runtime-host:oar:pi keeps legacy PiDriver");
  assert.equal((await startConfig("oar-pi-lone-cap", { runtime: "pi", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI] })).runtimeHost, undefined, "the Pi capability alone is not the OAR host");
  // Built-in and deprecated pi-sdk stay on their in-process drivers.
  assert.equal((await startConfig("oar-pi-flag-builtin", { runtime: "builtin", capabilities: piReady })).runtimeHost, undefined);
  assert.equal((await startConfig("oar-pi-flag-pi-sdk", { runtime: "pi-sdk", capabilities: piReady })).runtimeHost, undefined);
});

test("OAR host: Claude needs agent_runtime_oar_claude on and a Computer with runtime-host:oar:claude (#oar-raft:#48)", async ({ db: _db }) => {
  const claudeReady = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CLAUDE];
  assert.equal(agentRuntimeOarFeatureFlagKey("claude"), "agent_runtime_oar_claude");
  assert.equal((await startConfig("oar-claude-no-flag", { runtime: "claude", capabilities: claudeReady })).runtimeHost, undefined, "default off: no flag row");
  await createFeatureFlag({ key: AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.claude, randomizationUnit: "server", defaultEnabled: true });
  assert.equal((await startConfig("oar-claude-on", { runtime: "claude", capabilities: claudeReady })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-claude-no-cap", { runtime: "claude", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR] })).runtimeHost, undefined, "older Computer keeps legacy ClaudeDriver");
  assert.equal((await startConfig("oar-claude-lone-cap", { runtime: "claude", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CLAUDE] })).runtimeHost, undefined, "the Claude capability alone is not the OAR host");
});

test("OAR host: Kimi Code (kimi-sdk) needs agent_runtime_oar_kimi on and a Computer with runtime-host:oar:kimi (#oar-raft:#66)", async ({ db: _db }) => {
  const kimiReady = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_KIMI];
  assert.equal(agentRuntimeOarFeatureFlagKey("kimi-sdk"), "agent_runtime_oar_kimi");
  assert.equal(agentRuntimeOarFeatureFlagKey("kimi"), null, "deprecated kimi CLI runtime has no OAR flag");
  assert.equal((await startConfig("oar-kimi-no-flag", { runtime: "kimi-sdk", capabilities: kimiReady })).runtimeHost, undefined, "default off: no flag row");
  await createFeatureFlag({ key: AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS["kimi-sdk"], randomizationUnit: "server", defaultEnabled: true });
  assert.equal((await startConfig("oar-kimi-on", { runtime: "kimi-sdk", capabilities: kimiReady })).runtimeHost, "oar");
  assert.equal((await startConfig("oar-kimi-no-cap", { runtime: "kimi-sdk", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR] })).runtimeHost, undefined, "unsupported target or older Computer keeps legacy KimiSdkDriver");
  assert.equal((await startConfig("oar-kimi-lone-cap", { runtime: "kimi-sdk", capabilities: [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_KIMI] })).runtimeHost, undefined, "the Kimi capability alone is not the OAR host");
  // The old Kimi CLI (`kimi`) is retired: its start is refused before any host
  // is chosen (agentOrchestrator.runtimeRetired.test.ts), so it never reaches OAR.
});

test("OAR host: the server kill switch keeps Cursor on its driver with the flag on", async ({ db: _db }) => {
  await createFeatureFlag({ key: AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.cursor, randomizationUnit: "server", defaultEnabled: true });
  const previous = process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
  process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = "1";
  try {
    const cursorReady = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR];
    assert.equal((await startConfig("oar-cursor-killed", { runtime: "cursor", capabilities: cursorReady })).runtimeHost, undefined);
  } finally {
    if (previous === undefined) delete process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
    else process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = previous;
  }
});

test("#proj-runtime:#116: Cursor OAR server availability helper covers all four flag x capability x reported cases and leaves other runtimes untouched", () => {
  const cursorReady = new Set([DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR]);
  const has = (caps: ReadonlySet<string>) => (cap: string) => caps.has(cap);

  // 1. Flag off + no cursor-agent -> unavailable
  assert.equal(isCursorOarAvailableForComputer({ cursorOarFlagEnabled: false, hasCapability: has(cursorReady) }), false);
  assert.equal(computerSupportsRuntimeForServer(["claude"], "cursor", { cursorOarAvailable: false }), false);
  assert.deepEqual(effectiveMachineRuntimesForServer(["claude"], { cursorOarAvailable: false }), ["claude"]);
  assert.equal(effectiveMachineRuntimesForServer(null, { cursorOarAvailable: false }), null);

  // 2. Flag off + cursor-agent in machine.runtimes -> available
  assert.equal(computerSupportsRuntimeForServer(["claude", "cursor"], "cursor", { cursorOarAvailable: false }), true);
  assert.deepEqual(effectiveMachineRuntimesForServer(["claude", "cursor"], { cursorOarAvailable: false }), ["claude", "cursor"]);
  assert.equal(machineSupportsRuntime(["claude", "cursor"], "cursor", { cursorOarAvailable: false }), true);

  // 3. Flag on + [runtime-host:oar, runtime-host:oar:cursor] + no cursor-agent -> available
  assert.equal(isCursorOarAvailableForComputer({ cursorOarFlagEnabled: true, hasCapability: has(cursorReady) }), true);
  assert.equal(computerSupportsRuntimeForServer(["claude"], "cursor", { cursorOarAvailable: true }), true);
  assert.equal(computerSupportsRuntimeForServer(null, "cursor", { cursorOarAvailable: true }), true);
  assert.deepEqual(effectiveMachineRuntimesForServer(["claude"], { cursorOarAvailable: true }), ["claude", "cursor"]);
  // Unreported runtimes stay `null` so setup/migration preserve "unknown" / `runtime_unconfirmed` for non-Cursor runtimes.
  assert.equal(effectiveMachineRuntimesForServer(null, { cursorOarAvailable: true }), null);
  assert.equal(machineSupportsRuntime(["claude"], "cursor", { cursorOarAvailable: true }), true);
  assert.equal(machineSupportsRuntime(null, "cursor", { cursorOarAvailable: true }), true);
  // Deduplicates when both cursor-agent and OAR capability are present.
  assert.deepEqual(effectiveMachineRuntimesForServer(["cursor", "claude"], { cursorOarAvailable: true }), ["cursor", "claude"]);

  // Migration preflight with null (unreported) runtimes + cursorOarAvailable:
  // - non-Cursor agent stays `runtime_unconfirmed` (not `runtime_missing`)
  // - Cursor agent is supported via OAR with no failure
  assert.deepEqual(
    computerRuntimeFailures({
      sourceRuntimes: null,
      targetRuntimes: null,
      runtime: "claude",
      sourceAvailability: { cursorOarAvailable: true },
      targetAvailability: { cursorOarAvailable: true },
    }),
    [
      { side: "source", reason: "runtime_unconfirmed", runtime: "claude" },
      { side: "target", reason: "runtime_unconfirmed", runtime: "claude" },
    ],
  );
  assert.deepEqual(
    computerRuntimeFailures({
      sourceRuntimes: null,
      targetRuntimes: null,
      runtime: "cursor",
      sourceAvailability: { cursorOarAvailable: true },
      targetAvailability: { cursorOarAvailable: true },
    }),
    [],
  );
  assert.deepEqual(
    computerRuntimeFailures({
      sourceRuntimes: ["claude"],
      targetRuntimes: ["claude"],
      runtime: "cursor",
      sourceAvailability: { cursorOarAvailable: false },
      targetAvailability: { cursorOarAvailable: false },
    }),
    [
      { side: "source", reason: "runtime_missing", runtime: "cursor" },
      { side: "target", reason: "runtime_missing", runtime: "cursor" },
    ],
  );

  // 4. Flag on + missing capability -> unavailable
  assert.equal(isCursorOarAvailableForComputer({ cursorOarFlagEnabled: true, hasCapability: has(new Set([DAEMON_CAPABILITY_RUNTIME_HOST_OAR])) }), false);
  assert.equal(isCursorOarAvailableForComputer({ cursorOarFlagEnabled: true, hasCapability: has(new Set([DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR])) }), false);
  assert.equal(isCursorOarAvailableForComputer({ cursorOarFlagEnabled: true, hasCapability: has(new Set()) }), false);

  // Non-Cursor runtimes are never synthesized by cursorOarAvailable.
  for (const other of ["grok", "opencode", "qwen", "codex", "claude", "pi"]) {
    assert.equal(computerSupportsRuntimeForServer(["builtin"], other, { cursorOarAvailable: true }), false, other);
    assert.equal(machineSupportsRuntime(["builtin"], other, { cursorOarAvailable: true }), false, other);
  }
});

test("#proj-runtime:#116: AgentOrchestrator.resolveEffectiveMachineRuntimes gates Cursor OAR availability on flag, capabilities, and kill switch", async ({ db: _db }) => {
  const { server, machine } = await seed("cursor-avail-orch", "cursor");
  const orchestrator = new CapturingOrchestrator();
  const cursorReady = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR];
  try {
    bindMachine(orchestrator, machine.id, server.id, cursorReady, "1.25.17");

    // 1. Flag off + no cursor-agent -> unavailable (pre-upgrade 1.25.17 Computer also carries legacyPiSdkCompat)
    assert.deepEqual(await orchestrator.resolveMachineRuntimeAvailability(server.id, machine.id), { cursorOarAvailable: false, legacyPiSdkCompat: true });
    assert.deepEqual(await orchestrator.resolveEffectiveMachineRuntimes(server.id, machine.id, ["claude"]), ["claude"]);

    // 2. Flag off + cursor-agent reported -> available
    assert.deepEqual(await orchestrator.resolveEffectiveMachineRuntimes(server.id, machine.id, ["claude", "cursor"]), ["claude", "cursor"]);

    // 3. Flag on + both capabilities + no cursor-agent -> available
    await createFeatureFlag({ key: AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.cursor, randomizationUnit: "server", defaultEnabled: true });
    assert.deepEqual(await orchestrator.resolveMachineRuntimeAvailability(server.id, machine.id), { cursorOarAvailable: true, legacyPiSdkCompat: true });
    assert.deepEqual(await orchestrator.resolveEffectiveMachineRuntimes(server.id, machine.id, ["claude"]), ["claude", "cursor"]);
    assert.equal(await orchestrator.resolveEffectiveMachineRuntimes(server.id, machine.id, null), null);
    assert.deepEqual(
      await orchestrator.resolveEffectiveMachineRuntimesForMachines(server.id, [
        { id: machine.id, runtimes: ["claude"] },
        { id: machine.id, runtimes: null },
      ]),
      [["claude", "cursor"], null],
    );

    // 4. Flag on + missing either capability -> unavailable
    bindMachine(orchestrator, machine.id, server.id, [DAEMON_CAPABILITY_RUNTIME_HOST_OAR], "1.25.17");
    assert.deepEqual(await orchestrator.resolveEffectiveMachineRuntimes(server.id, machine.id, ["claude"]), ["claude"]);
    bindMachine(orchestrator, machine.id, server.id, [DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR], "1.25.17");
    assert.deepEqual(await orchestrator.resolveEffectiveMachineRuntimes(server.id, machine.id, ["claude"]), ["claude"]);
    bindMachine(orchestrator, machine.id, server.id, [], "1.25.17");
    assert.deepEqual(await orchestrator.resolveEffectiveMachineRuntimes(server.id, machine.id, ["claude"]), ["claude"]);

    // Kill switch disables OAR availability even with flag + capabilities on.
    bindMachine(orchestrator, machine.id, server.id, cursorReady, "1.25.17");
    const previous = process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
    process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = "1";
    try {
      assert.deepEqual(await orchestrator.resolveEffectiveMachineRuntimes(server.id, machine.id, ["claude"]), ["claude"]);
    } finally {
      if (previous === undefined) delete process.env[AGENT_RUNTIME_OAR_DISABLED_ENV];
      else process.env[AGENT_RUNTIME_OAR_DISABLED_ENV] = previous;
    }
  } finally {
    await orchestrator.shutdown();
  }
});
