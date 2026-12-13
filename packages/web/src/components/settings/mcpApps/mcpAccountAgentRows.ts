/**
 * What an account's agent picker (McpAccountAgentPicker.tsx, RFC 087 §7.2) shows for each Agent and
 * what a choice changes, from `GET /mcp/apps/:appId/account-agents` joined with the agent store.
 * Pure, so the dialogs that save a choice (W2, W4) can show the same summary the picker computes.
 *
 * - A personal account (its owner editing): an Agent on someone else's own account moves to this one
 *   when ticked (R7, Q25, O6). The App explicitly off for an Agent blocks it: a personal account
 *   never overrides that, and only the Agent's managers can turn it back on.
 * - A shared account (an admin): "All agents" is the App's default (Q7). Otherwise the ticked Agents
 *   are pinned to it; one pinned to another shared account moves (Q25). One with a personal account
 *   keeps using that first (it takes priority), so it can't be chosen here, only unpinned if it
 *   already is. While that account is signed out or expired the Agent can't use the App at all (no
 *   shared fallback, RFC 087 §5); it can still be pinned here, for once the grant is gone. One
 *   without the App gets it on save.
 */
import type { McpAccountKind, McpAppAccountAgent } from "./mcpAppApi";

/** The account whose Agents are being chosen. */
export interface McpPickerAccount {
  kind: McpAccountKind;
  connectionId: string;
}

/** One candidate: the account-agents row plus what the agent store says about the Agent. */
export interface McpPickerAgent extends McpAppAccountAgent {
  name: string;
  description: string | null;
  avatarUrl: string | null;
}

/** The choice, as `PUT /mcp/connections/:id/agents` takes it. */
export interface McpPickerValue {
  allAgents: boolean;
  agentIds: string[];
}

/** Another account this Agent uses now (not the one being edited). */
export type McpPickerElsewhere =
  | { kind: "personal"; isViewer: boolean; ownerName: string | null; usable: boolean }
  | { kind: "shared"; name: string | null };

export interface McpPickerRow {
  agent: McpPickerAgent;
  /** The account the Agent uses instead of this one now, if any. */
  elsewhere: McpPickerElsewhere | null;
  /**
   * A shared edit: a working personal account given to the Agent is used before any shared one, so
   * the row is read-only unless the Agent is already pinned here (then it can be unpinned;
   * p:comp-picker semi).
   */
  personalTakesPriority: boolean;
  /**
   * A shared edit: the Agent's personal account is signed out or expired, so the Agent can't use the
   * App until its owner signs in again; no shared account is used meanwhile (RFC 087 §5). Not
   * read-only: a pin chosen here applies once the personal grant is gone.
   */
  personalSignedOut: boolean;
  /** A shared edit: the Agent is pinned to another shared account; choosing it here moves the pin. */
  pinElsewhere: boolean;
  /** The App is off for the Agent: a personal edit can't choose it. */
  blocked: boolean;
  /** A shared edit: the Agent doesn't have the App, so choosing it turns the App on when saved. */
  needsApp: boolean;
  /** Half-checked when not chosen: it uses another account this one could replace or sits under (p:comp-picker semi, Q25). */
  mixed: boolean;
}

export interface McpPickerSummary {
  /** Chosen Agents that leave another account for this one. */
  moved: McpPickerAgent[];
  /** A shared edit: chosen Agents that don't have the App yet (the save turns it on). */
  needsEnable: McpPickerAgent[];
}

/** Search shows from this many candidates. */
export const MCP_PICKER_SEARCH_FROM = 9;

/**
 * Whether a row's checkbox can't be changed: App off in a personal edit, or a personal account first
 * in a shared edit. A row already chosen can always be unticked, so a grant can be taken back.
 */
export function mcpPickerRowLocked(row: McpPickerRow, chosen: boolean): boolean {
  return (row.blocked || row.personalTakesPriority) && !chosen;
}

