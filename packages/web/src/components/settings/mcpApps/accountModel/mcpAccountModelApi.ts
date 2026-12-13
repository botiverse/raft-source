/**
 * MCP App accounts in the shared / personal account model (#wg-apps-ux:#61, spec "MCP 账号结构" §1–4, §7): the
 * `/api/mcp` calls of AppFather's PR C and the shapes they answer, field for field. Thin wrappers over the shared API
 * client (the fetch layer tests mock): a failure is the client's error as is.
 *
 * While the Server flag `mcp_account_model` is off every route here answers 404 `managed_mcp_account_model_off`, and
 * the web shows the older accounts UI unchanged (`isMcpAccountModelOff`).
 *
 * Every permission comes from the server (`can.*`, `canSignIn`, `canRemove`, `canEdit`, `canTakeBack`): the web shows
 * a button only where the answer says so and never works out who may do what. A personal account goes where its owner
 * gives it, nobody else asked (cindyz, spec v13): what a give did is read from the write's own answer
 * (`McpGiveOutcome`: `given`, `notGiven` with why), or for a sign-in from its attempt's `result`.
 */
import type { ManagedMcpOAuthAppCompletionInput } from "@botiverse/raft-shared";
import api from "../../../../api/client";
import { refusalCodeOf } from "../../../../utils/apiErrorResponse";

/** The refusal every route of the model answers while the Server flag is off. */
export const MCP_ACCOUNT_MODEL_OFF_CODE = "managed_mcp_account_model_off";

export type McpModelAuthMode = "oauth" | "headers" | "none";
export type McpModelAccountStatus = "ready" | "needs_sign_in";

export interface McpModelUserRef {
  userId: string;
  /** Null when the person has no live name (left the server): shown as a former member. */
  displayName: string | null;
}

/**
 * Why an Agent named on a shared account can't use it (round 2): its creator turned the App off for it, or someone's
 * own account given to it wins. A value this build doesn't know is never read as active.
 */
export type McpModelSharedAgentStatus = "active" | "disabled_by_creator" | "uses_personal" | (string & {});

/**
 * One of the App's shared accounts (#wg-apps-ux:#61 round 2). `label` is the signed-in identity; an API-key account has
 * none worth showing. The default (`isDefault`) goes to every Agent not excluded; any other only to the Agents named on
 * it (`agents`, those the viewer can see; `hiddenAgentCount` the rest).
 */
export interface McpModelSharedAccount {
  accountId: string;
  isDefault: boolean;
  status: McpModelAccountStatus;
  label: string | null;
  signedInBy: McpModelUserRef | null;
  createdAt: string;
  canSignIn: boolean;
  canRemove: boolean;
  /** The Agents named on it (always none on the default); `canTakeOff`: the viewer may take it off this one. */
  agents: Array<{ agentId: string; canTakeOff: boolean; status: McpModelSharedAgentStatus }>;
  hiddenAgentCount: number;
  /** May change which Agents are named on it (admins; never on the default, which has exclusions instead). */
  canEditAgents: boolean;
  canMakeDefault: boolean;
  /** Admins only (else none): the visible Agents that use it now and would have no account once it is removed. */
  removalLeavesWithoutAccount: string[];
}

/**
 * What a change to the App's shared accounts does (`impact`): the counts cover every Agent, the ids only those the
 * viewer can see (the rest are counted, never named).
 */
export interface McpSharedAccountImpact {
  /** Agents that end up on another account. */
  changedAccount: number;
  changedAccountAgentIds: string[];
  /** Agents that had an account and end up with none. */
  lostAccess: number;
  lostAccessAgentIds: string[];
}

/** `PUT /accounts/:id/default` and a shared `DELETE /accounts/:id` (both `?dryRun=1` too): what it did, or would do. */
export interface McpSharedAccountChange {
  accountId: string;
  dryRun: boolean;
  /** Making it the default: the account that was the default (null: none). */
  previousDefaultAccountId?: string | null;
  /**
   * Making it the default: Agents named on it that an admin excluded from the default. They lose it (no account unless
   * their own). Counted in full; ids only of those the viewer can see.
   */
  excludedNamedDropped?: { count: number; agentIds: string[] };
  impact: McpSharedAccountImpact;
}

/** Whether an Agent a personal account is given to can use it; a value this build doesn't know is never read as active. */
export type McpModelGivenAgentStatus = "active" | "disabled_by_admin" | "disabled_by_creator" | (string & {});

