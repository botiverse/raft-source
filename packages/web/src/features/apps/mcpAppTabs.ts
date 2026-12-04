/**
 * An MCP App's details (#wg-apps-ux:#21, Kirby's design; App detail v6): its tabs in the same details as every
 * other App.
 * - `overview`: what it is (its profile, with Edit for App managers), its accounts (v6's 账号, first: cindyz,
 *   #wg-apps-ux:cb98f1eb), who can use it, its tools, its information, and Remove (or Delete) at the end;
 * - `sharing`: Distribution (App managers only).
 * Its accounts were a tab of their own until v6 put them on Overview; an old `?app_tab=accounts` opens Overview.
 */
export const MCP_APP_TABS = ["overview", "sharing"] as const;
export type McpAppTab = typeof MCP_APP_TABS[number];

/** A tab's value as the Tabs or an address (`?app_tab=`) report it. */
export function isMcpAppTab(value: string | null | undefined): value is McpAppTab {
  return typeof value === "string" && (MCP_APP_TABS as readonly string[]).includes(value);
}

const MEMBER_TABS: readonly McpAppTab[] = ["overview"];

/** The tabs this viewer has: a member (R15) Overview alone (no tab row), with their own accounts; an App manager both. */
export function mcpAppTabsFor(canManage: boolean): readonly McpAppTab[] {
  return canManage ? MCP_APP_TABS : MEMBER_TABS;
}
