import { dbTestEveryCase as test } from "../test/integration/dbTest";
import { vi } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { and, eq, sql } from "drizzle-orm";
import {
  PRO_AGENT_SEAT_BLOCK_SIZE,
  calculateAgentSeatBlockQuantity,
  calculateProPackQuantity,
  BasicTracer,
  MemoryTraceSink,
  type TraceEvent,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { RefusalError } from "../lib/refusal";
import { actionCards, subscriptions, servers, serverMembers, users, webhookEvents } from "../db/schema";
import { asServerId } from "@botiverse/raft-shared";
import { postServerBuiltActionCard } from "./actionCardsService";
import { createChannel } from "./channelService";
import { requestAccountDeletion } from "./accountDeletion/requests";
import { seedPrepaidPurchase } from "../test/prepaidProFixture";
import { __setEmailDeliveryObserverForTests } from "./emailService";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import { createServer } from "./serverService";
import { createAgent } from "./agentService";
import {
  __resetBillingPreviewClockForTests,
  __resetStripeForTests,
  __setBillingPreviewClockForTests,
  __setStripeForTests,
  cancelSubscriptionAtPeriodEnd,
  cancelSubscriptionForAccountDeletion,
  resumeSubscriptionAfterCancelledDeletion,
  createCheckoutSession,
  getBillingSummary,
  handleWebhookEvent,
  previewProPackQuantityUpdate,
  sweepStaleSubscriptions,
  updateProPackQuantity,
} from "./billingService";
import { getServerBillingEntitlement, requireTeamBillingFeature } from "./planService";

// Redis as the test env has it (absent) unless a test turns the fake on: the unsettled seat-change marker.
const fakeRedisState = vi.hoisted(() => ({ enabled: false, ttlSeconds: new Map<string, number>() }));
vi.mock("../redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../redis")>();
  const fake = {
    set: async (key: string, _value: string, _mode: "EX", seconds: number) => {
      fakeRedisState.ttlSeconds.set(key, seconds);
      return "OK";
    },
    exists: async (key: string) => (fakeRedisState.ttlSeconds.has(key) ? 1 : 0),
  };
  return {
    ...actual,
    isRedisAvailable: () => fakeRedisState.enabled || actual.isRedisAvailable(),
    getRedis: () => (fakeRedisState.enabled ? fake : actual.getRedis()) as ReturnType<typeof actual.getRedis>,
  };
});


const ENV_KEYS = [
  "STRIPE_BILLING_ENABLED",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PRO_SEAT_MONTHLY_PRICE_ID",
  "STRIPE_PRO_SEAT_ANNUAL_PRICE_ID",
  "STRIPE_PRO_PERSON_MONTHLY_PRICE_ID",
  "STRIPE_PRO_PERSON_ANNUAL_PRICE_ID",
  "PRO_PERSON_PRICING_AT",
  "PRO_PERSON_PRICING_SERVER_IDS",
  "JWT_SECRET",
] as const;

const AFTER_FULL_FEATURE_TRIAL = new Date("2026-06-23T12:00:00Z");

function snapshotEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as Record<typeof ENV_KEYS[number], string | undefined>;
}

function restoreEnv(snapshot: Record<typeof ENV_KEYS[number], string | undefined>) {
  for (const key of ENV_KEYS) {
    if (snapshot[key] == null) {
      delete process.env[key];
    } else {
      process.env[key] = snapshot[key];
    }
  }
}

function configureStripeEnv() {
  process.env.STRIPE_BILLING_ENABLED = "true";
  process.env.STRIPE_SECRET_KEY = "sk_test_pro_pack";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_pro_pack";
  process.env.STRIPE_PRO_SEAT_MONTHLY_PRICE_ID = "price_pro_seat";
  process.env.STRIPE_PRO_SEAT_ANNUAL_PRICE_ID = "price_pro_seat_annual";
  process.env.JWT_SECRET = "billing-preview-test-signing-secret";
}

afterEach(async () => {
  __resetBillingPreviewClockForTests();
  __resetStripeForTests();
});

async function captureBillingTrace<T>(work: () => Promise<T>): Promise<{ result: T; events: readonly TraceEvent[] }> {
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({
    sink,
    traceIdGenerator: () => "b".repeat(32),
    spanIdGenerator: (() => {
      let next = 1;
      return () => String(next++).padStart(16, "0");
    })(),
  });
  const span = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
  const result = await runWithTraceSpan(span, work);
  span.end();
  const [recorded] = sink.getAllSpans();
  assert.ok(recorded);
  return { result, events: recorded.events };
}

async function captureRejectedBillingTrace(work: () => Promise<unknown>): Promise<{ error: unknown; events: readonly TraceEvent[] }> {
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({
    sink,
    traceIdGenerator: () => "c".repeat(32),
    spanIdGenerator: (() => {
      let next = 1;
      return () => String(next++).padStart(16, "0");
    })(),
  });
  const span = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
  let caught: unknown;
  try {
    await runWithTraceSpan(span, work);
  } catch (error) {
    caught = error;
  } finally {
    span.end(caught ? "error" : "ok");
  }
  assert.ok(caught, "expected work to reject");
  const [recorded] = sink.getAllSpans();
  assert.ok(recorded);
  return { error: caught, events: recorded.events };
}

function traceEvent(events: readonly TraceEvent[], name: string): TraceEvent {
  const event = events.find((candidate) => candidate.name === name);
  assert.ok(event, `missing trace event ${name}`);
  return event;
}

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  return user;
}

function stripeSub(input: {
  id: string;
  serverId: string;
  userId: string;
  status: Stripe.Subscription.Status;
  customer?: string;
  packQuantity?: number;
  itemQuantity?: number;
  pendingUpdate?: boolean;
  schedule?: string | { id: string; current_phase?: { start_date?: number } | null } | null;
  trialEnd?: number | null;
  billingInterval?: "monthly" | "annual";
  cancelAtPeriodEnd?: boolean;
  canceledAt?: number | null;
  cancelAt?: number | null;
  billingTraceId?: string;
  discounts?: Array<string | Stripe.Discount>;
  priceId?: string;
}): Stripe.Subscription {
  const packQuantity = input.packQuantity ?? 1;
  const itemQuantity = input.itemQuantity ?? packQuantity;
  const billingInterval = input.billingInterval ?? "monthly";
  const priceId = input.priceId ?? (billingInterval === "annual" ? "price_pro_seat_annual" : "price_pro_seat");
  return {
    id: input.id,
    customer: input.customer ?? "cus_test",
    status: input.status,
    cancel_at_period_end: input.cancelAtPeriodEnd ?? false,
    canceled_at: input.canceledAt ?? null,
    cancel_at: input.cancelAt ?? null,
    pending_update: input.pendingUpdate ? { expires_at: 1_700_010_000 } : null,
    schedule: input.schedule ?? null,
    trial_end: input.trialEnd ?? null,
    discounts: input.discounts ?? [],
    metadata: {
      pricingContract: "raft-pro-seat-v1",
      serverId: input.serverId,
      userId: input.userId,
      targetPlan: "pro",
      billingInterval,
      seatQuantity: String(packQuantity),
      humanSeatQuantity: String(packQuantity),
      requestedAgentSeats: "0",
      agentSeatBlockQuantity: "0",
      proPackQuantity: String(packQuantity),
      packQuantity: String(packQuantity),
      stripeInitialPaidPackQuantity: String(packQuantity),
      provisionedHumanSeats: String(packQuantity),
      provisionedAgentSeats: String(packQuantity * PRO_AGENT_SEAT_BLOCK_SIZE),
      trialFreePackQuantity: "0",
      ...(input.billingTraceId ? { billingTraceId: input.billingTraceId } : {}),
    },
    items: {
      data: [
        {
          id: "si_pro_seat",
          quantity: itemQuantity,
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
          price: { id: priceId, product: "prod_pro_seat", recurring: { interval: billingInterval === "annual" ? "year" : "month" } },
        },
      ],
    },
  } as unknown as Stripe.Subscription;
}

function seatUpdatePromotionCode(input: {
  id?: string;
  code?: string;
  customer?: string | null;
  active?: boolean;
  metadata?: Record<string, string>;
  couponMetadata?: Record<string, string>;
} = {}): Stripe.PromotionCode {
  return {
    id: input.id ?? "promo_seat_update",
    object: "promotion_code",
    active: input.active ?? true,
    code: input.code ?? "SAVE10",
    created: 1_700_000_000,
    customer: input.customer ?? null,
    customer_account: null,
    expires_at: null,
    livemode: false,
    max_redemptions: null,
    metadata: input.metadata ?? { raft_use: "seat_update" },
    promotion: {
      type: "coupon",
      coupon: {
        id: "coupon_save_10",
        object: "coupon",
        amount_off: null,
        applies_to: { products: ["prod_pro_seat"] },
        created: 1_700_000_000,
        currency: null,
        duration: "forever",
        duration_in_months: null,
        livemode: false,
        max_redemptions: null,
        metadata: input.couponMetadata ?? {},
        name: "Seat launch",
        percent_off: 10,
        redeem_by: null,
        times_redeemed: 0,
        valid: true,
      },
    },
    restrictions: {
      first_time_transaction: false,
      minimum_amount: null,
      minimum_amount_currency: null,
    },
    times_redeemed: 0,
  } as Stripe.PromotionCode;
}

function previewInvoice(input: {
  amountDue: number;
  discountAmount?: number;
  prorationAmount?: number;
  prorationTax?: number;
}): Stripe.Invoice {
  const prorationAmount = input.prorationAmount ?? 0;
  return {
    amount_due: input.amountDue,
    total: input.amountDue,
    currency: "usd",
    total_discount_amounts: input.discountAmount == null ? [] : [{ amount: input.discountAmount, discount: "di_preview" }],
    lines: {
      data: prorationAmount === 0
        ? []
        : [{
            amount: prorationAmount,
            taxes: input.prorationTax == null ? [] : [{ amount: input.prorationTax }],
            parent: { type: "subscription_item_details", subscription_item_details: { proration: true } },
          }],
    },
  } as unknown as Stripe.Invoice;
}

function proSeatStripeSub(input: {
  id: string;
  serverId: string;
  userId: string;
  status: Stripe.Subscription.Status;
  customer?: string;
  seatQuantity?: number;
  itemQuantity?: number;
  pendingUpdate?: boolean;
  billingInterval?: "monthly" | "annual";
  cancelAtPeriodEnd?: boolean;
  requestedHumans?: number;
  requestedAgents?: number;
}): Stripe.Subscription {
  const seatQuantity = input.seatQuantity ?? 1;
  const itemQuantity = input.itemQuantity ?? seatQuantity;
  const billingInterval = input.billingInterval ?? "monthly";
  const priceId = billingInterval === "annual" ? "price_pro_seat_annual" : "price_pro_seat";
  const requestedAgents = input.requestedAgents ?? 0;
  return {
    id: input.id,
    customer: input.customer ?? "cus_test",
    status: input.status,
    cancel_at_period_end: input.cancelAtPeriodEnd ?? false,
    cancel_at: null,
    pending_update: input.pendingUpdate ? { expires_at: 1_700_010_000 } : null,
    schedule: null,
    trial_end: null,
    metadata: {
      pricingContract: "raft-pro-seat-v1",
      serverId: input.serverId,
      userId: input.userId,
      targetPlan: "pro",
      billingInterval,
      seatQuantity: String(seatQuantity),
      humanSeatQuantity: String(input.requestedHumans ?? seatQuantity),
      requestedAgentSeats: String(requestedAgents),
      agentSeatBlockQuantity: String(calculateAgentSeatBlockQuantity(requestedAgents)),
      provisionedHumanSeats: String(seatQuantity),
      provisionedAgentSeats: String(seatQuantity * PRO_AGENT_SEAT_BLOCK_SIZE),
      proPackQuantity: String(seatQuantity),
      packQuantity: String(seatQuantity),
      stripeInitialPaidPackQuantity: String(seatQuantity),
      trialFreePackQuantity: "0",
    },
    items: {
      data: [
        {
          id: "si_pro_seat",
          quantity: itemQuantity,
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
          price: { id: priceId, product: "prod_pro_seat", recurring: { interval: billingInterval === "annual" ? "year" : "month" } },
        },
      ],
    },
  } as unknown as Stripe.Subscription;
}

async function seedLocalProSubscription(input: {
  serverId: string;
  userId: string;
  subscriptionId: string;
  packQuantity: number;
  customerId?: string;
  billingInterval?: "monthly" | "annual";
  cancelAtPeriodEnd?: boolean;
  proPricing?: "seat_v1" | "person_v2";
}) {
  await getDb().insert(subscriptions).values({
    serverId: input.serverId,
    ...(input.proPricing ? { proPricing: input.proPricing } : {}),
    stripeCustomerId: input.customerId ?? `cus_${input.subscriptionId}`,
    stripeSubscriptionId: input.subscriptionId,
    stripeProPackItemId: "si_pro_seat",
    billingInterval: input.billingInterval ?? "monthly",
    status: "active",
    cancelAtPeriodEnd: input.cancelAtPeriodEnd ?? false,
    provisionedHumanSeats: input.packQuantity,
    provisionedAgentSeats: input.packQuantity * PRO_AGENT_SEAT_BLOCK_SIZE,
    proPackQuantity: input.packQuantity,
    trialFreePackQuantity: 0,
    firstPackTrialEndsAt: null,
    currentPeriodStart: new Date("2026-06-01T00:00:00Z"),
    // Far-future on purpose: getSubscription() has an "active but currentPeriodEnd
    // in the past -> verify with Stripe" refresh branch. A near/fixed end date is a
    // time-bomb — this was "2026-07-01", which went stale on 2026-07-01T00:00Z and
    // made getSubscription fire an unexpected stripe.subscriptions.retrieve, breaking
    // retrieveCalls==0 assertions (e.g. the usage-floor reject test). Keep it decades out.
    currentPeriodEnd: new Date("2099-01-01T00:00:00Z"),
    createdByUserId: input.userId,
  });
  await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, input.serverId));
}

function makeEvent(id: string, type: Stripe.Event.Type, object: unknown): Stripe.Event {
  return {
    id,
    type,
    data: { object },
  } as Stripe.Event;
}

async function assertCheckoutSeats(humanSeats: number, requestedAgentSeats: number, billingInterval: "monthly" | "annual" = "annual") {
  const seatQuantity = calculateProPackQuantity(humanSeats, requestedAgentSeats, "seat_v1");
  const provisionedAgentSeats = seatQuantity * PRO_AGENT_SEAT_BLOCK_SIZE;
  const owner = await seedUser(`checkout-pro-${billingInterval}-${humanSeats}-${requestedAgentSeats}-owner`);
  const server = await createServer(`Checkout Pro ${billingInterval} ${humanSeats} ${requestedAgentSeats}`, `checkout-pro-${billingInterval}-${humanSeats}-${requestedAgentSeats}-${randomUUID()}`, owner.id);
  const createCalls: unknown[] = [];
  __setStripeForTests({
    checkout: {
      sessions: {
        create: async (params: unknown) => {
          createCalls.push(params);
          return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/session" };
        },
      },
    },
  } as unknown as Stripe);

  const started = await createCheckoutSession(
    server.id,
    owner.id,
    "http://localhost:5173/success",
    "http://localhost:5173/cancel",
    { targetPlan: "pro", humanSeatQuantity: humanSeats, agentSeatQuantity: requestedAgentSeats, billingInterval },
  );
  assert.deepEqual(started, { url: "https://checkout.stripe.test/session", closedEarlier: false });
  assert.equal(createCalls.length, 1);
  const params = createCalls[0] as {
    mode: string;
    client_reference_id?: string;
    customer?: string;
    customer_creation?: string;
    allow_promotion_codes?: boolean;
    line_items: Array<{ price: string; quantity: number }>;
    discounts?: Array<{ coupon: string }>;
    metadata: Record<string, string>;
    subscription_data: { metadata: Record<string, string>; trial_end?: number; trial_period_days?: number };
  };
  assert.equal(params.mode, "subscription");
  assert.equal(params.client_reference_id, server.id);
  assert.equal(params.customer, undefined);
  assert.equal(params.customer_creation, undefined, "subscription checkout must not send payment-mode-only customer_creation");
  assert.equal(params.allow_promotion_codes, true);
  const expectedSeatPriceId = billingInterval === "annual" ? "price_pro_seat_annual" : "price_pro_seat";
  assert.deepEqual(params.line_items, [{ price: expectedSeatPriceId, quantity: seatQuantity }]);
  assert.equal(params.discounts, undefined);
  assert.equal(params.metadata.targetPlan, "pro");
  assert.equal(params.metadata.billingInterval, billingInterval);
  assert.equal(params.metadata.serverId, server.id);
  assert.equal(params.metadata.userId, owner.id);
  assert.equal(params.metadata.pricingContract, "raft-pro-seat-v1");
  assert.equal(params.metadata.seatQuantity, String(seatQuantity));
  assert.equal(params.metadata.humanSeatQuantity, String(humanSeats));
  assert.equal(params.metadata.requestedAgentSeats, String(requestedAgentSeats));
  assert.equal(params.metadata.agentSeatBlockQuantity, String(calculateAgentSeatBlockQuantity(requestedAgentSeats)));
  assert.equal(params.metadata.proPackQuantity, String(seatQuantity));
  assert.equal(params.metadata.stripeInitialPaidPackQuantity, String(seatQuantity));
  assert.equal(params.metadata.trialFreePackQuantity, "0");
  assert.equal(params.metadata.provisionedHumanSeats, String(seatQuantity));
  assert.equal(params.metadata.provisionedAgentSeats, String(provisionedAgentSeats));
  assert.equal(params.metadata.firstPackTrialEndsAt, undefined);
  // Product-analytics keys stay on the session; the subscription keeps the contract (#10389).
  const { checkoutEntry, defaultSeatQuantity, returningCustomer, raftCheckoutAttemptId, ...contractMetadata } = params.metadata;
  assert.match(raftCheckoutAttemptId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ checkoutEntry, defaultSeatQuantity, returningCustomer }, { checkoutEntry: "unknown", defaultSeatQuantity: undefined, returningCustomer: "false" });
  assert.deepEqual(params.subscription_data.metadata, contractMetadata);
  assert.equal(params.subscription_data.trial_period_days, undefined);
  assert.equal(params.subscription_data.trial_end, undefined);

  const rows = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
  assert.equal(rows.length, 0, "checkout session creation must not grant local entitlement");
}

