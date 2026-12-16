import assert from "node:assert/strict";
import { test } from "vitest";
import { decideProPricingCutover, matchesApprovedRow, remainingShareCents, summarizeProPricingCutover } from "./proPricingCutover";
import type { CutoverPersonPrices, CutoverReportRow, CutoverSubscription } from "./proPricingCutover";

// The owners' cutover rules (cindyz, #proj-commercial:64009574), with the
// roadmap's worked examples: notice on 11-27, switch on 12-14, second run 12-28.
const PRICES: CutoverPersonPrices = {
  monthly: { id: "price_person_monthly", unitAmountCents: 2000 },
  annual: { id: "price_person_annual", unitAmountCents: 21120 },
};
const OPTIONS = { now: new Date("2026-12-14T00:00:00Z"), noticeAt: new Date("2026-11-27T00:00:00Z"), includeAnnual: true };

function sub(input: Partial<CutoverSubscription>): CutoverSubscription {
  return {
    serverId: "server-1",
    stripeSubscriptionId: "sub_1",
    unread: null,
    status: "active",
    cancelAtPeriodEnd: false,
    cancelAt: false,
    hasSchedule: false,
    pendingUpdate: false,
    paused: false,
    hasDiscount: false,
    hasTax: false,
    extraItems: false,
    currency: "usd",
    paidIn: null,
    billingSource: "subscription",
    itemId: "si_1",
    priceId: "price_seat_monthly",
    pricing: "seat_v1",
    interval: "monthly",
    seatQuantity: 2,
    unitAmountCents: 1000,
    people: 1,
    periodStart: new Date("2026-12-01T00:00:00Z"),
    periodEnd: new Date("2027-01-01T00:00:00Z"),
    billingCycleAnchor: new Date("2026-08-01T00:00:00Z"),
    marker: null,
    refundPendingCents: null,
    ...input,
  };
}

test("a live row with no Stripe subscription behind it goes to a person, ahead of every other reason", () => {
  // Production dry run 11-25: one active row was a manual grant, not a Stripe id (#proj-commercial:#35 msg fc447258).
  for (const unread of ["not_stripe", "stripe_missing"] as const) {
    const unreadSub = sub({ unread, stripeSubscriptionId: "manual-grant-1", status: "unknown", pricing: null, itemId: null, interval: null, unitAmountCents: null, currency: "unknown", periodStart: null, periodEnd: null });
    assert.deepEqual(decideProPricingCutover(unreadSub, PRICES, OPTIONS), { kind: "manual", reason: unread, reasons: [unread] });
  }
});

test("the same price: moved now, nothing charged or credited (1 person, 6 agents, 2 seats)", () => {
  assert.deepEqual(decideProPricingCutover(sub({ seatQuantity: 2, people: 1 }), PRICES, OPTIONS), {
    kind: "move", change: "same", proration: "none", refundCents: 0, itemId: "si_1", newPriceId: "price_person_monthly", newQuantity: 1, currentCents: 2000, newCents: 2000, held: false,
  });
});

test("cheaper monthly: moved now without proration, the rest of the month's difference refunded (1 person, 15 agents: $30 -> $20, 18 of 31 days left: $5.81)", () => {
  const decision = decideProPricingCutover(sub({ seatQuantity: 3, people: 1 }), PRICES, OPTIONS);
  assert.equal(decision.kind, "move");
  assert.deepEqual(decision.kind === "move" && [decision.change, decision.proration, decision.refundCents, decision.currentCents, decision.newCents], ["down", "none", 581, 3000, 2000]);
});

test("cheaper annual: moved now without proration, the rest of the year's difference refunded ($422.40 -> $211.20, 77 days left: $44.55)", () => {
  const decision = decideProPricingCutover(sub({
    interval: "annual", priceId: "price_seat_annual", unitAmountCents: 10560, seatQuantity: 4, people: 1,
    periodStart: new Date("2026-03-01T00:00:00Z"), periodEnd: new Date("2027-03-01T00:00:00Z"),
  }), PRICES, OPTIONS);
  assert.equal(decision.kind, "move");
  assert.deepEqual(decision.kind === "move" && [decision.change, decision.proration, decision.refundCents, decision.newPriceId], ["down", "none", 4455, "price_person_annual"]);
});

test("dearer, renewing 30 days or more after the notice: moved now, the next renewal charges the new price (5 people: $60 -> $100)", () => {
  const decision = decideProPricingCutover(sub({ seatQuantity: 6, people: 5 }), PRICES, OPTIONS);
  assert.equal(decision.kind, "move");
  assert.deepEqual(decision.kind === "move" && [decision.change, decision.proration, decision.refundCents, decision.newQuantity], ["up", "none", 0, 5]);
});

