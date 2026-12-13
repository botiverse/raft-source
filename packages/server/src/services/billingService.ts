import { CheckoutPromotionUnavailableError, normalizeCheckoutPromotionCode, resolveCheckoutPromotion } from "./checkoutPromotion";
import Stripe from "stripe";
import { getActiveAppSumoGrant, hasAppSumoBillingReservation } from "./appSumoLicenseService";
import { getActivePrepaidGrant } from "./prepaidProService";
import { isPrepaidCheckoutSession } from "./prepaidProContracts";
import { createPrepaidSeatsCheckout, getPrepaidSeatsQuote, type PrepaidSeatsCheckoutRequest } from "./prepaidProSeats";
import { parsePrepaidSeatsCheckoutTerms } from "./prepaidProSeatsPricing";
import {
  PrepaidRequestError,
  createPrepaidCheckout,
  expireOpenPrepaidSessions,
  getPrepaidOffer,
  knownStripeCustomerId,
  recordPrepaidChargeRefunded,
  recordPrepaidCheckout,
  recordedPrepaidSessionIds,
  refundPaymentOnce,
  type PrepaidCheckoutRecorded,
  type PrepaidCheckoutRequest,
} from "./prepaidProBilling";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, asc, eq, inArray, isNull, like, lt, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { RefusalError } from "../lib/refusal";
import type { DatabaseExecutor } from "../db/index";
import { isInTransaction } from "../db/ambientTransaction";
import { AsyncLocalStorage } from "node:async_hooks";
import { subscriptions, servers, serverMembers, users, webhookEvents, type AccountDeletionSubscriptionSnapshot, type SubscriptionRestorationResult, accountDeletionRequests } from "../db/schema";
import type { Server as SocketIOServer } from "socket.io";
import {
  APPSUMO_PLAN_LIMITS,
  PRO_AGENT_SEAT_BLOCK_SIZE,
  PLAN_CONFIG,
  DEFAULT_BILLING_INTERVAL,
  calculateAgentSeatBlockQuantity,
  calculateProPrice,
  calculateProPackQuantity,
  calculateProSeatPrice,
  currentDate,
  currentTimeMs,
  normalizeBillingInterval,
  BILLING_ENTRIES,
  CHECKOUT_OPENED_FROM,
  getEffectiveLimits,
  PAYWALL_SURFACES,
  type BillingEntry,
  type CheckoutOpenedFrom,
  type PaywallSurface,
  type BillingInterval,
  type BillingPriceSummary,
  type PrepaidOffer,
  type PrepaidSeatsQuote,
  type ProPricing,
  type ServerId,
  type ServerPlan,
} from "@botiverse/raft-shared";
import { countAgentHistoryBlocks7d, countAgentUploadQuotaBlocks7d } from "./agentHistoryBlocks";
import { getServerBillingEntitlement, getServerBillingUsage } from "./planService";
import { pricingWithoutSubscription } from "./proPricingConfig";
import { countExternalChannelsOfServer } from "./externalChannelFreezeState";
import type { ProductEventSink } from "./productEventScopeDbWriter";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { recordServerProductEvent } from "./serverProductEvents";
import { getWebFrameAncestorOrigins } from "../config/appUrl";
import { addTraceEvent, traceAttrs, withTraceChildSpan } from "../tracing/semanticTrace";
import { getRedis, isRedisAvailable } from "../redis";
import { recordPaidLifecycleProjection, syncPaidLifecycleForServer, verifyPaidLifecyclePayment, type PaidPaymentProjection } from "./paidLifecycleService";
import { reserveStripeCheckout, markCheckoutKnown, markCheckoutAmbiguous, CheckoutOutcomeUnknownError } from "./billingCheckoutCustody";
import { inspectStripeCheckouts, type StripeCheckoutSafety } from "./stripeCheckoutInspection";

// ── Socket.io reference for broadcasting plan changes ──

let _io: SocketIOServer | null = null;
/** For replies to people whose cards the plan change ends (seat requests, task #10). */
let _orchestrator: AgentOrchestrator | null = null;

export function setIO(io: SocketIOServer, orchestrator: AgentOrchestrator | null = null) {
  _io = io;
  _orchestrator = orchestrator;
}

function broadcastPlanChange(serverId: string, plan: string) {
  if (_io) {
    _io.to(`server:${serverId}`).emit("server:plan-updated", { serverId, plan });
  }
}

function traceBillingEvent(name: string, attrs?: Record<string, unknown>): void {
  addTraceEvent(name, attrs);
}

function traceStripeBillingState(): Record<string, unknown> {
  return {
    stripe_billing_flag_enabled: isStripeBillingFlagEnabled(),
    stripe_configured: isStripeConfigured(),
  };
}

function traceRequestedSeatQuantity(request: BillingPackQuantityRequest): number | string | null {
  const value = request.seatQuantity ?? request.packQuantity ?? request.proPackQuantity;
  if (value == null || value === "") return null;
  if (typeof value === "number" || typeof value === "string") return value;
  return "invalid";
}

// ── Stripe Client (lazy init — only created when env vars are present) ──

const SUBSCRIPTION_MUTATION_OPTIONS = { timeout: 5_000, maxNetworkRetries: 0 } as const satisfies Stripe.RequestOptions;
const billingAfterCommit = new AsyncLocalStorage<Map<string, () => Promise<void>>>();
let _stripe: Stripe | null = null;
let _subscriptionMutationStripe: Stripe | null = null;
let _stripeForTests: Stripe | null = null;

function getStripe(): Stripe {
  if (_stripeForTests) return _stripeForTests;
  const mutating = billingAfterCommit.getStore() !== undefined;
  const existing = mutating ? _subscriptionMutationStripe : _stripe;
  if (existing) return existing;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Stripe is not configured (STRIPE_SECRET_KEY missing)");
  const client = new Stripe(key, mutating ? SUBSCRIPTION_MUTATION_OPTIONS : undefined);
  if (mutating) _subscriptionMutationStripe = client;
  else _stripe = client;
  return client;
}

/**
 * For the per-person cutover script only (proPricingCutover.ts): the Stripe
 * client and the four Pro Prices, which it must find configured.
 */
export function stripeForPricingCutover(): { stripe: Stripe; priceIds: Required<StripePriceIds> } {
  const priceIds = getStripePriceIds();
  if (!priceIds.proPersonMonthly || !priceIds.proPersonAnnual) {
    throw new Error("STRIPE_PRO_PERSON_MONTHLY_PRICE_ID and STRIPE_PRO_PERSON_ANNUAL_PRICE_ID must be set to run the cutover");
  }
  return { stripe: getStripe(), priceIds: priceIds as Required<StripePriceIds> };
}

/** For the per-person cutover script only: its Stripe write under the server lock every in-app subscription change takes. */
export function withServerSubscriptionLockForCutover<T>(serverId: string, work: () => Promise<T>): Promise<T> {
  return withServerSubscriptionMutation(serverId, work);
}

export function __setStripeForTests(stripe: Stripe | null): void {
  _stripeForTests = stripe;
}

export function __resetStripeForTests(): void {
  _stripe = null;
  _subscriptionMutationStripe = null;
  _stripeForTests = null;
}

const REQUIRED_STRIPE_BILLING_ENV = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PRO_SEAT_MONTHLY_PRICE_ID",
  "STRIPE_PRO_SEAT_ANNUAL_PRICE_ID",
] as const;

function isStripeBillingFlagEnabled(): boolean {
  return process.env.STRIPE_BILLING_ENABLED?.trim().toLowerCase() === "true";
}

/** Returns true if Stripe billing is explicitly enabled and all required env vars are set. */
export function isStripeConfigured(): boolean {
  return isStripeBillingFlagEnabled() && REQUIRED_STRIPE_BILLING_ENV.every((key) => !!process.env[key]?.trim());
}

const PASSIVE_SUBSCRIPTION_REFRESH_MS = 6 * 60 * 60 * 1000;

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

type PaidBillingPlan = "pro";

/**
 * The Pro Prices. `proSeat*` are `seat_v1`; `proPerson*` are `person_v2`
 * ($20 a person, task #proj-commercial:#35), optional until they are set.
 * All four are recognised on a subscription, so one keeps working whichever
 * Price the cutover script has left it on (Tenny, #35).
 */
export interface StripePriceIds {
  proSeatMonthly: string;
  proSeatAnnual: string;
  proPersonMonthly?: string;
  proPersonAnnual?: string;
}

function optionalEnv(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

function getStripePriceIds(): StripePriceIds {
  return {
    proSeatMonthly: getRequiredEnv("STRIPE_PRO_SEAT_MONTHLY_PRICE_ID"),
    proSeatAnnual: getRequiredEnv("STRIPE_PRO_SEAT_ANNUAL_PRICE_ID"),
    proPersonMonthly: optionalEnv("STRIPE_PRO_PERSON_MONTHLY_PRICE_ID"),
    proPersonAnnual: optionalEnv("STRIPE_PRO_PERSON_ANNUAL_PRICE_ID"),
  };
}

/**
 * A subscription's pricing from its Price. One we don't recognise keeps
 * seat_v1 but is reported: a person Price env cleared or mistyped after the
 * cutover would put moved subscriptions back on the old rules (Tenny, #35).
 */
function projectedProPricing(subscriptionId: string, priceId: string | undefined, priceIds: Partial<StripePriceIds>): ProPricing {
  const pricing = pricingFromPriceId(priceId, priceIds);
  if (pricing) return pricing;
  console.error(`[Billing] Stripe subscription ${subscriptionId} is on an unrecognised Pro Price ${priceId ?? "(none)"}; counting it as seat_v1`);
  traceBillingEvent("billing.projection.unknown_price", {
    stripe_subscription_id: subscriptionId,
    price_id: priceId ?? "none",
  });
  return "seat_v1";
}

/** Which pricing a Pro Price id is; null when it is none of ours. */
function pricingFromPriceId(priceId: string | undefined, priceIds: Partial<StripePriceIds>): ProPricing | null {
  if (!priceId) return null;
  if (priceId === priceIds.proPersonMonthly || priceId === priceIds.proPersonAnnual) return "person_v2";
  if (priceId === priceIds.proSeatMonthly || priceId === priceIds.proSeatAnnual) return "seat_v1";
  return null;
}

// ── Billing Summary ──

function priceForSummary(plan: string, seatQuantity: number, billingInterval: BillingInterval, pricing: ProPricing): BillingPriceSummary | null {
  if (plan === "pro") return calculateProPrice(seatQuantity, billingInterval, pricing);
  return null;
}

export async function getBillingSummary(serverId: string) {
  traceBillingEvent("billing.summary.requested", {
    server_id: serverId,
    ...traceStripeBillingState(),
  });
  const db = getDb();
  await refreshSubscriptionForServer(serverId);
  const { getFileUploadQuotaSummary } = await import("./fileUploadQuotaService");
  const [server] = await db
    .select({ plan: servers.plan })
    .from(servers)
    .where(and(eq(servers.id, serverId), isNull(servers.deletedAt)));
  const entitlement = await getServerBillingEntitlement(db, serverId);
  const usage = await getServerBillingUsage(db, serverId, entitlement.pricing);
  // A plan with a history window: how often its agents reached behind it in
  // the last 7 days, for the history upgrade dialog (task #24, C+ step 2).
  // Read beside the rest; its own short deadline bounds it.
  const agentHistoryBlocks7dRead = getEffectiveLimits(entitlement.plan).messageHistoryDays === -1
    ? Promise.resolve(null)
    : countAgentHistoryBlocks7d(serverId);
  const fileUploadQuota = await getFileUploadQuotaSummary(serverId);
  // A plan with a monthly upload limit: how often it refused its agents'
  // uploads in the last 7 days, for the upload dialog (task #25). Read beside the rest, as above.
  const agentUploadQuotaBlocks7dRead = fileUploadQuota.limited ? countAgentUploadQuotaBlocks7d(serverId) : Promise.resolve(null);
  const sub = await getSubscription(serverId);
  const billingInterval = normalizeBillingInterval(entitlement.billingInterval ?? sub?.billingInterval ?? DEFAULT_BILLING_INTERVAL);
  const provisionedHumans = entitlement.provisionedHumanSeats ?? (entitlement.plan === "pro" ? entitlement.capacity.maxHumans : usage.humans);
  const provisionedAgents = entitlement.provisionedAgentSeats ?? (entitlement.plan === "pro" ? entitlement.capacity.maxAgents : usage.agents);
  const isInternalUnlimitedPlan = entitlement.plan === "founder" || entitlement.plan === "partner";
  const activeGrant = await getActiveAppSumoGrant(db, serverId);
  const appsumoBillingReserved = await hasAppSumoBillingReservation(db, serverId);
  const sourceConflict = activeGrant && sub && isEntitlingStatus(sub.status) ? "appsumo_stripe" as const : null;

  const jointUsage = entitlement.appsumo
    ? await (await import("./jointChannelLimitService")).countHostedJointChannels(db, serverId)
    : null;
  // Every external channel it is in, hosted or connected to (the freeze's count): the cancel confirmation's "Acme is in N external channels".
  const externalChannelsTotal = await countExternalChannelsOfServer(db, serverId);
  const summary = {
    externalChannelsTotal,
    appsumo: entitlement.appsumo ? { ...entitlement.appsumo, ...APPSUMO_PLAN_LIMITS[entitlement.appsumo.tier], hostedJointChannels: jointUsage } : null,
    appsumoBillingReserved,
    plan: entitlement.plan,
    displayName: PLAN_CONFIG[entitlement.plan].displayName,
    serverPlan: server?.plan ?? "free",
    source: entitlement.source,
    /** The pricing seats and prices are counted under; clients take it from here, never decide it. */
    pricing: entitlement.pricing,
    sourceConflict,
    capacity: entitlement.capacity,
    usage,
    fileUploadQuota,
    agentHistoryBlocks7d: await agentHistoryBlocks7dRead,
    agentUploadQuotaBlocks7d: await agentUploadQuotaBlocks7dRead,
    provisioned: {
      humans: entitlement.appsumo ? entitlement.capacity.maxHumans : provisionedHumans,
      agents: entitlement.appsumo ? entitlement.capacity.maxAgents : provisionedAgents,
      proPackQuantity: entitlement.proPackQuantity ?? 0,
      trialFreePackQuantity: entitlement.trialFreePackQuantity ?? 0,
      firstPackTrialEndsAt: entitlement.firstPackTrialEndsAt ?? null,
    },
    // Prepaid time has no recurring price and no subscription to show (an old canceled one is history).
    price: entitlement.appsumo || entitlement.prepaid ? null : priceForSummary(entitlement.plan, entitlement.proPackQuantity ?? 0, billingInterval, entitlement.pricing),
    prepaid: entitlement.prepaid ?? null,
    // Whether owners get Stripe's customer portal (Manage in Stripe): the server
    // has a Stripe customer, from a subscription (current or ended) or prepaid
    // with Alipay (task #36), so its invoices and billing details are there even
    // with no subscription now. Never for AppSumo or the internal plans.
    stripePortal: !appsumoBillingReserved && !isInternalUnlimitedPlan && Boolean(await knownStripeCustomerId(serverId)),
    subscription: sub && !entitlement.prepaid && (!isInternalUnlimitedPlan || sourceConflict)
      ? {
          status: sub.status,
          billingInterval: sub.billingInterval,
          currentPeriodStart: sub.currentPeriodStart,
          currentPeriodEnd: sub.currentPeriodEnd,
          cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        }
      : null,
    stripeConfigured: isStripeConfigured(),
  };
  traceBillingEvent("billing.summary.ready", {
    server_id: serverId,
    plan: summary.plan,
    server_plan: summary.serverPlan,
    entitlement_source: summary.source,
    stripe_configured: summary.stripeConfigured,
    subscription_status: summary.subscription?.status ?? "none",
    billing_interval: billingInterval,
    pricing_version: summary.pricing,
    seat_quantity: summary.provisioned.proPackQuantity,
    provisioned_human_seats: summary.provisioned.humans,
    provisioned_agent_seats: summary.provisioned.agents,
  });
  return summary;
}

// ── Redirect URL Validation ──

/** Get allowed origins from CORS_ORIGIN env (for redirect URL validation). */
function getAllowedOrigins(): string[] {
  return getWebFrameAncestorOrigins();
}

/** Validate that a redirect URL's origin is in our CORS allowlist. */
export function validateRedirectUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return getAllowedOrigins().includes(parsed.origin);
  } catch {
    return false;
  }
}

// ── Checkout ──

export interface BillingCheckoutRequest {
  promotionCode?: unknown;
  targetPlan?: unknown;
  billingTraceId?: unknown;
  /** Where the owner came from (a paywall or `settings`); product analytics only. */
  entry?: unknown;
  /** The seat count the page proposed; product analytics only. */
  defaultSeatQuantity?: unknown;
  /** What opened the upgrade dialog, when not a paywall (`agent_card`); product analytics only. */
  openedFrom?: unknown;
  /** The surface the paywall that opened the dialog was on (`artifact`); product analytics only. */
  surface?: unknown;
  billingInterval?: unknown;
  interval?: unknown;
  seatQuantity?: unknown;
  packQuantity?: unknown;
  proPackQuantity?: unknown;
  humanSeatQuantity?: unknown;
  agentSeatQuantity?: unknown;
  humanSeats?: unknown;
  agentSeats?: unknown;
  provisionedAgentSeats?: unknown;
  provisionedHumanSeats?: unknown;
}

export interface BillingPackQuantityRequest {
  seatQuantity?: unknown;
  packQuantity?: unknown;
  proPackQuantity?: unknown;
  humanSeatQuantity?: unknown;
  agentSeatQuantity?: unknown;
  humanSeats?: unknown;
  agentSeats?: unknown;
  provisionedHumanSeats?: unknown;
  provisionedAgentSeats?: unknown;
  promotionCode?: unknown;
  previewToken?: unknown;
  /** Where the owner came from (a paywall or `settings`); product analytics only. */
  entry?: unknown;
}

