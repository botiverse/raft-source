import assert from "node:assert/strict";
import { test } from "vitest";
import Stripe from "stripe";
import {
  CUTOVER_PROBE_IDS, applyCutoverDecision, classifyProbeError, cutoverErrorText, cutoverFacts, cutoverRow, latestPaymentCurrency, probeCutoverPermissions, readCutoverRow,
  readPersonPrices, runApprovedCutover,
} from "./proPricingCutoverRun";
import type { CutoverApplyDeps, CutoverMoveOutcome, CutoverRunResult } from "./proPricingCutoverRun";
import type { CutoverDecision, CutoverPersonPrices, CutoverReportRow, CutoverSubscription } from "./proPricingCutover";

// The cutover's Stripe side against an in-memory Stripe: what each write sends,
// what stops it before money moves, and that nothing is refunded twice
// (task #proj-commercial:#35).
const PRICE_IDS = { proSeatMonthly: "price_seat_m", proSeatAnnual: "price_seat_y", proPersonMonthly: "price_person_m", proPersonAnnual: "price_person_y" };
const PRICES: CutoverPersonPrices = { monthly: { id: "price_person_m", unitAmountCents: 2000 }, annual: { id: "price_person_y", unitAmountCents: 21120 } };
const APPROVED_AT = "2026-12-14T00:00:00.000Z";
const PERIOD_START = Date.parse("2026-03-01T00:00:00Z") / 1000;
const PERIOD_END = Date.parse("2027-03-01T00:00:00Z") / 1000;

type Call = { method: string; args: unknown[] };
type Payment = { id: string; type: "payment_intent" | "charge"; amount: number; refunded?: number };

function fakeStripe(state: {
  item?: { id?: string; price?: string; quantity?: number; periodEnd?: number };
  marker?: string;
  previewBefore?: number;
  previewAfter?: number;
  /** A discount amount on the preview (one `subtotal` would not show), or tax on it. */
  previewDiscount?: number;
  previewTax?: number;
  /** The previews' currency (default `usd`): before the write, and read back after it. */
  previewCurrencyBefore?: string;
  previewCurrencyAfter?: string;
  /** Changed in Stripe after the read: seen by the re-check under the lock. */
  customerDiscount?: boolean;
  automaticTax?: boolean;
  /** Tax on this period's paid invoices. */
  invoiceTax?: number;
  payments?: Payment[];
  refunds?: Array<{ id: string; on: string; amount: number; metadata: Record<string, string> }>;
  credits?: Array<{ id: string; amount: number; metadata: Record<string, string> }>;
  prices?: Record<string, Partial<Stripe.Price>>;
  /** Set to end at period end: Stripe also sets `cancel_at` to the period end (or to `cancelAt`, given). */
  ending?: boolean;
  cancelAt?: number;
  /** An update that comes back no longer set to end. */
  updateClearsEnding?: boolean;
}) {
  const calls: Call[] = [];
  const refunds = [...(state.refunds ?? [])];
  const item = { id: "si_1", price: { id: "price_seat_y" }, quantity: 4, current_period_start: PERIOD_START, current_period_end: PERIOD_END, ...state.item && {
    ...(state.item.id ? { id: state.item.id } : {}), ...(state.item.price ? { price: { id: state.item.price } } : {}),
    ...(state.item.quantity ? { quantity: state.item.quantity } : {}), ...(state.item.periodEnd ? { current_period_end: state.item.periodEnd } : {}),
  } };
  const subscription = {
    id: "sub_1", customer: "cus_1", status: "active", currency: "usd", metadata: state.marker ? { raft_pro_pricing_cutover: state.marker } : {}, items: { data: [item] },
    cancel_at_period_end: state.ending === true, cancel_at: state.ending ? state.cancelAt ?? item.current_period_end : null, schedule: null, pending_update: null, pause_collection: null,
    discounts: [], automatic_tax: { enabled: state.automaticTax === true }, default_tax_rates: [],
  };
  const customer = { id: "cus_1", discount: state.customerDiscount ? { id: "di_1" } : null };
  const log = (method: string, args: unknown[]) => calls.push({ method, args });
  const stripe = {
    prices: { retrieve: async (id: string) => ({ id, ...state.prices?.[id] }) },
    subscriptions: {
      retrieve: async (_id: string, params?: { expand?: string[] }) => (params?.expand?.includes("customer") ? { ...subscription, customer } : subscription),
      update: async (...args: unknown[]) => {
        log("subscriptions.update", args);
        return state.updateClearsEnding ? { ...subscription, cancel_at_period_end: false, cancel_at: null } : subscription;
      },
    },
    invoices: {
      createPreview: async (params: { subscription_details?: { items?: unknown; cancel_at_period_end?: boolean } }) => {
        log("invoices.createPreview", [params]);
        // As Stripe answers for one set to end, unless previewed as if kept (test mode, 12-01).
        if (subscription.cancel_at_period_end && params.subscription_details?.cancel_at_period_end !== false) {
          throw new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", code: "invoice_upcoming_none", statusCode: 404, message: "No upcoming invoices for customer" });
        }
        const before = params.subscription_details?.items !== undefined;
        return {
          // `subtotal` is before subscription and customer discounts: the check must not read it.
          subtotal: -1,
          currency: (before ? state.previewCurrencyBefore : state.previewCurrencyAfter) ?? "usd",
          total_excluding_tax: before ? state.previewBefore : state.previewAfter,
          total_discount_amounts: before && state.previewDiscount ? [{ amount: state.previewDiscount, discount: "di_1" }] : [],
          total_pretax_credit_amounts: [],
          total_taxes: before && state.previewTax ? [{ amount: state.previewTax }] : [],
        };
      },
      list: async (...args: unknown[]) => {
        log("invoices.list", args);
        return { data: (state.payments ?? []).map((_, index) => ({ id: `in_${index}`, total_taxes: state.invoiceTax ? [{ amount: state.invoiceTax }] : [] })) };
      },
    },
    invoicePayments: {
      list: async ({ invoice }: { invoice: string }) => {
        const payment = state.payments?.[Number(invoice.slice(3))];
        return { data: payment ? [{ payment: payment.type === "payment_intent" ? { type: "payment_intent", payment_intent: payment.id } : { type: "charge", charge: payment.id } }] : [] };
      },
    },
    paymentIntents: { retrieve: async (id: string) => { const p = state.payments!.find((c) => c.id === id)!; return { id, latest_charge: { amount: p.amount, amount_refunded: p.refunded ?? 0 } }; } },
    charges: { retrieve: async (id: string) => { const p = state.payments!.find((c) => c.id === id)!; return { id, amount: p.amount, amount_refunded: p.refunded ?? 0 }; } },
    refunds: {
      list: async (params: { payment_intent?: string; charge?: string }) => ({ data: refunds.filter((r) => r.on === (params.payment_intent ?? params.charge)).map((r) => ({ ...r, status: "succeeded" })) }),
      create: async (...args: unknown[]) => {
        log("refunds.create", args);
        const params = args[0] as { payment_intent?: string; charge?: string; amount: number; metadata: Record<string, string> };
        const refund = { id: `re_${refunds.length + 1}`, on: (params.payment_intent ?? params.charge)!, amount: params.amount, metadata: params.metadata };
        refunds.push(refund);
        return refund;
      },
    },
    customers: {
      listBalanceTransactions: async () => ({ data: state.credits ?? [] }),
      createBalanceTransaction: async (...args: unknown[]) => { log("customers.createBalanceTransaction", args); return { id: "cbtxn_1" }; },
    },
  };
  return { stripe: stripe as unknown as Stripe, calls };
}

