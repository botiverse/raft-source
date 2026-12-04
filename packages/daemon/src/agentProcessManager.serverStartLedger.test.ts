// The legacy host's side of the server starts every agent host shares
// (serverStartLedgerService.ts): handed one (core.ts), it settles its launches
// and parks its wakes there and binds its server channel, instance id, frame
// counter, clock and trace to it; on its own, it makes one.
//
// RED proof: make the legacy host build its own service when handed one and
// the identity assertion fails; skip `bindHost` and nothing reaches its
// server channel (swapped after construction) or trace, and the outcome
// carries no daemon instance id.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MachineToServerMessage } from "@botiverse/raft-shared";
import { AgentProcessManager } from "./agentProcessManager";
import { ServerStartLedgerService } from "./serverStartLedgerService";
import { releaseAgentManagerForTests } from "./testing/agentManagerTeardown";

async function withDataDir(fn: (dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-apm-server-start-ledger-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

type Internal = {
  serverStartLedgerService: ServerStartLedgerService;
  sendToServer: (msg: MachineToServerMessage) => void;
  frozenClockMs: number | null;
  recordDaemonEvent: (name: string, attrs?: Record<string, unknown>, status?: string) => void;
};

test("a legacy host handed the service settles its launches there and binds its channel, instance id, clock and trace to it", async () => {
  await withDataDir(async (dataDir) => {
    const service = new ServerStartLedgerService();
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", {
      dataDir,
      serverUrl: "https://daemon.example.com",
      daemonInstanceId: "daemon-legacy",
      serverStartLedgerService: service,
    });
    try {
      const internal = manager as unknown as Internal;
      assert.equal(internal.serverStartLedgerService, service);
      const sent: MachineToServerMessage[] = [];
      // Read at each frame: a channel swapped after construction still gets them.
      internal.sendToServer = (msg) => { sent.push(msg); };
      const events: Array<[string, Record<string, unknown> | undefined]> = [];
      internal.recordDaemonEvent = (name, attrs) => { events.push([name, attrs]); };
      internal.frozenClockMs = 42;

      assert.equal(service.noteServerStartAccepted("agent-1", "launch-1"), true);
      service.settleAllAcceptedLaunches("agent-1", "cancelled");
      const outcome = sent.find((msg): msg is Extract<MachineToServerMessage, { type: "agent:start:outcome" }> => msg.type === "agent:start:outcome");
      assert.equal(outcome?.launchId, "launch-1");
      assert.equal(outcome?.daemonInstanceId, "daemon-legacy");
      assert.equal(typeof outcome?.clientSeq, "number");
      assert.deepEqual(service.takeAcceptedLaunches("agent-1"), []);

      service.requestServerWake("agent-2", { itemId: "i-1", appId: "system.reminder", sourceRef: { kind: "reminder", id: "r-1" } } as never, 1, () => {});
      service.resendPendingServerWakes();
      assert.equal(sent.filter((msg) => msg.type === "agent:wake:request").length, 2);
      const resent = events.find(([name]) => name === "daemon.agent.server_wake.resent");
      assert.equal(resent?.[1]?.requested_at_ms, 42, "stamped on the legacy host's clock, reported through its trace");
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host constructed on its own makes its own service", async () => {
  await withDataDir(async (dataDir) => {
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com" });
    try {
      assert.ok((manager as unknown as Internal).serverStartLedgerService instanceof ServerStartLedgerService);
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});