export interface BillingPackQuantityUpdateResult {
  /** `processing`: the seat increase reached Stripe but its outcome is not known yet (a timeout); Plan & Billing shows it once Stripe settles. */
  status: "unchanged" | "updated" | "reactivated" | "pending_payment" | "pending_webhook" | "scheduled_period_end" | "processing";
  currentPackQuantity: number;
  requestedPackQuantity: number;
  effectiveAt: "current" | "after_payment" | "period_end";
  currentPeriodEnd: Date | null;
  /** With `pending_payment`: where the owner finishes the payment Stripe held, when Stripe gives one. */
  heldPayment?: BillingHeldPayment;
  /** The request withdrew a scheduled cancellation (Keep Pro, or a seat change while one was scheduled). */
  cancellationWithdrawn?: { billingInterval: BillingInterval };
}

/**
 * A seat payment Stripe held (`pending_if_incomplete`): the invoice's own
 * Stripe page, where the owner confirms with the bank or pays with another
 * card, and which of the two it waits for.
 */
export interface BillingHeldPayment {
  url: string | null;
  action: "authenticate" | "update_payment_method" | null;
}

export interface BillingPackQuantityPreviewResult {
  status: "preview";
  currentPackQuantity: number;
  requestedPackQuantity: number;
  currency: string;
  prorationAmount: number;
  recurringAmount: number;
  discountAmount: number;
  promotion: {
    code: string;
    name: string | null;
    percentOff: number | null;
    amountOff: number | null;
    currency: string | null;
  } | null;
  previewToken: string;
  expiresAt: string;
}

interface CheckoutContract {
  lineItems: Array<{ price: string; quantity: number }>;
  metadata: Record<string, string>;
  /**
   * Product analytics only (billing_checkout_*): on the Checkout session,
   * which the webhook reads, never on the subscription (Tenny, #10389).
   */
  analyticsMetadata: Record<string, string>;
  subscriptionData: Stripe.Checkout.SessionCreateParams.SubscriptionData;
}

const RAFT_PRO_SEAT_PRICING_CONTRACT = "raft-pro-seat-v1";

function toNonNegativeInteger(value: unknown, label: string): number | null {
  if (value == null || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return parsed;
}

function toPositiveInteger(value: unknown, label: string): number | null {
  if (value == null || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function toBillingInterval(value: unknown): BillingInterval {
  if (value == null || value === "") return DEFAULT_BILLING_INTERVAL;
  if (value === "monthly" || value === "annual") return value;
  throw new Error("billingInterval must be monthly or annual");
}

/** An entry the client named, `unknown` when it named none or one we do not know. */
export function toBillingEntry(value: unknown): BillingEntry {
  return typeof value === "string" && (BILLING_ENTRIES as readonly string[]).includes(value)
    ? value as BillingEntry
    : "unknown";
}

/** What opened the upgrade dialog, or null when the client named nothing we know (a paywall, older clients). */
function toCheckoutOpenedFrom(value: unknown): CheckoutOpenedFrom | null {
  return typeof value === "string" && (CHECKOUT_OPENED_FROM as readonly string[]).includes(value)
    ? value as CheckoutOpenedFrom
    : null;
}

/**
 * The surface the paywall that opened the upgrade dialog was on, or null when
 * the client named none we know (not a paywall's surface, older clients).
 * Analytics only: an unknown value is dropped, never a failed checkout.
 */
function toCheckoutSurface(value: unknown): PaywallSurface | null {
  return typeof value === "string" && (PAYWALL_SURFACES as readonly string[]).includes(value)
    ? value as PaywallSurface
    : null;
}

/** Product analytics hooks for billing; absent in callers that record nothing. */
export interface BillingProductEventOptions {
  productEvents?: ProductEventSink | null;
}

function toBillingTraceId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(trimmed)) return null;
  return trimmed;
}

function proSeatPriceIdForInterval(
  priceIds: StripePriceIds | Partial<StripePriceIds>,
  billingInterval: BillingInterval,
  pricing: ProPricing,
): string | undefined {
  if (pricing === "person_v2") {
    const id = billingInterval === "annual" ? priceIds.proPersonAnnual : priceIds.proPersonMonthly;
    if (!id) throw new Error(`STRIPE_PRO_PERSON_${billingInterval === "annual" ? "ANNUAL" : "MONTHLY"}_PRICE_ID is not configured`);
    return id;
  }
  return billingInterval === "annual" ? priceIds.proSeatAnnual : priceIds.proSeatMonthly;
}

function buildCheckoutContract(input: BillingCheckoutRequest, userId: string, serverId: string): CheckoutContract {
  const plan = input.targetPlan;
  if (plan !== "pro") {
    throw new Error("targetPlan must be pro");
  }

  const priceIds = getStripePriceIds();
  const billingInterval = toBillingInterval(input.billingInterval ?? input.interval);
  const explicitSeats = toPositiveInteger(input.seatQuantity ?? input.packQuantity ?? input.proPackQuantity, "seatQuantity");
  const requestedHumans = toPositiveInteger(
    input.humanSeatQuantity ?? input.humanSeats ?? input.provisionedHumanSeats,
    "humanSeatQuantity",
  ) ?? 1;
  const requestedAgents = toNonNegativeInteger(
    input.agentSeatQuantity ?? input.agentSeats ?? input.provisionedAgentSeats,
    "agentSeatQuantity",
  ) ?? 0;
  // A new subscription takes the pricing of the day (proPricingConfig); it then keeps its Price.
  const pricing = pricingWithoutSubscription(serverId, currentDate());
  const seatQuantity = explicitSeats ?? calculateProPackQuantity(requestedHumans, requestedAgents, pricing);
  const provisionedAgentSeats = seatQuantity * PRO_AGENT_SEAT_BLOCK_SIZE;
  const billingTraceId = toBillingTraceId(input.billingTraceId);
  let defaultSeatQuantity: number | null = null;
  try {
    defaultSeatQuantity = toPositiveInteger(input.defaultSeatQuantity, "defaultSeatQuantity");
  } catch {
    // Analytics only: a bad value is dropped, never a failed checkout.
  }
  const metadata = {
    pricingContract: RAFT_PRO_SEAT_PRICING_CONTRACT,
    proPricing: pricing,
    serverId,
    userId,
    targetPlan: "pro",
    billingInterval,
    seatQuantity: String(seatQuantity),
    humanSeatQuantity: String(requestedHumans),
    requestedAgentSeats: String(requestedAgents),
    agentSeatBlockQuantity: String(calculateAgentSeatBlockQuantity(requestedAgents)),
    proPackQuantity: String(seatQuantity),
    packQuantity: String(seatQuantity),
    stripeInitialPaidPackQuantity: String(seatQuantity),
    provisionedHumanSeats: String(seatQuantity),
    provisionedAgentSeats: String(provisionedAgentSeats),
    trialFreePackQuantity: "0",
    ...(billingTraceId ? { billingTraceId } : {}),
  };
  const openedFrom = toCheckoutOpenedFrom(input.openedFrom);
  const surface = toCheckoutSurface(input.surface);
  const analyticsMetadata: Record<string, string> = {
    checkoutEntry: toBillingEntry(input.entry),
    ...(defaultSeatQuantity != null ? { defaultSeatQuantity: String(defaultSeatQuantity) } : {}),
    ...(openedFrom ? { checkoutOpenedFrom: openedFrom } : {}),
    ...(surface ? { checkoutSurface: surface } : {}),
  };
  const subscriptionData: Stripe.Checkout.SessionCreateParams.SubscriptionData = {
    metadata,
  };
  const lineItems = [{ price: proSeatPriceIdForInterval(priceIds, billingInterval, pricing)!, quantity: seatQuantity }];
  return {
    lineItems,
    metadata,
    analyticsMetadata,
    subscriptionData,
  };
}

/** billing_checkout_* properties, from the Checkout session metadata (what the webhook gets back). */
function checkoutEventProperties(metadata: Stripe.Metadata) {
  const seatQuantity = Number(metadata.seatQuantity);
  const defaultSeatQuantity = Number(metadata.defaultSeatQuantity);
  const openedFrom = toCheckoutOpenedFrom(metadata.checkoutOpenedFrom);
  const surface = toCheckoutSurface(metadata.checkoutSurface);
  return {
    entry: toBillingEntry(metadata.checkoutEntry),
    billing_interval: normalizeBillingInterval(metadata.billingInterval),
    seat_quantity: Number.isSafeInteger(seatQuantity) ? seatQuantity : 0,
    ...(Number.isSafeInteger(defaultSeatQuantity) && defaultSeatQuantity > 0 ? { default_seat_quantity: defaultSeatQuantity } : {}),
    returning_customer: metadata.returningCustomer === "true",
    ...(openedFrom ? { opened_from: openedFrom } : {}),
    ...(surface ? { surface } : {}),
  };
}

/** billing_prepaid_checkout_* properties, from the prepaid Checkout session metadata. */
function prepaidCheckoutEventProperties(metadata: Stripe.Metadata, fallback: { months: number; seatQuantity: number; renewal: boolean }) {
  const defaultSeatQuantity = Number(metadata.defaultSeatQuantity);
  const openedFrom = toCheckoutOpenedFrom(metadata.checkoutOpenedFrom);
  const surface = toCheckoutSurface(metadata.checkoutSurface);
  return {
    entry: toBillingEntry(metadata.checkoutEntry),
    months: fallback.months,
    seat_quantity: fallback.seatQuantity,
    ...(Number.isSafeInteger(defaultSeatQuantity) && defaultSeatQuantity > 0 ? { default_seat_quantity: defaultSeatQuantity } : {}),
    renewal: fallback.renewal,
    ...(openedFrom ? { opened_from: openedFrom } : {}),
    ...(surface ? { surface } : {}),
  };
}

/** billing_prepaid_seats_checkout_* properties, from the seats Checkout session metadata. */
function prepaidSeatsCheckoutEventProperties(metadata: Stripe.Metadata, seatQuantity: number) {
  const previousSeatQuantity = Number(metadata.previousSeatQuantity);
  const days = parsePrepaidSeatsCheckoutTerms(metadata)?.segments.reduce((sum, segment) => sum + segment.daysLeft, 0) ?? 0;
  const openedFrom = toCheckoutOpenedFrom(metadata.checkoutOpenedFrom);
  return {
    entry: toBillingEntry(metadata.checkoutEntry),
    seat_quantity: seatQuantity,
    previous_seat_quantity: Number.isSafeInteger(previousSeatQuantity) && previousSeatQuantity > 0 ? previousSeatQuantity : 0,
    days,
    ...(openedFrom ? { opened_from: openedFrom } : {}),
  };
}

// ── Prepaid Pro (task #19; prepaidProBilling.ts) ──

export async function getPrepaidOfferForServer(serverId: string, enabled: boolean): Promise<PrepaidOffer> {
  return getPrepaidOffer({ stripe: configuredStripeOrNull(), serverId, enabled });
}

/**
 * A Checkout the owner is sent to: its URL, and whether starting it closed
 * an earlier one of the Server that was still open (the web says the earlier
 * page no longer works; task #proj-commercial:#40).
 */
export interface CheckoutSessionStarted {
  url: string;
  closedEarlier: boolean;
}

/** Owner only, behind pro_prepaid (the route checks both). Returns the Checkout URL. */
export async function createPrepaidCheckoutSession(
  serverId: string,
  userId: string,
  request: Pick<PrepaidCheckoutRequest, "months" | "seatQuantity" | "successUrl" | "cancelUrl"> & { entry?: string; openedFrom?: string; surface?: string; defaultSeatQuantity?: number },
  options: BillingProductEventOptions = {},
): Promise<CheckoutSessionStarted> {
  if (!isStripeConfigured()) throw new PrepaidRequestError(503, "billing_not_configured", "Billing is not configured");
  let defaultSeatQuantity: number | null = null;
  try { defaultSeatQuantity = toPositiveInteger(request.defaultSeatQuantity, "defaultSeatQuantity"); } catch { /* analytics only */ }
  const entry = toBillingEntry(request.entry);
  const openedFrom = toCheckoutOpenedFrom(request.openedFrom);
  const surface = toCheckoutSurface(request.surface);
  const started = await createPrepaidCheckout(getStripe(), serverId, userId, {
    months: request.months, seatQuantity: request.seatQuantity, successUrl: request.successUrl, cancelUrl: request.cancelUrl,
    entry, openedFrom, surface, defaultSeatQuantity,
  });
  // A retry handed its open Checkout back made no session: nothing started.
  if (options.productEvents !== undefined && !started.reused) {
    void recordServerProductEvent(options.productEvents, {
      event: "billing_prepaid_checkout_started",
      userId,
      serverId: serverId as ServerId,
      properties: {
        entry,
        months: started.months,
        seat_quantity: started.seatQuantity,
        ...(defaultSeatQuantity ? { default_seat_quantity: defaultSeatQuantity } : {}),
        renewal: started.renewal,
        ...(openedFrom ? { opened_from: openedFrom } : {}),
        ...(surface ? { surface } : {}),
      },
    });
  }
  return { url: started.url, closedEarlier: started.closedEarlier };
}

function configuredStripeOrNull(): Stripe | null {
  if (!isStripeConfigured()) return null;
  try { return getStripe(); } catch { return null; }
}

/** Seats added to prepaid time mid-period (task #19 PR4; prepaidProSeats.ts): what they cost now. */
export async function getPrepaidSeatsQuoteForServer(serverId: string, enabled: boolean, seatQuantity: number): Promise<PrepaidSeatsQuote> {
  return getPrepaidSeatsQuote({ stripe: configuredStripeOrNull(), serverId, enabled, seatQuantity });
}

/** Owner only, behind pro_prepaid (the route checks both). Returns the Checkout URL. */
export async function createPrepaidSeatsCheckoutSession(
  serverId: string,
  userId: string,
  request: Pick<PrepaidSeatsCheckoutRequest, "seatQuantity" | "successUrl" | "cancelUrl"> & { entry?: string; openedFrom?: string },
  options: BillingProductEventOptions = {},
): Promise<{ url: string; expiresAt: string }> {
  if (!isStripeConfigured()) throw new PrepaidRequestError(503, "billing_not_configured", "Billing is not configured");
  const entry = toBillingEntry(request.entry);
  const openedFrom = toCheckoutOpenedFrom(request.openedFrom);
  const started = await createPrepaidSeatsCheckout(getStripe(), serverId, userId, {
    seatQuantity: request.seatQuantity, successUrl: request.successUrl, cancelUrl: request.cancelUrl, entry, openedFrom,
  });
  if (options.productEvents !== undefined) {
    void recordServerProductEvent(options.productEvents, {
      event: "billing_prepaid_seats_checkout_started",
      userId,
      serverId: serverId as ServerId,
      properties: {
        entry,
        seat_quantity: started.seatQuantity,
        previous_seat_quantity: started.previousSeatQuantity,
        days: started.days,
        ...(openedFrom ? { opened_from: openedFrom } : {}),
      },
    });
  }
  return { url: started.url, expiresAt: started.expiresAt };
}

async function assertStripeBillingSource(serverId: string): Promise<void> {
  if (await hasAppSumoBillingReservation(getDb(), serverId)) {
    throw new Error("Stripe changes are not supported for an AppSumo license. Manage the license in AppSumo or contact support.");
  }
}

export async function createCheckoutSession(
  serverId: string,
  userId: string,
  successUrl: string,
  cancelUrl: string,
  request: BillingCheckoutRequest = {},
  options: BillingProductEventOptions = {},
): Promise<CheckoutSessionStarted> {
  await assertStripeBillingSource(serverId);
  traceBillingEvent("billing.checkout.requested", {
    server_id: serverId,
    billing_trace_id: toBillingTraceId(request.billingTraceId),
    user_id_present: Boolean(userId),
    target_plan: typeof request.targetPlan === "string" ? request.targetPlan : "unknown",
    requested_seat_quantity: request.seatQuantity ?? request.packQuantity ?? request.proPackQuantity ?? null,
    entry: toBillingEntry(request.entry),
    opened_from: toCheckoutOpenedFrom(request.openedFrom),
    ...traceStripeBillingState(),
  });
  try {
    if (!isStripeBillingFlagEnabled()) throw new Error("Billing is not configured (STRIPE_BILLING_ENABLED must be true)");
    // Reject the retired input instead of silently sending a full-price checkout.
    // Empty legacy fields remain equivalent to not providing a code.
    if ("referralCode" in request && request.referralCode != null
      && (typeof request.referralCode !== "string" || request.referralCode.trim() !== "")) {
      throw new Error("Promotion codes must be entered on Stripe Checkout.");
    }
    const code = normalizeCheckoutPromotionCode(request.promotionCode);
    const stripe = getStripe();
    const contract = buildCheckoutContract(request, userId, serverId);
    traceBillingEvent("billing.checkout.contract_built", {
      server_id: serverId,
      billing_trace_id: contract.metadata.billingTraceId ?? null,
      target_plan: contract.metadata.targetPlan,
      billing_interval: contract.metadata.billingInterval,
      pricing_contract: contract.metadata.pricingContract,
      seat_quantity: Number(contract.metadata.seatQuantity),
      requested_human_seats: Number(contract.metadata.humanSeatQuantity),
      requested_agent_seats: Number(contract.metadata.requestedAgentSeats),
      provisioned_human_seats: Number(contract.metadata.provisionedHumanSeats),
      provisioned_agent_seats: Number(contract.metadata.provisionedAgentSeats),
      default_seat_quantity: contract.analyticsMetadata.defaultSeatQuantity ? Number(contract.analyticsMetadata.defaultSeatQuantity) : null,
    });
    const existing = await getSubscription(serverId);
    // One Stripe customer per server: a server that paid prepaid time first
    // (Alipay) subscribes on that customer, so Manage in Stripe lists every
    // invoice (cindyz, task #36). Stripe then sees a returning customer, so
    // first-time-only promotion codes don't apply to it.
    const customerId = existing?.stripeCustomerId ?? await knownStripeCustomerId(serverId);
    // The webhook reads these back from the session when it records the purchase.
    const sessionMetadata = {
      ...contract.metadata,
      ...contract.analyticsMetadata,
      returningCustomer: String(Boolean(customerId)),
    };
    const promotionId = code ? await resolveCheckoutPromotion(stripe, code, {
      customerId: customerId ?? null,
      priceId: contract.lineItems[0].price!,
      interval: contract.metadata.billingInterval === "annual" ? "year" : "month",
      secretKey: process.env.STRIPE_SECRET_KEY ?? "",
    }) : null;
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: "subscription",
      success_url: successUrl,
      cancel_url: cancelUrl,
      client_reference_id: serverId,
      customer: customerId ?? undefined,
      ...(promotionId ? { discounts: [{ promotion_code: promotionId }] } : { allow_promotion_codes: true }),
      line_items: contract.lineItems,
      metadata: sessionMetadata,
      subscription_data: contract.subscriptionData,
    };
    const checkoutAttemptId = await reserveStripeCheckout(getDb(), serverId);
    // An open prepaid Checkout must not complete beside this one (task #19).
    const closedEarlier = await expireOpenPrepaidSessions(stripe, serverId) > 0;
    params.metadata = { ...sessionMetadata, raftCheckoutAttemptId: checkoutAttemptId };
    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create(params, {
        idempotencyKey: `raft-checkout-${checkoutAttemptId}`,
        timeout: 15_000, maxNetworkRetries: 0,
      });
    } catch {
      await markCheckoutAmbiguous(getDb(), { id: checkoutAttemptId, serverId }).catch(() => {});
      // A network failure after dispatch does not prove Stripe created nothing.
      // Do not log provider error text or suggest that retrying is safe.
      throw new CheckoutOutcomeUnknownError();
    }

    if (typeof session.id !== "string" || !session.id.trim()
      || !await markCheckoutKnown(getDb(), { id: checkoutAttemptId, serverId, stripeSessionId: session.id })) {
      await markCheckoutAmbiguous(getDb(), { id: checkoutAttemptId, serverId }).catch(() => {});
      throw new CheckoutOutcomeUnknownError();
    }

    if (!session.url) {
      traceBillingEvent("billing.checkout.session.missing_url", {
        server_id: serverId,
        billing_trace_id: contract.metadata.billingTraceId ?? null,
      });
      throw new CheckoutOutcomeUnknownError();
    }
    traceBillingEvent("billing.checkout.session.created", {
      server_id: serverId,
      billing_trace_id: contract.metadata.billingTraceId ?? null,
      existing_customer_present: Boolean(customerId),
      promotion_codes_enabled: !promotionId,
      stripe_session_url_present: Boolean(session.url),
      line_item_count: contract.lineItems.length,
    });
    if (options.productEvents !== undefined) {
      void recordServerProductEvent(options.productEvents, {
        event: "billing_checkout_started",
        userId,
        serverId: serverId as ServerId,
        properties: checkoutEventProperties(sessionMetadata),
      });
    }
    return { url: session.url, closedEarlier };
  } catch (error) {
    traceBillingEvent("billing.checkout.failed", {
      server_id: serverId,
      billing_trace_id: toBillingTraceId(request.billingTraceId),
      stage: "checkout_session_create",
      ...traceAttrs.error(error),
    });
    throw error;
  }
}

