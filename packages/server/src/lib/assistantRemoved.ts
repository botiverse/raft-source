import type { Request, Response } from "express";
import { refuse } from "./refusal";
export { REMOVED_ASSISTANT_AGENT_API_ROUTES } from "./assistantRemovedRoutes";

/**
 * The personal assistant was removed from Raft (#proj-assistant:#41). Every
 * call of an assistant's credential (an agent with `assistant_owner_user_id`
 * set) is refused whole with this body (middleware/auth.ts), and the removed
 * routes old clients still call (`/api/servers/:id/assistant/*`,
 * `/internal/agent-api/assistant/*`) answer 410 with the same code
 * (answerAssistantRemoved): never retryable.
 */
export const ASSISTANT_REMOVED_CODE = "assistant_removed";

export const ASSISTANT_REMOVED_BODY = {
  error: "Personal assistants have been removed from Raft; this assistant's credential no longer works.",
  code: ASSISTANT_REMOVED_CODE,
  suggestedNextAction: "Stop. Do not retry: this will not change.",
} as const;

export const ASSISTANT_ROUTE_REMOVED_BODY = {
  error: "Personal assistants have been removed from Raft; this route no longer exists.",
  code: ASSISTANT_REMOVED_CODE,
  suggestedNextAction: "Stop. Do not retry: this will not change.",
} as const;

/**
 * The card type of the removed personal assistant's owner-action cards. Shared
 * no longer declares it, but old rows still hold it (action_cards.action_type):
 * confirming one answers 410 (actionCardsService), the removal withdraws the
 * open ones (personalAssistantRemoval).
 */
export const REMOVED_ASSISTANT_OWNER_ACTION_CARD_TYPE = "assistant:owner_action";

/** The answer of every removed personal-assistant route: 410 `assistant_removed`. */
export function answerAssistantRemoved(_req: Request, res: Response): void {
  refuse(res, 410, { ...ASSISTANT_ROUTE_REMOVED_BODY });
}

