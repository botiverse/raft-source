// The `agent:create_external` card's confirm, and the one-time login handoff
// it records for the proposing agent (#raft-architecture:#64, proposal v3 §3;
// Tenny's rulings, #raft-architecture:b72d507f 228139be). Shared by the
// server (routes), the CLI (`raft agent login claim`) and the web (the
// external agent dialog opened from the card).
//
// Confirm: POST /api/actions/:messageId/create-external-agent, as the person
// pressing the card. One transaction: create the agent (the route
// POST /api/agents with `external: true` takes, same checks), add it to each
// channel the person may add members to, and, with `runBy: "proposer"`,
// record a login handoff bound to the card, the new agent and the proposing
// agent. No key exists yet.
//
// Claim: POST /internal/agent-api/actions/:messageId/external-agent-login/claim
// (the Agent API; `raft agent login claim --card <messageId>`, the id or its
// first 8+ characters), no body, as
// the proposing agent itself (its own key). Once, within EXTERNAL_AGENT_LOGIN_CLAIM_WINDOW_MS of
// the confirm. The server checks again that the proposer is still on the
// server and not disabled and that the new agent is not deleted, then mints
// the new agent's key (issued by the person who confirmed, delivered to the
// proposer) and answers it this once.
//
// Cancel: POST /api/actions/:messageId/external-agent-login/cancel (by the
// card) or POST /api/agents/:agentId/external-agent-login/cancel (by the new
// agent, for its page), by the person who confirmed or a server owner/admin,
// before the claim. It depends only on the handoff, not on seeing the card's
// conversation. The agent stays; a person can still sign it in from its page.

import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { AGENT_CREATE_EXTERNAL_MAX_CHANNELS, AGENT_CREATE_EXTERNAL_RUN_BY } from "./actionCards";

/** How long the proposing agent has to claim the login after the person confirms (Tenny's ruling 4: 24 hours). */
export const EXTERNAL_AGENT_LOGIN_CLAIM_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How many `agent:create_external` cards one agent may have waiting for a person at once (Tenny, 228139be). */
export const AGENT_CREATE_EXTERNAL_MAX_PENDING_PER_AGENT = 3;

/**
 * Where a login handoff stands. `waiting`: confirmed, not claimed yet.
 * `claimed`: the proposer took the key. `cancelled`: a person cancelled it
 * before the claim. `expired`: a claim came after the window (written then;
 * nothing sweeps, so a `waiting` past its expiry can't be claimed either).
 */
export const EXTERNAL_AGENT_LOGIN_HANDOFF_STATES = ["waiting", "claimed", "cancelled", "expired"] as const;
export type ExternalAgentLoginHandoffState = (typeof EXTERNAL_AGENT_LOGIN_HANDOFF_STATES)[number];

/**
 * The confirm body. The dialog may only tighten the card: `name` and
 * `description` as the person edits them, `runBy` `proposer` or `human`
 * (`proposer` only when the card's is), `channelIds` a subset of the card's
 * channels. `expectedConfirmationVersion` as execute takes it.
 */
export const createExternalAgentFromCardRequestSchema = lazySchema("createExternalAgentFromCardRequestSchema", () => z.strictObject({
  expectedConfirmationVersion: z.number().int().min(0),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(500).optional(),
  runBy: z.enum(AGENT_CREATE_EXTERNAL_RUN_BY),
  channelIds: z.array(z.uuid()).max(AGENT_CREATE_EXTERNAL_MAX_CHANNELS),
}));
export type CreateExternalAgentFromCardRequest = z.infer<typeof createExternalAgentFromCardRequestSchema>;

/**
 * Where an agent made from an `agent:create_external` card came from, on its
 * payload as `cardOrigin` (GET /api/agents/:id and its `agent:created`), only
 * for such agents and to whoever may see the agent. `runByAgentId`: the
 * agent that runs it and gets its login, null when a person signs it in.
 * The ids go null when what they name is deleted; the card id stays.
 */
export interface ExternalAgentCardOrigin {
  proposedByAgentId: string | null;
  runByAgentId: string | null;
  confirmedByUserId: string | null;
  cardMessageId: string;
}

