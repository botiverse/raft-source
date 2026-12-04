import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { AGENT_MIGRATION_RESUMABLE_PROTOCOL } from "@botiverse/raft-shared";
import type { AgentMigrationRow } from "./agentMigrationService";
import { AgentOrchestrator } from "./agentOrchestrator";

// reprovisionLostMigrationTransfers: on `ready`, a pre-flip resumable
// migration whose run this machine no longer reports gets its transport back.
// The migration service's database steps are stubbed here (they have their own
// tests in agentMigrationService.test.ts); the recovery decision
// (agentMigrationLostRunRecovery) is the real one.
const migrationService = vi.hoisted(() => ({
  listAgentMigrationsAwaitingTransportOnMachine: vi.fn(),
  reissueAgentMigrationTargetLease: vi.fn(),
  provisionAgentMigrationObjectStoreTransfer: vi.fn(),
  reprovisionAgentMigrationTransport: vi.fn(),
}));

vi.mock("./agentMigrationService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agentMigrationService")>()),
  ...migrationService,
}));

const MACHINE = "machine-this";
const PEER = "machine-peer";
const PROVISION = { provider: "object_store", sessionId: "session-2" } as const;

function migration(overrides: Partial<AgentMigrationRow>): AgentMigrationRow {
  return {
    id: "migration-1",
    state: "in_transit",
    sourceMachineId: PEER,
    targetMachineId: MACHINE,
    transportProtocol: AGENT_MIGRATION_RESUMABLE_PROTOCOL,
    transportGeneration: "gen-1",
    transportProvisioningStartedAt: null,
    ...overrides,
  } as AgentMigrationRow;
}

function lease(machineId: string, role: "source" | "target", generation: string) {
  return {
    machineId,
    role,
    message: { type: "machine:migration_transport:lease", migrationId: "migration-1", role, transportGeneration: generation },
  };
}

let orchestrator: AgentOrchestrator;
let sent: Array<{ machineId: string; role: string; transportGeneration: string }>;
let offlineMachines: Set<string>;

beforeEach(() => {
  for (const fn of Object.values(migrationService)) fn.mockReset();
  migrationService.provisionAgentMigrationObjectStoreTransfer.mockResolvedValue(PROVISION);
  orchestrator = new AgentOrchestrator();
  sent = [];
  offlineMachines = new Set();
  orchestrator.sendAgentMigrationTransportLease = async (machineId, message) => {
    if (offlineMachines.has(machineId)) throw new Error("Machine WebSocket not ready for migration transfer lease");
    const { role, transportGeneration } = message as unknown as { role: string; transportGeneration: string };
    sent.push({ machineId, role, transportGeneration });
  };
});

afterEach(() => {
  orchestrator.shutdown();
});

async function reconcileReady(ready: { migrationTransport?: { activeLeases?: Array<{ migrationId: string; transportGeneration: string }> } }) {
  await (orchestrator as unknown as {
    reprovisionLostMigrationTransfers(machineId: string, ready: unknown): Promise<void>;
  }).reprovisionLostMigrationTransfers(MACHINE, ready);
}

test("a ready without a migration transport touches no migration", async () => {
  await reconcileReady({});

  assert.equal(migrationService.listAgentMigrationsAwaitingTransportOnMachine.mock.calls.length, 0);
  assert.deepEqual(sent, []);
});

test("a run the machine still reports under the current generation is left alone", async () => {
  migrationService.listAgentMigrationsAwaitingTransportOnMachine.mockResolvedValue([migration({})]);

  await reconcileReady({ migrationTransport: { activeLeases: [{ migrationId: "migration-1", transportGeneration: "gen-1" }] } });

  assert.deepEqual(migrationService.listAgentMigrationsAwaitingTransportOnMachine.mock.calls, [[MACHINE]]);
  assert.equal(migrationService.reissueAgentMigrationTargetLease.mock.calls.length, 0);
  assert.equal(migrationService.reprovisionAgentMigrationTransport.mock.calls.length, 0);
  assert.deepEqual(sent, []);
});

