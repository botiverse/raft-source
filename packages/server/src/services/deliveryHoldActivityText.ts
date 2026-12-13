/**
 * The agent-facing words for a delivery hold on an agent's activity
 * (docs/contracts/agent-delivery-hold.md), for `raft user info` and `raft
 * server info`: their `Status:` line otherwise said "active; online" for an
 * agent that can't respond. Web words the same hold itself
 * (`formatDeliveryHoldText`); this is the plain English an agent reads, its
 * time in UTC. No account, error text or credential: every member reads it.
 * The model comes from the daemon, so it is folded onto one line.
 */
import { foldAgentOneLineText, getRuntimeDisplayName, type DeliveryHoldActivityDiagnostic } from "@botiverse/raft-shared";

function utcMinute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Why the agent is held: "Claude Code usage limit reached, until 2026-12-14
 * 14:14 UTC". Also the English of the activity log's "Paused" row.
 */
export function deliveryHoldReasonText(hold: DeliveryHoldActivityDiagnostic, runtime: string): string {
  const name = getRuntimeDisplayName(runtime);
  if (hold.reason === "credential_invalid") return `its ${name} sign-in is not valid`;
  const resetsAtMs = hold.resetsAtMs ?? hold.untilMs;
  const limit = hold.detail === "transient_rate_limit"
    ? `${name} is rate-limiting its account`
    : `${hold.model ? `${name} ${foldAgentOneLineText(hold.model)}` : name} usage limit reached`;
  return `${limit}${resetsAtMs !== undefined && Number.isFinite(resetsAtMs) ? `, until ${utcMinute(resetsAtMs)}` : ""}`;
}

/** "can't respond: Claude Code usage limit reached, until 2026-12-14 14:14 UTC". */
export function deliveryHoldActivityText(hold: DeliveryHoldActivityDiagnostic, runtime: string): string {
  return `can't respond: ${deliveryHoldReasonText(hold, runtime)}`;
}

/** The activity detail with the hold's words after it, for an agent that is not offline. */
export function activityDetailWithDeliveryHold(
  detail: string,
  activity: string | null,
  hold: DeliveryHoldActivityDiagnostic | undefined,
  runtime: string,
): string {
  if (!hold || !activity || activity === "offline") return detail;
  const text = deliveryHoldActivityText(hold, runtime);
  return detail.trim() ? `${detail}; ${text}` : text;
}