/** `people` is what each count returns in turn (the last one repeats): under the lock, then after the refresh. */
const DEPS = (...people: number[]): CutoverApplyDeps => {
  const counts = people.length > 0 ? [...people] : [1];
  return { lock: (_serverId, work) => work(), people: async () => (counts.length > 1 ? counts.shift()! : counts[0]), refresh: async () => {} };
};

function facts(input: Partial<CutoverSubscription> = {}): CutoverSubscription {
  return {
    serverId: "server-1", stripeSubscriptionId: "sub_1", unread: null, status: "active", cancelAtPeriodEnd: false, cancelAt: false, hasSchedule: false,
    pendingUpdate: false, paused: false, hasDiscount: false, hasTax: false, extraItems: false, currency: "usd", paidIn: null, billingSource: "subscription",
    itemId: "si_1", priceId: "price_seat_y", pricing: "seat_v1", interval: "annual", seatQuantity: 4, unitAmountCents: 10560, people: 1,
    periodStart: new Date(PERIOD_START * 1000), periodEnd: new Date(PERIOD_END * 1000), billingCycleAnchor: new Date(PERIOD_START * 1000), marker: null, refundPendingCents: null,
    ...input,
  };
}

const ANNUAL_DOWN = { kind: "move", change: "down", proration: "none", refundCents: 4455, itemId: "si_1", newPriceId: "price_person_y", newQuantity: 1, currentCents: 42240, newCents: 21120, held: false } as const;
// The write's mechanics, without a refund; a cheaper monthly refund is its own test below.
const MONTHLY_DOWN = { kind: "move", change: "down", proration: "none", refundCents: 0, itemId: "si_1", newPriceId: "price_person_m", newQuantity: 1, currentCents: 3000, newCents: 2000, held: false } as const;
const MONTHLY = { item: { price: "price_seat_m", quantity: 3, periodEnd: Date.parse("2027-01-01T00:00:00Z") / 1000 } };
const monthlyFacts = () => facts({ priceId: "price_seat_m", interval: "monthly", seatQuantity: 3, unitAmountCents: 1000, periodEnd: new Date("2027-01-01T00:00:00Z") });
const writes = (calls: Call[]) => calls.filter((call) => call.method !== "invoices.createPreview" && call.method !== "invoices.list");

test("the person Prices must be exactly $20 a month and $211.20 a year, recurring, under the Pro product, taxed like it", async () => {
  const good = {
    price_person_m: { active: true, currency: "usd", billing_scheme: "per_unit", recurring: { interval: "month", interval_count: 1 }, unit_amount: 2000, product: "prod_pro", tax_behavior: "exclusive" },
    price_person_y: { active: true, currency: "usd", billing_scheme: "per_unit", recurring: { interval: "year", interval_count: 1 }, unit_amount: 21120, product: "prod_pro", tax_behavior: "exclusive" },
    price_seat_m: { product: "prod_pro", tax_behavior: "exclusive" },
  } as unknown as Record<string, Partial<Stripe.Price>>;
  assert.deepEqual(await readPersonPrices(fakeStripe({ prices: good }).stripe, PRICE_IDS), PRICES);
  const wrong = { ...good, price_person_y: { ...good.price_person_y, unit_amount: 21000, tax_behavior: "inclusive" } } as Record<string, Partial<Stripe.Price>>;
  await assert.rejects(readPersonPrices(fakeStripe({ prices: wrong }).stripe, PRICE_IDS), /price_person_y: unit amount 21000, expected 21120, tax behavior inclusive/);
});

