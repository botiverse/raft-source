/**
 * The Stripe side of the per-person cutover (proPricingCutover.ts decides):
 * reading the facts, checking the person Prices, and moving one subscription.
 * Run only through scripts/pro-pricing-cutover.ts, by a person or a production
 * one-off launch, after cindyz or tygg approved the dry run (task
 * #proj-commercial:#35). Every launch first probes the writes an apply makes
 * and the reads its refund makes (`probeCutoverPermissions`).
 *
 * Before any write, Stripe previews the subscription's next invoice on the new
 * Price: its total after discounts and before tax must be the price decided, with
 * no discount, credit or tax on it, or the run stops with nothing changed. The
 * write runs under the server lock in-app seat changes take, after checking the
 * subscription (discounts and tax included) and the people count are still what
 * was decided. Every write is safe to repeat: its idempotency key names the
 * decision and its parameters are fixed by the approved report, a marker in the
 * metadata keeps a moved subscription from moving again, and a refund is
 * promised in that same write (`pending:<cents>`) and recorded after. A run that
 * stops in between leaves the refund to a later run, from a new dry run (which
 * lists it as `finish_refund`) and its own approval; that run counts what this
 * cutover already refunded or credited first.
 *
 * Refunds assume nothing was taxed: they are the pre-tax difference, made on the
 * payment without a credit note. A subscription with tax is left to a person,
 * and a taxed invoice stops its refund before anything is refunded.
 */
import { createHash } from "node:crypto";
import type Stripe from "stripe";
import { and, inArray, isNotNull } from "drizzle-orm";
import { PRO_PRICING_RULES } from "@botiverse/raft-shared";
import type { ProPricing } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import type { DatabaseExecutor } from "../db/index";
import { subscriptions } from "../db/schema";
import { getServerBillingEntitlement, getServerBillingUsage } from "./planService";
import { refreshSubscriptionForServer, subscriptionMetadataForSeatQuantity, withServerSubscriptionLockForCutover } from "./billingService";
import type { StripePriceIds } from "./billingService";
import { decideProPricingCutover, matchesApprovedRow } from "./proPricingCutover";
import type { CutoverDecision, CutoverInterval, CutoverPersonPrices, CutoverPlanOptions, CutoverReportRow, CutoverSubscription, CutoverUnread } from "./proPricingCutover";

export const CUTOVER_MARKER_KEY = "raft_pro_pricing_cutover";
export const CUTOVER_REFUND_KEY = "raft_pro_pricing_cutover_refund";
const CUTOVER_REFUND_TAG = "raftPricingCutover";
const DAY_MS = 24 * 60 * 60 * 1000;

/** The person Prices, read from Stripe: they must be exactly the owners' prices before anything moves. */
export async function readPersonPrices(stripe: Stripe, priceIds: Required<StripePriceIds>): Promise<CutoverPersonPrices> {
  const rules = PRO_PRICING_RULES.person_v2;
  const [monthly, annual, seat] = await Promise.all([
    stripe.prices.retrieve(priceIds.proPersonMonthly),
    stripe.prices.retrieve(priceIds.proPersonAnnual),
    stripe.prices.retrieve(priceIds.proSeatMonthly),
  ]);
  const productOf = (price: Stripe.Price) => (typeof price.product === "string" ? price.product : price.product.id);
  const check = (price: Stripe.Price, interval: "month" | "year", cents: number) => {
    const problems = [
      !price.active && "inactive",
      price.currency !== "usd" && `currency ${price.currency}`,
      price.billing_scheme !== "per_unit" && `billing scheme ${price.billing_scheme}`,
      (price.recurring?.interval !== interval || price.recurring?.interval_count !== 1) && `not every ${interval}`,
      price.unit_amount !== cents && `unit amount ${price.unit_amount}, expected ${cents}`,
      productOf(price) !== productOf(seat) && "not under the Pro product",
      (price.tax_behavior ?? null) !== (seat.tax_behavior ?? null) && `tax behavior ${price.tax_behavior}, the seat Price's is ${seat.tax_behavior}`,
    ].filter(Boolean);
    if (problems.length > 0) throw new Error(`Person Price ${price.id}: ${problems.join(", ")}`);
  };
  const monthlyCents = Math.round(rules.monthlyUsd * 100);
  const annualCents = Math.round(rules.annualUsd * 100);
  check(monthly, "month", monthlyCents);
  check(annual, "year", annualCents);
  return { monthly: { id: monthly.id, unitAmountCents: monthlyCents }, annual: { id: annual.id, unitAmountCents: annualCents } };
}

/**
 * Discounts and tax on a subscription retrieved with its customer expanded; the
 * cutover leaves both to a person. A customer that wasn't expanded counts as
 * discounted: unknown is not "none".
 */
