import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { serverMembers } from "../../db/schema";
import { isRedisAvailable } from "../../redis";
import { dbTest } from "../../test/integration/dbTest";
import {
  NOTIFICATION_BADGE_MAX,
  __resetNotificationBadgesForTests,
  __setNotificationBadgeClockForTests,
  __setNotificationBadgeLoaderForTests,
  __setNotificationBadgeRecheckSleepForTests,
  BADGE_TRIGGER_RECHECKS,
  alertBadge,
  badgeSnapshotBody,
  pushBadgeFields,
  serverReadSeqOf,
  badgeTraceAttrs,
  loadBadgeStaleRef,
  rememberBadgeStaleRef,
  loadLastSentBadges,
  loadNotificationBadges,
  rememberSentBadge,
  serverBadgeOf,
  triggerOutcome,
  type BadgeLoadDetail,
  type BadgeTrigger,
} from "./badge";

beforeEach(() => {
  __resetNotificationBadgesForTests();
});

afterEach(() => {
  __resetNotificationBadgesForTests();
});

describe("alertBadge", () => {
  test("an unknown badge stays unknown; an alert never carries 0", () => {
    assert.equal(alertBadge(undefined), undefined);
    assert.equal(alertBadge(0), 1);
    assert.equal(alertBadge(1), 1);
    assert.equal(alertBadge(42), 42);
  });
});

describe("badgeTraceAttrs", () => {
  test("carries the kind, the number sent, the 0->1 floor and the last sent value; unknowns are absent", () => {
    assert.deepEqual(badgeTraceAttrs("alert", 0, alertBadge(0), 3), { push_kind: "alert", badge: 1, badge_unavailable: false, badge_floor_applied: true, badge_prev_sent: 3 });
    assert.deepEqual(badgeTraceAttrs("alert", 5, alertBadge(5), undefined), { push_kind: "alert", badge: 5, badge_unavailable: false, badge_floor_applied: false });
    assert.deepEqual(badgeTraceAttrs("alert", undefined, alertBadge(undefined), 2), { push_kind: "alert", badge_unavailable: true, badge_floor_applied: false, badge_prev_sent: 2 });
    assert.deepEqual(badgeTraceAttrs("sync", 0, 0, 4), { push_kind: "sync", badge: 0, badge_unavailable: false, badge_floor_applied: false, badge_prev_sent: 4 });
    assert.deepEqual(badgeTraceAttrs("retract", undefined, undefined, undefined), { push_kind: "retract", badge_unavailable: true, badge_floor_applied: false });
  });

  test("with the computed badge: badge_version (computedAt) and badge_total (before the alert floor)", () => {
    assert.deepEqual(badgeTraceAttrs("alert", 0, alertBadge(0), undefined, { computedAt: 1_764_300_000_000, total: 0 }), {
      push_kind: "alert", badge: 1, badge_unavailable: false, badge_floor_applied: true, badge_version: 1_764_300_000_000, badge_total: 0,
    });
  });
});

describe("last sent badge (local fallback)", () => {
  test("runs without Redis in unit tests", () => {
    assert.equal(isRedisAvailable(), false);
  });

  test("remembers per user; unknown users and undefined badges are absent", async () => {
    assert.deepEqual([...await loadLastSentBadges(["u1", "u2"])], []);
    await rememberSentBadge("u1", 3);
    await rememberSentBadge("u2", undefined);
    assert.deepEqual([...await loadLastSentBadges(["u1", "u2", "u1"])], [["u1", 3]]);
    await rememberSentBadge("u1", 0);
    assert.deepEqual([...await loadLastSentBadges(["u1"])], [["u1", 0]]);
    assert.deepEqual([...await loadLastSentBadges([])], []);
  });
});

