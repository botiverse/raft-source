import { STORED_ACTION_CARD_ACTION_TYPES, type StoredActionCardActionType } from "./actionCards";
import { createChannelCapabilityFor, type ServerCapability } from "./serverPermissions";

/**
 * What a person needs, beyond operating cards in the card's channel, to run
 * (execute) or complete (mark-executed) an action card of a type. One
 * exhaustive table: a new type does not compile without its row.
 *
 * - `capability`: the server capability the action itself takes, the same one
 *   its own route asks for (POST /api/channels takes createPublicChannels or
 *   createPrivateChannels by the card's `visibility`, ...).
 * - `agent`: the capability, or the authority over the card's Agent its own
 *   route accepts instead (its creator / assistant owner).
 * - `none`: the type takes no server permission; `why` says what decides instead.
 *
 * Resource checks stay where the action runs (the target channel's add rule,
 * the held call's decider, an MCP Connection really authorized, ...).
 */
export type ActionCardTypeAuthority =
  | { kind: "capability"; capability: ServerCapability; why: string; code?: string }
  | { kind: "agent"; capability: ServerCapability; why: string }
  | { kind: "none"; why: string };

function assertNeverActionCardType(type: never): never {
  throw new Error(`Action card type without an authority row: ${String(type)}`);
}

/**
 * `payload` is the card's stored action; only channel:create reads it (its
 * `visibility`). Without it a channel:create card is taken as public, its
 * schema's default.
 */
export function actionCardTypeAuthority(type: StoredActionCardActionType, payload?: unknown): ActionCardTypeAuthority {
  switch (type) {
    case "channel:create": {
      const visibility = (payload as { visibility?: unknown } | null | undefined)?.visibility;
      return { kind: "capability", capability: createChannelCapabilityFor(visibility), why: "creates a channel of the card's visibility, as POST /api/channels" };
    }
    case "agent:create":
      return { kind: "capability", capability: "createAgents", why: "creates an Agent, as the Create Agent dialog" };
    case "agent:create_external":
      // Each listed channel's own add rule is checked at confirm, as channel:add_member's; a channel the person may
      // not add to is left out, never a reason to refuse the agent.
      return { kind: "capability", capability: "createAgents", why: "creates an external Agent, as Connect external agent (POST /api/agents with external: true)" };
    case "channel:add_member":
      return { kind: "capability", capability: "addChannelMembers", why: "adds people; the target channel's own add rule is checked at commit" };
    case "channel:invite_external":
      // federateChannels is the host's owners' and admins' alone, the people
      // POST /api/channels/:id/external-invites lets send (its assertHostAdmin).
      // Checked for every press, a Decline included: a member's is refused.
      return { kind: "capability", capability: "federateChannels", why: "invites people outside the server to a joint channel it hosts, as POST /api/channels/:id/external-invites (the host's owner or admin)" };
    case "integration:approve_agent_login":
      return { kind: "capability", capability: "manageExternalAuth", why: "grants an Agent an app login" };
    case "integration:install_marketplace_app":
      return { kind: "capability", capability: "manageIntegrations", why: "installs an app on the server" };
    case "integration:register_app":
      return { kind: "capability", capability: "manageIntegrations", why: "registers a Login with Raft app" };
    case "integration:update_app_registration":
      return { kind: "capability", capability: "manageIntegrations", why: "changes an app registration (cards for it are disabled)" };
    case "integration:recover_app_owner":
      return { kind: "capability", capability: "manageIntegrations", why: "moves an app's ownership" };
    case "agent:migrate":
      return { kind: "agent", capability: "migrateAgents", why: "moves the Agent to another computer, as POST /api/agents/:id/migrate (its creator, or migrateAgents)" };
    case "agent:migrate_batch":
      // Never executed by the card: its confirm route checks the single move's rule on every agent of the batch.
      return { kind: "capability", capability: "migrateAgents", why: "moves agents to other Computers; POST /api/agent-migration-batches/:id/confirm checks migrateAgents on every agent of the batch, as POST /api/agents/:id/migrate does for one" };
    case "integration:connect_mcp":
      return { kind: "agent", capability: "manageExternalAuth", why: "chooses an MCP Connection for the Agent, as its assignment route" };
    case "plan:upgrade":
      return { kind: "capability", capability: "viewMembers", why: "opens the upgrade dialog, where someone who can't pay messages an owner from the member list" };
    case "seats:add":
      return { kind: "capability", capability: "manageBilling", why: "pays for seats (an owner), only through its own route", code: "OWNER_ONLY" };
    case "feedback:submit":
      return { kind: "none", why: "anyone in the channel may send product feedback (rate-limited)" };
    case "agent:approve_call":
      return { kind: "none", why: "the decider (the Agent's owner, else a server owner or admin) is checked when the call is decided" };
    case "question:ask":
      return { kind: "none", why: "answering an Agent's question in the channel takes no server permission" };
    case "request:prepare":
      return { kind: "none", why: "only the person named may decide (its form handler); a confirmed card runs that person's own route on their own session, through the route's own checks (the list's permission only folds the card)" };
    default:
      return assertNeverActionCardType(type);
  }
}

/** The types `actionCardTypeAuthority` marks `none`: all a Guest, holding no capability, may run. */
export const ACTION_CARD_TYPES_WITHOUT_AUTHORITY: ReadonlySet<string> = new Set(
  STORED_ACTION_CARD_ACTION_TYPES.filter((type) => actionCardTypeAuthority(type).kind === "none"),
);