/** Read-only provider verification for a pending AppSumo binding. */
export async function inspectStripeBillingForAppSumo(input: {
  serverId: string; knownCustomerId: string | null; knownSubscriptionId: string | null; knownSessionIds: readonly string[];
}): Promise<StripeCheckoutSafety> {
  let stripe: Stripe;
  try { stripe = getStripe(); } catch { return "unavailable"; }
  // A prepaid Checkout the webhook recorded has its outcome in the table (a
  // live grant keeps the Server Pro, which binding refuses on its own).
  const recordedPrepaidSessions = await recordedPrepaidSessionIds(getDb(), input.knownSessionIds);
  return inspectStripeCheckouts({ stripe, ...input, recordedPrepaidSessions });
}

// ── Existing Subscription Seat Quantity Updates ──

export function subscriptionMetadataForSeatQuantity(
  stripeSub: Stripe.Subscription,
  seatQuantity: number,
  overrides: Partial<Record<string, string>> = {},
): Record<string, string> {
  const metadata = stripeSub.metadata ?? {};
  const provisionedAgentSeats = seatQuantity * PRO_AGENT_SEAT_BLOCK_SIZE;
  return {
    pricingContract: RAFT_PRO_SEAT_PRICING_CONTRACT,
    serverId: overrides.serverId ?? metadata.serverId ?? "",
    userId: overrides.userId ?? metadata.userId ?? "",
    targetPlan: "pro",
    billingInterval: overrides.billingInterval ?? metadata.billingInterval ?? DEFAULT_BILLING_INTERVAL,
    seatQuantity: String(seatQuantity),
    humanSeatQuantity: overrides.humanSeatQuantity ?? metadata.humanSeatQuantity ?? String(seatQuantity),
    requestedAgentSeats: overrides.requestedAgentSeats ?? metadata.requestedAgentSeats ?? "0",
    agentSeatBlockQuantity: String(calculateAgentSeatBlockQuantity(Number(overrides.requestedAgentSeats ?? metadata.requestedAgentSeats ?? 0))),
    provisionedHumanSeats: String(seatQuantity),
    provisionedAgentSeats: String(provisionedAgentSeats),
    proPackQuantity: String(seatQuantity),
    packQuantity: String(seatQuantity),
    stripeInitialPaidPackQuantity: String(seatQuantity),
    trialFreePackQuantity: "0",
  };
}

function getSubscriptionItemByPrice(stripeSub: Stripe.Subscription, priceId: string | undefined): Stripe.SubscriptionItem | null {
  if (!priceId) return null;
  return stripeSub.items.data.find((item) => item.price.id === priceId) ?? null;
}

function getProSeatSubscriptionItem(
  stripeSub: Stripe.Subscription,
  priceIds: Partial<StripePriceIds> = getConfiguredPriceIdsBestEffort(),
): Stripe.SubscriptionItem | null {
  return getSubscriptionItemByPrice(stripeSub, priceIds.proSeatMonthly)
    ?? getSubscriptionItemByPrice(stripeSub, priceIds.proSeatAnnual)
    ?? getSubscriptionItemByPrice(stripeSub, priceIds.proPersonMonthly)
    ?? getSubscriptionItemByPrice(stripeSub, priceIds.proPersonAnnual);
}

function billingIntervalFromPriceId(priceId: string | undefined, priceIds: Partial<StripePriceIds>): BillingInterval | null {
  if (!priceId) return null;
  if (priceId === priceIds.proSeatAnnual || priceId === priceIds.proPersonAnnual) return "annual";
  if (priceId === priceIds.proSeatMonthly || priceId === priceIds.proPersonMonthly) return "monthly";
  return null;
}

function billingIntervalFromStripeSubscription(
  stripeSub: Stripe.Subscription,
  priceIds: Partial<StripePriceIds> = getConfiguredPriceIdsBestEffort(),
): BillingInterval {
  const primaryItem = getProSeatSubscriptionItem(stripeSub, priceIds);
  const priceInterval = billingIntervalFromPriceId(primaryItem?.price.id, priceIds);
  if (priceInterval) return priceInterval;
  const recurringInterval = primaryItem?.price.recurring?.interval;
  if (recurringInterval === "year") return "annual";
  if (recurringInterval === "month") return "monthly";
  return normalizeBillingInterval(stripeSub.metadata?.billingInterval ?? DEFAULT_BILLING_INTERVAL);
}

function hasPendingUpdate(stripeSub: Stripe.Subscription): boolean {
  return stripeSub.pending_update != null;
}

/**
 * The page for a held seat payment: the subscription's latest invoice is the
 * one the update made. Best effort: the update is already held either way, so
 * a failed lookup answers null and the client falls back to Plan & Billing.
 */
async function getHeldSeatPayment(stripe: Stripe, stripeSub: Stripe.Subscription, serverId: string): Promise<BillingHeldPayment | null> {
  const invoiceId = typeof stripeSub.latest_invoice === "string" ? stripeSub.latest_invoice : stripeSub.latest_invoice?.id;
  if (!invoiceId) return null;
  try {
    const invoice = await stripe.invoices.retrieve(invoiceId, { expand: ["payments.data.payment.payment_intent"] });
    // The attempt still open; a failed or canceled one stays on the invoice beside it.
    const intent = invoice.payments?.data
      .filter((payment) => payment.status === "open")
      .map((payment) => payment.payment.payment_intent)
      .find((paymentIntent): paymentIntent is Stripe.PaymentIntent => typeof paymentIntent === "object" && paymentIntent != null);
    const action = intent?.status === "requires_action"
      ? "authenticate"
      : intent?.status === "requires_payment_method" ? "update_payment_method" : null;
    return { url: invoice.hosted_invoice_url ?? null, action };
  } catch (err) {
    traceBillingEvent("billing.seat_update.held_payment_lookup_failed", {
      server_id: serverId,
      invoice_id: invoiceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

const BILLING_SEAT_PREVIEW_TOKEN_VERSION = 1;
const BILLING_SEAT_PREVIEW_TTL_MS = 5 * 60 * 1000;
const BILLING_SEAT_PREVIEW_SIGNATURE_DOMAIN = "raft-billing-seat-preview-v1";
const BILLING_SEAT_PREVIEW_CONFIRM_DOMAIN = "raft-billing-seat-preview-confirm-v1";
const BILLING_SEAT_CHANGE_DOMAIN = "raft-billing-seat-change-v1";
let billingPreviewNow = currentTimeMs;

interface BillingSeatPreviewClaims {
  version: typeof BILLING_SEAT_PREVIEW_TOKEN_VERSION;
  serverId: string;
  userId: string;
  subscriptionId: string;
  itemId: string;
  currentPackQuantity: number;
  requestedPackQuantity: number;
  promotionCodeId: string | null;
  promotionCode: string | null;
  prorationDate: number;
  expiresAtMs: number;
}

export function __setBillingPreviewClockForTests(now: () => number): void {
  billingPreviewNow = now;
}

export function __resetBillingPreviewClockForTests(): void {
  billingPreviewNow = currentTimeMs;
}

function getBillingPreviewSigningSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret) throw new Error("Billing preview signing is not configured (JWT_SECRET missing)");
  return secret;
}

function signBillingSeatPreviewClaims(claims: BillingSeatPreviewClaims): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = createHmac("sha256", getBillingPreviewSigningSecret())
    .update(`${BILLING_SEAT_PREVIEW_SIGNATURE_DOMAIN}.${payload}`)
    .digest("base64url");
  return `${payload}.${signature}`;
}

function billingSeatPreviewConfirmIdempotencyKey(
  previewToken: unknown,
  operation: "reactivate" | "quantity",
): string {
  if (typeof previewToken !== "string") {
    throw new Error("Seat update preview is invalid or expired");
  }
  const digest = createHmac("sha256", getBillingPreviewSigningSecret())
    .update(`${BILLING_SEAT_PREVIEW_CONFIRM_DOMAIN}.${operation}.${previewToken}`)
    .digest("hex");
  return `billing-seat-preview-${operation}-${digest}`;
}

/**
 * One key per intended seat change, not per preview: a retry of the same
 * change (a new preview after a timeout) collapses on Stripe's side and cannot
 * charge twice. A retry whose params differ (proration date, actor) is
 * Stripe's idempotency error, settled by re-reading the subscription.
 */
function billingSeatChangeIdempotencyKey(
  serverId: string,
  subscriptionId: string,
  currentPackQuantity: number,
  requestedPackQuantity: number,
): string {
  const digest = createHmac("sha256", getBillingPreviewSigningSecret())
    .update(`${BILLING_SEAT_CHANGE_DOMAIN}.quantity.${serverId}.${subscriptionId}.${currentPackQuantity}.${requestedPackQuantity}`)
    .digest("hex");
  return `billing-seat-change-quantity-${digest}`;
}

function isBillingSeatPreviewClaims(value: unknown): value is BillingSeatPreviewClaims {
  if (!value || typeof value !== "object") return false;
  const claims = value as Partial<BillingSeatPreviewClaims>;
  return claims.version === BILLING_SEAT_PREVIEW_TOKEN_VERSION
    && typeof claims.serverId === "string"
    && typeof claims.userId === "string"
    && typeof claims.subscriptionId === "string"
    && typeof claims.itemId === "string"
    && Number.isInteger(claims.currentPackQuantity)
    && Number.isInteger(claims.requestedPackQuantity)
    && (claims.promotionCodeId === null || typeof claims.promotionCodeId === "string")
    && (claims.promotionCode === null || typeof claims.promotionCode === "string")
    && Number.isInteger(claims.prorationDate)
    && Number.isInteger(claims.expiresAtMs);
}

function verifyBillingSeatPreviewToken(value: unknown): BillingSeatPreviewClaims {
  if (typeof value !== "string" || value.length < 32 || value.length > 4096) {
    throw new Error("Seat update preview is invalid or expired");
  }
  const dotIndex = value.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === value.length - 1) {
    throw new Error("Seat update preview is invalid or expired");
  }
  try {
    const payload = value.slice(0, dotIndex);
    const suppliedSignatureText = value.slice(dotIndex + 1);
    const suppliedSignature = Buffer.from(suppliedSignatureText, "base64url");
    const payloadBytes = Buffer.from(payload, "base64url");
    // Bind the exact encoded text, not just the decoded bytes: Node's base64url
    // decoder tolerates non-canonical spellings (unused low bits, stray padding,
    // '+'/'/' in place of '-'/'_'), which would otherwise let an altered token
    // pass timingSafeEqual and mint duplicate idempotency representations of one
    // signed claim.
    if (
      suppliedSignature.toString("base64url") !== suppliedSignatureText
      || payloadBytes.toString("base64url") !== payload
    ) {
      throw new Error();
    }
    const expectedSignature = createHmac("sha256", getBillingPreviewSigningSecret())
      .update(`${BILLING_SEAT_PREVIEW_SIGNATURE_DOMAIN}.${payload}`)
      .digest();
    if (suppliedSignature.length !== expectedSignature.length || !timingSafeEqual(suppliedSignature, expectedSignature)) {
      throw new Error();
    }
    const claims = JSON.parse(payloadBytes.toString("utf8")) as unknown;
    if (!isBillingSeatPreviewClaims(claims) || billingPreviewNow() >= claims.expiresAtMs) {
      throw new Error();
    }
    return claims;
  } catch {
    throw new Error("Seat update preview is invalid or expired");
  }
}

function normalizePromotionCode(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw new Error("Promotion code must be a string");
  const code = value.trim();
  if (!/^[A-Za-z0-9-]{1,128}$/.test(code)) throw new Error("Promotion code is invalid");
  return code;
}

function stripeCustomerId(customer: string | Stripe.Customer | Stripe.DeletedCustomer): string {
  return typeof customer === "string" ? customer : customer.id;
}

function promotionCoupon(promotionCode: Stripe.PromotionCode): Stripe.Coupon {
  const coupon = promotionCode.promotion.coupon;
  if (!coupon || typeof coupon === "string" || "deleted" in coupon) {
    throw new Error("Promotion code is invalid or expired");
  }
  return coupon;
}

function promotionAllowsSeatUpdates(promotionCode: Stripe.PromotionCode, coupon: Stripe.Coupon): boolean {
  return promotionCode.metadata?.raft_use === "seat_update"
    || coupon.metadata?.raft_use === "seat_update";
}

function validateSeatUpdatePromotionCode(
  promotionCode: Stripe.PromotionCode,
  expectedCode: string,
  customerId: string,
  proSeatItem: Stripe.SubscriptionItem,
): Stripe.Coupon {
  const nowSeconds = Math.floor(billingPreviewNow() / 1000);
  const coupon = promotionCoupon(promotionCode);
  if (!promotionCode.active
    || promotionCode.code.toLowerCase() !== expectedCode.toLowerCase()
    || (promotionCode.expires_at != null && promotionCode.expires_at <= nowSeconds)
    || (promotionCode.max_redemptions != null && promotionCode.times_redeemed >= promotionCode.max_redemptions)
    || !coupon.valid
    || (coupon.redeem_by != null && coupon.redeem_by <= nowSeconds)
    || (coupon.max_redemptions != null && coupon.times_redeemed >= coupon.max_redemptions)) {
    throw new Error("Promotion code is invalid or expired");
  }
  if (promotionCode.customer && stripeCustomerId(promotionCode.customer) !== customerId) {
    throw new Error("Promotion code is not valid for this customer");
  }
  if (promotionCode.customer_account) {
    throw new Error("Promotion code is not valid for this customer");
  }
  if (promotionCode.restrictions.first_time_transaction) {
    throw new Error("First-purchase promotion codes cannot be used for seat updates");
  }
  if (promotionCode.restrictions.minimum_amount != null
    || Object.keys(promotionCode.restrictions.currency_options ?? {}).length > 0) {
    throw new Error("Minimum-purchase promotion codes cannot be used for seat updates");
  }
  if (!promotionAllowsSeatUpdates(promotionCode, coupon)) {
    throw new Error("Promotion code is not valid for seat updates");
  }
  const restrictedProducts = coupon.applies_to?.products ?? [];
  const priceProduct = proSeatItem.price.product;
  const priceProductId = typeof priceProduct === "string" ? priceProduct : priceProduct?.id;
  if (restrictedProducts.length > 0 && (!priceProductId || !restrictedProducts.includes(priceProductId))) {
    throw new Error("Promotion code does not apply to Pro seats");
  }
  return coupon;
}