function discountAndTax(stripeSub: Stripe.Subscription, item: Stripe.SubscriptionItem | null | undefined): { hasDiscount: boolean; hasTax: boolean } {
  const customer = stripeSub.customer;
  const customerDiscount = typeof customer === "string" ? true : "deleted" in customer && customer.deleted ? false : (customer as Stripe.Customer).discount != null;
  return {
    hasDiscount: (stripeSub.discounts?.length ?? 0) > 0 || (item?.discounts?.length ?? 0) > 0 || customerDiscount,
    hasTax: stripeSub.automatic_tax?.enabled === true || (stripeSub.default_tax_rates?.length ?? 0) > 0 || (item?.tax_rates?.length ?? 0) > 0,
  };
}

/**
 * What is wrong with a previewed next invoice for `expectedCents`: it must be in
 * USD (the cents compared are USD cents), its total after discounts and before
 * tax must be exactly that, and nothing may take from it (a discount or credit)
 * or add to it (tax). `subtotal` alone would not do: it is before subscription
 * and customer discounts. Null when it is right.
 */
export function previewProblem(invoice: Stripe.Invoice, expectedCents: number): string | null {
  const nonZero = (amounts: ReadonlyArray<{ amount: number }> | null | undefined) => (amounts ?? []).some((entry) => entry.amount !== 0);
  const problems = [
    invoice.currency !== "usd" && `currency ${invoice.currency}`,
    invoice.total_excluding_tax !== expectedCents && `total before tax ${invoice.total_excluding_tax}, expected ${expectedCents}`,
    (nonZero(invoice.total_discount_amounts) || nonZero(invoice.total_pretax_credit_amounts)) && "a discount or credit applies",
    nonZero(invoice.total_taxes) && "tax applies",
  ].filter(Boolean);
  return problems.length > 0 ? problems.join(", ") : null;
}

/**
 * The currency a subscription is billed in: its own, or its latest invoice's
 * when that is another. A latest invoice that wasn't expanded is `unknown`, so
 * it is left for a person rather than taken as USD. Adaptive Pricing changes
 * neither (see `latestPaymentCurrency`).
 */
function chargedCurrency(stripeSub: Stripe.Subscription): string {
  if (stripeSub.currency !== "usd") return stripeSub.currency;
  const invoice = stripeSub.latest_invoice;
  if (invoice == null) return stripeSub.currency;
  return typeof invoice === "string" ? "unknown" : invoice.currency;
}

/** The facts the decision needs about one Stripe subscription (retrieved with its customer and latest invoice expanded). */
export function cutoverFacts(
  serverId: string,
  stripeSub: Stripe.Subscription,
  priceIds: Required<StripePriceIds>,
  people: number,
  billingSource: CutoverSubscription["billingSource"],
  paidIn: string | null = null,
): CutoverSubscription {
  const ours = new Map<string, [ProPricing, CutoverInterval]>([
    [priceIds.proSeatMonthly, ["seat_v1", "monthly"]],
    [priceIds.proSeatAnnual, ["seat_v1", "annual"]],
    [priceIds.proPersonMonthly, ["person_v2", "monthly"]],
    [priceIds.proPersonAnnual, ["person_v2", "annual"]],
  ]);
  const item = stripeSub.items.data.find((candidate) => ours.has(candidate.price.id)) ?? null;
  const [pricing, interval] = item ? ours.get(item.price.id)! : [null, null];
  const pending = /^pending:(\d+)$/.exec(stripeSub.metadata?.[CUTOVER_REFUND_KEY] ?? "");
  const { hasDiscount, hasTax } = discountAndTax(stripeSub, item);
  return {
    serverId,
    stripeSubscriptionId: stripeSub.id,
    unread: null,
    status: stripeSub.status,
    cancelAtPeriodEnd: stripeSub.cancel_at_period_end === true,
    cancelAt: stripeSub.cancel_at != null,
    hasSchedule: stripeSub.schedule != null,
    pendingUpdate: stripeSub.pending_update != null,
    paused: stripeSub.pause_collection != null,
    hasDiscount,
    hasTax,
    extraItems: stripeSub.items.data.length > 1,
    currency: chargedCurrency(stripeSub),
    paidIn,
    billingSource,
    itemId: item?.id ?? null,
    priceId: item?.price.id ?? null,
    pricing,
    interval,
    seatQuantity: item?.quantity ?? 0,
    unitAmountCents: item?.price.unit_amount ?? null,
    people,
    periodStart: item?.current_period_start ? new Date(item.current_period_start * 1000) : null,
    periodEnd: item?.current_period_end ? new Date(item.current_period_end * 1000) : null,
    billingCycleAnchor: stripeSub.billing_cycle_anchor ? new Date(stripeSub.billing_cycle_anchor * 1000) : null,
    marker: stripeSub.metadata?.[CUTOVER_MARKER_KEY] || null,
    refundPendingCents: pending ? Number(pending[1]) : null,
  };
}

