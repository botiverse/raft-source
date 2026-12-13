/**
 * Whom a member may give their own MCP account to, and who may take it back (#wg-apps-ux:#61,
 * cindyz's decision on "MCP 账号结构": the account's owner decides; the Agent's creator is not
 * asked). Kept apart from the writes so the write (writePersonalGrants), the request card, the
 * sign-in callback and the take-back route read one definition each.
 *
 * Giving my account to an Agent (classifyPersonalGrantTarget):
 * - `own`: my own Agent (I am its human creator): given. A personal assistant counts as nobody's
 *   own (#proj-assistant:#41: it is being removed; legacy ones get nothing).
 * - `direct`: someone else's Agent on the shared account, a legacy pin or no account: given (a
 *   personal account goes before a shared one); its creator is told, for information.
 * - `refused`, with why:
 *   - `uses_another_personal_account`: the Agent is on another member's own account. Never moved:
 *     that member, an admin or the Agent's creator takes it back first.
 *   - `app_off_for_agent`: the App is turned off for the Agent.
 *     - Old model (flag off): its assignment's `enabled = false`. Someone else's Agent: always
 *       refused; my own: given only while the App lets members connect their own account
 *       (`membersCanConnect`): appOffForAgentAllowsGive.
 *     - Account model: its creator turned the App off (`creatorOff`, cindyz 8999b277 "关掉就是关掉"):
 *       refused for everyone, the creator included (creatorOffAllowsGive), since no account works.
 *   - `excluded_by_admin`: no longer returned (kept in the type for older clients). An admin's
 *     exclusion ("all agents except Rex") stops the DEFAULT shared account only, so anyone may give
 *     their own account to such an Agent (cindyz 8999b277 "只是不用团队账号"): adminExclusionAllowsGive.
 * The giver's Server role is never read: an admin has no shortcut.
 *
 * Naming an Agent on a shared account that is not the App's default (classifySharedAccountNameTarget,
 * owners/admins only, #61 round 2, Warden 4fe9aa1f): refused `uses_another_shared_account` (named on
 * another shared account of the App: never moved), `uses_another_personal_account` (someone's own
 * account would win), `app_off_for_agent` (creatorOff). An admin's exclusion does not refuse it.
 *
 * Who may exclude an Agent from an App, or remove the exclusion (mcpExclusionPermissions, Tenny
 * 3d5aedcd): an admin, any Agent they can find; the Agent's live human creator, their own Agent,
 * and they remove only an exclusion a creator set. The routes and the `canExclude` / `canUnexclude`
 * flags read that one function.
 */
import { getServerCapabilities, type McpPersonalGrantRefusal, type ServerRole } from "@botiverse/raft-shared";
import { actorRoleHasServerCapability } from "../lib/actorPermissions";
/** The agent columns "my own Agent" is read from: its human creator only. */
export interface McpAgentCreatorFacts {
  creatorType: string | null;
  creatorId: string | null;
}


export type PersonalGrantTarget =
  | { kind: "own" }
  | { kind: "direct" }
  | { kind: "refused"; reason: McpPersonalGrantRefusal };

/** The account an Agent is on for the App now (mcpAccountInUse), as the rule reads it. */
export interface McpAccountInUseFacts {
  used: { connectionId: string; ownerKind: "personal" | "shared"; ownerUserId: string | null } | null;
  explicitlyOff: boolean;
  /** Account model only: its creator turned the App off for the Agent (no account works). */
  creatorOff?: boolean;
  /** Account model only: an admin's exclusion (the default shared account only). */
  adminExcluded?: boolean;
  /** Account model only: the Connection of the shared account the Agent is named on. */
  namedSharedConnectionId?: string | null;
  /** The live member's own account given to the Agent, if any (whether it takes effect or not). */
  personalGrantOwnerUserId?: string | null;
}

/**
 * Whether the Agent is the person's own: its human creator. No branch on `assistantOwnerUserId`
 * (#proj-assistant:#41): the personal assistant is being removed.
 */
export function isPersonsOwnAgent(agent: McpAgentCreatorFacts, userId: string): boolean {
  return agent.creatorType === "user" && agent.creatorId === userId;
}

