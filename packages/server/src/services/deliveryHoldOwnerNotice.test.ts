import assert from "node:assert/strict";
import { readDeliveryHoldNotice, type DeliveryHoldActivityDiagnostic } from "@botiverse/raft-shared";

import {
  DELIVERY_HOLD_EPISODE_END_CONFIRM_MS,
  DELIVERY_HOLD_EPISODE_IDLE_CAP_MS,
  DELIVERY_HOLD_EPISODE_OFFLINE_CAP_MS,
  DELIVERY_HOLD_EPISODE_RESUME_MS,
  DELIVERY_HOLD_EPISODE_TOUCH_MS,
  DELIVERY_HOLD_EPISODE_UNTIL_MARGIN_MS,
  DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS,
  DeliveryHoldOwnerNotices,
  InMemoryDeliveryHoldEpisodeStore,
  decodeDeliveryHoldEpisode,
  deliveryHeldLongNoticeText,
  deliveryHoldNoticeMetadata,
  deliveryHoldRecoveredNoticeText,
  deliveryHoldEpisodeKey,
  deliveryHoldEpisodeTtlMs,
  deliveryHoldSweepAction,
  encodeDeliveryHoldEpisode,
  leftItsNotice,
  nextDeliveryHoldEpisode,
  planDeliveryHoldOwnerNotice,
  planDeliveryHoldRecovered,
  type DeliveryHoldEpisode,
  type DeliveryHoldNoticeMark,
  type DeliveryHoldObservation,
  type DeliveryHoldOwnerNoticeMessage,
  type DeliveryHoldOwnerNoticePorts,
  type DeliveryHoldNoticeEvent,
  deliveryHoldNoticeTraceAttrs,
} from "./deliveryHoldOwnerNotice";

const HOUR = 60 * 60_000;
const quota: DeliveryHoldActivityDiagnostic = { reason: "provider_limit", detail: "quota_exhausted", untilMs: 10 * HOUR, since: 0 };
const reauth: DeliveryHoldActivityDiagnostic = { reason: "credential_invalid", detail: "user_reauth", since: 0 };
const QUOTA_KEY = deliveryHoldEpisodeKey({ reason: "provider_limit", detail: "quota_exhausted" });
const frame = (hold: DeliveryHoldActivityDiagnostic | null, machineId = "m1"): DeliveryHoldObservation => ({ kind: "frame", machineId, hold });
const released: DeliveryHoldObservation = { kind: "released", machineId: "m1", evidence: true };
/** #proj-runtime:#106: a `released` that is no evidence (the wait ran out, a stop, the agent left). */
const releasedQuietly: DeliveryHoldObservation = { kind: "released", machineId: "m1", evidence: false };
const fableWeekly: DeliveryHoldActivityDiagnostic = { ...quota, model: "Fable", window: "seven_day", resetsAtMs: 10 * HOUR - 1 };

/** Apply observations at the given times; the episode as stored after each. */
function run(steps: Array<[number, DeliveryHoldObservation]>, start: DeliveryHoldEpisode | null = null): DeliveryHoldEpisode | null {
  let current = start;
  for (const [atMs, observation] of steps) {
    const step = nextDeliveryHoldEpisode(current, observation, atMs);
    if (step.write) current = step.next;
  }
  return current;
}

function plan(episodes: Array<[string, DeliveryHoldEpisode | null]>, nowMs: number, lastNotice: DeliveryHoldNoticeMark | null = null, machineOnline = true) {
  return planDeliveryHoldOwnerNotice({
    nowMs,
    machineId: "m1",
    key: QUOTA_KEY,
    machineOnline,
    episodes: episodes.flatMap(([agentId, episode]) => (episode ? [{ agentId, episode }] : [])),
    lastNotice,
  });
}

const told = (episode: DeliveryHoldEpisode, atMs: number, agentIds: string[]): DeliveryHoldEpisode => ({
  ...episode,
  notice: { atMs, recipientUserId: "owner", dmAgentId: agentIds[0]!, agentIds },
});

test("the key is the reason and detail code only", () => {
  assert.equal(QUOTA_KEY, "provider_limit:quota_exhausted");
  assert.equal(deliveryHoldEpisodeKey({ reason: "credential_invalid" }), "credential_invalid:unspecified");
});