test("dearer, renewing within 30 days of the notice: waits for the second run, and moves in it", () => {
  const renewsSoon = sub({ seatQuantity: 5, people: 3, periodStart: new Date("2026-11-20T00:00:00Z"), periodEnd: new Date("2026-12-20T00:00:00Z") });
  assert.deepEqual(decideProPricingCutover(renewsSoon, PRICES, OPTIONS), { kind: "wait", renewsAt: new Date("2026-12-20T00:00:00Z"), currentCents: 5000, newCents: 6000 });
  // 12-28: it renewed on 12-20 at the old price; its next renewal (01-20) is 54 days after the notice.
  const afterRenewal = { ...renewsSoon, periodStart: new Date("2026-12-20T00:00:00Z"), periodEnd: new Date("2027-01-20T00:00:00Z") };
  const second = decideProPricingCutover(afterRenewal, PRICES, { ...OPTIONS, now: new Date("2026-12-28T00:00:00Z") });
  assert.deepEqual(second.kind === "move" && [second.change, second.proration], ["up", "none"]);
  // Exactly 30 days after the notice is enough.
  const onTheDay = decideProPricingCutover({ ...renewsSoon, periodEnd: new Date("2026-12-27T00:00:00Z") }, PRICES, OPTIONS);
  assert.equal(onTheDay.kind, "move");
});

test("a server with no people left still keeps one seat", () => {
  const decision = decideProPricingCutover(sub({ seatQuantity: 2, people: 0 }), PRICES, OPTIONS);
  assert.deepEqual(decision.kind === "move" && [decision.newQuantity, decision.change], [1, "same"]);
});

test("annual moves are held unless asked for, and say so", () => {
  const decision = decideProPricingCutover(sub({ interval: "annual", unitAmountCents: 10560, seatQuantity: 4, people: 1, periodStart: new Date("2026-03-01T00:00:00Z"), periodEnd: new Date("2027-03-01T00:00:00Z") }), PRICES, { ...OPTIONS, includeAnnual: false });
  assert.deepEqual(decision.kind === "move" && [decision.held, decision.refundCents], [true, 4455]);
});

test("anything unusual is left for a person, and nothing is moved twice", () => {
  const reason = (input: Partial<CutoverSubscription>) => {
    const decision = decideProPricingCutover(sub(input), PRICES, OPTIONS);
    return decision.kind === "manual" || decision.kind === "done" ? decision.reason : decision.kind;
  };
  assert.equal(reason({ status: "past_due" }), "past_due");
  assert.equal(reason({ status: "trialing" }), "trialing");
  assert.equal(reason({ status: "incomplete" }), "not_active");
  // Set to end at period end and nothing else is moved, still ending (the test below); with anything else on it, a person.
  assert.equal(reason({ cancelAtPeriodEnd: true, hasSchedule: true }), "cancel_at_period_end");
  assert.equal(reason({ hasSchedule: true }), "schedule");
  assert.equal(reason({ cancelAt: true }), "cancel_at");
  assert.equal(reason({ pendingUpdate: true }), "pending_update");
  assert.equal(reason({ paused: true }), "paused");
  // A refund is the list-price difference: with a discount it could exceed what was paid.
  assert.equal(reason({ hasDiscount: true }), "discount");
  // The refund is the pre-tax difference, made without a credit note: only right when nothing was taxed.
  assert.equal(reason({ hasTax: true }), "tax");
  assert.equal(reason({ extraItems: true }), "extra_items");
  // Billed in another currency (a Price in another currency): everything here is USD. Listed as such whatever else is true.
  // Paid in a local currency through Adaptive Pricing is not that: billed in USD, decided as usual.
  assert.equal(decideProPricingCutover(sub({ seatQuantity: 2, people: 1, paidIn: "sgd" }), PRICES, OPTIONS).kind, "move");
  assert.equal(reason({ currency: "sgd" }), "currency");
  assert.equal(reason({ currency: "unknown" }), "currency");
  assert.equal(reason({ currency: "sgd", status: "past_due", hasDiscount: true }), "currency");
  // AppSumo, prepaid, founder and partner servers aren't billed by this subscription.
  assert.equal(reason({ billingSource: "appsumo" }), "not_billed_by_subscription");
  assert.equal(reason({ billingSource: "server" }), "not_billed_by_subscription");
  assert.equal(reason({ pricing: null }), "unknown_price");
  assert.equal(reason({ itemId: null }), "unknown_price");
  assert.equal(reason({ periodEnd: null }), "no_period");
  assert.equal(reason({ marker: "person_v2" }), "marked");
  // A run that moved it but stopped before its refund: the refund is finished, the move not repeated.
  assert.deepEqual(decideProPricingCutover(sub({ marker: "person_v2", pricing: "person_v2", refundPendingCents: 4455 }), PRICES, OPTIONS), { kind: "finish_refund", refundCents: 4455 });
  assert.equal(reason({ pricing: "person_v2" }), "already_person");
});

