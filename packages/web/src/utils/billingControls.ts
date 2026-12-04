import type { MessageId } from "../i18n/messages";
import type { ProPricing } from "@botiverse/raft-shared";
import { agentsTakeSeats } from "../store/billingInfo";

export interface BillingControlsStateInput {
  source?: "server" | "subscription" | "appsumo" | "prepaid";
  appsumoBillingReserved?: boolean;
  plan?: string | null;
  subscriptionStatus?: "active" | "past_due" | "canceled" | "incomplete" | null;
  /** The server paid through Stripe before (`stripePortal`): its invoices are in the portal. */
  stripePortal?: boolean;
}

export interface BillingControlsState {
  hasEntitlingSubscription: boolean;
  canCheckout: boolean;
  canUpdatePacks: boolean;
  canOpenPortal: boolean;
}

export interface InternalBillingPlanCopy {
  displayName: MessageId;
  description: MessageId;
  includedFeatures: MessageId[];
}

export interface BillingPlanPresentationInput {
  plan?: string | null;
  displayName?: string | null;
  currentHumanSeats?: number;
  currentAgentSeats?: number;
  currentSeatQuantity?: number;
  proAgentSeatFractionLabel: string;
  /** The server's pricing (`billingPricing`): under person_v2 agents take no seat. */
  pricing: ProPricing;
}

export interface BillingPlanPresentation {
  /** Catalog ids, not display text. Typing these as MessageId makes the mapping
   *  FAIL-CLOSED: a string that is not a catalog key is a compile error, so this
   *  cannot silently fall back to English-source lookup the way billingText did. */
  displayName: MessageId;
  description: MessageId;
  /** ICU arguments for `description`, when it takes any. */
  descriptionValues?: Record<string, string | number>;
  includedFeatures: MessageId[];
  notIncludedFeatures: MessageId[];
  hasProFeatures: boolean;
}

const FREE_INCLUDED_FEATURES: MessageId[] = [
  "billing.channels",
  "billing.tasks",
  "billing.agentsOnYourOwnComputers",
  "billing.agentReminders",
  "billing.basicObservability",
  "billing.30DaysOfMessageHistory",
  "billing.100MbFileUploadsMonth",
  "billing.limitedTimeFreeJointChannel",
];

const FREE_NOT_INCLUDED_FEATURES: MessageId[] = [
  "billing.agentMigration",
  "billing.higherFileUploadLimits",
  "billing.unlimitedMessageHistory",
  "billing.moreProfessionalFeaturesComingSoon",
];

const PRO_INCLUDED_FEATURES: MessageId[] = [
  "billing.everythingInFree",
  "billing.agentMigration",
  "billing.unlimitedMessageHistory",
  "billing.higherFileUploadLimits",
  "billing.unlimitedJointChannels",
  "billing.moreProfessionalFeaturesComingSoon",
];

const FOUNDER_INCLUDED_FEATURES: MessageId[] = [
  "billing.everythingWithoutAnyLimitations",
];

const PARTNER_INCLUDED_FEATURES: MessageId[] = [
  "billing.raftFeaturesEnabledForPartnerTestingAndSponsor",
];

export function isInternalBillingPlan(plan?: string | null): boolean {
  return plan === "founder" || plan === "partner";
}

export function getInternalBillingPlanCopy(plan?: string | null): InternalBillingPlanCopy | null {
  if (plan === "founder") {
    return {
      displayName: "billing.founder",
      description: "billing.grandfatheredUnlimitedAccess",
      includedFeatures: FOUNDER_INCLUDED_FEATURES,
    };
  }

  if (plan === "partner") {
    return {
      displayName: "billing.partner",
      description: "billing.partnerAccessForTestingAndSponsoredUse",
      includedFeatures: PARTNER_INCLUDED_FEATURES,
    };
  }

  return null;
}