/** A live row of ours with no Stripe subscription behind it: only who it is and the server's facts; the decision sends it to a person. */
export function unreadCutoverFacts(
  serverId: string,
  stripeSubscriptionId: string,
  unread: CutoverUnread,
  people: number,
  billingSource: CutoverSubscription["billingSource"],
): CutoverSubscription {
  return {
    serverId, stripeSubscriptionId, unread, status: "unknown",
    cancelAtPeriodEnd: false, cancelAt: false, hasSchedule: false, pendingUpdate: false, paused: false,
    hasDiscount: false, hasTax: false, extraItems: false, currency: "unknown", paidIn: null, billingSource,
    itemId: null, priceId: null, pricing: null, interval: null, seatQuantity: 0, unitAmountCents: null, people,
    periodStart: null, periodEnd: null, billingCycleAnchor: null, marker: null, refundPendingCents: null,
  };
}

function stripeErrorCode(error: unknown): string | null {
  return stripeErrorFields(error).code;
}

/** What the Stripe SDK puts on its errors besides the message: `type` is the SDK's class name, `rawType` the API's. */
function stripeErrorFields(error: unknown): { type: string | null; rawType: string | null; code: string | null; statusCode: number | null } {
  const fields = (error && typeof error === "object" ? error : {}) as { type?: unknown; rawType?: unknown; code?: unknown; statusCode?: unknown };
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return { type: text(fields.type), rawType: text(fields.rawType), code: text(fields.code), statusCode: typeof fields.statusCode === "number" ? fields.statusCode : null };
}

/**
 * A Stripe error as its type, code and status only, or null for any other
 * error. Stripe's message is never shown: a permission error's message names
 * part of the API key.
 */
export function stripeErrorSummary(error: unknown): string | null {
  const { type, rawType, code, statusCode } = stripeErrorFields(error);
  if (!(error instanceof Error) || !type || !(type.startsWith("Stripe") || rawType !== null)) return null;
  return `Stripe ${type} (type ${rawType ?? "none"}, code ${code ?? "none"}, status ${statusCode ?? "none"})`;
}

/** An error's text for a log or a result file: a Stripe error without its message (`stripeErrorSummary`). */
export function cutoverErrorText(error: unknown): string {
  return stripeErrorSummary(error) ?? (error instanceof Error ? error.message : String(error));
}

/**
 * What an apply asks of Stripe that the dry run doesn't: the three writes, and
 * the reads the refund makes after the move (refundCutoverDifference). A
 * restricted key without one of them would stop an apply part way (a move made,
 * its refund refused or never worked out), so every launch asks Stripe first,
 * with ids that cannot exist: the dry run records the answers in its report and
 * the apply asks again before its first write (docs/billing/per-person-pricing.md).
 * `invoices.createPreview` is not here: it runs before the write, so a denial
 * there changes nothing.
 */
export const CUTOVER_PROBE_WRITES = ["subscriptions.update", "refunds.create", "customers.createBalanceTransaction"] as const;
export const CUTOVER_PROBE_READS = ["invoices.list", "refunds.list", "paymentIntents.retrieve", "charges.retrieve", "customers.listBalanceTransactions"] as const;
export const CUTOVER_PROBE_ENDPOINTS = [...CUTOVER_PROBE_WRITES, ...CUTOVER_PROBE_READS] as const;
export type CutoverProbeEndpoint = (typeof CUTOVER_PROBE_ENDPOINTS)[number];
export type CutoverProbeAnswer = "allowed" | "denied";
export type CutoverProbe = Record<CutoverProbeEndpoint, CutoverProbeAnswer>;

/** Ids Stripe never issues (its ids are random); the probe's calls can only miss. */
export const CUTOVER_PROBE_IDS = {
  subscription: "sub_raftprobe0000000000000000",
  charge: "ch_raftprobe0000000000000000",
  paymentIntent: "pi_raftprobe0000000000000000",
  customer: "cus_raftprobe00000000000000",
} as const;
const PROBE_METADATA = { raft_pro_pricing_cutover_probe: "1" };

/**
 * Stripe's answer to a probe call that failed: `resource_missing` means the key
 * got past the permission check to look the id up (allowed); a permission error
 * (403) means it didn't (denied). Anything else is null: the caller stops rather
 * than guess. A missing id named in the body (the refund's charge) may come back
 * as 400 rather than 404; both are past the permission check.
 */
export function classifyProbeError(error: unknown): CutoverProbeAnswer | null {
  const { type, rawType, code, statusCode } = stripeErrorFields(error);
  if (type === "StripePermissionError" || rawType === "permission_error" || statusCode === 403) return "denied";
  if (code === "resource_missing" && rawType === "invalid_request_error" && (statusCode === 404 || statusCode === 400)) return "allowed";
  return null;
}