test("with the notified list, a dearer subscription not on it is not_notified and never moved; cheaper and the same move anyway", () => {
  const options = { ...OPTIONS, notified: new Set(["sub_listed"]) };
  // Dearer, renewing late enough to move at once: unlisted, it would be charged the new price untold.
  assert.deepEqual(decideProPricingCutover(sub({ seatQuantity: 6, people: 5 }), PRICES, options), { kind: "manual", reason: "not_notified", reasons: ["not_notified"] });
  // Dearer and waiting for the second run: not moved then either.
  const soon = { seatQuantity: 5, people: 3, periodStart: new Date("2026-11-20T00:00:00Z"), periodEnd: new Date("2026-12-20T00:00:00Z") };
  assert.equal(decideProPricingCutover(sub(soon), PRICES, options).kind, "manual");
  // On the list: decided as before.
  assert.equal(decideProPricingCutover(sub({ stripeSubscriptionId: "sub_listed", seatQuantity: 6, people: 5 }), PRICES, options).kind, "move");
  assert.equal(decideProPricingCutover(sub({ ...soon, stripeSubscriptionId: "sub_listed" }), PRICES, options).kind, "wait");
  // Cheaper and the same cost the owner nothing: moved without a letter (also a subscription started after the notice).
  const cheaper = decideProPricingCutover(sub({ seatQuantity: 3, people: 1 }), PRICES, options);
  assert.deepEqual(cheaper.kind === "move" && cheaper.change, "down");
  const same = decideProPricingCutover(sub({ seatQuantity: 2, people: 1 }), PRICES, options);
  assert.deepEqual(same.kind === "move" && same.change, "same");
  // Without a notified list: decided as before (the apply refuses dearer moves then).
  assert.equal(decideProPricingCutover(sub({ seatQuantity: 6, people: 5 }), PRICES, OPTIONS).kind, "move");
});

test("set to end at period end: moved like any other and marked ending (a cheaper one refunded, a dearer one only with its letter and 30 days); with anything else on it, left for a person", () => {
  // As Stripe reports it: `cancel_at_period_end` comes with `cancel_at` set to the period end (cindyz 11-30, card c9b1c5c1).
  const ending = { cancelAtPeriodEnd: true, cancelAt: true };
  const annual = { interval: "annual" as const, priceId: "price_seat_annual", unitAmountCents: 10560, periodStart: new Date("2026-03-01T00:00:00Z"), periodEnd: new Date("2027-03-01T00:00:00Z") };
  assert.deepEqual(decideProPricingCutover(sub({ ...ending, ...annual, seatQuantity: 4, people: 1 }), PRICES, OPTIONS), {
    kind: "move", change: "down", proration: "none", refundCents: 4455, itemId: "si_1", newPriceId: "price_person_annual", newQuantity: 1, currentCents: 42240, newCents: 21120, held: false, ending: true,
  });
  const monthly = decideProPricingCutover(sub({ cancelAtPeriodEnd: true, seatQuantity: 3, people: 1 }), PRICES, OPTIONS);
  assert.deepEqual(monthly.kind === "move" && [monthly.change, monthly.refundCents, monthly.ending], ["down", 581, true]);
  // Annual still waits for --include-annual.
  const held = decideProPricingCutover(sub({ ...ending, ...annual, seatQuantity: 4, people: 1 }), PRICES, { ...OPTIONS, includeAnnual: false });
  assert.deepEqual(held.kind === "move" && [held.held, held.ending], [true, true]);
  const reasons = (input: Partial<CutoverSubscription>) => {
    const decision = decideProPricingCutover(sub(input), PRICES, OPTIONS);
    return decision.kind === "manual" ? decision.reasons : decision.kind;
  };
  // The same and dearer move too and keep ending (cindyz, #proj-commercial:fe9c3c32): left on the seat Price, one kept
  // after the last run would stay there. Nothing is charged now; keeping it renews at what its letter named.
  assert.deepEqual(decideProPricingCutover(sub({ ...ending, ...annual, seatQuantity: 2, people: 1 }), PRICES, OPTIONS), {
    kind: "move", change: "same", proration: "none", refundCents: 0, itemId: "si_1", newPriceId: "price_person_annual", newQuantity: 1, currentCents: 21120, newCents: 21120, held: false, ending: true,
  });
  const notified = { ...OPTIONS, notified: new Set(["sub_1"]) };
  assert.deepEqual(decideProPricingCutover(sub({ ...ending, ...annual, seatQuantity: 1, people: 1 }), PRICES, notified), {
    kind: "move", change: "up", proration: "none", refundCents: 0, itemId: "si_1", newPriceId: "price_person_annual", newQuantity: 1, currentCents: 10560, newCents: 21120, held: false, ending: true,
  });
  // Dearer and ending within 30 days of the notice: waits like any other, still marked ending.
  const soon = { periodStart: new Date("2026-11-20T00:00:00Z"), periodEnd: new Date("2026-12-20T00:00:00Z") };
  assert.deepEqual(decideProPricingCutover(sub({ ...ending, ...soon, seatQuantity: 4, people: 3 }), PRICES, notified), {
    kind: "wait", renewsAt: soon.periodEnd, currentCents: 4000, newCents: 6000, ending: true,
  });
  // Dearer and never mailed: not moved, and its cancel is still listed.
  assert.deepEqual(decideProPricingCutover(sub({ ...ending, seatQuantity: 6, people: 5 }), PRICES, { ...OPTIONS, notified: new Set(["sub_other"]) }), {
    kind: "manual", reason: "not_notified", reasons: ["not_notified", "cancel_at_period_end", "cancel_at"],
  });
  assert.deepEqual(reasons({ ...ending, seatQuantity: 3, people: 1, hasDiscount: true }), ["cancel_at_period_end", "cancel_at", "discount"]);
  assert.deepEqual(reasons({ ...ending, seatQuantity: 3, people: 1, status: "past_due" }), ["past_due", "cancel_at_period_end", "cancel_at"], "a payment being retried was promised no refund");
  assert.deepEqual(reasons({ cancelAt: true, seatQuantity: 3, people: 1 }), ["cancel_at"], "a cancel on a chosen date");
  // Not set to end: no `ending` on the move.
  const plain = decideProPricingCutover(sub({ seatQuantity: 3, people: 1 }), PRICES, OPTIONS);
  assert.equal(plain.kind === "move" && "ending" in plain, false);
});

