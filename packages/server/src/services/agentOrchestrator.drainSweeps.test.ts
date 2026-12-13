import assert from "node:assert/strict";

import { AgentOrchestrator } from "./agentOrchestrator";
import type { ReplicaStateStore } from "./replicaStateStore";

function makeFakeClock() {
  let nextId = 1;
  const repeated = new Map<number, { fn: () => void; ms: number }>();
  return {
    now: () => 1_700_000_000_000,
    scheduleRepeated(fn: () => void, ms: number) {
      const id = nextId++;
      repeated.set(id, { fn, ms });
      return id;
    },
    cancelRepeated(timer: unknown) {
      repeated.delete(timer as number);
    },
    setTimeout(_fn: () => void, _ms: number) {
      return nextId++;
    },
    clearTimeout(_timer: unknown) {},
    tickInterval(ms: number) {
      for (const entry of repeated.values()) {
        if (entry.ms === ms) entry.fn();
      }
    },
  };
}

function makeReplicaStateStore(): ReplicaStateStore {
  return {
    isAvailable: () => false,
    registerMachineReplica: async () => "gen",
    restoreMachineReplicaGeneration: async () => {},
    unregisterMachineReplica: async () => {},
    refreshMachineReplica: async () => {},
    hasMachineReplica: async () => false,
    getMachineReplicaOwner: async () => null,
    bumpMachineStatusVersion: async () => 1,
    getMachineStatusVersion: async () => 1,
    acquireWakeLock: async () => true,
    releaseWakeLock: async () => {},
    setAgentActivity: async () => {},
    getAgentActivity: async () => null,
    getWakeCrashLoopState: async () => null,
    compareAndSetWakeCrashLoopState: async () => true,
    setAgentRuntimeError: async () => {},
    getAgentRuntimeError: async () => null,
    setAgentContextViewAvailability: async () => {},
    getAgentContextViewAvailability: async () => null,
    clearAgentContextViewAvailability: async () => {},
    setMachineMeta: async () => {},
    getMachineMeta: async () => null,
    clearMachineMeta: async () => {},
  };
}

class TestDrainSweepOrchestrator extends AgentOrchestrator {
  staleActivitySweeps = 0;
  lifecycleSweeps = 0;
  localDispatchCalls = 0;
  archiveDispatchCalls = 0;

  protected override async sweepStaleActivities(): Promise<void> {
    this.staleActivitySweeps += 1;
  }

  protected override async sweepComputerLifecycleOperations(): Promise<void> {
    this.lifecycleSweeps += 1;
  }

  protected override async dispatchPendingComputerLifecycleOperations(): Promise<void> {
    this.localDispatchCalls += 1;
  }

  override async dispatchPendingAgentArchiveOps(): Promise<void> {
    this.archiveDispatchCalls += 1;
  }
}

test("stopGlobalSweeps stops global DB sweeps at drain start while preserving local connection sweeps", async () => {
  const clock = makeFakeClock();
  const orchestrator = new TestDrainSweepOrchestrator(makeReplicaStateStore(), clock);
  let heldWakeSweeps = 0;
  orchestrator.on("onboarding:held-wakes:sweep", () => {
    heldWakeSweeps += 1;
  });

  orchestrator.setIO({} as never);
  // Initial setIO kicks off lifecycle + local dispatch once.
  assert.equal(orchestrator.lifecycleSweeps, 1);
  assert.equal(orchestrator.localDispatchCalls, 1);

  // Before drain start: 30s tick runs both local and global sweeps.
  clock.tickInterval(30_000);
  assert.equal(orchestrator.staleActivitySweeps, 1);
  assert.equal(orchestrator.lifecycleSweeps, 2);
  assert.equal(orchestrator.localDispatchCalls, 2);
  assert.equal(orchestrator.archiveDispatchCalls, 1);
  assert.equal(heldWakeSweeps, 1);

  // Drain start: global sweeps stop; local sweeps continue until shutdown().
  orchestrator.stopGlobalSweeps();
  clock.tickInterval(30_000);
  assert.equal(orchestrator.staleActivitySweeps, 2);
  assert.equal(orchestrator.localDispatchCalls, 3);
  assert.equal(orchestrator.archiveDispatchCalls, 2);
  assert.equal(orchestrator.lifecycleSweeps, 2);
  assert.equal(heldWakeSweeps, 1);

  await orchestrator.shutdown();
});

test("stopGlobalSweeps called before setIO skips the initial global lifecycle sweep", async () => {
  const clock = makeFakeClock();
  const orchestrator = new TestDrainSweepOrchestrator(makeReplicaStateStore(), clock);
  orchestrator.stopGlobalSweeps();

  orchestrator.setIO({} as never);
  assert.equal(orchestrator.lifecycleSweeps, 0);
  assert.equal(orchestrator.localDispatchCalls, 1);

  await orchestrator.shutdown();
});