async function resolveSeatUpdatePromotionCode(
  stripe: Stripe,
  code: string,
  customerId: string,
  proSeatItem: Stripe.SubscriptionItem,
): Promise<{ promotionCode: Stripe.PromotionCode; coupon: Stripe.Coupon }> {
  const customerScopedResult = await stripe.promotionCodes.list({
    active: true,
    code,
    customer: customerId,
    expand: ["data.promotion.coupon"],
    limit: 1,
  });
  let promotionCode = customerScopedResult.data.find((candidate) => candidate.code.toLowerCase() === code.toLowerCase()
    && candidate.customer != null
    && stripeCustomerId(candidate.customer) === customerId);
  if (!promotionCode) {
    const publicResult = await stripe.promotionCodes.list({
      active: true,
      code,
      expand: ["data.promotion.coupon"],
      limit: 100,
    });
    promotionCode = publicResult.data.find((candidate) => candidate.code.toLowerCase() === code.toLowerCase()
      && candidate.customer == null
      && candidate.customer_account == null);
  }
  if (!promotionCode) throw new Error("Promotion code is invalid or expired");
  return {
    promotionCode,
    coupon: validateSeatUpdatePromotionCode(promotionCode, code, customerId, proSeatItem),
  };
}

async function retrieveSeatUpdatePromotionCode(
  stripe: Stripe,
  promotionCodeId: string,
  expectedCode: string,
  customerId: string,
  proSeatItem: Stripe.SubscriptionItem,
): Promise<Stripe.PromotionCode> {
  const promotionCode = await stripe.promotionCodes.retrieve(promotionCodeId, {
    expand: ["promotion.coupon"],
  });
  if (promotionCode.id !== promotionCodeId) throw new Error("Promotion code is invalid or expired");
  validateSeatUpdatePromotionCode(promotionCode, expectedCode, customerId, proSeatItem);
  return promotionCode;
}

function subscriptionHasDiscounts(stripeSub: Stripe.Subscription, proSeatItem: Stripe.SubscriptionItem): boolean {
  return (Array.isArray(stripeSub.discounts) && stripeSub.discounts.length > 0)
    || (Array.isArray(proSeatItem.discounts) && proSeatItem.discounts.length > 0);
}

function prorationAmountFromInvoice(invoice: Stripe.Invoice): number {
  return invoice.lines.data.reduce((total, line) => {
    if (line.parent?.type !== "subscription_item_details" || line.parent.subscription_item_details?.proration !== true) {
      return total;
    }
    const taxAmount = (line.taxes ?? []).reduce((sum, tax) => sum + tax.amount, 0);
    return total + line.amount + taxAmount;
  }, 0);
}

function discountAmountFromInvoice(invoice: Stripe.Invoice): number {
  return (invoice.total_discount_amounts ?? []).reduce((total, discount) => total + discount.amount, 0);
}

/** A seat change below the seats the server uses now; the same code and sentence as prepaid checkout's. */
function seatQuantityBelowUsage(minimum: number): RefusalError {
  return new RefusalError(400, {
    code: "seat_quantity_below_usage",
    error: `This server uses ${minimum} ${minimum === 1 ? "seat" : "seats"} now, so choose at least ${minimum}.`,
  });
}

/**
 * The paid seat increase: Stripe creates and pays the proration invoice inside
 * the request, which can take longer than the 5 s of other subscription
 * mutations (vortexus 2026-11, two 500s at 5.2 s). Its own timeout, no retries.
 */
const SEAT_INCREASE_REQUEST_OPTIONS = { timeout: 15_000, maxNetworkRetries: 0 } as const satisfies Stripe.RequestOptions;
const SEAT_CHANGE_UNSETTLED_TTL_SECONDS = 120;

function seatChangeUnsettledKey(serverId: string): string {
  return `billing:seat-change-unsettled:${serverId}`;
}

/** A seat increase whose outcome Stripe has not answered yet: no other seat change until it settles. */
async function markSeatChangeUnsettled(serverId: string): Promise<void> {
  if (!isRedisAvailable()) return;
  try {
    await getRedis().set(seatChangeUnsettledKey(serverId), "1", "EX", SEAT_CHANGE_UNSETTLED_TTL_SECONDS);
  } catch (error) {
    traceBillingEvent("billing.seat_update.unsettled_mark_failed", { server_id: serverId, ...traceAttrs.error(error) });
  }
}

async function assertSeatChangeSettled(serverId: string): Promise<void> {
  if (!isRedisAvailable()) return;
  let unsettled = false;
  try {
    unsettled = (await getRedis().exists(seatChangeUnsettledKey(serverId))) > 0;
  } catch (error) {
    // Best effort: the per-change idempotency key is what keeps a retry from charging twice.
    traceBillingEvent("billing.seat_update.unsettled_check_failed", { server_id: serverId, ...traceAttrs.error(error) });
  }
  if (unsettled) {
    throw new RefusalError(409, {
      code: "seat_change_processing",
      error: "Stripe is still processing your last seat change. Wait two minutes, then check Plan & Billing before you try again.",
    });
  }
}

/**
 * Why a seat increase's outcome is unknown, or null when Stripe answered it.
 * - `timeout`: no answer; Stripe may still apply it.
 * - `server_error`: a Stripe 5xx, whose outcome Stripe calls indeterminate.
 * - `key_in_use`: Stripe is still running the first request with this key (409).
 * - `key_reused`: the key was used before with other parameters (an
 *   `idempotency_error`), e.g. the same change confirmed from a newer preview.
 * - `replayed`: Stripe answered with the stored result (success or 5xx) of an
 *   earlier use of the key, marked `Idempotent-Replayed: true`.
 * Stripe keeps a key for at least 24 h, so the last two block this exact change for that long.
 */
type SeatUpdateUnknownReason = "timeout" | "server_error" | "key_in_use" | "key_reused" | "replayed";

function seatUpdateUnknownReason(error: unknown): SeatUpdateUnknownReason | null {
  if (!error || typeof error !== "object") return null;
  const { type, statusCode, code, headers } = error as { type?: unknown; statusCode?: unknown; code?: unknown; headers?: unknown };
  if (type === "StripeConnectionError") return "timeout";
  if (statusCode === 409 || code === "idempotency_key_in_use") return "key_in_use";
  if (type === "StripeIdempotencyError") return "key_reused";
  if (type === "StripeAPIError" || (typeof statusCode === "number" && statusCode >= 500)) {
    return idempotentReplayed(headers) ? "replayed" : "server_error";
  }
  return null;
}

function idempotentReplayed(headers: unknown): boolean {
  return Boolean(headers && typeof headers === "object" && (headers as Record<string, unknown>)["idempotent-replayed"] === "true");
}

/** Stripe marks a response it replayed from an earlier request with the same idempotency key. */
function stripeResponseReplayed(resource: unknown): boolean {
  return idempotentReplayed((resource as { lastResponse?: { headers?: unknown } } | null)?.lastResponse?.headers);
}

function seatChangeAlreadySubmitted(): RefusalError {
  return new RefusalError(409, {
    code: "seat_change_already_submitted",
    error: "You already sent this exact seat change in the last 24 hours, and Stripe won't take it twice. Plan & Billing shows the seats you have now. To add these seats today, contact support.",
  });
}

function stripeErrorType(error: unknown): string | null {
  const type = error && typeof error === "object" ? (error as { type?: unknown }).type : undefined;
  return typeof type === "string" ? type : null;
}

