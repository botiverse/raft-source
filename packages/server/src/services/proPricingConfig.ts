import type { ProPricing } from "@botiverse/raft-shared";

/**
 * Which Pro pricing a Server without a Stripe subscription is on (task
 * #proj-commercial:#35): Free, founder/partner, prepaid, a manual grant (a
 * subscription row no Stripe subscription bills), and the price a new checkout
 * pays. A Stripe subscription follows the Price it is on instead
 * (`subscriptions.pro_pricing`), and AppSumo keeps its own limits.
 *
 * Server configuration, not a feature flag: the resolver runs inside
 * getServerBillingEntitlements, which feature-flag evaluation itself calls
 * (Tenny, #35). Both values need cindyz's or tygg's approval to set.
 * - `PRO_PERSON_PRICING_AT`: ISO time; from then on, `person_v2`. Unset or
 *   invalid: never.
 * - `PRO_PERSON_PRICING_SERVER_IDS`: comma-separated Server ids on
 *   `person_v2` before that time, to try the whole flow on production first.
 *
 * Rolling back = clearing them and restarting; that moves only Servers without
 * a Stripe subscription. Subscriptions the cutover script moved stay on their Price.
 */
export interface ProPricingConfig {
  startsAt: Date | null;
  earlyServerIds: ReadonlySet<string>;
}

export function readProPricingConfig(env: NodeJS.ProcessEnv = process.env): ProPricingConfig {
  const raw = env.PRO_PERSON_PRICING_AT?.trim();
  const startsAt = raw ? new Date(raw) : null;
  const ids = (env.PRO_PERSON_PRICING_SERVER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return {
    startsAt: startsAt && Number.isFinite(startsAt.getTime()) ? startsAt : null,
    earlyServerIds: new Set(ids),
  };
}

export function pricingWithoutSubscription(
  serverId: string,
  now: Date,
  config: ProPricingConfig = readProPricingConfig(),
): ProPricing {
  if (config.earlyServerIds.has(serverId)) return "person_v2";
  if (config.startsAt && now.getTime() >= config.startsAt.getTime()) return "person_v2";
  return "seat_v1";
}

/**
 * Whether a subscription row is billed by a Stripe subscription. A manual grant
 * is written straight to the database with an id of its own
 * (`manual-sub-<slug>-<date>`), never a Stripe `sub_` id.
 */
export function isBilledByStripe(stripeSubscriptionId: string | null | undefined): boolean {
  return stripeSubscriptionId?.startsWith("sub_") === true;
}