test("checkout creates paid Pro seat params and no local entitlement", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    await assertCheckoutSeats(1, 10);
    await assertCheckoutSeats(2, 12);
    await assertCheckoutSeats(2, 12, "monthly");
  } finally {
    restoreEnv(env);
  }
});

test("checkout emits sanitized billing trace events", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("checkout-trace-owner");
    const server = await createServer("Checkout Trace", `checkout-trace-${randomUUID()}`, owner.id);
    const createCalls: unknown[] = [];
    __setStripeForTests({
      checkout: {
        sessions: {
          create: async (params: unknown) => {
            createCalls.push(params);
            return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/session" };
          },
        },
      },
    } as unknown as Stripe);

    const { result: started, events } = await captureBillingTrace(() => createCheckoutSession(
      server.id,
      owner.id,
      "http://localhost:5173/success",
      "http://localhost:5173/cancel",
      { targetPlan: "pro", humanSeatQuantity: 2, agentSeatQuantity: 12, billingInterval: "monthly", billingTraceId: "billing_test_123" },
    ));

    assert.equal(started.url, "https://checkout.stripe.test/session");
    const params = createCalls[0] as { client_reference_id?: string; metadata?: Record<string, string>; subscription_data?: { metadata?: Record<string, string> } };
    assert.equal(params.client_reference_id, server.id);
    assert.equal(params.metadata?.billingTraceId, "billing_test_123");
    assert.equal(params.subscription_data?.metadata?.billingTraceId, "billing_test_123");
    assert.equal(traceEvent(events, "billing.checkout.requested").attrs?.server_id, server.id);
    assert.equal(traceEvent(events, "billing.checkout.requested").attrs?.billing_trace_id, "billing_test_123");
    const built = traceEvent(events, "billing.checkout.contract_built");
    assert.equal(built.attrs?.billing_trace_id, "billing_test_123");
    assert.equal(built.attrs?.pricing_contract, "raft-pro-seat-v1");
    assert.equal(built.attrs?.billing_interval, "monthly");
    assert.equal(built.attrs?.seat_quantity, calculateProPackQuantity(2, 12, "seat_v1"));
    assert.equal(built.attrs?.requested_human_seats, 2);
    assert.equal(built.attrs?.requested_agent_seats, 12);
    const sessionCreated = traceEvent(events, "billing.checkout.session.created");
    assert.equal(sessionCreated.attrs?.billing_trace_id, "billing_test_123");
    assert.equal(sessionCreated.attrs?.stripe_session_url_present, true);
  } finally {
    restoreEnv(env);
  }
});

test("checkout requires canonical Pro Stripe env vars", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  delete process.env.STRIPE_PRO_SEAT_ANNUAL_PRICE_ID;
  try {
    const owner = await seedUser("checkout-env-owner");
    const server = await createServer("Checkout Env", `checkout-env-${randomUUID()}`, owner.id);
    __setStripeForTests({
      checkout: { sessions: { create: async () => ({ url: "unused" }) } },
    } as unknown as Stripe);
    await assert.rejects(
      () => createCheckoutSession(server.id, owner.id, "http://localhost:5173/success", "http://localhost:5173/cancel", { targetPlan: "pro" }),
      /STRIPE_PRO_SEAT_ANNUAL_PRICE_ID is not configured/,
    );
  } finally {
    restoreEnv(env);
  }
});

test("checkout configuration failures emit billing failure trace", async () => {
  const env = snapshotEnv();
  delete process.env.STRIPE_BILLING_ENABLED;
  try {
    const owner = await seedUser("checkout-trace-failure-owner");
    const server = await createServer("Checkout Trace Failure", `checkout-trace-failure-${randomUUID()}`, owner.id);
    const { error, events } = await captureRejectedBillingTrace(() => createCheckoutSession(
      server.id,
      owner.id,
      "http://localhost:5173/success",
      "http://localhost:5173/cancel",
      { targetPlan: "pro", seatQuantity: 1 },
    ));
    assert.match((error as Error).message, /STRIPE_BILLING_ENABLED/);
    assert.equal(traceEvent(events, "billing.checkout.requested").attrs?.stripe_billing_flag_enabled, false);
    assert.equal(traceEvent(events, "billing.checkout.failed").attrs?.error_class, "Error");
  } finally {
    restoreEnv(env);
  }
});

test("checkout completed webhook reconciles Pro projection and duplicate events are idempotent", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("webhook-pro-owner");
    const server = await createServer("Webhook Pro", `webhook-pro-${randomUUID()}`, owner.id);
    let retrieveCount = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          retrieveCount += 1;
          return stripeSub({
            id: "sub_pro",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pro",
            packQuantity: 3,
            billingTraceId: "billing_webhook_123",
          });
        },
      },
    } as unknown as Stripe);

    const session = {
      mode: "subscription",
      metadata: { serverId: server.id, userId: owner.id, billingTraceId: "billing_webhook_123" },
      subscription: "sub_pro",
      customer: "cus_pro",
    };
    const { events } = await captureBillingTrace(() => handleWebhookEvent(makeEvent("evt_checkout_pro", "checkout.session.completed", session)));
    const duplicate = await captureBillingTrace(() => handleWebhookEvent(makeEvent("evt_checkout_pro", "checkout.session.completed", session)));
    const handled = traceEvent(events, "billing.webhook.handled");
    assert.equal(handled.attrs?.event_type, "checkout.session.completed");
    assert.equal(handled.attrs?.outcome, "processed");
    assert.equal(typeof handled.attrs?.duration_ms, "number");
    assert.equal(traceEvent(duplicate.events, "billing.webhook.handled").attrs?.outcome, "duplicate");

    assert.deepEqual(
      events.filter((event) => event.name.startsWith("billing.webhook") || event.name === "billing.subscription_projection.synced").map((event) => event.name),
      [
        "billing.webhook.received",
        "billing.webhook.claim.created",
        "billing.subscription_projection.synced",
        "billing.webhook.processed",
        "billing.webhook.handled",
      ],
    );
    assert.equal(traceEvent(events, "billing.checkout.completed.received").attrs?.billing_trace_id, "billing_webhook_123");
    const projectionTrace = traceEvent(events, "billing.subscription_projection.synced");
    assert.equal(projectionTrace.attrs?.server_id, server.id);
    assert.equal(projectionTrace.attrs?.billing_trace_id, "billing_webhook_123");
    assert.equal(projectionTrace.attrs?.plan, "pro");
    assert.equal(projectionTrace.attrs?.status, "active");
    assert.equal(projectionTrace.attrs?.seat_quantity, 3);
    assert.equal(projectionTrace.attrs?.stripe_subscription_present, true);
    assert.equal(projectionTrace.attrs?.stripe_customer_present, true);
    assert.equal(projectionTrace.attrs?.stripe_event_id_present, true);

    assert.equal(retrieveCount, 1);
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.plan, "pro");
    assert.equal(sub.status, "active");
    assert.equal(sub.stripeProPackItemId, "si_pro_seat");
    assert.equal(sub.provisionedHumanSeats, 3);
    assert.equal(sub.provisionedAgentSeats, 30);
    assert.equal(sub.proPackQuantity, 3);
    assert.equal(sub.trialFreePackQuantity, 0);
    assert.equal(sub.lastProviderEventId, "evt_checkout_pro");
    const [serverRow] = await getDb().select({ plan: servers.plan }).from(servers).where(eq(servers.id, server.id));
    assert.equal(serverRow.plan, "pro");
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.plan, "pro");
    assert.equal(entitlement.capacity.maxUniversalSeats, 3);
  } finally {
    restoreEnv(env);
  }
});

test("a paid projection closes every open plan:upgrade card on the server, on each event, not only a plan change (#triage:#760)", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("webhook-upgrade-card-owner");
    const server = await createServer("Webhook Upgrade Cards", `webhook-upgrade-cards-${randomUUID()}`, owner.id);
    const agent = await createAgent(server.id, "upgrade-offerer", { runtime: "claude" });
    const offer = async () => {
      const channel = await createChannel(server.id, `offer-${randomUUID().slice(0, 8)}`);
      const { messageId } = await postServerBuiltActionCard({
        serverId: asServerId(server.id),
        requesterAgentId: agent.id,
        channelId: channel.id,
        action: { type: "plan:upgrade", reason: "You asked for notes older than 30 days.", gate: "history_30d" },
      });
      return messageId;
    };
    const stateOf = async (messageId: string) =>
      (await getDb().select({ state: actionCards.state, executedAt: actionCards.executedAt }).from(actionCards).where(eq(actionCards.messageId, messageId)))[0];
    const first = await offer();
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({ id: "sub_upgrade_cards", serverId: server.id, userId: owner.id, status: "active", customer: "cus_upgrade_cards", packQuantity: 3 }),
      },
    } as unknown as Stripe);

    const session = { mode: "subscription", metadata: { serverId: server.id, userId: owner.id }, subscription: "sub_upgrade_cards", customer: "cus_upgrade_cards" };
    await handleWebhookEvent(makeEvent(`evt_upgrade_cards_${randomUUID()}`, "checkout.session.completed", session));
    assert.equal((await stateOf(first))?.state, "executed", "the agent's offer ends with the payment");

    // A card that slipped in as the payment landed: the next event for the
    // same subscription closes it, though the plan stays Pro.
    const late = await offer();
    const updated = makeEvent(`evt_upgrade_cards_${randomUUID()}`, "customer.subscription.updated",
      stripeSub({ id: "sub_upgrade_cards", serverId: server.id, userId: owner.id, status: "active", customer: "cus_upgrade_cards", packQuantity: 3 }));
    await handleWebhookEvent(updated);
    const closed = await stateOf(late);
    assert.equal(closed?.state, "executed");

    // The same event again changes nothing.
    await handleWebhookEvent(updated);
    assert.deepEqual(await stateOf(late), closed);
    assert.equal((await stateOf(first))?.state, "executed");
  } finally {
    restoreEnv(env);
  }
});

test("failed webhook claim can be retried and then reconciles projection", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("webhook-retry-owner");
    const server = await createServer("Webhook Retry", `webhook-retry-${randomUUID()}`, owner.id);
    let retrieveCount = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          retrieveCount += 1;
          if (retrieveCount === 1) {
            throw new Error("temporary Stripe retrieve failure");
          }
          return stripeSub({
            id: "sub_retry_pro",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_retry",
            packQuantity: 1,
          });
        },
      },
    } as unknown as Stripe);

    const session = {
      mode: "subscription",
      metadata: { serverId: server.id, userId: owner.id },
      subscription: "sub_retry_pro",
      customer: "cus_retry",
    };
    await assert.rejects(
      () => handleWebhookEvent(makeEvent("evt_retry_pro", "checkout.session.completed", session)),
      /temporary Stripe retrieve failure/,
    );
    assert.equal(retrieveCount, 1);
    assert.equal((await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id))).length, 0);

    await handleWebhookEvent(makeEvent("evt_retry_pro", "checkout.session.completed", session));

    assert.equal(retrieveCount, 2);
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.plan, "pro");
    assert.equal(sub.status, "active");
    assert.equal(sub.proPackQuantity, 1);
    assert.equal(sub.lastProviderEventId, "evt_retry_pro");
    const [eventRow] = await getDb().select().from(webhookEvents).where(eq(webhookEvents.id, "evt_retry_pro"));
    assert.equal(eventRow.status, "processed");
  } finally {
    restoreEnv(env);
  }
});

test("stale webhook processing claim is retried and reconciles projection", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("webhook-stale-owner");
    const server = await createServer("Webhook Stale", `webhook-stale-${randomUUID()}`, owner.id);
    const staleClaimedAt = new Date(Date.now() - 10 * 60 * 1000);
    await getDb().insert(webhookEvents).values({
      id: "evt_stale_pro",
      type: "checkout.session.completed",
      status: "processing",
      processedAt: staleClaimedAt,
    });
    let retrieveCount = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          retrieveCount += 1;
          return stripeSub({
            id: "sub_stale_pro",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_stale",
            packQuantity: 2,
          });
        },
      },
    } as unknown as Stripe);

    const session = {
      mode: "subscription",
      metadata: { serverId: server.id, userId: owner.id },
      subscription: "sub_stale_pro",
      customer: "cus_stale",
    };
    await handleWebhookEvent(makeEvent("evt_stale_pro", "checkout.session.completed", session));

    assert.equal(retrieveCount, 1);
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.plan, "pro");
    assert.equal(sub.status, "active");
    assert.equal(sub.proPackQuantity, 2);
    assert.equal(sub.lastProviderEventId, "evt_stale_pro");
    const [eventRow] = await getDb().select().from(webhookEvents).where(eq(webhookEvents.id, "evt_stale_pro"));
    assert.equal(eventRow.status, "processed");
    assert.ok(eventRow.processedAt > staleClaimedAt);
  } finally {
    restoreEnv(env);
  }
});

test("failed stale claimant does not delete a newer processing claim", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("webhook-lease-owner");
    const server = await createServer("Webhook Lease", `webhook-lease-${randomUUID()}`, owner.id);
    let retrieveCount = 0;
    let firstEnteredResolve!: () => void;
    let releaseFirstReject!: () => void;
    let secondEnteredResolve!: () => void;
    let releaseSecondSuccess!: () => void;
    const firstEntered = new Promise<void>((resolve) => { firstEnteredResolve = resolve; });
    const releaseFirst = new Promise<void>((resolve) => { releaseFirstReject = resolve; });
    const secondEntered = new Promise<void>((resolve) => { secondEnteredResolve = resolve; });
    const releaseSecond = new Promise<void>((resolve) => { releaseSecondSuccess = resolve; });
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          retrieveCount += 1;
          if (retrieveCount === 1) {
            firstEnteredResolve();
            await releaseFirst;
            throw new Error("first claimant failed after lease was reclaimed");
          }
          secondEnteredResolve();
          await releaseSecond;
          return stripeSub({
            id: "sub_lease_pro",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_lease",
            packQuantity: 1,
          });
        },
      },
    } as unknown as Stripe);

    const session = {
      mode: "subscription",
      metadata: { serverId: server.id, userId: owner.id },
      subscription: "sub_lease_pro",
      customer: "cus_lease",
    };
    const event = makeEvent("evt_lease_pro", "checkout.session.completed", session);
    const firstResult = handleWebhookEvent(event).then(() => null, (err: Error) => err);
    await firstEntered;
    await getDb().update(webhookEvents).set({
      processedAt: new Date(Date.now() - 10 * 60 * 1000),
    }).where(eq(webhookEvents.id, "evt_lease_pro"));

    const secondResult = handleWebhookEvent(event);
    await secondEntered;
    releaseFirstReject();
    const firstErr = await firstResult;
    assert.match(firstErr?.message ?? "", /first claimant failed/);
    const [inProgressEvent] = await getDb().select().from(webhookEvents).where(eq(webhookEvents.id, "evt_lease_pro"));
    assert.equal(inProgressEvent.status, "processing");

    releaseSecondSuccess();
    await secondResult;
    const [processedEvent] = await getDb().select().from(webhookEvents).where(eq(webhookEvents.id, "evt_lease_pro"));
    assert.equal(processedEvent.status, "processed");
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.status, "active");
    assert.equal(sub.lastProviderEventId, "evt_lease_pro");
  } finally {
    restoreEnv(env);
  }
});

test("increasing existing Pro pack quantity uses pending update proration and waits for webhook entitlement", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-increase-owner");
    const server = await createServer("Pack Increase", `pack-increase-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_increase",
      packQuantity: 1,
    });
    const updateCalls: Array<{ id: string; params: Record<string, unknown>; options?: Stripe.RequestOptions }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_increase",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_increase",
          packQuantity: 1,
          itemQuantity: 1,
        }),
        update: async (id: string, params: Record<string, unknown>, options?: Stripe.RequestOptions) => {
          updateCalls.push({ id, params, options });
          return stripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_increase",
            packQuantity: 3,
            itemQuantity: 3,
          });
        },
      },
    } as unknown as Stripe);

    const result = await updateProPackQuantity(server.id, owner.id, { packQuantity: 3 });
    assert.equal(result.status, "pending_webhook");
    assert.equal(updateCalls.length, 1);
    assert.equal(updateCalls[0]?.id, "sub_pack_increase");
    assert.deepEqual(updateCalls[0]?.params.items, [{ id: "si_pro_seat", quantity: 3 }]);
    assert.equal(updateCalls[0]?.params.payment_behavior, "pending_if_incomplete");
    assert.equal(updateCalls[0]?.params.proration_behavior, "always_invoice");
    assert.equal((updateCalls[0]?.params.metadata as Record<string, string>).proPackQuantity, "3");
    // Without a preview too: the change's own key, and the invoicing update's 15 s.
    assert.ok(updateCalls[0]?.options?.idempotencyKey?.startsWith("billing-seat-change-quantity-"));
    assert.equal(updateCalls[0]?.options?.timeout, 15_000);

    const beforeWebhook = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(beforeWebhook.proPackQuantity, 1);
    assert.equal(beforeWebhook.capacity.maxUniversalSeats, 1);

    await handleWebhookEvent(makeEvent("evt_pack_increase", "customer.subscription.updated", stripeSub({
      id: "sub_pack_increase",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_pack_increase",
      packQuantity: 3,
      itemQuantity: 3,
    })));
    const afterWebhook = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(afterWebhook.proPackQuantity, 3);
    assert.equal(afterWebhook.capacity.maxUniversalSeats, 3);
  } finally {
    restoreEnv(env);
  }
});

test("seat increase preview binds the Stripe promotion and proration date used by confirm", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  const previewNowMs = 1_700_100_000_000;
  __setBillingPreviewClockForTests(() => previewNowMs);
  try {
    const owner = await seedUser("pack-promo-owner");
    const server = await createServer("Pack Promo", `pack-promo-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_promo",
      packQuantity: 2,
    });
    const promotionCode = seatUpdatePromotionCode({ customer: "cus_pack_promo" });
    const previewCalls: Array<Record<string, unknown>> = [];
    const updateCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_promo",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_promo",
          packQuantity: 2,
          itemQuantity: 2,
        }),
        update: async (id: string, params: Record<string, unknown>) => {
          updateCalls.push({ id, params });
          return stripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_promo",
            packQuantity: 3,
            itemQuantity: 3,
          });
        },
      },
      promotionCodes: {
        list: async () => ({ data: [promotionCode] }),
        retrieve: async () => promotionCode,
      },
      invoices: {
        createPreview: async (params: Record<string, unknown>) => {
          previewCalls.push(params);
          return params.preview_mode === "recurring"
            ? previewInvoice({ amountDue: 2_700, discountAmount: 300 })
            : previewInvoice({ amountDue: 3_150, discountAmount: 350, prorationAmount: 450, prorationTax: 50 });
        },
      },
    } as unknown as Stripe);

    const preview = await previewProPackQuantityUpdate(server.id, owner.id, {
      seatQuantity: 3,
      promotionCode: " save10 ",
    });

    assert.equal(preview.status, "preview");
    assert.equal(preview.currentPackQuantity, 2);
    assert.equal(preview.requestedPackQuantity, 3);
    assert.equal(preview.currency, "usd");
    assert.equal(preview.prorationAmount, 500);
    assert.equal(preview.recurringAmount, 2_700);
    assert.equal(preview.discountAmount, 300);
    assert.deepEqual(preview.promotion, {
      code: "SAVE10",
      name: "Seat launch",
      percentOff: 10,
      amountOff: null,
      currency: null,
    });
    assert.equal(preview.expiresAt, new Date(previewNowMs + 5 * 60 * 1000).toISOString());
    assert.ok(preview.previewToken.length > 32);
    assert.equal(previewCalls.length, 2);
    const prorationDate = Math.floor(previewNowMs / 1000);
    assert.deepEqual(previewCalls[0], {
      customer: "cus_pack_promo",
      subscription: "sub_pack_promo",
      discounts: [{ promotion_code: "promo_seat_update" }],
      subscription_details: {
        items: [{ id: "si_pro_seat", quantity: 3 }],
        proration_behavior: "always_invoice",
        proration_date: prorationDate,
      },
    });
    assert.deepEqual(previewCalls[1], {
      customer: "cus_pack_promo",
      subscription: "sub_pack_promo",
      discounts: [{ promotion_code: "promo_seat_update" }],
      preview_mode: "recurring",
      subscription_details: {
        items: [{ id: "si_pro_seat", quantity: 3 }],
      },
    });

    const result = await updateProPackQuantity(server.id, owner.id, {
      seatQuantity: 3,
      previewToken: preview.previewToken,
    });
    assert.equal(result.status, "pending_webhook");
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0]?.params.discounts, [{ promotion_code: "promo_seat_update" }]);
    assert.equal(updateCalls[0]?.params.proration_date, prorationDate);
    assert.equal(updateCalls[0]?.params.payment_behavior, "pending_if_incomplete");
    assert.equal(updateCalls[0]?.params.proration_behavior, "always_invoice");

    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 2);
  } finally {
    restoreEnv(env);
  }
});

