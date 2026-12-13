import { canUseProBillingFeatures, currentDate } from "@botiverse/raft-shared";
import type { ServerPlan } from "@botiverse/raft-shared";

const SERVER_PLANS = new Set<ServerPlan>(["free", "founder", "partner", "pro"]);

function isServerPlan(value: unknown): value is ServerPlan {
  return typeof value === "string" && SERVER_PLANS.has(value as ServerPlan);
}

/**
 * Whether the server's plan lacks the Pro features (canUseProBillingFeatures:
 * pro, founder or partner have them). The billing projection is advisory UI
 * state; the server route is the authority. An unavailable or unrecognized
 * plan must not make Web invent a denial the server cannot confirm.
 */
export function serverPlanRequiresProUpgrade(
  plan: unknown,
  now: Date = currentDate(),
): boolean {
  return isServerPlan(plan) && !canUseProBillingFeatures(plan, now);
}