export async function previewProPackQuantityUpdate(
  serverId: string,
  userId: string,
  request: BillingPackQuantityRequest,
): Promise<BillingPackQuantityPreviewResult> {
  await assertStripeBillingSource(serverId);
  traceBillingEvent("billing.seat_update.preview_requested", {
    server_id: serverId,
    user_id_present: Boolean(userId),
    requested_seat_quantity: traceRequestedSeatQuantity(request),
    promotion_code_present: request.promotionCode != null && request.promotionCode !== "",
    ...traceStripeBillingState(),
  });
  try {
    if (!isStripeBillingFlagEnabled()) throw new Error("Billing is not configured (STRIPE_BILLING_ENABLED must be true)");
    const requestedPackQuantity = toPositiveInteger(
      request.seatQuantity ?? request.packQuantity ?? request.proPackQuantity,
      "seatQuantity",
    );
    if (!requestedPackQuantity) throw new Error("seatQuantity is required");
    const promotionCodeInput = normalizePromotionCode(request.promotionCode);
    const sub = await getSubscription(serverId);
    if (!sub || !isEntitlingStatus(sub.status)) throw new Error("Server does not have an active Pro subscription");
    if (sub.plan !== "pro") throw new Error("Server does not have a Pro subscription");
    const currentPackQuantity = Math.max(1, sub.proPackQuantity);
    if (requestedPackQuantity <= currentPackQuantity) {
      throw new Error("Seat update preview is only available when adding seats");
    }
    // The subscription's own pricing, as the confirm below counts it (Tenny, #proj-commercial:#35).
    const usage = await getServerBillingUsage(getDb(), serverId, sub.proPricing);
    const minimumSeatQuantity = Math.max(1, Math.ceil(usage.universalSeats));
    if (requestedPackQuantity < minimumSeatQuantity) throw seatQuantityBelowUsage(minimumSeatQuantity);
    // Refuse before pricing, not only at confirm, while a seat change is unsettled.
    await assertSeatChangeSettled(serverId);
    const stripe = getStripe();
    const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
    if (hasPendingUpdate(stripeSub)) throw new Error("A seat update is already pending Stripe payment confirmation");
    const proSeatItem = getProSeatSubscriptionItem(stripeSub, getStripePriceIds());
    if (!proSeatItem) throw new Error("Server does not have a Pro Seat subscription item");
    if ((proSeatItem.quantity ?? 0) !== currentPackQuantity) {
      throw new Error("Seat update changed after preview; review the latest price before confirming");
    }
    const customerId = stripeCustomerId(stripeSub.customer);
    if (promotionCodeInput && subscriptionHasDiscounts(stripeSub, proSeatItem)) {
      throw new Error("This subscription already has a discount; it will not be replaced automatically");
    }
    const resolvedPromotion = promotionCodeInput
      ? await resolveSeatUpdatePromotionCode(stripe, promotionCodeInput, customerId, proSeatItem)
      : null;
    const discounts = resolvedPromotion
      ? [{ promotion_code: resolvedPromotion.promotionCode.id }]
      : undefined;
    const prorationDate = Math.floor(billingPreviewNow() / 1000);
    const items = [{ id: proSeatItem.id, quantity: requestedPackQuantity }];
    // Confirm withdraws a scheduled end before adding seats (shouldReactivate), so price it
    // as kept: Stripe has no upcoming invoice for a subscription set to end and answers
    // invoice_upcoming_none (#triage:#817).
    const keep = stripeSub.cancel_at_period_end ? { cancel_at_period_end: false } : {};
    const nextInvoice = await stripe.invoices.createPreview({
      customer: customerId,
      subscription: sub.stripeSubscriptionId,
      ...(discounts ? { discounts } : {}),
      subscription_details: {
        items,
        proration_behavior: "always_invoice",
        proration_date: prorationDate,
        ...keep,
      },
    });
    const recurringInvoice = await stripe.invoices.createPreview({
      customer: customerId,
      subscription: sub.stripeSubscriptionId,
      ...(discounts ? { discounts } : {}),
      preview_mode: "recurring",
      subscription_details: { items, ...keep },
    });
    if (nextInvoice.currency !== recurringInvoice.currency) {
      throw new Error("Stripe returned inconsistent preview currencies");
    }
    const expiresAtMs = billingPreviewNow() + BILLING_SEAT_PREVIEW_TTL_MS;
    const claims: BillingSeatPreviewClaims = {
      version: BILLING_SEAT_PREVIEW_TOKEN_VERSION,
      serverId,
      userId,
      subscriptionId: sub.stripeSubscriptionId,
      itemId: proSeatItem.id,
      currentPackQuantity,
      requestedPackQuantity,
      promotionCodeId: resolvedPromotion?.promotionCode.id ?? null,
      promotionCode: resolvedPromotion?.promotionCode.code ?? null,
      prorationDate,
      expiresAtMs,
    };
    return {
      status: "preview",
      currentPackQuantity,
      requestedPackQuantity,
      currency: nextInvoice.currency,
      prorationAmount: prorationAmountFromInvoice(nextInvoice),
      recurringAmount: recurringInvoice.total,
      discountAmount: discountAmountFromInvoice(recurringInvoice),
      promotion: resolvedPromotion
        ? {
            code: resolvedPromotion.promotionCode.code,
            name: resolvedPromotion.coupon.name,
            percentOff: resolvedPromotion.coupon.percent_off,
            amountOff: resolvedPromotion.coupon.amount_off,
            currency: resolvedPromotion.coupon.currency,
          }
        : null,
      previewToken: signBillingSeatPreviewClaims(claims),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  } catch (error) {
    traceBillingEvent("billing.seat_update.preview_failed", {
      server_id: serverId,
      requested_seat_quantity: traceRequestedSeatQuantity(request),
      ...traceAttrs.error(error),
    });
    throw error;
  }
}

export async function updateProPackQuantity(
  serverId: string,
  userId: string,
  request: BillingPackQuantityRequest,
): Promise<BillingPackQuantityUpdateResult> {
  await assertStripeBillingSource(serverId);
  traceBillingEvent("billing.seat_update.requested", {
    server_id: serverId,
    user_id_present: Boolean(userId),
    requested_seat_quantity: traceRequestedSeatQuantity(request),
    entry: toBillingEntry(request.entry),
    requested_human_seats: request.humanSeatQuantity ?? request.humanSeats ?? request.provisionedHumanSeats ?? null,
    requested_agent_seats: request.agentSeatQuantity ?? request.agentSeats ?? request.provisionedAgentSeats ?? null,
    ...traceStripeBillingState(),
  });
  try {
    // Passive refresh may project a different payer from Stripe metadata.
    // Finish it before this mutation takes its user and Server locks.
    if (isStripeBillingFlagEnabled()) await getSubscription(serverId);
    const result = await withServerSubscriptionMutation(serverId, () => applyProPackQuantityUpdate(serverId, userId, request), { userId });
    traceBillingEvent("billing.seat_update.completed", {
      server_id: serverId,
      status: result.status,
      current_seat_quantity: result.currentPackQuantity,
      requested_seat_quantity: result.requestedPackQuantity,
    });
    return result;
  } catch (error) {
    traceBillingEvent("billing.seat_update.failed", {
      server_id: serverId,
      requested_seat_quantity: traceRequestedSeatQuantity(request),
      ...traceAttrs.error(error),
    });
    throw error;
  }
}

async function applyProPackQuantityUpdate(
  serverId: string,
  userId: string,
  request: BillingPackQuantityRequest,
): Promise<BillingPackQuantityUpdateResult> {
  if (!isStripeBillingFlagEnabled()) throw new Error("Billing is not configured (STRIPE_BILLING_ENABLED must be true)");
  const requestedSeatQuantity = toPositiveInteger(request.seatQuantity ?? request.packQuantity ?? request.proPackQuantity, "seatQuantity") ?? null;
  const requestedHumanSeatQuantity = toPositiveInteger(
    request.humanSeatQuantity ?? request.humanSeats ?? request.provisionedHumanSeats,
    "humanSeatQuantity",
  );
  const requestedAgentSeats = requestedSeatQuantity != null
    ? requestedSeatQuantity * PRO_AGENT_SEAT_BLOCK_SIZE
    : toNonNegativeInteger(
      request.agentSeatQuantity ?? request.agentSeats ?? request.provisionedAgentSeats,
      "agentSeatQuantity",
    );
  const promotionCodeInput = normalizePromotionCode(request.promotionCode);
  if (promotionCodeInput && request.previewToken == null) {
    throw new Error("Preview the promotion code before confirming the seat update");
  }
  const previewClaims = request.previewToken == null
    ? null
    : verifyBillingSeatPreviewToken(request.previewToken);
  if (previewClaims && promotionCodeInput
    && previewClaims.promotionCode?.toLowerCase() !== promotionCodeInput.toLowerCase()) {
    throw new Error("Seat update preview is invalid or expired");
  }

  const sub = await readSubscription(serverId);
  if (!sub || !isEntitlingStatus(sub.status)) {
    throw new Error("Server does not have an active Pro subscription");
  }
  if (sub.plan !== "pro") {
    throw new Error("Server does not have a Pro subscription");
  }
  if (previewClaims && (previewClaims.serverId !== serverId
    || previewClaims.userId !== userId
    || previewClaims.subscriptionId !== sub.stripeSubscriptionId)) {
    throw new Error("Seat update preview is invalid or expired");
  }

  // The subscription's own pricing (its Stripe Price), not the server default (task #proj-commercial:#35).
  const pricing = sub.proPricing;
  const currentHumanSeats = Math.max(1, sub.provisionedHumanSeats);
  const currentAgentSeats = Math.max(0, sub.provisionedAgentSeats);
  const currentPackQuantity = Math.max(1, sub.proPackQuantity);
  const requestedPackQuantity = requestedSeatQuantity
    ?? (requestedHumanSeatQuantity == null && requestedAgentSeats == null
      ? null
      : calculateProPackQuantity(requestedHumanSeatQuantity ?? currentHumanSeats, requestedAgentSeats ?? currentAgentSeats, pricing));
  if (!requestedPackQuantity) {
    throw new Error("seatQuantity is required");
  }
  if (previewClaims && previewClaims.requestedPackQuantity !== requestedPackQuantity) {
    throw new Error("Seat update preview is invalid or expired");
  }
  const usage = await getServerBillingUsage(getDb(), serverId, pricing);
  const minimumSeatQuantity = Math.max(1, Math.ceil(usage.universalSeats));
  if (requestedPackQuantity < minimumSeatQuantity) throw seatQuantityBelowUsage(minimumSeatQuantity);
  await assertSeatChangeSettled(serverId);
  const currentPeriodEnd = sub.currentPeriodEnd;
  const stripe = getStripe();
  const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
  const shouldReactivate = sub.cancelAtPeriodEnd || stripeSub.cancel_at_period_end;
  const priceIds = getStripePriceIds();
  const proSeatItem = getProSeatSubscriptionItem(stripeSub, priceIds);
  if (proSeatItem) {
    const nextPackQuantity = requestedPackQuantity;
    if (nextPackQuantity > currentPackQuantity && hasPendingUpdate(stripeSub)) {
      throw new Error("A seat update is already pending Stripe payment confirmation");
    }
    let confirmedPromotionCodeId: string | null = null;
    if (previewClaims) {
      if (nextPackQuantity <= currentPackQuantity
        || previewClaims.currentPackQuantity !== currentPackQuantity
        || previewClaims.itemId !== proSeatItem.id
        || (proSeatItem.quantity ?? 0) !== previewClaims.currentPackQuantity) {
        throw new Error("Seat update changed after preview; review the latest price before confirming");
      }
      if (previewClaims.promotionCodeId) {
        if (!previewClaims.promotionCode || subscriptionHasDiscounts(stripeSub, proSeatItem)) {
          throw new Error("Seat update changed after preview; review the latest price before confirming");
        }
        const customerId = stripeCustomerId(stripeSub.customer);
        const promotionCode = await retrieveSeatUpdatePromotionCode(
          stripe,
          previewClaims.promotionCodeId,
          previewClaims.promotionCode,
          customerId,
          proSeatItem,
        );
        confirmedPromotionCodeId = promotionCode.id;
      }
    }
    if (nextPackQuantity === currentPackQuantity) {
      if (shouldReactivate) {
        const reactivated = await stripe.subscriptions.update(sub.stripeSubscriptionId, {
          cancel_at_period_end: false,
          metadata: {
            ...stripeSub.metadata,
            reactivatedByUserId: userId,
            reactivatedAt: new Date().toISOString(),
          },
        });
        await syncStripeSubscriptionProjection(reactivated, {
          serverId,
          userId,
        });
        return {
          status: "reactivated",
          currentPackQuantity,
          requestedPackQuantity: nextPackQuantity,
          effectiveAt: "current",
          currentPeriodEnd: getPeriodEnd(reactivated) ?? currentPeriodEnd,
          cancellationWithdrawn: { billingInterval: billingIntervalFromStripeSubscription(reactivated, priceIds) },
        };
      }
      return {
        status: "unchanged",
        currentPackQuantity,
        requestedPackQuantity: nextPackQuantity,
        effectiveAt: "current",
        currentPeriodEnd,
      };
    }
    let stripeSubForQuantityUpdate = stripeSub;
    if (shouldReactivate) {
      stripeSubForQuantityUpdate = await stripe.subscriptions.update(sub.stripeSubscriptionId, {
        cancel_at_period_end: false,
        metadata: {
          ...stripeSub.metadata,
          reactivatedByUserId: userId,
          reactivatedAt: new Date().toISOString(),
        },
      }, previewClaims ? {
        idempotencyKey: billingSeatPreviewConfirmIdempotencyKey(request.previewToken, "reactivate"),
      } : undefined);
      await syncStripeSubscriptionProjection(stripeSubForQuantityUpdate, {
        serverId,
        userId,
      });
    }
    const withdrawn = shouldReactivate
      ? { cancellationWithdrawn: { billingInterval: billingIntervalFromStripeSubscription(stripeSubForQuantityUpdate, priceIds) } }
      : {};
    if (nextPackQuantity < currentPackQuantity) {
      const updated = await stripe.subscriptions.update(sub.stripeSubscriptionId, {
        items: [{ id: proSeatItem.id, quantity: nextPackQuantity }],
        metadata: subscriptionMetadataForSeatQuantity(stripeSubForQuantityUpdate, nextPackQuantity, {
          serverId,
          userId,
          billingInterval: billingIntervalFromStripeSubscription(stripeSubForQuantityUpdate, priceIds),
          humanSeatQuantity: String(requestedHumanSeatQuantity ?? nextPackQuantity),
          requestedAgentSeats: String(requestedAgentSeats ?? 0),
        }),
        proration_behavior: "create_prorations",
      });
      await syncStripeSubscriptionProjection(updated, {
        serverId,
        userId,
      });
      return {
        status: "updated",
        currentPackQuantity,
        requestedPackQuantity: nextPackQuantity,
        effectiveAt: "current",
        currentPeriodEnd: getPeriodEnd(updated) ?? currentPeriodEnd,
        ...withdrawn,
      };
    }
    // Stripe's own item quantity, not our row: the row can lag behind Stripe.
    const stripePackQuantity = proSeatItem.quantity ?? currentPackQuantity;
    const idempotencyKey = billingSeatChangeIdempotencyKey(serverId, sub.stripeSubscriptionId, stripePackQuantity, nextPackQuantity);
    let updated: Stripe.Subscription | undefined;
    let unknownReason: SeatUpdateUnknownReason | null = null;
    try {
      updated = await withTraceChildSpan(
        "server.billing.stripe_request",
        { surface: "server", kind: "client", attrs: { endpoint: "subscriptions.update", operation: "seat_increase" } },
        () => stripe.subscriptions.update(sub.stripeSubscriptionId, {
          items: [{ id: proSeatItem.id, quantity: nextPackQuantity }],
          metadata: subscriptionMetadataForSeatQuantity(stripeSubForQuantityUpdate, nextPackQuantity, {
            serverId,
            userId,
            billingInterval: billingIntervalFromStripeSubscription(stripeSubForQuantityUpdate, priceIds),
            humanSeatQuantity: String(requestedHumanSeatQuantity ?? nextPackQuantity),
            requestedAgentSeats: String(requestedAgentSeats ?? 0),
          }),
          ...(confirmedPromotionCodeId ? { discounts: [{ promotion_code: confirmedPromotionCodeId }] } : {}),
          payment_behavior: "pending_if_incomplete",
          proration_behavior: "always_invoice",
          ...(previewClaims ? { proration_date: previewClaims.prorationDate } : {}),
        }, { ...SEAT_INCREASE_REQUEST_OPTIONS, idempotencyKey }),
        {
          onSuccess: (result) => ({
            outcome: stripeResponseReplayed(result) ? "replayed" : hasPendingUpdate(result) ? "pending_payment" : "ok",
          }),
          onError: (error) => ({ outcome: seatUpdateUnknownReason(error) ?? "error", stripe_error_type: stripeErrorType(error) }),
        },
      );
    } catch (error) {
      const reason = seatUpdateUnknownReason(error);
      if (!reason) throw error;
      unknownReason = reason;
    }
    if (!unknownReason && stripeResponseReplayed(updated)) unknownReason = "replayed";
    if (unknownReason) {
      // Stripe may have applied (and charged) it: never a failure the owner retries into a second charge.
      traceBillingEvent("billing.seat_update.unknown", { server_id: serverId, reason: unknownReason });
      const processing: BillingPackQuantityUpdateResult = {
        status: "processing",
        currentPackQuantity,
        requestedPackQuantity: nextPackQuantity,
        effectiveAt: "after_payment",
        currentPeriodEnd,
        ...withdrawn,
      };
      let reread: Stripe.Subscription;
      try {
        reread = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
      } catch (rereadError) {
        traceBillingEvent("billing.seat_update.reread", { server_id: serverId, outcome: "reread_failed", ...traceAttrs.error(rereadError) });
        await markSeatChangeUnsettled(serverId);
        return processing;
      }
      const rereadItem = reread.items.data.find((item) => item.id === proSeatItem.id);
      if (rereadItem?.quantity === nextPackQuantity) {
        traceBillingEvent("billing.seat_update.reread", { server_id: serverId, outcome: "applied" });
        await syncStripeSubscriptionProjection(reread, { serverId, userId });
        return {
          status: "updated",
          currentPackQuantity,
          requestedPackQuantity: nextPackQuantity,
          effectiveAt: "current",
          currentPeriodEnd: getPeriodEnd(reread) ?? currentPeriodEnd,
          ...withdrawn,
        };
      }
      if (!hasPendingUpdate(reread)) {
        if (unknownReason === "key_reused" || unknownReason === "replayed") {
          // An earlier use of this key settled without this change: Stripe will not run it again for 24 h.
          traceBillingEvent("billing.seat_update.reread", { server_id: serverId, outcome: "already_submitted" });
          throw seatChangeAlreadySubmitted();
        }
        traceBillingEvent("billing.seat_update.reread", { server_id: serverId, outcome: "processing" });
        await markSeatChangeUnsettled(serverId);
        return processing;
      }
      traceBillingEvent("billing.seat_update.reread", { server_id: serverId, outcome: "pending_payment" });
      updated = reread;
    }
    // Set by the update or the re-read: every other path above returned or threw.
    if (!updated) throw new Error("Seat update returned no subscription");
    if (hasPendingUpdate(updated)) {
      const heldPayment = await getHeldSeatPayment(stripe, updated, serverId);
      return {
        status: "pending_payment",
        currentPackQuantity,
        requestedPackQuantity: nextPackQuantity,
        effectiveAt: "after_payment",
        currentPeriodEnd,
        ...(heldPayment ? { heldPayment } : {}),
        ...withdrawn,
      };
    }
    return {
      status: "pending_webhook",
      currentPackQuantity,
      requestedPackQuantity: nextPackQuantity,
      effectiveAt: "after_payment",
      currentPeriodEnd,
      ...withdrawn,
    };
  }
  throw new Error("Server does not have a Pro Seat subscription item");
}

// ── Customer Portal ──

const BILLING_PORTAL_UNAVAILABLE = "billing_portal_unavailable";

export async function createPortalSession(
  serverId: string,
  returnUrl: string,
): Promise<string> {
  await assertStripeBillingSource(serverId);
  traceBillingEvent("billing.portal.requested", {
    server_id: serverId,
    ...traceStripeBillingState(),
  });
  if (!isStripeBillingFlagEnabled()) throw new Error("Billing is not configured (STRIPE_BILLING_ENABLED must be true)");
  const stripe = getStripe();
  // The customer the server paid as: its subscription's, else the one its
  // latest prepaid (Alipay) Checkout created (task #36). No subscription is
  // needed: the portal is where invoices and billing details are.
  const customer = await knownStripeCustomerId(serverId);
  if (!customer) {
    traceBillingEvent("billing.portal.rejected", { server_id: serverId, reason: "missing_customer" });
    throw new RefusalError(409, { code: BILLING_PORTAL_UNAVAILABLE, error: "This server has not paid through Stripe yet, so there are no invoices to show." });
  }
  let session: Stripe.BillingPortal.Session;
  try {
    session = await stripe.billingPortal.sessions.create({ customer, return_url: returnUrl });
  } catch (error) {
    // Stripe's message and param name the customer: neither is answered,
    // logged or traced (as checkout); only the class and Stripe's code.
    const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : null;
    traceBillingEvent("billing.portal.failed", { server_id: serverId, ...traceAttrs.error(error), stripe_error_code: code });
    if (code === "resource_missing") {
      throw new RefusalError(409, { code: BILLING_PORTAL_UNAVAILABLE, error: "Stripe no longer has this server's billing record. Contact support for past invoices." });
    }
    throw new Error("Stripe did not open the billing portal");
  }
  traceBillingEvent("billing.portal.session.created", {
    server_id: serverId,
    stripe_portal_url_present: Boolean(session.url),
  });
  return session.url;
}

/**
 * What Stripe will charge for the subscription, for Plan & Billing's Billing
 * card (owners only; task #13, #proj-commercial): the brand and last four of a
 * card, the last four of a bank account, or just the kind. Never the number,
 * never stored. The subscription's own method first, else the customer's
 * default for invoices, as Stripe picks it. `null` when there is none.
 */
export type BillingPaymentMethodSummary =
  | { type: "card"; brand: string; last4: string; expMonth: number; expYear: number }
  | { type: "bank_account"; last4: string | null; bankName: string | null }
  | { type: string };

function summarizePaymentMethod(method: Stripe.PaymentMethod | string | null | undefined): BillingPaymentMethodSummary | null {
  if (!method || typeof method === "string") return null;
  if (method.type === "card" && method.card) {
    return { type: "card", brand: method.card.brand, last4: method.card.last4, expMonth: method.card.exp_month, expYear: method.card.exp_year };
  }
  if (method.type === "us_bank_account" && method.us_bank_account) {
    return { type: "bank_account", last4: method.us_bank_account.last4 ?? null, bankName: method.us_bank_account.bank_name ?? null };
  }
  if (method.type === "sepa_debit" && method.sepa_debit) {
    return { type: "bank_account", last4: method.sepa_debit.last4 ?? null, bankName: null };
  }
  return { type: method.type };
}

export async function getSubscriptionPaymentMethod(serverId: string): Promise<BillingPaymentMethodSummary | null> {
  // A read: an AppSumo license or a server without Stripe simply has none to show.
  if (!isStripeConfigured()) return null;
  const sub = await getSubscription(serverId);
  if (!sub) return null;
  try {
    const stripeSub = await getStripe().subscriptions.retrieve(sub.stripeSubscriptionId, {
      expand: ["default_payment_method", "customer.invoice_settings.default_payment_method"],
    });
    const customer = typeof stripeSub.customer === "string" || "deleted" in stripeSub.customer ? null : stripeSub.customer;
    const summary = summarizePaymentMethod(stripeSub.default_payment_method)
      ?? summarizePaymentMethod(customer?.invoice_settings?.default_payment_method);
    traceBillingEvent("billing.payment_method.read", {
      server_id: serverId,
      payment_method_type: summary?.type ?? "none",
    });
    return summary;
  } catch (error) {
    traceBillingEvent("billing.payment_method.failed", {
      server_id: serverId,
      ...traceAttrs.error(error),
    });
    throw error;
  }
}

export async function cancelSubscriptionAtPeriodEnd(
  serverId: string,
  userId: string,
): Promise<{ status: "scheduled_period_end"; currentPeriodEnd: Date | null; seatQuantity: number; billingInterval: BillingInterval }> {
  if (isStripeBillingFlagEnabled()) await getSubscription(serverId);
  return withServerSubscriptionMutation(serverId, async () => {
    await assertStripeBillingSource(serverId);
    traceBillingEvent("billing.cancel.requested", {
      server_id: serverId,
      user_id_present: Boolean(userId),
      ...traceStripeBillingState(),
    });
    try {
      if (!isStripeBillingFlagEnabled()) throw new Error("Billing is not configured (STRIPE_BILLING_ENABLED must be true)");
      const sub = await readSubscription(serverId);
      if (!sub || !isEntitlingStatus(sub.status)) {
        traceBillingEvent("billing.cancel.rejected", {
          server_id: serverId,
          reason: "missing_entitling_subscription",
          subscription_status: sub?.status ?? "none",
        });
        throw new Error("Server does not have an active Pro subscription");
      }

      const stripe = getStripe();
      const stripeSub = await stripe.subscriptions.update(sub.stripeSubscriptionId, {
        cancel_at_period_end: true,
        metadata: {
          cancelRequestedByUserId: userId,
          cancelRequestedAt: new Date().toISOString(),
        },
      });
      await syncStripeSubscriptionProjection(stripeSub, {
        serverId,
        userId,
      });
      traceBillingEvent("billing.cancel.scheduled", {
        server_id: serverId,
        cancel_at_period_end: true,
        current_period_end_present: Boolean(getPeriodEnd(stripeSub) ?? sub.currentPeriodEnd),
      });
      return {
        status: "scheduled_period_end",
        currentPeriodEnd: getPeriodEnd(stripeSub) ?? sub.currentPeriodEnd,
        // For billing_cancellation_scheduled.
        seatQuantity: Math.max(1, sub.proPackQuantity),
        billingInterval: billingIntervalFromStripeSubscription(stripeSub),
      };
    } catch (error) {
      traceBillingEvent("billing.cancel.failed", {
        server_id: serverId,
        ...traceAttrs.error(error),
      });
      throw error;
    }
  }, { userId });
}

/** Acquire all projection FK targets once, in stable order, before Server. */
async function lockSubscriptionUsers(
  tx: DatabaseExecutor,
  userIds: readonly (string | null | undefined)[],
  strength: "key share" | "no key update" = "key share",
  noWait = false,
): Promise<void> {
  const ids = [...new Set(userIds.filter((id): id is string => Boolean(id)))].sort();
  if (ids.length) await tx.select({ id: users.id }).from(users).where(inArray(users.id, ids)).orderBy(users.id).for(strength, noWait ? { noWait: true } : undefined);
}

/** All application subscription mutations use the projection's Server row fence.
 * Stripe calls deliberately hold this short transaction (Tenny cb8fef31): 5s
 * per provider request, no retries; competing database lock waits are bounded.
 * Projection savepoints join the ambient connection rather than self-locking.
 */
async function withServerSubscriptionMutation<T>(
  serverId: string,
  work: () => Promise<T>,
  actor?: { userId: string; restoringDeletion?: true },
): Promise<T> {
  const inheritedTransaction = isInTransaction();
  const run = () => getDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    if (actor) {
      // Projection writes explicitly attribute these mutations to this user.
      // Take the FK lock before Server, never while a deletion holding the
      // user row could be waiting to write a Computer audit on that Server.
      // Restoration also excludes new deletion writers on the same user.
      await lockSubscriptionUsers(tx, [actor.userId], actor.restoringDeletion ? "no key update" : "key share", inheritedTransaction);
    }
    const [server] = await tx.select({ id: servers.id }).from(servers).where(eq(servers.id, serverId)).for("update");
    if (!server) throw new Error("Subscription Server no longer exists");
    return work();
  });
  if (billingAfterCommit.getStore()) return run();
  const afterCommit = new Map<string, () => Promise<void>>();
  const result = await billingAfterCommit.run(afterCommit, run);
  // Await external delivery only after the owning transaction releases locks.
  for (const deliver of afterCommit.values()) {
    try { await deliver(); } catch { traceBillingEvent("billing.projection.after_commit_pending", { server_id: serverId }); }
  }
  return result;
}