const isProbeRead = (endpoint: CutoverProbeEndpoint): boolean => (CUTOVER_PROBE_READS as readonly string[]).includes(endpoint);

/** A list Stripe answered with nothing in it: a read filtered by an id that cannot exist, past the permission check. */
function isEmptyList(result: unknown): boolean {
  const data = result && typeof result === "object" ? (result as { data?: unknown }).data : undefined;
  return Array.isArray(data) && data.length === 0;
}

/** Asks Stripe whether this key may make each call (see CUTOVER_PROBE_ENDPOINTS); `onAnswer` sees each answer as it comes. */
export async function probeCutoverPermissions(stripe: Stripe, onAnswer: (endpoint: CutoverProbeEndpoint, answer: CutoverProbeAnswer) => void = () => {}): Promise<CutoverProbe> {
  const ids = CUTOVER_PROBE_IDS;
  const calls: Record<CutoverProbeEndpoint, () => Promise<unknown>> = {
    "subscriptions.update": () => stripe.subscriptions.update(ids.subscription, { metadata: PROBE_METADATA }),
    "refunds.create": () => stripe.refunds.create({ charge: ids.charge, amount: 1, metadata: PROBE_METADATA }),
    "customers.createBalanceTransaction": () => stripe.customers.createBalanceTransaction(ids.customer, { amount: -1, currency: "usd", metadata: PROBE_METADATA }),
    "invoices.list": () => stripe.invoices.list({ subscription: ids.subscription, limit: 1 }),
    "refunds.list": () => stripe.refunds.list({ charge: ids.charge, limit: 1 }),
    "paymentIntents.retrieve": () => stripe.paymentIntents.retrieve(ids.paymentIntent),
    "charges.retrieve": () => stripe.charges.retrieve(ids.charge),
    "customers.listBalanceTransactions": () => stripe.customers.listBalanceTransactions(ids.customer, { limit: 1 }),
  };
  const probe: Partial<CutoverProbe> = {};
  for (const endpoint of CUTOVER_PROBE_ENDPOINTS) {
    const answer = await probeOne(endpoint, calls[endpoint]);
    probe[endpoint] = answer;
    onAnswer(endpoint, answer);
  }
  return probe as CutoverProbe;
}

async function probeOne(endpoint: CutoverProbeEndpoint, call: () => Promise<unknown>): Promise<CutoverProbeAnswer> {
  let result: unknown;
  try {
    result = await call();
  } catch (error) {
    const answer = classifyProbeError(error);
    if (answer) return answer;
    throw new Error(`probe ${endpoint}: not an answer the probe knows (${cutoverErrorText(error)}); stopping before anything else`);
  }
  // A read may answer an id that cannot exist with an empty list: it got past the permission check.
  if (isProbeRead(endpoint) && isEmptyList(result)) return "allowed";
  throw new Error(isProbeRead(endpoint)
    ? `probe ${endpoint}: Stripe found something for an id that cannot exist; stopping`
    : `probe ${endpoint}: Stripe accepted a write to an id that cannot exist; stopping`);
}

/** The probed calls the key may not make; empty when it may make them all. A probe that isn't one, or an older one with fewer calls, lacks them. */
export function probeNotAllowed(probe: unknown): CutoverProbeEndpoint[] {
  const answers = (probe && typeof probe === "object" ? probe : {}) as Partial<Record<string, unknown>>;
  return CUTOVER_PROBE_ENDPOINTS.filter((endpoint) => answers[endpoint] !== "allowed");
}

/** What reading one live row needs from our database: the server's billing source and its people now. */
export interface CutoverRowLookups {
  source(serverId: string): Promise<CutoverSubscription["billingSource"]>;
  people(serverId: string): Promise<number>;
}

/**
 * One live row's facts, read fresh from Stripe. A row whose id isn't a Stripe
 * subscription, or that Stripe doesn't have, is reported for a person; any other
 * Stripe error still stops the run.
 */
export async function readCutoverRow(
  stripe: Stripe,
  priceIds: Required<StripePriceIds>,
  row: { serverId: string; stripeSubscriptionId: string },
  lookups: CutoverRowLookups,
): Promise<CutoverSubscription> {
  const source = await lookups.source(row.serverId);
  const people = await lookups.people(row.serverId);
  if (!row.stripeSubscriptionId.startsWith("sub_")) return unreadCutoverFacts(row.serverId, row.stripeSubscriptionId, "not_stripe", people, source);
  let stripeSub: Stripe.Subscription;
  try {
    stripeSub = await stripe.subscriptions.retrieve(row.stripeSubscriptionId, { expand: ["customer", "latest_invoice"] });
  } catch (error) {
    if (stripeErrorCode(error) === "resource_missing") return unreadCutoverFacts(row.serverId, row.stripeSubscriptionId, "stripe_missing", people, source);
    throw error;
  }
  const paidIn = await latestPaymentCurrency(stripe, stripeSub);
  return cutoverFacts(row.serverId, stripeSub, priceIds, people, source, paidIn);
}