test("seat increase preview prices a subscription set to end as kept, since confirm withdraws the end (#triage:#817)", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-ending-owner");
    const server = await createServer("Pack Ending", `pack-ending-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_ending",
      packQuantity: 2,
      billingInterval: "annual",
      cancelAtPeriodEnd: true,
    });
    const previewCalls: Array<Record<string, unknown>> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_ending",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_ending",
          packQuantity: 2,
          itemQuantity: 2,
          cancelAtPeriodEnd: true,
        }),
      },
      invoices: {
        createPreview: async (params: Record<string, unknown>) => {
          previewCalls.push(params);
          // What Stripe does for a subscription set to end, unless the preview keeps it.
          const details = params.subscription_details as Record<string, unknown>;
          if (details.cancel_at_period_end !== false) {
            throw Object.assign(new Error("No upcoming invoices for customer: cus_pack_ending"), {
              type: "StripeInvalidRequestError",
              code: "invoice_upcoming_none",
              statusCode: 404,
            });
          }
          return params.preview_mode === "recurring"
            ? previewInvoice({ amountDue: 31_680 })
            : previewInvoice({ amountDue: 10_560, prorationAmount: 10_560 });
        },
      },
    } as unknown as Stripe);

    const preview = await previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 3 });

    assert.equal(preview.status, "preview");
    assert.equal(preview.currentPackQuantity, 2);
    assert.equal(preview.requestedPackQuantity, 3);
    assert.equal(preview.recurringAmount, 31_680);
    assert.equal(previewCalls.length, 2);
    for (const call of previewCalls) {
      assert.equal((call.subscription_details as Record<string, unknown>).cancel_at_period_end, false);
    }
  } finally {
    restoreEnv(env);
  }
});

test("seat update preview rejects promotion codes that are not explicitly allowed for seat updates", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-promo-scope-owner");
    const server = await createServer("Pack Promo Scope", `pack-promo-scope-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_promo_scope",
      packQuantity: 1,
    });
    let invoicePreviewCalls = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_promo_scope",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_promo_scope",
          packQuantity: 1,
        }),
      },
      promotionCodes: {
        list: async () => ({ data: [seatUpdatePromotionCode({ metadata: {}, couponMetadata: {} })] }),
      },
      invoices: {
        createPreview: async () => {
          invoicePreviewCalls += 1;
          return previewInvoice({ amountDue: 0 });
        },
      },
    } as unknown as Stripe);

    await assert.rejects(
      () => previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 2, promotionCode: "SAVE10" }),
      /Promotion code is not valid for seat updates/,
    );
    assert.equal(invoicePreviewCalls, 0);
  } finally {
    restoreEnv(env);
  }
});

test("seat update preview never crosses customer scope or replaces an existing subscription discount", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-promo-customer-owner");
    const server = await createServer("Pack Promo Customer", `pack-promo-customer-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_promo_customer",
      packQuantity: 1,
    });
    let invoicePreviewCalls = 0;
    const stripeSubscription = (discounts: Array<string | Stripe.Discount> = []) => stripeSub({
      id: "sub_pack_promo_customer",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_pack_promo_customer",
      packQuantity: 1,
      discounts,
    });

    __setStripeForTests({
      subscriptions: { retrieve: async () => stripeSubscription() },
      promotionCodes: {
        list: async () => ({ data: [seatUpdatePromotionCode({ customer: "cus_someone_else" })] }),
      },
      invoices: {
        createPreview: async () => {
          invoicePreviewCalls += 1;
          return previewInvoice({ amountDue: 0 });
        },
      },
    } as unknown as Stripe);
    await assert.rejects(
      () => previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 2, promotionCode: "SAVE10" }),
      /Promotion code is invalid or expired/,
    );

    let promotionListCalls = 0;
    __setStripeForTests({
      subscriptions: { retrieve: async () => stripeSubscription(["di_existing"]) },
      promotionCodes: {
        list: async () => {
          promotionListCalls += 1;
          return { data: [seatUpdatePromotionCode()] };
        },
      },
      invoices: {
        createPreview: async () => {
          invoicePreviewCalls += 1;
          return previewInvoice({ amountDue: 0 });
        },
      },
    } as unknown as Stripe);
    await assert.rejects(
      () => previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 2, promotionCode: "SAVE10" }),
      /already has a discount; it will not be replaced automatically/,
    );
    assert.equal(promotionListCalls, 0);
    assert.equal(invoicePreviewCalls, 0);
  } finally {
    restoreEnv(env);
  }
});

test("seat update confirm rejects tampered, expired, and stale preview tokens before mutation", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  const previewNowMs = 1_700_100_000_000;
  __setBillingPreviewClockForTests(() => previewNowMs);
  try {
    const owner = await seedUser("pack-promo-token-owner");
    const server = await createServer("Pack Promo Token", `pack-promo-token-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_promo_token",
      packQuantity: 2,
    });
    let stripeQuantity = 2;
    let updateCalls = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_promo_token",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_promo_token",
          packQuantity: stripeQuantity,
          itemQuantity: stripeQuantity,
        }),
        update: async () => {
          updateCalls += 1;
          return stripeSub({
            id: "sub_pack_promo_token",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            packQuantity: 3,
          });
        },
      },
      invoices: {
        createPreview: async (params: Record<string, unknown>) => params.preview_mode === "recurring"
          ? previewInvoice({ amountDue: 3_000 })
          : previewInvoice({ amountDue: 500, prorationAmount: 500 }),
      },
    } as unknown as Stripe);

    const preview = await previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 3 });
    const tampered = `${preview.previewToken.slice(0, -1)}${preview.previewToken.endsWith("a") ? "b" : "a"}`;
    await assert.rejects(
      () => updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: tampered }),
      /Seat update preview is invalid or expired/,
    );

    // Deterministic canonicalization teeth (task #125): base64url decoders tolerate
    // spellings that differ only in the unused low bits of the final sextet (or in
    // stray padding), so a tampered spelling can decode to the exact signed bytes.
    // The verifier must bind the exact encoded text, not just the decoded bytes.
    const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const dotIndex = preview.previewToken.lastIndexOf(".");
    const payload = preview.previewToken.slice(0, dotIndex);
    const signature = preview.previewToken.slice(dotIndex + 1);
    // A 32-byte HMAC leaves 2 unused low bits in the final base64url sextet; flipping
    // one always yields a different spelling of the same signature bytes (this is the
    // `Y`→`a` case that made the hosted shard intermittently green on 2026-08-08).
    const sigVariant = `${signature.slice(0, -1)}${B64URL_ALPHABET[B64URL_ALPHABET.indexOf(signature.at(-1)!) ^ 0b10]}`;
    assert.notEqual(sigVariant, signature);
    await assert.rejects(
      () => updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: `${payload}.${sigVariant}` }),
      /Seat update preview is invalid or expired/,
    );
    // Non-canonical payload spellings must fail closed too: stray padding...
    await assert.rejects(
      () => updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: `${payload}=.${signature}` }),
      /Seat update preview is invalid or expired/,
    );
    // ...and, when the payload's final sextet has unused low bits, an equivalent
    // re-spelling of the same payload bytes.
    const payloadUnusedBits = [0, 4, 2][Buffer.from(payload, "base64url").length % 3]!;
    if (payloadUnusedBits > 0) {
      const payloadVariant = `${payload.slice(0, -1)}${B64URL_ALPHABET[B64URL_ALPHABET.indexOf(payload.at(-1)!) ^ 0b10]}`;
      assert.notEqual(payloadVariant, payload);
      await assert.rejects(
        () => updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: `${payloadVariant}.${signature}` }),
        /Seat update preview is invalid or expired/,
      );
    }

    __setBillingPreviewClockForTests(() => previewNowMs + 5 * 60 * 1000 + 1);
    await assert.rejects(
      () => updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: preview.previewToken }),
      /Seat update preview is invalid or expired/,
    );

    __setBillingPreviewClockForTests(() => previewNowMs);
    stripeQuantity = 3;
    await assert.rejects(
      () => updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: preview.previewToken }),
      /Seat update changed after preview; review the latest price before confirming/,
    );
    assert.equal(updateCalls, 0);
  } finally {
    restoreEnv(env);
  }
});

test("seat update confirm rejects an existing pending update before any Stripe mutation", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-promo-pending-owner");
    const server = await createServer("Pack Promo Pending", `pack-promo-pending-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_promo_pending",
      packQuantity: 2,
    });
    let pendingUpdate = false;
    let updateCalls = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_promo_pending",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_promo_pending",
          packQuantity: 2,
          itemQuantity: 2,
          pendingUpdate,
        }),
        update: async () => {
          updateCalls += 1;
          return stripeSub({
            id: "sub_pack_promo_pending",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            packQuantity: 3,
          });
        },
      },
      invoices: {
        createPreview: async (params: Record<string, unknown>) => params.preview_mode === "recurring"
          ? previewInvoice({ amountDue: 3_000 })
          : previewInvoice({ amountDue: 500, prorationAmount: 500 }),
      },
    } as unknown as Stripe);

    const preview = await previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 3 });
    pendingUpdate = true;
    await assert.rejects(
      () => updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: preview.previewToken }),
      /A seat update is already pending Stripe payment confirmation/,
    );
    assert.equal(updateCalls, 0);
  } finally {
    restoreEnv(env);
  }
});

test("concurrent duplicate seat update confirms share one Stripe idempotency key", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-promo-concurrent-owner");
    const server = await createServer("Pack Promo Concurrent", `pack-promo-concurrent-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_promo_concurrent",
      packQuantity: 2,
    });
    const responsesByIdempotencyKey = new Map<string, Stripe.Subscription>();
    const updateIdempotencyKeys: string[] = [];
    let physicalStripeMutations = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_promo_concurrent",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_promo_concurrent",
          packQuantity: 2,
          itemQuantity: 2,
        }),
        update: async (_id: string, _params: Record<string, unknown>, options?: Stripe.RequestOptions) => {
          const idempotencyKey = options?.idempotencyKey;
          assert.ok(idempotencyKey, "preview confirm must send a Stripe idempotency key");
          updateIdempotencyKeys.push(idempotencyKey);
          let response = responsesByIdempotencyKey.get(idempotencyKey);
          if (!response) {
            physicalStripeMutations += 1;
            response = stripeSub({
              id: "sub_pack_promo_concurrent",
              serverId: server.id,
              userId: owner.id,
              status: "active",
              packQuantity: 2,
              itemQuantity: 2,
              pendingUpdate: true,
            });
            responsesByIdempotencyKey.set(idempotencyKey, response);
          }
          return response;
        },
      },
      invoices: {
        createPreview: async (params: Record<string, unknown>) => params.preview_mode === "recurring"
          ? previewInvoice({ amountDue: 3_000 })
          : previewInvoice({ amountDue: 500, prorationAmount: 500 }),
      },
    } as unknown as Stripe);

    const preview = await previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 3 });
    const [first, second] = await Promise.all([
      updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: preview.previewToken }),
      updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: preview.previewToken }),
    ]);

    assert.equal(first.status, "pending_payment");
    assert.equal(second.status, "pending_payment");
    assert.equal(updateIdempotencyKeys.length, 2);
    assert.equal(updateIdempotencyKeys[0], updateIdempotencyKeys[1]);
    assert.equal(updateIdempotencyKeys[0]?.includes(preview.previewToken), false);
    assert.equal(physicalStripeMutations, 1);
  } finally {
    restoreEnv(env);
  }
});

test("one Stripe idempotency key per intended seat change, whatever preview confirms it", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  let previewNowMs = 1_700_100_000_000;
  __setBillingPreviewClockForTests(() => previewNowMs);
  try {
    const owner = await seedUser("pack-change-key-owner");
    const server = await createServer("Pack Change Key", `pack-change-key-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_pack_change_key", packQuantity: 2 });
    const updateOptions: Array<Stripe.RequestOptions | undefined> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({ id: "sub_pack_change_key", serverId: server.id, userId: owner.id, status: "active", packQuantity: 2, itemQuantity: 2 }),
        update: async (_id: string, _params: Record<string, unknown>, options?: Stripe.RequestOptions) => {
          updateOptions.push(options);
          // Held: nothing changes, so each confirm below starts from the same two seats.
          return stripeSub({ id: "sub_pack_change_key", serverId: server.id, userId: owner.id, status: "active", packQuantity: 2, itemQuantity: 2, pendingUpdate: true });
        },
      },
      invoices: {
        createPreview: async (params: Record<string, unknown>) => params.preview_mode === "recurring"
          ? previewInvoice({ amountDue: 3_000 })
          : previewInvoice({ amountDue: 500, prorationAmount: 500 }),
      },
    } as unknown as Stripe);

    const first = await previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 3 });
    await updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: first.previewToken });
    // The owner retries from the dialog: a new preview, a new token, the same change.
    previewNowMs += 30_000;
    const retry = await previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 3 });
    assert.notEqual(retry.previewToken, first.previewToken);
    await updateProPackQuantity(server.id, owner.id, { seatQuantity: 3, previewToken: retry.previewToken });
    const other = await previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 4 });
    await updateProPackQuantity(server.id, owner.id, { seatQuantity: 4, previewToken: other.previewToken });

    assert.equal(updateOptions.length, 3);
    const [firstKey, retryKey, otherKey] = updateOptions.map((options) => options?.idempotencyKey);
    assert.ok(firstKey);
    assert.equal(retryKey, firstKey, "the same change sends the same key, so Stripe collapses the retry");
    assert.notEqual(otherKey, firstKey, "a different requested quantity is a different change");
    for (const options of updateOptions) {
      assert.equal(options?.timeout, 15_000, "the invoicing update waits up to 15 s");
      assert.equal(options?.maxNetworkRetries, 0);
    }
  } finally {
    restoreEnv(env);
  }
});

function stripeConnectionError(): Error {
  return Object.assign(new Error("Request aborted due to timeout being reached (15000ms)"), { type: "StripeConnectionError" });
}

test("a seat increase that times out after Stripe applied it answers updated and syncs the projection", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-timeout-applied-owner");
    const server = await createServer("Pack Timeout Applied", `pack-timeout-applied-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_pack_timeout_applied", packQuantity: 7 });
    let applied = false;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_timeout_applied",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_sub_pack_timeout_applied",
          packQuantity: applied ? 8 : 7,
          itemQuantity: applied ? 8 : 7,
        }),
        update: async () => {
          applied = true;
          throw stripeConnectionError();
        },
      },
    } as unknown as Stripe);

    const { result, events } = await captureBillingTrace(() => updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }));
    assert.equal(result.status, "updated");
    assert.equal(result.requestedPackQuantity, 8);
    assert.equal(traceEvent(events, "billing.seat_update.unknown").attrs?.reason, "timeout");
    assert.equal(traceEvent(events, "billing.seat_update.reread").attrs?.outcome, "applied");
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 8);
  } finally {
    restoreEnv(env);
  }
});