/** Capture only the exact subscription the deletion request selected, never its replacement. */
export async function cancelSubscriptionForAccountDeletion(
  serverId: string,
  userId: string,
  stripeSubscriptionId: string,
  requestId: string,
): Promise<AccountDeletionSubscriptionSnapshot | null> {
  return withServerSubscriptionMutation(serverId, async () => {
    await assertStripeBillingSource(serverId);
    if (!isStripeBillingFlagEnabled()) throw new Error("Billing is not configured");
    const [current] = await getDb().select({ id: subscriptions.stripeSubscriptionId }).from(subscriptions)
      .where(eq(subscriptions.serverId, serverId)).limit(1);
    if (current?.id !== stripeSubscriptionId) return null;
    const stripe = getStripe();
    const live = await stripe.subscriptions.retrieve(stripeSubscriptionId);
    // Someone already chose cancellation: that decision is not this request's.
    if (live.id !== stripeSubscriptionId || !isEntitlingStatus(mapStripeStatus(live.status)) || live.cancel_at_period_end) return null;
    const changed = await stripe.subscriptions.update(stripeSubscriptionId, {
      cancel_at_period_end: true,
      metadata: { cancelRequestedByUserId: userId, cancelRequestedAt: new Date().toISOString() },
    }, { idempotencyKey: `account-deletion-cancel-${requestId}-${serverId}` });
    // A projection failure must not discard the provider's cancellation proof.
    try { await getDb().transaction(() => syncStripeSubscriptionProjection(changed, { serverId, userId })); }
    catch { traceBillingEvent("billing.deletion_cancel.projection_failed", { server_id: serverId }); }
    if (changed.id !== stripeSubscriptionId || !changed.cancel_at_period_end
      || !Number.isSafeInteger(changed.canceled_at) || changed.canceled_at === null || changed.canceled_at < 0) return null;
    return { stripeSubscriptionId, canceledAt: changed.canceled_at };
  }, { userId });
}

async function deletionRequesterStillOwnsServer(serverId: string, userId: string): Promise<boolean> {
  const [owner] = await getDb().select({ id: users.id }).from(serverMembers)
    .innerJoin(users, and(eq(users.id, serverMembers.userId), isNull(users.retiredAt)))
    .innerJoin(servers, and(eq(servers.id, serverMembers.serverId), isNull(servers.deletedAt), eq(servers.kind, "normal")))
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId), eq(serverMembers.role, "owner"))).limit(1);
  return !!owner;
}

/**
 * Undo only this request's still-current cancellation (task #182). Undefined
 * snapshot is the explicit legacy compatibility path; a null time in a NEW
 * snapshot never falls back to it. Stripe reads and updates are separate API
 * calls: this checks current state, not a provider-side compare-and-swap.
 */
export async function resumeSubscriptionAfterCancelledDeletion(
  serverId: string,
  userId: string,
  snapshot?: AccountDeletionSubscriptionSnapshot,
): Promise<SubscriptionRestorationResult> {
  const skipped = (reason: string): SubscriptionRestorationResult => {
    traceBillingEvent("billing.cancel.undo_skipped", { server_id: serverId, reason });
    console.info("[Billing] Account-deletion subscription not automatically restored", { serverId, reason });
    return "not_restored";
  };
  if (snapshot && (!Number.isSafeInteger(snapshot.canceledAt) || snapshot.canceledAt === null || snapshot.canceledAt < 0)) return skipped("missing_cancellation_snapshot");
  try {
    return await withServerSubscriptionMutation(serverId, async () => {
        const [pending] = await getDb().select({ id: accountDeletionRequests.id }).from(accountDeletionRequests)
          .where(and(eq(accountDeletionRequests.userId, userId), eq(accountDeletionRequests.state, "pending"))).limit(1);
        if (pending) return skipped("new_deletion_pending");
        await assertStripeBillingSource(serverId);
        if (!isStripeBillingFlagEnabled()) return skipped("billing_unavailable");
        if (!await deletionRequesterStillOwnsServer(serverId, userId)) return skipped("not_current_owner");
        const [current] = await getDb().select({ id: subscriptions.stripeSubscriptionId }).from(subscriptions)
          .where(eq(subscriptions.serverId, serverId)).limit(1);
        const id = current?.id;
        if (!id || (snapshot && id !== snapshot.stripeSubscriptionId)) return skipped("subscription_changed");
        const stripe = getStripe();
        const live = await stripe.subscriptions.retrieve(id);
        const resumable = snapshot ? live.status === "active" : isEntitlingStatus(mapStripeStatus(live.status));
        if (live.id !== id || !resumable || !live.cancel_at_period_end) return skipped("not_resumable_scheduled_cancellation");
        if (snapshot && live.canceled_at !== snapshot.canceledAt) return skipped("cancellation_changed");
        if (!await deletionRequesterStillOwnsServer(serverId, userId)) return skipped("not_current_owner");
        const [afterRead] = await getDb().select({ id: subscriptions.stripeSubscriptionId }).from(subscriptions).where(eq(subscriptions.serverId, serverId)).limit(1);
        if (afterRead?.id !== id) return skipped("subscription_changed");
        await stripe.subscriptions.update(id, {
          cancel_at_period_end: false,
          metadata: { cancelRequestedByUserId: "", cancelRequestedAt: "", resumedAfterDeletionCancelAt: new Date().toISOString() },
        });
        // Readback detects obvious anomalies, not an overwritten external decision.
        const confirmed = await stripe.subscriptions.retrieve(id);
        if (confirmed.id !== id || confirmed.cancel_at_period_end || confirmed.cancel_at != null || confirmed.status !== live.status) {
          traceBillingEvent("billing.cancel.undo_readback_unconfirmed", { server_id: serverId });
          return "unknown";
        }
        // A failed projection is not evidence that Stripe failed. Roll back
        // that savepoint only; the provider has already confirmed restoration.
        try { await getDb().transaction(() => syncStripeSubscriptionProjection(confirmed, { serverId, userId })); }
        catch { traceBillingEvent("billing.cancel.undo_projection_pending", { server_id: serverId }); }
        traceBillingEvent("billing.cancel.undone", { server_id: serverId, reason: "account_deletion_cancelled" });
        return "restored";
    }, { userId, restoringDeletion: true });
  } catch {
    traceBillingEvent("billing.cancel.undo_outcome_unknown", { server_id: serverId });
    return "unknown";
  }
}

// ── Subscription CRUD ──

/** A cache-only read for a mutation that already owns its user/Server fence. */
async function readSubscription(serverId: string) {
  const [row] = await getDb().select().from(subscriptions).where(eq(subscriptions.serverId, serverId));
  return row ?? null;
}

export async function getSubscription(serverId: string) {
  const row = await readSubscription(serverId);
  if (!row) return null;
  // Provider-backed refresh runs before callers acquire mutation locks.
  if (row.status === "active" && row.currentPeriodEnd && new Date(row.currentPeriodEnd) < new Date()) {
    await refreshSubscriptionStatus(row);
    return readSubscription(serverId);
  }
  return row;
}

export async function refreshSubscriptionForServer(serverId: string): Promise<void> {
  if (!isStripeConfigured()) {
    traceBillingEvent("billing.subscription_refresh.skipped", {
      server_id: serverId,
      reason: "stripe_not_configured",
      ...traceStripeBillingState(),
    });
    return;
  }
  const db = getDb();
  const [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.serverId, serverId));
  if (!sub) {
    traceBillingEvent("billing.subscription_refresh.skipped", {
      server_id: serverId,
      reason: "missing_subscription",
    });
    return;
  }
  await refreshSubscriptionStatus(sub);
}

function shouldRefreshSubscriptionProjection(sub: typeof subscriptions.$inferSelect, now: Date): boolean {
  if (sub.status !== "active" && sub.status !== "past_due") return false;
  if (sub.currentPeriodEnd && sub.currentPeriodEnd < now) return true;
  return sub.updatedAt < new Date(now.getTime() - PASSIVE_SUBSCRIPTION_REFRESH_MS);
}

export async function refreshSubscriptionForServerIfStale(serverId: string, now: Date = new Date()): Promise<void> {
  if (!isStripeConfigured()) {
    traceBillingEvent("billing.subscription_refresh.skipped", {
      server_id: serverId,
      reason: "stripe_not_configured",
      ...traceStripeBillingState(),
    });
    return;
  }
  const db = getDb();
  const [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.serverId, serverId));
  if (!sub || !shouldRefreshSubscriptionProjection(sub, now)) {
    traceBillingEvent("billing.subscription_refresh.skipped", {
      server_id: serverId,
      reason: sub ? "not_stale" : "missing_subscription",
    });
    return;
  }
  await refreshSubscriptionStatus(sub);
}

/** Rows a sweep run refreshes at most; the next hour takes the rest, oldest first. */
export const STALE_SUBSCRIPTION_SWEEP_LIMIT = 50;
/** A renewal webhook normally lands within minutes of the period end; give it an hour. */
const STALE_SUBSCRIPTION_SWEEP_GRACE_MS = 60 * 60 * 1000;

export interface StaleSubscriptionSweepResult {
  checked: number;
  changed: number;
  failed: number;
  skipped?: "stripe_not_configured";
}

/**
 * Hourly backstop for a subscription row whose period ended without the
 * renewal or cancellation webhook reaching us (#proj-commercial:#35: three
 * `past_due` rows Stripe had canceled in August kept Pro, because the passive
 * refresh above runs only when a member does something). Re-reads each from
 * Stripe through the same projection as every other refresh, so a canceled
 * subscription moves its Server to Free with the usual downgrade countdown.
 * Only Stripe ids (`sub_`): manual grants have nothing to re-read. Runs in the
 * maintenance cycle, which one replica claims per run (maintenanceCycle.ts).
 */
export async function sweepStaleSubscriptions(now: Date = new Date()): Promise<StaleSubscriptionSweepResult> {
  if (!isStripeConfigured()) {
    traceBillingEvent("billing.stale_subscription_sweep.skipped", {
      reason: "stripe_not_configured",
      ...traceStripeBillingState(),
    });
    return { checked: 0, changed: 0, failed: 0, skipped: "stripe_not_configured" };
  }
  const db = getDb();
  const candidates = await db
    .select()
    .from(subscriptions)
    .where(and(
      inArray(subscriptions.status, ["active", "past_due"]),
      lt(subscriptions.currentPeriodEnd, new Date(now.getTime() - STALE_SUBSCRIPTION_SWEEP_GRACE_MS)),
      like(subscriptions.stripeSubscriptionId, "sub\\_%"),
    ))
    .orderBy(asc(subscriptions.currentPeriodEnd))
    .limit(STALE_SUBSCRIPTION_SWEEP_LIMIT);
  let changed = 0;
  let failed = 0;
  for (const sub of candidates) {
    // refreshSubscriptionStatus never throws; the read-back is guarded so one
    // row's failure cannot stop the rest.
    let outcome: SubscriptionRefreshOutcome = "failed";
    let after: { status: string; currentPeriodEnd: Date | null } | undefined;
    try {
      outcome = await refreshSubscriptionStatus(sub);
      [after] = await db
        .select({ status: subscriptions.status, currentPeriodEnd: subscriptions.currentPeriodEnd })
        .from(subscriptions)
        .where(eq(subscriptions.serverId, sub.serverId));
    } catch (err) {
      outcome = "failed";
      console.error(`[Billing] Stale subscription sweep failed for server ${sub.serverId}:`, err);
    }
    const rowChanged = outcome === "refreshed" && after != null
      && (after.status !== sub.status || !sameTimestamp(after.currentPeriodEnd, sub.currentPeriodEnd));
    if (outcome !== "refreshed") failed += 1;
    if (rowChanged) changed += 1;
    traceBillingEvent("billing.stale_subscription_sweep.row", {
      server_id: sub.serverId,
      old_status: sub.status,
      new_status: after?.status ?? sub.status,
      outcome,
      changed: rowChanged,
    });
  }
  const result = { checked: candidates.length, changed, failed };
  traceBillingEvent("billing.stale_subscription_sweep.completed", result);
  if (candidates.length > 0) {
    console.log(`[Billing] Stale subscription sweep: checked ${result.checked}, changed ${result.changed}, failed ${result.failed}`);
  }
  return result;
}

type SubscriptionRefreshOutcome = "refreshed" | "failed" | "skipped";

/**
 * Verify subscription status with Stripe and update local record.
 * Used by billing reads and stale entitlement checks to recover from missed
 * Stripe webhooks before making local plan/capacity decisions. Never throws.
 */
async function refreshSubscriptionStatus(sub: typeof subscriptions.$inferSelect): Promise<SubscriptionRefreshOutcome> {
  if (!isStripeConfigured()) {
    traceBillingEvent("billing.subscription_refresh.skipped", {
      server_id: sub.serverId,
      reason: "stripe_not_configured",
      ...traceStripeBillingState(),
    });
    return "skipped";
  }

  try {
    traceBillingEvent("billing.subscription_refresh.started", {
      server_id: sub.serverId,
      subscription_status: sub.status,
      stripe_subscription_present: Boolean(sub.stripeSubscriptionId),
    });
    const stripe = getStripe();
    const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
    await syncStripeSubscriptionProjection(stripeSub, {
      serverId: sub.serverId,
      fallbackPlan: sub.plan as PaidBillingPlan,
    });
    traceBillingEvent("billing.subscription_refresh.completed", {
      server_id: sub.serverId,
      stripe_subscription_present: true,
    });
    return "refreshed";
  } catch (err) {
    traceBillingEvent("billing.subscription_refresh.failed", {
      server_id: sub.serverId,
      ...traceAttrs.error(err),
    });
    console.error(`[Billing] Failed to refresh subscription for server ${sub.serverId}:`, err);
    return "failed";
  }
}

// ── [UNUSED] Extra-Agent Quantity Sync ──
// Agent seats are no longer billed or synced separately.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function _unusedSyncAgentQuantity() { /* see git history */ }

// ── Helpers ──

const STRIPE_STATUS_MAP: Record<string, "active" | "past_due" | "canceled" | "incomplete"> = {
  active: "active",
  past_due: "past_due",
  canceled: "canceled",
  incomplete: "incomplete",
  incomplete_expired: "canceled",
  trialing: "active",
  unpaid: "past_due",
};

function mapStripeStatus(status: string): "active" | "past_due" | "canceled" | "incomplete" {
  return STRIPE_STATUS_MAP[status] || "incomplete";
}

function isEntitlingStatus(status: "active" | "past_due" | "canceled" | "incomplete"): boolean {
  return status === "active" || status === "past_due";
}

function isStripeSubscriptionScheduledToCancel(stripeSub: Stripe.Subscription): boolean {
  if (stripeSub.cancel_at_period_end) return true;
  return stripeSub.status !== "canceled" && stripeSub.cancel_at != null;
}

function sameTimestamp(a: Date | null | undefined, b: Date | null | undefined): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}

/** Extract current_period_end from a Stripe subscription (lives on items in v20+). */
function getPeriodEnd(stripeSub: Stripe.Subscription): Date | null {
  const firstItem = stripeSub.items.data[0];
  if (firstItem?.current_period_end) {
    return new Date(firstItem.current_period_end * 1000);
  }
  return null;
}

function getPeriodStart(stripeSub: Stripe.Subscription): Date | null {
  const firstItem = stripeSub.items.data[0];
  if (firstItem?.current_period_start) {
    return new Date(firstItem.current_period_start * 1000);
  }
  return null;
}

function metadataInt(metadata: Stripe.Metadata | undefined, key: string): number | null {
  const value = metadata?.[key];
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function metadataPlan(metadata: Stripe.Metadata | undefined): PaidBillingPlan | null {
  const plan = metadata?.targetPlan ?? metadata?.plan;
  return plan === "pro" ? plan : null;
}

function getStripeCustomerId(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value === "object" && "id" in value && typeof value.id === "string") return value.id;
  return null;
}

function inferPlanFromItems(stripeSub: Stripe.Subscription, priceIds: Partial<StripePriceIds>): PaidBillingPlan | null {
  const priceIdSet = new Set(stripeSub.items.data.map((item) => item.price.id));
  const ours = [priceIds.proSeatMonthly, priceIds.proSeatAnnual, priceIds.proPersonMonthly, priceIds.proPersonAnnual];
  if (ours.some((id) => id && priceIdSet.has(id))) return "pro";
  return null;
}

function getConfiguredPriceIdsBestEffort(): Partial<StripePriceIds> {
  return {
    proSeatMonthly: process.env.STRIPE_PRO_SEAT_MONTHLY_PRICE_ID?.trim(),
    proSeatAnnual: process.env.STRIPE_PRO_SEAT_ANNUAL_PRICE_ID?.trim(),
    proPersonMonthly: optionalEnv("STRIPE_PRO_PERSON_MONTHLY_PRICE_ID"),
    proPersonAnnual: optionalEnv("STRIPE_PRO_PERSON_ANNUAL_PRICE_ID"),
  };
}