async function peopleNow(db: DatabaseExecutor, serverId: string): Promise<number> {
  return (await getServerBillingUsage(db, serverId, "person_v2")).humans;
}

/**
 * The currency the latest invoice's payment was charged in when Stripe converted
 * it for the buyer (Adaptive Pricing): the subscription and invoice stay USD and
 * only the payment carries `presentment_details`. Null when paid in the
 * invoice's own currency or nothing paid it. Read for the report only.
 */
export async function latestPaymentCurrency(stripe: Stripe, stripeSub: Stripe.Subscription): Promise<string | null> {
  const invoice = stripeSub.latest_invoice;
  const invoiceId = typeof invoice === "string" ? invoice : invoice?.id;
  if (!invoiceId) return null;
  const invoiceCurrency = typeof invoice === "string" || !invoice ? stripeSub.currency : invoice.currency;
  const allocations = await stripe.invoicePayments.list({ invoice: invoiceId, status: "paid", limit: 10, expand: ["data.payment.payment_intent", "data.payment.charge"] });
  for (const { payment } of allocations.data) {
    const paid = payment.type === "payment_intent" ? payment.payment_intent : payment.type === "charge" ? payment.charge : null;
    const currency = paid && typeof paid !== "string" ? paid.presentment_details?.presentment_currency?.toLowerCase() : undefined;
    if (currency && currency !== invoiceCurrency) return currency;
  }
  return null;
}

/** Every subscription Raft holds as live, read fresh from Stripe, with the server's people and billing source now. */
export async function readCutoverSubscriptions(
  db: DatabaseExecutor,
  stripe: Stripe,
  priceIds: Required<StripePriceIds>,
  only: ReadonlySet<string> | null = null,
): Promise<CutoverSubscription[]> {
  const rows = await db
    .select({ serverId: subscriptions.serverId, stripeSubscriptionId: subscriptions.stripeSubscriptionId })
    .from(subscriptions)
    .where(and(isNotNull(subscriptions.stripeSubscriptionId), inArray(subscriptions.status, ["active", "past_due"])));
  const lookups: CutoverRowLookups = {
    source: async (serverId) => (await getServerBillingEntitlement(db, serverId)).source,
    people: (serverId) => peopleNow(db, serverId),
  };
  const facts: CutoverSubscription[] = [];
  for (const row of rows) {
    if (!row.stripeSubscriptionId || (only && !only.has(row.stripeSubscriptionId))) continue;
    facts.push(await readCutoverRow(stripe, priceIds, { serverId: row.serverId, stripeSubscriptionId: row.stripeSubscriptionId }, lookups));
  }
  return facts;
}

/** A report row for one subscription and its decision. */
export function cutoverRow(sub: CutoverSubscription, decision: CutoverDecision): CutoverReportRow {
  return {
    serverId: sub.serverId,
    stripeSubscriptionId: sub.stripeSubscriptionId,
    interval: sub.interval,
    seatQuantity: sub.seatQuantity,
    people: sub.people,
    renewsAt: sub.periodEnd?.toISOString() ?? null,
    billingCycleAnchor: sub.billingCycleAnchor?.toISOString() ?? null,
    currency: sub.currency,
    paidIn: sub.paidIn,
    decision,
  };
}

export interface CutoverRefundOutcome {
  status: "none" | "refunded" | "credited" | "refunded_and_credited";
  cents: number;
  refundIds: string[];
  creditId: string | null;
}

export interface CutoverMoveOutcome {
  stripeSubscriptionId: string;
  serverId: string;
  /** The price change and the refund are told apart (Tenny): one can succeed without the other. */
  priceChange: "moved" | "not_moved" | "already_moved";
  refund: CutoverRefundOutcome | { status: "failed"; error: string; refundIds: string[] };
  /** The next recurring invoice's total before tax, previewed before the write and read back after it. */
  nextInvoice: { before: number | null; after: number | null; expectedCents: number } | null;
  /**
   * The people counted again after the move. Joins don't take the lock the
   * write holds, so one landing between the count and the refresh leaves the
   * server one person over its new quantity, and nothing raises the quantity:
   * the operator sees it here (`peopleAfter` other than `quantity`).
   */
  peopleAfter: number | null;
  /** The quantity the move set (the people counted under the lock); null when nothing was moved now. */
  quantity: number | null;
  error: string | null;
}

/** The decisions an apply acts on. */
export type CutoverApplyDecision = Extract<CutoverDecision, { kind: "move" } | { kind: "finish_refund" }>;

/** What applying needs besides Stripe; the defaults are the server's own. */
export interface CutoverApplyDeps {
  lock: <T>(serverId: string, work: () => Promise<T>) => Promise<T>;
  people: (serverId: string) => Promise<number>;
  refresh: (serverId: string) => Promise<void>;
}