dbTest("loadNotificationBadges sums servers not at none, caps at 9999, and isolates a failing user", async ({ db, seed }) => {
  const owner = await seed.human();
  const capped = await seed.human();
  const failing = await seed.human();
  const loner = await seed.human();
  const counted = await seed.server({ owner, members: [capped, failing], name: "Counted" });
  const silenced = await seed.server({ owner, members: [capped], name: "Silenced" });
  await db.update(serverMembers)
    .set({ serverPushMode: "none" })
    .where(and(eq(serverMembers.serverId, silenced.id), eq(serverMembers.userId, owner.id)));
  await db.update(serverMembers)
    .set({ serverPushMode: "mentions" })
    .where(and(eq(serverMembers.serverId, silenced.id), eq(serverMembers.userId, capped.id)));

  const calls = new Map<string, string[]>();
  __setNotificationBadgeLoaderForTests(async (userId, serverIds) => {
    calls.set(userId, [...serverIds].sort());
    if (userId === failing.id) throw new Error("risingwave down");
    const first = (value: number) => new Map(serverIds.slice(0, 1).map((serverId) => [serverId, value]));
    if (userId === capped.id) return first(20_000);
    if (userId === owner.id) return first(4.7);
    return first(-3);
  });

  const badges = await loadNotificationBadges([owner.id, capped.id, failing.id, loner.id, owner.id], db);

  // The owner's `none` server is left out; a `mentions` server still counts.
  assert.deepEqual(calls.get(owner.id), [counted.id]);
  assert.deepEqual(calls.get(capped.id), [counted.id, silenced.id].sort());
  assert.deepEqual(calls.get(loner.id), []);
  assert.equal(calls.size, 4, "each user loaded once");

  assert.equal(badges.get(owner.id)?.total, 4);
  // serverBadge: the push's server's own term; a server at none reads 0.
  assert.equal(serverBadgeOf(badges.get(owner.id), counted.id), 4);
  assert.equal(serverBadgeOf(badges.get(owner.id), silenced.id), 0);
  assert.equal(serverBadgeOf(undefined, counted.id), undefined);
  assert.equal(badges.get(capped.id)?.total, NOTIFICATION_BADGE_MAX);
  assert.equal(NOTIFICATION_BADGE_MAX, 9_999);
  assert.equal(badges.has(failing.id), true);
  assert.equal(badges.get(failing.id), undefined, "an unreadable badge is undefined for that user only");
  assert.equal(badges.get(loner.id)?.total, 0);

  assert.deepEqual([...await loadNotificationBadges([], db)], []);
});

describe("badge stale reference (telemetry only, local fallback)", () => {
  test("defaults to the last sent badge, lowers when remembered, and is discarded when the last sent badge changes", async () => {
    assert.equal(await loadBadgeStaleRef("u1", 5), 5);
    await rememberBadgeStaleRef("u1", 5, 2);
    assert.equal(await loadBadgeStaleRef("u1", 5), 2);
    assert.equal(await loadBadgeStaleRef("u1", 6), 6, "a newer push reset the phone's badge");
    await rememberBadgeStaleRef("u1", 5, 2);
    await rememberSentBadge("u1", 5);
    assert.equal(await loadBadgeStaleRef("u1", 5), 5, "a new push with the same number restarts the reference");
    assert.deepEqual([...await loadLastSentBadges(["u2"])], [], "remembering a reference never writes the send path's key");
    await rememberBadgeStaleRef("u2", 4, 1);
    assert.deepEqual([...await loadLastSentBadges(["u2"])], []);
  });
});

dbTest("computedAt is read before the reads; readSeq comes with each server's term (badge contract §2–§3)", async ({ db, seed }) => {
  const owner = await seed.human();
  const a = await seed.server({ owner, name: "A" });
  const b = await seed.server({ owner, name: "B" });
  let clock = 1_000;
  const events: string[] = [];
  __setNotificationBadgeClockForTests(() => { events.push("clock"); return clock; });
  __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => {
    events.push("read");
    clock = 2_000; // time moves on while RisingWave is read
    return new Map(serverIds.map((serverId) => [serverId, serverId === a.id ? { count: 3, readSeq: 41 } : { count: 2, readSeq: 0 }]));
  });
  const badge = (await loadNotificationBadges([owner.id], db)).get(owner.id)!;
  assert.deepEqual(events, ["clock", "read"], "stamped before the read");
  assert.equal(badge.computedAt, 1_000, "the stamp is never later than the data");
  assert.equal(badge.total, 5);
  assert.equal(serverReadSeqOf(badge, a.id), 41);
  assert.equal(serverReadSeqOf(badge, b.id), 0);
  assert.equal(serverReadSeqOf(badge, "elsewhere"), 0);
  assert.equal(serverReadSeqOf(undefined, a.id), undefined);
  assert.deepEqual(pushBadgeFields(badge, a.id), { computedAt: 1_000, serverBadge: 3, readSeq: 41 });
  assert.deepEqual(pushBadgeFields(undefined, a.id), {}, "an unreadable badge sends no version");
  const body = badgeSnapshotBody(badge);
  assert.equal(body.computedAt, 1_000);
  assert.equal(body.total, 5);
  assert.deepEqual([...body.byServer].sort((x, y) => x.serverId.localeCompare(y.serverId)), [
    { serverId: a.id, count: 3, readSeq: 41 },
    { serverId: b.id, count: 2, readSeq: 0 },
  ].sort((x, y) => x.serverId.localeCompare(y.serverId)));
  assert.deepEqual(Object.keys(body).sort(), ["byServer", "computedAt", "total"], "counts only: no names");
});

