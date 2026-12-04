// A hold the OAR host finds does not outlive the sign-in it stands for: an
// invalid sign-in is tried with the account-usage read (credentialTrials.ts)
// at a start and on a backoff; a used-up quota found at a start is read again.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountUsageSnapshot } from "@botiverse/oar";
import { harness, message, request, sleep, until, type Harness } from "../testing/oarAgentHostHarness";
import { ProviderLimitLedger, providerLimitCredentialKey } from "../providerLimitLedger";
import { RUNTIME_READINESS_FILE, RuntimeReadinessStore } from "../runtimeReadinessStore";
import type { OarAgentHostDeps } from "./oarAgentHost";

const key = providerLimitCredentialKey("agent-1", request().config);
const available: AccountUsageSnapshot = { kind: "available", windows: [{ label: "5h", usedRatio: 0.2 }] } as unknown as AccountUsageSnapshot;
const refused: AccountUsageSnapshot = { kind: "reauth_required" } as unknown as AccountUsageSnapshot;
const trials = (h: Harness) => h.events.filter((event) => event.name === "daemon.credential.trial").map((event) => event.attrs);

async function trialHarness(ledger: ProviderLimitLedger, readAccountUsage: OarAgentHostDeps["readAccountUsage"], credentialTrial: OarAgentHostDeps["credentialTrial"] = { firstDelayMs: 60_000, minGapMs: 0 }): Promise<Harness> {
  return harness({ deps: { providerLimits: ledger, readAccountUsage, credentialTrial } });
}