test("a seat increase Stripe has not settled answers processing and refuses another seat change until it does", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-timeout-unknown-owner");
    const server = await createServer("Pack Timeout Unknown", `pack-timeout-unknown-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_pack_timeout_unknown", packQuantity: 7 });
    let updateCalls = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({ id: "sub_pack_timeout_unknown", serverId: server.id, userId: owner.id, status: "active", packQuantity: 7, itemQuantity: 7 }),
        update: async () => {
          updateCalls += 1;
          throw stripeConnectionError();
        },
      },
    } as unknown as Stripe);
    fakeRedisState.enabled = true;

    const { result, events } = await captureBillingTrace(() => updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }));
    assert.equal(result.status, "processing");
    assert.equal(traceEvent(events, "billing.seat_update.reread").attrs?.outcome, "processing");
    assert.equal(fakeRedisState.ttlSeconds.get(`billing:seat-change-unsettled:${server.id}`), 120);

    await assert.rejects(
      updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }),
      (err: unknown) => err instanceof RefusalError && err.status === 409 && err.refusal.code === "seat_change_processing",
    );
    assert.equal(updateCalls, 1, "the refused retry never reaches Stripe");
  } finally {
    fakeRedisState.enabled = false;
    fakeRedisState.ttlSeconds.clear();
    restoreEnv(env);
  }
});

test("a seat increase whose key Stripe holds for another request answers the held payment, and a failed re-read answers processing", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-idempotency-owner");
    const server = await createServer("Pack Idempotency", `pack-idempotency-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_pack_idempotency", packQuantity: 2 });
    let retrieves = 0;
    let rereadFails = false;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          retrieves += 1;
          if (rereadFails && retrieves % 2 === 0) throw stripeConnectionError();
          return stripeSub({ id: "sub_pack_idempotency", serverId: server.id, userId: owner.id, status: "active", packQuantity: 2, itemQuantity: 2, pendingUpdate: retrieves % 2 === 0 });
        },
        update: async () => {
          throw Object.assign(new Error("Keys for idempotent requests can only be used with the same parameters"), { type: "StripeIdempotencyError" });
        },
      },
    } as unknown as Stripe);

    const { result, events } = await captureBillingTrace(() => updateProPackQuantity(server.id, owner.id, { seatQuantity: 3 }));
    assert.equal(result.status, "pending_payment");
    assert.equal(traceEvent(events, "billing.seat_update.unknown").attrs?.reason, "key_reused");
    assert.equal(traceEvent(events, "billing.seat_update.reread").attrs?.outcome, "pending_payment");

    rereadFails = true;
    const failed = await captureBillingTrace(() => updateProPackQuantity(server.id, owner.id, { seatQuantity: 3 }));
    assert.equal(failed.result.status, "processing");
    assert.equal(traceEvent(failed.events, "billing.seat_update.reread").attrs?.outcome, "reread_failed");
  } finally {
    restoreEnv(env);
  }
});

function replayedFromStripe<T extends object>(resource: T): T {
  return Object.defineProperty(resource, "lastResponse", { value: { headers: { "idempotent-replayed": "true" } }, enumerable: false });
}

function stripeApiError(replayed: boolean): Error {
  return Object.assign(new Error("An unknown error occurred"), {
    type: "StripeAPIError",
    statusCode: 500,
    headers: replayed ? { "idempotent-replayed": "true" } : {},
  });
}

const alreadySubmitted = (err: unknown) => err instanceof RefusalError
  && err.status === 409
  && err.refusal.code === "seat_change_already_submitted"
  && /contact support/.test(err.refusal.error)
  && !/charg/i.test(err.refusal.error);

/** A Stripe subscription that stays at seven seats, with no pending update, whatever is sent. */
function unchangedSevenSeats(id: string, serverId: string, userId: string, update: () => Promise<unknown>) {
  let updateCalls = 0;
  __setStripeForTests({
    subscriptions: {
      retrieve: async () => stripeSub({ id, serverId, userId, status: "active", packQuantity: 7, itemQuantity: 7 }),
      update: async () => {
        updateCalls += 1;
        return update();
      },
    },
  } as unknown as Stripe);
  return { updateCalls: () => updateCalls };
}

test("a replayed answer for a seat change Stripe never applied refuses with already-submitted, not pending_webhook", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-replayed-owner");
    const server = await createServer("Pack Replayed", `pack-replayed-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_pack_replayed", packQuantity: 7 });
    // The stored 200 from the first 7→8, which a later 8→7 undid.
    unchangedSevenSeats("sub_pack_replayed", server.id, owner.id, async () => replayedFromStripe(
      stripeSub({ id: "sub_pack_replayed", serverId: server.id, userId: owner.id, status: "active", packQuantity: 8, itemQuantity: 8 }),
    ));

    const { result, events } = await captureBillingTrace(() => updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }).catch((err: unknown) => err));
    assert.ok(alreadySubmitted(result), String(result));
    assert.equal(traceEvent(events, "billing.seat_update.unknown").attrs?.reason, "replayed");
    assert.equal(traceEvent(events, "billing.seat_update.reread").attrs?.outcome, "already_submitted");
  } finally {
    restoreEnv(env);
  }
});

test("a seat change whose key was used with other parameters refuses with already-submitted when Stripe shows no change", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-key-reused-owner");
    const server = await createServer("Pack Key Reused", `pack-key-reused-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_pack_key_reused", packQuantity: 7 });
    unchangedSevenSeats("sub_pack_key_reused", server.id, owner.id, async () => {
      throw Object.assign(new Error("Keys for idempotent requests can only be used with the same parameters"), { type: "StripeIdempotencyError", statusCode: 400 });
    });
    fakeRedisState.enabled = true;

    await assert.rejects(updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }), alreadySubmitted);
    assert.equal(fakeRedisState.ttlSeconds.has(`billing:seat-change-unsettled:${server.id}`), false, "a settled refusal sets no processing marker");
  } finally {
    fakeRedisState.enabled = false;
    fakeRedisState.ttlSeconds.clear();
    restoreEnv(env);
  }
});

test("a seat change whose key Stripe is still running answers processing", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-key-in-use-owner");
    const server = await createServer("Pack Key In Use", `pack-key-in-use-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_pack_key_in_use", packQuantity: 7 });
    unchangedSevenSeats("sub_pack_key_in_use", server.id, owner.id, async () => {
      throw Object.assign(new Error("There is currently another in-progress request using this idempotency key"), {
        type: "StripeInvalidRequestError",
        statusCode: 409,
        code: "idempotency_key_in_use",
      });
    });

    const { result, events } = await captureBillingTrace(() => updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }));
    assert.equal(result.status, "processing");
    assert.equal(traceEvent(events, "billing.seat_update.unknown").attrs?.reason, "key_in_use");
  } finally {
    restoreEnv(env);
  }
});

test("a Stripe 5xx is re-read like a timeout: processing first, and the stored 5xx on a later retry refuses with already-submitted", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-5xx-owner");
    const server = await createServer("Pack 5xx", `pack-5xx-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_pack_5xx", packQuantity: 7 });
    let replayed = false;
    const stripe = unchangedSevenSeats("sub_pack_5xx", server.id, owner.id, async () => {
      const error = stripeApiError(replayed);
      replayed = true;
      throw error;
    });
    fakeRedisState.enabled = true;

    const first = await captureBillingTrace(() => updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }));
    assert.equal(first.result.status, "processing", "Stripe calls a 500's outcome indeterminate: never a plain failure");
    assert.equal(traceEvent(first.events, "billing.seat_update.unknown").attrs?.reason, "server_error");
    assert.equal(fakeRedisState.ttlSeconds.get(`billing:seat-change-unsettled:${server.id}`), 120);

    fakeRedisState.ttlSeconds.clear(); // the marker expired
    await assert.rejects(updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }), alreadySubmitted);
    assert.equal(stripe.updateCalls(), 2);
  } finally {
    fakeRedisState.enabled = false;
    fakeRedisState.ttlSeconds.clear();
    restoreEnv(env);
  }
});

test("the seat-change key counts from Stripe's item quantity, not our row, and the preview refuses while a change is unsettled", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-key-source-owner");
    const server = await createServer("Pack Key Source", `pack-key-source-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_pack_key_source", packQuantity: 7 });
    let stripeQuantity = 6;
    const keys: Array<string | undefined> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({ id: "sub_pack_key_source", serverId: server.id, userId: owner.id, status: "active", packQuantity: 7, itemQuantity: stripeQuantity }),
        update: async (_id: string, _params: unknown, options?: { idempotencyKey?: string }) => {
          keys.push(options?.idempotencyKey);
          return stripeSub({ id: "sub_pack_key_source", serverId: server.id, userId: owner.id, status: "active", packQuantity: 7, itemQuantity: stripeQuantity, pendingUpdate: true });
        },
      },
      invoices: { list: async () => ({ data: [] }) },
    } as unknown as Stripe);

    await updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }).catch(() => undefined);
    stripeQuantity = 7;
    await updateProPackQuantity(server.id, owner.id, { seatQuantity: 8 }).catch(() => undefined);
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1], "our row says 7 both times; Stripe's 6 and 7 are different changes");

    fakeRedisState.enabled = true;
    fakeRedisState.ttlSeconds.set(`billing:seat-change-unsettled:${server.id}`, 120);
    await assert.rejects(
      previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 9 }),
      (err: unknown) => err instanceof RefusalError && err.refusal.code === "seat_change_processing" && /two minutes/.test(err.refusal.error),
    );
  } finally {
    fakeRedisState.enabled = false;
    fakeRedisState.ttlSeconds.clear();
    restoreEnv(env);
  }
});

test("reducing existing Pro pack quantity down to occupied usage floor updates Stripe quantity without payment confirmation", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-reduce-owner");
    const server = await createServer("Pack Reduce", `pack-reduce-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_reduce",
      packQuantity: 6,
    });
    for (let i = 0; i < 30; i += 1) {
      await createAgent(server.id, `reduce-a${i}`, {
        creatorType: "user",
        creatorId: owner.id,
      });
    }
    const updateCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_reduce",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_reduce",
          packQuantity: 6,
          itemQuantity: 6,
        }),
        update: async (id: string, params: Record<string, unknown>) => {
          updateCalls.push({ id, params });
          return stripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_reduce",
            packQuantity: 4,
            itemQuantity: 4,
          });
        },
      },
    } as unknown as Stripe);

    const result = await updateProPackQuantity(server.id, owner.id, { packQuantity: 4 });
    assert.equal(result.status, "updated");
    // No cancellation was scheduled: nothing withdrawn.
    assert.equal(result.cancellationWithdrawn, undefined);
    assert.equal(result.effectiveAt, "current");
    assert.equal(updateCalls.length, 1);
    assert.equal(updateCalls[0]?.id, "sub_pack_reduce");
    assert.deepEqual(updateCalls[0]?.params.items, [{ id: "si_pro_seat", quantity: 4 }]);
    assert.equal(updateCalls[0]?.params.payment_behavior, undefined);
    assert.equal(updateCalls[0]?.params.proration_behavior, "create_prorations");
    assert.equal((updateCalls[0]?.params.metadata as Record<string, string>).proPackQuantity, "4");

    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 4);
    assert.equal(entitlement.capacity.maxUniversalSeats, 4);
  } finally {
    restoreEnv(env);
  }
});

test("reducing existing Pro pack quantity below occupied usage is rejected before Stripe mutation", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-reduce-floor-owner");
    const server = await createServer("Pack Reduce Floor", `pack-reduce-floor-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_reduce_floor",
      packQuantity: 3,
    });
    for (let i = 0; i < 15; i += 1) {
      await createAgent(server.id, `floor-a${i}`, {
        creatorType: "user",
        creatorId: owner.id,
      });
    }

    let retrieveCalls = 0;
    let updateCalls = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          retrieveCalls += 1;
          return stripeSub({
            id: "sub_pack_reduce_floor",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_reduce_floor",
            packQuantity: 3,
            itemQuantity: 3,
          });
        },
        update: async () => {
          updateCalls += 1;
          return stripeSub({
            id: "sub_pack_reduce_floor",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_reduce_floor",
            packQuantity: 1,
            itemQuantity: 1,
          });
        },
      },
    } as unknown as Stripe);

    await assert.rejects(
      () => updateProPackQuantity(server.id, owner.id, { packQuantity: 1 }),
      (err: unknown) => err instanceof RefusalError && err.refusal.code === "seat_quantity_below_usage"
        && err.refusal.error === "This server uses 3 seats now, so choose at least 3.",
    );
    assert.equal(retrieveCalls, 0);
    assert.equal(updateCalls, 0);

    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 3);
    assert.equal(entitlement.capacity.maxUniversalSeats, 3);
  } finally {
    restoreEnv(env);
  }
});

test("annual Pro pack quantity update preserves annual Stripe price and projected interval", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-annual-owner");
    const server = await createServer("Pack Annual", `pack-annual-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_annual",
      packQuantity: 1,
      billingInterval: "annual",
    });
    const updateCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_annual",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_annual",
          packQuantity: 1,
          itemQuantity: 1,
          billingInterval: "annual",
        }),
        update: async (id: string, params: Record<string, unknown>) => {
          updateCalls.push({ id, params });
          return stripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_annual",
            packQuantity: 2,
            itemQuantity: 2,
            billingInterval: "annual",
          });
        },
      },
    } as unknown as Stripe);

    const result = await updateProPackQuantity(server.id, owner.id, { packQuantity: 2 });
    assert.equal(result.status, "pending_webhook");
    assert.deepEqual(updateCalls[0]?.params.items, [{ id: "si_pro_seat", quantity: 2 }]);
    assert.equal((updateCalls[0]?.params.metadata as Record<string, string>).billingInterval, "annual");

    await handleWebhookEvent(makeEvent("evt_pack_annual", "customer.subscription.updated", stripeSub({
      id: "sub_pack_annual",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_pack_annual",
      packQuantity: 2,
      itemQuantity: 2,
      billingInterval: "annual",
    })));
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.billingInterval, "annual");
    assert.equal(sub.proPackQuantity, 2);
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.billingInterval, "annual");
    assert.equal(entitlement.proPackQuantity, 2);
  } finally {
    restoreEnv(env);
  }
});

test("pack quantity update reactivates cancel-scheduled subscription while adding seats", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-cancel-scheduled-owner");
    const server = await createServer("Pack Cancel Scheduled", `pack-cancel-scheduled-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_cancel_scheduled",
      packQuantity: 2,
      billingInterval: "annual",
      cancelAtPeriodEnd: true,
    });
    const updateCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_cancel_scheduled",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_cancel_scheduled",
          packQuantity: 2,
          itemQuantity: 2,
          billingInterval: "annual",
          cancelAtPeriodEnd: true,
        }),
        update: async (id: string, params: Record<string, unknown>) => {
          updateCalls.push({ id, params });
          const hasQuantityUpdate = params.items != null;
          return stripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_cancel_scheduled",
            packQuantity: hasQuantityUpdate ? 3 : 2,
            itemQuantity: hasQuantityUpdate ? 3 : 2,
            billingInterval: "annual",
            cancelAtPeriodEnd: false,
          });
        },
      },
    } as unknown as Stripe);

    const result = await updateProPackQuantity(server.id, owner.id, { packQuantity: 3 });
    assert.equal(result.status, "pending_webhook");
    // The route records billing_cancellation_withdrawn as well as the seat change.
    assert.deepEqual(result.cancellationWithdrawn, { billingInterval: "annual" });
    assert.equal(updateCalls.length, 2);
    assert.equal(updateCalls[0]?.params.cancel_at_period_end, false);
    assert.equal(updateCalls[0]?.params.payment_behavior, undefined);
    assert.equal(updateCalls[0]?.params.items, undefined);
    assert.deepEqual(updateCalls[1]?.params.items, [{ id: "si_pro_seat", quantity: 3 }]);
    assert.equal(updateCalls[1]?.params.payment_behavior, "pending_if_incomplete");
    assert.equal(updateCalls[1]?.params.proration_behavior, "always_invoice");
    assert.equal(updateCalls[1]?.params.cancel_at_period_end, undefined);
    assert.equal((updateCalls[1]?.params.metadata as Record<string, string>).proPackQuantity, "3");

    await handleWebhookEvent(makeEvent("evt_pack_cancel_reactivated", "customer.subscription.updated", stripeSub({
      id: "sub_pack_cancel_scheduled",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_pack_cancel_scheduled",
      packQuantity: 3,
      itemQuantity: 3,
      billingInterval: "annual",
      cancelAtPeriodEnd: false,
    })));
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.cancelAtPeriodEnd, false);
    assert.equal(sub.proPackQuantity, 3);
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 3);
  } finally {
    restoreEnv(env);
  }
});

test("seat quantity update reactivates cancel-scheduled subscription before paid seat increase", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("seat-cancel-scheduled-owner");
    const server = await createServer("Seat Cancel Scheduled", `seat-cancel-scheduled-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_seat_cancel_scheduled",
      packQuantity: 6,
      billingInterval: "monthly",
      cancelAtPeriodEnd: true,
    });
    const updateCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => proSeatStripeSub({
          id: "sub_seat_cancel_scheduled",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_seat_cancel_scheduled",
          seatQuantity: 6,
          itemQuantity: 6,
          billingInterval: "monthly",
          cancelAtPeriodEnd: true,
        }),
        update: async (id: string, params: Record<string, unknown>) => {
          updateCalls.push({ id, params });
          const hasQuantityUpdate = params.items != null;
          return proSeatStripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_seat_cancel_scheduled",
            seatQuantity: hasQuantityUpdate ? 7 : 6,
            itemQuantity: hasQuantityUpdate ? 7 : 6,
            billingInterval: "monthly",
            cancelAtPeriodEnd: false,
            requestedHumans: hasQuantityUpdate ? 7 : 6,
            requestedAgents: 0,
          });
        },
      },
    } as unknown as Stripe);

    const result = await updateProPackQuantity(server.id, owner.id, {
      humanSeatQuantity: 7,
      agentSeatQuantity: 0,
    });
    assert.equal(result.status, "pending_webhook");
    assert.equal(updateCalls.length, 2);
    assert.equal(updateCalls[0]?.params.cancel_at_period_end, false);
    assert.equal(updateCalls[0]?.params.payment_behavior, undefined);
    assert.equal(updateCalls[0]?.params.items, undefined);
    assert.deepEqual(updateCalls[1]?.params.items, [{ id: "si_pro_seat", quantity: 7 }]);
    assert.equal(updateCalls[1]?.params.payment_behavior, "pending_if_incomplete");
    assert.equal(updateCalls[1]?.params.proration_behavior, "always_invoice");
    assert.equal(updateCalls[1]?.params.cancel_at_period_end, undefined);
    const metadata = updateCalls[1]?.params.metadata as Record<string, string>;
    assert.equal(metadata.pricingContract, "raft-pro-seat-v1");
    assert.equal(metadata.seatQuantity, "7");
    assert.equal(metadata.humanSeatQuantity, "7");
    assert.equal(metadata.requestedAgentSeats, "0");

    const beforeWebhook = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(beforeWebhook.proPackQuantity, 6);
    assert.equal(beforeWebhook.capacity.maxUniversalSeats, 6);

    await handleWebhookEvent(makeEvent("evt_seat_cancel_reactivated", "customer.subscription.updated", proSeatStripeSub({
      id: "sub_seat_cancel_scheduled",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_seat_cancel_scheduled",
      seatQuantity: 7,
      itemQuantity: 7,
      billingInterval: "monthly",
      cancelAtPeriodEnd: false,
    })));
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.cancelAtPeriodEnd, false);
    assert.equal(sub.proPackQuantity, 7);
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 7);
    assert.equal(entitlement.capacity.maxUniversalSeats, 7);
  } finally {
    restoreEnv(env);
  }
});