test("#106: a provider limit's window and model join the key; a hold naming neither keeps the old key", () => {
  assert.equal(deliveryHoldEpisodeKey({ reason: "provider_limit", detail: "quota_exhausted", window: "seven_day", model: "Fable" }), "provider_limit:quota_exhausted:window=seven_day:model=fable");
  assert.equal(deliveryHoldEpisodeKey({ reason: "provider_limit", detail: "quota_exhausted", window: null, model: null }), QUOTA_KEY);
  assert.equal(deliveryHoldEpisodeKey({ reason: "provider_limit", detail: "quota_exhausted", model: "Claude Fable:1" }), "provider_limit:quota_exhausted:model=claude_fable_1", "a model name is a safe store key part");
  assert.equal(deliveryHoldEpisodeKey({ reason: "credential_invalid", detail: "user_reauth", window: "seven_day", model: "Fable" }), "credential_invalid:user_reauth", "only a provider limit has a window");
  const weekly = run([[0, frame(fableWeekly)]])!;
  assert.equal(weekly.key, "provider_limit:quota_exhausted:window=seven_day:model=fable");
  assert.equal(weekly.model, "Fable");
  assert.equal(weekly.window, "seven_day");
  assert.equal(run([[HOUR, frame({ ...fableWeekly, resetsAtMs: 11 * HOUR })]], weekly)!.firstSeenMs, 0, "a new reported reset is the same episode");
  const unnamed = run([[HOUR, frame({ ...fableWeekly, window: undefined })]], weekly)!;
  assert.equal(unnamed.firstSeenMs, 0, "the same model's hold reported without its window (a refusal read from text) continues it");
  assert.equal(unnamed.key, weekly.key, "under its first key (and notice mark)");
  assert.equal(run([[HOUR, frame(fableWeekly)]], run([[0, frame({ ...fableWeekly, window: undefined })]])!)!.firstSeenMs, 0, "and the other way round");
  const fiveHour = run([[HOUR, frame({ ...fableWeekly, window: "five_hour" })]], weekly)!;
  assert.equal(fiveHour.firstSeenMs, HOUR, "another window of the same model is a new episode");
  const opus = run([[HOUR, frame({ ...fableWeekly, model: "Opus" })]], weekly)!;
  assert.equal(opus.firstSeenMs, HOUR, "the same window of another model is a new episode");
  assert.deepEqual(plan([["a", weekly]], 2 * HOUR), { kind: "none", reason: "not_due" }, "not grouped under the plain quota key");
});

test("the key never sees untilMs or since: an episode keeps its first-seen time across them; a new key starts over", () => {
  const first = run([[1_000, frame(quota)]])!;
  assert.equal(first.firstSeenMs, 1_000);
  assert.deepEqual(nextDeliveryHoldEpisode(first, frame(quota), 1_000 + DELIVERY_HOLD_EPISODE_TOUCH_MS - 1), { write: false }, "nothing changed: no write");
  const moved = run([[2 * HOUR, frame({ ...quota, untilMs: 12 * HOUR, since: 999 })]], first)!;
  assert.equal(moved.firstSeenMs, 1_000);
  assert.equal(moved.untilMs, 12 * HOUR);
  const rekeyed = run([[3 * HOUR, frame(reauth)]], moved)!;
  assert.equal(rekeyed.firstSeenMs, 3 * HOUR, "another reason/detail is a new episode");
  assert.equal(rekeyed.key, "credential_invalid:user_reauth");
});

test("a transient rate limit under 60 s is no episode; one stated (>= 60 s) is", () => {
  assert.equal(run([[0, frame({ reason: "provider_limit", detail: "transient_rate_limit", untilMs: 30_000, since: 0 })]]), null);
  assert.notEqual(run([[0, frame({ reason: "provider_limit", detail: "transient_rate_limit", untilMs: 120_000, since: 0 })]]), null);
});

test("threshold: told once an episode is an hour old and the Computer is online", () => {
  const a = run([[0, frame(quota)]])!;
  assert.deepEqual(plan([["a", a]], HOUR - 1), { kind: "none", reason: "not_due" });
  assert.deepEqual(plan([["a", a]], HOUR, null, false), { kind: "none", reason: "offline" });
  assert.deepEqual(plan([["a", a]], HOUR), { kind: "notify", agentIds: ["a"] });
});

