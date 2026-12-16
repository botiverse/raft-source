import assert from "node:assert/strict";
import { test } from "vitest";
import type { CutoverDecision, CutoverManualReason, CutoverReportRow } from "./proPricingCutover";
import {
  checkNoticeReport,
  noticeIdempotencyKey,
  periodAt,
  renewalFromAnchor,
  planProPricingNotices,
  summarizeNoticePlan,
  type NoticePlan,
  type NoticeServer,
  type PlannedNotice,
} from "./proPricingNotice";

// The notice for the owners' dates (cindyz, #proj-commercial:64009574): the
// email goes out on 12-01 (Beijing), D is 12-14 (Beijing), and the second run
// is 30 days after the notice, 12-31 (Beijing) = 12-30 16:00 UTC.
const OPTIONS = { switchAt: new Date("2026-12-14T00:00:00+08:00"), noticeAt: new Date("2026-12-01T00:00:00+08:00") };
const SECOND_RUN = "2026-12-30T16:00:00.000Z";
const D = "2026-12-13T16:00:00.000Z";

const OWNER = { userId: "user-a", name: "Ada", email: "ada@example.com" };

/** By default the anchor is the renewal a year earlier: the same day and time, on the sequence for monthly and annual alike. */
function row(serverId: string, input: Partial<CutoverReportRow> & { decision: CutoverDecision }): CutoverReportRow {
  const renewsAt = input.renewsAt === undefined ? "2026-12-05T08:00:00.000Z" : input.renewsAt;
  const at = renewsAt ? new Date(renewsAt) : null;
  const anchor = at ? new Date(Date.UTC(at.getUTCFullYear() - 1, at.getUTCMonth(), at.getUTCDate(), at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds())).toISOString() : null;
  return { serverId, stripeSubscriptionId: `sub_${serverId}`, interval: "monthly", seatQuantity: 2, people: 1, renewsAt, billingCycleAnchor: anchor, currency: "usd", paidIn: null, ...input };
}

function manual(...reasons: CutoverManualReason[]): CutoverDecision {
  return { kind: "manual", reason: reasons[0], reasons };
}

function move(change: "down" | "same" | "up", currentCents: number, newCents: number, held = false): CutoverDecision {
  return { kind: "move", change, proration: "none", refundCents: 0, itemId: "si_1", newPriceId: "price_person", newQuantity: 1, currentCents, newCents, held };
}

function plan(rows: CutoverReportRow[], servers?: NoticeServer[], prepaid: Parameters<typeof planProPricingNotices>[0]["prepaid"] = []): NoticePlan {
  const known = servers ?? [...rows.map((r) => r.serverId), ...prepaid.map((g) => g.serverId)].map((serverId) => ({ serverId, name: `Server ${serverId}`, owners: [OWNER] }));
  return planProPricingNotices({ rows, prepaid, servers: new Map(known.map((s) => [s.serverId, s])), options: OPTIONS });
}

function only(result: NoticePlan): PlannedNotice {
  assert.equal(result.held.length, 0, JSON.stringify(result.held));
  assert.equal(result.notices.length, 1);
  return result.notices[0];
}

test("cheaper monthly: the refund is the difference for the month left at D; more seats than people says the seats are reset", () => {
  const notice = only(plan([row("s1", { seatQuantity: 5, people: 2, renewsAt: "2026-12-02T10:00:00.000Z", decision: move("down", 5000, 4000) })]));
  assert.equal(notice.letter, "cheaper");
  assert.equal(notice.variant, "cheaper.monthly");
  assert.equal(notice.from, "down");
  assert.deepEqual(
    [notice.values.currentCents, notice.values.newCents, notice.values.refundCents, notice.values.switchAt, notice.values.overbought],
    [5000, 4000, 637, D, true],
  );
});

test("cheaper annual: the refund is the difference for the year left at D, not at the report's run", () => {
  const notice = only(plan([row("s1", { interval: "annual", seatQuantity: 4, people: 1, renewsAt: "2027-10-08T06:46:50.000Z", decision: move("down", 42240, 21120) })]));
  assert.equal(notice.variant, "cheaper.annual");
  assert.equal(notice.values.refundCents, 17279);
});