dbTest("a server the person left or was removed from, or set to none, is absent from the next snapshot", async ({ db, seed }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const kept = await seed.server({ owner, members: [member], name: "Kept" });
  const left = await seed.server({ owner, members: [member], name: "Left" });
  const silenced = await seed.server({ owner, members: [member], name: "Silenced" });
  __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => new Map(serverIds.map((serverId) => [serverId, { count: 1, readSeq: 7 }])));
  const before = badgeSnapshotBody((await loadNotificationBadges([member.id], db)).get(member.id)!);
  assert.deepEqual(before.byServer.map((term) => term.serverId).sort(), [kept.id, left.id, silenced.id].sort());
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, left.id), eq(serverMembers.userId, member.id)));
  await db.update(serverMembers).set({ serverPushMode: "none" })
    .where(and(eq(serverMembers.serverId, silenced.id), eq(serverMembers.userId, member.id)));
  const after = badgeSnapshotBody((await loadNotificationBadges([member.id], db)).get(member.id)!);
  assert.deepEqual(after.byServer.map((term) => term.serverId), [kept.id]);
  assert.equal(after.total, 1);
  assert.ok(after.computedAt >= before.computedAt);
});

dbTest("a test loader's bare number is a count with readSeq 0", async ({ db, seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => new Map(serverIds.map((serverId) => [serverId, 4])));
  const badge = (await loadNotificationBadges([owner.id], db)).get(owner.id)!;
  assert.deepEqual(pushBadgeFields(badge, server.id), { computedAt: badge.computedAt, serverBadge: 4, readSeq: 0 });
});

describe("triggerOutcome (one snapshot decides counted or not)", () => {
  test("in the snapshot when the conversation's newest seq reached it; otherwise added, read past, or unknown", () => {
    const trigger = { seq: 100 };
    assert.equal(triggerOutcome(undefined, trigger), "counted", "a source that does not lag already counts it");
    assert.equal(triggerOutcome({ targetLatestSeq: 100, rowLastReadSeq: 40, rowExcluded: false }, trigger), "counted");
    assert.equal(triggerOutcome({ targetLatestSeq: 130, rowLastReadSeq: null, rowExcluded: false }, trigger), "counted");
    assert.equal(triggerOutcome({ targetLatestSeq: 99, rowLastReadSeq: 40, rowExcluded: false }, trigger), "added");
    assert.equal(triggerOutcome({ targetLatestSeq: null, rowLastReadSeq: 0, rowExcluded: false }, trigger), "added");
    assert.equal(triggerOutcome({ targetLatestSeq: 99, rowLastReadSeq: 100, rowExcluded: false }, trigger), "read");
    assert.equal(triggerOutcome({ targetLatestSeq: 99, rowLastReadSeq: null, rowExcluded: false }, trigger), "unknown");
    assert.equal(triggerOutcome({ targetLatestSeq: 99, rowLastReadSeq: null, rowExcluded: true }, trigger), "excluded", "a row the totals never count (mention-only, subtracted)");
    assert.equal(triggerOutcome({ targetLatestSeq: 100, rowLastReadSeq: null, rowExcluded: true }, trigger), "counted");
    assert.equal(triggerOutcome({ targetLatestSeq: 99, rowLastReadSeq: 40, rowExcluded: true }, trigger), "added", "a counted row next to an excluded one still counts");
  });
});

describe("badgeTraceAttrs with a trigger recheck", () => {
  test("recompute_wait_ms when it read again; badge_omitted_reason only when no badge went", () => {
    assert.deepEqual(badgeTraceAttrs("alert", undefined, alertBadge(undefined), undefined, undefined, { recomputeWaitMs: 131.6, omittedReason: "rw_behind" }), {
      push_kind: "alert", badge_unavailable: true, badge_floor_applied: false, recompute_wait_ms: 132, badge_omitted_reason: "rw_behind",
    });
    assert.deepEqual(badgeTraceAttrs("alert", 4, alertBadge(4), undefined, { computedAt: 1, total: 4 }, { recomputeWaitMs: 60 }), {
      push_kind: "alert", badge: 4, badge_unavailable: false, badge_floor_applied: false, badge_version: 1, badge_total: 4, recompute_wait_ms: 60,
    });
    assert.equal(badgeTraceAttrs("alert", undefined, alertBadge(undefined), undefined, undefined, { omittedReason: "load_timeout" }).badge_omitted_reason, "load_timeout");
    assert.equal(badgeTraceAttrs("alert", 4, alertBadge(4), undefined, undefined, { omittedReason: "load_timeout" }).badge_omitted_reason, undefined, "never with a badge sent");
    assert.deepEqual(badgeTraceAttrs("alert", 4, alertBadge(4), undefined, undefined, {}), {
      push_kind: "alert", badge: 4, badge_unavailable: false, badge_floor_applied: false,
    });
  });
});