test("grouping: one notice names every untold agent held there an hour for the same key; not one held less, nor another key or Computer", () => {
  const a = run([[0, frame(quota)]])!;
  const b = run([[5 * 60_000, frame(quota)]])!;
  const young = run([[50 * 60_000, frame(quota)]])!;
  const other = run([[0, frame(reauth)]])!;
  const elsewhere = run([[0, frame(quota, "m2")]])!;
  assert.deepEqual(plan([["b", b], ["a", a], ["y", young], ["c", other], ["d", elsewhere]], 65 * 60_000), { kind: "notify", agentIds: ["a", "b"] });
});

test("once per episode: a told episode is not told again, even past the renotice window", () => {
  const a = told(run([[0, frame(quota)]])!, HOUR, ["a"]);
  assert.deepEqual(plan([["a", a]], HOUR + DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS + 1, { atMs: HOUR, recoveredAtMs: null }), { kind: "none", reason: "not_due" });
});

test("6 h rule: within it no new notice for that Computer and key, unless recovered was sent in between", () => {
  const later = run([[2 * HOUR, frame(quota)]])!;
  const mark: DeliveryHoldNoticeMark = { atMs: HOUR, recoveredAtMs: null };
  assert.deepEqual(plan([["b", later]], 3 * HOUR, mark), { kind: "none", reason: "renotice_window" });
  assert.deepEqual(plan([["b", later]], 3 * HOUR, { ...mark, recoveredAtMs: 2 * HOUR - 1 }), { kind: "notify", agentIds: ["b"] });
  assert.deepEqual(plan([["b", later]], HOUR + DELIVERY_HOLD_OWNER_RENOTICE_AFTER_MS, mark), { kind: "notify", agentIds: ["b"] });
});

test("a frame without a hold only marks the end pending: a held frame cancels it (same episode); still none after the confirm time ends it", () => {
  const a = run([[0, frame(quota)]])!;
  const pending = run([[30 * 60_000, frame(null)]], a)!;
  assert.equal(pending.endPendingSinceMs, 30 * 60_000);
  assert.deepEqual(plan([["a", pending]], HOUR), { kind: "none", reason: "not_due" }, "not told while its end is pending");
  const again = run([[31 * 60_000, frame(quota)]], pending)!;
  assert.equal(again.firstSeenMs, 0, "a daemon that restates it after a restart keeps the episode");
  assert.equal(again.endPendingSinceMs, null);
  assert.notEqual(run([[30 * 60_000 + DELIVERY_HOLD_EPISODE_END_CONFIRM_MS - 1, frame(null)]], pending), null);
  assert.equal(run([[30 * 60_000 + DELIVERY_HOLD_EPISODE_END_CONFIRM_MS, frame(null)]], pending), null, "confirmed: an untold episode is forgotten");
  assert.equal(run([[1, released]], a), null, "released ends at once");
  assert.equal(run([[1, releasedQuietly]], a)!.endPendingSinceMs, 1, "#106: a released without evidence only marks the end pending");
  assert.equal(run([[1, releasedQuietly], [2, frame(quota)]], a)!.firstSeenMs, 0, "a hold back soon (the legacy backoff's next failure) keeps the episode's hour");
  assert.equal(run([[1, releasedQuietly], [1 + DELIVERY_HOLD_EPISODE_END_CONFIRM_MS, frame(null)]], a), null, "confirmed: untold, forgotten");
});