export const DEFAULT_CUTOVER_DEPS: CutoverApplyDeps = {
  lock: withServerSubscriptionLockForCutover,
  people: (serverId) => peopleNow(getDb(), serverId),
  refresh: refreshSubscriptionForServer,
};

/**
 * Move one subscription as decided, or finish a refund an earlier run promised.
 * `approvedAt` is the approved report's time: it is what the write records, so a
 * repeated attempt sends the same request. Throws nothing: the outcome says
 * what happened, and the caller stops the run on any error.
 */
export async function applyCutoverDecision(
  stripe: Stripe,
  sub: CutoverSubscription,
  decision: CutoverApplyDecision,
  approvedAt: string,
  deps: CutoverApplyDeps = DEFAULT_CUTOVER_DEPS,
): Promise<CutoverMoveOutcome> {
  const outcome: CutoverMoveOutcome = {
    stripeSubscriptionId: sub.stripeSubscriptionId,
    serverId: sub.serverId,
    priceChange: decision.kind === "move" ? "not_moved" : "already_moved",
    refund: { status: "none", cents: 0, refundIds: [], creditId: null },
    nextInvoice: null,
    peopleAfter: null,
    quantity: decision.kind === "move" ? decision.newQuantity : null,
    error: null,
  };
  try {
    if (decision.kind === "move") {
      // Stripe has no next invoice for one set to end (`invoice_upcoming_none`, test mode 12-01): it is
      // previewed as if kept, which is what its letter says keeping it costs. Nothing is written by a preview.
      const kept = decision.ending ? { cancel_at_period_end: false } : {};
      // 1. Stripe's own answer for the new Price, before anything is written.
      const before = await stripe.invoices.createPreview({
        subscription: sub.stripeSubscriptionId,
        preview_mode: "recurring",
        subscription_details: { items: [{ id: decision.itemId, price: decision.newPriceId, quantity: decision.newQuantity }], proration_behavior: "none", ...kept },
      });
      outcome.nextInvoice = { before: before.total_excluding_tax, after: null, expectedCents: decision.newCents };
      const beforeProblem = previewProblem(before, decision.newCents);
      if (beforeProblem) {
        outcome.error = `previewed next invoice: ${beforeProblem}; nothing changed`;
        return outcome;
      }
      // 2. The write, under the server lock, if nothing changed since it was read.
      let endingLost = false;
      const changed = await deps.lock(sub.serverId, async () => {
        const fresh = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId, { expand: ["customer"] });
        const item = fresh.items.data.find((candidate) => candidate.id === decision.itemId);
        const { hasDiscount, hasTax } = discountAndTax(fresh, item);
        const differences = [
          fresh.metadata?.[CUTOVER_MARKER_KEY] && "already moved by another run",
          fresh.status !== sub.status && `status ${fresh.status}`,
          !item && "its Pro item is gone",
          item && item.price.id !== sub.priceId && `price ${item.price.id}`,
          item && item.quantity !== sub.seatQuantity && `quantity ${item.quantity}`,
          item && item.current_period_end !== (sub.periodEnd ? sub.periodEnd.getTime() / 1000 : null) && "a new period",
          fresh.cancel_at_period_end !== (decision.ending === true) && (fresh.cancel_at_period_end ? "set to cancel" : "no longer set to cancel"),
          // Set to end, Stripe's `cancel_at` is the period end; any other date is a cancel on a chosen day.
          fresh.cancel_at != null && !(decision.ending && fresh.cancel_at === item?.current_period_end) && "cancelling on a date",
          (fresh.schedule != null || fresh.pending_update != null || fresh.pause_collection != null) && "scheduled, held or paused",
          hasDiscount && "a discount on the subscription, its item or the customer",
          hasTax && "tax on the subscription",
          fresh.items.data.length > 1 && "another item beside Pro",
          fresh.currency !== "usd" && `currency ${fresh.currency}`,
          Math.max(1, await deps.people(sub.serverId)) !== decision.newQuantity && "the people count changed",
        ].filter(Boolean);
        if (differences.length > 0) return differences.join(", ");
        const updated = await stripe.subscriptions.update(sub.stripeSubscriptionId, {
          items: [{ id: decision.itemId, price: decision.newPriceId, quantity: decision.newQuantity }],
          proration_behavior: decision.proration,
          metadata: {
            ...subscriptionMetadataForSeatQuantity(fresh, decision.newQuantity, {
              serverId: sub.serverId,
              billingInterval: sub.interval ?? undefined,
              humanSeatQuantity: String(decision.newQuantity),
              requestedAgentSeats: "0",
            }),
            // As a person_v2 checkout writes it (checkout metadata), in this same update: never a
            // separate call that could leave the Price moved and the metadata not (Tenny, #35).
            proPricing: "person_v2",
            [CUTOVER_MARKER_KEY]: "person_v2",
            raft_pro_pricing_cutover_at: approvedAt,
            raft_pro_pricing_cutover_from: `${sub.seatQuantity}x${sub.priceId}`,
            [CUTOVER_REFUND_KEY]: decision.refundCents > 0 ? `pending:${decision.refundCents}` : "",
          },
        }, { idempotencyKey: `raft-pro-pricing-cutover-${sub.stripeSubscriptionId}-${decision.newPriceId}-${decision.newQuantity}-${decision.proration}-${decision.refundCents}` });
        // Changing the item leaves the cancel as it was; were it ever cleared, the owner would be billed past the end they chose.
        endingLost = decision.ending === true && updated.cancel_at_period_end !== true;
        return null;
      });
      if (changed) {
        outcome.error = `changed since it was read (${changed}); nothing changed, run a new dry run`;
        return outcome;
      }
      outcome.priceChange = "moved";
      if (endingLost) {
        outcome.error = "the move cleared its cancel at period end: set it to cancel again in Stripe; refund not made";
        return outcome;
      }
      // 3. Read back.
      await deps.refresh(sub.serverId);
      outcome.peopleAfter = Math.max(1, await deps.people(sub.serverId));
      const after = await stripe.invoices.createPreview({ subscription: sub.stripeSubscriptionId, preview_mode: "recurring", ...(decision.ending ? { subscription_details: kept } : {}) });
      outcome.nextInvoice.after = after.total_excluding_tax;
      const afterProblem = previewProblem(after, decision.newCents);
      if (afterProblem) {
        outcome.error = `next invoice after the move: ${afterProblem}; refund not made`;
        return outcome;
      }
    }
    if (decision.refundCents > 0) {
      const refunded: string[] = [];
      try {
        outcome.refund = await refundCutoverDifference(stripe, sub, decision.refundCents, refunded);
        const record = [...outcome.refund.refundIds, ...(outcome.refund.creditId ? [outcome.refund.creditId] : [])].join(",") || "none";
        await stripe.subscriptions.update(sub.stripeSubscriptionId, { metadata: { [CUTOVER_REFUND_KEY]: record } }, {
          idempotencyKey: `raft-pro-pricing-cutover-${sub.stripeSubscriptionId}-refund-recorded-${createHash("sha256").update(record).digest("hex").slice(0, 16)}`,
        });
      } catch (err) {
        outcome.refund = { status: "failed", error: cutoverErrorText(err), refundIds: refunded };
        outcome.error = `refund failed: ${cutoverErrorText(err)}`;
      }
    }
  } catch (err) {
    outcome.error = cutoverErrorText(err);
  }
  return outcome;
}