test("the same price: no dates needed, the seats now are shown beside the people", () => {
  const notice = only(plan([row("s1", { seatQuantity: 6, people: 3, decision: move("same", 6000, 6000) })]));
  assert.deepEqual([notice.letter, notice.variant, notice.values.seatsNow, notice.values.people, notice.values.overbought], ["same", "same.monthly", 6, 3, false]);
});

test("dearer monthly renewing at least 30 days after the notice moves on D and pays the new price from that renewal", () => {
  // The report (made before D) said wait; projected to D its next renewal is 01-05, after the second run.
  const notice = only(plan([row("s1", { seatQuantity: 3, people: 3, decision: { kind: "wait", renewsAt: new Date("2026-12-05T08:00:00Z"), currentCents: 3000, newCents: 6000 } })]));
  assert.equal(notice.variant, "dearer.monthly");
  assert.deepEqual([notice.values.switchAt, notice.values.firstNewChargeAt, notice.values.oldPriceRenewalAt, notice.values.overbought], [D, "2027-01-05T08:00:00.000Z", null, false]);
});

test("dearer monthly renewing between D and the second run keeps that renewal at today's price and moves at the second run", () => {
  const notice = only(plan([row("s1", { seatQuantity: 3, people: 2, renewsAt: "2026-12-20T10:36:57.000Z", decision: { kind: "wait", renewsAt: new Date("2026-12-20T10:36:57Z"), currentCents: 3000, newCents: 4000 } })]));
  assert.equal(notice.variant, "dearer.monthly.second_run");
  assert.deepEqual(
    [notice.values.switchAt, notice.values.oldPriceRenewalAt, notice.values.firstNewChargeAt, notice.values.startsAt, notice.values.overbought],
    [SECOND_RUN, "2026-12-20T10:36:57.000Z", "2027-01-20T10:36:57.000Z", D, true],
  );
});

test("dearer annual moves on D and pays the new price at its annual renewal", () => {
  const notice = only(plan([row("s1", { interval: "annual", seatQuantity: 4, people: 3, renewsAt: "2027-11-24T02:15:03.000Z", decision: move("up", 42240, 63360) })]));
  assert.deepEqual([notice.variant, notice.values.switchAt, notice.values.firstNewChargeAt], ["dearer.annual", D, "2027-11-24T02:15:03.000Z"]);
});

test("cancelling at period end after D: the letter its prices give, with the day it ends (a cheaper one with its refund); before D: held", () => {
  // As Stripe reports it: `cancel_at_period_end` comes with `cancel_at` set to the period end.
  const ending = (serverId: string, input: Partial<CutoverReportRow>) => row(serverId, { ...input, decision: manual("cancel_at_period_end", "cancel_at") });
  const result = plan([
    ending("dearer", { seatQuantity: 4, people: 3, renewsAt: "2026-12-20T10:36:57.000Z" }),
    ending("gone", { renewsAt: "2026-12-11T07:54:51.000Z" }),
    ending("annual-cheaper", { interval: "annual", seatQuantity: 4, people: 1, renewsAt: "2027-10-08T06:46:50.000Z" }),
    ending("annual-same", { interval: "annual", seatQuantity: 2, people: 1, renewsAt: "2027-06-30T07:48:59.000Z" }),
    ending("monthly-cheaper", { seatQuantity: 5, people: 2, renewsAt: "2026-12-20T10:36:57.000Z" }),
    row("retry-cheaper", { seatQuantity: 5, people: 2, decision: manual("past_due") }),
    row("ending-discount", { renewsAt: "2026-12-20T10:36:57.000Z", decision: manual("cancel_at_period_end", "cancel_at", "discount") }),
  ]);
  assert.deepEqual(result.notices.map((n) => [n.serverId, n.variant, n.values.currentCents, n.values.newCents, n.values.refundCents, n.values.endsAt]), [
    ["dearer", "dearer.monthly.second_run.ending", 4000, 6000, null, "2026-12-20T10:36:57.000Z"],
    ["annual-cheaper", "cheaper.annual.ending", 42240, 21120, 17279, "2027-10-08T06:46:50.000Z"],
    ["annual-same", "same.annual.ending", 21120, 21120, null, "2027-06-30T07:48:59.000Z"],
    ["monthly-cheaper", "cheaper.monthly.ending", 5000, 4000, 226, "2026-12-20T10:36:57.000Z"],
  ]);
  // A payment being retried was promised no refund: a person decides.
  assert.deepEqual(result.held, [
    { serverId: "gone", reason: "ends_before_switch", reasons: ["cancel_at_period_end", "cancel_at"] },
    { serverId: "retry-cheaper", reason: "manual_cheaper", reasons: ["past_due"] },
    { serverId: "ending-discount", reason: "discount", reasons: ["cancel_at_period_end", "cancel_at", "discount"] },
  ]);
});