/** Someone's own account ("我的账号" for its owner, "Bob 的账号" for others). */
export interface McpModelPersonalAccount {
  accountId: string;
  isMine: boolean;
  owner: McpModelUserRef;
  /** The sign-in identity: only its owner and admins get it; null for everyone else. Shown only as sent. */
  label: string | null;
  status: McpModelAccountStatus;
  /**
   * The Agents it is given to that the viewer may see; `canTakeBack`: the viewer may take it off this one;
   * `status` other than `active`: it can't use this account (`disabled_by_admin`: excluded, and cut off because members
   * can't connect their own; `disabled_by_creator`: its creator turned this App off for it; the server may add more).
   */
  agents: Array<{ agentId: string; canTakeBack: boolean; status: McpModelGivenAgentStatus }>;
  /** May change which Agents it is given to (no label editing: the label is the sign-in identity). */
  canEdit: boolean;
  canSignIn: boolean;
  canRemove: boolean;
}

/** Who excluded an Agent from an App: an admin (any Agent) or the Agent's creator (their own). */
export type McpExclusionSetBy = "admin" | "creator";

/**
 * Which account an Agent uses for this App. A kind or reason this build doesn't know is drawn in general words, never
 * a crash (the server may add one).
 */
export type McpModelAgentUses =
  /**
   * One of the App's shared accounts (round 2): the default, or one the Agent is named on (`isDefault` false). Missing
   * `isDefault` reads as the default. `legacyPin`: an older answer's pin to a shared account; it reads as shared.
   * `label` (#18281): its sign-in label where the viewer may see it, else null; an older server leaves it out.
   */
  | { kind: "shared"; accountId?: string; isDefault?: boolean; legacyPin?: boolean; label?: string | null }
  | { kind: "personal"; accountId: string; ownerUserId: string | null; ownerDisplayName: string | null }
  /**
   * `app_disabled`: the App is turned off. `excluded` says who: `setBy` an admin, or the Agent's creator (AppFather
   * e3b7a7ad; an admin's over a creator's keeps the creator's underneath). Missing or unknown reads as excluded.
   */
  | { kind: "none"; reason: "excluded" | "no_shared_account" | "app_disabled"; setBy?: McpExclusionSetBy }
  | { kind: "no_sign_in" };

/**
 * What an exclusion means (round 2): its creator turned the App off for it (no account works), or an admin excluded it
 * from the default shared account (a shared account it is named on, or its own, still works). Missing reads as no.
 */
export interface McpModelExclusionFlags {
  creatorOff?: boolean;
  adminExcluded?: boolean;
}

export interface McpModelAgent extends McpModelExclusionFlags {
  agentId: string;
  excluded: boolean;
  uses: McpModelAgentUses;
  status: McpModelAccountStatus | "none";
}

/**
 * The App's tools as this viewer may see them (server `mcpAppToolsForViewer`). Unknown carries no list at all:
 * `{ known: false }` is the whole answer until someone has signed in.
 */
export type McpModelTools =
  | { known: false }
  | {
    known: true;
    items: Array<{ name: string; description: string | null }>;
    /**
     * Whose list it is (Tenny, #wg-apps-ux:#61): the App's (from its shared account), or the viewer's own account's
     * while there is no shared one. Missing reads as `app`.
     */
    source?: "app" | "own_account";
  };

/** `GET /mcp/apps/:appId/accounts`. */
export interface McpModelAccountsView {
  appId: string;
  authMode: McpModelAuthMode;
  membersCanConnect: boolean;
  /** `addShared` (round 2): may add another shared account next to the ones there (missing reads as no). */
  can: { connectShared: boolean; connectPersonal: boolean; manageExclusions: boolean; addShared?: boolean };
  tools: McpModelTools;
  excludedAgentIds: string[];
  /** Who set each exclusion (AppFather cd29b2a0) and what it means; missing reads from each Agent's `uses`. */
  exclusions?: Array<{ agentId: string; setBy: McpExclusionSetBy } & McpModelExclusionFlags>;
  /** The default shared account, or null when the App has none (it may still have named ones). */
  shared: McpModelSharedAccount | null;
  /** Every shared account, the default first (round 2). An older answer without it reads as `shared` alone. */
  sharedAccounts?: McpModelSharedAccount[];
  personal: McpModelPersonalAccount[];
  agents: McpModelAgent[];
}

/** Why the server did not give an Agent the account (PR C's `notGiven` reasons). */
export type McpNotGivenReason = "uses_another_personal_account" | "uses_another_shared_account" | "app_off_for_agent" | "excluded_by_admin" | "not_found" | "unavailable";