test("#106: a released without evidence ends a told episode quietly: no recovered check; a later completed turn or a released with evidence ends it", () => {
  const a = told(run([[0, frame(quota)]])!, HOUR, ["a"]);
  const pending = run([[2 * HOUR, releasedQuietly]], a)!;
  assert.equal(pending.endPendingSinceMs, 2 * HOUR);
  assert.equal(leftItsNotice(a, pending), null, "no recovered notice");
  const quiet = run([[2 * HOUR + DELIVERY_HOLD_EPISODE_END_CONFIRM_MS, frame(null)]], pending)!;
  assert.equal(quiet.quietSinceMs, 2 * HOUR + DELIVERY_HOLD_EPISODE_END_CONFIRM_MS);
  assert.equal(quiet.endedAtMs, null);
  assert.equal(leftItsNotice(a, quiet), null, "no recovered notice");
  assert.deepEqual(planDeliveryHoldRecovered(a.notice!, [{ agentId: "a", episode: quiet }]), { kind: "wait" });
  assert.deepEqual(nextDeliveryHoldEpisode(quiet, releasedQuietly, 3 * HOUR), { write: false }, "another one changes nothing");
  assert.equal(run([[3 * HOUR, { kind: "turn_completed", machineId: "m1" }]], quiet)!.endedAtMs, 3 * HOUR);
  assert.equal(run([[3 * HOUR, released]], quiet)!.endedAtMs, 3 * HOUR);
  assert.equal(run([[3 * HOUR, frame(quota)]], quiet)!.notice?.atMs, HOUR, "the same hold again resumes it, still told");
});

test("a told episode's confirmed end is kept as ended; held again soon resumes it, much later starts a new one", () => {
  const a = told(run([[0, frame(quota)]])!, HOUR, ["a"]);
  const ended = run([[90 * 60_000, released]], a)!;
  assert.equal(ended.endedAtMs, 90 * 60_000);
  assert.equal(leftItsNotice(a, ended), a.notice, "ending it is due a recovered check");
  assert.equal(leftItsNotice(ended, null), null, "an ended one already ran its check");
  const resumed = run([[90 * 60_000 + DELIVERY_HOLD_EPISODE_RESUME_MS - 1, frame(quota)]], ended)!;
  assert.equal(resumed.endedAtMs, null);
  assert.equal(resumed.notice?.atMs, HOUR);
  const fresh = run([[90 * 60_000 + DELIVERY_HOLD_EPISODE_RESUME_MS, frame(quota)]], ended)!;
  assert.equal(fresh.notice, null);
});

test("offline keeps the record: until untilMs plus the margin, or 7 days without one; a move ends it", () => {
  const a = run([[0, frame(quota)]])!;
  assert.equal(deliveryHoldEpisodeTtlMs(a, 0), 10 * HOUR + DELIVERY_HOLD_EPISODE_UNTIL_MARGIN_MS);
  assert.equal(deliveryHoldEpisodeTtlMs({ ...a, untilMs: 1 }, 5 * HOUR), DELIVERY_HOLD_EPISODE_IDLE_CAP_MS, "a passed untilMs keeps at least the idle cap");
  assert.equal(deliveryHoldEpisodeTtlMs(run([[0, frame(reauth)]]), 0), DELIVERY_HOLD_EPISODE_OFFLINE_CAP_MS);
  assert.deepEqual(nextDeliveryHoldEpisode(a, { kind: "moved", machineId: "m2" }, 1), { write: true, next: null });
  assert.deepEqual(nextDeliveryHoldEpisode(a, { kind: "moved", machineId: "m1" }, 1), { write: false });
});

test("sweep (Computer connected): refresh while the hold is stored, end quietly after the idle cap without it, confirm a pending end quietly", () => {
  const a = run([[0, frame(quota)]])!;
  assert.equal(deliveryHoldSweepAction(a, DELIVERY_HOLD_EPISODE_TOUCH_MS, true), "refresh");
  assert.equal(deliveryHoldSweepAction(a, DELIVERY_HOLD_EPISODE_IDLE_CAP_MS - 1, false), "keep");
  assert.equal(deliveryHoldSweepAction(a, DELIVERY_HOLD_EPISODE_IDLE_CAP_MS, false), "end_quietly");
  const pending = { ...a, endPendingSinceMs: 0 };
  assert.equal(deliveryHoldSweepAction(pending, DELIVERY_HOLD_EPISODE_END_CONFIRM_MS, true), "keep", "the server still stores it");
  assert.equal(deliveryHoldSweepAction(pending, DELIVERY_HOLD_EPISODE_END_CONFIRM_MS - 1, false), "keep");
  assert.equal(deliveryHoldSweepAction(pending, DELIVERY_HOLD_EPISODE_END_CONFIRM_MS, false), "end_quietly");
  assert.equal(deliveryHoldSweepAction({ ...a, notice: told(a, HOUR, ["a"]).notice, quietSinceMs: 0 }, DELIVERY_HOLD_EPISODE_IDLE_CAP_MS * 10, false), "keep", "a quiet one waits for evidence or the same hold");
});