test("a buyer paying in their own currency (Adaptive Pricing) is read from the latest payment, not the USD subscription or invoice", async () => {
  // As on staging 11-23: the subscription and invoice are USD; only the payment says SGD (#proj-commercial:#35).
  const paid = (payment: object | null) => {
    const asked: unknown[] = [];
    const stripe = { invoicePayments: { list: async (params: unknown) => { asked.push(params); return { data: payment ? [{ payment }] : [] }; } } } as unknown as Stripe;
    return { stripe, asked };
  };
  const sub = (latest: unknown) => ({ id: "sub_1", currency: "usd", latest_invoice: latest }) as unknown as Stripe.Subscription;
  const sgd = paid({ type: "payment_intent", payment_intent: { id: "pi_1", currency: "usd", presentment_details: { presentment_amount: 2684, presentment_currency: "SGD" } } });
  assert.equal(await latestPaymentCurrency(sgd.stripe, sub({ id: "in_1", currency: "usd" })), "sgd");
  // Only paid payments, with what they were charged in.
  assert.deepEqual(sgd.asked, [{ invoice: "in_1", status: "paid", limit: 10, expand: ["data.payment.payment_intent", "data.payment.charge"] }]);
  const byCharge = paid({ type: "charge", charge: { id: "ch_1", presentment_details: { presentment_amount: 2684, presentment_currency: "sgd" } } });
  assert.equal(await latestPaymentCurrency(byCharge.stripe, sub("in_1")), "sgd");
  // Paid in the invoice's own currency, no presentment, nothing paid yet, or no invoice: null.
  const usd = paid({ type: "payment_intent", payment_intent: { id: "pi_1", presentment_details: { presentment_amount: 2000, presentment_currency: "usd" } } });
  assert.equal(await latestPaymentCurrency(usd.stripe, sub({ id: "in_1", currency: "usd" })), null);
  assert.equal(await latestPaymentCurrency(paid({ type: "payment_intent", payment_intent: { id: "pi_1" } }).stripe, sub({ id: "in_1", currency: "usd" })), null);
  assert.equal(await latestPaymentCurrency(paid(null).stripe, sub({ id: "in_1", currency: "usd" })), null);
  const none = paid(null);
  assert.equal(await latestPaymentCurrency(none.stripe, sub(null)), null);
  assert.deepEqual(none.asked, []);
});

test("a row whose id isn't a Stripe subscription, or that Stripe doesn't have, is read for a person; any other Stripe error stops the run", async () => {
  // Production dry run 11-25 stopped on a manual grant's made-up id (#proj-commercial:#35 msg fc447258).
  const asked: string[] = [];
  const stripeThat = (fail: unknown) => ({
    subscriptions: { retrieve: async (id: string) => { asked.push(id); throw fail; } },
  }) as unknown as Stripe;
  const lookups = { source: async () => "subscription" as const, people: async () => 2 };
  const missing = Object.assign(new Error("No such subscription"), { code: "resource_missing" });

  const manual = await readCutoverRow(stripeThat(missing), PRICE_IDS, { serverId: "server-1", stripeSubscriptionId: "manual-sub-1" }, lookups);
  assert.equal(manual.unread, "not_stripe");
  assert.deepEqual([manual.serverId, manual.stripeSubscriptionId, manual.people, manual.billingSource, manual.itemId], ["server-1", "manual-sub-1", 2, "subscription", null]);
  assert.deepEqual(asked, [], "a made-up id is never sent to Stripe");

  const gone = await readCutoverRow(stripeThat(missing), PRICE_IDS, { serverId: "server-2", stripeSubscriptionId: "sub_gone" }, lookups);
  assert.equal(gone.unread, "stripe_missing");
  assert.deepEqual(asked, ["sub_gone"]);

  const denied = Object.assign(new Error("Invalid API Key"), { code: "api_key_expired" });
  await assert.rejects(readCutoverRow(stripeThat(denied), PRICE_IDS, { serverId: "server-3", stripeSubscriptionId: "sub_3" }, lookups), /Invalid API Key/);
});

test("facts come from the Pro item and say what a person must look at: discounts, tax, other items, cancelling, held, paused", () => {
  const sub = {
    id: "sub_1", status: "active", cancel_at_period_end: false, cancel_at: 1_800_000_000, schedule: null, pending_update: { expires_at: 1 }, pause_collection: { behavior: "void" },
    billing_cycle_anchor: Date.parse("2025-03-31T09:30:00Z") / 1000,
    customer: { id: "cus_1", discount: { id: "di_1" } }, discounts: [], automatic_tax: { enabled: true }, currency: "usd", latest_invoice: { id: "in_1", currency: "usd" },
    metadata: { raft_pro_pricing_cutover: "person_v2", raft_pro_pricing_cutover_refund: "pending:4455" },
    items: { data: [
      { id: "si_9", quantity: 4, discounts: [], price: { id: "price_person_y", unit_amount: 21120 }, current_period_start: PERIOD_START, current_period_end: PERIOD_END },
      { id: "si_x", quantity: 1, price: { id: "price_other" } },
    ] },
  } as unknown as Stripe.Subscription;
  const read = cutoverFacts("server-1", sub, PRICE_IDS, 2, "appsumo");
  assert.deepEqual(
    [read.itemId, read.pricing, read.interval, read.seatQuantity, read.unitAmountCents, read.people, read.marker, read.refundPendingCents, read.hasDiscount, read.hasTax, read.extraItems, read.cancelAt, read.pendingUpdate, read.paused, read.billingSource],
    ["si_9", "person_v2", "annual", 4, 21120, 2, "person_v2", 4455, true, true, true, true, true, true, "appsumo"],
  );
  assert.equal(read.periodEnd?.toISOString(), "2027-03-01T00:00:00.000Z");
  // The anchor goes into the report: the notice projects renewals from it.
  assert.equal(read.billingCycleAnchor?.toISOString(), "2025-03-31T09:30:00.000Z");
  assert.equal(cutoverRow(read, { kind: "done", reason: "marked" }).billingCycleAnchor, "2025-03-31T09:30:00.000Z");
  // A tax rate on the item is tax too; a customer that wasn't expanded is not "no discount".
  const plain = { ...sub, customer: "cus_1", automatic_tax: { enabled: false }, items: { data: [{ ...sub.items.data[0], tax_rates: [{ id: "txr_1" }] }] } } as unknown as Stripe.Subscription;
  const again = cutoverFacts("server-1", plain, PRICE_IDS, 2, "subscription");
  assert.deepEqual([again.hasTax, again.hasDiscount, again.extraItems], [true, true, false]);
  // The currency billed: the subscription's, or its latest invoice's when that is another.
  const currency = (input: object) => cutoverFacts("server-1", { ...sub, ...input } as unknown as Stripe.Subscription, PRICE_IDS, 2, "subscription").currency;
  assert.deepEqual(
    [read.currency, currency({ currency: "sgd" }), currency({ latest_invoice: { id: "in_1", currency: "sgd" } }), currency({ latest_invoice: null }), currency({ latest_invoice: "in_1" })],
    ["usd", "sgd", "sgd", "usd", "unknown"],
  );
});