describe("the alert's own message (badge trigger)", () => {
  const TARGET = "00000000-0000-4000-8000-00000000c0de";

  async function twoServers(seed: any) {
    const owner = await seed.human();
    const alerted = await seed.server({ owner, name: "Alerted" });
    const other = await seed.server({ owner, name: "Other" });
    return { owner, alerted, other };
  }

  function load(db: any, userId: string, trigger: BadgeTrigger) {
    const details = new Map<string, BadgeLoadDetail>();
    return loadNotificationBadges([userId], db, (id, _badge, detail) => { details.set(id, detail); }, { triggers: new Map([[userId, trigger]]) })
      .then((badges) => ({ badge: badges.get(userId), detail: details.get(userId)! }));
  }

  dbTest("not yet in RisingWave's total: the badge includes it, on its server's term", async ({ db, seed }) => {
    const { owner, alerted, other } = await twoServers(seed);
    const asked: Array<BadgeTrigger | undefined> = [];
    __setNotificationBadgeLoaderForTests(async (_userId, serverIds, trigger) => {
      asked.push(trigger);
      // The snapshot's total (3) does not have seq 100 yet: the conversation's newest is 99.
      return new Map(serverIds.map((serverId) => [serverId, serverId === alerted.id
        ? { count: 3, readSeq: 7, trigger: { targetLatestSeq: 99, rowLastReadSeq: 95, rowExcluded: false } }
        : { count: 2, readSeq: 0 }]));
    });
    const { badge, detail } = await load(db, owner.id, { serverId: alerted.id, targetId: TARGET, seq: 100, unread: 1 });
    assert.deepEqual(asked, [{ serverId: alerted.id, targetId: TARGET, seq: 100, unread: 1 }], "one read, with the trigger");
    assert.equal(badge?.total, 6, "3 + 2 + the alert's own message");
    assert.equal(serverBadgeOf(badge, alerted.id), 4);
    assert.equal(serverBadgeOf(badge, other.id), 2);
    assert.equal(serverReadSeqOf(badge, alerted.id), 7, "readSeq is the snapshot's, unchanged");
    assert.equal(detail.trigger, "added");
    assert.equal(detail.recomputeWaitMs, undefined, "no recheck");
  });

  dbTest("already in RisingWave's total: not counted twice", async ({ db, seed }) => {
    const { owner, alerted } = await twoServers(seed);
    __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => new Map(serverIds.map((serverId) => [serverId, serverId === alerted.id
      ? { count: 4, readSeq: 7, trigger: { targetLatestSeq: 100, rowLastReadSeq: 95, rowExcluded: false } }
      : { count: 2, readSeq: 0 }])));
    const { badge, detail } = await load(db, owner.id, { serverId: alerted.id, targetId: TARGET, seq: 100, unread: 1 });
    assert.equal(badge?.total, 6);
    assert.equal(serverBadgeOf(badge, alerted.id), 4);
    assert.equal(detail.trigger, "counted");
  });

  dbTest("read past it already: adds nothing", async ({ db, seed }) => {
    const { owner, alerted } = await twoServers(seed);
    __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => new Map(serverIds.map((serverId) => [serverId, serverId === alerted.id
      ? { count: 0, readSeq: 9, trigger: { targetLatestSeq: 99, rowLastReadSeq: 100, rowExcluded: false } }
      : { count: 0, readSeq: 0 }])));
    const { badge, detail } = await load(db, owner.id, { serverId: alerted.id, targetId: TARGET, seq: 100, unread: 1 });
    assert.equal(badge?.total, 0);
    assert.equal(detail.trigger, "read");
  });

  dbTest("a mention-only Activity row (the totals sum it as 0): adds nothing, badge as read, no recheck", async ({ db, seed }) => {
    const { owner, alerted } = await twoServers(seed);
    let reads = 0;
    __setNotificationBadgeRecheckSleepForTests(async () => undefined);
    __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => {
      reads += 1;
      return new Map(serverIds.map((serverId) => [serverId, serverId === alerted.id
        ? { count: 3, readSeq: 0, trigger: { targetLatestSeq: 99, rowLastReadSeq: null, rowExcluded: true } }
        : { count: 1, readSeq: 0 }]));
    });
    const { badge, detail } = await load(db, owner.id, { serverId: alerted.id, targetId: TARGET, seq: 100, unread: 1 });
    assert.equal(reads, 1, "decided from the first read");
    assert.equal(badge?.total, 4, "3 + 1, nothing added");
    assert.equal(detail.trigger, "excluded");
    assert.equal(detail.omittedReason, undefined);
    assert.equal(detail.recomputeWaitMs, undefined);
  });

  dbTest("cannot tell and RisingWave stays behind: rechecks, then no badge (rw_behind)", async ({ db, seed }) => {
    const { owner, alerted } = await twoServers(seed);
    let reads = 0;
    const sleeps: number[] = [];
    __setNotificationBadgeRecheckSleepForTests(async (ms) => { sleeps.push(ms); });
    __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => {
      reads += 1;
      return new Map(serverIds.map((serverId) => [serverId, serverId === alerted.id
        ? { count: 3, readSeq: 0, trigger: { targetLatestSeq: 99, rowLastReadSeq: null, rowExcluded: false } }
        : { count: 1, readSeq: 0 }]));
    });
    const { badge, detail } = await load(db, owner.id, { serverId: alerted.id, targetId: TARGET, seq: 100, unread: 1 });
    assert.equal(reads, 1 + BADGE_TRIGGER_RECHECKS, "bounded rechecks");
    assert.equal(sleeps.length, BADGE_TRIGGER_RECHECKS);
    assert.equal(badge, undefined, "no number rather than a low one");
    assert.equal(detail.omittedReason, "rw_behind");
    assert.equal(detail.trigger, "unknown");
    assert.equal(typeof detail.recomputeWaitMs, "number");
    const attrs = badgeTraceAttrs("alert", undefined, alertBadge(undefined), undefined, undefined, detail);
    assert.equal(attrs.badge_omitted_reason, "rw_behind");
    assert.equal(attrs.badge_unavailable, true);
    assert.equal(typeof attrs.recompute_wait_ms, "number");
  });

  dbTest("cannot tell at first, then RisingWave catches up within the rechecks: counted once", async ({ db, seed }) => {
    const { owner, alerted } = await twoServers(seed);
    let reads = 0;
    __setNotificationBadgeRecheckSleepForTests(async () => undefined);
    __setNotificationBadgeLoaderForTests(async (_userId, serverIds) => {
      reads += 1;
      const caughtUp = reads > 1;
      return new Map(serverIds.map((serverId) => [serverId, serverId === alerted.id
        ? { count: caughtUp ? 4 : 3, readSeq: 0, trigger: { targetLatestSeq: caughtUp ? 100 : 99, rowLastReadSeq: caughtUp ? 0 : null, rowExcluded: false } }
        : { count: 1, readSeq: 0 }]));
    });
    const { badge, detail } = await load(db, owner.id, { serverId: alerted.id, targetId: TARGET, seq: 100, unread: 1 });
    assert.equal(reads, 2);
    assert.equal(badge?.total, 5, "the caught-up total, nothing added on top");
    assert.equal(detail.trigger, "counted");
    assert.equal(detail.omittedReason, undefined);
    assert.equal(typeof detail.recomputeWaitMs, "number");
  });

  dbTest("a trigger on a server at none is not asked for (that server is not in the badge)", async ({ db, seed }) => {
    const { owner, alerted } = await twoServers(seed);
    await db.update(serverMembers).set({ serverPushMode: "none" })
      .where(and(eq(serverMembers.serverId, alerted.id), eq(serverMembers.userId, owner.id)));
    const asked: Array<BadgeTrigger | undefined> = [];
    __setNotificationBadgeLoaderForTests(async (_userId, serverIds, trigger) => {
      asked.push(trigger);
      return new Map(serverIds.map((serverId) => [serverId, { count: 2, readSeq: 0 }]));
    });
    const { badge, detail } = await load(db, owner.id, { serverId: alerted.id, targetId: TARGET, seq: 100, unread: 1 });
    assert.deepEqual(asked, [undefined]);
    assert.equal(badge?.total, 2);
    assert.equal(detail.trigger, undefined);
  });
});