test("unchanged pack quantity reactivates cancel-scheduled subscription", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-reactivate-owner");
    const server = await createServer("Pack Reactivate", `pack-reactivate-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_reactivate",
      packQuantity: 2,
      cancelAtPeriodEnd: true,
    });
    const updateCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_reactivate",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_reactivate",
          packQuantity: 2,
          itemQuantity: 2,
          cancelAtPeriodEnd: true,
        }),
        update: async (id: string, params: Record<string, unknown>) => {
          updateCalls.push({ id, params });
          return stripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_reactivate",
            packQuantity: 2,
            itemQuantity: 2,
            cancelAtPeriodEnd: false,
          });
        },
      },
    } as unknown as Stripe);

    const result = await updateProPackQuantity(server.id, owner.id, { packQuantity: 2 });
    assert.equal(result.status, "reactivated");
    assert.ok(result.cancellationWithdrawn);
    assert.equal(updateCalls.length, 1);
    assert.equal(updateCalls[0]?.params.cancel_at_period_end, false);
    assert.equal(typeof (updateCalls[0]?.params.metadata as Record<string, string>).reactivatedAt, "string");
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.cancelAtPeriodEnd, false);
    assert.equal(sub.proPackQuantity, 2);
  } finally {
    restoreEnv(env);
  }
});

test("same Stripe customer can reactivate one server without changing another server subscription", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-cross-server-owner");
    const serverA = await createServer("Pack Cross Server A", `pack-cross-server-a-${randomUUID()}`, owner.id);
    const serverB = await createServer("Pack Cross Server B", `pack-cross-server-b-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: serverA.id,
      userId: owner.id,
      subscriptionId: "sub_pack_cross_a",
      customerId: "cus_shared_pack_cross",
      packQuantity: 1,
      cancelAtPeriodEnd: true,
    });
    await seedLocalProSubscription({
      serverId: serverB.id,
      userId: owner.id,
      subscriptionId: "sub_pack_cross_b",
      customerId: "cus_shared_pack_cross",
      packQuantity: 2,
      cancelAtPeriodEnd: false,
    });
    const updateCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async (id: string) => {
          if (id === "sub_pack_cross_a") {
            return stripeSub({
              id,
              serverId: serverA.id,
              userId: owner.id,
              status: "active",
              customer: "cus_shared_pack_cross",
              packQuantity: 1,
              itemQuantity: 1,
              cancelAtPeriodEnd: true,
            });
          }
          return stripeSub({
            id,
            serverId: serverB.id,
            userId: owner.id,
            status: "active",
            customer: "cus_shared_pack_cross",
            packQuantity: 2,
            itemQuantity: 2,
            cancelAtPeriodEnd: false,
          });
        },
        update: async (id: string, params: Record<string, unknown>) => {
          updateCalls.push({ id, params });
          assert.equal(id, "sub_pack_cross_a");
          return stripeSub({
            id,
            serverId: serverA.id,
            userId: owner.id,
            status: "active",
            customer: "cus_shared_pack_cross",
            packQuantity: 1,
            itemQuantity: 1,
            cancelAtPeriodEnd: false,
          });
        },
      },
    } as unknown as Stripe);

    const result = await updateProPackQuantity(serverA.id, owner.id, { packQuantity: 1 });
    assert.equal(result.status, "reactivated");
    assert.deepEqual(updateCalls.map((call) => call.id), ["sub_pack_cross_a"]);
    const [subA] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, serverA.id));
    const [subB] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, serverB.id));
    assert.equal(subA.cancelAtPeriodEnd, false);
    assert.equal(subA.proPackQuantity, 1);
    assert.equal(subB.cancelAtPeriodEnd, false);
    assert.equal(subB.proPackQuantity, 2);
    assert.equal(subB.stripeSubscriptionId, "sub_pack_cross_b");
  } finally {
    restoreEnv(env);
  }
});

test("pending payment pack increase does not grant additional entitlement", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-pending-owner");
    const server = await createServer("Pack Pending", `pack-pending-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_pending",
      packQuantity: 1,
    });
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_pending",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_pending",
          packQuantity: 1,
          itemQuantity: 1,
        }),
        update: async (id: string) => stripeSub({
          id,
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_pending",
          packQuantity: 1,
          itemQuantity: 1,
          pendingUpdate: true,
        }),
      },
    } as unknown as Stripe);

    const result = await updateProPackQuantity(server.id, owner.id, { packQuantity: 2 });
    assert.equal(result.status, "pending_payment");
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 1);
    assert.equal(entitlement.capacity.maxUniversalSeats, 1);
  } finally {
    restoreEnv(env);
  }
});

test("fewer seats, or a held seat payment, while a cancellation is scheduled still withdraws it (billing_cancellation_withdrawn)", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-withdraw-owner");
    for (const { name, from, to, held, status } of [
      { name: "fewer", from: 3, to: 2, held: false, status: "updated" },
      { name: "held", from: 1, to: 2, held: true, status: "pending_payment" },
    ] as const) {
      const server = await createServer(`Pack Withdraw ${name}`, `pack-withdraw-${name}-${randomUUID()}`, owner.id);
      const subscriptionId = `sub_pack_withdraw_${name}`;
      await seedLocalProSubscription({
        serverId: server.id,
        userId: owner.id,
        subscriptionId,
        packQuantity: from,
        billingInterval: "annual",
        cancelAtPeriodEnd: true,
      });
      const sub = (overrides: { itemQuantity: number; cancelAtPeriodEnd: boolean; pendingUpdate?: boolean }) => stripeSub({
        id: subscriptionId,
        serverId: server.id,
        userId: owner.id,
        status: "active",
        customer: `cus_pack_withdraw_${name}`,
        packQuantity: from,
        billingInterval: "annual",
        ...overrides,
      });
      __setStripeForTests({
        subscriptions: {
          retrieve: async () => sub({ itemQuantity: from, cancelAtPeriodEnd: true }),
          update: async (_id: string, params: Record<string, unknown>) => params.items == null
            ? sub({ itemQuantity: from, cancelAtPeriodEnd: false })
            : sub({ itemQuantity: held ? from : to, cancelAtPeriodEnd: false, pendingUpdate: held }),
        },
      } as unknown as Stripe);

      const result = await updateProPackQuantity(server.id, owner.id, { packQuantity: to });
      assert.equal(result.status, status, name);
      assert.deepEqual(result.cancellationWithdrawn, { billingInterval: "annual" }, name);
    }
  } finally {
    restoreEnv(env);
  }
});

test("a held seat payment answers the invoice's page and what it waits for", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-held-owner");
    const server = await createServer("Pack Held", `pack-held-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_held",
      packQuantity: 1,
    });
    const retrievedInvoices: Array<{ id: string; expand?: string[] }> = [];
    let paymentIntentStatus = "requires_action";
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_held",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_held",
          packQuantity: 1,
          itemQuantity: 1,
        }),
        update: async (id: string) => ({
          ...stripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_held",
            packQuantity: 1,
            itemQuantity: 1,
            pendingUpdate: true,
          }),
          latest_invoice: "in_held",
        }),
      },
      invoices: {
        retrieve: async (id: string, params?: { expand?: string[] }) => {
          retrievedInvoices.push({ id, expand: params?.expand });
          if (paymentIntentStatus === "lookup_fails") throw new Error("stripe down");
          return {
            id,
            hosted_invoice_url: "https://invoice.stripe.com/i/held",
            payments: { data: [
              // An earlier attempt that failed stays on the invoice; the open one is what it waits for.
              { status: "failed", payment: { type: "payment_intent", payment_intent: { status: "canceled" } } },
              { status: "open", payment: { type: "payment_intent", payment_intent: { status: paymentIntentStatus } } },
            ] },
          };
        },
      },
    } as unknown as Stripe);

    const authenticate = await updateProPackQuantity(server.id, owner.id, { packQuantity: 2 });
    assert.equal(authenticate.status, "pending_payment");
    assert.deepEqual(authenticate.heldPayment, { url: "https://invoice.stripe.com/i/held", action: "authenticate" });
    assert.deepEqual(retrievedInvoices[0], { id: "in_held", expand: ["payments.data.payment.payment_intent"] });

    paymentIntentStatus = "requires_payment_method";
    const declined = await updateProPackQuantity(server.id, owner.id, { packQuantity: 2 });
    assert.deepEqual(declined.heldPayment, { url: "https://invoice.stripe.com/i/held", action: "update_payment_method" });

    // The update is held either way: a failed lookup leaves the page out, not the answer.
    paymentIntentStatus = "lookup_fails";
    const unknown = await updateProPackQuantity(server.id, owner.id, { packQuantity: 2 });
    assert.equal(unknown.status, "pending_payment");
    assert.equal(unknown.heldPayment, undefined);
  } finally {
    restoreEnv(env);
  }
});

test("decreasing existing Pro pack quantity can reduce capacity without schedule mutation", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-decrease-owner");
    const server = await createServer("Pack Decrease", `pack-decrease-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_decrease",
      packQuantity: 3,
    });
    const updateCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_pack_decrease",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_pack_decrease",
          packQuantity: 3,
          itemQuantity: 3,
          schedule: "sched_pack_decrease",
        }),
        update: async (id: string, params: Record<string, unknown>) => {
          updateCalls.push({ id, params });
          return stripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_pack_decrease",
            packQuantity: 2,
            itemQuantity: 2,
            schedule: "sched_pack_decrease",
          });
        },
      },
    } as unknown as Stripe);

    const result = await updateProPackQuantity(server.id, owner.id, { packQuantity: 2 });
    assert.equal(result.status, "updated");
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0]?.params.items, [{ id: "si_pro_seat", quantity: 2 }]);
    assert.equal(updateCalls[0]?.params.payment_behavior, undefined);
    assert.equal(updateCalls[0]?.params.proration_behavior, "create_prorations");
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 2);
    assert.equal(entitlement.capacity.maxUniversalSeats, 2);
  } finally {
    restoreEnv(env);
  }
});

test("billing summary refresh reconciles missed subscription update webhook", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("summary-refresh-owner");
    const server = await createServer("Summary Refresh", `summary-refresh-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_summary_refresh",
      packQuantity: 1,
      billingInterval: "annual",
    });
    let retrieveCount = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          retrieveCount += 1;
          return stripeSub({
            id: "sub_summary_refresh",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_summary_refresh",
            packQuantity: 3,
            itemQuantity: 3,
            billingInterval: "annual",
          });
        },
      },
    } as unknown as Stripe);

    const { result: summary, events } = await captureBillingTrace(() => getBillingSummary(server.id));
    assert.ok(retrieveCount >= 1);
    assert.equal(summary.provisioned.proPackQuantity, 3);
    assert.equal(summary.price?.seatQuantity, 3);
    assert.equal(summary.capacity.maxUniversalSeats, 3);
    assert.equal(summary.subscription?.billingInterval, "annual");
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.billingInterval, "annual");
    assert.equal(entitlement.proPackQuantity, 3);
    assert.equal(traceEvent(events, "billing.summary.requested").attrs?.server_id, server.id);
    assert.equal(traceEvent(events, "billing.subscription_refresh.started").attrs?.server_id, server.id);
    const projectionTrace = traceEvent(events, "billing.subscription_projection.synced");
    assert.equal(projectionTrace.attrs?.seat_quantity, 3);
    assert.equal(projectionTrace.attrs?.billing_interval, "annual");
    assert.equal(traceEvent(events, "billing.summary.ready").attrs?.seat_quantity, 3);
  } finally {
    restoreEnv(env);
  }
});

test("agent capacity gate passively refreshes missed active subscription update webhook", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("passive-refresh-owner");
    const server = await createServer("Passive Refresh", `passive-refresh-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_passive_refresh",
      packQuantity: 2,
      billingInterval: "annual",
      cancelAtPeriodEnd: false,
    });
    await getDb().update(subscriptions).set({
      updatedAt: new Date("2026-06-01T00:00:00Z"),
    }).where(eq(subscriptions.serverId, server.id));

    let retrieveCount = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          retrieveCount += 1;
          return stripeSub({
            id: "sub_passive_refresh",
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_passive_refresh",
            packQuantity: 2,
            itemQuantity: 2,
            billingInterval: "annual",
            cancelAtPeriodEnd: true,
          });
        },
      },
    } as unknown as Stripe);

    await createAgent(server.id, "passive-refresh-agent", { runtime: "codex" });

    assert.equal(retrieveCount, 1);
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.cancelAtPeriodEnd, true);
    assert.equal(sub.status, "active");
    assert.equal(sub.currentPeriodEnd?.toISOString(), "2023-12-14T22:13:20.000Z");
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.plan, "pro");
    assert.equal(entitlement.proPackQuantity, 2);
  } finally {
    restoreEnv(env);
  }
});

async function seedStaleSubscription(label: string, input: {
  subscriptionId: string;
  status: "active" | "past_due";
  currentPeriodEnd: Date;
}) {
  const owner = await seedUser(`${label}-owner`);
  const server = await createServer(label, `${label}-${randomUUID()}`, owner.id);
  await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: input.subscriptionId, packQuantity: 2 });
  await getDb().update(subscriptions).set({
    status: input.status,
    currentPeriodEnd: input.currentPeriodEnd,
  }).where(eq(subscriptions.serverId, server.id));
  return { owner, server };
}

async function subscriptionAndPlan(serverId: string) {
  const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, serverId));
  const [server] = await getDb().select({ plan: servers.plan }).from(servers).where(eq(servers.id, serverId));
  return { status: sub.status, currentPeriodEnd: sub.currentPeriodEnd, plan: server.plan };
}

test("stale subscription sweep moves a past_due row Stripe canceled to canceled and Free", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const { owner, server } = await seedStaleSubscription("stale-canceled", {
      subscriptionId: "sub_stale_canceled",
      status: "past_due",
      currentPeriodEnd: new Date("2026-09-15T15:06:34Z"),
    });
    const retrieved: string[] = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async (id: string) => {
          retrieved.push(id);
          return stripeSub({ id, serverId: server.id, userId: owner.id, status: "canceled", packQuantity: 2, canceledAt: 1_788_000_000 });
        },
      },
    } as unknown as Stripe);

    const { result, events } = await captureBillingTrace(() => sweepStaleSubscriptions());

    assert.deepEqual(result, { checked: 1, changed: 1, failed: 0 });
    assert.deepEqual(retrieved, ["sub_stale_canceled"]);
    const after = await subscriptionAndPlan(server.id);
    assert.equal(after.status, "canceled");
    assert.equal(after.plan, "free");
    const row = traceEvent(events, "billing.stale_subscription_sweep.row");
    assert.equal(row.attrs?.server_id, server.id);
    assert.equal(row.attrs?.old_status, "past_due");
    assert.equal(row.attrs?.new_status, "canceled");
    assert.deepEqual(traceEvent(events, "billing.stale_subscription_sweep.completed").attrs, { checked: 1, changed: 1, failed: 0 });
  } finally {
    restoreEnv(env);
  }
});

test("stale subscription sweep keeps a renewed active row on Pro with Stripe's new period", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const now = new Date();
    const { owner, server } = await seedStaleSubscription("stale-renewed", {
      subscriptionId: "sub_stale_renewed",
      status: "active",
      currentPeriodEnd: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
    });
    const newPeriodEnd = Math.floor(now.getTime() / 1000) + 28 * 24 * 60 * 60;
    __setStripeForTests({
      subscriptions: {
        retrieve: async (id: string) => {
          const renewed = stripeSub({ id, serverId: server.id, userId: owner.id, status: "active", packQuantity: 2 });
          const [item] = renewed.items.data;
          Object.assign(item, { current_period_start: newPeriodEnd - 30 * 24 * 60 * 60, current_period_end: newPeriodEnd });
          return renewed;
        },
      },
    } as unknown as Stripe);

    const result = await sweepStaleSubscriptions(now);

    assert.deepEqual(result, { checked: 1, changed: 1, failed: 0 });
    const after = await subscriptionAndPlan(server.id);
    assert.equal(after.status, "active");
    assert.equal(after.plan, "pro");
    assert.equal(after.currentPeriodEnd?.toISOString(), new Date(newPeriodEnd * 1000).toISOString());
  } finally {
    restoreEnv(env);
  }
});

test("stale subscription sweep skips manual grants and periods that ended within the hour", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const now = new Date();
    const manual = await seedStaleSubscription("stale-manual", {
      subscriptionId: "manual-sub-stale-2026-10-22",
      status: "active",
      currentPeriodEnd: new Date("2026-09-01T00:00:00Z"),
    });
    const recent = await seedStaleSubscription("stale-recent", {
      subscriptionId: "sub_stale_recent",
      status: "active",
      currentPeriodEnd: new Date(now.getTime() - 30 * 60 * 1000),
    });
    let retrieveCount = 0;
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          retrieveCount += 1;
          throw new Error("no subscription should be read");
        },
      },
    } as unknown as Stripe);

    const result = await sweepStaleSubscriptions(now);

    assert.deepEqual(result, { checked: 0, changed: 0, failed: 0 });
    assert.equal(retrieveCount, 0);
    assert.equal((await subscriptionAndPlan(manual.server.id)).status, "active");
    assert.equal((await subscriptionAndPlan(recent.server.id)).plan, "pro");
  } finally {
    restoreEnv(env);
  }
});

test("stale subscription sweep carries on past a row Stripe fails to return", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const failing = await seedStaleSubscription("stale-failing", {
      subscriptionId: "sub_stale_failing",
      status: "past_due",
      currentPeriodEnd: new Date("2026-08-15T00:00:00Z"),
    });
    const canceled = await seedStaleSubscription("stale-after-failure", {
      subscriptionId: "sub_stale_after_failure",
      status: "past_due",
      currentPeriodEnd: new Date("2026-09-16T00:00:00Z"),
    });
    const retrieved: string[] = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async (id: string) => {
          retrieved.push(id);
          if (id === "sub_stale_failing") throw new Error("Stripe is unavailable");
          return stripeSub({ id, serverId: canceled.server.id, userId: canceled.owner.id, status: "canceled", packQuantity: 2 });
        },
      },
    } as unknown as Stripe);

    const result = await sweepStaleSubscriptions();

    assert.deepEqual(result, { checked: 2, changed: 1, failed: 1 });
    // Oldest period end first.
    assert.deepEqual(retrieved, ["sub_stale_failing", "sub_stale_after_failure"]);
    assert.equal((await subscriptionAndPlan(failing.server.id)).status, "past_due");
    const after = await subscriptionAndPlan(canceled.server.id);
    assert.equal(after.status, "canceled");
    assert.equal(after.plan, "free");
  } finally {
    restoreEnv(env);
  }
});

test("stale subscription sweep records why it skipped when Stripe is not configured", async () => {
  const env = snapshotEnv();
  try {
    delete process.env.STRIPE_BILLING_ENABLED;
    delete process.env.STRIPE_SECRET_KEY;
    const { result, events } = await captureBillingTrace(() => sweepStaleSubscriptions());
    assert.deepEqual(result, { checked: 0, changed: 0, failed: 0, skipped: "stripe_not_configured" });
    assert.equal(traceEvent(events, "billing.stale_subscription_sweep.skipped").attrs?.reason, "stripe_not_configured");
  } finally {
    restoreEnv(env);
  }
});

test("canceling Pro subscription schedules whole subscription cancellation at period end", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("cancel-pro-owner");
    const server = await createServer("Cancel Pro", `cancel-pro-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_cancel_pro",
      packQuantity: 2,
      billingInterval: "annual",
    });
    const updateCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
    __setStripeForTests({
      subscriptions: {
        retrieve: async (id: string) => stripeSub({
          id,
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_cancel_pro",
          packQuantity: 2,
          itemQuantity: 2,
          billingInterval: "annual",
        }),
        update: async (id: string, params: Record<string, unknown>) => {
          updateCalls.push({ id, params });
          return stripeSub({
            id,
            serverId: server.id,
            userId: owner.id,
            status: "active",
            customer: "cus_cancel_pro",
            packQuantity: 2,
            itemQuantity: 2,
            billingInterval: "annual",
            cancelAtPeriodEnd: true,
          });
        },
      },
    } as unknown as Stripe);

    const result = await cancelSubscriptionAtPeriodEnd(server.id, owner.id);
    assert.equal(result.status, "scheduled_period_end");
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0]?.params.cancel_at_period_end, true);
    assert.equal(typeof (updateCalls[0]?.params.metadata as Record<string, string>).cancelRequestedAt, "string");
    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.cancelAtPeriodEnd, true);
    assert.equal(sub.status, "active");
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 2);
  } finally {
    restoreEnv(env);
  }
});