test("a move previews the new Price first, then changes the item once with the approved report's values, then reads the invoice back", async () => {
  const { stripe, calls } = fakeStripe({ ...MONTHLY, previewBefore: 2000, previewAfter: 2000 });
  const outcome = await applyCutoverDecision(stripe, monthlyFacts(), MONTHLY_DOWN, APPROVED_AT, DEPS());
  assert.deepEqual([outcome.priceChange, outcome.error, outcome.nextInvoice, outcome.quantity, outcome.peopleAfter], ["moved", null, { before: 2000, after: 2000, expectedCents: 2000 }, 1, 1]);
  const preview = calls[0].args[0] as Stripe.InvoiceCreatePreviewParams;
  assert.deepEqual(preview.subscription_details, { items: [{ id: "si_1", price: "price_person_m", quantity: 1 }], proration_behavior: "none" });
  const update = calls.find((call) => call.method === "subscriptions.update")!;
  const [, params, options] = update.args as [string, Stripe.SubscriptionUpdateParams, Stripe.RequestOptions];
  assert.deepEqual(params.items, [{ id: "si_1", price: "price_person_m", quantity: 1 }]);
  assert.equal(params.proration_behavior, "none");
  const metadata = params.metadata as Record<string, string>;
  assert.deepEqual([metadata.raft_pro_pricing_cutover, metadata.raft_pro_pricing_cutover_at, metadata.seatQuantity, metadata.serverId, metadata.billingInterval, metadata.raft_pro_pricing_cutover_refund],
    ["person_v2", APPROVED_AT, "1", "server-1", "monthly", ""]);
  // The metadata says person_v2 as a new checkout's does, written with the Price in the one update.
  assert.equal(metadata.proPricing, "person_v2");
  assert.equal(calls.filter((call) => call.method === "subscriptions.update").length, 1);
  assert.equal(options.idempotencyKey, "raft-pro-pricing-cutover-sub_1-price_person_m-1-none-0");
});

test("a preview that isn't the price decided stops before anything is written", async () => {
  const { stripe, calls } = fakeStripe({ ...MONTHLY, previewBefore: 1800 });
  const outcome = await applyCutoverDecision(stripe, monthlyFacts(), MONTHLY_DOWN, APPROVED_AT, DEPS());
  assert.equal(outcome.priceChange, "not_moved");
  assert.match(outcome.error ?? "", /previewed next invoice: total before tax 1800, expected 2000; nothing changed/);
  assert.deepEqual(writes(calls), []);
});

test("a preview at the right total still stops the write when a discount, a credit or tax is on it, or it isn't in USD", async () => {
  for (const [state, said] of [
    [{ previewDiscount: 500 }, /a discount or credit applies/],
    [{ previewTax: 160 }, /tax applies/],
    // The same number in another currency's cents is not the price decided (Tenny, #proj-commercial:#35 msg 25445745).
    [{ previewCurrencyBefore: "sgd" }, /previewed next invoice: currency sgd; nothing changed/],
  ] as const) {
    const { stripe, calls } = fakeStripe({ ...MONTHLY, previewBefore: 2000, previewAfter: 2000, ...state });
    const outcome = await applyCutoverDecision(stripe, monthlyFacts(), MONTHLY_DOWN, APPROVED_AT, DEPS());
    assert.equal(outcome.priceChange, "not_moved");
    assert.match(outcome.error ?? "", said);
    assert.deepEqual(writes(calls), []);
  }
});

test("a subscription that changed since it was read is not written: another run, a seat added, someone joined", async () => {
  for (const [state, people, said] of [
    [{ ...MONTHLY, marker: "person_v2" }, 1, /already moved by another run/],
    [{ item: { ...MONTHLY.item, quantity: 4 } }, 1, /quantity 4/],
    [MONTHLY, 2, /the people count changed/],
    // Read again under the lock: a coupon on the customer or tax turned on since the dry run.
    [{ ...MONTHLY, customerDiscount: true }, 1, /a discount on the subscription, its item or the customer/],
    [{ ...MONTHLY, automaticTax: true }, 1, /tax on the subscription/],
  ] as const) {
    const { stripe, calls } = fakeStripe({ ...state, previewBefore: 2000, previewAfter: 2000 });
    const outcome = await applyCutoverDecision(stripe, monthlyFacts(), MONTHLY_DOWN, APPROVED_AT, DEPS(people));
    assert.equal(outcome.priceChange, "not_moved");
    assert.match(outcome.error ?? "", said);
    assert.deepEqual(writes(calls), []);
  }
});

