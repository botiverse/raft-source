/**
 * The notice emails for per-person Pro pricing (person_v2, task
 * #proj-commercial:#35): who gets which letter, with which numbers. Planned
 * from the cutover's dry-run report (proPricingCutover.ts) so the amounts are
 * the ones the cutover itself decided, and from each server's owners now.
 * Wording: proPricingNoticeEmail.ts. Command: scripts/pro-pricing-notice.ts.
 *
 * - Cheaper, the same, dearer: the report's decision. A dearer one that the
 *   report says waits is dearer too; when it switches is worked out here.
 * - Cancelling at period end, or a payment being retried: the report leaves
 *   them to a person, but their owners still hear the new price (they may keep
 *   the subscription). Their change is worked out here with the same rules as
 *   the cutover (a seat at the seat_v1 price now, a person at the person_v2
 *   price after, at least one). A cheaper one set to end is mailed with its
 *   refund (cindyz 11-30, card c9b1c5c1): the cutover moves and refunds it on
 *   D like any cheaper one (a move marked `ending`), and it still ends. A cheaper one whose payment is
 *   being retried is held: nobody has promised it a refund.
 * - Everything else the report left to a person (a date to cancel on, a
 *   discount, tax, not active, no Stripe subscription, ...) is listed as held,
 *   never mailed: someone decides first.
 *
 * Dates are projected to the switch day D, not read from the report's split:
 * the report says what would happen if it ran now, the emails what happens on
 * D. On D a subscription is moved when its next renewal is at least 30 days
 * after the notice (noticeAt); one renewing sooner keeps that renewal at
 * today's price and moves at the second run, on noticeAt + 30 days. Renewals
 * are stepped as Stripe bills them, from the subscription's billing cycle
 * anchor (its day of the month, or the month's last day; its time of day).
 *
 * Only a report with every field this needs is accepted (checkNoticeReport):
 * made with --include-annual, each row's billing cycle anchor, each manual
 * row's full list of reasons.
 *
 * No I/O here: the command reads, this decides, the email renders.
 */
import { PRO_PRICING_RULES, type ProPricing } from "@botiverse/raft-shared";
import { CUTOVER_NOTICE_DAYS, remainingShareCents, type CutoverInterval, type CutoverManualReason, type CutoverReportRow } from "./proPricingCutover";

const DAY_MS = 24 * 60 * 60 * 1000;

export type NoticeLetter = "dearer" | "cheaper" | "same" | "prepaid";

export interface NoticeOwner {
  userId: string;
  name: string;
  email: string;
}

/** A server named in the report or holding prepaid Pro: its name and its owners now. */
export interface NoticeServer {
  serverId: string;
  name: string;
  owners: NoticeOwner[];
}

/** Prepaid Pro time that makes a server Pro now (planService's entitlement). */
export interface NoticePrepaidGrant {
  serverId: string;
  endsAt: Date;
  seatQuantity: number;
  inGrace: boolean;
}

/** The numbers one letter says. Dates are ISO; amounts are cents for one period of `interval`. */
export interface NoticeValues {
  interval: CutoverInterval | null;
  /** People on the server when the report was made: the seats under person_v2 (at least one). */
  people: number;
  seatsNow: number;
  currentCents: number;
  newCents: number;
  /** The day the new pricing starts for everyone (D). */
  startsAt: string;
  /** The day this subscription moves: D, or the second run for a dearer one that renews soon after D. */
  switchAt: string;
  /** Dearer: the first renewal charged at the new price. */
  firstNewChargeAt: string | null;
  /** Dearer, moving at the second run: its renewal between D and then, still at today's price. */
  oldPriceRenewalAt: string | null;
  /** Cheaper, monthly or annual: the refund for the rest of the period, estimated at D. */
  refundCents: number | null;
  /** Cancelling at period end: the day it ends. */
  endsAt: string | null;
  /** Prepaid: the end of the time paid for. */
  prepaidEndsAt: string | null;
  /** More seats than people now: the switch sets the seats to the people. */
  overbought: boolean;
}