test("recovered only with evidence: a told episode that just stops being stated goes quiet (still held for its notice); the same hold resumes it; released or a completed turn ends it", () => {
  const a = told(run([[0, frame(quota)]])!, HOUR, ["a"]);
  const quiet = run([[2 * HOUR, frame(null)], [2 * HOUR + DELIVERY_HOLD_EPISODE_END_CONFIRM_MS, frame(null)]], a)!;
  assert.equal(quiet.quietSinceMs, 2 * HOUR + DELIVERY_HOLD_EPISODE_END_CONFIRM_MS);
  assert.equal(quiet.endedAtMs, null);
  assert.equal(leftItsNotice(a, quiet), null, "no recovered check: no evidence");
  assert.deepEqual(planDeliveryHoldRecovered(a.notice!, [{ agentId: "a", episode: quiet }]), { kind: "wait" });
  assert.deepEqual(nextDeliveryHoldEpisode(quiet, frame(null), 10 * HOUR), { write: false }, "more frames without it change nothing");
  // Days later (a quiet agent, a restarted daemon), the same hold: the original episode, still told.
  const resumed = run([[3 * 24 * HOUR, frame(quota)]], quiet)!;
  assert.equal(resumed.firstSeenMs, 0);
  assert.equal(resumed.notice?.atMs, HOUR);
  assert.equal(resumed.quietSinceMs, null);
  assert.deepEqual(plan([["a", resumed]], 3 * 24 * HOUR), { kind: "none", reason: "not_due" }, "not told again");
  // Evidence ends it.
  assert.equal(run([[3 * HOUR, { kind: "turn_completed", machineId: "m1" }]], quiet)!.endedAtMs, 3 * HOUR);
  assert.equal(run([[3 * HOUR, released]], quiet)!.endedAtMs, 3 * HOUR);
  assert.deepEqual(nextDeliveryHoldEpisode(a, { kind: "turn_completed", machineId: "m1" }, 3 * HOUR), { write: false }, "a turn while the hold is still stated is no evidence");
});

test("recovered: due once no agent of the notice is held under it; names those whose hold ended", () => {
  const notice = { atMs: HOUR, recipientUserId: "owner", dmAgentId: "a", agentIds: ["a", "b", "c"] };
  const a = { ...told(run([[0, frame(quota)]])!, HOUR, notice.agentIds), notice, endedAtMs: 2 * HOUR };
  const bHeld = { ...told(run([[2 * HOUR, frame(quota)]])!, HOUR, notice.agentIds), notice, endPendingSinceMs: 2 * HOUR };
  assert.deepEqual(planDeliveryHoldRecovered(notice, [{ agentId: "a", episode: a }, { agentId: "b", episode: bHeld }, { agentId: "c", episode: null }]), { kind: "wait" }, "a pending end still counts as held");
  const bEnded = { ...bHeld, endPendingSinceMs: null, endedAtMs: 2 * HOUR + 1 };
  assert.deepEqual(planDeliveryHoldRecovered(notice, [{ agentId: "a", episode: a }, { agentId: "b", episode: bEnded }, { agentId: "c", episode: null }]), { kind: "recovered", agentIds: ["a", "b"] });
});

test("an episode survives its stored form", () => {
  const a = told({ ...run([[0, frame(quota)]])!, endPendingSinceMs: 5 }, HOUR, ["a"]);
  assert.deepEqual(decodeDeliveryHoldEpisode(encodeDeliveryHoldEpisode(a)), a);
  const scoped = run([[0, frame(fableWeekly)]])!;
  assert.deepEqual(decodeDeliveryHoldEpisode(encodeDeliveryHoldEpisode(scoped)), scoped);
  // One stored before #106 (no window or model): read as unscoped, with the key it had.
  const { window: _window, model: _model, ...before } = a;
  assert.deepEqual(decodeDeliveryHoldEpisode(JSON.stringify(before)), a);
  assert.equal(decodeDeliveryHoldEpisode(encodeDeliveryHoldEpisode(null)), null);
  assert.equal(decodeDeliveryHoldEpisode("{"), undefined);
});

