// The legacy host's side of the provider-limit ledger every agent host shares
// (providerLimitLedgerService.ts): handed one (core.ts), its lifecycle records
// keep their limits in its ledger and it binds its release source, clock,
// waits and trace to it; on its own, it makes one on its own sticky records.
//
// RED proof: make the legacy host build its own service when handed one and
// the identity assertions fail; keep a ledger of the lifecycle records' own
// and the ledger identity fails; skip `bindHost` and the release is neither
// reported through the legacy host's trace nor read on its clock.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentLifecycleRecords } from "./agentLifecycleRecord";
import { AgentProcessManager } from "./agentProcessManager";
import { AgentSessionState } from "./agentSessionState";
import { ProviderLimitLedgerService } from "./providerLimitLedgerService";
import { StickyFailureRecords } from "./stickyFailureRecords";
import { releaseAgentManagerForTests } from "./testing/agentManagerTeardown";

async function withDataDir(fn: (dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "slock-apm-provider-limit-ledger-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

type Internal = {
  providerLimitLedgerService: ProviderLimitLedgerService;
  lifecycleRecords: AgentLifecycleRecords;
  frozenClockMs: number | null;
  recordDaemonEvent: (name: string, attrs?: Record<string, unknown>, status?: string) => void;
};

test("a legacy host handed the service keeps its limits in its ledger and binds its source, clock and trace to it", async () => {
  await withDataDir(async (dataDir) => {
    const service = new ProviderLimitLedgerService({ sticky: new StickyFailureRecords() });
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", {
      dataDir,
      serverUrl: "https://daemon.example.com",
      providerLimitLedgerService: service,
    });
    try {
      const internal = manager as unknown as Internal;
      assert.equal(internal.providerLimitLedgerService, service);
      assert.equal(internal.lifecycleRecords.providerLimitLedger, service.ledger);
      const events: string[] = [];
      internal.recordDaemonEvent = (name) => { events.push(name); };
      // A limit whose wait is long over on the legacy host's (frozen) clock is pruned, not released.
      const now = Date.now();
      internal.frozenClockMs = now + 10 * 24 * 60 * 60_000;
      service.ledger.record("shared:codex", { attempts: 1, reason: "rate_limited", untilMs: now + 60_000, providerLimitKind: "quota_exhausted", recordedAtMs: now }, { host: "oar", agentId: "o" });
      const released: string[] = [];
      service.ledger.subscribe((change) => { released.push(`${change.kind}:${change.source.host}`); });

      service.noteRuntimeCredentialsChanged("codex", "login");

      assert.deepEqual(released, [], "pruned on the legacy host's clock");
      assert.deepEqual(events, ["daemon.agent.runtime_credentials_changed.cleared"], "reported through the legacy host's trace");

      internal.frozenClockMs = null;
      service.ledger.recordInvalid("shared:codex", { invalidReason: "user_reauth", recordedAtMs: Date.now() }, { host: "oar", agentId: "o" });
      service.noteRuntimeCredentialsChanged("codex", "login");
      assert.deepEqual(released, ["invalid_recorded:oar", "invalid_released:legacy"], "released as the legacy host");
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});

test("a legacy host constructed on its own makes its own service on its session state's sticky records", async () => {
  await withDataDir(async (dataDir) => {
    const sessionState = new AgentSessionState({ dataDir });
    sessionState.exitStreaks.sticky.noteUnusableModel("a", { runtime: "codex", model: "gpt-x" });
    const manager = new AgentProcessManager(() => {}, "sk_machine_test", { dataDir, serverUrl: "https://daemon.example.com", sessionState });
    try {
      const internal = manager as unknown as Internal;
      const own = internal.providerLimitLedgerService;
      assert.ok(own instanceof ProviderLimitLedgerService);
      assert.equal(internal.lifecycleRecords.providerLimitLedger, own.ledger);
      own.noteRuntimeCredentialsChanged("codex", "login");
      assert.deepEqual(sessionState.exitStreaks.sticky.unusableModelAgents(), []);
    } finally {
      await releaseAgentManagerForTests(manager);
    }
  });
});