export function mcpPickerRow(account: McpPickerAccount, agent: McpPickerAgent): McpPickerRow {
  const personal = agent.personalAccount;
  const personalElsewhere = personal !== null && personal.connectionId !== account.connectionId;
  const pin = agent.sharedPin ?? null;
  const pinElsewhere = account.kind === "shared" && pin !== null && pin.connectionId !== account.connectionId;
  let elsewhere: McpPickerElsewhere | null = null;
  const personalUsable = personal?.usable !== false;
  if (personalElsewhere) elsewhere = { kind: "personal", isViewer: personal.isViewer, ownerName: personal.ownerDisplayName, usable: personalUsable };
  else if (pinElsewhere) elsewhere = { kind: "shared", name: pin.label?.trim() || pin.name?.trim() || null };
  const personalTakesPriority = account.kind === "shared" && personal !== null && personalUsable;
  return {
    agent,
    elsewhere,
    personalTakesPriority,
    personalSignedOut: account.kind === "shared" && personal !== null && !personalUsable,
    pinElsewhere,
    blocked: account.kind === "personal" && agent.appExplicitlyOff,
    needsApp: account.kind === "shared" && !agent.appEnabled,
    // Half-checked: the agent uses another account now (Q25), in either edit: a shared account it
    // would be pinned off, or (personal edit) a working personal account ticking moves it from.
    mixed: account.kind === "shared" ? personalTakesPriority || pinElsewhere : personalElsewhere && personalUsable,
  };
}

export function mcpPickerSummary(account: McpPickerAccount, agents: readonly McpPickerAgent[], value: McpPickerValue): McpPickerSummary {
  // "All agents" is the default: it names no Agent, moves none and turns the App on for none.
  if (account.kind === "shared" && value.allAgents) return { moved: [], needsEnable: [] };
  const chosen = new Set(value.agentIds);
  const rows = agents.filter((agent) => chosen.has(agent.agentId)).map((agent) => mcpPickerRow(account, agent));
  return {
    // A personal edit moves an Agent off someone else's own account (usable or not). A shared edit
    // moves only a pin from another shared account: a personal account stays the Agent's only one.
    moved: rows.filter((row) => (account.kind === "personal" ? row.elsewhere?.kind === "personal" : row.pinElsewhere)).map((row) => row.agent),
    needsEnable: rows.filter((row) => row.needsApp).map((row) => row.agent),
  };
}

/** Candidates whose name has the query, case- and width-insensitively. */
export function mcpPickerFilter(agents: readonly McpPickerAgent[], query: string): McpPickerAgent[] {
  const needle = query.normalize("NFKC").trim().toLocaleLowerCase();
  if (!needle) return [...agents];
  return agents.filter((agent) => agent.name.normalize("NFKC").toLocaleLowerCase().includes(needle));
}

/** The agent store's fields a candidate needs. */
export interface McpPickerStoreAgent {
  id: string;
  name: string;
  /** An App's own bot (it posts as the App): listed among the server's agents, with no use for an account. */
  managedByAppInstallId?: string | null;
  displayName?: string | null;
  description?: string | null;
  avatarUrl?: string | null;
}

/**
 * The rows the account pickers offer: agents only (v33 C2, accounts-09). An App's own bot is dropped unless it already
 * uses an account of this App (a personal one given to it, or a team one pinned), which stays visible to be taken back.
 */
export function mcpAgentRowsOnly<Row extends McpAppAccountAgent>(rows: readonly Row[], storeAgents: readonly McpPickerStoreAgent[]): Row[] {
  const appBots = new Set(storeAgents.filter((agent) => agent.managedByAppInstallId).map((agent) => agent.id));
  return rows.filter((row) => !appBots.has(row.agentId) || row.personalAccount !== null || (row.sharedPin ?? null) !== null);
}

/** The account-agents rows as candidates, named from the agent store (display name, else name), in the server's order. */
export function mcpPickerAgents(rows: readonly McpAppAccountAgent[], storeAgents: readonly McpPickerStoreAgent[]): McpPickerAgent[] {
  const byId = new Map(storeAgents.map((agent) => [agent.id, agent]));
  return mcpAgentRowsOnly(rows, storeAgents).map((row) => {
    const agent = byId.get(row.agentId);
    return {
      ...row,
      name: agent?.displayName || agent?.name || row.agentId.slice(0, 8),
      description: agent?.description ?? null,
      avatarUrl: agent?.avatarUrl ?? null,
    };
  });
}

/**
 * The Agents that follow the App's default account now, so change account with it (Make default,
 * Remove default, a new team account given All agents; #proj-apps:#121): the App on for them
 * (`appEnabled`, which the server never sets while it is explicitly off), not pinned to a team account,
 * nor pinned to one that was removed (refused, never the default), and no personal account given to
 * them. A personal account is used first, and while it is signed out the Agent uses no team account
 * either (RFC 087 §5), so neither moves. From `GET /mcp/apps/:appId/account-agents`, so the dialogs
 * can name them (`/default/impact` only counts).
 */
export function mcpDefaultFollowers<Row extends McpAppAccountAgent>(rows: readonly Row[]): Row[] {
  return rows.filter((row) => row.appEnabled && !row.sharedPin && !row.pinnedToRemovedAccount && !row.personalAccount);
}