test("a cheaper one set to end is previewed as if kept, moved still ending, and refunded; anything else about its cancel stops the write", async () => {
  const ENDING_DOWN = { ...ANNUAL_DOWN, ending: true } as const;
  const endingFacts = () => facts({ cancelAtPeriodEnd: true, cancelAt: true });
  const payments: Payment[] = [{ id: "pi_year", type: "payment_intent", amount: 42240 }];
  const { stripe, calls } = fakeStripe({ ending: true, previewBefore: 21120, previewAfter: 21120, payments });
  const outcome = await applyCutoverDecision(stripe, endingFacts(), ENDING_DOWN, APPROVED_AT, DEPS());
  assert.deepEqual([outcome.priceChange, outcome.error, outcome.nextInvoice, outcome.refund.status], ["moved", null, { before: 21120, after: 21120, expectedCents: 21120 }, "refunded"]);
  const previews = calls.filter((call) => call.method === "invoices.createPreview").map((call) => (call.args[0] as Stripe.InvoiceCreatePreviewParams).subscription_details);
  assert.deepEqual(previews, [
    { items: [{ id: "si_1", price: "price_person_y", quantity: 1 }], proration_behavior: "none", cancel_at_period_end: false },
    { cancel_at_period_end: false },
  ]);
  const update = calls.find((call) => call.method === "subscriptions.update")!.args[1] as Stripe.SubscriptionUpdateParams;
  assert.equal("cancel_at_period_end" in update || "cancel_at" in update, false, "the write never touches the cancel");
  // Not ending in the dry run, set to cancel since: Stripe has no next invoice to preview, so nothing is written.
  {
    const { stripe, calls } = fakeStripe({ ending: true, previewBefore: 21120, previewAfter: 21120, payments });
    const outcome = await applyCutoverDecision(stripe, facts(), ANNUAL_DOWN, APPROVED_AT, DEPS());
    assert.equal(outcome.priceChange, "not_moved");
    assert.match(outcome.error ?? "", /invoice_upcoming_none/);
    assert.deepEqual(writes(calls), []);
  }
  for (const [state, said] of [
    [{ ending: false }, /no longer set to cancel/],
    [{ ending: true, cancelAt: PERIOD_END - 86_400 }, /cancelling on a date/],
  ] as const) {
    const { stripe, calls } = fakeStripe({ ...state, previewBefore: 21120, previewAfter: 21120, payments });
    const outcome = await applyCutoverDecision(stripe, endingFacts(), ENDING_DOWN, APPROVED_AT, DEPS());
    assert.equal(outcome.priceChange, "not_moved");
    assert.match(outcome.error ?? "", said);
    assert.deepEqual(writes(calls), []);
  }
  // Were the write ever to clear the cancel, the run stops before refunding and says so.
  {
    const { stripe, calls } = fakeStripe({ ending: true, updateClearsEnding: true, previewBefore: 21120, previewAfter: 21120, payments });
    const outcome = await applyCutoverDecision(stripe, endingFacts(), ENDING_DOWN, APPROVED_AT, DEPS());
    assert.equal(outcome.priceChange, "moved");
    assert.match(outcome.error ?? "", /cleared its cancel at period end: set it to cancel again in Stripe; refund not made/);
    assert.equal(calls.some((call) => call.method === "refunds.create"), false);
  }
});

test("a next invoice that isn't the price decided after the move stops the run, and no refund is made", async () => {
  const { stripe, calls } = fakeStripe({ previewBefore: 21120, previewAfter: 20000, payments: [{ id: "pi_year", type: "payment_intent", amount: 42240 }] });
  const outcome = await applyCutoverDecision(stripe, facts(), ANNUAL_DOWN, APPROVED_AT, DEPS());
  assert.equal(outcome.priceChange, "moved");
  assert.match(outcome.error ?? "", /next invoice after the move: total before tax 20000, expected 21120; refund not made/);
  assert.equal(calls.some((call) => call.method === "refunds.create"), false);
});

test("a next invoice read back in another currency after the move stops the run, and no refund is made", async () => {
  const { stripe, calls } = fakeStripe({ previewBefore: 21120, previewAfter: 21120, previewCurrencyAfter: "sgd", payments: [{ id: "pi_year", type: "payment_intent", amount: 42240 }] });
  const outcome = await applyCutoverDecision(stripe, facts(), ANNUAL_DOWN, APPROVED_AT, DEPS());
  assert.equal(outcome.priceChange, "moved");
  assert.match(outcome.error ?? "", /next invoice after the move: currency sgd; refund not made/);
  assert.equal(calls.some((call) => call.method === "refunds.create"), false);
});

test("a cheaper annual one is refunded the difference on this period's payment, and the refund is recorded", async () => {
  const { stripe, calls } = fakeStripe({ previewBefore: 21120, previewAfter: 21120, payments: [{ id: "pi_year", type: "payment_intent", amount: 42240 }] });
  const outcome = await applyCutoverDecision(stripe, facts(), ANNUAL_DOWN, APPROVED_AT, DEPS());
  assert.equal(outcome.error, null);
  assert.deepEqual(outcome.refund, { status: "refunded", cents: 4455, refundIds: ["re_1"], creditId: null });
  const listed = calls.find((call) => call.method === "invoices.list")!.args[0] as { created: { gte: number } };
  assert.equal(listed.created.gte, PERIOD_START - 86_400, "only this period's invoices");
  const refund = calls.find((call) => call.method === "refunds.create")!.args[0] as Stripe.RefundCreateParams;
  assert.deepEqual([refund.payment_intent, refund.amount], ["pi_year", 4455]);
  const promised = calls.find((call) => call.method === "subscriptions.update")!.args[1] as Stripe.SubscriptionUpdateParams;
  assert.equal((promised.metadata as Record<string, string>).raft_pro_pricing_cutover_refund, "pending:4455");
  const recorded = calls.at(-1)!.args[1] as Stripe.SubscriptionUpdateParams;
  assert.equal((recorded.metadata as Record<string, string>).raft_pro_pricing_cutover_refund, "re_1");
});

test("a cheaper monthly one is refunded the difference on this month's payment, like an annual one, with no proration", async () => {
  const { stripe, calls } = fakeStripe({ ...MONTHLY, previewBefore: 2000, previewAfter: 2000, payments: [{ id: "pi_month", type: "payment_intent", amount: 3000 }] });
  const outcome = await applyCutoverDecision(stripe, monthlyFacts(), { ...MONTHLY_DOWN, refundCents: 581 }, APPROVED_AT, DEPS());
  assert.equal(outcome.error, null);
  assert.deepEqual(outcome.refund, { status: "refunded", cents: 581, refundIds: ["re_1"], creditId: null });
  const update = calls.find((call) => call.method === "subscriptions.update")!.args[1] as Stripe.SubscriptionUpdateParams;
  assert.equal(update.proration_behavior, "none");
  assert.equal((update.metadata as Record<string, string>).raft_pro_pricing_cutover_refund, "pending:581");
  const refund = calls.find((call) => call.method === "refunds.create")!.args[0] as Stripe.RefundCreateParams;
  assert.deepEqual([refund.payment_intent, refund.amount], ["pi_month", 581]);
});