function buildProjectionFromStripeSubscription(stripeSub: Stripe.Subscription, fallbackPlan?: PaidBillingPlan | null) {
  const metadata = stripeSub.metadata;
  const priceIds = getConfiguredPriceIdsBestEffort();
  const plan = metadataPlan(metadata) ?? inferPlanFromItems(stripeSub, priceIds) ?? fallbackPlan;
  if (!plan) return null;

  const proSeatItem = getProSeatSubscriptionItem(stripeSub, priceIds);
  const billingInterval = billingIntervalFromStripeSubscription(stripeSub, priceIds);
  const isSeatContract = metadata?.pricingContract === RAFT_PRO_SEAT_PRICING_CONTRACT
    || proSeatItem != null;
  if (!isSeatContract) return null;

  const seatQuantity = Math.max(
    1,
    proSeatItem?.quantity
      ?? metadataInt(metadata, "seatQuantity")
      ?? metadataInt(metadata, "proPackQuantity")
      ?? metadataInt(metadata, "packQuantity")
      ?? 1,
  );
  return {
    plan,
    billingInterval,
    stripeProPackItemId: proSeatItem?.id ?? null,
    provisionedHumanSeats: seatQuantity,
    provisionedAgentSeats: seatQuantity * PRO_AGENT_SEAT_BLOCK_SIZE,
    proPackQuantity: seatQuantity,
    // No recognised seat item: report what the subscription is on instead.
    proPricing: projectedProPricing(stripeSub.id, proSeatItem?.price.id ?? stripeSub.items.data.map((item) => item.price.id).join(","), priceIds),
    trialFreePackQuantity: 0,
    firstPackTrialEndsAt: null,
  };
}

/** Extract subscription ID from an Invoice (parent.subscription_details in v20+). */
function getInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const subDetails = invoice.parent?.subscription_details;
  if (!subDetails) return null;
  const sub = subDetails.subscription;
  if (typeof sub === "string") return sub;
  if (sub && typeof sub === "object" && "id" in sub) return sub.id;
  return null;
}

// ── Cancel subscription on server deletion ──

/**
 * Cancel a server's Stripe subscription (if any) when the server is deleted.
 * Local record removal is intentionally owned by deleteServer's transaction so
 * it commits atomically with the server tombstone.
 */
export async function cancelSubscriptionForDeletedServer(serverId: string): Promise<void> {
  const db = getDb();
  const [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.serverId, serverId));
  if (!sub) return; // No subscription — nothing to cancel
  await cancelStripeSubscriptionOfDeletedServer(serverId, sub.stripeSubscriptionId);
}

/**
 * Cancels a deleted server's Stripe subscription now, best effort (failures
 * are logged, never thrown). For a caller that read the subscription before
 * its transaction removed the local row with the tombstone (deleteServer, the
 * account deletion cleanup).
 */
export async function cancelStripeSubscriptionOfDeletedServer(serverId: string, stripeSubscriptionId: string): Promise<void> {
  return withServerSubscriptionMutation(serverId, async () => {
    if (isStripeConfigured()) {
      try {
        const stripe = getStripe();
        await stripe.subscriptions.cancel(stripeSubscriptionId);
        console.log(`[Billing] Canceled Stripe subscription ${stripeSubscriptionId} for deleted server ${serverId}`);
      } catch (err) {
        console.error(`[Billing] Failed to cancel Stripe subscription for server ${serverId}:`, err);
        // Deletion remains best-effort at the provider boundary. The local row is
        // removed atomically with the server tombstone by deleteServer.
      }
    }
  });
}

// ── Webhook Handling ──

export function constructWebhookEvent(payload: Buffer, signature: string): Stripe.Event {
  if (!isStripeBillingFlagEnabled()) throw new Error("Billing is not configured (STRIPE_BILLING_ENABLED must be true)");
  const stripe = getStripe();
  const secret = process.env.STRIPE_WEBHOOK_SECRET!;
  return stripe.webhooks.constructEvent(payload, signature, secret);
}

const WEBHOOK_PROCESSING_STALE_MS = 5 * 60 * 1000;

/**
 * Process a Stripe webhook event with idempotency protection.
 * Only processed events are final; stale processing claims can be retried.
 */
export async function handleWebhookEvent(event: Stripe.Event, options: BillingProductEventOptions = {}): Promise<void> {
  // One closing event per delivery: its type, outcome and duration; never the payload or Stripe's ids.
  const startedAt = currentTimeMs();
  let outcome: "processed" | "duplicate" | "skipped" | "failed" = "failed";
  try {
    outcome = await processWebhookEvent(event, options);
  } finally {
    traceBillingEvent("billing.webhook.handled", { event_type: event.type, outcome, duration_ms: currentTimeMs() - startedAt });
  }
}

async function processWebhookEvent(event: Stripe.Event, options: BillingProductEventOptions): Promise<"processed" | "duplicate" | "skipped"> {
  traceBillingEvent("billing.webhook.received", {
    event_type: event.type,
    stripe_event_id_present: Boolean(event.id),
  });
  const db = getDb();

  const now = new Date();
  const processingToken = randomUUID();
  let ownsClaim = false;
  const [claimed] = await db.insert(webhookEvents).values({
    id: event.id,
    type: event.type,
    status: "processing",
    processingToken,
    processedAt: now,
  }).onConflictDoNothing().returning({ id: webhookEvents.id });
  if (claimed) {
    ownsClaim = true;
    traceBillingEvent("billing.webhook.claim.created", {
      event_type: event.type,
      stripe_event_id_present: true,
    });
  } else {
    const [existing] = await db
      .select({
        status: webhookEvents.status,
        processedAt: webhookEvents.processedAt,
      })
      .from(webhookEvents)
      .where(eq(webhookEvents.id, event.id));

    if (!existing || existing.status === "processed") {
      traceBillingEvent("billing.webhook.duplicate_skipped", {
        event_type: event.type,
        existing_status: existing?.status ?? "missing",
      });
      console.log(`[Billing] Skipping duplicate webhook event ${event.id} (${event.type})`);
      return "duplicate";
    }

    const staleCutoff = new Date(Date.now() - WEBHOOK_PROCESSING_STALE_MS);
    if (existing.processedAt >= staleCutoff) {
      traceBillingEvent("billing.webhook.concurrent_skipped", {
        event_type: event.type,
        existing_status: existing.status,
      });
      console.log(`[Billing] Skipping concurrent webhook event ${event.id} (${event.type})`);
      return "skipped";
    }

    const [reclaimed] = await db
      .update(webhookEvents)
      .set({
        type: event.type,
        processingToken,
        processedAt: now,
      })
      .where(and(
        eq(webhookEvents.id, event.id),
        eq(webhookEvents.status, "processing"),
        lt(webhookEvents.processedAt, staleCutoff),
      ))
      .returning({ id: webhookEvents.id });

    if (!reclaimed) {
      traceBillingEvent("billing.webhook.reclaim_lost", { event_type: event.type });
      console.log(`[Billing] Skipping concurrently reclaimed webhook event ${event.id} (${event.type})`);
      return "skipped";
    }
    ownsClaim = true;
    traceBillingEvent("billing.webhook.claim.reclaimed", {
      event_type: event.type,
      stale_claim: true,
    });

    console.log(`[Billing] Reclaimed stale webhook event ${event.id} (${event.type})`);
  }

  if (!ownsClaim) {
    traceBillingEvent("billing.webhook.claim.missing", { event_type: event.type });
    console.warn(`[Billing] Webhook event ${event.id} (${event.type}) had no owned processing claim`);
    return "skipped";
  }

  let purchase: CheckoutPurchase | null = null;
  let prepaid: PrepaidCheckoutRecorded | null = null;
  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        if (isPrepaidCheckoutSession(session)) prepaid = await handlePrepaidCheckoutCompleted(session);
        else purchase = await handleCheckoutCompleted(session, event.id);
        break;
      }
      case "charge.refunded":
        await handleChargeRefunded(event.data.object as Stripe.Charge);
        break;
      case "invoice.paid":
        await handleInvoicePaid(event.data.object as Stripe.Invoice, event.id);
        break;
      case "invoice.payment_failed":
        await handleInvoicePaymentFailed(event.data.object as Stripe.Invoice, event.id);
        break;
      case "customer.subscription.updated":
        await handleSubscriptionUpdated(event.data.object as Stripe.Subscription, event.id);
        break;
      case "customer.subscription.deleted":
        await handleSubscriptionDeleted(event.data.object as Stripe.Subscription, event.id);
        break;
    }
    const [processed] = await db
      .update(webhookEvents)
      .set({
        type: event.type,
        status: "processed",
        processingToken: null,
        processedAt: new Date(),
      })
      .where(and(
        eq(webhookEvents.id, event.id),
        eq(webhookEvents.status, "processing"),
        eq(webhookEvents.processingToken, processingToken),
      ))
      .returning({ id: webhookEvents.id });
    if (!processed) {
      traceBillingEvent("billing.webhook.claim_lost_after_processing", {
        event_type: event.type,
      });
      console.warn(`[Billing] Webhook event ${event.id} (${event.type}) was processed but its claim was no longer owned`);
    }
    traceBillingEvent("billing.webhook.processed", {
      event_type: event.type,
      claim_marked_processed: Boolean(processed),
    });
    // Only once the claim is ours and processed: a retried event never records twice.
    if (purchase && processed && options.productEvents !== undefined) {
      void recordServerProductEvent(options.productEvents, {
        event: "billing_checkout_completed",
        userId: purchase.userId,
        serverId: purchase.serverId,
        properties: checkoutEventProperties(purchase.metadata),
      });
    }
    if (prepaid?.serverId && processed && options.productEvents !== undefined) {
      // Seats added mid-period: their own event.
      void recordServerProductEvent(options.productEvents, prepaid.kind === "seats" ? {
        event: "billing_prepaid_seats_checkout_completed",
        userId: prepaid.userId,
        serverId: prepaid.serverId as ServerId,
        properties: { ...prepaidSeatsCheckoutEventProperties(prepaid.metadata, prepaid.seatQuantity), result: prepaid.result },
      } : {
        event: "billing_prepaid_checkout_completed",
        userId: prepaid.userId,
        serverId: prepaid.serverId as ServerId,
        properties: { ...prepaidCheckoutEventProperties(prepaid.metadata, prepaid), result: prepaid.result },
      });
    }
    return "processed";
  } catch (err) {
    traceBillingEvent("billing.webhook.failed", {
      event_type: event.type,
      ...traceAttrs.error(err),
    });
    await db.delete(webhookEvents).where(and(
      eq(webhookEvents.id, event.id),
      eq(webhookEvents.status, "processing"),
      eq(webhookEvents.processingToken, processingToken),
    ));
    throw err;
  }
}

interface CheckoutPurchase {
  serverId: ServerId;
  userId: string | null;
  metadata: Stripe.Metadata;
}

/** The purchase it applied, or null when it skipped the session. */
async function handleCheckoutCompleted(session: Stripe.Checkout.Session, eventId: string): Promise<CheckoutPurchase | null> {
  const serverId = session.metadata?.serverId;
  const billingTraceId = toBillingTraceId(session.metadata?.billingTraceId);
  traceBillingEvent("billing.checkout.completed.received", {
    server_id_present: Boolean(serverId),
    billing_trace_id: billingTraceId,
    mode: session.mode,
    stripe_subscription_present: Boolean(session.subscription),
    stripe_customer_present: Boolean(session.customer),
    stripe_event_id_present: Boolean(eventId),
  });
  if (!serverId || session.mode !== "subscription") {
    traceBillingEvent("billing.checkout.completed.skipped", {
      reason: !serverId ? "missing_server_id" : "non_subscription_mode",
      billing_trace_id: billingTraceId,
      mode: session.mode,
    });
    return null;
  }

  // Skip if server has been deleted
  const db0 = getDb();
  const [srv] = await db0.select({ id: servers.id }).from(servers)
    .where(and(eq(servers.id, serverId), isNull(servers.deletedAt)));
  if (!srv) {
    traceBillingEvent("billing.checkout.completed.skipped", {
      server_id: serverId,
      billing_trace_id: billingTraceId,
      reason: "deleted_server",
    });
    console.log(`[Billing] Skipping checkout for deleted server ${serverId}`);
    return null;
  }

  const stripe = getStripe();
  const subscriptionId = session.subscription as string;

  // Fetch the full subscription to verify real status + get line item IDs
  const stripeSub: Stripe.Subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const syncOptions = { serverId, customerId: getStripeCustomerId(session.customer), userId: session.metadata?.userId ?? null, eventId };
  await syncStripeSubscriptionProjection(stripeSub, syncOptions);
  // Checked after the locked sync, so whichever of this and a prepaid webhook
  // commits second sees the other: prepaid saw no subscription and granted,
  // so this subscription came second and is undone (task #19). Also when an
  // earlier try already canceled it for this reason: Stripe retries the event
  // after a refund that failed, and the refund must still happen (security
  // review v1.21.52 M6). Undoing is idempotent (one refund per payment).
  const live = stripeSub.status !== "canceled" && stripeSub.status !== "incomplete_expired";
  const undoneBefore = stripeSub.cancellation_details?.comment === SUBSCRIPTION_OVER_PREPAID_COMMENT;
  if ((live || undoneBefore) && await getActivePrepaidGrant(db0, serverId, new Date())) {
    const undone = await undoSubscriptionOverPrepaid(stripe, stripeSub, serverId);
    await syncStripeSubscriptionProjection(undone, syncOptions);
    // A purchase undone over prepaid time is not a completed checkout.
    return null;
  }
  return { serverId: serverId as ServerId, userId: session.metadata?.userId || null, metadata: session.metadata ?? {} };
}

async function handlePrepaidCheckoutCompleted(session: Stripe.Checkout.Session): Promise<PrepaidCheckoutRecorded | null> {
  const recorded = await recordPrepaidCheckout(getStripe(), session);
  if (recorded?.serverId && recorded.nextPlan) {
    await reconcileAfterPaidProjection(recorded.serverId, {
      previousPlan: recorded.previousPlan ?? recorded.nextPlan, nextPlan: recorded.nextPlan, now: new Date(), changed: recorded.result === "granted",
    });
  }
  return recorded;
}

async function handleChargeRefunded(charge: Stripe.Charge): Promise<void> {
  const refunded = await recordPrepaidChargeRefunded(getStripe, charge);
  if (refunded) {
    await reconcileAfterPaidProjection(refunded.serverId, { previousPlan: refunded.previousPlan, nextPlan: refunded.nextPlan, now: new Date(), changed: true });
  }
}

/**
 * A subscription Checkout completed while prepaid time grants Pro (both
 * Checkouts were open at once): whichever payment came second is undone, here
 * the subscription. Cancel it now without proration and refund what its first
 * invoice took. A refund that fails throws, so Stripe retries the event.
 */
/** Marks a subscription Raft canceled because it completed over prepaid time, so a retried event finishes its refund. */
const SUBSCRIPTION_OVER_PREPAID_COMMENT = "raft: subscription completed over prepaid time";

async function undoSubscriptionOverPrepaid(stripe: Stripe, stripeSub: Stripe.Subscription, serverId: string): Promise<Stripe.Subscription> {
  console.error(`[Billing] Subscription ${stripeSub.id} completed over prepaid time on server ${serverId}; canceling and refunding`);
  traceBillingEvent("billing.prepaid.subscription_conflict", { server_id: serverId, stripe_status: stripeSub.status });
  let current = stripeSub;
  if (current.status !== "canceled" && current.status !== "incomplete_expired") {
    current = await withServerSubscriptionMutation(serverId, () => getStripe().subscriptions.cancel(current.id, { prorate: false, invoice_now: false, cancellation_details: { comment: SUBSCRIPTION_OVER_PREPAID_COMMENT } }, SUBSCRIPTION_MUTATION_OPTIONS));
  }
  const invoiceId = typeof stripeSub.latest_invoice === "string" ? stripeSub.latest_invoice : stripeSub.latest_invoice?.id;
  try {
    if (invoiceId) {
      for await (const allocation of stripe.invoicePayments.list({ invoice: invoiceId, status: "paid", limit: 10 })) {
        const intentId = allocation.payment.type === "payment_intent"
          ? (typeof allocation.payment.payment_intent === "string" ? allocation.payment.payment_intent : allocation.payment.payment_intent?.id)
          : null;
        const chargeId = allocation.payment.type === "charge"
          ? (typeof allocation.payment.charge === "string" ? allocation.payment.charge : allocation.payment.charge?.id)
          : null;
        if (!intentId && !chargeId) continue;
        await refundPaymentOnce(stripe, {
          paymentIntentId: intentId, chargeId,
          idempotencyKey: `raft-sub-over-prepaid-refund-${invoiceId}-${allocation.id}`,
          metadata: { raftConflict: "subscription_over_prepaid", serverId },
        });
      }
      // A delayed payment method (bank debit) can leave the first invoice open: it must not be paid later.
      const invoice = await stripe.invoices.retrieve(invoiceId);
      if (invoice.status === "open") await stripe.invoices.voidInvoice(invoiceId);
    }
    traceBillingEvent("billing.prepaid.subscription_conflict_refunded", { server_id: serverId });
  } catch (err) {
    console.error(`[Billing] ALERT: refunding subscription ${stripeSub.id} over prepaid time failed; Stripe will retry the event. Refund it by hand if this repeats.`);
    traceBillingEvent("billing.prepaid.subscription_conflict_refund_failed", { server_id: serverId, ...traceAttrs.error(err) });
    throw err;
  }
  return current;
}

async function handleInvoicePaid(invoice: Stripe.Invoice, eventId: string): Promise<void> {
  const subscriptionId = getInvoiceSubscriptionId(invoice);
  traceBillingEvent("billing.invoice.paid.received", {
    stripe_subscription_present: Boolean(subscriptionId),
    stripe_event_id_present: Boolean(eventId),
  });
  if (!subscriptionId) return;

  const stripe = getStripe();
  const stripeSub = await stripe.subscriptions.retrieve(subscriptionId);
  const paidLifecyclePayment = await verifyPaidLifecyclePayment(stripe, invoice, stripeSub);
  await syncStripeSubscriptionProjection(stripeSub, { eventId, paidLifecyclePayment });
}