test("Stripe Dashboard period-end cancellation webhook syncs subscription cancellation state", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("dashboard-cancel-owner");
    const server = await createServer("Dashboard Cancel Pro", `dashboard-cancel-pro-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_dashboard_cancel",
      packQuantity: 2,
      billingInterval: "annual",
      cancelAtPeriodEnd: false,
    });

    await handleWebhookEvent(makeEvent("evt_dashboard_cancel", "customer.subscription.updated", stripeSub({
      id: "sub_dashboard_cancel",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_dashboard_cancel",
      packQuantity: 2,
      itemQuantity: 2,
      billingInterval: "annual",
      cancelAtPeriodEnd: true,
    })));

    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_dashboard_cancel",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_dashboard_cancel",
          packQuantity: 2,
          itemQuantity: 2,
          billingInterval: "annual",
          cancelAtPeriodEnd: true,
        }),
      },
    } as unknown as Stripe);

    const summary = await getBillingSummary(server.id);
    assert.equal(summary.subscription?.cancelAtPeriodEnd, true);
    assert.equal(summary.subscription?.status, "active");
    assert.equal(summary.plan, "pro");
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.plan, "pro");
    assert.equal(entitlement.proPackQuantity, 2);
  } finally {
    restoreEnv(env);
  }
});

test("Stripe Portal cancellation scheduled by cancel_at syncs subscription cancellation state", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("portal-cancel-owner");
    const server = await createServer("Portal Cancel Pro", `portal-cancel-pro-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_portal_cancel",
      packQuantity: 1,
      billingInterval: "annual",
      cancelAtPeriodEnd: false,
    });

    const portalPeriodEnd = 1_812_384_000;
    await handleWebhookEvent(makeEvent("evt_portal_cancel", "customer.subscription.updated", stripeSub({
      id: "sub_portal_cancel",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_portal_cancel",
      packQuantity: 1,
      itemQuantity: 1,
      billingInterval: "annual",
      cancelAtPeriodEnd: false,
      cancelAt: portalPeriodEnd,
    })));

    __setStripeForTests({
      subscriptions: {
        retrieve: async () => stripeSub({
          id: "sub_portal_cancel",
          serverId: server.id,
          userId: owner.id,
          status: "active",
          customer: "cus_portal_cancel",
          packQuantity: 1,
          itemQuantity: 1,
          billingInterval: "annual",
          cancelAtPeriodEnd: false,
          cancelAt: portalPeriodEnd,
        }),
      },
    } as unknown as Stripe);

    const summary = await getBillingSummary(server.id);
    assert.equal(summary.subscription?.cancelAtPeriodEnd, true);
    assert.equal(summary.subscription?.status, "active");
    assert.equal(summary.plan, "pro");
  } finally {
    restoreEnv(env);
  }
});