test("a payment made as a charge is refunded on the charge; what can't be taken back is credited to the balance", async () => {
  const { stripe, calls } = fakeStripe({ previewBefore: 21120, previewAfter: 21120, payments: [{ id: "ch_year", type: "charge", amount: 42240, refunded: 40000 }] });
  const outcome = await applyCutoverDecision(stripe, facts(), ANNUAL_DOWN, APPROVED_AT, DEPS());
  assert.deepEqual(outcome.refund, { status: "refunded_and_credited", cents: 4455, refundIds: ["re_1"], creditId: "cbtxn_1" });
  const refund = calls.find((call) => call.method === "refunds.create")!.args[0] as Stripe.RefundCreateParams;
  assert.deepEqual([refund.charge, refund.amount], ["ch_year", 2240]);
  const credit = calls.find((call) => call.method === "customers.createBalanceTransaction")!.args[1] as { amount: number };
  assert.equal(credit.amount, -(4455 - 2240), "a credit is negative");
});

test("someone who joined between the count and the refresh is reported, not charged: the move keeps the counted quantity", async () => {
  const { stripe, calls } = fakeStripe({ ...MONTHLY, previewBefore: 2000, previewAfter: 2000 });
  const outcome = await applyCutoverDecision(stripe, monthlyFacts(), MONTHLY_DOWN, APPROVED_AT, DEPS(1, 2));
  assert.deepEqual([outcome.priceChange, outcome.error, outcome.quantity, outcome.peopleAfter], ["moved", null, 1, 2]);
  assert.equal(calls.filter((call) => call.method === "subscriptions.update").length, 1);
});

test("a taxed invoice this period stops the refund before anything is refunded or credited", async () => {
  const { stripe, calls } = fakeStripe({ previewBefore: 21120, previewAfter: 21120, invoiceTax: 3379, payments: [{ id: "pi_year", type: "payment_intent", amount: 45619 }] });
  const outcome = await applyCutoverDecision(stripe, facts(), ANNUAL_DOWN, APPROVED_AT, DEPS());
  assert.equal(outcome.priceChange, "moved");
  assert.match(outcome.error ?? "", /refund failed: invoice in_0 in this period was taxed; refund it with a credit note by hand/);
  assert.equal(calls.some((call) => call.method === "refunds.create" || call.method === "customers.createBalanceTransaction"), false);
});

const TAG = { raftPricingCutover: "person_v2", stripeSubscriptionId: "sub_1", serverId: "server-1" };

test("a run that stopped after refunding finishes without refunding again", async () => {
  const { stripe, calls } = fakeStripe({ marker: "person_v2", payments: [{ id: "pi_year", type: "payment_intent", amount: 42240, refunded: 4455 }], refunds: [{ id: "re_earlier", on: "pi_year", amount: 4455, metadata: TAG }] });
  const outcome = await applyCutoverDecision(stripe, facts({ marker: "person_v2", refundPendingCents: 4455 }), { kind: "finish_refund", refundCents: 4455 }, APPROVED_AT, DEPS());
  assert.deepEqual(outcome.refund, { status: "refunded", cents: 4455, refundIds: ["re_earlier"], creditId: null });
  assert.equal(calls.some((call) => call.method === "refunds.create" || call.method === "customers.createBalanceTransaction"), false);
  assert.equal(((calls.at(-1)!.args[1] as Stripe.SubscriptionUpdateParams).metadata as Record<string, string>).raft_pro_pricing_cutover_refund, "re_earlier");
});

test("an earlier credit counts too: a credit is a negative balance transaction, never added twice", async () => {
  const { stripe, calls } = fakeStripe({ marker: "person_v2", payments: [], credits: [{ id: "cbtxn_earlier", amount: -4455, metadata: TAG }] });
  const outcome = await applyCutoverDecision(stripe, facts({ marker: "person_v2", refundPendingCents: 4455 }), { kind: "finish_refund", refundCents: 4455 }, APPROVED_AT, DEPS());
  assert.deepEqual(outcome.refund, { status: "credited", cents: 4455, refundIds: [], creditId: "cbtxn_earlier" });
  assert.equal(calls.some((call) => call.method === "refunds.create" || call.method === "customers.createBalanceTransaction"), false);
});

test("the apply loop moves only approved rows as listed, never held ones, at most --limit, and stops at the first error", async () => {
  const subs = [
    facts({ stripeSubscriptionId: "sub_a", priceId: "price_seat_m", interval: "monthly", seatQuantity: 3, unitAmountCents: 1000, periodEnd: new Date("2027-01-01T00:00:00Z"), periodStart: new Date("2026-12-01T00:00:00Z") }),
    // Charged in SGD: skipped and listed; the run goes on.
    facts({ stripeSubscriptionId: "sub_e", currency: "sgd", priceId: "price_seat_m", interval: "monthly", seatQuantity: 3, unitAmountCents: 1000, periodEnd: new Date("2027-01-01T00:00:00Z"), periodStart: new Date("2026-12-01T00:00:00Z") }),
    facts({ stripeSubscriptionId: "sub_b" }),
    facts({ stripeSubscriptionId: "sub_c", priceId: "price_seat_m", interval: "monthly", seatQuantity: 3, unitAmountCents: 1000, periodEnd: new Date("2027-01-01T00:00:00Z"), periodStart: new Date("2026-12-01T00:00:00Z") }),
    facts({ stripeSubscriptionId: "sub_d", priceId: "price_seat_m", interval: "monthly", seatQuantity: 3, unitAmountCents: 1000, periodEnd: new Date("2027-01-01T00:00:00Z"), periodStart: new Date("2026-12-01T00:00:00Z") }),
  ];
  const options = { now: new Date(APPROVED_AT), noticeAt: new Date("2026-11-27T00:00:00Z"), includeAnnual: false };
  const { decideProPricingCutover } = await import("./proPricingCutover");
  const approvedRows = new Map<string, CutoverReportRow>(subs.map((sub) => [sub.stripeSubscriptionId, cutoverRow(sub, decideProPricingCutover(sub, PRICES, options))]));
  approvedRows.delete("sub_c");
  const run = async (limit: number | null, failOn: string | null = null) => {
    const results: CutoverRunResult[] = [];
    const applied: string[] = [];
    const summary = await runApprovedCutover({
      facts: subs, prices: PRICES, options, approved: approvedRows, approvedAt: APPROVED_AT, limit,
      apply: async (sub: CutoverSubscription, _decision: Extract<CutoverDecision, { kind: "move" } | { kind: "finish_refund" }>): Promise<CutoverMoveOutcome> => {
        applied.push(sub.stripeSubscriptionId);
        return { stripeSubscriptionId: sub.stripeSubscriptionId, serverId: sub.serverId, priceChange: "moved", refund: { status: "none", cents: 0, refundIds: [], creditId: null }, nextInvoice: null, peopleAfter: null, quantity: null, error: sub.stripeSubscriptionId === failOn ? "boom" : null };
      },
      onResult: (result) => { results.push(result); },
    });
    return { summary, applied, results };
  };
  // sub_b is annual and held (no --include-annual); sub_c isn't in the approved report.
  const all = await run(null);
  assert.deepEqual(all.applied, ["sub_a", "sub_d"]);
  assert.deepEqual(all.results.filter((result) => "skipped" in result).map((result) => [result.stripeSubscriptionId, "currency" in result ? result.currency : null]), [["sub_e", "sgd"], ["sub_c", null]]);
  assert.deepEqual((await run(1)).applied, ["sub_a"]);
  const stopped = await run(null, "sub_a");
  assert.deepEqual([stopped.applied, stopped.summary.stopped], [["sub_a"], "sub_a: boom"]);
});

