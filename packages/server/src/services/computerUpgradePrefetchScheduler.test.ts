import assert from "node:assert/strict";
import {
  COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1,
  COMPUTER_UPGRADE_PREFETCH_INTERVAL_MS,
  computerUpgradePrefetchOffsetMs,
  type ComputerUpgradePrefetchMessage,
} from "@botiverse/raft-shared";
import type { ComputerBroadcastPolicyDecision } from "./computerBroadcastPolicyService";
import { ComputerUpgradePrefetchScheduler, type ComputerUpgradePrefetchSchedulerDeps } from "./computerUpgradePrefetchScheduler";

const MACHINE = "6b1f1e1e-0000-4000-8000-000000000001";

function eligible(targetVersion = "1.26.0"): ComputerBroadcastPolicyDecision {
  return {
    eligibility: "eligible", reasonCode: "eligible", policyRevision: "hands:main:r", sourceVersion: "1.25.14",
    sourceObservedAt: null, sourceProvenance: "owner_connection", platform: { os: "linux", architecture: "x64" },
    targetVersion, targetRole: "post_K", migrationClass: "seamless", policyRow: null,
  };
}

function harness(overrides: Partial<ComputerUpgradePrefetchSchedulerDeps> = {}) {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const sent: Array<{ machineId: string; message: ComputerUpgradePrefetchMessage }> = [];
  const events: Array<Record<string, unknown>> = [];
  const state = { epoch: "e1", capabilities: new Set([COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1]) };
  const deps: ComputerUpgradePrefetchSchedulerDeps = {
    setTimeout: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { (timer as { cleared: boolean }).cleared = true; },
    connectionHas: (_machineId, epoch, capability) => epoch === state.epoch && state.capabilities.has(capability),
    isFlagOn: async () => true,
    isPrivacyModeOn: () => false,
    cachedLatestVersion: async () => "1.26.0",
    sourceFact: async () => ({ version: "1.25.14", observedAt: null, provenance: "owner_connection" }),
    evaluatePolicy: async () => eligible(),
    send: async (machineId, message) => { sent.push({ machineId, message }); return true; },
    record: (event, attrs) => events.push({ event, ...attrs }),
    ...overrides,
  };
  return { scheduler: new ComputerUpgradePrefetchScheduler(deps), timers, sent, events, state };
}

async function runTimer(timer: { fn: () => void }): Promise<void> {
  timer.fn();
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

test("armed on ready at the machine's offset, then every hour; the policy's target is sent", async () => {
  const { scheduler, timers, sent } = harness();
  scheduler.arm(MACHINE, "s1", "e1");
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, computerUpgradePrefetchOffsetMs(MACHINE));
  await runTimer(timers[0]!);
  assert.deepEqual(sent, [{ machineId: MACHINE, message: { type: "computer:upgrade:prefetch", targetVersion: "1.26.0" } }]);
  assert.equal(timers.length, 2);
  assert.equal(timers[1]!.ms, COMPUTER_UPGRADE_PREFETCH_INTERVAL_MS);
  await runTimer(timers[1]!);
  assert.equal(sent.length, 2, "the next hour sends again: a failed or skipped prefetch is retried by the next push");
});

test("a Computer without the capability is never armed; a disconnect or a new ready disarms", async () => {
  const without = harness();
  without.state.capabilities.clear();
  without.scheduler.arm(MACHINE, "s1", "e1");
  assert.equal(without.timers.length, 0);

  const { scheduler, timers, sent, state } = harness();
  scheduler.arm(MACHINE, "s1", "e1");
  scheduler.disarm(MACHINE, "e0");
  assert.deepEqual(scheduler.armedMachineIds(), [MACHINE], "an older connection's disconnect leaves the new one armed");
  scheduler.disarm(MACHINE, "e1");
  assert.equal(timers[0]!.cleared, true);
  assert.deepEqual(scheduler.armedMachineIds(), []);
  await runTimer(timers[0]!);
  assert.equal(sent.length, 0);

  state.epoch = "e2";
  scheduler.arm(MACHINE, "s1", "e2");
  scheduler.arm(MACHINE, "s1", "e2");
  assert.equal(timers[1]!.cleared, true, "a second ready re-arms, one timer per machine");
  assert.equal(scheduler.armedMachineIds().length, 1);
});