test("incident: the runner's own readiness file has a 3-day-old verification finding; the agent that arrives is not held", async () => {
  const day = 24 * 60 * 60_000;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oar-trial-readiness-"));
  const file = path.join(home, "machines", "m1", RUNTIME_READINESS_FILE);
  const before = new ProviderLimitLedger();
  const old = new RuntimeReadinessStore({ file, now: () => Date.now() - 3 * day });
  old.load();
  old.attach(before);
  before.recordInvalid(key, { invalidReason: "user_reauth", recordedAtMs: Date.now() - 3 * day, code: "verification_required" }, { host: "oar", agentId: "agent-0" });
  old.close();

  const ledger = new ProviderLimitLedger();
  const store = new RuntimeReadinessStore({ file });
  store.load();
  store.attach(ledger);
  let reads = 0;
  const h = await trialHarness(ledger, async () => { reads += 1; return refused; });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn runs");
    assert.equal(ledger.hasInvalid(key), false);
    assert.equal(h.events.some((event) => event.name === "daemon.agent.oar.delivery" && event.attrs.outcome === "held_for_credential_invalid"), false, "never held");
    assert.equal(reads, 0, "nothing to try");
  } finally {
    store.close();
    await h.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("an agent that starts on a sign-in held invalid tries it at once: a working read releases it and the held first input runs", async () => {
  const ledger = new ProviderLimitLedger();
  ledger.recordInvalid(key, { invalidReason: "user_reauth", recordedAtMs: Date.now() - 60_000, code: "verification_required" }, { host: "legacy", agentId: "elsewhere" });
  const released: string[] = [];
  ledger.subscribe((change) => { if (change.kind === "invalid_released") released.push(change.cause); });
  let reads = 0;
  const h = await trialHarness(ledger, async () => { reads += 1; return available; });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the held first input runs after the trial");
    assert.equal(reads, 1);
    assert.deepEqual(released, ["trial_passed"]);
    assert.deepEqual(trials(h).map((each) => [each.trigger, each.verdict, each.outcome, each.host]), [["agent_start", "valid", "released", "oar"]]);
  } finally {
    await h.cleanup();
  }
});

test("a sign-in still refused stays held and is recorded again; the backoff trial releases it once the read works, one read per credential", async () => {
  const ledger = new ProviderLimitLedger();
  ledger.recordInvalid(key, { invalidReason: "user_reauth", recordedAtMs: Date.now() - 60_000 }, { host: "legacy", agentId: "elsewhere" });
  let answer: AccountUsageSnapshot = refused;
  let reads = 0;
  const h = await trialHarness(ledger, async () => { reads += 1; return answer; }, { firstDelayMs: 40, maxDelayMs: 200, minGapMs: 60_000 });
  try {
    await h.host.start(request());
    await h.host.start(request({ agentId: "agent-2", launchId: "launch-2" }));
    await until(() => trials(h).length === 1, "the first trial");
    assert.equal(trials(h)[0]!.outcome, "re_recorded");
    assert.equal(trials(h)[0]!.next_trial_in_ms, 80, "the wait doubles");
    await h.host.deliverMessage("agent-1", message("m-1"));
    await sleep(30);
    assert.equal(h.inputs.length, 0, "held while refused");
    assert.equal(reads, 1, "the second start asked within the gap: one read per credential");
    answer = available;
    await until(() => h.inputs.length >= 2, "both agents' held inputs run after the backoff trial", 3_000);
    assert.equal(ledger.hasInvalid(key), false);
    assert.deepEqual(trials(h).map((each) => [each.trigger, each.outcome]), [["agent_start", "re_recorded"], ["backoff", "released"]]);
  } finally {
    await h.cleanup();
  }
});

test("a used-up quota found at a start, with the first input held, is read again at once (the held first input is a delivery arrival): room releases it", async () => {
  const ledger = new ProviderLimitLedger();
  const now = Date.now();
  ledger.record(key, { attempts: 4, reason: "quota", untilMs: now + 5 * 24 * 60 * 60_000, providerLimitKind: "quota_exhausted", rateLimitType: "seven_day", recordedAtMs: now - 10 * 60_000 }, { host: "legacy", agentId: "elsewhere" });
  let reads = 0;
  const h = await harness({ deps: { providerLimits: ledger, readAccountUsage: async () => { reads += 1; return available; }, quotaHoldRecheck: { intervalMs: 60 * 60_000, deliveryCooldownMs: 60_000 } } });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the held first input runs");
    assert.equal(reads, 1);
    assert.equal(ledger.get(key, Date.now()), undefined);
    await until(() => h.events.some((event) => event.name === "daemon.agent.provider_limit.account_usage_read" && event.attrs.trigger === "hold_recheck_delivery" && event.attrs.recheck_outcome === "released"), "the start's re-read traced");
  } finally {
    await h.cleanup();
  }
});

test("a quota with a known reset, shared from another agent's structured error, on a machine whose usage reads unsupported: a restarted agent is held, and its held input is tried at the reset", async () => {
  const ledger = new ProviderLimitLedger();
  const now = Date.now();
  const resetsAt = new Date(now + 600).toISOString();
  ledger.record(key, { attempts: 1, reason: "quota", untilMs: now + 600, providerLimitKind: "quota_exhausted", resetsAt, rateLimitType: "five_hour", recordedAtMs: now }, { host: "legacy", agentId: "elsewhere" });
  const h = await harness({ deps: { providerLimits: ledger, readAccountUsage: async () => ({ kind: "unsupported" }) as unknown as AccountUsageSnapshot, quotaHoldRecheck: { intervalMs: 60_000, deliveryCooldownMs: 60_000 } } });
  try {
    await h.host.start(request());
    await until(() => h.events.some((event) => event.name === "daemon.agent.oar.delivery" && event.attrs.outcome === "held_for_provider_limit"), "held");
    assert.equal(h.inputs.length, 0, "held: the quota really is spent");
    await until(() => h.inputs.length === 1, "tried at the reset, though usage cannot be read", 3_000);
    // The wait timer is armed for `untilMs`; a millisecond of timer slack is allowed.
    assert.ok(Date.now() >= now + 590, "not before the reset");
  } finally {
    await h.cleanup();
  }
});