/** One Agent the server did not give the account to, and why. A reason this build doesn't know is said generally. */
export interface McpNotGiven {
  agentId: string;
  reason: McpNotGivenReason | (string & {});
}

/** What a give did, as the server decided it: the only source of the outcome the web shows. */
export interface McpGiveOutcome {
  given: string[];
  notGiven: McpNotGiven[];
}

/**
 * An OAuth sign-in started: in a browser `authorizationUrl` to open; from Raft Desktop (`appCompletion` sent)
 * `launchUrl`, which the desktop shell opens (desktopMcpOAuth.ts). Then the attempt is read.
 */
export interface McpModelSignInStart {
  attemptId: string;
  connectionId?: string;
  accountId?: string;
  authorizationUrl?: string;
  launchUrl?: string;
}

/** The desktop app's half of a sign-in it finishes itself (PKCE, loopback): sent as `appCompletion`. */
export type McpModelAppCompletion = ManagedMcpOAuthAppCompletionInput;

/** `GET /mcp/me/accounts`: one of the viewer's own accounts (Settings › 我授权的账号). */
export interface McpModelMyAccount {
  app: { id: string; name: string; logoUrl: string | null };
  accountId: string;
  label: string | null;
  status: McpModelAccountStatus;
  agentIds: string[];
}

/** `GET /mcp/agents/:agentId/apps`: which account the Agent uses for each App the viewer can see (display only). */
export interface McpModelAgentApp {
  appId: string;
  app: { id: string; name: string; logoUrl: string | null };
  uses: McpModelAgentUses;
  status: McpModelAccountStatus | "none";
  /**
   * Whether the viewer may turn the App off for this Agent (exclude it) or back on (AppFather e3b7a7ad: an admin any
   * Agent; its creator their own, and only their own exclusion back on). Decided by the server; missing reads as no.
   */
  canExclude?: boolean;
  canUnexclude?: boolean;
  /** Whether it is off for this Agent now, and who set it (AppFather cd29b2a0); missing reads from `uses`. */
  excluded?: boolean;
  setBy?: McpExclusionSetBy | null;
  /** What the exclusion means (round 2): its creator turned the App off, or an admin kept it off the default. */
  creatorOff?: boolean;
  adminExcluded?: boolean;
}

/** The other 409s a shared connect can answer, each with its own words: not a race on the shared account. */
const OTHER_CONFLICT_CODES = new Set(["managed_mcp_legacy_write_retired", "managed_mcp_app_completion_unavailable"]);

/**
 * A shared account connect or replace answered 409 for a race (two admins at once, Tenny on PR C): someone else just
 * set it up. The caller re-reads the accounts and says so. The race's code is `managed_mcp_account_exists`, the same
 * code a second personal account gets (AppFather 9cfa3d7f); call this only for a shared connect.
 */
export function isMcpSharedAccountConflict(error: unknown): boolean {
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  if (response?.status !== 409) return false;
  const code = refusalCodeOf(response.data);
  return !(code && OTHER_CONFLICT_CODES.has(code));
}

/** The answer says the model is off on this server: show the older UI. */
export function isMcpAccountModelOff(error: unknown): boolean {
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  return response?.status === 404 && refusalCodeOf(response.data) === MCP_ACCOUNT_MODEL_OFF_CODE;
}

export async function fetchMcpModelAccounts(appId: string): Promise<McpModelAccountsView> {
  const { data } = await api.get<McpModelAccountsView>(`/mcp/apps/${appId}/accounts`);
  return data;
}

/** The full set of excluded Agents (admins). */
export async function putMcpModelExclusions(appId: string, agentIds: readonly string[]): Promise<{ excludedAgentIds: string[] }> {
  const { data } = await api.put<{ excludedAgentIds: string[] }>(`/mcp/apps/${appId}/exclusions`, { agentIds });
  return data;
}

/**
 * Connects an account: OAuth answers a sign-in to open, an API key (shared only) the account at once (201 new, 200 when
 * it replaced a shared one's key). A shared one without `add` replaces the App's default shared account (owners and admins; an OAuth one
 * signs the same account in again); a second personal one is refused (409 `managed_mcp_account_exists`).
 * `appCompletion`: started from Raft Desktop, which finishes the sign-in itself (answered with `launchUrl`).
 */