test("the long-hold text names the Computer, agents, cause, model and reset", () => {
  assert.equal(deliveryHeldLongNoticeText({
    computerName: "Studio",
    agents: [{ id: "a", name: "alice", runtime: "codex", model: "gpt-5" }, { id: "b", name: "bob", runtime: "codex", model: "gpt-5" }],
    reason: "provider_limit",
    detail: "quota_exhausted",
    window: null,
    model: null,
    untilMs: Date.UTC(2026, 10, 24, 15, 30),
  }), [
    "@alice and @bob on the computer \"Studio\" have not been able to reply for over an hour: the account they use has reached its usage limit.",
    "Model: Codex CLI gpt-5.",
    "The limit should reset around 2026-11-24 15:30 UTC. Messages are kept and will be delivered then; or move the agents to another computer.",
  ].join("\n"));
});

test("#106: the long-hold text names a model's own window, or the window the provider named", () => {
  const base = {
    computerName: "Studio",
    agents: [{ id: "a", name: "alice", runtime: "claude", model: "fable" }],
    reason: "provider_limit" as const,
    detail: "quota_exhausted" as const,
    untilMs: null,
  };
  const first = (text: string) => text.split("\n")[0];
  assert.equal(first(deliveryHeldLongNoticeText({ ...base, window: "seven_day", model: "Fable" })), "@alice on the computer \"Studio\" has not been able to reply for over an hour: the account they use has reached its Fable weekly limit.");
  assert.equal(first(deliveryHeldLongNoticeText({ ...base, window: null, model: "Fable" })), "@alice on the computer \"Studio\" has not been able to reply for over an hour: the account they use has reached its Fable weekly limit.");
  assert.equal(first(deliveryHeldLongNoticeText({ ...base, window: "five_hour", model: null })), "@alice on the computer \"Studio\" has not been able to reply for over an hour: the account they use has reached its 5-hour usage limit.");
});

test("both notices carry the facts of their English text as actionMetadata (shared DeliveryHoldNotice)", () => {
  const untilMs = Date.UTC(2026, 10, 24, 15, 30);
  const agents = [{ id: "a", name: "alice", runtime: "claude", model: "opus" }, { id: "b", name: "bob", runtime: "claude", model: null }];
  const held: Extract<DeliveryHoldOwnerNoticeMessage, { kind: "delivery_held_long" }> = { kind: "delivery_held_long", computerName: "Studio", agents, reason: "provider_limit", detail: "quota_exhausted", window: "seven_day", model: "Fable", untilMs };
  // The record is unchanged (agents, notifications and older clients read it).
  assert.equal(deliveryHeldLongNoticeText(held), [
    "@alice and @bob on the computer \"Studio\" have not been able to reply for over an hour: the account they use has reached its Fable weekly limit.",
    "Model: Claude Code opus, Claude Code.",
    "The limit should reset around 2026-11-24 15:30 UTC. Messages are kept and will be delivered then; or move the agents to another computer.",
  ].join("\n"));
  const heldMetadata = deliveryHoldNoticeMetadata(held);
  assert.deepEqual(heldMetadata, {
    kind: "delivery-hold-notice",
    version: 1,
    notice: "held_long",
    computerName: "Studio",
    agents,
    reason: "provider_limit",
    detail: "quota_exhausted",
    window: "seven_day",
    model: "Fable",
    untilMs,
  });
  assert.deepEqual(readDeliveryHoldNotice(heldMetadata), heldMetadata, "what the server writes, the shared reader reads back");

  const noticeAtMs = Date.UTC(2026, 10, 24, 9, 5);
  const recovered: Extract<DeliveryHoldOwnerNoticeMessage, { kind: "delivery_hold_recovered" }> = { kind: "delivery_hold_recovered", computerName: "Studio", agents: [{ id: "a", name: "alice" }], noticeAtMs };
  assert.equal(deliveryHoldRecoveredNoticeText(recovered), "Update on the notice of 2026-11-24 09:05 UTC: @alice on the computer \"Studio\" can reply again.");
  const recoveredMetadata = deliveryHoldNoticeMetadata(recovered);
  assert.deepEqual(recoveredMetadata, { kind: "delivery-hold-notice", version: 1, notice: "recovered", computerName: "Studio", agents: [{ id: "a", name: "alice" }], noticeAtMs });
  assert.deepEqual(readDeliveryHoldNotice(recoveredMetadata), recoveredMetadata);
});