export function getBillingPlanPresentation(input: BillingPlanPresentationInput): BillingPlanPresentation {
  const plan = input.plan;
  const internalPlanCopy = getInternalBillingPlanCopy(plan);
  if (internalPlanCopy != null) {
    return {
      ...internalPlanCopy,
      notIncludedFeatures: [],
      hasProFeatures: true,
    };
  }

  const isProPlan = plan === "pro";
  const hasProvisionedSeats = (input.currentHumanSeats ?? 0) > 0 || (input.currentAgentSeats ?? 0) > 0;
  if (isProPlan && hasProvisionedSeats) {
    const currentSeatQuantity = input.currentSeatQuantity ?? 0;
    return {
      displayName: "billing.pro",
      // Was a template literal fed to billingText(), an EXACT SOURCE-TEXT lookup,
      // so no key could ever match it. Users did NOT see English here: SettingsPanel
      // carried a hand-written zh fallback beside this call precisely because the
      // lookup could not resolve it. One ICU message replaces both the unresolvable
      // template and that workaround, so the call site's locale branch goes away.
      description: !agentsTakeSeats(input.pricing) ? "billing.proSeatsPurchased.person" : "billing.proSeatsPurchased",
      descriptionValues: !agentsTakeSeats(input.pricing)
        ? { count: currentSeatQuantity }
        : { count: currentSeatQuantity, fraction: input.proAgentSeatFractionLabel },
      includedFeatures: PRO_INCLUDED_FEATURES,
      notIncludedFeatures: [],
      hasProFeatures: true,
    };
  }

  if (isProPlan) {
    return {
      // `input.displayName` is server-supplied text, not a catalog key, so it is
      // deliberately NOT used here: rendering it would put untranslated server
      // text into a localized surface.
      displayName: "billing.pro",
      description: "billing.forBuildersAndTeamsScalingAgentCollaboration",
      includedFeatures: PRO_INCLUDED_FEATURES,
      notIncludedFeatures: [],
      hasProFeatures: true,
    };
  }

  return {
    // Same reason as the Pro branch: `input.displayName` is server-supplied
    // text, not a catalog key.
    displayName: "billing.free",
    description: "billing.startBuildingWithAgents",
    includedFeatures: FREE_INCLUDED_FEATURES,
    notIncludedFeatures: FREE_NOT_INCLUDED_FEATURES,
    hasProFeatures: false,
  };
}

export function getSettingsBillingPlanPresentation(
  plan: string | null | undefined,
  displayName: string | null | undefined,
  currentHumanSeats: number,
  currentAgentSeats: number,
  currentSeatQuantity: number,
  proAgentSeatFractionLabel: string,
  pricing: ProPricing,
): BillingPlanPresentation {
  return getBillingPlanPresentation({
    plan,
    displayName,
    currentHumanSeats,
    currentAgentSeats,
    currentSeatQuantity,
    proAgentSeatFractionLabel,
    pricing,
  });
}

export function getBillingControlsState(input: BillingControlsStateInput): BillingControlsState {
  // Prepaid Pro (task #19) is renewed, never changed in Stripe or put under a subscription.
  const isPrepaid = input.source === "prepaid";
  const hasInternalEntitlement = isInternalBillingPlan(input.plan) || input.source === "appsumo" || input.appsumoBillingReserved === true;
  const hasEntitlingSubscription = !hasInternalEntitlement && !isPrepaid && (input.subscriptionStatus === "active" || input.subscriptionStatus === "past_due");
  const hasProProjection = input.plan === "pro";
  return {
    hasEntitlingSubscription,
    canCheckout: !hasEntitlingSubscription && !hasInternalEntitlement && !isPrepaid,
    canUpdatePacks: hasEntitlingSubscription && hasProProjection,
    // The server decides (`stripePortal`, task #36): invoices and billing details
    // stay in Stripe after a subscription ends and for prepaid (Alipay) time.
    // `hasEntitlingSubscription` keeps it for a server older than that field.
    canOpenPortal: hasEntitlingSubscription || (!hasInternalEntitlement && input.stripePortal === true),
  };
}
