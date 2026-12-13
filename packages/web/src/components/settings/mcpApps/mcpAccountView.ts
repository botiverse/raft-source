/**
 * How the Accounts section (RFC 087 §7.3) reads one Connection: its kind, its owner and its label,
 * the layout its rows share, the Agents an account's picker starts from, and what Connect account's
 * head says of the App. Pure, for McpAccountRow, McpAccountEditAgentsDialog, McpConnectAccountDialog,
 * McpAppConnectionsSection and McpAppMemberAccounts.
 */
import type { IntlShape } from "react-intl";
import { currentTimeMs } from "@botiverse/raft-shared";
import { connectionDisplayName } from "./McpConnectionRow";
import type { McpPickerValue } from "./mcpAccountAgentRows";
import { getDomainFromUrl } from "../../../features/apps/connected-apps/getDomainFromUrl";
import { formatRelativeTime } from "../../../utils/relativeTime";
import type { McpAccountKind, McpAgentAccountView, McpAppView, McpConnectionView } from "./mcpAppApi";

/**
 * The container the account rows answer to (RFC 087 §7.3, R35/R36): three columns from 32rem, one
 * account per line below. raft-ui's ListRow has no column layout yet, so the grid is composed here
 * (follow-up: a column layout upstream in raft-ui).
 */
export const MCP_ACCOUNTS_CONTAINER_CLASS = "@container/mcp-accounts";
/**
 * The rows' group on a wide container owns the columns, Account · Agents · actions, and the
 * heads and rows take them as a subgrid: the actions column is as wide as the widest row's, so a
 * grid per row gave each row (and the heads, with no actions) columns of its own.
 */
export const MCP_ACCOUNT_ROWS_CLASS = "@lg/mcp-accounts:grid @lg/mcp-accounts:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] @lg/mcp-accounts:gap-x-3";
/** One ListRow of the group: the heads, or an account. */
export const MCP_ACCOUNT_ROW_CLASS = "@lg/mcp-accounts:col-span-full @lg/mcp-accounts:grid @lg/mcp-accounts:grid-cols-subgrid";
/** The row's cells: the group's columns on a wide container; stacked, actions at the end of the first line, on a narrow one. */
export const MCP_ACCOUNT_GRID_CLASS = "grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 @lg/mcp-accounts:col-span-full @lg/mcp-accounts:grid-cols-subgrid @lg/mcp-accounts:items-center";

/** The connection's kind: an older server sends none, which is a shared one. */
export function mcpAccountKind(connection: Pick<McpConnectionView, "ownerKind">): McpAccountKind {
  return connection.ownerKind ?? "shared";
}

/**
 * A personal account's owner as a name: their display name, else "Former member" once they left the
 * server (or the server sent no owner), else "A member".
 */
export function mcpAccountOwnerName(connection: Pick<McpConnectionView, "owner">, formatMessage: IntlShape["formatMessage"]): string {
  const owner = connection.owner ?? null;
  const name = owner?.displayName?.trim();
  if (name) return name;
  return formatMessage({ id: !owner || owner.departed ? "settings.mcpApp.accounts.formerMember" : "settings.mcpApp.accounts.aMember" });
}

/** Under this, "Signed in …" is left out: a clock ahead of this one's, or a sign-in this minute. */
const SIGNED_IN_AT_MIN_AGE_MS = 60_000;

/**
 * A team account whose sign-in stopped working (`expired`, or `error` while a sign-in is recorded: the server's
 * mcpConnectionSignInLapsed) and who signed it in, as its row says it (#wg-apps-ux:#51): "Signed in by Bob · needs
 * Bob to sign in again" ("Signed in by you · sign in again" for the viewer) and "Signed in 3 days ago", or, once they
 * left, "The person who signed in has left · an admin needs to sign in again". The time only when the server knows it
 * and it is at least a minute old (a clock ahead, or a sign-in just now, says nothing useful). Null when it hasn't
 * lapsed or nobody's sign-in is known (the row then says any admin can sign in again). Only an App manager's or the
 * account owner's view carries `signedInBy`; a member's never names the signer.
 */