test("a cheaper one set to end that the cutover moves (marked ending) gets the same letter as when it was left to a person", () => {
  const decision: CutoverDecision = { kind: "move", change: "down", proration: "none", refundCents: 17279, itemId: "si_1", newPriceId: "price_person", newQuantity: 1, currentCents: 42240, newCents: 21120, held: false, ending: true };
  const notice = only(plan([row("annual-cheaper", { interval: "annual", seatQuantity: 4, people: 1, renewsAt: "2027-10-08T06:46:50.000Z", decision })]));
  assert.deepEqual([notice.variant, notice.from, notice.values.currentCents, notice.values.newCents, notice.values.refundCents, notice.values.endsAt],
    ["cheaper.annual.ending", "down", 42240, 21120, 17279, "2027-10-08T06:46:50.000Z"]);
  // Ending before D: nothing to tell, as before.
  const gone = plan([row("gone", { renewsAt: "2026-12-11T07:54:51.000Z", decision: { ...decision, currentCents: 3000, newCents: 2000 } })]);
  assert.deepEqual(gone.held.map((h) => [h.serverId, h.reason]), [["gone", "ends_before_switch"]]);
});

test("a dearer or same one set to end that the cutover moves or keeps waiting (marked ending) gets the ending letter too", () => {
  const up: CutoverDecision = { kind: "move", change: "up", proration: "none", refundCents: 0, itemId: "si_1", newPriceId: "price_person", newQuantity: 3, currentCents: 42240, newCents: 63360, held: false, ending: true };
  const wait: CutoverDecision = { kind: "wait", renewsAt: new Date("2026-12-20T10:36:57Z"), currentCents: 4000, newCents: 6000, ending: true };
  const same: CutoverDecision = { ...up, change: "same", newQuantity: 1, currentCents: 21120, newCents: 21120 };
  const result = plan([
    row("annual-dearer", { interval: "annual", seatQuantity: 4, people: 3, renewsAt: "2027-06-28T02:15:03.000Z", decision: up }),
    row("monthly-dearer", { seatQuantity: 4, people: 3, renewsAt: "2026-12-20T10:36:57.000Z", decision: wait }),
    row("annual-same", { interval: "annual", seatQuantity: 2, people: 1, renewsAt: "2027-06-30T07:48:59.000Z", decision: same }),
  ]);
  assert.deepEqual(result.notices.map((n) => [n.serverId, n.variant, n.values.endsAt]), [
    ["annual-dearer", "dearer.annual.ending", "2027-06-28T02:15:03.000Z"],
    ["monthly-dearer", "dearer.monthly.second_run.ending", "2026-12-20T10:36:57.000Z"],
    ["annual-same", "same.annual.ending", "2027-06-30T07:48:59.000Z"],
  ]);
});

test("a payment being retried hears the price its seats and people give", () => {
  const notice = only(plan([row("s1", { seatQuantity: 2, people: 1, renewsAt: "2026-12-15T05:13:48.000Z", decision: manual("past_due") })]));
  assert.deepEqual([notice.variant, notice.from, notice.values.currentCents, notice.values.newCents, notice.values.endsAt], ["same.monthly", "past_due", 2000, 2000, null]);
});

