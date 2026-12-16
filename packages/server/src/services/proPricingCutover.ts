/**
 * Moving existing Stripe subscriptions to per-person Pro pricing (person_v2,
 * task #proj-commercial:#35). Owners' rules (cindyz, #proj-commercial:64009574):
 *
 * - Cheaper under person_v2: moved now without proration; the difference for
 *   the rest of the period (month or year) is refunded to the card, so an owner
 *   who cancels still gets it (cindyz, card 0dc53c39, 11-30).
 * - The same: moved now, nothing charged or credited.
 * - Dearer: moved now without proration, so this period stays as paid and the
 *   next renewal charges the new price; but only when that renewal is at least 30
 *   days after the notice email. One renewing sooner waits for a second run.
 * - Set to end at period end and cheaper: moved and refunded like any cheaper
 *   one, and it still ends (cindyz 11-30, card c9b1c5c1: its letter promised
 *   the refund). Set to end and the same or dearer is left for a person.
 * - Anything unusual is listed for a person, never moved by the script: past
 *   due, trialing, cancelling (at period end, but see above, or on a date), a schedule, a held
 *   update, paused collection, a discount (a refund must never exceed what was
 *   paid), tax (automatic or a tax rate: the refund below is the pre-tax
 *   difference, made without a credit note, so it is only right untaxed), other
 *   items beside Pro, a Price that isn't ours, a currency other than USD (the
 *   person Prices, the invoice check and refunds here are all USD), or a server
 *   whose billing isn't this subscription (AppSumo, prepaid, founder, partner).
 * - Buyers paying in their own currency through Adaptive Pricing are still
 *   billed in USD (the subscription and its invoices; Stripe converts each
 *   charge), so they move like anyone else. The report counts them apart
 *   (`localCurrency`) for the owners to know before they approve.
 * - Annual subscriptions are listed apart and move only when asked to (Tenny).
 *
 * `planProPricingCutover` decides from facts read beforehand; it has no I/O, so
 * the dry run and the apply decide alike.
 */
import type { ProPricing } from "@botiverse/raft-shared";

export type CutoverInterval = "monthly" | "annual";

/** What the cutover reads about one subscription: our row, Stripe, and the server's people now. */
export interface CutoverSubscription {
  serverId: string;
  stripeSubscriptionId: string;
  /**
   * Set when our live row couldn't be read from Stripe: its id isn't a Stripe
   * subscription (`not_stripe`, e.g. a manual grant) or Stripe has no such
   * subscription (`stripe_missing`). Every other fact is then empty, and the
   * row goes to a person instead of stopping the run.
   */
  unread: CutoverUnread | null;
  /** Stripe's status. */
  status: string;
  cancelAtPeriodEnd: boolean;
  /** `cancel_at` set: cancelling on a date. */
  cancelAt: boolean;
  hasSchedule: boolean;
  /** A seat change held for payment (`pending_update`). */
  pendingUpdate: boolean;
  /** `pause_collection` set. */
  paused: boolean;
  /** A discount on the subscription, its Pro item, or the customer. */
  hasDiscount: boolean;
  /** Tax on the subscription: automatic tax, or a tax rate on it or its Pro item. */
  hasTax: boolean;
  /** Items beside the Pro item. */
  extraItems: boolean;
  /**
   * The subscription's currency, or its latest invoice's when that is another;
   * `unknown` when the invoice wasn't read. Only `usd` is moved. Adaptive
   * Pricing changes neither (see `paidIn`).
   */
  currency: string;
  /**
   * The currency the latest invoice's payment was charged in when Stripe
   * converted it for the buyer (Adaptive Pricing), e.g. `sgd`; null when paid in
   * the invoice's own currency, or when no payment was read.
   */
  paidIn: string | null;
  /** Where the server's billing comes from (its entitlement): only `subscription` is this subscription's to change. */
  billingSource: "subscription" | "server" | "appsumo" | "prepaid";
  /** The Pro item, and its Price. */
  itemId: string | null;
  priceId: string | null;
  /** From the Price: null when it isn't one of the four Pro Prices. */
  pricing: ProPricing | null;
  interval: CutoverInterval | null;
  seatQuantity: number;
  /** What the current Price charges a seat for one period, in cents. */
  unitAmountCents: number | null;
  /** Non-guest members now: the seats under person_v2. */
  people: number;
  periodStart: Date | null;
  periodEnd: Date | null;
  /**
   * Stripe's `billing_cycle_anchor`: every renewal falls on its day of the
   * month (the month's last day when shorter) at its time of day. The notice
   * emails project renewals after the switch from it (proPricingNotice.ts).
   */
  billingCycleAnchor: Date | null;
  /** Set by an earlier run (subscription metadata), so a rerun never moves it twice. */
  marker: string | null;
  /** A refund that run promised and hasn't recorded as made (it stopped in between): finished, not repeated. */
  refundPendingCents: number | null;
}