export async function createMcpModelAccount(
  appId: string,
  /**
   * Round 2: `add` adds another, non-default shared account (no Agents yet); `accountId` with `headers` replaces that
   * shared account's key.
   */
  body: { kind: "shared" | "personal"; agentIds?: string[]; headers?: Record<string, string>; add?: boolean; accountId?: string },
  appCompletion?: McpModelAppCompletion,
): Promise<McpModelSignInStart | { accountId: string }> {
  const sent = appCompletion ? { ...body, appCompletion } : body;
  // withCredentials (a browser): an OAuth answer sets the cookie that binds the sign-in to this browser (as the older start).
  const { data } = await api.post<McpModelSignInStart | { accountId: string }>(`/mcp/apps/${appId}/accounts`, sent, appCompletion ? undefined : { withCredentials: true });
  return data;
}

/** Which Agents the owner's account is given to (the full set): what the server gave, what it didn't and why. */
export async function putMcpModelAccountAgents(accountId: string, agentIds: readonly string[]): Promise<McpGiveOutcome & { removed: string[] }> {
  const { data } = await api.put<Partial<McpGiveOutcome> & { removed?: string[] }>(`/mcp/accounts/${accountId}/agents`, { agentIds });
  return { ...giveOutcomeOf(data), removed: data.removed ?? [] };
}

/**
 * A one-Agent switch refused because what it would change is no longer there: the Agent (404
 * `managed_mcp_agent_not_found`), the exclusion (404 `managed_mcp_exclusion_not_found`), or it became an admin's,
 * which a creator can't remove (403 `managed_mcp_exclusion_forbidden`). Re-read: the row then says what holds.
 */
export function isMcpExclusionStale(error: unknown): boolean {
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  const code = refusalCodeOf(response?.data);
  return (response?.status === 404 && (code === "managed_mcp_agent_not_found" || code === "managed_mcp_exclusion_not_found"))
    || (response?.status === 403 && code === "managed_mcp_exclusion_forbidden");
}

/** Turns the App off for one Agent (`canExclude`): an admin's or its creator's exclusion, as the server records it. */
export async function putMcpModelAgentExclusion(appId: string, agentId: string): Promise<void> {
  await api.put(`/mcp/apps/${appId}/exclusions/${agentId}`, {});
}

/** Turns the App back on for one Agent (`canUnexclude`); an admin's exclusion stays for a creator (re-read to see). */
export async function deleteMcpModelAgentExclusion(appId: string, agentId: string): Promise<void> {
  await api.delete(`/mcp/apps/${appId}/exclusions/${agentId}`);
}

/**
 * Takes the account off one Agent: a personal one (its owner, an admin, or the Agent's creator: `canTakeBack`), or a
 * named shared one (an admin, or the Agent's creator: `canTakeOff`).
 */
export async function deleteMcpModelAccountAgent(accountId: string, agentId: string): Promise<void> {
  await api.delete(`/mcp/accounts/${accountId}/agents/${agentId}`);
}

/**
 * Removes an account (personal: its owner, 204; shared: admins, `canRemove`, answering what it did). `dryRun`: what it
 * would do, nothing removed. A personal account answers null.
 */
export async function deleteMcpModelAccount(accountId: string, options: { dryRun?: boolean } = {}): Promise<McpSharedAccountChange | null> {
  const { data } = await api.delete<McpSharedAccountChange | "" | undefined>(`/mcp/accounts/${accountId}${options.dryRun ? "?dryRun=1" : ""}`);
  return sharedChangeOf(data);
}

/** Makes a shared account the App's default (`canMakeDefault`); `dryRun`: what it would do, nothing written. */
export async function putMcpModelDefaultAccount(accountId: string, options: { dryRun?: boolean } = {}): Promise<McpSharedAccountChange> {
  const { data } = await api.put<McpSharedAccountChange>(`/mcp/accounts/${accountId}/default${options.dryRun ? "?dryRun=1" : ""}`, {});
  return sharedChangeOf(data) ?? { accountId, dryRun: options.dryRun === true, impact: NO_IMPACT };
}

const NO_IMPACT: McpSharedAccountImpact = { changedAccount: 0, changedAccountAgentIds: [], lostAccess: 0, lostAccessAgentIds: [] };

