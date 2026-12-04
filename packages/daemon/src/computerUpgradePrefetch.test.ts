// #140 PR 5: the runner's wait for quiet agents before it asks its service to
// prefetch. RED proofs: ask on the first quiet sample and a turn that starts
// a second later shares its bandwidth; drop the give-up and a busy machine is
// polled forever; treat `busy` as done and an upgrade under way loses the push.

import assert from "node:assert/strict";
import type { ComputerUpgradePrefetchResult } from "@botiverse/raft-shared";
import type { AgentDrainProgress } from "./agentDrain";
import {
  COMPUTER_UPGRADE_PREFETCH_GIVE_UP_MS,
  COMPUTER_UPGRADE_PREFETCH_QUIET_MS,
  COMPUTER_UPGRADE_PREFETCH_QUIET_SAMPLE_MS,
  COMPUTER_UPGRADE_PREFETCH_RECHECK_MS,
  ComputerUpgradePrefetchWaiter,
} from "./computerUpgradePrefetch";

const QUIET: AgentDrainProgress = { live: 1, notQuiet: [] };
const BUSY: AgentDrainProgress = { live: 1, notQuiet: [{ agentId: "a", reason: "agent_busy" }] };

function harness(options: { progress?: () => AgentDrainProgress | null; answer?: (target: string) => Promise<ComputerUpgradePrefetchResult>; privacy?: boolean } = {}) {
  let now = 1_000_000;
  const timers: Array<{ fn: () => void; at: number; cleared: boolean }> = [];
  const events: Array<Record<string, unknown>> = [];
  const asked: string[] = [];
  let progress = options.progress ?? (() => QUIET);
  const waiter = new ComputerUpgradePrefetchWaiter({
    quietNow: () => progress(),
    prefetch: async (target) => {
      asked.push(target);
      return options.answer ? options.answer(target) : { outcome: "ok", bytes: 10, durationMs: 5, targetVersion: target, candidateDownload: "cf-ray x, HTTP 200, 10 bytes received, 5 ms" };
    },
    recordEvent: (name, attrs) => events.push({ name, ...attrs }),
    now: () => now,
    setTimeout: (fn, ms) => { const timer = { fn, at: now + ms, cleared: false }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { (timer as { cleared: boolean }).cleared = true; },
    privacyMode: () => options.privacy === true,
  });
  /** Run due timers up to `ms` from now, in order. */
  const advance = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const next = timers.filter((timer) => !timer.cleared && timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.cleared = true;
      now = next.at;
      next.fn();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
    now = until;
  };
  return { waiter, events, asked, advance, setProgress: (next: () => AgentDrainProgress | null) => { progress = next; } };
}

test("quiet agents: the service is asked only after two minutes of quiet, and the result is traced", async () => {
  const h = harness();
  h.waiter.request("1.26.0");
  assert.deepEqual(h.asked, []);
  await h.advance(COMPUTER_UPGRADE_PREFETCH_QUIET_MS - COMPUTER_UPGRADE_PREFETCH_QUIET_SAMPLE_MS);
  assert.deepEqual(h.asked, [], "not before two minutes");
  await h.advance(COMPUTER_UPGRADE_PREFETCH_QUIET_SAMPLE_MS);
  assert.deepEqual(h.asked, ["1.26.0"]);
  assert.deepEqual(h.events, [{
    name: "computer.upgrade.prefetch", outcome: "ok", target_version: "1.26.0", bytes: 10, duration_ms: 5,
    candidate_download: "cf-ray x, HTTP 200, 10 bytes received, 5 ms",
  }]);
});

test("a turn during the quiet minutes starts the wait over; busy agents are looked at every ten minutes, given up after a day", async () => {
  const h = harness();
  h.waiter.request("1.26.0");
  await h.advance(60_000);
  h.setProgress(() => BUSY);
  await h.advance(COMPUTER_UPGRADE_PREFETCH_QUIET_SAMPLE_MS);
  h.setProgress(() => QUIET);
  await h.advance(COMPUTER_UPGRADE_PREFETCH_RECHECK_MS - 1);
  assert.deepEqual(h.asked, [], "the busy sample put it back to the ten-minute look");
  await h.advance(1 + COMPUTER_UPGRADE_PREFETCH_QUIET_MS);
  assert.deepEqual(h.asked, ["1.26.0"]);

  const busy = harness({ progress: () => BUSY });
  busy.waiter.request("1.26.0");
  await busy.advance(COMPUTER_UPGRADE_PREFETCH_GIVE_UP_MS + COMPUTER_UPGRADE_PREFETCH_RECHECK_MS);
  assert.deepEqual(busy.asked, []);
  assert.deepEqual(busy.events.map((event) => [event.outcome, event.reason]), [["skipped", "not_idle"]]);
  assert.equal(busy.waiter.state().waitingFor, null);
  // A host that cannot tell counts as not quiet.
  const unknown = harness({ progress: () => null });
  unknown.waiter.request("1.26.0");
  await unknown.advance(COMPUTER_UPGRADE_PREFETCH_RECHECK_MS);
  assert.deepEqual(unknown.asked, []);
});

test("one target at a time: a newer push replaces the waiting one; a push during the download is already_running", async () => {
  const gate: { release?: (result: ComputerUpgradePrefetchResult) => void } = {};
  const h = harness({ answer: () => new Promise((resolve) => { gate.release = resolve; }) });
  h.setProgress(() => BUSY);
  h.waiter.request("1.26.0");
  h.waiter.request("1.27.0");
  assert.equal(h.waiter.state().waitingFor, "1.27.0");
  h.setProgress(() => QUIET);
  await h.advance(COMPUTER_UPGRADE_PREFETCH_RECHECK_MS + COMPUTER_UPGRADE_PREFETCH_QUIET_MS);
  assert.deepEqual(h.asked, ["1.27.0"]);
  h.waiter.request("1.27.0");
  assert.deepEqual(h.events.map((event) => event.reason), ["already_running"]);
  gate.release!({ outcome: "skipped", reason: "cached", bytes: 0, durationMs: 1, targetVersion: "1.27.0" });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual(h.events.map((event) => event.reason), ["already_running", "cached"]);
});

test("the service busy (an upgrade or a restart under way): wait and ask again, not a result", async () => {
  let calls = 0;
  const h = harness({ answer: async (target) => (++calls === 1
    ? { outcome: "skipped", reason: "busy", bytes: 0, durationMs: 0, targetVersion: target }
    : { outcome: "ok", bytes: 1, durationMs: 1, targetVersion: target }) });
  h.waiter.request("1.26.0");
  await h.advance(COMPUTER_UPGRADE_PREFETCH_QUIET_MS);
  assert.equal(calls, 1);
  assert.equal(h.events.length, 0);
  await h.advance(COMPUTER_UPGRADE_PREFETCH_RECHECK_MS + COMPUTER_UPGRADE_PREFETCH_QUIET_MS);
  assert.equal(calls, 2);
  assert.deepEqual(h.events.map((event) => event.outcome), ["ok"]);
});

test("refused at once: not an exact version, privacy mode; a service that cannot be asked is a failure", async () => {
  const h = harness();
  for (const bad of ["../1.2.3", "1.2", "1.2.3 --yes", 7, "1.2.3-01"]) h.waiter.request(bad);
  assert.deepEqual(h.events.map((event) => event.reason), ["invalid_version", "invalid_version", "invalid_version", "invalid_version", "invalid_version"]);
  const privacy = harness({ privacy: true });
  privacy.waiter.request("1.26.0");
  assert.deepEqual(privacy.events.map((event) => event.reason), ["privacy_mode"]);
  const down = harness({ answer: async () => { throw new Error("IPC_CLIENT_CLOSED"); } });
  down.waiter.request("1.26.0");
  await down.advance(COMPUTER_UPGRADE_PREFETCH_QUIET_MS);
  assert.deepEqual(down.events.map((event) => [event.outcome, event.error_code]), [["failed", "prefetch_service_unavailable"]]);
  assert.equal(h.asked.length + privacy.asked.length, 0);
});