/**
 * Whether a member may give their own account to an Agent the App is turned off for. Someone
 * else's Agent: never (Tenny, Warden: the switch may be an admin's or its creator's decision); one's
 * own: while the App lets members connect their own account. The one place to change if that
 * decision changes.
 */
export function appOffForAgentAllowsGive(input: { ownAgent: boolean; membersCanConnect: boolean }): boolean {
  return input.ownAgent && input.membersCanConnect;
}

/**
 * Whether a member may give their own account to an Agent an admin excluded from the App (account
 * model): yes, anyone (cindyz 8999b277: "all agents except Rex" = Rex doesn't use the default shared
 * account; a personal account still works). The one place to change if that decision changes.
 */
export function adminExclusionAllowsGive(_input: { ownAgent: boolean }): boolean {
  return true;
}

/**
 * Whether anyone may give an account to an Agent whose creator turned the App off for it (account
 * model): no one, its creator included (cindyz 8999b277: no account works while it is off). The one
 * place to change if that decision changes.
 */
export function creatorOffAllowsGive(_input: { ownAgent: boolean }): boolean {
  return false;
}

/**
 * THE rule for giving `giverUserId`'s own account to `agent` (see the header). `inUse` is read from
 * the current state, under the App's lock when it decides a write.
 */
export function classifyPersonalGrantTarget(input: {
  giverUserId: string;
  agent: McpAgentCreatorFacts;
  inUse: McpAccountInUseFacts;
  membersCanConnect: boolean;
}): PersonalGrantTarget {
  const own = isPersonsOwnAgent(input.agent, input.giverUserId);
  const { used, explicitlyOff } = input.inUse;
  if (used?.ownerKind === "personal" && used.ownerUserId !== input.giverUserId) {
    return { kind: "refused", reason: "uses_another_personal_account" };
  }
  if (explicitlyOff && !appOffForAgentAllowsGive({ ownAgent: own, membersCanConnect: input.membersCanConnect })) {
    return { kind: "refused", reason: "app_off_for_agent" };
  }
  if (input.inUse.creatorOff === true && !creatorOffAllowsGive({ ownAgent: own })) {
    return { kind: "refused", reason: "app_off_for_agent" };
  }
  if (input.inUse.adminExcluded === true && !adminExclusionAllowsGive({ ownAgent: own })) {
    return { kind: "refused", reason: "excluded_by_admin" };
  }
  return own ? { kind: "own" } : { kind: "direct" };
}

export type SharedAccountNameTarget =
  | { kind: "named" }
  | { kind: "already" }
  | { kind: "refused"; reason: McpSharedAccountNameRefusal };

export type McpSharedAccountNameRefusal = "uses_another_shared_account" | "uses_another_personal_account" | "app_off_for_agent";

/**
 * THE rule for naming `agent` on the shared account `connectionId` (not the App's default; owners and
 * admins only, checked by the caller). Read from the current state under the App's lock. An admin's
 * exclusion never refuses it (it stops the default account only).
 */
export function classifySharedAccountNameTarget(input: { connectionId: string; inUse: McpAccountInUseFacts }): SharedAccountNameTarget {
  const { inUse } = input;
  if (inUse.namedSharedConnectionId === input.connectionId) return { kind: "already" };
  if (inUse.creatorOff === true) return { kind: "refused", reason: "app_off_for_agent" };
  if (inUse.namedSharedConnectionId) return { kind: "refused", reason: "uses_another_shared_account" };
  // Someone's own account given to it wins over any shared one: a name would not be used.
  if (inUse.personalGrantOwnerUserId) return { kind: "refused", reason: "uses_another_personal_account" };
  return { kind: "named" };
}

/**
 * Who may take an Agent off a named shared account: an owner/admin (the shared account's managers),
 * or the Agent's human creator (mirrors mayTakeBackPersonalGrant). The Agent then uses the default
 * shared account, unless an admin excluded it.
 */
export function mayTakeOffSharedAccount(input: { actorUserId: string; actorRole: ServerRole | null | undefined; agent: McpAgentCreatorFacts }): boolean {
  if (roleManagesSharedAccounts(input.actorRole)) return true;
  return input.actorRole != null && isPersonsOwnAgent(input.agent, input.actorUserId);
}