export interface PlannedNotice {
  serverId: string;
  /** The subscription the letter is about (null for prepaid time): what the cutover's --notified list names. */
  stripeSubscriptionId: string | null;
  serverName: string;
  letter: NoticeLetter;
  /** The letter and what changes its wording, e.g. `dearer.monthly.second_run.ending`; samples are picked per variant. */
  variant: string;
  /** What the report said: the decision (`down`, `wait`, ...) or the manual reason; `prepaid` for prepaid time. */
  from: string;
  values: NoticeValues;
  recipients: NoticeOwner[];
}

export type NoticeHeldReason =
  | CutoverManualReason
  | "annual_not_included"
  | "done"
  | "finish_refund"
  | "no_renewal_date"
  | "no_billing_anchor"
  /** The report's renewal isn't on its anchor's days: the projection can't be trusted for it. */
  | "renewal_off_anchor"
  | "ends_before_switch"
  /** Cancelling or a payment being retried, and cheaper: the cutover credits or refunds none of these by itself; the owners decide first. */
  | "manual_cheaper"
  | "prepaid_in_grace"
  | "server_missing"
  | "no_owner"
  | "duplicate_server"
  /**
   * Mailed by an earlier send (a later batch for subscriptions started after
   * the first notice, cindyz 12-01): never a second letter to the same server.
   */
  | "notified_before";

export interface HeldNotice {
  serverId: string;
  reason: NoticeHeldReason;
  /** A manual row: every reason the report gave. */
  reasons?: CutoverManualReason[];
}

export interface NoticePlanOptions {
  /** D: the day the new pricing starts and the cutover's first run. */
  switchAt: Date;
  /** When the notice goes out: the report's --notice-at. */
  noticeAt: Date;
}

/**
 * A subscription the cutover would move (down, same, up or wait) whose owners
 * get no letter. It isn't on the notified list, so a dearer one is never moved;
 * a cheaper or same one is moved without a letter.
 */
export interface NotNotified {
  stripeSubscriptionId: string;
  serverId: string;
  reason: NoticeHeldReason;
}

export interface NoticePlan {
  notices: PlannedNotice[];
  held: HeldNotice[];
  /** Every row the cutover would move that this plan doesn't mail, with why: for the operator's warning. */
  notNotified: NotNotified[];
}

/** The second run: no dearer price is charged before 30 days after the notice. */
export function secondRunAt(noticeAt: Date): Date {
  return new Date(noticeAt.getTime() + CUTOVER_NOTICE_DAYS * DAY_MS);
}

/** One period's price in cents under `pricing`, for `quantity` seats. */
export function periodPriceCents(pricing: ProPricing, interval: CutoverInterval, quantity: number): number {
  const rules = PRO_PRICING_RULES[pricing];
  return quantity * Math.round((interval === "annual" ? rules.annualUsd : rules.monthlyUsd) * 100);
}

/**
 * The `n`th renewal from Stripe's billing cycle anchor (the anchor is the 0th):
 * on the anchor's day of the month, or the month's last day when it has fewer
 * (an anchor on the 31st renews on Nov 30, then Dec 31), at the anchor's UTC
 * time of day; annual ones in the anchor's month.
 */
export function renewalFromAnchor(anchor: Date, n: number, interval: CutoverInterval): Date {
  const months = anchor.getUTCMonth() + n * (interval === "annual" ? 12 : 1);
  const year = anchor.getUTCFullYear() + Math.floor(months / 12);
  const month = ((months % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(anchor.getUTCDate(), lastDay),
    anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds(), anchor.getUTCMilliseconds()));
}

