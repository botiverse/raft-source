/**
 * #proj-runtime:#124 Phase 1: deprecated `pi-sdk` runtime backward compatibility
 * for pre-upgrade Computers.
 *
 * - An older Computer without `DAEMON_CAPABILITY_RUNTIME_PI_SDK` still runs its
 *   `"pi"` runtime on the in-process Pi SDK driver, so the Server transparently
 *   translates `"pi-sdk"` -> `"pi"` on outgoing `agent:start` and
 *   `machine:runtime_models:detect` frames (never routing `pi-sdk` to OAR).
 * - An upgraded Computer advertising `DAEMON_CAPABILITY_RUNTIME_PI_SDK` receives
 *   `"pi-sdk"` directly on both frames.
 */
import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import type { Server as SocketServer } from "socket.io";

import {
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI,
  DAEMON_CAPABILITY_RUNTIME_PI_SDK,
  DAEMON_CAPABILITY_RUNTIME_PREFLIGHT,
  type ServerToMachineMessage,
} from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { agents, machines, serverMembers, servers, users } from "../db/schema";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { FLOOR_READY_CAPABILITIES, seedRunningConnection } from "../test/machineConnectionFixture";
import { AgentOrchestrator } from "./agentOrchestrator";
import * as channelService from "./channelService";
import { applyRuntimeModelCatalogReport } from "./machineRuntimeModelCatalogService";
import { loadComputerReadinessInputs, serverFactsForComputer } from "./runtimeReadinessService";

afterEach(async () => {
  await closeTestDatabase();
});

function fakeIo(): SocketServer {
  const operator = { in: () => operator, to: () => operator, except: () => operator, socketsJoin: () => undefined, emit: () => true };
  return { in: () => operator, to: () => operator } as unknown as SocketServer;
}

class CapturingPiSdkOrchestrator extends AgentOrchestrator {
  readonly starts: Array<Extract<ServerToMachineMessage, { type: "agent:start" }>> = [];
  readonly modelDetects: Array<Extract<ServerToMachineMessage, { type: "machine:runtime_models:detect" }>> = [];

  protected override async sendToMachine(machineId: string, msg: ServerToMachineMessage): Promise<boolean> {
    if (msg.type === "agent:start") this.starts.push(msg);
    if (msg.type === "machine:runtime_models:detect") {
      this.modelDetects.push(msg);
      queueMicrotask(() => {
        this.emit(`machine:response:${machineId}`, {
          type: "machine:runtime_models:result",
          requestId: msg.requestId,
          outcome: {
            kind: "live",
            value: {
              models: [{ id: "anthropic/claude-opus-4-6", label: "Claude Opus 4.6" }],
              default: "anthropic/claude-opus-4-6",
            },
          },
        });
      });
    }
    return true;
  }

  protected override async selectResumeInbox(agentId: string): Promise<channelService.AgentInboxChainSelection> {
    return { source: "chain", rows: await referenceAgentInboxChain(agentId) } as channelService.AgentInboxChainSelection;
  }
}

async function seedPiSdkAgent() {
  const db = getDb();
  const tag = `pisdk-${Math.random().toString(36).slice(2, 8)}`;
  const [owner] = await db.insert(users).values({ email: `${tag}@example.com`, name: tag, passwordHash: "hash", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "PiSdk", slug: tag, ownerId: owner!.id }).returning();
  await db.insert(serverMembers).values({ serverId: server!.id, userId: owner!.id, role: "owner" });
  const [machine] = await db.insert(machines).values({ serverId: server!.id, userId: owner!.id, name: "box", apiKeyHash: `hash-${tag}` }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server!.id,
    name: "legacy-pi-sdk",
    status: "inactive",
    runtime: "pi-sdk",
    model: "deepseek-chat",
    runtimeConfig: {
      version: 1,
      runtime: "pi-sdk",
      provider: { kind: "pi-builtin", providerId: "deepseek", apiKey: "sk-legacy-deepseek" },
      model: { kind: "preset", id: "deepseek-chat" },
      mode: { kind: "default" },
      reasoningEffort: "medium",
    },
    executionMode: "byoc",
    machineId: machine!.id,
    creatorType: "user",
    creatorId: owner!.id,
  }).returning();
  return { server: server!, machine: machine!, agent: agent! };
}