test("the apply never moves a dearer subscription missing from the notified list, even one an earlier report approved, and says so", async () => {
  // sub_a and sub_x are dearer (3 seats, 2 people: $30 -> $40), sub_c cheaper ($30 -> $20); only sub_a was mailed.
  const monthly = (id: string, people: number) => facts({ stripeSubscriptionId: id, priceId: "price_seat_m", interval: "monthly", seatQuantity: 3, unitAmountCents: 1000, people, periodEnd: new Date("2027-01-01T00:00:00Z"), periodStart: new Date("2026-12-01T00:00:00Z") });
  const subs = [monthly("sub_a", 2), monthly("sub_x", 2), monthly("sub_c", 1)];
  const options = { now: new Date(APPROVED_AT), noticeAt: new Date("2026-11-27T00:00:00Z"), includeAnnual: false };
  const { decideProPricingCutover } = await import("./proPricingCutover");
  const approved = new Map<string, CutoverReportRow>(subs.map((sub) => [sub.stripeSubscriptionId, cutoverRow(sub, decideProPricingCutover(sub, PRICES, options))]));
  const applied: string[] = [];
  const results: CutoverRunResult[] = [];
  await runApprovedCutover({
    facts: subs, prices: PRICES, options: { ...options, notified: new Set(["sub_a"]) }, approved, approvedAt: APPROVED_AT, limit: null,
    apply: async (sub): Promise<CutoverMoveOutcome> => {
      applied.push(sub.stripeSubscriptionId);
      return { stripeSubscriptionId: sub.stripeSubscriptionId, serverId: sub.serverId, priceChange: "moved", refund: { status: "none", cents: 0, refundIds: [], creditId: null }, nextInvoice: null, peopleAfter: null, quantity: null, error: null };
    },
    onResult: (result) => { results.push(result); },
  });
  assert.deepEqual(applied, ["sub_a", "sub_c"]);
  assert.deepEqual(results.flatMap((result) => ("skipped" in result ? [[result.stripeSubscriptionId, result.skipped]] : [])), [["sub_x", "dearer and its owners got no notice email (not in --notified): keeps the old price until notified"]]);
});

// The permission probe (docs/billing/per-person-pricing.md): the apply's writes and
// its refund's reads, on ids that cannot exist; Stripe's answer says whether the
// key may make each.
const missingError = (statusCode = 404) => new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", code: "resource_missing", statusCode, message: "No such charge: 'ch_raftprobe0000000000000000'" });
const KEY_ECHO = "The provided key 'rk_live_51Hprobe...wxyz' does not have the required permissions for this endpoint on account 'acct_1'";
const permissionError = () => new Stripe.errors.StripePermissionError({ type: "invalid_request_error", statusCode: 403, message: KEY_ECHO });

test("a probe answer is allowed when Stripe looked the id up, denied on a permission error, and anything else is no answer", () => {
  assert.equal(classifyProbeError(missingError()), "allowed");
  // A missing id named in the body may come back as 400: still past the permission check.
  assert.equal(classifyProbeError(missingError(400)), "allowed");
  assert.equal(classifyProbeError(permissionError()), "denied");
  // A raw `permission_error` the SDK has no class for.
  assert.equal(classifyProbeError(new Stripe.errors.StripeError({ type: "permission_error" as Stripe.RawErrorType, statusCode: 403, message: KEY_ECHO })), "denied");
  for (const other of [
    new Stripe.errors.StripeAuthenticationError({ type: "authentication_error", statusCode: 401, message: "Invalid API Key provided: rk_live_****wxyz" }),
    new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", code: "parameter_invalid_integer", statusCode: 400, message: "Invalid integer" }),
    new Stripe.errors.StripeAPIError({ type: "api_error", statusCode: 500, message: "boom" }),
    new Stripe.errors.StripeRateLimitError({ type: "rate_limit_error", statusCode: 429, message: "slow down" }),
    Object.assign(new Error("No such subscription"), { code: "resource_missing" }),
    new Error("socket hang up"),
  ]) {
    assert.equal(classifyProbeError(other), null, other.message);
  }
});

type ProbeMethod = "subscriptions.update" | "refunds.create" | "customers.createBalanceTransaction" | "invoices.list" | "refunds.list" | "paymentIntents.retrieve" | "charges.retrieve" | "customers.listBalanceTransactions";