/** The billing period running at `at`: the renewal at or before it and the one after, from the anchor. */
export function periodAt(anchor: Date, at: Date, interval: CutoverInterval): { start: Date; end: Date } {
  const step = interval === "annual" ? 12 : 1;
  let n = Math.floor(((at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + at.getUTCMonth() - anchor.getUTCMonth()) / step);
  while (renewalFromAnchor(anchor, n, interval) > at) n--;
  while (renewalFromAnchor(anchor, n + 1, interval) <= at) n++;
  return { start: renewalFromAnchor(anchor, n, interval), end: renewalFromAnchor(anchor, n + 1, interval) };
}

/** Manual reasons the notice still mails: the owners may keep the subscription, so they hear the new price. */
const MAILED_MANUAL_REASONS: ReadonlySet<CutoverManualReason> = new Set(["past_due", "cancel_at_period_end"]);

/**
 * A cutover dry-run report the notice can be planned from, or why not. Older
 * reports (before 2026-11-25) lack the anchor and the full reasons, and the
 * annual subscriptions are only in one made with --include-annual.
 */
export function checkNoticeReport(report: unknown): { noticeAt: Date; rows: CutoverReportRow[] } {
  const r = report as { kind?: unknown; noticeAt?: unknown; includeAnnual?: unknown; rows?: unknown };
  if (!r || r.kind !== "dry_run" || !Array.isArray(r.rows) || typeof r.noticeAt !== "string") throw new Error("not a cutover dry-run report");
  const noticeAt = new Date(r.noticeAt);
  if (Number.isNaN(noticeAt.getTime())) throw new Error("the report has no notice time");
  if (r.includeAnnual !== true) throw new Error("the report was made without --include-annual: annual owners would get no letter; make the dry run with --include-annual");
  const rows = r.rows as CutoverReportRow[];
  for (const row of rows) {
    if (row.billingCycleAnchor === undefined) throw new Error(`row ${row.stripeSubscriptionId} has no billingCycleAnchor: the report is older than the notice; make a new dry run`);
    if (row.decision.kind === "manual" && !Array.isArray(row.decision.reasons)) throw new Error(`manual row ${row.stripeSubscriptionId} lists no reasons: the report is older than the notice; make a new dry run`);
  }
  return { noticeAt, rows };
}

type Change = { letter: "dearer" | "cheaper" | "same"; currentCents: number; newCents: number };
type Held = { held: NoticeHeldReason; reasons?: CutoverManualReason[] };

/** What the report decided, or why the row is held. */
function changeOf(row: CutoverReportRow): Change | Held {
  const decision = row.decision;
  if (decision.kind === "move") {
    if (decision.held) return { held: "annual_not_included" };
    const letter = decision.change === "down" ? "cheaper" : decision.change === "same" ? "same" : "dearer";
    return { letter, currentCents: decision.currentCents, newCents: decision.newCents };
  }
  if (decision.kind === "wait") return { letter: "dearer", currentCents: decision.currentCents, newCents: decision.newCents };
  if (decision.kind === "done") return { held: "done" };
  if (decision.kind === "finish_refund") return { held: "finish_refund" };
  // Mailed only when nothing else is true of it: a discount, tax or schedule beside cancelling changes what it pays.
  // Stripe also fills `cancel_at` (the period end) whenever `cancel_at_period_end` is set, so that pair is one
  // "ending" (test mode, 11-30); `cancel_at` alone is a cancel on a chosen date and stays held.
  const endingAtPeriodEnd = decision.reasons.includes("cancel_at_period_end");
  const other = decision.reasons.find((reason) => !MAILED_MANUAL_REASONS.has(reason) && !(endingAtPeriodEnd && reason === "cancel_at"));
  if (other || decision.reasons.length === 0) return { held: other ?? decision.reason, reasons: decision.reasons };
  // The cutover's rules, for a subscription it leaves to a person.
  if (!row.interval) return { held: "unknown_price" };
  const currentCents = periodPriceCents("seat_v1", row.interval, row.seatQuantity);
  const newCents = periodPriceCents("person_v2", row.interval, Math.max(1, row.people));
  const letter = newCents < currentCents ? "cheaper" : newCents === currentCents ? "same" : "dearer";
  return { letter, currentCents, newCents };
}

function from(row: CutoverReportRow): string {
  const decision = row.decision;
  if (decision.kind === "move") return decision.change;
  if (decision.kind === "manual") return decision.reason;
  return decision.kind;
}

/** The letter for one subscription in the report, or why it is held. */
export function planSubscriptionNotice(row: CutoverReportRow, server: NoticeServer, options: NoticePlanOptions): PlannedNotice | HeldNotice {
  const held = (reason: NoticeHeldReason): HeldNotice => ({
    serverId: row.serverId, reason, ...(row.decision.kind === "manual" ? { reasons: row.decision.reasons } : {}),
  });
  const change = changeOf(row);
  if ("held" in change) return { serverId: row.serverId, reason: change.held, ...(change.reasons ? { reasons: change.reasons } : {}) };
  // Set to end: left to a person, or moved (or waiting to be) by the cutover and still ending.
  const ending = (row.decision.kind === "manual" && row.decision.reasons.includes("cancel_at_period_end"))
    || ((row.decision.kind === "move" || row.decision.kind === "wait") && row.decision.ending === true);
  const renewsAt = row.renewsAt ? new Date(row.renewsAt) : null;
  const anchor = row.billingCycleAnchor ? new Date(row.billingCycleAnchor) : null;
  const switchAt = options.switchAt;
  const people = Math.max(1, row.people);
  const values: NoticeValues = {
    interval: row.interval,
    people,
    seatsNow: row.seatQuantity,
    currentCents: change.currentCents,
    newCents: change.newCents,
    startsAt: switchAt.toISOString(),
    switchAt: switchAt.toISOString(),
    firstNewChargeAt: null,
    oldPriceRenewalAt: null,
    refundCents: null,
    endsAt: null,
    prepaidEndsAt: null,
    overbought: change.letter !== "same" && row.seatQuantity > people,
  };
  if (ending) {
    if (!renewsAt) return held("no_renewal_date");
    // Gone before the new pricing starts: nothing to tell.
    if (renewsAt <= switchAt) return held("ends_before_switch");
    values.endsAt = renewsAt.toISOString();
  }
  let secondRun = false;
  if (change.letter === "cheaper" && row.decision.kind === "manual" && !(ending && !row.decision.reasons.includes("past_due"))) return held("manual_cheaper");
  if (change.letter !== "same") {
    if (!renewsAt || !row.interval) return held("no_renewal_date");
    if (!anchor) return held("no_billing_anchor");
    // The renewal the report read must be one of the anchor's: else the dates below would be guesses.
    if (periodAt(anchor, new Date(renewsAt.getTime() - 1), row.interval).end.getTime() !== renewsAt.getTime()) return held("renewal_off_anchor");
    const period = periodAt(anchor, switchAt, row.interval);
    if (change.letter === "dearer") {
      const run2 = secondRunAt(options.noticeAt);
      if (period.end >= run2) {
        values.firstNewChargeAt = period.end.toISOString();
      } else {
        secondRun = true;
        values.switchAt = run2.toISOString();
        values.oldPriceRenewalAt = period.end.toISOString();
        values.firstNewChargeAt = periodAt(anchor, period.end, row.interval).end.toISOString();
      }
    } else {
      values.refundCents = remainingShareCents(change.currentCents - change.newCents, period.start, period.end, switchAt);
    }
  }
  const variant = [change.letter, row.interval ?? "unknown", ...(secondRun ? ["second_run"] : []), ...(ending ? ["ending"] : [])].join(".");
  return { serverId: row.serverId, stripeSubscriptionId: row.stripeSubscriptionId, serverName: server.name, letter: change.letter, variant, from: from(row), values, recipients: server.owners };
}

/** The letter for a server on prepaid Pro time. */
export function planPrepaidNotice(grant: NoticePrepaidGrant, server: NoticeServer, options: NoticePlanOptions): PlannedNotice | HeldNotice {
  if (grant.inGrace) return { serverId: grant.serverId, reason: "prepaid_in_grace" };
  const at = options.switchAt.toISOString();
  return {
    serverId: grant.serverId,
    stripeSubscriptionId: null,
    serverName: server.name,
    letter: "prepaid",
    variant: "prepaid",
    from: "prepaid",
    values: {
      interval: null,
      people: 0,
      seatsNow: grant.seatQuantity,
      currentCents: 0,
      newCents: 0,
      startsAt: at,
      switchAt: at,
      firstNewChargeAt: null,
      oldPriceRenewalAt: null,
      refundCents: null,
      endsAt: null,
      prepaidEndsAt: grant.endsAt.toISOString(),
      overbought: false,
    },
    recipients: server.owners,
  };
}

/** Every letter, one per server (each sent to all its owners), and every server held back with why. */
export function planProPricingNotices(input: {
  rows: readonly CutoverReportRow[];
  prepaid: readonly NoticePrepaidGrant[];
  servers: ReadonlyMap<string, NoticeServer>;
  options: NoticePlanOptions;
  /**
   * A later batch: the servers an earlier send mailed, each with the
   * subscriptions its letters were about (null for prepaid time). They are
   * held as `notified_before`. One the cutover would move under a
   * subscription those letters weren't about is also named for the warning:
   * it isn't on that send's notified list.
   */
  notifiedBefore?: ReadonlyMap<string, ReadonlySet<string | null>>;
}): NoticePlan {
  const plan: NoticePlan = { notices: [], held: [], notNotified: [] };
  const seen = new Set<string>();
  /** The hold, if any: null when the letter is planned. */
  const add = (serverId: string, decide: (server: NoticeServer) => PlannedNotice | HeldNotice): HeldNotice | null => {
    const hold = (held: HeldNotice) => {
      plan.held.push(held);
      return held;
    };
    if (seen.has(serverId)) return hold({ serverId, reason: "duplicate_server" });
    seen.add(serverId);
    if (input.notifiedBefore?.has(serverId)) return hold({ serverId, reason: "notified_before" });
    const server = input.servers.get(serverId);
    if (!server) return hold({ serverId, reason: "server_missing" });
    const result = decide(server);
    if ("reason" in result) return hold(result);
    if (result.recipients.length === 0) return hold({ serverId, reason: "no_owner" });
    plan.notices.push(result);
    return null;
  };
  for (const row of input.rows) {
    const held = add(row.serverId, (server) => planSubscriptionNotice(row, server, input.options));
    // The cutover leaves manual, done and finish_refund rows alone anyway; anything it would move must have been mailed.
    const toldBefore = held?.reason === "notified_before" && input.notifiedBefore?.get(row.serverId)?.has(row.stripeSubscriptionId) === true;
    if (held && !toldBefore && (row.decision.kind === "move" || row.decision.kind === "wait")) {
      plan.notNotified.push({ stripeSubscriptionId: row.stripeSubscriptionId, serverId: row.serverId, reason: held.reason });
    }
  }
  for (const grant of input.prepaid) add(grant.serverId, (server) => planPrepaidNotice(grant, server, input.options));
  return plan;
}

export interface NoticePlanSummary {
  servers: number;
  emails: number;
  byVariant: Record<string, number>;
  held: Partial<Record<NoticeHeldReason, number>>;
  /** Rows the cutover would move that get no letter (dearer ones stay unmoved: not on the notified list). */
  notNotified: number;
}

export function summarizeNoticePlan(plan: NoticePlan): NoticePlanSummary {
  const summary: NoticePlanSummary = { servers: plan.notices.length, emails: 0, byVariant: {}, held: {}, notNotified: plan.notNotified.length };
  for (const notice of plan.notices) {
    summary.emails += notice.recipients.length;
    summary.byVariant[notice.variant] = (summary.byVariant[notice.variant] ?? 0) + 1;
  }
  for (const { reason } of plan.held) summary.held[reason] = (summary.held[reason] ?? 0) + 1;
  return summary;
}

/** The provider's idempotency key for one owner's letter: a retried send is dropped at Resend for 24 hours. */
export function noticeIdempotencyKey(serverId: string, userId: string): string {
  return `raft-pro-pricing-notice-v1-${serverId}-${userId}`;
}
