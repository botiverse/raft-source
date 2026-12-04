// The legacy host's side of the runtime process ledger every agent host
// shares (runtimeProcessLedgerService.ts): handed one (core.ts), it binds its
// stop grace, test deps and trace to it and waits for its orphan sweep; on its
// own, it makes one.
//
// RED proof: make the legacy host build its own service when handed one and
// the identity assertion fails; skip `bindHost` and the sweep never reaches
// the legacy host's fake identity read nor its trace; read its own sweep
// instead of the service's and `runtimeExited` resolves while the sweep runs.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentProcessManager } from "./agentProcessManager";
import { RUNTIME_PROCESS_LEDGER_FILE } from "./drivers/runtimeProcessLedger";
import { RuntimeProcessLedgerService } from "./runtimeProcessLedgerService";
import { releaseAgentManagerForTests } from "./testing/agentManagerTeardown";

async function withDataDir(fn: (dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-apm-runtime-process-ledger-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("a legacy host handed the service binds its stop grace and trace to it and waits for its sweep", async () => {
  await withDataDir(async (dataDir) => {
    await writeFile(path.join(dataDir, RUNTIME_PROCESS_LEDGER_FILE), JSON.stringify({
      version: 1,
      processes: [{ pid: 4_200, pgid: 4_200, startIdentity: "linux:42", agentId: "a", launchId: "l-old", host: "legacy", recordedAtMs: 1 }],
    }));
    let releaseRead!: () => void;
    const read = new Promise<void>((resolve) => { releaseRead = resolve; });
    const service = new RuntimeProcessLedgerService();
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", {
      dataDir,
      serverUrl: "https://daemon.example.com",
      runtimeProcessLedgerService: service,
      stopKill: { graceMs: 123, confirmMs: 456 },
      orphanReap: { readIdentity: async () => { await read; return null; } },
    });
    try {
      const internal = manager as unknown as {
        runtimeProcessLedgerService: RuntimeProcessLedgerService;
        recordDaemonEvent: (name: string, attrs?: Record<string, unknown>, status?: string) => void;
      };
      assert.equal(internal.runtimeProcessLedgerService, service);
      const bound = (service as unknown as { host: { orphanReap: { graceMs?: number; confirmMs?: number } } }).host;
      assert.deepEqual([bound.orphanReap.graceMs, bound.orphanReap.confirmMs], [123, 456], "the legacy host's stop grace");
      const events: Array<[string, string | undefined]> = [];
      internal.recordDaemonEvent = (name, _attrs, status) => { events.push([name, status]); };

      service.start(dataDir);
      let exited = false;
      const waiting = manager.runtimeExited("a").then(() => { exited = true; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(exited, false, "a start waits for the shared sweep");

      releaseRead();
      await waiting;
      assert.deepEqual(events, [["daemon.agent.orphan.reaped", "ok"]], "reported through the legacy host's trace");
    } finally {
      releaseRead();
      await service.settle();
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host constructed on its own makes its own service", async () => {
  await withDataDir(async (dataDir) => {
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com" });
    try {
      const own = (manager as unknown as { runtimeProcessLedgerService: RuntimeProcessLedgerService }).runtimeProcessLedgerService;
      assert.ok(own instanceof RuntimeProcessLedgerService);
      assert.equal(own.pendingOrphanSweep(), null);
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});
