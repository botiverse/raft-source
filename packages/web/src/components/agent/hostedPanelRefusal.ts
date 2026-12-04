import type { RefusalCode } from "@botiverse/raft-shared";
import { getApiErrorResponse } from "../../utils/apiErrorResponse";

/**
 * The listed codes on which a cloud-agent panel hides: the agent or server has
 * no cloud-agent feature (`hosted_runtime_not_offered`), cloud agents are off
 * here (`agent_runtime_provider_disabled`) or not configured on this
 * deployment (`agent_runtime_provider_not_configured`).
 */
const NOT_OFFERED_CODES: ReadonlySet<string> = new Set([
  "hosted_runtime_not_offered",
  "agent_runtime_provider_disabled",
  "agent_runtime_provider_not_configured",
] satisfies RefusalCode[]);

/**
 * Whether a cloud-agent panel's load failure hides the panel
 * (AgentConnections, AgentHostedRuntimeModel/Usage, HostedRuntimeSpendCard).
 * A listed "not offered here" code hides it. Otherwise any 4xx but 429 and
 * `shownStatuses` hides it too.
 */
export function hostedPanelHidden(err: unknown, shownStatuses: readonly number[] = []): boolean {
  const { status, code } = getApiErrorResponse(err) ?? {};
  if (!status || status >= 500 || status === 429) return false;
  if (code && NOT_OFFERED_CODES.has(code)) return true;
  // refusal-ok: status only: a 403 (not this viewer's) and a 409 (not provisioned yet)
  // hide the panel for good; an older Server's unlisted "not offered" codes also land
  // here, until every Server sends the listed ones.
  return !shownStatuses.includes(status);
}