/** Each probe call answers `resource_missing` unless told otherwise: an error to throw, "succeed" (a write made), "empty" or "found" (a list). */
function probeStripe(answers: Partial<Record<ProbeMethod, unknown>>) {
  const calls: Call[] = [];
  const answer = (method: ProbeMethod) => async (...args: unknown[]) => {
    calls.push({ method, args });
    const given = method in answers ? answers[method] : missingError();
    if (given === "succeed") return { id: "made" };
    if (given === "empty") return { object: "list", data: [], has_more: false };
    if (given === "found") return { object: "list", data: [{ id: "in_real" }], has_more: false };
    throw given;
  };
  const stripe = {
    subscriptions: { update: answer("subscriptions.update") },
    refunds: { create: answer("refunds.create"), list: answer("refunds.list") },
    customers: { createBalanceTransaction: answer("customers.createBalanceTransaction"), listBalanceTransactions: answer("customers.listBalanceTransactions") },
    invoices: { list: answer("invoices.list") },
    paymentIntents: { retrieve: answer("paymentIntents.retrieve") },
    charges: { retrieve: answer("charges.retrieve") },
  } as unknown as Stripe;
  return { stripe, calls };
}

test("the probe calls only ids that cannot exist, writes the smallest amounts, and reports each answer as it comes", async () => {
  const { stripe, calls } = probeStripe({ "refunds.create": permissionError(), "invoices.list": "empty", "refunds.list": "empty", "charges.retrieve": permissionError() });
  const seen: string[] = [];
  const probe = await probeCutoverPermissions(stripe, (endpoint, answer) => seen.push(`${endpoint}: ${answer}`));
  assert.deepEqual(probe, {
    "subscriptions.update": "allowed", "refunds.create": "denied", "customers.createBalanceTransaction": "allowed",
    "invoices.list": "allowed", "refunds.list": "allowed", "paymentIntents.retrieve": "allowed", "charges.retrieve": "denied", "customers.listBalanceTransactions": "allowed",
  });
  assert.deepEqual(seen, [
    "subscriptions.update: allowed", "refunds.create: denied", "customers.createBalanceTransaction: allowed",
    "invoices.list: allowed", "refunds.list: allowed", "paymentIntents.retrieve: allowed", "charges.retrieve: denied", "customers.listBalanceTransactions: allowed",
  ]);
  const metadata = { raft_pro_pricing_cutover_probe: "1" };
  assert.deepEqual(calls.map((call) => [call.method, call.args]), [
    ["subscriptions.update", [CUTOVER_PROBE_IDS.subscription, { metadata }]],
    ["refunds.create", [{ charge: CUTOVER_PROBE_IDS.charge, amount: 1, metadata }]],
    ["customers.createBalanceTransaction", [CUTOVER_PROBE_IDS.customer, { amount: -1, currency: "usd", metadata }]],
    ["invoices.list", [{ subscription: CUTOVER_PROBE_IDS.subscription, limit: 1 }]],
    ["refunds.list", [{ charge: CUTOVER_PROBE_IDS.charge, limit: 1 }]],
    ["paymentIntents.retrieve", [CUTOVER_PROBE_IDS.paymentIntent]],
    ["charges.retrieve", [CUTOVER_PROBE_IDS.charge]],
    ["customers.listBalanceTransactions", [CUTOVER_PROBE_IDS.customer, { limit: 1 }]],
  ]);
  assert.deepEqual(Object.values(CUTOVER_PROBE_IDS).map((id) => /^(sub|ch|pi|cus)_raftprobe0+$/.test(id)), [true, true, true, true]);
});

test("a probe answer it doesn't know, a probe write Stripe accepts, or a probe read that finds something, stops the launch, naming only Stripe's type, code and status", async () => {
  const auth = new Stripe.errors.StripeAuthenticationError({ type: "authentication_error", statusCode: 401, message: "Invalid API Key provided: rk_live_****wxyz" });
  const unknown = probeStripe({ "subscriptions.update": auth });
  await assert.rejects(probeCutoverPermissions(unknown.stripe), (error: Error) => {
    assert.equal(error.message, "probe subscriptions.update: not an answer the probe knows (Stripe StripeAuthenticationError (type authentication_error, code none, status 401)); stopping before anything else");
    return true;
  });
  assert.equal(unknown.calls.length, 1, "nothing probed after it");
  await assert.rejects(probeCutoverPermissions(probeStripe({ "customers.createBalanceTransaction": "succeed" }).stripe), /probe customers\.createBalanceTransaction: Stripe accepted a write to an id that cannot exist; stopping/);
  // A read is allowed only empty or missing: a list with something in it, or an object found, is no answer.
  await assert.rejects(probeCutoverPermissions(probeStripe({ "invoices.list": "found" }).stripe), /probe invoices\.list: Stripe found something for an id that cannot exist; stopping/);
  await assert.rejects(probeCutoverPermissions(probeStripe({ "paymentIntents.retrieve": "succeed" }).stripe), /probe paymentIntents\.retrieve: Stripe found something for an id that cannot exist; stopping/);
  // An empty list is never an answer for a write.
  await assert.rejects(probeCutoverPermissions(probeStripe({ "refunds.create": "empty" }).stripe), /probe refunds\.create: Stripe accepted a write/);
});

test("a Stripe error during an apply is recorded as its type, code and status, never its message", async () => {
  assert.equal(cutoverErrorText(permissionError()), "Stripe StripePermissionError (type invalid_request_error, code none, status 403)");
  assert.equal(cutoverErrorText(new Error("previewed next invoice: total before tax 1800")), "previewed next invoice: total before tax 1800", "our own messages stay");
  const stripe = { invoices: { createPreview: async () => { throw permissionError(); } } } as unknown as Stripe;
  const outcome = await applyCutoverDecision(stripe, monthlyFacts(), MONTHLY_DOWN, APPROVED_AT, DEPS());
  assert.equal(outcome.error, "Stripe StripePermissionError (type invalid_request_error, code none, status 403)");
  assert.ok(!JSON.stringify(outcome).includes("rk_live"));
});