/** The person Prices, read from Stripe and checked before anything is decided. */
export interface CutoverPersonPrices {
  monthly: { id: string; unitAmountCents: number };
  annual: { id: string; unitAmountCents: number };
}

/** Why a live row of ours has no Stripe subscription to read. */
export type CutoverUnread = "not_stripe" | "stripe_missing";

export type CutoverManualReason =
  | CutoverUnread
  /**
   * Dearer (up or wait) and not on the notice's notified list (`--notified`):
   * its owners got no notice email, so it is never moved; it keeps the old
   * price until a notice is sent and a later run moves it (cindyz's 30-day rule).
   */
  | "not_notified"
  | "past_due" | "trialing" | "not_active" | "cancel_at_period_end" | "cancel_at" | "schedule" | "pending_update" | "paused"
  | "discount" | "tax" | "extra_items" | "currency" | "not_billed_by_subscription" | "unknown_price" | "no_period";

export type CutoverDecision =
  | {
    kind: "move";
    change: "down" | "same" | "up";
    /** Stripe's proration on the price change: always none (a cheaper one is refunded instead). Kept in the report and the idempotency key. */
    proration: "create_prorations" | "none";
    /** A subscription that got cheaper, monthly or annual: the difference for the rest of the period, refunded. */
    refundCents: number;
    /** The Pro item the write changes. */
    itemId: string;
    newPriceId: string;
    newQuantity: number;
    /** One period's price now and after, in cents. */
    currentCents: number;
    newCents: number;
    /** Annual moves wait for --include-annual; listed apart until then. */
    held: boolean;
    /**
     * Set to end at period end: the move keeps it ending, and the invoice
     * checks preview it as if kept. Only a cheaper one until 2026-12-14, any
     * since. Absent otherwise, so reports from before 2026-12-01 read the same.
     */
    ending?: true;
  }
  /** Dearer and renewing too soon after the notice; `ending` as on a move (since 2026-12-14). */
  | { kind: "wait"; renewsAt: Date; currentCents: number; newCents: number; ending?: true }
  /** `reason` is the first of `reasons`, every reason that applies, in the order below (older reports had `reason` only). */
  | { kind: "manual"; reason: CutoverManualReason; reasons: CutoverManualReason[] }
  | { kind: "finish_refund"; refundCents: number }
  | { kind: "done"; reason: "already_person" | "marked" };

export interface CutoverPlanOptions {
  now: Date;
  /** When the notice email went out: no dearer charge before 30 days after it. */
  noticeAt: Date;
  includeAnnual: boolean;
  /**
   * The subscriptions the notice mailed (its notified file, `--notified`).
   * When given, a dearer one (up or wait) not in it is `not_notified`, never
   * moved; cheaper and the same move either way (no letter costs their owners
   * nothing). Not given: decided as before (the apply refuses dearer moves then,
   * scripts/pro-pricing-cutover.ts).
   */
  notified?: ReadonlySet<string> | null;
}

