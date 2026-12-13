/**
 * What a write giving a member's own account to Agents did, as the account model's API answers it
 * (#wg-apps-ux:#61): `PUT /api/mcp/accounts/:accountId/agents` and a personal sign-in's
 * `GET /api/mcp/oauth/attempts/:attemptId` `result`. Every Agent asked for is in `given` or in
 * `notGiven` with why. The owner decides (cindyz c_e44814ec): nobody is asked, so an Agent is
 * either given now or refused by classifyPersonalGrantTarget (managedMcpPersonalGrantRules.ts).
 */
import type { McpPersonalGrantRefusal } from "@botiverse/raft-shared";
import type { PersonalGrantsResult } from "./managedMcpPersonalGrants";
import type { McpSharedAccountNameRefusal } from "./managedMcpPersonalGrantRules";

export type McpAccountNotGivenReason =
  /** classifyPersonalGrantTarget's refusal. */
  | McpPersonalGrantRefusal
  /** classifySharedAccountNameTarget's (a named shared account, #61 round 2): adds `uses_another_shared_account`. */
  | McpSharedAccountNameRefusal
  /** Not an Agent of this Server the person can find (or deleted). */
  | "not_found"
  /** The write itself was refused (the account can't be given now): nobody got it. */
  | "unavailable";

export interface McpAccountGrantSummary {
  given: string[];
  notGiven: Array<{ agentId: string; reason: McpAccountNotGivenReason }>;
}

export function summarizePersonalGrantWrite(input: {
  /** Every Agent asked for, as sent (deduplicated here). */
  asked: readonly string[];
  /** Ids the person can't find on this Server, left out of the write. */
  notFound?: readonly string[];
  /** The write's personal result; null when it was refused. */
  personal: Pick<PersonalGrantsResult, "agentIds" | "notGiven"> | null;
}): McpAccountGrantSummary {
  const asked = [...new Set(input.asked)];
  if (!input.personal) {
    return { given: [], notGiven: asked.map((agentId) => ({ agentId, reason: input.notFound?.includes(agentId) ? "not_found" as const : "unavailable" as const })) };
  }
  const holding = new Set(input.personal.agentIds);
  const reasonOf = new Map<string, McpAccountNotGivenReason>(input.personal.notGiven.map((item) => [item.agentId, item.reason]));
  return {
    given: asked.filter((agentId) => holding.has(agentId)),
    notGiven: asked.filter((agentId) => !holding.has(agentId)).map((agentId) => ({ agentId, reason: reasonOf.get(agentId) ?? "not_found" })),
  };
}
