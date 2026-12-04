/**
 * Whose browser a tab of Raft Desktop's built-in browser is in (DesktopWebPreviewTabIntent `owner`): a conversation
 * (its id, a UUID), or, for an App opened from the rail into the main area (task #415 step 3), the rail. A
 * rail-owned browser is not attached to any conversation: it is the App's page, alone, with no tab strip, so the
 * window's pinned tabs never lead it and none of the tab menu's intents apply to it (apps/desktop
 * webPreviewTabList.ts). Its owner names the server and the App: `rail:<serverId>:<clientId>`, never a UUID, so it
 * is never taken for a conversation's. Only a shell whose list says `railTabs` keeps such browsers by these rules.
 */
export const RAIL_BROWSER_OWNER_PREFIX = "rail:";

/** The rail-owned browser of the App `clientId` (an `app:<clientId>` place) on the server `serverId`. */
export function railBrowserOwner(serverId: string, clientId: string): string {
  return `${RAIL_BROWSER_OWNER_PREFIX}${serverId}:${clientId}`;
}

/** Whether `owner` is a rail-owned browser's (railBrowserOwner), not a conversation's. */
export function isRailBrowserOwner(owner: unknown): owner is string {
  return typeof owner === "string" && owner.startsWith(RAIL_BROWSER_OWNER_PREFIX);
}