// ── Coordinator, on the in-process store ──

function coordinator(store: InMemoryDeliveryHoldEpisodeStore, clock: { now: number }, posts: DeliveryHoldOwnerNoticeMessage[], overrides: Partial<DeliveryHoldOwnerNoticePorts> = {}) {
  return new DeliveryHoldOwnerNotices({
    store,
    now: () => clock.now,
    machineOnline: () => true,
    localMachineIds: () => ["m1"],
    stillHeld: async () => true,
    loadFacts: async (_machineId, agentIds) => ({ computerName: "Studio", recipientUserId: "owner", agents: agentIds.map((id) => ({ id, name: id, runtime: "codex", model: null })) }),
    post: async ({ dmAgentIds, message }) => {
      posts.push(message);
      return dmAgentIds[0] ?? null;
    },
    warn: () => {},
    ...overrides,
  });
}

const settle = async () => {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test("coordinator: a failed post gives the mark back, and the retry backs off", async () => {
  const clock = { now: 0 };
  const store = new InMemoryDeliveryHoldEpisodeStore(() => clock.now);
  const posts: DeliveryHoldOwnerNoticeMessage[] = [];
  let attempts = 0;
  let failing = true;
  const c = coordinator(store, clock, posts, {
    post: async ({ dmAgentIds, message }) => {
      attempts += 1;
      if (failing) return null;
      posts.push(message);
      return dmAgentIds[0] ?? null;
    },
  });
  c.observe("a", frame(quota));
  await settle();
  clock.now = HOUR;
  await c.sweep();
  assert.equal(attempts, 1);
  assert.equal((await store.getNoticeMark("m1", QUOTA_KEY))?.value, null, "given back");
  assert.equal((await store.getEpisode("a"))?.value?.notice, null);
  clock.now = HOUR + 60_000;
  await c.sweep();
  assert.equal(attempts, 1, "not before the backoff");
  clock.now = HOUR + 5 * 60_000;
  await c.sweep();
  assert.equal(attempts, 2);
  clock.now = HOUR + 10 * 60_000;
  await c.sweep();
  assert.equal(attempts, 2, "the delay doubled");
  failing = false;
  clock.now = HOUR + 15 * 60_000;
  await c.sweep();
  assert.deepEqual(posts.map((post) => post.kind), ["delivery_held_long"]);
});

test("coordinator: a failed recovered post keeps the renotice window closed and is tried again", async () => {
  const clock = { now: 0 };
  const store = new InMemoryDeliveryHoldEpisodeStore(() => clock.now);
  const posts: DeliveryHoldOwnerNoticeMessage[] = [];
  let recoveredFails = true;
  const c = coordinator(store, clock, posts, {
    post: async ({ dmAgentIds, message }) => {
      if (message.kind === "delivery_hold_recovered" && recoveredFails) return null;
      posts.push(message);
      return dmAgentIds[0] ?? null;
    },
  });
  c.observe("a", frame(quota));
  await settle();
  clock.now = HOUR;
  await c.sweep();
  c.observe("a", released);
  await settle();
  assert.deepEqual(posts.map((post) => post.kind), ["delivery_held_long"]);
  assert.equal((await store.getNoticeMark("m1", QUOTA_KEY))?.value?.recoveredAtMs, null, "the window stays closed");
  assert.equal((await store.getEpisode("a"))?.value?.endedAtMs, HOUR, "kept for the retry");
  recoveredFails = false;
  clock.now = HOUR + 5 * 60_000;
  await c.sweep();
  assert.deepEqual(posts.map((post) => post.kind), ["delivery_held_long", "delivery_hold_recovered"]);
  assert.equal((await store.getNoticeMark("m1", QUOTA_KEY))?.value?.recoveredAtMs, HOUR + 5 * 60_000);
  assert.equal((await store.getEpisode("a"))?.value ?? null, null);
});

test("coordinator: each notice posted or failed is recorded for telemetry, with its cause", async () => {
  const clock = { now: 0 };
  const store = new InMemoryDeliveryHoldEpisodeStore(() => clock.now);
  const posts: DeliveryHoldOwnerNoticeMessage[] = [];
  const events: DeliveryHoldNoticeEvent[] = [];
  let failing = true;
  let recoveredRejects = true;
  const c = coordinator(store, clock, posts, {
    post: async ({ dmAgentIds, message }) => {
      if (failing) return null;
      if (message.kind === "delivery_hold_recovered" && recoveredRejects) throw new Error("db down");
      posts.push(message);
      return dmAgentIds[0] ?? null;
    },
    recordNotice: (event) => {
      events.push(event);
      throw new Error("sink down");
    },
  });
  c.observe("a", frame(fableWeekly));
  await settle();
  clock.now = HOUR;
  await c.sweep();
  failing = false;
  clock.now = HOUR + 5 * 60_000;
  await c.sweep();
  c.observe("a", released);
  await settle();
  recoveredRejects = false;
  clock.now = HOUR + 10 * 60_000;
  await c.sweep();
  const key = deliveryHoldEpisodeKey(fableWeekly);
  assert.deepEqual(events.map((event) => `${event.kind}:${event.outcome}`), ["held_long:failed", "held_long:sent", "recovered:failed", "recovered:sent"]);
  assert.deepEqual(posts.map((post) => post.kind), ["delivery_held_long", "delivery_hold_recovered"], "a throwing sink changes nothing");
  assert.deepEqual(deliveryHoldNoticeTraceAttrs(events[1]!), {
    kind: "held_long",
    outcome: "sent",
    machine_id: "m1",
    episode_key: key,
    agent_count: 1,
    recipient_user_id: "owner",
    reason: "provider_limit",
    detail: "quota_exhausted",
    window: "seven_day",
    model: "Fable",
  });
  assert.deepEqual(deliveryHoldNoticeTraceAttrs(events[3]!), {
    kind: "recovered",
    outcome: "sent",
    machine_id: "m1",
    episode_key: key,
    agent_count: 1,
    recipient_user_id: "owner",
    notice_at_ms: HOUR + 5 * 60_000,
  });
});

test("coordinator: two replicas on one store send one notice", async () => {
  const clock = { now: 0 };
  const store = new InMemoryDeliveryHoldEpisodeStore(() => clock.now);
  const posts: DeliveryHoldOwnerNoticeMessage[] = [];
  const one = coordinator(store, clock, posts);
  const two = coordinator(store, clock, posts);
  one.observe("a", frame(quota));
  two.observe("b", frame(quota));
  await settle();
  clock.now = HOUR;
  one.observe("a", frame(quota));
  two.observe("b", frame(quota));
  await Promise.all([one.sweep(), two.sweep()]);
  await settle();
  assert.equal(posts.length, 1);
  assert.deepEqual((posts[0] as { agents: Array<{ id: string }> }).agents.map((agent) => agent.id), ["a", "b"]);
});

test("coordinator: the sweep keeps a silent episode alive while the hold is stored, and ends it quietly after the idle cap once it is not", async () => {
  const clock = { now: 0 };
  const store = new InMemoryDeliveryHoldEpisodeStore(() => clock.now);
  const posts: DeliveryHoldOwnerNoticeMessage[] = [];
  let stored = true;
  const c = coordinator(store, clock, posts, { stillHeld: async () => stored });
  c.observe("a", frame(reauth));
  await settle();
  for (clock.now = 0; clock.now <= 4 * HOUR; clock.now += 5 * 60_000) await c.sweep();
  assert.equal(posts.length, 1, "one notice for the whole silent hold");
  stored = false;
  for (const end = clock.now + DELIVERY_HOLD_EPISODE_IDLE_CAP_MS; clock.now <= end; clock.now += 5 * 60_000) await c.sweep();
  assert.notEqual((await store.getEpisode("a"))?.value?.quietSinceMs ?? null, null, "kept quiet, not forgotten");
  assert.equal(posts.length, 1, "no recovered notice without evidence");
  assert.equal((await store.getNoticeMark("m1", deliveryHoldEpisodeKey({ reason: "credential_invalid", detail: "user_reauth" })))?.value?.recoveredAtMs, null, "the window stays closed");
});