export function mcpLapsedSignerLines(
  connection: Pick<McpConnectionView, "status" | "signedInBy">,
  viewerUserId: string | null,
  formatMessage: IntlShape["formatMessage"],
  locale: string,
): { who: string; when: string | null } | null {
  const signer = connection.signedInBy ?? null;
  if (!signer) return null;
  if (connection.status !== "expired" && connection.status !== "error") return null;
  if (signer.departed) return { who: formatMessage({ id: "settings.mcpApp.accounts.signerLeft" }), when: null };
  const who = viewerUserId !== null && signer.userId === viewerUserId
    ? formatMessage({ id: "settings.mcpApp.accounts.signedInByYou" })
    : signer.displayName?.trim()
      ? formatMessage({ id: "settings.mcpApp.accounts.signedInByNeedsThem" }, { name: signer.displayName.trim() })
      // No name to give (an older server): the sentence's own lowercase words, not "A member" mid-sentence.
      : formatMessage({ id: "settings.mcpApp.accounts.signedInByMember" });
  const at = signer.signedInAt ? Date.parse(signer.signedInAt) : Number.NaN;
  const relative = !Number.isNaN(at) && currentTimeMs() - at >= SIGNED_IN_AT_MIN_AGE_MS ? formatRelativeTime(signer.signedInAt, locale) : null;
  return { who, when: relative ? formatMessage({ id: "settings.mcpApp.accounts.signedInWhen" }, { when: relative }) : null };
}

/** The account's provider label (an email, a workspace), else its name, else "Unnamed connection". */
export function mcpAccountLabel(connection: McpConnectionView, unnamed: string): string {
  return connection.accountLabel?.trim() || connectionDisplayName(connection, unnamed);
}

/**
 * Edit's picker value for an account: the Agents it is given (personal) or pinned to it (team), never
 * "All agents": the default is the row menu's Make default / Remove default (#proj-apps:#121), so
 * Edit only picks Agents, the default included.
 */
export function initialMcpAccountAgents(connection: McpConnectionView): McpPickerValue {
  return { allAgents: false, agentIds: (connection.agents ?? []).map((agent) => agent.agentId) };
}

/**
 * The account one of the viewer's own Agents uses now (App view `myAgents`, R15), as one line: whose
 * it is ("Team account", "Your account", "Bob's account") and its label (an email, a workspace),
 * else its name; "No account it can use" when the server refuses the Agent the App.
 */
export function mcpAgentAccountLine(
  account: McpAgentAccountView | null,
  viewerUserId: string | null,
  formatMessage: IntlShape["formatMessage"],
): string {
  if (!account) return formatMessage({ id: "settings.mcpApp.memberAccounts.noAccount" });
  const who = mcpAgentAccountWho(account, viewerUserId, formatMessage);
  const label = account.label?.trim() || account.name?.trim();
  return label ? formatMessage({ id: "settings.mcpApp.memberAccounts.accountLine" }, { who, account: label }) : who;
}

/** A personal account's owner (`McpAgentAccountView`): their name, "Former member" (null: deleted), else "A member" (absent: an older server). */
export function mcpAgentAccountOwnerName(account: Pick<McpAgentAccountView, "ownerDisplayName">, formatMessage: IntlShape["formatMessage"]): string {
  return account.ownerDisplayName?.trim()
    || formatMessage({ id: account.ownerDisplayName === null ? "settings.mcpApp.accounts.formerMember" : "settings.mcpApp.accounts.aMember" });
}

/** Whose account an Agent uses: "Team account", "Your account" or "Bob's account". */
export function mcpAgentAccountWho(account: McpAgentAccountView, viewerUserId: string | null, formatMessage: IntlShape["formatMessage"]): string {
  if (account.kind === "shared") return formatMessage({ id: "settings.mcpApp.accounts.sharedAccount" });
  if (viewerUserId !== null && account.ownerUserId === viewerUserId) return formatMessage({ id: "settings.mcpApp.accounts.yourAccount" });
  return formatMessage({ id: "settings.mcpApp.accounts.ownerAccount" }, { owner: mcpAgentAccountOwnerName(account, formatMessage) });
}

/**
 * The App the dialog signs in to, as its head says it (v33 C2 connect-notion, accounts-08): its icon by the title,
 * who runs the server and where ("By Notion · mcp.notion.com"), and what its agents do with it (its when to use).
 * `firstAccount`: it has no account yet, so the title isn't "another" (accounts-09).
 */
export interface McpConnectAccountApp {
  logoUrl: string | null;
  maker: string | null;
  host: string | null;
  summary: string | null;
  firstAccount: boolean;
  /**
   * The server's check said a client must be registered by hand (its probe: `manual_required`): automatic registration
   * isn't offered even on an App that takes either (cindyz / AppFather, accounts-08).
   */
  manualClientRequired: boolean;
}

export function mcpConnectAccountApp(view: McpAppView): McpConnectAccountApp {
  return {
    logoUrl: view.profile.logoUrl,
    maker: view.source.publisherName?.trim() || null,
    host: getDomainFromUrl(view.server.endpointUrl),
    summary: view.profile.whenToUse?.trim() || null,
    firstAccount: view.connections.length === 0,
    manualClientRequired: view.server.authProbe?.registration === "manual_required",
  };
}