/** A shared-account change's answer with every list present (a partial `impact` reads as nothing changed); else null. */
function sharedChangeOf(data: unknown): McpSharedAccountChange | null {
  if (!data || typeof data !== "object") return null;
  const answer = data as Partial<McpSharedAccountChange>;
  const impact: Partial<McpSharedAccountImpact> = answer.impact ?? {};
  const ids = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
  const count = (value: unknown, listed: readonly string[]) => (typeof value === "number" && value >= listed.length ? value : listed.length);
  const changedIds = ids(impact.changedAccountAgentIds);
  const lostIds = ids(impact.lostAccessAgentIds);
  const dropped = answer.excludedNamedDropped;
  const droppedIds = ids(dropped?.agentIds);
  return {
    accountId: String(answer.accountId ?? ""),
    dryRun: answer.dryRun === true,
    ...(answer.previousDefaultAccountId !== undefined ? { previousDefaultAccountId: answer.previousDefaultAccountId } : {}),
    ...(dropped ? { excludedNamedDropped: { count: count(dropped.count, droppedIds), agentIds: droppedIds } } : {}),
    impact: {
      changedAccount: count(impact.changedAccount, changedIds),
      changedAccountAgentIds: changedIds,
      lostAccess: count(impact.lostAccess, lostIds),
      lostAccessAgentIds: lostIds,
    },
  };
}

/** Signs an account in again (`canSignIn`); `appCompletion` as for createMcpModelAccount. */
export async function startMcpModelSignIn(accountId: string, appCompletion?: McpModelAppCompletion): Promise<McpModelSignInStart> {
  const { data } = await api.post<McpModelSignInStart>(`/mcp/accounts/${accountId}/sign-in`, appCompletion ? { appCompletion } : {}, appCompletion ? undefined : { withCredentials: true });
  return data;
}

export async function fetchMcpModelMyAccounts(): Promise<McpModelMyAccount[]> {
  const { data } = await api.get<McpModelMyAccount[]>("/mcp/me/accounts");
  return data;
}

export async function fetchMcpModelAgentApps(agentId: string): Promise<McpModelAgentApp[]> {
  const { data } = await api.get<McpModelAgentApp[]>(`/mcp/agents/${agentId}/apps`);
  return data;
}

/**
 * 「成员可以连接自己的账号」 (App managers): `PUT /mcp/apps/:id/members-can-connect {enabled}`, unchanged by the model
 * and open while it is on (AppFather, #61 9e022612). It answers the older App view, so the caller re-reads the
 * accounts (`GET /mcp/apps/:id/accounts`) after it.
 */
export async function putMcpModelMembersCanConnect(appId: string, membersCanConnect: boolean): Promise<void> {
  await api.put(`/mcp/apps/${appId}/members-can-connect`, { enabled: membersCanConnect });
}

/**
 * Why an Agent named on a shared account can't use it: its creator turned the App off, someone's own account given to
 * it wins, or a reason this build doesn't know. Null only while it can (`active`).
 */
export type McpModelSharedAgentBlock = "creator" | "personal" | "other";

export function mcpSharedAgentBlock(agent: McpModelSharedAccount["agents"][number]): McpModelSharedAgentBlock | null {
  switch (agent.status) {
    case "active":
      return null;
    case "disabled_by_creator":
      return "creator";
    case "uses_personal":
      return "personal";
    default:
      return "other";
  }
}

/** Why an Agent can't use a personal account it is given to; null only while it can (`active`). */
export type McpModelGivenAgentBlock = "admin" | "creator" | "other";

/**
 * Why an Agent can't use a personal account it is given to: an admin cut it off (excluded, and members can't connect
 * their own), its creator turned this App off for it, or a reason this build doesn't know (AppFather #wg-apps-ux:#61,
 * 35d6a129). Only `active` reads as usable. Read only here, so the field can still move.
 */
export function mcpGivenAgentBlock(agent: McpModelPersonalAccount["agents"][number]): McpModelGivenAgentBlock | null {
  switch (agent.status) {
    case "active":
      return null;
    case "disabled_by_admin":
      return "admin";
    case "disabled_by_creator":
      return "creator";
    default:
      return "other";
  }
}

/** A write's outcome with every list present (a partial answer reads as empty lists). */
export function giveOutcomeOf(result: Partial<McpGiveOutcome> | null | undefined): McpGiveOutcome {
  return { given: Array.isArray(result?.given) ? result.given : [], notGiven: Array.isArray(result?.notGiven) ? result.notGiven : [] };
}

/** Whether a create answered an OAuth sign-in (else an API-key account was made at once). */
export function isMcpModelSignInStart(answer: McpModelSignInStart | { accountId: string }): answer is McpModelSignInStart {
  return typeof (answer as McpModelSignInStart).attemptId === "string";
}