test("a manual decision lists every reason, in order, so a cancelling or retrying one never hides a discount or tax", () => {
  const reasons = (input: Partial<CutoverSubscription>) => {
    const decision = decideProPricingCutover(sub(input), PRICES, OPTIONS);
    return decision.kind === "manual" ? [decision.reason, decision.reasons] : decision.kind;
  };
  assert.deepEqual(reasons({ cancelAtPeriodEnd: true, paused: true }), ["cancel_at_period_end", ["cancel_at_period_end", "paused"]]);
  assert.deepEqual(reasons({ cancelAtPeriodEnd: true, hasDiscount: true, hasTax: true }), ["cancel_at_period_end", ["cancel_at_period_end", "discount", "tax"]]);
  assert.deepEqual(reasons({ status: "past_due", hasSchedule: true, extraItems: true }), ["past_due", ["past_due", "schedule", "extra_items"]]);
  assert.deepEqual(reasons({ currency: "sgd", status: "past_due", hasDiscount: true }), ["currency", ["currency", "past_due", "discount"]]);
  assert.deepEqual(reasons({ pricing: null, periodEnd: null, cancelAt: true }), ["unknown_price", ["unknown_price", "cancel_at", "no_period"]]);
});

test("the remaining share never goes below nothing or above the whole", () => {
  const start = new Date("2026-01-01T00:00:00Z");
  const end = new Date("2027-01-01T00:00:00Z");
  assert.equal(remainingShareCents(21120, start, end, new Date("2027-02-01T00:00:00Z")), 0);
  assert.equal(remainingShareCents(21120, start, end, new Date("2025-12-01T00:00:00Z")), 21120);
});