test("webhook projection trusts Stripe item quantity over stale higher metadata", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("pack-stale-metadata-owner");
    const server = await createServer("Pack Stale Metadata", `pack-stale-metadata-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({
      serverId: server.id,
      userId: owner.id,
      subscriptionId: "sub_pack_stale_metadata",
      packQuantity: 3,
    });

    await handleWebhookEvent(makeEvent("evt_pack_stale_metadata", "customer.subscription.updated", stripeSub({
      id: "sub_pack_stale_metadata",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_pack_stale_metadata",
      packQuantity: 3,
      itemQuantity: 2,
    })));

    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.proPackQuantity, 2);
    assert.equal(sub.provisionedHumanSeats, 2);
    assert.equal(sub.provisionedAgentSeats, 20);
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.proPackQuantity, 2);
    assert.equal(entitlement.capacity.maxUniversalSeats, 2);
  } finally {
    restoreEnv(env);
  }
});

test("non-live subscription webhook records projection but does not grant Pro entitlement", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("webhook-incomplete-owner");
    const server = await createServer("Webhook Incomplete", `webhook-incomplete-${randomUUID()}`, owner.id);
    await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, server.id));
    await handleWebhookEvent(makeEvent("evt_incomplete_pro", "customer.subscription.updated", stripeSub({
      id: "sub_incomplete",
      serverId: server.id,
      userId: owner.id,
      status: "incomplete",
      customer: "cus_incomplete",
      packQuantity: 2,
    })));

    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.status, "incomplete");
    assert.equal(sub.proPackQuantity, 2);
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.plan, "free");
    await assert.rejects(
      () => requireTeamBillingFeature(getDb(), server.id, "Joint channels", AFTER_FULL_FEATURE_TRIAL),
      /Joint channels requires the Pro plan/,
    );
  } finally {
    restoreEnv(env);
  }
});

test("retired referral input cannot silently create a full-price checkout", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("retired-code-owner");
    const server = await createServer("Retired code", `retired-code-${randomUUID()}`, owner.id);
    let creates = 0;
    __setStripeForTests({ checkout: { sessions: { create: async () => {
      creates += 1;
      return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/session" };
    } } } } as unknown as Stripe);
    for (const referralCode of ["OLD-CODE", 12, {}, false]) {
      const request = { targetPlan: "pro", referralCode };
      await assert.rejects(() => createCheckoutSession(server.id, owner.id, "https://app.test/ok", "https://app.test/cancel", request),
        /Promotion codes must be entered on Stripe Checkout/);
    }
    assert.equal(creates, 0);
    for (const referralCode of [undefined, null, "", "   "]) {
      const request = { targetPlan: "pro", referralCode };
      assert.equal((await createCheckoutSession(server.id, owner.id, "https://app.test/ok", "https://app.test/cancel", request)).url, "https://checkout.stripe.test/session");
    }
    assert.equal(creates, 4);
  } finally {
    restoreEnv(env);
  }
});

// Stripe 20.4.0 / API 2026-02-25.clover wire fixtures. Never call a real Stripe account.
test("first Checkout promotion uses only explicit discount and canonical price/quantity without persisting raw input", async () => {
  const env = snapshotEnv(); configureStripeEnv();
  try {
    const owner = await seedUser("native-code"); const server = await createServer("Native", `native-${randomUUID()}`, owner.id);
    const calls: Stripe.Checkout.SessionCreateParams[] = [];
    const lookups: Stripe.PromotionCodeListParams[] = [];
    const promo = seatUpdatePromotionCode({ id: "promoNative", code: "SAVE10", metadata: {}, couponMetadata: {} });
    promo.id = "promo_Native";
    promo.restrictions.first_time_transaction = true; // Provider, not seat-update policy, decides first-purchase eligibility.
    __setStripeForTests({
      prices: { retrieve: async (id: string) => ({ id, active: true, livemode: false, type: "recurring", product: "prod_pro_seat", currency: "usd", recurring: { interval: "year", interval_count: 1 } }) },
      promotionCodes: { list: async (params: Stripe.PromotionCodeListParams) => { lookups.push(params); return { data: [promo], has_more: false }; } },
      checkout: { sessions: { create: async (params: Stripe.Checkout.SessionCreateParams) => { calls.push(params); return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/native" }; } } },
    } as unknown as Stripe);
    const { events } = await captureBillingTrace(() => createCheckoutSession(server.id, owner.id, "https://raft.test/success", "https://raft.test/cancel", {
      targetPlan: "pro", billingInterval: "annual", seatQuantity: 3, promotionCode: " save10 ",
    }));
    assert.equal(calls.length, 1); assert.deepEqual(calls[0].discounts, [{ promotion_code: "promo_Native" }]);
    assert.equal(Object.hasOwn(calls[0], "allow_promotion_codes"), false, "explicit discount and code entry must be mutually exclusive");
    assert.deepEqual(calls[0].line_items, [{ price: "price_pro_seat_annual", quantity: 3 }]);
    assert.equal(calls[0].metadata?.serverId, server.id); assert.equal(lookups[0].code, "save10");
    assert.equal(JSON.stringify(calls[0]).toLowerCase().includes("save10"), false);
    assert.equal(JSON.stringify(events).toLowerCase().includes("save10"), false);
    assert.equal((await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id))).length, 0);
  } finally { restoreEnv(env); }
});

test("blank promotion inputs preserve legacy Checkout and never query promotion or price APIs", async () => {
  const env = snapshotEnv(); configureStripeEnv();
  try {
    const owner = await seedUser("blank-native-code"); const server = await createServer("Blank", `blank-${randomUUID()}`, owner.id);
    const calls: Stripe.Checkout.SessionCreateParams[] = [];
    __setStripeForTests({ checkout: { sessions: { create: async (p: Stripe.Checkout.SessionCreateParams) => { calls.push(p); return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/blank" }; } } } } as unknown as Stripe);
    for (const promotionCode of [undefined, null, "", "   "]) await createCheckoutSession(server.id, owner.id, "https://raft.test/s", "https://raft.test/c", { targetPlan: "pro", promotionCode });
    assert.equal(calls.length, 4); for (const p of calls) { assert.equal(p.allow_promotion_codes, true); assert.equal(Object.hasOwn(p, "discounts"), false); }
  } finally { restoreEnv(env); }
});

test("invalid, ambiguous, restricted, expired, exhausted or provider lookup failure never creates full-price Checkout", async () => {
  const env = snapshotEnv(); configureStripeEnv();
  try {
    const owner = await seedUser("refused-native-code"); const server = await createServer("Refused", `refused-${randomUUID()}`, owner.id);
    const base = seatUpdatePromotionCode({ id: "promo_Native", code: "PRIVATECODE", metadata: {}, couponMetadata: {} });
    const mutations: Array<{ label: string; mutate: (p: Stripe.PromotionCode) => Stripe.PromotionCode[]; price?: Record<string, unknown>; throwLookup?: boolean; code?: unknown }> = [
      { label: "missing", mutate: () => [] },
      { label: "ambiguous", mutate: p => [p, { ...p, id: "promo_Second" }] },
      { label: "customer restriction", mutate: p => [{ ...p, customer: "cus_Other" }] },
      { label: "customer account", mutate: p => [{ ...p, customer_account: "acct_Other" }] },
      { label: "expired", mutate: p => [{ ...p, expires_at: 1 }] },
      { label: "exhausted", mutate: p => [{ ...p, max_redemptions: 1, times_redeemed: 1 }] },
      { label: "inactive", mutate: p => [{ ...p, active: false }] },
      { label: "wrong mode", mutate: p => [{ ...p, livemode: true }] },
      { label: "price mode", mutate: p => [p], price: { livemode: true } },
      { label: "wrong interval", mutate: p => [p], price: { recurring: { interval: "year", interval_count: 1 } } },
      { label: "wrong product", mutate: p => [p], price: { product: "prod_Other" } },
      { label: "lookup timeout", mutate: p => [p], throwLookup: true },
      { label: "invalid input", mutate: p => [p], code: { id: "promo_Native" } },
      { label: "oversized input", mutate: p => [p], code: "X".repeat(129) },
      { label: "control character", mutate: p => [p], code: "PRIVATE\u0000CODE" },
    ];
    for (const item of mutations) {
      let createCount = 0;
      __setStripeForTests({
        prices: { retrieve: async () => ({ active: true, livemode: false, type: "recurring", product: "prod_pro_seat", currency: "usd", recurring: { interval: "month", interval_count: 1 }, ...item.price }) },
        promotionCodes: { list: async () => { if (item.throwLookup) throw new Error("PRIVATECODE provider request leaked"); return { data: item.mutate(base), has_more: false }; } },
        checkout: { sessions: { create: async () => { createCount++; return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/wrong" }; } } },
      } as unknown as Stripe);
      const { error, events } = await captureRejectedBillingTrace(() => createCheckoutSession(server.id, owner.id, "https://raft.test/s", "https://raft.test/c", { targetPlan: "pro", billingInterval: "monthly", promotionCode: item.code ?? "PRIVATECODE" }));
      assert.equal((error as Error).message, "Promotion code is unavailable", item.label); assert.equal(createCount, 0, item.label);
      assert.equal(JSON.stringify(events).includes("PRIVATECODE"), false, item.label);
    }
  } finally { restoreEnv(env); }
});

test("Stripe create rejection returns generic error with no fallback or raw code trace", async () => {
  const env = snapshotEnv(); configureStripeEnv();
  try {
    const owner = await seedUser("stripe-rejected-code"); const server = await createServer("Reject", `reject-${randomUUID()}`, owner.id);
    let attempts = 0;
    __setStripeForTests({
      prices: { retrieve: async () => ({ active: true, livemode: false, type: "recurring", product: "prod_pro_seat", currency: "usd", recurring: { interval: "month", interval_count: 1 } }) },
      promotionCodes: { list: async () => ({ data: [seatUpdatePromotionCode({ id: "promo_Native", code: "PRIVATECODE" })], has_more: false }) },
      checkout: { sessions: { create: async () => { attempts++; throw new Error("PRIVATECODE minimum-amount restriction"); } } },
    } as unknown as Stripe);
    const { error, events } = await captureRejectedBillingTrace(() => createCheckoutSession(server.id, owner.id, "https://raft.test/s", "https://raft.test/c", { targetPlan: "pro", billingInterval: "monthly", promotionCode: "PRIVATECODE" }));
    assert.match((error as Error).message, /checkout could not be confirmed/i); assert.equal(attempts, 1, "must not retry without the discount"); assert.equal(JSON.stringify(events).includes("PRIVATECODE"), false);
    await assert.rejects(createCheckoutSession(server.id, owner.id, "https://raft.test/s", "https://raft.test/c", { targetPlan: "pro" }), /checkout could not be confirmed/i);
    assert.equal(attempts, 1, "an ambiguous previous request must fence new provider creates");
  } finally { restoreEnv(env); }
});

test("customer-scoped code on later page uses canonical persisted customer and refuses a later ambiguous match", async () => {
  const env = snapshotEnv(); configureStripeEnv();
  try {
    const owner = await seedUser("paged-native-code"); const server = await createServer("Paged", `paged-${randomUUID()}`, owner.id);
    await getDb().insert(subscriptions).values({ serverId: server.id, stripeCustomerId: "cus_Canonical", stripeSubscriptionId: "sub_Old", status: "canceled" });
    const promo = seatUpdatePromotionCode({ id: "promo_Native", code: "SAVE10", customer: "cus_Canonical" });
    let calls = 0, pages = 0, ambiguous = false;
    __setStripeForTests({
      prices: { retrieve: async () => ({ active: true, livemode: false, type: "recurring", product: "prod_pro_seat", currency: "usd", recurring: { interval: "month", interval_count: 1 } }) },
      promotionCodes: { list: async (params: Stripe.PromotionCodeListParams) => {
        pages++;
        if (!params.starting_after) return { data: [{ ...promo, id: "promo_OtherCustomer", customer: "cus_Other" }], has_more: true };
        assert.equal(params.starting_after, "promo_OtherCustomer");
        return { data: ambiguous ? [promo, { ...promo, id: "promo_Second" }] : [promo], has_more: false };
      } },
      checkout: { sessions: { create: async (p: Stripe.Checkout.SessionCreateParams) => { calls++; assert.equal(p.customer, "cus_Canonical"); return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/paged" }; } } },
    } as unknown as Stripe);
    const request = { targetPlan: "pro", billingInterval: "monthly", promotionCode: "SAVE10" };
    await createCheckoutSession(server.id, owner.id, "https://raft.test/s", "https://raft.test/c", request);
    assert.equal(pages, 2); assert.equal(calls, 1);
    ambiguous = true; calls = 0;
    await assert.rejects(() => createCheckoutSession(server.id, owner.id, "https://raft.test/s", "https://raft.test/c", request), /Promotion code is unavailable/);
    assert.equal(calls, 0);
  } finally { restoreEnv(env); }
});

test("a server that paid prepaid time first subscribes on that Stripe customer, so its promotion scope and invoices stay on one customer (task #36)", async () => {
  const env = snapshotEnv(); configureStripeEnv();
  try {
    const now = Date.now();
    const owner = await seedUser("prepaid-then-subscribe");
    const prepaid = await createServer("Prepaid first", `prepaid-first-${randomUUID()}`, owner.id);
    await seedPrepaidPurchase(getDb(), { serverId: prepaid.id, startsAt: new Date(now - 60 * 86_400_000), endsAt: new Date(now - 30 * 86_400_000), customerId: "cus_PrepaidAlipay" });
    // A subscription's customer, current or ended, still comes first.
    const both = await createServer("Subscribed first", `subscribed-first-${randomUUID()}`, owner.id);
    await getDb().insert(subscriptions).values({ serverId: both.id, stripeCustomerId: "cus_SubscribedFirst", stripeSubscriptionId: "sub_Ended", status: "canceled" });
    await seedPrepaidPurchase(getDb(), { serverId: both.id, startsAt: new Date(now - 60 * 86_400_000), endsAt: new Date(now - 30 * 86_400_000), customerId: "cus_OtherPrepaid" });
    const created: Stripe.Checkout.SessionCreateParams[] = [];
    let listed = 0;
    __setStripeForTests({
      prices: { retrieve: async () => ({ active: true, livemode: false, type: "recurring", product: "prod_pro_seat", currency: "usd", recurring: { interval: "month", interval_count: 1 } }) },
      // A code scoped to the prepaid customer is that server's to use.
      promotionCodes: { list: async () => { listed++; return { data: [seatUpdatePromotionCode({ id: "promo_PrepaidOnly", code: "BACK10", customer: "cus_PrepaidAlipay" })], has_more: false }; } },
      checkout: { sessions: { create: async (p: Stripe.Checkout.SessionCreateParams) => { created.push(p); return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/reuse" }; } } },
    } as unknown as Stripe);
    const request = { targetPlan: "pro", billingInterval: "monthly" };
    await createCheckoutSession(prepaid.id, owner.id, "https://raft.test/s", "https://raft.test/c", request);
    await createCheckoutSession(prepaid.id, owner.id, "https://raft.test/s", "https://raft.test/c", { ...request, promotionCode: "BACK10" });
    await createCheckoutSession(both.id, owner.id, "https://raft.test/s", "https://raft.test/c", request);
    assert.deepEqual(created.map((p) => p.customer), ["cus_PrepaidAlipay", "cus_PrepaidAlipay", "cus_SubscribedFirst"]);
    assert.deepEqual(created.map((p) => p.metadata?.returningCustomer), ["true", "true", "true"]);
    assert.deepEqual(created[1].discounts, [{ promotion_code: "promo_PrepaidOnly" }]);
    assert.equal(listed, 1);
    await assert.rejects(
      () => createCheckoutSession(both.id, owner.id, "https://raft.test/s", "https://raft.test/c", { ...request, promotionCode: "BACK10" }),
      /Promotion code is unavailable/,
    );
    assert.equal(created.length, 3);
  } finally { restoreEnv(env); }
});

test("Stripe owns code characters: underscores, internal spaces and Unicode are queried unchanged except trim", async () => {
  const env = snapshotEnv(); configureStripeEnv();
  try {
    const owner = await seedUser("provider-code-characters"); const server = await createServer("Characters", `characters-${randomUUID()}`, owner.id);
    for (const raw of [" TEAM_2026 ", " Team Launch 2026 ", " 春季优惠_2026 "]) {
      const code = raw.trim();
      const lookups: string[] = []; const creates: Stripe.Checkout.SessionCreateParams[] = [];
      __setStripeForTests({
        prices: { retrieve: async () => ({ active: true, livemode: false, type: "recurring", product: "prod_pro_seat", currency: "usd", recurring: { interval: "month", interval_count: 1 } }) },
        promotionCodes: { list: async (p: Stripe.PromotionCodeListParams) => { lookups.push(p.code!); return { data: [seatUpdatePromotionCode({ id: "promo_Characters", code })], has_more: false }; } },
        checkout: { sessions: { create: async (p: Stripe.Checkout.SessionCreateParams) => { creates.push(p); return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/characters" }; } } },
      } as unknown as Stripe);
      const { events } = await captureBillingTrace(() => createCheckoutSession(server.id, owner.id, "https://raft.test/s", "https://raft.test/c", { targetPlan: "pro", billingInterval: "monthly", promotionCode: raw }));
      assert.deepEqual(lookups, [code]); assert.equal(creates.length, 1); assert.deepEqual(creates[0].discounts, [{ promotion_code: "promo_Characters" }]);
      assert.equal(JSON.stringify(creates).includes(code), false); assert.equal(JSON.stringify(events).includes(code), false);
    }
  } finally { restoreEnv(env); }
});

test("a late Stripe cancellation cannot revoke prepaid time or its plan projection", async ({ db }) => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const { seedPrepaidPurchase } = await import("../test/prepaidProFixture");
    const owner = await seedUser("prepaid-stripe-cancel");
    const server = await createServer("Prepaid", `prepaid-stripe-${randomUUID()}`, owner.id);
    const now = Date.now();
    await seedPrepaidPurchase(db, { serverId: server.id, startsAt: new Date(now - 60_000), endsAt: new Date(now + 30 * 86_400_000), seatQuantity: 3 });
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "customer.subscription.deleted", stripeSub({
      id: "sub_before_prepaid", serverId: server.id, userId: owner.id, status: "canceled",
    })));
    const [row] = await db.select({ plan: servers.plan, downgradedAt: servers.planDowngradedAt }).from(servers).where(eq(servers.id, server.id));
    assert.equal(row.plan, "pro");
    assert.equal(row.downgradedAt, null);
    const entitlement = await getServerBillingEntitlement(db, server.id);
    assert.equal(entitlement.source, "prepaid");
    assert.deepEqual(entitlement.capacity, { maxHumans: -1, maxAgents: -1, maxUniversalSeats: 3 });
  } finally { restoreEnv(env); }
});

test("a late Stripe cancellation cannot revoke a bound AppSumo grant or its plan projection", async ({ db }) => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const { appSumoLicenses, appSumoLicenseBindings } = await import("../db/schema");
    const { parseAppSumoLicenseKey } = await import("./appSumoContracts");
    const owner = await seedUser("lifetime-stripe-cancel");
    const server = await createServer("Lifetime", `lifetime-${randomUUID()}`, owner.id);
    const key = parseAppSumoLicenseKey(randomUUID())!;
    await db.insert(appSumoLicenses).values({ productId: "test", licenseKey: key, tier: 2, status: "active", verifiedAt: new Date() });
    await db.insert(appSumoLicenseBindings).values({ serverId: server.id, productId: "test", originalLicenseKey: key, currentLicenseKey: key, boundByUserId: owner.id });
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "customer.subscription.deleted", stripeSub({
      id: "sub_before_lifetime", serverId: server.id, userId: owner.id, status: "canceled",
    })));
    const [row] = await db.select({ plan: servers.plan, downgradedAt: servers.planDowngradedAt }).from(servers).where(eq(servers.id, server.id));
    assert.equal(row.plan, "pro");
    assert.equal(row.downgradedAt, null);
    const entitlement = await getServerBillingEntitlement(db, server.id);
    assert.equal(entitlement.source, "appsumo");
    assert.deepEqual(entitlement.capacity, { maxHumans: 3, maxAgents: -1, maxUniversalSeats: -1 });
    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.status, "canceled", "the Stripe record still reflects its own cancellation");
    for (const plan of ["partner", "founder"] as const) {
      await db.update(servers).set({ plan }).where(eq(servers.id, server.id));
      await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "customer.subscription.deleted", stripeSub({
        id: "sub_before_lifetime", serverId: server.id, userId: owner.id, status: "canceled",
      })));
      assert.equal((await db.select({ plan: servers.plan }).from(servers).where(eq(servers.id, server.id)))[0].plan, plan);
      assert.equal((await getServerBillingEntitlement(db, server.id)).plan, plan);
    }
  } finally { restoreEnv(env); }
});

test("a late active Stripe snapshot cannot revive a canceled subscription, but a distinct active subscription is visible", async ({ db }) => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const { appSumoLicenses, appSumoLicenseBindings } = await import("../db/schema");
    const { parseAppSumoLicenseKey } = await import("./appSumoContracts");
    const owner = await seedUser("lifetime-stale-stripe");
    const server = await createServer("Lifetime stale", `lifetime-stale-${randomUUID()}`, owner.id);
    const key = parseAppSumoLicenseKey(randomUUID())!;
    await db.insert(appSumoLicenses).values({ productId: "test", licenseKey: key, tier: 2, status: "active", verifiedAt: new Date() });
    await db.insert(appSumoLicenseBindings).values({ serverId: server.id, productId: "test", originalLicenseKey: key, currentLicenseKey: key });
    const subId = `sub_${randomUUID()}`;
    await db.insert(subscriptions).values({ serverId: server.id, stripeCustomerId: "cus_test", stripeSubscriptionId: subId, status: "canceled" });
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "customer.subscription.updated", stripeSub({
      id: subId, serverId: server.id, userId: owner.id, status: "active",
    })));
    const [local] = await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(local.status, "canceled", "a stale event cannot revive a terminal subscription");
    // The summary may refresh a terminal provider projection. Keep that read
    // synthetic too, rather than constructing a real Stripe client.
    __setStripeForTests({ subscriptions: { retrieve: async () => stripeSub({
      id: subId, serverId: server.id, userId: owner.id, status: "canceled",
    }) } } as unknown as Stripe);
    const summary = await getBillingSummary(server.id);
    assert.equal(summary.sourceConflict, null, "the old event must not create a false support warning");
    assert.equal(summary.source, "appsumo");
    const olderId = `sub_old_${randomUUID()}`;
    __setStripeForTests({ subscriptions: { retrieve: async () => stripeSub({
      id: olderId, serverId: server.id, userId: owner.id, status: "canceled",
    }) } } as unknown as Stripe);
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "customer.subscription.updated", stripeSub({
      id: olderId, serverId: server.id, userId: owner.id, status: "active",
    })));
    assert.equal((await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id)))[0].stripeSubscriptionId, subId,
      "another stale active snapshot must not displace the current canceled record");
    const nextId = `sub_${randomUUID()}`;
    __setStripeForTests({ subscriptions: { retrieve: async () => stripeSub({
      id: nextId, serverId: server.id, userId: owner.id, status: "active",
    }) } } as unknown as Stripe);
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "customer.subscription.updated", stripeSub({
      id: nextId, serverId: server.id, userId: owner.id, status: "active",
    })));
    const updated = await getBillingSummary(server.id);
    assert.equal(updated.sourceConflict, "appsumo_stripe", "a distinct paid subscription remains visible for support");
    assert.equal(updated.subscription?.status, "active");
  } finally { restoreEnv(env); }
});

test("re-reading a long-canceled subscription keeps the Free notice's date", async ({ db }) => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("downgrade-notice-refresh");
    const server = await createServer("Downgrade notice", `downgrade-notice-${randomUUID()}`, owner.id);
    const subId = `sub_${randomUUID()}`;
    const canceled = stripeSub({ id: subId, serverId: server.id, userId: owner.id, status: "canceled" });
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "customer.subscription.updated", stripeSub({ id: subId, serverId: server.id, userId: owner.id, status: "active" })));
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "customer.subscription.deleted", canceled));
    const read = async () => (await db.select({ plan: servers.plan, downgradedAt: servers.planDowngradedAt }).from(servers).where(eq(servers.id, server.id)))[0];
    const downgraded = await read();
    assert.equal(downgraded.plan, "free");
    assert.ok(downgraded.downgradedAt, "the change to Free starts the notice");
    // Days later an owner opens the app; the billing read re-projects the canceled subscription.
    const notedAt = new Date(Date.now() - 3 * 86_400_000);
    await db.update(servers).set({ planDowngradedAt: notedAt }).where(eq(servers.id, server.id));
    __setStripeForTests({ subscriptions: { retrieve: async () => canceled } } as unknown as Stripe);
    await getBillingSummary(server.id);
    assert.deepEqual(await read(), { plan: "free", downgradedAt: notedAt }, "opening billing does not restart the notice");
    await db.update(servers).set({ planDowngradedAt: null }).where(eq(servers.id, server.id));
    await getBillingSummary(server.id);
    assert.equal((await read()).downgradedAt, null, "a notice the hourly sweep cleared stays cleared");
  } finally { restoreEnv(env); }
});

test("a late failed invoice cannot revive the same canceled Stripe subscription", async ({ db }) => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("terminal-invoice");
    const server = await createServer("Terminal", `terminal-${randomUUID()}`, owner.id);
    const subId = `sub_${randomUUID()}`;
    await db.insert(subscriptions).values({ serverId: server.id, stripeCustomerId: "cus_test", stripeSubscriptionId: subId, status: "canceled" });
    __setStripeForTests({ subscriptions: { retrieve: async () => stripeSub({
      id: subId, serverId: server.id, userId: owner.id, status: "canceled",
    }) } } as unknown as Stripe);
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "invoice.payment_failed", {
      parent: { subscription_details: { subscription: subId } },
    }));
    const [row] = await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(row.status, "canceled");
  } finally { restoreEnv(env); }
});

test("a late cancellation for an older Stripe subscription cannot replace the current subscription", async ({ db }) => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("historical-subscription");
    const server = await createServer("Current subscription", `current-${randomUUID()}`, owner.id);
    const current = `sub_current_${randomUUID()}`, old = `sub_old_${randomUUID()}`;
    await db.insert(subscriptions).values({ serverId: server.id, stripeCustomerId: "cus_test", stripeSubscriptionId: current, status: "active" });
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "customer.subscription.deleted", stripeSub({
      id: old, serverId: server.id, userId: owner.id, status: "canceled",
    })));
    const [row] = await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(row.stripeSubscriptionId, current);
    assert.equal(row.status, "active");
    const eventId = `evt_${randomUUID()}`;
    await assert.rejects(handleWebhookEvent(makeEvent(eventId, "customer.subscription.updated", stripeSub({
      id: old, serverId: server.id, userId: owner.id, status: "active",
    }))), /requires reconciliation/);
    assert.equal((await db.select().from(webhookEvents).where(eq(webhookEvents.id, eventId))).length, 0,
      "an unresolved second active subscription remains retryable");
  } finally { restoreEnv(env); }
});

test("subscription replacement retries if the current identity changes during provider verification", async ({ db }) => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("subscription-replacement-race");
    const server = await createServer("Replacement race", `replacement-${randomUUID()}`, owner.id);
    const old = `sub_old_${randomUUID()}`, incoming = `sub_new_${randomUUID()}`, winner = `sub_winner_${randomUUID()}`;
    await db.insert(subscriptions).values({ serverId: server.id, stripeCustomerId: "cus_test", stripeSubscriptionId: old, status: "canceled" });
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    __setStripeForTests({ subscriptions: { retrieve: async () => { entered(); await gate; return stripeSub({
      id: incoming, serverId: server.id, userId: owner.id, status: "active",
    }); } } } as unknown as Stripe);
    const eventId = `evt_${randomUUID()}`;
    const pending = handleWebhookEvent(makeEvent(eventId, "customer.subscription.updated", stripeSub({
      id: incoming, serverId: server.id, userId: owner.id, status: "active",
    })));
    await started;
    await db.update(subscriptions).set({ stripeSubscriptionId: winner, status: "canceled" }).where(eq(subscriptions.serverId, server.id));
    release();
    await assert.rejects(pending, /requires reconciliation/);
    const [row] = await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(row.stripeSubscriptionId, winner);
    assert.equal(row.status, "canceled");
    assert.equal((await db.select().from(webhookEvents).where(eq(webhookEvents.id, eventId))).length, 0);
  } finally { restoreEnv(env); }
});

test("subscription replacement rejects a provider customer mismatch without consuming the event", async ({ db }) => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("replacement-customer-mismatch");
    const server = await createServer("Replacement customer", `replacement-customer-${randomUUID()}`, owner.id);
    const old = `sub_old_${randomUUID()}`, incoming = `sub_new_${randomUUID()}`;
    await db.insert(subscriptions).values({ serverId: server.id, stripeCustomerId: "cus_test", stripeSubscriptionId: old, status: "canceled" });
    __setStripeForTests({ subscriptions: { retrieve: async () => stripeSub({
      id: incoming, serverId: server.id, userId: owner.id, status: "active", customer: "cus_other",
    }) } } as unknown as Stripe);
    const eventId = `evt_${randomUUID()}`;
    await assert.rejects(handleWebhookEvent(makeEvent(eventId, "customer.subscription.updated", stripeSub({
      id: incoming, serverId: server.id, userId: owner.id, status: "active",
    }))), /could not be verified/);
    assert.equal((await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id)))[0].stripeSubscriptionId, old);
    assert.equal((await db.select().from(webhookEvents).where(eq(webhookEvents.id, eventId))).length, 0);
    const unavailableId = `evt_${randomUUID()}`;
    __setStripeForTests({ subscriptions: { retrieve: async () => { throw new Error("provider unavailable"); } } } as unknown as Stripe);
    await assert.rejects(handleWebhookEvent(makeEvent(unavailableId, "customer.subscription.updated", stripeSub({
      id: incoming, serverId: server.id, userId: owner.id, status: "active",
    }))), /provider unavailable/);
    assert.equal((await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id)))[0].stripeSubscriptionId, old);
    assert.equal((await db.select().from(webhookEvents).where(eq(webhookEvents.id, unavailableId))).length, 0);
  } finally { restoreEnv(env); }
});

test("subscription replacement retries if the stored customer changes during verification", async ({ db }) => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const owner = await seedUser("replacement-customer-race");
    const server = await createServer("Customer race", `customer-race-${randomUUID()}`, owner.id);
    const old = `sub_old_${randomUUID()}`, incoming = `sub_new_${randomUUID()}`;
    await db.insert(subscriptions).values({ serverId: server.id, stripeCustomerId: "cus_test", stripeSubscriptionId: old, status: "canceled" });
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    __setStripeForTests({ subscriptions: { retrieve: async () => { entered(); await gate; return stripeSub({
      id: incoming, serverId: server.id, userId: owner.id, status: "active",
    }); } } } as unknown as Stripe);
    const eventId = `evt_${randomUUID()}`;
    const pending = handleWebhookEvent(makeEvent(eventId, "customer.subscription.updated", stripeSub({
      id: incoming, serverId: server.id, userId: owner.id, status: "active",
    })));
    await started;
    await db.update(subscriptions).set({ stripeCustomerId: "cus_new" }).where(eq(subscriptions.serverId, server.id));
    release();
    await assert.rejects(pending, /requires reconciliation/);
    const [row] = await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(row.stripeSubscriptionId, old);
    assert.equal(row.stripeCustomerId, "cus_new");
    assert.equal((await db.select().from(webhookEvents).where(eq(webhookEvents.id, eventId))).length, 0);
  } finally { restoreEnv(env); }
});

test("paid invoice projection admits a current subscription but never revives or enrolls a canceled one", async ({ db }) => {
  const env = snapshotEnv();
  const keys = ["PAID_LIFECYCLE_EMAIL_MODE", "PAID_LIFECYCLE_START_AT", "PAID_LIFECYCLE_RECEIPT_MARKER_SECRET", "RESEND_API_KEY"] as const;
  const oldPaidEnv = keys.map((key) => [key, process.env[key]] as const);
  const oldFetch = globalThis.fetch;
  configureStripeEnv();
  process.env.PAID_LIFECYCLE_EMAIL_MODE = "enabled";
  process.env.PAID_LIFECYCLE_START_AT = "2026-01-01T00:00:00Z";
  process.env.PAID_LIFECYCLE_RECEIPT_MARKER_SECRET = "synthetic-marker-key-only-for-tests";
  process.env.RESEND_API_KEY = "re_synthetic_no_network";
  globalThis.fetch = async () => new Response(JSON.stringify({ id: "synthetic", unsubscribed: true }), { status: 200 });
  try {
    const { paidLifecyclePayments } = await import("../db/schema");
    const owner = await seedUser("paid-projection-fence");
    const server = await createServer("Paid projection", `paid-projection-${randomUUID()}`, owner.id);
    const subId = `sub_${randomUUID()}`;
    const now = Math.floor(Date.now() / 1000);
    const invoice = { id: `in_${randomUUID()}`, status: "paid", created: now, currency: "usd", customer: "cus_test", livemode: false,
      parent: { subscription_details: { subscription: subId } } } as unknown as Stripe.Invoice;
    const allocation = { id: `inpay_${randomUUID()}`, invoice: invoice.id, status: "paid", amount_paid: 500, currency: "usd", livemode: false,
      status_transitions: { paid_at: now }, payment: { type: "charge", charge: "ch_synthetic" } };
    const charge = { id: "ch_synthetic", status: "succeeded", paid: true, captured: true, refunded: false, amount_refunded: 0,
      amount_captured: 500, currency: "usd", customer: "cus_test", livemode: false };
    const each = async function* (items: unknown[]) { for (const item of items) yield item; };
    __setStripeForTests({
      subscriptions: { retrieve: async () => stripeSub({ id: subId, serverId: server.id, userId: owner.id, status: "active" }) },
      invoicePayments: { list: () => each([allocation]) }, charges: { retrieve: async () => charge },
      invoices: { listLineItems: () => each([{ subscription: subId, amount: 500, period: { start: now, end: now + 86400 } }]) },
    } as unknown as Stripe);
    await db.insert(subscriptions).values({ serverId: server.id, stripeCustomerId: "cus_test", stripeSubscriptionId: subId, status: "canceled" });
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "invoice.paid", invoice));
    assert.equal((await db.select().from(subscriptions).where(eq(subscriptions.serverId, server.id)))[0].status, "canceled");
    assert.equal((await db.select().from(paidLifecyclePayments).where(eq(paidLifecyclePayments.invoiceId, invoice.id))).length, 0);
    await db.update(subscriptions).set({ status: "active" }).where(eq(subscriptions.serverId, server.id));
    await handleWebhookEvent(makeEvent(`evt_${randomUUID()}`, "invoice.paid", invoice));
    assert.equal((await db.select().from(paidLifecyclePayments).where(eq(paidLifecyclePayments.invoiceId, invoice.id))).length, 1);
  } finally {
    globalThis.fetch = oldFetch;
    for (const [key, value] of oldPaidEnv) value === undefined ? delete process.env[key] : process.env[key] = value;
    restoreEnv(env);
  }
});

test("deletion cancellation undo leaves replacement subscriptions and later cancellation decisions untouched", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    for (const variant of ["replacement", "later_cancel", "former_owner", "past_due", "not_scheduled", "missing_proof", "owner_lost_during_read", "replacement_during_read"] as const) {
      const person = await seedUser(`deletion-resume-${variant}`);
      const server = await createServer(`Deletion ${variant}`, `del-${randomUUID()}`, person.id);
      const expectedId = `sub_original_${server.id}`;
      const currentId = variant === "replacement" ? `sub_replacement_${server.id}` : expectedId;
      await seedLocalProSubscription({ serverId: server.id, userId: person.id, subscriptionId: currentId, packQuantity: 1, cancelAtPeriodEnd: true });
      if (variant === "former_owner") {
        await getDb().update(serverMembers).set({ role: "member" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
      }
      const current = () => stripeSub({ id: currentId, serverId: server.id, userId: person.id,
        status: variant === "past_due" ? "past_due" : "active",
        cancelAtPeriodEnd: variant !== "not_scheduled", canceledAt: variant === "later_cancel" ? 200 : 100 });
      const updates: string[] = [];
      __setStripeForTests({ subscriptions: {
        retrieve: async () => {
          if (variant === "owner_lost_during_read") await getDb().update(serverMembers).set({ role: "member" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
          if (variant === "replacement_during_read") await getDb().update(subscriptions).set({ stripeSubscriptionId: `sub_new_${server.id}` }).where(eq(subscriptions.serverId, server.id));
          return current();
        },
        update: async (id: string) => { updates.push(id); return { ...current(), cancel_at_period_end: false }; },
      } } as unknown as Stripe);
      await resumeSubscriptionAfterCancelledDeletion(server.id, person.id, { stripeSubscriptionId: expectedId, canceledAt: variant === "missing_proof" ? null : 100 });
      assert.deepEqual(updates, [], `${variant}: a deletion undo must not change this subscription`);
    }
  } finally { restoreEnv(env); }
});

test("deletion cancellation undo resumes the recorded active cancellation and checks Stripe instead of a stale projection", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const person = await seedUser("deletion-resume-positive");
    const server = await createServer("Deletion resume", `del-${randomUUID()}`, person.id);
    const id = `sub_resume_${server.id}`;
    await seedLocalProSubscription({ serverId: server.id, userId: person.id, subscriptionId: id, packQuantity: 1, cancelAtPeriodEnd: true });
    const updates: string[] = []; let reads = 0;
    let current = stripeSub({ id, serverId: server.id, userId: person.id, status: "active", cancelAtPeriodEnd: true, canceledAt: 100 });
    __setStripeForTests({ subscriptions: {
      retrieve: async () => { reads++; return current; },
      update: async (subId: string) => { updates.push(subId); current = { ...current, cancel_at_period_end: false }; return current; },
    } } as unknown as Stripe);
    await resumeSubscriptionAfterCancelledDeletion(server.id, person.id, { stripeSubscriptionId: id, canceledAt: 100 });
    assert.deepEqual(updates, [id]);
    assert.equal(reads, 2, "read the provider before restoration and confirm its state afterwards");
  } finally { restoreEnv(env); }
});


test("deletion request records Stripe's cancellation response and never takes over an already scheduled cancellation", async () => {
  const env = snapshotEnv(); configureStripeEnv();
  try {
    const person = await seedUser("deletion-capture");
    const server = await createServer("Capture cancellation", `del-${randomUUID()}`, person.id);
    const id = `sub_capture_${server.id}`;
    await seedLocalProSubscription({ serverId: server.id, userId: person.id, subscriptionId: id, packQuantity: 1 });
    let scheduled = false; const updates: Array<{ id: string; key: string }> = [];
    const current = () => stripeSub({ id, serverId: server.id, userId: person.id, status: "active", cancelAtPeriodEnd: scheduled, canceledAt: scheduled ? 321 : null });
    __setStripeForTests({ subscriptions: {
      retrieve: async () => current(),
      update: async (subId: string, _body: Stripe.SubscriptionUpdateParams, options: Stripe.RequestOptions) => {
        updates.push({ id: subId, key: options.idempotencyKey! }); scheduled = true; return current();
      },
    } } as unknown as Stripe);
    const requestId = randomUUID();
    assert.deepEqual(await cancelSubscriptionForAccountDeletion(server.id, person.id, id, requestId), { stripeSubscriptionId: id, canceledAt: 321 });
    assert.deepEqual(updates, [{ id, key: `account-deletion-cancel-${requestId}-${server.id}` }]);
    assert.equal(await cancelSubscriptionForAccountDeletion(server.id, person.id, id, randomUUID()), null);
    assert.equal(updates.length, 1, "an existing cancellation is not attributed to a later request");
    assert.equal(await cancelSubscriptionForAccountDeletion(server.id, person.id, "sub_not_current", requestId), null);
    assert.equal(updates.length, 1);
    for (const status of ["trialing", "unpaid"] as const) {
      // Preserve the old cancellation eligibility: provider states that map to
      // active/past_due still need to stop billing when deletion is requested.
      await getDb().update(subscriptions).set({ status: status === "trialing" ? "active" : "past_due", cancelAtPeriodEnd: false }).where(eq(subscriptions.serverId, server.id));
      scheduled = false;
      __setStripeForTests({ subscriptions: {
        retrieve: async () => ({ ...current(), status }),
        update: async () => { scheduled = true; return { ...current(), status }; },
      } } as unknown as Stripe);
      assert.deepEqual(await cancelSubscriptionForAccountDeletion(server.id, person.id, id, randomUUID()), { stripeSubscriptionId: id, canceledAt: 321 });
    }
  } finally { restoreEnv(env); }
});

test("legacy deletion records retain live-subscription compatibility but require the current owner", async () => {
  const env = snapshotEnv(); configureStripeEnv();
  try {
    const person = await seedUser("deletion-legacy");
    const server = await createServer("Legacy resume", `del-${randomUUID()}`, person.id);
    const id = `sub_legacy_${server.id}`;
    await seedLocalProSubscription({ serverId: server.id, userId: person.id, subscriptionId: id, packQuantity: 1, cancelAtPeriodEnd: true });
    let status: Stripe.Subscription.Status = "active"; let scheduled = true; const updates: string[] = [];
    const current = () => stripeSub({ id, serverId: server.id, userId: person.id, status, cancelAtPeriodEnd: scheduled, canceledAt: 999 });
    __setStripeForTests({ subscriptions: { retrieve: async () => current(), update: async (subId: string) => { updates.push(subId); scheduled = false; return current(); } } } as unknown as Stripe);
    assert.equal(await resumeSubscriptionAfterCancelledDeletion(server.id, person.id), "restored");
    assert.deepEqual(updates, [id]);
    status = "past_due"; scheduled = true;
    assert.equal(await resumeSubscriptionAfterCancelledDeletion(server.id, person.id), "restored", "legacy keeps the previous live-subscription compatibility");
    for (const legacyStatus of ["trialing", "unpaid"] as const) {
      status = legacyStatus; scheduled = true;
      assert.equal(await resumeSubscriptionAfterCancelledDeletion(server.id, person.id), "restored");
    }
    status = "canceled";
    assert.equal(await resumeSubscriptionAfterCancelledDeletion(server.id, person.id), "not_restored");
    await getDb().update(serverMembers).set({ role: "member" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
    status = "active";
    assert.equal(await resumeSubscriptionAfterCancelledDeletion(server.id, person.id), "not_restored");
    assert.deepEqual(updates, [id, id, id, id]);
  } finally { restoreEnv(env); }
});

test("review: successful provider restoration is not reported as un-restored when projection fails", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  try {
    const person = await seedUser("review-projection-loss");
    const server = await createServer("Review projection", `review-${randomUUID()}`, person.id);
    const subscriptionId = `sub_review_${server.id}`;
    await seedLocalProSubscription({ serverId: server.id, userId: person.id, subscriptionId, packQuantity: 1, cancelAtPeriodEnd: true });
    let cancelAtPeriodEnd = true;
    const current = () => stripeSub({ id: subscriptionId, serverId: server.id, userId: person.id,
      customer: `cus_${subscriptionId}`, status: "active", cancelAtPeriodEnd, canceledAt: cancelAtPeriodEnd ? 123 : null });
    __setStripeForTests({ subscriptions: {
      retrieve: async () => current(),
      update: async (_id: string, body: Stripe.SubscriptionUpdateParams) => {
        cancelAtPeriodEnd = body.cancel_at_period_end === true;
        return current();
      },
    } } as unknown as Stripe);
    await getDb().execute(sql`CREATE FUNCTION reject_review_projection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic projection failure'; END $$`);
    await getDb().execute(sql`CREATE TRIGGER reject_review_projection BEFORE INSERT OR UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION reject_review_projection()`);
    const result = await resumeSubscriptionAfterCancelledDeletion(server.id, person.id, { stripeSubscriptionId: subscriptionId, canceledAt: 123 });
    assert.equal(cancelAtPeriodEnd, false, "the fake provider confirmed that auto-renewal was restored");
    assert.equal(result, "restored", "a failed projection savepoint cannot undo the provider-confirmed restoration");
    assert.equal((await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id)))[0].cancelAtPeriodEnd, true, "the projection remained stale after its failed savepoint");
    await getDb().execute(sql`DROP TRIGGER reject_review_projection ON subscriptions`);
    await getDb().execute(sql`DROP FUNCTION reject_review_projection()`);
    __setEmailDeliveryObserverForTests(() => {});
    await requestAccountDeletion({ userId: person.id, source: "self", actorUserId: person.id });
    assert.equal(cancelAtPeriodEnd, true, "the next deletion must check the provider even when the local projection still says cancelled");
  } finally {
    __setEmailDeliveryObserverForTests(null);
    restoreEnv(env);
  }
});

