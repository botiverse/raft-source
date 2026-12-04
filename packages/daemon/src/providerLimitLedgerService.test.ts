// The provider-limit ledger every agent host shares, and the release of a
// machine-shared sign-in on a credentials change (providerLimitLedgerService.ts).
// The host's waits are faked: the legacy host's wiring is
// agentProcessManager.providerLimitLedger.test.ts, the end-to-end release
// agentProcessManager.runtimeCredentialsChanged.test.ts.
//
// RED proof: release as anything but the bound host's source and the
// subscriber sees another host; prune on Date.now instead of the bound clock
// and the long-expired limit is ended as a wait; skip the bound `endWaits` and
// the counts in the trace stay 0; forget unusable models of every runtime and
// the claude agent's record goes; stamp a quota reading on Date.now or trace
// it anywhere but the bound host and the reading's time and the trace differ.

import assert from "node:assert/strict";
import { PROVIDER_LIMIT_ATTEMPT_MEMORY_MS, type ProviderLimitBackoffRecord, type ProviderLimitChange } from "./providerLimitLedger";
import { ProviderLimitLedgerService } from "./providerLimitLedgerService";
import { StickyFailureRecords } from "./stickyFailureRecords";

const NOW = 1_000_000_000;

function limit(untilMs: number, pool?: string): ProviderLimitBackoffRecord {
  return { attempts: 1, reason: "rate_limited", untilMs, providerLimitKind: "quota_exhausted", recordedAtMs: untilMs - 60_000, ...(pool ? { pool } : {}) };
}

function bound(service: ProviderLimitLedgerService) {
  const ended: Array<[string, number, string]> = [];
  const events: Array<[string, Record<string, unknown>]> = [];
  service.bindHost({
    source: { host: "legacy" },
    now: () => NOW,
    endWaits: (key, record, cause) => {
      ended.push([key, record.untilMs, cause]);
      return { liveBackoffsEnded: 1, cooldownsEnded: 2 };
    },
    recordEvent: (name, attrs) => { events.push([name, attrs]); },
  });
  return { ended, events };
}

test("a login releases the shared sign-in's invalid record and every pool's limit as the bound host, ends its waits and reports", () => {
  const sticky = new StickyFailureRecords();
  sticky.noteUnusableModel("codex-agent", { runtime: "codex", model: "gpt-x" });
  sticky.noteUnusableModel("claude-agent", { runtime: "claude", model: "fable" });
  const service = new ProviderLimitLedgerService({ sticky });
  const { ended, events } = bound(service);
  const ledger = service.ledger;
  ledger.recordInvalid("shared:codex", { invalidReason: "user_reauth", recordedAtMs: NOW - 1 }, { host: "oar", agentId: "o" });
  ledger.record("shared:codex", limit(NOW + 60_000), { host: "oar", agentId: "o" });
  ledger.record("shared:codex", limit(NOW + 120_000, "model:x"), { host: "oar", agentId: "o" });
  // Long over on the bound clock (not on Date.now): pruned, never ended as a wait.
  ledger.record("shared:codex", limit(NOW - PROVIDER_LIMIT_ATTEMPT_MEMORY_MS - 1, "model:old"), { host: "oar", agentId: "o" });
  ledger.record("agent:own", limit(NOW + 60_000), { host: "oar", agentId: "own" });
  const changes: ProviderLimitChange[] = [];
  ledger.subscribe((change) => { changes.push(change); });

  service.noteRuntimeCredentialsChanged("codex", "login");

  assert.deepEqual(changes.map((change) => [change.kind, change.source.host]), [["invalid_released", "legacy"], ["released", "legacy"], ["released", "legacy"]]);
  assert.deepEqual(ended.map(([key, , cause]) => [key, cause]), [["shared:codex", "credentials_changed"], ["shared:codex", "credentials_changed"]]);
  assert.deepEqual(new Set(ended.map(([, untilMs]) => untilMs)), new Set([NOW + 60_000, NOW + 120_000]));
  assert.equal(ledger.hasAnyInvalid(), false);
  assert.equal(ledger.get("agent:own", NOW)?.untilMs, NOW + 60_000, "an own credential stays");
  assert.deepEqual(sticky.unusableModelAgents().map(([agentId]) => agentId), ["claude-agent"], "only the runtime's unusable models are forgotten");
  assert.deepEqual(events, [["daemon.agent.runtime_credentials_changed.cleared", {
    runtime: "codex",
    reason: "login",
    release_cause: "credentials_changed",
    credential_invalid_released: 1,
    credential_invalid_reason: "user_reauth",
    provider_limit_backoffs_cleared: 2,
    live_backoffs_ended: 2,
    cooldowns_ended: 4,
  }]]);
});

test("a logout clears nothing and reports nothing", () => {
  const sticky = new StickyFailureRecords();
  sticky.noteUnusableModel("codex-agent", { runtime: "codex", model: "gpt-x" });
  const service = new ProviderLimitLedgerService({ sticky });
  const { ended, events } = bound(service);
  service.ledger.recordInvalid("shared:codex", { invalidReason: "user_reauth", recordedAtMs: NOW - 1 }, { host: "oar" });

  service.noteRuntimeCredentialsChanged("codex", "logout");

  assert.equal(service.ledger.hasAnyInvalid(), true);
  assert.equal(sticky.unusableModelAgents().length, 1);
  assert.deepEqual([ended, events], [[], []]);
});

test("a change with nothing held still reports, without a release cause", () => {
  const service = new ProviderLimitLedgerService({ sticky: new StickyFailureRecords() });
  const { events } = bound(service);

  service.noteRuntimeCredentialsChanged("claude", "connect_provider");

  assert.deepEqual(events, [["daemon.agent.runtime_credentials_changed.cleared", {
    runtime: "claude",
    reason: "connect_provider",
    credential_invalid_released: 0,
    provider_limit_backoffs_cleared: 0,
    live_backoffs_ended: 0,
    cooldowns_ended: 0,
  }]]);
});

test("a provider quota reading is stamped on the bound clock, traced as the bound host, read by quotaFor and forgotten", () => {
  const service = new ProviderLimitLedgerService({ sticky: new StickyFailureRecords() });
  const { events } = bound(service);
  assert.equal(service.quotaFor("agent-q"), undefined, "no reading");

  service.providerQuota.observe("agent-q", "claude", { status: "allowed_warning", utilization: 0.94, rateLimitType: "seven_day" });

  assert.deepEqual(service.quotaFor("agent-q"), { state: "near_exhausted", utilization: 0.94 });
  assert.equal(service.providerQuota.reading("agent-q")?.observedAtMs, NOW, "the bound clock");
  assert.deepEqual(events, [["daemon.provider_quota.changed", {
    agent_id: "agent-q",
    runtime: "claude",
    state: "near_exhausted",
    previous_state: "none",
    utilization: 0.94,
    rate_limit_type: "seven_day",
  }]]);
  service.providerQuota.forget("agent-q");
  assert.equal(service.quotaFor("agent-q"), undefined);
});
