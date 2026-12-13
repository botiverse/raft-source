// An external agent an agent proposed with an `agent:create_external` card (#raft-architecture:#63; proposal v3,
// Tenny's rulings 228139be; shared externalAgentLoginHandoff.ts). What the web reads of it, and what it sends:
// - the confirm body the external agent dialog sends from the card (POST /actions/:messageId/create-external-agent),
//   which may only tighten the card (the server refuses anything else with CONFIRM_WIDENS_CARD);
// - whether the login lands on a Computer (unless the proposer is known to be external: ruling 3);
// - cancelling the login handed to the proposer while it waits (by the card, or by the agent from its page).
// Why a claim was refused is the card spec's own line (shared actionCardSpecBuilder, `loginRefusal`).
import { isExternalAgentRuntime } from "@botiverse/raft-shared";
import type { AgentCreateExternalAction, AgentCreateExternalRunBy, CreateExternalAgentFromCardRequest } from "@botiverse/raft-shared";
import api from "../../api/client";
import type { MessageId } from "../../i18n/messages/en";

/** The card's own choices, as the dialog opens with them: runBy defaults to the proposer (the contract's default). */
export function externalAgentCardDefaults(action: AgentCreateExternalAction): {
  name: string;
  description: string;
  runBy: AgentCreateExternalRunBy;
  channelIds: string[];
} {
  return {
    name: action.name.replace(/^@/, ""),
    description: action.description ?? "",
    runBy: action.runBy ?? "proposer",
    channelIds: [...new Set((action.channels ?? []).map((id) => id.toLowerCase()))],
  };
}

/**
 * The confirm body. Only ever tightens the card: `runBy: "proposer"` only when the card's is (a person who switched
 * to signing it in themselves is never switched back), and the channels kept are those of the card that are still
 * ticked, in the card's order. An empty description is left out.
 */
export function externalAgentConfirmBody(
  action: AgentCreateExternalAction,
  chosen: { name: string; description: string; runBy: AgentCreateExternalRunBy; channelIds: ReadonlySet<string> },
  expectedConfirmationVersion: number,
): CreateExternalAgentFromCardRequest {
  const card = externalAgentCardDefaults(action);
  const description = chosen.description.trim();
  return {
    expectedConfirmationVersion,
    name: chosen.name.trim().replace(/^@/, ""),
    ...(description ? { description } : {}),
    runBy: card.runBy === "proposer" && chosen.runBy === "proposer" ? "proposer" : "human",
    channelIds: card.channelIds.filter((id) => chosen.channelIds.has(id)),
  };
}

/**
 * Whether the proposing agent is KNOWN to be an external agent, so its login lands wherever that agent runs, not on
 * a Computer. Anything less than that (the proposer not loaded, or hosted) keeps "the login will be saved on the
 * Computer where @proposer runs" (ruling 3; Tenny cd557273: better said once too often than missed).
 */
export function proposerKnownExternal(agent: { runtime?: string | null; external?: boolean } | null | undefined): boolean {
  if (!agent) return false;
  return agent.external === true || isExternalAgentRuntime(agent.runtime);
}

/**
 * The confirm route's refusals a person can act on, in their words; any other answer shows the server's own text
 * (actionCardErrorText). Capacity (seats) and the name checks answer as POST /api/agents does.
 */
const CONFIRM_REFUSAL_TEXT: Readonly<Record<string, MessageId>> = {
  FEATURE_DISABLED: "agent.externalCard.confirmError.featureDisabled",
  CONFIRM_WIDENS_CARD: "agent.externalCard.confirmError.widens",
  PROPOSER_GONE: "agent.externalCard.confirmError.proposerGone",
  agent_name_taken: "agent.externalCard.confirmError.nameTaken",
  NAME_TAKEN: "agent.externalCard.confirmError.nameTaken",
  NAME_CONFUSABLE: "agent.externalCard.confirmError.nameConfusable",
  handle_confusable: "agent.externalCard.confirmError.nameConfusable",
  agent_name_reserved_for_assistants: "agent.externalCard.confirmError.invalidName",
  // 422: the name's rules (the dialog checks them first, so this is mostly a reserved name such as *-assistant).
  INVALID_NAME: "agent.externalCard.confirmError.invalidName",
  FORBIDDEN: "agent.externalCard.confirmError.forbidden",
};

export function externalAgentConfirmRefusalText(err: unknown): MessageId | null {
  const data = (err as { response?: { data?: { code?: unknown; capacityLimit?: unknown } } } | null)?.response?.data;
  if (data?.capacityLimit) return "agent.externalCard.confirmError.noSeat";
  const code = typeof data?.code === "string" ? data.code : null;
  return code && Object.hasOwn(CONFIRM_REFUSAL_TEXT, code) ? CONFIRM_REFUSAL_TEXT[code]! : null;
}

/**
 * Cancel the login handed to the proposing agent while it waits (server #18647; shared externalAgentLoginHandoff.ts):
 * by the card (`cancel_external_agent_login`, the done card's Cancel login) or by the agent (its page). The person
 * who confirmed the card or a server owner/admin; the server decides. No body. 200 `{ login: "cancelled",
 * alreadyCancelled }`. The agent stays; a person can still sign it in from its page.
 */
export async function cancelExternalAgentLogin(target: { messageId: string } | { agentId: string }): Promise<{ login: string; alreadyCancelled: boolean }> {
  const path = "messageId" in target
    ? `/actions/${encodeURIComponent(target.messageId)}/external-agent-login/cancel`
    : `/agents/${encodeURIComponent(target.agentId)}/external-agent-login/cancel`;
  const { data } = await api.post<{ login: string; alreadyCancelled: boolean }>(path);
  return data;
}

/** The cancel's refusals (404 `handoff_not_found`: nothing waits that this person may cancel; 409 claimed / expired). */
const CANCEL_REFUSAL_TEXT: Readonly<Record<string, MessageId>> = {
  handoff_not_found: "agent.externalCard.cancelLogin.notFound",
  handoff_claimed: "agent.externalCard.cancelLogin.claimed",
  handoff_expired: "agent.externalCard.cancelLogin.expired",
};

/** What a failed cancel says: its refusal in the person's words, else that it failed. */
export function externalAgentLoginCancelErrorText(err: unknown): MessageId {
  const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return typeof code === "string" && Object.hasOwn(CANCEL_REFUSAL_TEXT, code) ? CANCEL_REFUSAL_TEXT[code]! : "agent.externalCard.cancelLogin.failed";
}