test("everything else left to a person is held with its reason, never mailed", () => {
  const result = plan([
    row("discount", { decision: manual("discount") }),
    row("cancel-at", { decision: manual("cancel_at") }),
    row("not-stripe", { interval: null, renewsAt: null, decision: manual("not_stripe") }),
    row("not-active", { decision: manual("not_active") }),
    row("annual-held", { interval: "annual", decision: move("down", 21120, 21120, true) }),
    row("done", { decision: { kind: "done", reason: "marked" } }),
    row("refund", { decision: { kind: "finish_refund", refundCents: 100 } }),
    row("no-date", { renewsAt: null, decision: move("up", 2000, 4000) }),
  ]);
  assert.equal(result.notices.length, 0);
  assert.deepEqual(result.held.map((h) => [h.serverId, h.reason]), [
    ["discount", "discount"], ["cancel-at", "cancel_at"], ["not-stripe", "not_stripe"], ["not-active", "not_active"],
    ["annual-held", "annual_not_included"], ["done", "done"], ["refund", "finish_refund"], ["no-date", "no_renewal_date"],
  ]);
});

test("one letter per server, to each of its owners; a server gone, with no owner, or listed twice is held", () => {
  const second = { userId: "user-b", name: "Bo", email: "bo@example.com" };
  const result = plan(
    [row("two", { decision: move("same", 2000, 2000) }), row("gone", { decision: move("same", 2000, 2000) }), row("nobody", { decision: move("same", 2000, 2000) }), row("two", { decision: move("same", 2000, 2000) })],
    [{ serverId: "two", name: "Two", owners: [OWNER, second] }, { serverId: "nobody", name: "Nobody", owners: [] }],
  );
  assert.deepEqual(result.notices.map((n) => [n.serverId, n.recipients.map((r) => r.userId)]), [["two", ["user-a", "user-b"]]]);
  assert.deepEqual(result.held.map((h) => [h.serverId, h.reason]), [["gone", "server_missing"], ["nobody", "no_owner"], ["two", "duplicate_server"]]);
  assert.deepEqual(summarizeNoticePlan(result), { servers: 1, emails: 2, byVariant: { "same.monthly": 1 }, held: { server_missing: 1, no_owner: 1, duplicate_server: 1 }, notNotified: 3 });
  // Each is a row the cutover would move that gets no letter: all three are named in the warning, the duplicate by its own subscription.
  assert.deepEqual(result.notNotified.map((n) => [n.serverId, n.reason]), [["gone", "server_missing"], ["nobody", "no_owner"], ["two", "duplicate_server"]]);
  assert.equal(noticeIdempotencyKey("two", "user-b"), "raft-pro-pricing-notice-v1-two-user-b");
});

test("prepaid Pro: the letter keeps the seats paid for until the end; in its grace days it is held", () => {
  const result = plan([], undefined, [
    { serverId: "prepaid", endsAt: new Date("2027-03-03T00:00:00Z"), seatQuantity: 3, inGrace: false },
    { serverId: "grace", endsAt: new Date("2026-11-20T00:00:00Z"), seatQuantity: 2, inGrace: true },
  ]);
  assert.deepEqual(result.notices.map((n) => [n.serverId, n.letter, n.variant, n.values.seatsNow, n.values.prepaidEndsAt]), [["prepaid", "prepaid", "prepaid", 3, "2027-03-03T00:00:00.000Z"]]);
  assert.deepEqual(result.held, [{ serverId: "grace", reason: "prepaid_in_grace" }]);
});

test("renewals step from Stripe's billing anchor: its day of the month, or the month's last day, at its time of day", () => {
  const anchor = new Date("2026-08-31T10:00:00Z");
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => renewalFromAnchor(anchor, n, "monthly").toISOString().slice(0, 10)), ["2026-09-30", "2026-10-31", "2026-11-30", "2026-12-31", "2027-01-31", "2027-02-28"]);
  // Not stepped from the last renewal: Nov 30 is followed by Dec 31, not Dec 30.
  assert.equal(periodAt(anchor, new Date("2026-11-30T10:00:00Z"), "monthly").end.toISOString(), "2026-12-31T10:00:00.000Z");
  const feb = periodAt(new Date("2027-01-31T12:00:00Z"), new Date("2027-02-15T00:00:00Z"), "monthly");
  assert.deepEqual([feb.start.toISOString(), feb.end.toISOString()], ["2027-01-31T12:00:00.000Z", "2027-02-28T12:00:00.000Z"]);
  // An annual anchor on Feb 29 renews on Feb 28 in the years without one, and on Feb 29 again in the next leap year.
  const leap = new Date("2024-02-29T06:00:00Z");
  assert.deepEqual([1, 2, 3, 4].map((n) => renewalFromAnchor(leap, n, "annual").toISOString().slice(0, 10)), ["2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"]);
  // A renewal exactly at the moment counts as before it: the period after starts there.
  assert.equal(periodAt(leap, new Date("2027-02-28T06:00:00Z"), "annual").end.toISOString(), "2028-02-29T06:00:00.000Z");
});

