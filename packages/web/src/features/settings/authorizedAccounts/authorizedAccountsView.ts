/**
 * How Settings › App authorizations' connected accounts (RFC 087, Q5) read `GET /mcp/accounts`: one account row as the
 * App detail's Connection view (for the W2 Edit agents dialog and its helpers), whether it signs in
 * with OAuth, and whether some Agent of an App uses a member's own account. Pure, for the tab's
 * components.
 */
import type { McpAccountRow, McpAccountsView, McpConnectionView } from "../../../components/settings/mcpApps/mcpAppApi";

/** The three parts of the page: the viewer's own accounts, the shared ones and other members' (admins). */
export type AuthorizedAccountsSectionKind = "mine" | "shared" | "members";

/**
 * Whether the account signs in with OAuth, so Sign in again and Sign out apply here. A personal
 * account always does (the server refuses personal API keys, G10). A shared one only when the
 * server says `authKind: "oauth"`: an API-key account, or one from a server that doesn't send the
 * kind yet, is fixed from its App's page, never guessed at here.
 */
export function accountRowSignsIn(row: Pick<McpAccountRow, "kind" | "authKind">): boolean {
  return row.kind === "personal" || row.authKind === "oauth";
}

/** The sign-in ran out or was never finished: someone has to sign in again. */
export function accountRowExpired(row: Pick<McpAccountRow, "status">): boolean {
  return row.status === "needs_auth" || row.status === "expired";
}

/** One account row as the App detail's Connection view, for the W2 dialogs and helpers. */
export function accountRowConnection(row: McpAccountRow): McpConnectionView {
  return {
    id: row.connectionId,
    name: row.name,
    // The Edit agents dialog doesn't read it; an unknown kind is "headers", which offers no sign-in.
    authKind: accountRowSignsIn(row) ? "oauth" : "headers",
    isServerDefault: row.kind === "shared" && row.allAgents,
    status: row.status,
    accountLabel: row.label,
    headerNames: [],
    lastCheckedAt: null,
    lastError: null,
    createdAt: row.createdAt,
    signedInBy: row.signedInBy,
    ownerKind: row.kind,
    owner: row.owner,
    agents: row.agents,
  };
}

/**
 * The Apps where some Agent is given a member's own working account, so the shared default's "All
 * agents" isn't everyone ("Some use their own account").
 */
export function appsWithOwnAccountsInUse(view: Pick<McpAccountsView, "mine" | "members">): ReadonlySet<string> {
  const apps = new Set<string>();
  for (const row of [...view.mine, ...(view.members ?? [])]) {
    if (row.kind === "personal" && row.status === "ready" && row.agents.length > 0) apps.add(row.app.id);
  }
  return apps;
}