test("webhook projection takes person_v2 from the person Price, and agents then take no seat (task #proj-commercial:#35)", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  process.env.STRIPE_PRO_PERSON_MONTHLY_PRICE_ID = "price_pro_person";
  process.env.STRIPE_PRO_PERSON_ANNUAL_PRICE_ID = "price_pro_person_annual";
  try {
    const owner = await seedUser("person-price-owner");
    const server = await createServer("Person Price", `person-price-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_person_price", packQuantity: 1 });
    assert.equal((await getServerBillingEntitlement(getDb(), server.id)).pricing, "seat_v1");

    // The cutover script moved it to the person Price.
    await handleWebhookEvent(makeEvent("evt_person_price", "customer.subscription.updated", stripeSub({
      id: "sub_person_price",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_person_price",
      packQuantity: 1,
      priceId: "price_pro_person",
    })));

    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.proPricing, "person_v2");
    assert.equal(sub.billingInterval, "monthly");
    const entitlement = await getServerBillingEntitlement(getDb(), server.id);
    assert.equal(entitlement.pricing, "person_v2");
    assert.equal(entitlement.capacity.maxUniversalSeats, 1);
  } finally {
    restoreEnv(env);
  }
});

test("checkout from PRO_PERSON_PRICING_AT buys one seat per person on the person Price", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  process.env.PRO_PERSON_PRICING_AT = "2020-01-01T00:00:00Z";
  try {
    const owner = await seedUser("person-checkout-owner");
    const server = await createServer("Person Checkout", `person-checkout-${randomUUID()}`, owner.id);
    const createCalls: Array<{ line_items: Array<{ price: string; quantity: number }>; metadata: Record<string, string> }> = [];
    __setStripeForTests({
      checkout: {
        sessions: {
          create: async (params: unknown) => {
            createCalls.push(params as (typeof createCalls)[number]);
            return { id: `cs_test_${randomUUID()}`, url: "https://checkout.stripe.test/session" };
          },
        },
      },
    } as unknown as Stripe);
    const request = { targetPlan: "pro" as const, humanSeatQuantity: 2, agentSeatQuantity: 30, billingInterval: "monthly" as const };

    // Not configured yet: refuse rather than sell the old Price under the new rules.
    await assert.rejects(
      createCheckoutSession(server.id, owner.id, "http://localhost:5173/success", "http://localhost:5173/cancel", request),
      /STRIPE_PRO_PERSON_MONTHLY_PRICE_ID/,
    );
    assert.equal(createCalls.length, 0);

    process.env.STRIPE_PRO_PERSON_MONTHLY_PRICE_ID = "price_pro_person";
    process.env.STRIPE_PRO_PERSON_ANNUAL_PRICE_ID = "price_pro_person_annual";
    await createCheckoutSession(server.id, owner.id, "http://localhost:5173/success", "http://localhost:5173/cancel", request);
    assert.equal(createCalls.length, 1);
    assert.deepEqual(createCalls[0].line_items, [{ price: "price_pro_person", quantity: 2 }]);
    assert.equal(createCalls[0].metadata.proPricing, "person_v2");
  } finally {
    restoreEnv(env);
  }
});

test("seat preview counts usage under the subscription's own pricing, as its confirm does", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  process.env.STRIPE_PRO_PERSON_MONTHLY_PRICE_ID = "price_pro_person";
  try {
    const owner = await seedUser("person-preview-owner");
    const server = await createServer("Person Preview", `person-preview-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_person_preview", packQuantity: 1, proPricing: "person_v2" });
    // 1 person + 15 agents: 1 seat under person_v2 (2.5 under seat_v1, which would refuse 2 seats).
    for (let i = 0; i < 15; i += 1) {
      await createAgent(server.id, `person-preview-a${i}`, { creatorType: "user", creatorId: owner.id });
    }
    __setStripeForTests({
      subscriptions: {
        retrieve: async () => {
          throw new Error("reached Stripe");
        },
      },
    } as unknown as Stripe);

    await assert.rejects(previewProPackQuantityUpdate(server.id, owner.id, { seatQuantity: 2 }), /reached Stripe/);
  } finally {
    restoreEnv(env);
  }
});

test("a subscription on an unrecognised Price keeps seat_v1 and is reported", async () => {
  const env = snapshotEnv();
  configureStripeEnv();
  const errors: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(String(args[0]));
  });
  try {
    const owner = await seedUser("unknown-price-owner");
    const server = await createServer("Unknown Price", `unknown-price-${randomUUID()}`, owner.id);
    await seedLocalProSubscription({ serverId: server.id, userId: owner.id, subscriptionId: "sub_unknown_price", packQuantity: 1, proPricing: "person_v2" });
    // The person Price env is gone (unset here); the subscription is still on it in Stripe.
    await handleWebhookEvent(makeEvent("evt_unknown_price", "customer.subscription.updated", stripeSub({
      id: "sub_unknown_price",
      serverId: server.id,
      userId: owner.id,
      status: "active",
      customer: "cus_unknown_price",
      packQuantity: 1,
      priceId: "price_pro_person",
    })));

    const [sub] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, server.id));
    assert.equal(sub.proPricing, "seat_v1");
    assert.ok(errors.some((line) => line.includes("sub_unknown_price") && line.includes("price_pro_person")), "the unknown Price is reported");
  } finally {
    spy.mockRestore();
    restoreEnv(env);
  }
});