test("an anchor on the 31st: renewing Nov 30, the next is Dec 31, after the second run, so it moves on D", () => {
  // Stepped from Nov 30 it would be Dec 30, before the second run (Dec 30 16:00 UTC): a promise of an old-price renewal the cutover charges new.
  const notice = only(plan([row("s1", { seatQuantity: 3, people: 3, renewsAt: "2026-11-30T10:00:00.000Z", billingCycleAnchor: "2026-08-31T10:00:00.000Z", decision: { kind: "wait", renewsAt: new Date("2026-11-30T10:00:00Z"), currentCents: 3000, newCents: 6000 } })]));
  assert.deepEqual([notice.variant, notice.values.switchAt, notice.values.firstNewChargeAt, notice.values.oldPriceRenewalAt], ["dearer.monthly", D, "2026-12-31T10:00:00.000Z", null]);
  // Anchored on the 30th instead, the same Nov 30 renewal is followed by Dec 30: it waits for the second run.
  const sooner = only(plan([row("s1", { seatQuantity: 3, people: 3, renewsAt: "2026-11-30T10:00:00.000Z", billingCycleAnchor: "2026-08-30T10:00:00.000Z", decision: { kind: "wait", renewsAt: new Date("2026-11-30T10:00:00Z"), currentCents: 3000, newCents: 6000 } })]));
  assert.deepEqual([sooner.variant, sooner.values.switchAt, sooner.values.oldPriceRenewalAt, sooner.values.firstNewChargeAt], ["dearer.monthly.second_run", SECOND_RUN, "2026-12-30T10:00:00.000Z", "2027-01-30T10:00:00.000Z"]);
});

test("a row without an anchor, or whose renewal isn't one of its anchor's, is held rather than guessed", () => {
  const result = plan([
    row("none", { billingCycleAnchor: null, decision: move("up", 2000, 4000) }),
    row("off", { renewsAt: "2026-12-05T08:00:00.000Z", billingCycleAnchor: "2026-08-04T08:00:00.000Z", decision: move("up", 2000, 4000) }),
    // The same price needs no dates: mailed either way.
    row("same", { billingCycleAnchor: null, decision: move("same", 2000, 2000) }),
  ]);
  assert.deepEqual(result.notices.map((n) => n.serverId), ["same"]);
  assert.deepEqual(result.held, [{ serverId: "none", reason: "no_billing_anchor" }, { serverId: "off", reason: "renewal_off_anchor" }]);
});

test("every row the cutover would move but no letter is sent for is named for the warning; manual ones it leaves alone anyway; only mailed rows name their subscription", () => {
  const result = plan([
    row("held-dearer", { stripeSubscriptionId: "sub_held", billingCycleAnchor: null, decision: move("up", 2000, 4000) }),
    row("held-wait", { stripeSubscriptionId: "sub_wait", renewsAt: "2026-12-05T08:00:00.000Z", billingCycleAnchor: "2026-08-04T08:00:00.000Z", decision: { kind: "wait", renewsAt: new Date("2026-12-05T08:00:00Z"), currentCents: 2000, newCents: 4000 } }),
    row("mailed", { stripeSubscriptionId: "sub_mailed", decision: move("up", 2000, 4000) }),
    row("manual", { stripeSubscriptionId: "sub_manual", decision: manual("discount") }),
    row("done", { stripeSubscriptionId: "sub_done", decision: { kind: "done", reason: "marked" } }),
  ]);
  assert.deepEqual(result.notices.map((n) => n.serverId), ["mailed"]);
  assert.deepEqual(result.notNotified, [
    { stripeSubscriptionId: "sub_held", serverId: "held-dearer", reason: "no_billing_anchor" },
    { stripeSubscriptionId: "sub_wait", serverId: "held-wait", reason: "renewal_off_anchor" },
  ]);
  assert.equal(summarizeNoticePlan(result).notNotified, 2);
  // What the notified file is made from: the mailed letter names its subscription.
  assert.deepEqual(result.notices.map((n) => n.stripeSubscriptionId), ["sub_mailed"]);
});