test("each firing re-reads every gate and says why it sent nothing", async () => {
  const cases: Array<[string, Partial<ComputerUpgradePrefetchSchedulerDeps>, string]> = [
    ["flag off", { isFlagOn: async () => false }, "flag_off"],
    ["flag read fails", { isFlagOn: async () => { throw new Error("db"); } }, "flag_off"],
    ["privacy mode", { isPrivacyModeOn: () => true }, "privacy_mode"],
    ["version unknown", { sourceFact: async () => null }, "version_unknown"],
    ["below the web-upgrade floor", { sourceFact: async () => ({ version: "0.9.0", observedAt: null, provenance: null }) }, "remote_upgrade_unsupported"],
    ["Hands version not cached yet", { cachedLatestVersion: async () => null }, "version_unknown"],
    ["already on the latest (no Hands request)", {
      cachedLatestVersion: async () => "1.25.14",
      evaluatePolicy: async () => { throw new Error("must not be asked"); },
    }, "already_current"],
    ["Desktop-managed", { evaluatePolicy: async () => ({ ...eligible(), eligibility: "no_broadcast", reasonCode: "managed_by_desktop", targetVersion: null }) }, "not_eligible"],
    ["platform held", { evaluatePolicy: async () => ({ ...eligible(), eligibility: "no_broadcast", reasonCode: "platform_held", targetVersion: null }) }, "not_eligible"],
    ["policy throws", { evaluatePolicy: async () => { throw new Error("hands"); } }, "failed_internal"],
  ];
  for (const [name, overrides, expected] of cases) {
    const { scheduler, sent, events } = harness(overrides);
    assert.equal(await scheduler.fire(MACHINE, { connectionEpochId: "e1", serverId: "s1" }), expected, name);
    assert.equal(sent.length, 0, name);
    const traced = events.filter((event) => event.event === "server.computer.upgrade_prefetch");
    if (expected === "already_current" || expected === "flag_off") assert.equal(traced.length, 0, name);
    else assert.equal(traced[0]?.reason, expected, name);
  }
  const gone = harness();
  gone.state.epoch = "e2";
  assert.equal(await gone.scheduler.fire(MACHINE, { connectionEpochId: "e1", serverId: "s1" }), "connection_gone");
  const platformHeld = harness({ evaluatePolicy: async () => ({ ...eligible(), eligibility: "no_broadcast", reasonCode: "platform_held", targetVersion: null }) });
  await platformHeld.scheduler.fire(MACHINE, { connectionEpochId: "e1", serverId: "s1" });
  assert.equal(platformHeld.events[0]?.policy_reason_code, "platform_held");
});

test("the same skip hour after hour is traced once per connection, again when it changes", async () => {
  let reason: "platform_held" | "managed_by_desktop" = "platform_held";
  const { scheduler, events } = harness({ evaluatePolicy: async () => ({ ...eligible(), eligibility: "no_broadcast", reasonCode: reason, targetVersion: null }) });
  const entry = { connectionEpochId: "e1", serverId: "s1" };
  for (let hour = 0; hour < 5; hour++) await scheduler.fire(MACHINE, entry);
  assert.equal(events.length, 1);
  reason = "managed_by_desktop";
  await scheduler.fire(MACHINE, entry);
  await scheduler.fire(MACHINE, entry);
  assert.deepEqual(events.map((event) => event.policy_reason_code), ["platform_held", "managed_by_desktop"]);
});

test("a send that fails is traced and the hour after tries again", async () => {
  const { scheduler, timers, events } = harness({ send: async () => false });
  scheduler.arm(MACHINE, "s1", "e1");
  await runTimer(timers[0]!);
  assert.equal(events[0]?.outcome, "not_sent");
  assert.equal(timers.length, 2);
});