/**
 * Who manages the App's shared accounts (add, sign in, replace a key, remove, the default, named
 * lists): owner/admin (manageIntegrations + manageExternalAuth). Its own definition (Warden
 * 31795fc4): a change to who may always connect a personal account doesn't move it.
 */
export function roleManagesSharedAccounts(role: ServerRole | null | undefined): boolean {
  const capabilities = getServerCapabilities(role);
  return capabilities.manageIntegrations && capabilities.manageExternalAuth;
}

/**
 * Who may take a member's own account off an Agent: the account's owner, a Server admin
 * (`manageExternalAuth`), or the Agent's human creator.
 * The route and any page flag read this one function.
 */
export function mayTakeBackPersonalGrant(input: {
  actorUserId: string;
  actorRole: ServerRole | null | undefined;
  accountOwnerUserId: string | null;
  agent: McpAgentCreatorFacts;
}): boolean {
  if (input.accountOwnerUserId !== null && input.accountOwnerUserId === input.actorUserId) return true;
  if (actorRoleHasServerCapability(input.actorRole ?? null, "manageExternalAuth")) return true;
  return isPersonsOwnAgent(input.agent, input.actorUserId);
}

/** `managed_mcp_app_exclusions.source`. */
export type McpExclusionSource = "admin" | "creator" | "migrated_disabled" | "migrated_unvouched" | "migrated_dead_pin";
export type McpExclusionSetBy = "admin" | "creator";

/**
 * Who an exclusion is shown as set by, and so who may remove it: the Agent's creator for `creator`
 * and the backfill's `migrated_disabled` (the creator's old switch, Tenny 3d5aedcd); an admin for the
 * rest (an admin's, and the backfill's unvouched App and dead pin).
 */
export function mcpExclusionSetBy(source: McpExclusionSource): McpExclusionSetBy {
  return source === "creator" || source === "migrated_disabled" ? "creator" : "admin";
}

export interface McpExclusionPermissions {
  /** What a write by this actor counts as; null: they may neither set nor remove one (404). */
  actsAs: McpExclusionSetBy | null;
  /** May exclude the Agent from the App (an admin over a creator's exclusion: it becomes theirs). */
  canExclude: boolean;
  /** May remove its exclusion now: there is one, and it is theirs to remove. */
  canUnexclude: boolean;
}

/**
 * THE rule for one Agent's exclusion from an App (Tenny 3d5aedcd, Warden ab88a004 / b551d339 /
 * 4fe9aa1f), for an Agent the actor can find (anything else is 404 before this is asked):
 * - an admin (manageIntegrations + manageExternalAuth): sets or removes any;
 * - the Agent's human creator, while on the Server: turns the App off for their own Agent, and back
 *   on whenever they turned it off (`creator_excluded`, or a creator's row), even under an admin's
 *   exclusion, which stays (#61 round 2: the two now mean different things);
 * - anyone else: neither.
 * No branch on `assistantOwnerUserId` (#proj-assistant:#41). Read under the actor's membership lock
 * by the write, and as `canExclude` / `canUnexclude` by the reads.
 */
export function mcpExclusionPermissions(input: {
  actorUserId: string;
  actorRole: ServerRole | null | undefined;
  agent: McpAgentCreatorFacts;
  exclusion: { source: McpExclusionSource; creatorExcluded?: boolean } | null;
}): McpExclusionPermissions {
  const role = input.actorRole ?? null;
  const capabilities = getServerCapabilities(role);
  const actsAs: McpExclusionSetBy | null = capabilities.manageIntegrations && capabilities.manageExternalAuth
    ? "admin"
    : role !== null && isPersonsOwnAgent(input.agent, input.actorUserId) ? "creator" : null;
  return {
    actsAs,
    canExclude: actsAs !== null,
    canUnexclude: input.exclusion !== null
      && (actsAs === "admin" || (actsAs === "creator" && (mcpExclusionSetBy(input.exclusion.source) === "creator" || input.exclusion.creatorExcluded === true))),
  };
}