test("a cancelling or retrying row with anything else on it (a discount, tax, a schedule) is held with every reason", () => {
  const result = plan([
    row("cancel-discount", { renewsAt: "2026-12-20T10:36:57.000Z", decision: manual("cancel_at_period_end", "discount") }),
    row("retry-tax", { decision: manual("past_due", "tax") }),
    row("both", { seatQuantity: 6, people: 4, renewsAt: "2026-12-20T10:36:57.000Z", decision: manual("past_due", "cancel_at_period_end") }),
  ]);
  assert.deepEqual(result.held, [
    { serverId: "cancel-discount", reason: "discount", reasons: ["cancel_at_period_end", "discount"] },
    { serverId: "retry-tax", reason: "tax", reasons: ["past_due", "tax"] },
  ]);
  // Retrying and cancelling, nothing else: mailed, with the day it ends.
  assert.deepEqual(result.notices.map((n) => [n.serverId, n.variant, n.values.endsAt]), [["both", "dearer.monthly.second_run.ending", "2026-12-20T10:36:57.000Z"]]);
});

test("only a report with what the notice needs is accepted: --include-annual, anchors, every manual reason", () => {
  const good = { kind: "dry_run", noticeAt: "2026-11-30T16:00:00.000Z", includeAnnual: true, rows: [row("s1", { decision: manual("past_due") })] };
  assert.equal(checkNoticeReport(good).noticeAt.toISOString(), "2026-11-30T16:00:00.000Z");
  assert.throws(() => checkNoticeReport({ ...good, includeAnnual: false }), /without --include-annual/);
  const { billingCycleAnchor: _anchor, ...noAnchor } = good.rows[0];
  assert.throws(() => checkNoticeReport({ ...good, rows: [noAnchor] }), /has no billingCycleAnchor/);
  assert.throws(() => checkNoticeReport({ ...good, rows: [{ ...good.rows[0], decision: { kind: "manual", reason: "past_due" } }] }), /lists no reasons/);
  assert.throws(() => checkNoticeReport({ kind: "apply", rows: [] }), /not a cutover dry-run report/);
});

test("a later batch holds every server the earlier send mailed; one whose subscription changed since is named for the warning", () => {
  const rows = [
    row("told", { stripeSubscriptionId: "sub_told", decision: move("up", 2000, 4000) }),
    row("resubscribed", { stripeSubscriptionId: "sub_new", decision: move("up", 2000, 4000) }),
    row("new", { stripeSubscriptionId: "sub_fresh", decision: move("down", 4000, 2000) }),
  ];
  const prepaid = [{ serverId: "prepaid-told", endsAt: new Date("2027-03-03T00:00:00Z"), seatQuantity: 2, inGrace: false }];
  const known = ["told", "resubscribed", "new", "prepaid-told"].map((serverId) => ({ serverId, name: `Server ${serverId}`, owners: [OWNER] }));
  const notifiedBefore = new Map<string, Set<string | null>>([["told", new Set(["sub_told"])], ["resubscribed", new Set(["sub_old"])], ["prepaid-told", new Set([null])]]);
  const result = planProPricingNotices({ rows, prepaid, servers: new Map(known.map((s) => [s.serverId, s])), options: OPTIONS, notifiedBefore });
  assert.deepEqual(result.notices.map((n) => n.serverId), ["new"]);
  assert.deepEqual(result.held.map((h) => [h.serverId, h.reason]), [["told", "notified_before"], ["resubscribed", "notified_before"], ["prepaid-told", "notified_before"]]);
  // "told" is on the earlier send's notified list; "resubscribed" was told about another subscription, so this one is on neither.
  assert.deepEqual(result.notNotified, [{ stripeSubscriptionId: "sub_new", serverId: "resubscribed", reason: "notified_before" }]);
  assert.deepEqual(summarizeNoticePlan(result).held, { notified_before: 3 });
});