export const CUTOVER_NOTICE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function decideProPricingCutover(sub: CutoverSubscription, prices: CutoverPersonPrices, options: CutoverPlanOptions): CutoverDecision {
  if (sub.unread) return { kind: "manual", reason: sub.unread, reasons: [sub.unread] };
  if (sub.marker) return sub.refundPendingCents ? { kind: "finish_refund", refundCents: sub.refundPendingCents } : { kind: "done", reason: "marked" };
  if (sub.pricing === "person_v2") return { kind: "done", reason: "already_person" };
  const reasons = manualReasons(sub);
  // Set to end at period end and nothing else. Stripe fills `cancel_at` (the period end) whenever
  // `cancel_at_period_end` is set, so that pair is one "ending" (as the notice reads it).
  const ending = sub.cancelAtPeriodEnd && reasons.every((reason) => reason === "cancel_at_period_end" || reason === "cancel_at");
  if (reasons.length > 0 && !ending) return { kind: "manual", reason: reasons[0], reasons };
  // manualReasons ruled these out; repeated for the type checker.
  if (!sub.itemId || !sub.interval || sub.unitAmountCents === null || !sub.periodStart || !sub.periodEnd) return { kind: "manual", reason: "unknown_price", reasons: ["unknown_price"] };

  const price = prices[sub.interval];
  const newQuantity = Math.max(1, sub.people);
  const currentCents = sub.seatQuantity * sub.unitAmountCents;
  const newCents = newQuantity * price.unitAmountCents;
  const change = newCents < currentCents ? "down" : newCents === currentCents ? "same" : "up";
  // One set to end follows the same rules and keeps ending: the move only sets the price its owner pays if they
  // keep it, which its letter named. Left on the seat Price, an owner who kept it after the last run would stay
  // there (cindyz 12-14, #proj-commercial:fe9c3c32; until then the cheaper one only, card c9b1c5c1).
  const endingMark = ending ? { ending: true as const } : {};
  if (change === "up" && options.notified && !options.notified.has(sub.stripeSubscriptionId)) {
    // Its cancel stays listed: a dearer one set to end and never mailed is still one that ends.
    return { kind: "manual", reason: "not_notified", reasons: ["not_notified", ...reasons] };
  }
  if (change === "up" && sub.periodEnd.getTime() < options.noticeAt.getTime() + CUTOVER_NOTICE_DAYS * DAY_MS) {
    return { kind: "wait", renewsAt: sub.periodEnd, currentCents, newCents, ...endingMark };
  }
  const annual = sub.interval === "annual";
  const refundCents = change === "down" ? remainingShareCents(currentCents - newCents, sub.periodStart, sub.periodEnd, options.now) : 0;
  return {
    kind: "move",
    change,
    proration: "none",
    refundCents,
    itemId: sub.itemId,
    newPriceId: price.id,
    newQuantity,
    currentCents,
    newCents,
    held: annual && !options.includeAnnual,
    ...endingMark,
  };
}

/**
 * Every reason a person must look at this subscription, in this order; the
 * first is the report's `reason` (`not_notified`, decided after the price, comes
 * first, followed only by the cancel of one set to end). All of them are listed so a later reader
 * (the notice emails) never takes a cancelling one for a plain one when it also
 * has a discount or tax.
 */
function manualReasons(sub: CutoverSubscription): CutoverManualReason[] {
  const reasons: CutoverManualReason[] = [];
  if (sub.pricing === null || !sub.itemId || !sub.interval || sub.unitAmountCents === null) reasons.push("unknown_price");
  // Before any other reason, so every one not in USD is listed as such (Tenny, #proj-commercial:#35 msg 0f050429).
  if (sub.currency !== "usd") reasons.push("currency");
  if (sub.status === "past_due") reasons.push("past_due");
  else if (sub.status === "trialing") reasons.push("trialing");
  else if (sub.status !== "active") reasons.push("not_active");
  if (sub.billingSource !== "subscription") reasons.push("not_billed_by_subscription");
  if (sub.cancelAtPeriodEnd) reasons.push("cancel_at_period_end");
  if (sub.cancelAt) reasons.push("cancel_at");
  if (sub.hasSchedule) reasons.push("schedule");
  if (sub.pendingUpdate) reasons.push("pending_update");
  if (sub.paused) reasons.push("paused");
  if (sub.hasDiscount) reasons.push("discount");
  if (sub.hasTax) reasons.push("tax");
  if (sub.extraItems) reasons.push("extra_items");
  if (!sub.periodStart || !sub.periodEnd || sub.periodEnd <= sub.periodStart) reasons.push("no_period");
  return reasons;
}

/** The part of `cents` for what is left of the period at `now`, rounded to the cent. */
export function remainingShareCents(cents: number, periodStart: Date, periodEnd: Date, now: Date): number {
  const total = periodEnd.getTime() - periodStart.getTime();
  const left = Math.min(total, Math.max(0, periodEnd.getTime() - now.getTime()));
  return Math.round((cents * left) / total);
}

