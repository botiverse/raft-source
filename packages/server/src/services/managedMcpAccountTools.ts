/**
 * Whose tool list counts (#wg-apps-ux:#61, Tenny dfd0b785, Warden 7294baba).
 *
 * The App's catalogue (`managed_mcp_servers.tool_catalog`) is written only by a shared account's
 * sign-in or refresh. A member's own account keeps the list its sign-in saw on its own Connection
 * (`managed_mcp_credentials.tool_catalog`), which is:
 * - shown only to that account's owner, and only while the App has no list of its own
 *   (`mcpAppToolsForViewer`); everyone else gets `known: false`;
 * - used for an Agent on THAT account, again only while the App has no list
 *   (`effectiveMcpToolCatalog`). An Agent on the shared account or a legacy pin only ever reads the
 *   App's list.
 * An admin's `allowed_tools` only narrows either list; it never adds a tool.
 */
import type { ManagedMcpToolCatalogEntry } from "@botiverse/raft-shared";

export type McpToolListSource = "app" | "own_account";

/** The Connection an Agent is on (or waits for), as far as its tools go. */
export interface McpToolAccount {
  ownerKind: "shared" | "personal";
  toolCatalog: ManagedMcpToolCatalogEntry[] | null;
}

/** The tools an Agent on `account` is checked against, before `allowed_tools`. */
export function effectiveMcpToolCatalog(
  appCatalog: ManagedMcpToolCatalogEntry[],
  account: McpToolAccount | null,
): { tools: ManagedMcpToolCatalogEntry[]; source: McpToolListSource } {
  if (appCatalog.length > 0) return { tools: appCatalog, source: "app" };
  if (account?.ownerKind === "personal" && account.toolCatalog && account.toolCatalog.length > 0) {
    return { tools: account.toolCatalog, source: "own_account" };
  }
  return { tools: appCatalog, source: "app" };
}

/** `allowed_tools` applied to a list: `null` (unset) keeps every tool; a list only narrows. */
export function allowedMcpTools(
  tools: ManagedMcpToolCatalogEntry[],
  allowedTools: string[] | null | undefined,
): ManagedMcpToolCatalogEntry[] {
  if (allowedTools === null || allowedTools === undefined) return tools;
  return tools.filter((tool) => allowedTools.includes(tool.name));
}

export type McpAppToolsView =
  | { known: false }
  | { known: true; source: McpToolListSource; items: Array<{ name: string; description: string | null }> };

/**
 * The App view's tools for one viewer: the App's list; else the viewer's OWN account's list; else
 * unknown. `viewerOwnAccount` must be the viewer's own personal Connection on this App (never someone
 * else's, whatever the viewer's role).
 */
export function mcpAppToolsForViewer(
  appCatalog: ManagedMcpToolCatalogEntry[],
  viewerOwnAccount: Pick<McpToolAccount, "toolCatalog"> | null,
): McpAppToolsView {
  const items = (tools: ManagedMcpToolCatalogEntry[]) => tools.map((tool) => ({ name: tool.name, description: tool.description ?? null }));
  if (appCatalog.length > 0) return { known: true, source: "app", items: items(appCatalog) };
  if (viewerOwnAccount?.toolCatalog && viewerOwnAccount.toolCatalog.length > 0) {
    return { known: true, source: "own_account", items: items(viewerOwnAccount.toolCatalog) };
  }
  return { known: false };
}