test("pi-sdk translates to legacy pi on the wire for pre-upgrade Computers and never routes to OAR", async ({ db: _db }) => {
  const { server, machine, agent } = await seedPiSdkAgent();
  const orchestrator = new CapturingPiSdkOrchestrator();
  orchestrator.setIO(fakeIo());
  try {
    seedRunningConnection(orchestrator, machine.id, server.id, {
      ws: { readyState: 1 },
      replicaGeneration: "gen-1",
      runtimes: ["pi", "builtin"],
      capabilities: [
        ...FLOOR_READY_CAPABILITIES,
        DAEMON_CAPABILITY_RUNTIME_HOST_OAR,
        DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI,
      ],
    });

    await orchestrator.startAgent(agent.id, { control: "human_start" });
    assert.equal(orchestrator.starts.length, 1);
    const startConfig = orchestrator.starts[0]!.config;
    assert.equal(startConfig.runtime, "pi");
    assert.equal(startConfig.runtimeConfig?.runtime, "pi");
    assert.equal(startConfig.runtimeHost, undefined);
    assert.equal(startConfig.envVars?.DEEPSEEK_API_KEY, "sk-legacy-deepseek");

    const outcome = await orchestrator.detectMachineRuntimeModels(machine.id, "pi-sdk");
    assert.equal(outcome.kind, "live");
    assert.equal(orchestrator.modelDetects.length, 1);
    assert.equal(orchestrator.modelDetects[0]!.runtime, "pi");
  } finally {
    await orchestrator.shutdown();
  }
});

test("pi-sdk dispatches natively to Computers advertising DAEMON_CAPABILITY_RUNTIME_PI_SDK", async ({ db: _db }) => {
  const { server, machine, agent } = await seedPiSdkAgent();
  const orchestrator = new CapturingPiSdkOrchestrator();
  orchestrator.setIO(fakeIo());
  try {
    seedRunningConnection(orchestrator, machine.id, server.id, {
      ws: { readyState: 1 },
      replicaGeneration: "gen-2",
      runtimes: ["pi", "pi-sdk", "builtin"],
      capabilities: [
        ...FLOOR_READY_CAPABILITIES,
        DAEMON_CAPABILITY_RUNTIME_PI_SDK,
      ],
    });

    await orchestrator.startAgent(agent.id, { control: "human_start" });
    assert.equal(orchestrator.starts.length, 1);
    const startConfig = orchestrator.starts[0]!.config;
    assert.equal(startConfig.runtime, "pi-sdk");
    assert.equal(startConfig.runtimeConfig?.runtime, "pi-sdk");
    assert.equal(startConfig.runtimeHost, undefined);

    const outcome = await orchestrator.detectMachineRuntimeModels(machine.id, "pi-sdk");
    assert.equal(outcome.kind, "live");
    assert.equal(orchestrator.modelDetects.length, 1);
    assert.equal(orchestrator.modelDetects[0]!.runtime, "pi-sdk");
  } finally {
    await orchestrator.shutdown();
  }
});

test("pi-sdk is recognized on pre-upgrade Computers for availability, readiness, and authoritative catalog clear", async ({ db: _db }) => {
  const { server, machine } = await seedPiSdkAgent();
  const db = getDb();
  const { eq } = await import("drizzle-orm");
  await db.update(machines).set({ runtimes: ["pi", "builtin"] }).where(eq(machines.id, machine.id));

  const orchestrator = new CapturingPiSdkOrchestrator();
  orchestrator.setIO(fakeIo());
  try {
    seedRunningConnection(orchestrator, machine.id, server.id, {
      ws: { readyState: 1 },
      replicaGeneration: "gen-old",
      runtimes: ["pi", "builtin"],
      capabilities: [...FLOOR_READY_CAPABILITIES, DAEMON_CAPABILITY_RUNTIME_PREFLIGHT],
    });

    const effective = await orchestrator.resolveEffectiveMachineRuntimes(server.id, machine.id, ["pi", "builtin"]);
    assert.equal(effective?.includes("pi-sdk"), true);

    const readinessInputs = await loadComputerReadinessInputs([machine.id], {
      getMachineStatus: async () => "online",
      getMachineRuntimeDetection: async () => ({ status: "complete" }),
      isMachineAgentWorkHeld: async () => false,
      machineCapabilityIfKnown: (id, cap) => orchestrator.machineCapabilityIfKnown(id, cap),
    });
    const serverInput = readinessInputs.get(machine.id)!.server;
    assert.equal(serverInput.confirmedRuntimes?.includes("pi-sdk"), true);
    const facts = serverFactsForComputer(serverInput, ["pi-sdk"], Date.now());
    assert.equal(facts.some((fact) => fact.code === "runtime_missing"), false);

    const cleared: string[] = [];
    const clearResult = await applyRuntimeModelCatalogReport(
      {
        writeRuntime: async () => true,
        clearRuntime: async (_mid, rt) => { cleared.push(rt); return true; },
      },
      machine.id,
      { runtime: "pi-sdk", models: [], authoritative: true },
    );
    assert.equal(clearResult, "cleared");
    assert.deepEqual(cleared, ["pi-sdk"]);
  } finally {
    await orchestrator.shutdown();
  }
});