export interface CutoverReportRow {
  serverId: string;
  stripeSubscriptionId: string;
  interval: CutoverInterval | null;
  seatQuantity: number;
  people: number;
  renewsAt: string | null;
  /** Stripe's billing cycle anchor (see CutoverSubscription); null when the subscription wasn't read. */
  billingCycleAnchor: string | null;
  currency: string;
  paidIn: string | null;
  decision: CutoverDecision;
}

export interface CutoverSummary {
  move: Record<"down" | "same" | "up", { count: number; currentCents: number; newCents: number }>;
  held: { count: number; refundCents: number };
  wait: { count: number; currentCents: number; newCents: number };
  manual: Partial<Record<CutoverManualReason, number>>;
  done: number;
  /** Refunds the run would make now (held ones excluded). */
  refunds: { count: number; cents: number };
  /**
   * Every subscription not in USD, whatever its decision, by currency: none is
   * moved, and how to handle them is the owners' call (cindyz or tygg).
   */
  nonUsd: { count: number; byCurrency: Record<string, number> };
  /**
   * Subscriptions whose latest payment was converted to the buyer's currency
   * (Adaptive Pricing), by that currency. They are billed in USD and move as
   * usual; the owners should know they are in before approving.
   */
  localCurrency: { count: number; byCurrency: Record<string, number> };
}

export function summarizeProPricingCutover(rows: readonly CutoverReportRow[]): CutoverSummary {
  const summary: CutoverSummary = {
    move: { down: zero(), same: zero(), up: zero() },
    held: { count: 0, refundCents: 0 },
    wait: zero(),
    manual: {},
    done: 0,
    refunds: { count: 0, cents: 0 },
    nonUsd: { count: 0, byCurrency: {} },
    localCurrency: { count: 0, byCurrency: {} },
  };
  const count = (group: { count: number; byCurrency: Record<string, number> }, currency: string) => {
    group.count += 1;
    group.byCurrency[currency] = (group.byCurrency[currency] ?? 0) + 1;
  };
  for (const { decision, currency, paidIn } of rows) {
    if (currency !== "usd") count(summary.nonUsd, currency);
    if (paidIn) count(summary.localCurrency, paidIn);
    if (decision.kind === "move" && decision.held) {
      summary.held.count += 1;
      summary.held.refundCents += decision.refundCents;
    } else if (decision.kind === "move") {
      add(summary.move[decision.change], decision.currentCents, decision.newCents);
      if (decision.refundCents > 0) {
        summary.refunds.count += 1;
        summary.refunds.cents += decision.refundCents;
      }
    } else if (decision.kind === "finish_refund") {
      summary.refunds.count += 1;
      summary.refunds.cents += decision.refundCents;
    } else if (decision.kind === "wait") add(summary.wait, decision.currentCents, decision.newCents);
    else if (decision.kind === "manual") summary.manual[decision.reason] = (summary.manual[decision.reason] ?? 0) + 1;
    else summary.done += 1;
  }
  return summary;
}

function zero() {
  return { count: 0, currentCents: 0, newCents: 0 };
}

function add(bucket: { count: number; currentCents: number; newCents: number }, currentCents: number, newCents: number) {
  bucket.count += 1;
  bucket.currentCents += currentCents;
  bucket.newCents += newCents;
}

/**
 * Whether what the apply run decides now is what the approved dry run listed,
 * row for row: the same change to the same item, the same prices on both sides,
 * the same renewal date, and a refund no larger than approved (it shrinks by
 * the days between the two runs; it never grows).
 */
export function matchesApprovedRow(approved: CutoverReportRow | undefined, now: CutoverReportRow): boolean {
  if (!approved || approved.stripeSubscriptionId !== now.stripeSubscriptionId || approved.renewsAt !== now.renewsAt) return false;
  const a = approved.decision;
  const b = now.decision;
  if (a.kind === "finish_refund" && b.kind === "finish_refund") return b.refundCents <= a.refundCents;
  if (a.kind !== "move" || b.kind !== "move") return false;
  return a.change === b.change
    && a.itemId === b.itemId
    && a.newPriceId === b.newPriceId
    && a.newQuantity === b.newQuantity
    && a.proration === b.proration
    && a.held === b.held
    && a.currentCents === b.currentCents
    && a.newCents === b.newCents
    && b.refundCents <= a.refundCents
    && (a.refundCents > 0) === (b.refundCents > 0)
    && (a.ending === true) === (b.ending === true);
}