/**
 * Refund `cents` to what paid this period, newest payment first; what can't be
 * taken back is credited to the customer's balance. Refunds and credits an
 * earlier run made for this cutover count first. `made` collects refund ids as
 * they happen, so a failure part way still reports them.
 */
export async function refundCutoverDifference(stripe: Stripe, sub: CutoverSubscription, cents: number, made: string[] = []): Promise<CutoverRefundOutcome> {
  const tag = { [CUTOVER_REFUND_TAG]: "person_v2", stripeSubscriptionId: sub.stripeSubscriptionId, serverId: sub.serverId };
  const ours = (metadata: Stripe.Metadata | null | undefined) => metadata?.[CUTOVER_REFUND_TAG] === "person_v2" && metadata?.stripeSubscriptionId === sub.stripeSubscriptionId;
  const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
  const customerId = typeof stripeSub.customer === "string" ? stripeSub.customer : stripeSub.customer.id;
  // Only this period's payments: the renewal that opened it and any seat added since.
  const periodStart = sub.periodStart ? sub.periodStart.getTime() / 1000 - DAY_MS / 1000 : 0;

  type Payment = { key: string; target: { payment_intent: string } | { charge: string }; refundable: number };
  const payments: Payment[] = [];
  const refundIds: string[] = [];
  let done = 0;
  const invoices = await stripe.invoices.list({ subscription: sub.stripeSubscriptionId, status: "paid", created: { gte: Math.floor(periodStart) }, limit: 100 });
  for (const invoice of invoices.data) {
    if (!invoice.id) continue;
    // The refund is the pre-tax difference without a credit note: a taxed invoice needs a person.
    if ((invoice.total_taxes ?? []).some((tax) => tax.amount !== 0)) {
      throw new Error(`invoice ${invoice.id} in this period was taxed; refund it with a credit note by hand (nothing refunded)`);
    }
    const allocations = await stripe.invoicePayments.list({ invoice: invoice.id, status: "paid", limit: 10 });
    for (const allocation of allocations.data) {
      const ref = allocation.payment.type === "payment_intent" ? allocation.payment.payment_intent : allocation.payment.type === "charge" ? allocation.payment.charge : null;
      const id = typeof ref === "string" ? ref : ref?.id;
      if (!id || payments.some((payment) => payment.key === id)) continue;
      const byIntent = allocation.payment.type === "payment_intent";
      const refunds = await stripe.refunds.list(byIntent ? { payment_intent: id, limit: 100 } : { charge: id, limit: 100 });
      for (const refund of refunds.data) {
        if (ours(refund.metadata) && refund.status !== "failed" && refund.status !== "canceled") {
          done += refund.amount;
          refundIds.push(refund.id);
        }
      }
      const charge = byIntent
        ? (await stripe.paymentIntents.retrieve(id, { expand: ["latest_charge"] })).latest_charge
        : await stripe.charges.retrieve(id);
      if (charge && typeof charge !== "string") {
        payments.push({ key: id, target: byIntent ? { payment_intent: id } : { charge: id }, refundable: charge.amount - (charge.amount_refunded ?? 0) });
      }
    }
  }
  let creditId: string | null = null;
  const credits = await stripe.customers.listBalanceTransactions(customerId, { limit: 100 });
  for (const credit of credits.data) {
    if (ours(credit.metadata)) {
      // A credit is a negative balance transaction.
      done += -credit.amount;
      creditId = credit.id;
    }
  }

  let left = cents - done;
  for (const payment of payments) {
    if (left <= 0) break;
    const amount = Math.min(left, payment.refundable);
    if (amount <= 0) continue;
    const refund = await stripe.refunds.create(
      { ...payment.target, amount, reason: "requested_by_customer", metadata: tag },
      { idempotencyKey: `raft-pro-pricing-cutover-${sub.stripeSubscriptionId}-refund-${payment.key}-${amount}` },
    );
    refundIds.push(refund.id);
    made.push(refund.id);
    left -= amount;
  }
  if (left > 0) {
    const credit = await stripe.customers.createBalanceTransaction(customerId, {
      amount: -left,
      currency: "usd",
      description: "Raft Pro per-person pricing: the rest of this period's difference",
      metadata: tag,
    }, { idempotencyKey: `raft-pro-pricing-cutover-${sub.stripeSubscriptionId}-credit-${left}` });
    creditId = credit.id;
  }
  const status = refundIds.length > 0 && creditId ? "refunded_and_credited" : creditId ? "credited" : refundIds.length > 0 ? "refunded" : "none";
  return { status, cents, refundIds, creditId };
}