test("a lost target run gets its lease re-issued under the same generation", async () => {
  migrationService.listAgentMigrationsAwaitingTransportOnMachine.mockResolvedValue([migration({ state: "in_transit" })]);
  migrationService.reissueAgentMigrationTargetLease.mockResolvedValue(lease(MACHINE, "target", "gen-1"));

  // The machine reports a run of an older generation only: the current one is lost.
  await reconcileReady({ migrationTransport: { activeLeases: [{ migrationId: "migration-1", transportGeneration: "gen-0" }] } });

  assert.deepEqual(migrationService.reissueAgentMigrationTargetLease.mock.calls, [[{
    migrationId: "migration-1",
    expectedTransportGeneration: "gen-1",
  }]]);
  assert.equal(migrationService.reprovisionAgentMigrationTransport.mock.calls.length, 0);
  assert.deepEqual(sent, [{ machineId: MACHINE, role: "target", transportGeneration: "gen-1" }]);
});

test("a lost source run before the upload completed rotates the generation and leases both daemons", async () => {
  migrationService.listAgentMigrationsAwaitingTransportOnMachine.mockResolvedValue([
    migration({ state: "prep", sourceMachineId: MACHINE, targetMachineId: PEER }),
  ]);
  migrationService.reprovisionAgentMigrationTransport.mockResolvedValue({
    migration: migration({ transportGeneration: "gen-2" }),
    source: lease(MACHINE, "source", "gen-2"),
    target: lease(PEER, "target", "gen-2"),
  });

  await reconcileReady({ migrationTransport: { activeLeases: [] } });

  assert.deepEqual(migrationService.reprovisionAgentMigrationTransport.mock.calls, [[{
    migrationId: "migration-1",
    expectedTransportGeneration: "gen-1",
    provision: PROVISION,
  }]]);
  assert.equal(migrationService.reissueAgentMigrationTargetLease.mock.calls.length, 0);
  assert.deepEqual(sent, [
    { machineId: MACHINE, role: "source", transportGeneration: "gen-2" },
    { machineId: PEER, role: "target", transportGeneration: "gen-2" },
  ]);
});

test("a re-provisioned source lease still goes out when the target is offline, and a hosted target gets none", async () => {
  migrationService.listAgentMigrationsAwaitingTransportOnMachine.mockResolvedValue([
    migration({ id: "migration-1", state: "provisioning", sourceMachineId: MACHINE, targetMachineId: PEER }),
    migration({ id: "migration-2", state: "prep", sourceMachineId: MACHINE, targetMachineId: null }),
  ]);
  migrationService.reprovisionAgentMigrationTransport
    .mockResolvedValueOnce({
      migration: migration({ transportGeneration: "gen-2" }),
      source: lease(MACHINE, "source", "gen-2"),
      target: lease(PEER, "target", "gen-2"),
    })
    .mockResolvedValueOnce({
      migration: migration({ id: "migration-2", transportGeneration: "gen-2b" }),
      source: lease(MACHINE, "source", "gen-2b"),
      target: null,
    });
  offlineMachines.add(PEER);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let warnCalls: unknown[][] = [];

  try {
    await reconcileReady({ migrationTransport: {} });
  } finally {
    warnCalls = [...warn.mock.calls];
    warn.mockRestore();
  }

  assert.deepEqual(sent, [
    { machineId: MACHINE, role: "source", transportGeneration: "gen-2" },
    { machineId: MACHINE, role: "source", transportGeneration: "gen-2b" },
  ]);
  assert.ok(
    warnCalls.some(([line]) => String(line).startsWith(`[Machine ${MACHINE}] Re-provisioned migration lease not delivered`)),
    "the undelivered target lease is logged, not thrown",
  );
});

test("no recovery for a source past its upload, a fresh provisioning, or a migration without a generation", async () => {
  migrationService.listAgentMigrationsAwaitingTransportOnMachine.mockResolvedValue([
    // The source's upload completed (`ready`): only the target still needs its run.
    migration({ id: "uploaded", state: "ready", sourceMachineId: MACHINE, targetMachineId: PEER }),
    // Provisioning started moments ago: the daemon may not have reported the run yet.
    migration({ id: "fresh", state: "prep", sourceMachineId: MACHINE, transportProvisioningStartedAt: new Date() }),
    migration({ id: "no-generation", transportGeneration: null }),
  ]);

  await reconcileReady({ migrationTransport: { activeLeases: [] } });

  assert.equal(migrationService.reissueAgentMigrationTargetLease.mock.calls.length, 0);
  assert.equal(migrationService.provisionAgentMigrationObjectStoreTransfer.mock.calls.length, 0);
  assert.equal(migrationService.reprovisionAgentMigrationTransport.mock.calls.length, 0);
  assert.deepEqual(sent, []);
});