/**
 * `cardOrigin` as GET /api/agents/:id serves it to the person viewing the
 * agent's page (`agent:created` carries only ExternalAgentCardOrigin): where
 * the login handoff stands (`loginState`, a `waiting` past its window served
 * as `expired`; null when a person signs the agent in), its deadline, and
 * whether this person may cancel it now (`canCancelLogin`: it is waiting, and
 * they confirmed the card or are an owner/admin). Cancel by agent: POST
 * /api/agents/:agentId/external-agent-login/cancel.
 */
export interface ExternalAgentCardOriginView extends ExternalAgentCardOrigin {
  loginState: ExternalAgentLoginHandoffState | null;
  loginClaimExpiresAt: string | null;
  canCancelLogin: boolean;
}

/**
 * The claim's answer (201, Cache-Control: no-store), the same shape as a
 * person's key for an external agent (POST /api/agents/:id/credentials):
 * the raw `sk_agent_*` key, shown this once.
 */
export interface ClaimExternalAgentLoginResponse {
  credentialId: string;
  apiKey: string;
  scopes: string[];
  agentId: string;
  agentName: string;
  serverId: string;
}

/**
 * Why a claim is refused (the body's `code`). One answer for "no such
 * handoff" and "not yours" (404 `handoff_not_found`), so an agent cannot
 * learn of another's. 409 for the rest:
 * - `feature_disabled`: the card's flag (`agent_create_external_card_v0`) is
 *   off on this server now; the handoff stays and can be claimed once it is
 *   on again, within its window.
 * - `handoff_claimed` / `handoff_cancelled` / `handoff_expired`: it was.
 * - `proposer_not_on_server`: the claiming agent was removed or disabled.
 * - `agent_deleted`: the new agent was deleted.
 * - `confirmer_lost_access`: the person who confirmed is no longer on the
 *   server or may no longer create agents (the key is issued on their
 *   authority).
 * - `confirmer_signed_out`: the sign-in they confirmed from was ended or
 *   revoked (signed out, or revoked by a password change, a device revoke
 *   or the account's retirement), or the confirm recorded none (it came
 *   from a session other than the person's own web sign-in): fails closed. A sign-in does not age out inside the
 *   window: a full web sign-in refreshes for 30 days from its last use, and
 *   only `revoked_at` / `retired_at` count here, so the window stays 24 hours.
 * - `mint_rate_limited` (429, with `retryAfterSeconds`): the person who
 *   confirmed has issued too many agent keys in the last 10 minutes; the
 *   claim can be made again after the wait, within the window. Spent only by
 *   a claim that passed every other check.
 * - `agent_key_limit_reached`: the new agent already holds the most live keys
 *   a person may issue it.
 * `ambiguous_card_id` (409) when a short id matches more than one of the
 * agent's own handoffs.
 *
 * Every refusal carries `suggestedNextAction`, the step to pass on to the
 * person; the CLI prints it and does not branch on the code.
 */
export const EXTERNAL_AGENT_LOGIN_CLAIM_REFUSALS = [
  "handoff_not_found",
  "ambiguous_card_id",
  "feature_disabled",
  "handoff_claimed",
  "handoff_cancelled",
  "handoff_expired",
  "proposer_not_on_server",
  "agent_deleted",
  "confirmer_lost_access",
  "confirmer_signed_out",
  "mint_rate_limited",
  "agent_key_limit_reached",
] as const;
export type ExternalAgentLoginClaimRefusal = (typeof EXTERNAL_AGENT_LOGIN_CLAIM_REFUSALS)[number];

/**
 * The refusals the card records (result `loginRefusal`) so a person sees why
 * the handoff failed (Tenny, #raft-architecture:#64 55b650be): the ones that
 * leave the login `waiting` but unclaimable for a reason on the server's
 * side. The others either name no card of the claimer's, or are already the
 * login's own state (claimed, cancelled, expired).
 */
export const EXTERNAL_AGENT_LOGIN_CARD_REFUSALS = [
  "feature_disabled",
  "proposer_not_on_server",
  "agent_deleted",
  "confirmer_lost_access",
  "confirmer_signed_out",
] as const satisfies readonly ExternalAgentLoginClaimRefusal[];
export type ExternalAgentLoginCardRefusal = (typeof EXTERNAL_AGENT_LOGIN_CARD_REFUSALS)[number];

export function isExternalAgentLoginCardRefusal(code: string): code is ExternalAgentLoginCardRefusal {
  return (EXTERNAL_AGENT_LOGIN_CARD_REFUSALS as readonly string[]).includes(code);
}