async function handleInvoicePaymentFailed(invoice: Stripe.Invoice, eventId: string): Promise<void> {
  const subscriptionId = getInvoiceSubscriptionId(invoice);
  traceBillingEvent("billing.invoice.payment_failed.received", {
    stripe_subscription_present: Boolean(subscriptionId),
    stripe_event_id_present: Boolean(eventId),
  });
  if (!subscriptionId) return;

  const stripe = getStripe();
  const stripeSub = await stripe.subscriptions.retrieve(subscriptionId);
  await syncStripeSubscriptionProjection(stripeSub, {
    eventId,
    overrideStatus: "past_due",
  });
}

async function handleSubscriptionUpdated(stripeSub: Stripe.Subscription, eventId: string): Promise<void> {
  traceBillingEvent("billing.subscription.updated.received", {
    stripe_subscription_present: Boolean(stripeSub.id),
    stripe_status: stripeSub.status,
    stripe_event_id_present: Boolean(eventId),
  });
  await syncStripeSubscriptionProjection(stripeSub, { eventId });
}

async function handleSubscriptionDeleted(stripeSub: Stripe.Subscription, eventId: string): Promise<void> {
  traceBillingEvent("billing.subscription.deleted.received", {
    stripe_subscription_present: Boolean(stripeSub.id),
    stripe_status: stripeSub.status,
    stripe_event_id_present: Boolean(eventId),
  });
  await syncStripeSubscriptionProjection(stripeSub, {
    eventId,
    overrideStatus: "canceled",
  });
}

/**
 * What follows a paid-source projection of `servers.plan` (Stripe or
 * prepaid): the external channel freeze, the hosted runtime's
 * spend limit, open upgrade requests, seat-full join notices, and the clients.
 * Each step is best effort; its own sweep is the backstop. `changed`: the
 * plan, the seats or the billing record moved.
 */
async function reconcileAfterPaidProjection(serverId: string, change: { previousPlan: ServerPlan; nextPlan: ServerPlan; now: Date; changed: boolean }): Promise<void> {
  // The free plan's external channel freeze: an upgrade lifts it at once, a
  // downgrade of a server in more than one external channel freezes it at
  // once (no grace). Best effort: the sweep is the backstop.
  try {
    const { reconcileExternalFreezeForBillingChange } = await import("./externalChannelFreezeService");
    await reconcileExternalFreezeForBillingChange(serverId, change.now);
  } catch (err) {
    console.error(`[Billing] External channel freeze reconcile failed for server ${serverId}:`, err instanceof Error ? err.message : err);
  }

  // The hosting provider's spend limit follows the plan. Best effort: its sync
  // sweep re-checks every server with a hosted agent each minute.
  if (change.previousPlan !== change.nextPlan) {
    try {
      const { markHostedRuntimePlanChanged } = await import("./hostedRuntimeServerPlanSync");
      const { kickHostedRuntimePlanSync } = await import("./agentRuntimeProvisionService");
      await markHostedRuntimePlanChanged(serverId);
      kickHostedRuntimePlanSync();
    } catch (err) {
      console.error(`[Billing] Hosted runtime plan kick failed for server ${serverId}:`, err instanceof Error ? err.message : err);
    }
  }

  // Open upgrade cards (an agent's offer, a person's "ask an owner for Pro")
  // are done once it's paid. On every paid projection, not only a plan
  // change: it is idempotent (prepared cards only), so a repeat event or one
  // that only moves seats closes a card a change left open (#triage:#760).
  if (change.nextPlan !== "free") {
    try {
      const { completeUpgradeRequests } = await import("./seatRequestService");
      await completeUpgradeRequests(_io, serverId, _orchestrator);
    } catch (err) {
      console.error(`[Billing] Completing upgrade cards failed for server ${serverId}:`, err instanceof Error ? err.message : err);
    }
  }

  // Seats added (or the plan changed): if a person fits now, the notices of
  // people a full link turned away end; they open the link again.
  if (change.changed) {
    try {
      const { resolveSeatJoinBlocksWithRoom } = await import("./seatJoinBlockService");
      await resolveSeatJoinBlocksWithRoom(serverId);
    } catch (err) {
      console.error(`[Billing] Resolving seat join notices failed for server ${serverId}:`, err instanceof Error ? err.message : err);
    }
  }

  if (change.changed || change.previousPlan !== change.nextPlan) broadcastPlanChange(serverId, change.nextPlan);
}

async function syncStripeSubscriptionProjection(
  stripeSub: Stripe.Subscription,
  opts: {
    serverId?: string | null;
    customerId?: string | null;
    userId?: string | null;
    eventId?: string | null;
    fallbackPlan?: PaidBillingPlan | null;
    overrideStatus?: "active" | "past_due" | "canceled" | "incomplete";
    paidLifecyclePayment?: PaidPaymentProjection | null;
  } = {},
): Promise<void> {
  // An admission caller may already own users and Server. A new user wait
  // could reverse that parent's order: fail this projection's savepoint
  // immediately instead. Passive refresh catches that failure and keeps cache;
  // non-passive handlers still propagate it for retry.
  const inheritedTransaction = isInTransaction();
  traceBillingEvent("billing.subscription_projection.sync_started", {
    server_id_present: Boolean(opts.serverId ?? stripeSub.metadata?.serverId),
    billing_trace_id: toBillingTraceId(stripeSub.metadata?.billingTraceId),
    stripe_subscription_present: Boolean(stripeSub.id),
    stripe_customer_present: Boolean(stripeSub.customer ?? opts.customerId),
    stripe_status: stripeSub.status,
    stripe_event_id_present: Boolean(opts.eventId),
    override_status: opts.overrideStatus ?? null,
  });
  const db = getDb();
  const [existing] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.stripeSubscriptionId, stripeSub.id));

  const serverId = opts.serverId ?? stripeSub.metadata?.serverId ?? existing?.serverId;
  if (!serverId) {
    traceBillingEvent("billing.subscription_projection.skipped", {
      reason: "missing_server_id",
      billing_trace_id: toBillingTraceId(stripeSub.metadata?.billingTraceId),
      stripe_subscription_present: Boolean(stripeSub.id),
    });
    console.warn(`[Billing] Cannot reconcile Stripe subscription ${stripeSub.id}: missing serverId metadata`);
    return;
  }
  const [tracked] = await db.select().from(subscriptions).where(eq(subscriptions.serverId, serverId));
  let verifiedReplacement = false;
  // A webhook can arrive after a server has moved on to another subscription.
  // Replacing a terminal record with a different active ID requires a live
  // provider read; an event snapshot alone is not proof that it is current.
  if (tracked && tracked.stripeSubscriptionId !== stripeSub.id && tracked.status === "canceled"
    && (opts.overrideStatus ?? mapStripeStatus(stripeSub.status)) !== "canceled") {
    const verified = await getStripe().subscriptions.retrieve(stripeSub.id);
    if (verified.id !== stripeSub.id || verified.metadata?.serverId !== serverId
      || getStripeCustomerId(verified.customer) !== tracked.stripeCustomerId
      || (opts.customerId != null && opts.customerId !== tracked.stripeCustomerId)) {
      throw new Error("Stripe subscription replacement could not be verified");
    }
    stripeSub = verified;
    opts = { ...opts, overrideStatus: undefined };
    verifiedReplacement = true;
  }
  const [srv] = await db.select({ id: servers.id, plan: servers.plan }).from(servers)
    .where(and(eq(servers.id, serverId), isNull(servers.deletedAt)));
  if (!srv) {
    traceBillingEvent("billing.subscription_projection.skipped", {
      server_id: serverId,
      billing_trace_id: toBillingTraceId(stripeSub.metadata?.billingTraceId),
      reason: "deleted_server",
    });
    console.log(`[Billing] Skipping subscription sync for deleted server ${serverId}`);
    return;
  }

  const existingPlan = existing?.plan === "pro" ? existing.plan : null;
  const projection = buildProjectionFromStripeSubscription(stripeSub, opts.fallbackPlan ?? existingPlan);
  if (!projection) {
    traceBillingEvent("billing.subscription_projection.skipped", {
      server_id: serverId,
      billing_trace_id: toBillingTraceId(stripeSub.metadata?.billingTraceId),
      reason: "missing_projection",
      stripe_subscription_present: Boolean(stripeSub.id),
    });
    console.warn(`[Billing] Cannot reconcile Stripe subscription ${stripeSub.id}: missing plan metadata or recognized price id`);
    return;
  }

  const status = opts.overrideStatus ?? mapStripeStatus(stripeSub.status);
  const customerId = opts.customerId ?? getStripeCustomerId(stripeSub.customer) ?? existing?.stripeCustomerId;
  if (!customerId) {
    traceBillingEvent("billing.subscription_projection.skipped", {
      server_id: serverId,
      billing_trace_id: toBillingTraceId(stripeSub.metadata?.billingTraceId),
      reason: "missing_customer_id",
      stripe_subscription_present: Boolean(stripeSub.id),
    });
    console.warn(`[Billing] Cannot reconcile Stripe subscription ${stripeSub.id}: missing customer id`);
    return;
  }
  const userId = opts.userId ?? stripeSub.metadata?.userId ?? existing?.createdByUserId ?? null;
  const now = new Date();
  const currentPeriodStart = getPeriodStart(stripeSub);
  const currentPeriodEnd = getPeriodEnd(stripeSub);
  const cancelAtPeriodEnd = isStripeSubscriptionScheduledToCancel(stripeSub);

  // Serialize subscription projection, entitlement and email admission under the server fence.
  const nextPlan: ServerPlan | null = await db.transaction(async tx => {
    // Webhooks and passive refresh enter here directly. Lock the effective
    // subscription attribution and any new paid-journey recipient together,
    // in user-id order, before the Server fence and their foreign-key writes.
    // Application mutations already hold this same explicit attribution lock.
    await lockSubscriptionUsers(tx, [userId,
      opts.paidLifecyclePayment?.canStartJourney ? opts.paidLifecyclePayment.recipientUserId : null,
    ], "key share", inheritedTransaction);
    const [lockedServer] = await tx.select({ plan: servers.plan }).from(servers)
      .where(and(eq(servers.id, serverId), isNull(servers.deletedAt))).for("update");
    if (!lockedServer) return null;
    const [applied] = await tx.insert(subscriptions).values({
      serverId, provider: "stripe", stripeCustomerId: customerId, stripeSubscriptionId: stripeSub.id,
      plan: projection.plan, billingInterval: projection.billingInterval,
      stripeProPackItemId: projection.stripeProPackItemId, status,
      provisionedHumanSeats: projection.provisionedHumanSeats, provisionedAgentSeats: projection.provisionedAgentSeats,
      proPackQuantity: projection.proPackQuantity, proPricing: projection.proPricing, trialFreePackQuantity: projection.trialFreePackQuantity,
      firstPackTrialEndsAt: projection.firstPackTrialEndsAt, currentPeriodStart, currentPeriodEnd,
      cancelAtPeriodEnd, createdByUserId: userId, updatedByUserId: userId, lastProviderEventId: opts.eventId ?? null,
    }).onConflictDoUpdate({
      target: subscriptions.serverId,
      // Terminal subscription snapshots must not be resurrected by late events;
      // a replacement is valid only against the exact provider-verified prior row.
      setWhere: sql`(
        (${subscriptions.stripeSubscriptionId} = excluded.stripe_subscription_id
          AND NOT (${subscriptions.provider} = 'stripe' AND ${subscriptions.status} = 'canceled' AND excluded.status <> 'canceled'))
        OR (${subscriptions.stripeSubscriptionId} <> excluded.stripe_subscription_id
          AND ${subscriptions.stripeSubscriptionId} = ${tracked?.stripeSubscriptionId ?? null}
          AND ${subscriptions.stripeCustomerId} = ${tracked?.stripeCustomerId ?? null}
          AND ${subscriptions.status} = 'canceled' AND excluded.status <> 'canceled' AND ${verifiedReplacement})
      )`,
      set: {
        provider: "stripe", stripeCustomerId: customerId, stripeSubscriptionId: stripeSub.id,
        plan: projection.plan, billingInterval: projection.billingInterval,
        stripeProPackItemId: projection.stripeProPackItemId, status,
        provisionedHumanSeats: projection.provisionedHumanSeats, provisionedAgentSeats: projection.provisionedAgentSeats,
        proPackQuantity: projection.proPackQuantity, proPricing: projection.proPricing, trialFreePackQuantity: projection.trialFreePackQuantity,
        firstPackTrialEndsAt: projection.firstPackTrialEndsAt, currentPeriodStart, currentPeriodEnd,
        cancelAtPeriodEnd, updatedByUserId: userId, lastProviderEventId: opts.eventId ?? null, updatedAt: now,
      },
    }).returning({ serverId: subscriptions.serverId });
    if (!applied) {
      const [current] = await tx.select().from(subscriptions).where(eq(subscriptions.serverId, serverId));
      if (current && ((current.stripeSubscriptionId === stripeSub.id && current.status === "canceled")
        || (current.stripeSubscriptionId !== stripeSub.id && status === "canceled"))) {
        traceBillingEvent("billing.subscription_projection.stale_terminal_skipped", { server_id: serverId });
        return null;
      }
      throw new Error("Stripe subscription conflict requires reconciliation");
    }

    // Re-read under the same fence; a stale Stripe snapshot cannot erase a
    // current lifetime grant, prepaid time or internal plan.
    const grant = await getActiveAppSumoGrant(tx, serverId) ?? await getActivePrepaidGrant(tx, serverId, now);
    const internalPlan = lockedServer.plan === "founder" || lockedServer.plan === "partner" ? lockedServer.plan : null;
    const plan: ServerPlan = internalPlan ?? (grant ? "pro" : isEntitlingStatus(status) ? projection.plan : "free");
    // The downgrade notice dates from the change to Free. Re-projecting an
    // unchanged plan (an owner opening the app re-reads a long-canceled
    // subscription) must not restart it, as in projectPaidSourceServerPlan.
    if (lockedServer.plan !== plan) {
      await tx.update(servers).set({ plan, planDowngradedAt: plan === "free" ? now : null, updatedAt: now }).where(eq(servers.id, serverId));
    }
    await recordPaidLifecycleProjection(tx, { serverId, payerUserId: userId, stripeSubscriptionId: stripeSub.id, paidUntil: currentPeriodEnd, payment: opts.paidLifecyclePayment });
    return plan;
  });
  if (nextPlan === null) return;
  // Best effort after commit. Dirty flags persist, but there is no scheduled
  // recovery; a later business event is needed for another sync attempt.

  const shouldBroadcast = !existing
    || srv.plan !== nextPlan
    || existing.provider !== "stripe"
    || existing.stripeCustomerId !== customerId
    || existing.stripeSubscriptionId !== stripeSub.id
    || existing.plan !== projection.plan
    || existing.billingInterval !== projection.billingInterval
    || existing.stripeProPackItemId !== projection.stripeProPackItemId
    || existing.status !== status
    || existing.provisionedHumanSeats !== projection.provisionedHumanSeats
    || existing.provisionedAgentSeats !== projection.provisionedAgentSeats
    || existing.proPackQuantity !== projection.proPackQuantity
    || existing.trialFreePackQuantity !== projection.trialFreePackQuantity
    || !sameTimestamp(existing.firstPackTrialEndsAt, projection.firstPackTrialEndsAt)
    || !sameTimestamp(existing.currentPeriodStart, currentPeriodStart)
    || !sameTimestamp(existing.currentPeriodEnd, currentPeriodEnd)
    || existing.cancelAtPeriodEnd !== cancelAtPeriodEnd;


  const afterProjectionCommit = async () => {
    await syncPaidLifecycleForServer(serverId, existing?.createdByUserId ? [existing.createdByUserId] : []).catch(() => { traceBillingEvent("billing.paid_lifecycle.sync_pending"); });
    await reconcileAfterPaidProjection(serverId, { previousPlan: srv.plan as ServerPlan, nextPlan, now: new Date(now), changed: shouldBroadcast });
  };
  const deferred = billingAfterCommit.getStore();
  if (deferred) deferred.set(serverId, afterProjectionCommit);
  else await afterProjectionCommit();
  if (shouldBroadcast) {
    console.log(`[Billing] Synced Stripe subscription ${stripeSub.id} for server ${serverId}: ${projection.plan}/${status}`);
  }
  traceBillingEvent("billing.subscription_projection.synced", {
    server_id: serverId,
    billing_trace_id: toBillingTraceId(stripeSub.metadata?.billingTraceId),
    previous_server_plan: srv.plan,
    next_server_plan: nextPlan,
    plan: projection.plan,
    status,
    billing_interval: projection.billingInterval,
    provisioned_human_seats: projection.provisionedHumanSeats,
    provisioned_agent_seats: projection.provisionedAgentSeats,
    seat_quantity: projection.proPackQuantity,
    trial_free_pack_quantity: projection.trialFreePackQuantity,
    first_pack_trial_ends_at_present: Boolean(projection.firstPackTrialEndsAt),
    current_period_start_present: Boolean(currentPeriodStart),
    current_period_end_present: Boolean(currentPeriodEnd),
    cancel_at_period_end: cancelAtPeriodEnd,
    stripe_subscription_present: Boolean(stripeSub.id),
    stripe_customer_present: Boolean(customerId),
    stripe_event_id_present: Boolean(opts.eventId),
    broadcast_sent: shouldBroadcast,
  });
}

// ── Webhook Event Cleanup ──

/** Delete webhook events older than 48 hours. Called periodically from server.ts. */
export async function cleanupWebhookEvents(): Promise<void> {
  const db = getDb();
  const cutoff = new Date();
  cutoff.setHours(cutoff.getHours() - 48);
  const result = await db.delete(webhookEvents).where(and(
    eq(webhookEvents.status, "processed"),
    lt(webhookEvents.processedAt, cutoff),
  ));
  if (result.rowCount && result.rowCount > 0) {
    console.log(`[Billing] Cleaned up ${result.rowCount} old webhook events`);
  }
  traceBillingEvent("billing.webhook.cleanup.finished", {
    deleted_event_count: result.rowCount ?? 0,
  });
}