test("the summary adds up each group, and refunds only what this run makes", () => {
  const row = (decision: CutoverReportRow["decision"], currency = "usd", paidIn: string | null = null): CutoverReportRow => ({ serverId: "s", stripeSubscriptionId: "sub", interval: "monthly", seatQuantity: 1, people: 1, renewsAt: null, billingCycleAnchor: null, currency, paidIn, decision });
  const move = (change: "down" | "same" | "up", currentCents: number, newCents: number, refundCents = 0, held = false) =>
    row({ kind: "move", change, proration: "none", refundCents, itemId: "si", newPriceId: "p", newQuantity: 1, currentCents, newCents, held });
  const summary = summarizeProPricingCutover([
    move("down", 3000, 2000), move("down", 42240, 21120, 4455), move("down", 42240, 21120, 4455, true),
    move("same", 2000, 2000), move("up", 6000, 10000),
    row({ kind: "wait", renewsAt: new Date(), currentCents: 5000, newCents: 6000 }),
    row({ kind: "manual", reason: "past_due", reasons: ["past_due"] }), row({ kind: "manual", reason: "past_due", reasons: ["past_due", "discount"] }), row({ kind: "done", reason: "marked" }),
    row({ kind: "manual", reason: "currency", reasons: ["currency"] }, "sgd"), row({ kind: "manual", reason: "currency", reasons: ["currency"] }, "eur"), row({ kind: "manual", reason: "currency", reasons: ["currency"] }, "sgd"),
    // Billed in USD, paid in a local currency (Adaptive Pricing): counted apart, moved as usual.
    row({ kind: "move", change: "same", proration: "none", refundCents: 0, itemId: "si", newPriceId: "p", newQuantity: 1, currentCents: 2000, newCents: 2000, held: false }, "usd", "sgd"),
    row({ kind: "wait", renewsAt: new Date(), currentCents: 2000, newCents: 4000 }, "usd", "jpy"),
  ]);
  assert.deepEqual(summary, {
    move: { down: { count: 2, currentCents: 45240, newCents: 23120 }, same: { count: 2, currentCents: 4000, newCents: 4000 }, up: { count: 1, currentCents: 6000, newCents: 10000 } },
    held: { count: 1, refundCents: 4455 },
    wait: { count: 2, currentCents: 7000, newCents: 10000 },
    manual: { past_due: 2, currency: 3 },
    done: 1,
    refunds: { count: 1, cents: 4455 },
    nonUsd: { count: 3, byCurrency: { sgd: 2, eur: 1 } },
    localCurrency: { count: 2, byCurrency: { sgd: 1, jpy: 1 } },
  });
});

test("the apply run moves only what the approved dry run listed, as it listed it", () => {
  const move = { kind: "move", change: "down", proration: "none", refundCents: 4455, itemId: "si_1", newPriceId: "price_person_annual", newQuantity: 1, currentCents: 42240, newCents: 21120, held: false } as const;
  const row = (decision: CutoverReportRow["decision"], renewsAt = "2027-03-01T00:00:00.000Z"): CutoverReportRow =>
    ({ serverId: "s", stripeSubscriptionId: "sub_1", interval: "annual", seatQuantity: 4, people: 1, renewsAt, billingCycleAnchor: "2026-03-01T00:00:00.000Z", currency: "usd", paidIn: null, decision });
  const approved = row(move);
  assert.equal(matchesApprovedRow(approved, row({ ...move, refundCents: 4400 })), true, "a refund a day smaller is the same decision");
  assert.equal(matchesApprovedRow(approved, row({ ...move, refundCents: 4500 })), false, "a refund never grows past what was approved");
  assert.equal(matchesApprovedRow(approved, row(move, "2028-03-01T00:00:00.000Z")), false, "it renewed in between: a new period, a new refund");
  assert.equal(matchesApprovedRow(approved, row({ ...move, newQuantity: 2, newCents: 42240 })), false, "someone joined since");
  assert.equal(matchesApprovedRow(approved, row({ ...move, currentCents: 52800 })), false, "a seat was added since");
  assert.equal(matchesApprovedRow(approved, row({ ...move, held: true })), false, "held in the report: not moved by a run with --include-annual");
  assert.equal(matchesApprovedRow(approved, row({ ...move, change: "same" })), false);
  assert.equal(matchesApprovedRow(approved, row({ ...move, newPriceId: "price_other" })), false);
  assert.equal(matchesApprovedRow(approved, row({ ...move, proration: "create_prorations" })), false);
  assert.equal(matchesApprovedRow(approved, row({ ...move, refundCents: 0 })), false);
  assert.equal(matchesApprovedRow(approved, row({ ...move, ending: true })), false, "set to end since the dry run");
  assert.equal(matchesApprovedRow(row({ ...move, ending: true }), row(move)), false, "no longer set to end since the dry run");
  assert.equal(matchesApprovedRow(row({ ...move, ending: true }), row({ ...move, ending: true, refundCents: 4400 })), true);
  assert.equal(matchesApprovedRow(undefined, row(move)), false, "not in the dry run");
  assert.equal(matchesApprovedRow(row({ kind: "wait", renewsAt: new Date(), currentCents: 1, newCents: 2 }), row(move)), false);
  assert.equal(matchesApprovedRow(row({ kind: "finish_refund", refundCents: 4455 }), row({ kind: "finish_refund", refundCents: 4455 })), true);
});