/** `currency`: skipped because it isn't charged in USD. */
export type CutoverRunResult = CutoverMoveOutcome | { stripeSubscriptionId: string; skipped: string; currency?: string };

/**
 * The apply loop: decides each subscription again, moves only what the approved
 * report listed as listed, at most `limit`, and stops at the first error. One
 * not in USD is listed as skipped and the run goes on.
 * `onResult` sees each result as it happens, and the loop waits for it (the
 * script writes it down at once, to a store when it has one).
 */
export async function runApprovedCutover(input: {
  facts: readonly CutoverSubscription[];
  prices: CutoverPersonPrices;
  options: CutoverPlanOptions;
  approved: ReadonlyMap<string, CutoverReportRow>;
  approvedAt: string;
  limit: number | null;
  apply: (sub: CutoverSubscription, decision: CutoverApplyDecision) => Promise<CutoverMoveOutcome>;
  onResult: (result: CutoverRunResult) => void | Promise<void>;
}): Promise<{ applied: number; stopped: string | null }> {
  let applied = 0;
  for (const sub of input.facts) {
    const decision = decideProPricingCutover(sub, input.prices, input.options);
    if (decision.kind === "manual" && decision.reason === "currency") {
      await input.onResult({ stripeSubscriptionId: sub.stripeSubscriptionId, skipped: `charged in ${sub.currency}, not USD: left for a person`, currency: sub.currency });
      continue;
    }
    if (decision.kind === "manual" && decision.reason === "not_notified") {
      await input.onResult({ stripeSubscriptionId: sub.stripeSubscriptionId, skipped: "dearer and its owners got no notice email (not in --notified): keeps the old price until notified" });
      continue;
    }
    if (!((decision.kind === "move" && !decision.held) || decision.kind === "finish_refund")) continue;
    if (input.limit !== null && applied >= input.limit) break;
    if (!matchesApprovedRow(input.approved.get(sub.stripeSubscriptionId), cutoverRow(sub, decision))) {
      await input.onResult({ stripeSubscriptionId: sub.stripeSubscriptionId, skipped: "not as the approved dry run listed it; run a new dry run" });
      continue;
    }
    const outcome = await input.apply(sub, decision);
    await input.onResult(outcome);
    applied += 1;
    if (outcome.error) return { applied, stopped: `${sub.stripeSubscriptionId}: ${outcome.error}` };
  }
  return { applied, stopped: null };
}
