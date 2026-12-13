import type { MessageId } from "../../../i18n/messages/en";

/**
 * Why an MCP OAuth sign-in (useMcpOAuthSignIn) can't go on in a popup here, and what its one action opens:
 *
 * - `desktop`: Raft Desktop. Sign-in finishes only in a web browser: providers refuse embedded windows, and the
 *   attempt's SameSite=Lax binding cookie is neither stored nor sent from app://raft. No popup is tried; the action opens `webUrl`, the matching page of the web
 *   app, in the system browser.
 * - `popup`: the browser blocked the popup. The action opens `url` from the person's own click; `again` once that
 *   was blocked too, so it is never a silent no-op.
 */
export type McpOAuthBlocked =
  | { kind: "desktop"; webUrl: string }
  | { kind: "popup"; url: string; again: boolean };

/**
 * The banner's words, its action's label and its other button's for a blocked sign-in: every surface that shows
 * one reads them here. In Raft Desktop nothing was started, so the other button is Close, not Cancel sign-in.
 */
export function mcpOAuthBlockedMessages(blocked: McpOAuthBlocked): { message: MessageId; action: MessageId; dismiss: MessageId } {
  if (blocked.kind === "desktop") {
    return { message: "settings.mcpApp.connections.desktopSignIn", action: "settings.mcpApp.connections.openInBrowser", dismiss: "common.close" };
  }
  return {
    message: blocked.again ? "settings.mcpApp.connections.popupBlockedAgain" : "settings.mcpApp.connections.popupBlocked",
    action: "settings.mcpApp.connections.openSignInPage",
    dismiss: "settings.mcpApp.connections.cancelSignIn",
  };
}

/**
 * The waiting banner's words. Blocked: mcpOAuthBlockedMessages. Raft Desktop's sign-in in the system browser
 * (`inBrowser`): finish there, or Cancel and sign in again when the browser never came back (the tab was closed,
 * or the provider dropped a declined sign-in without returning to Raft, as Notion's Cancel does: #proj-desktop:#63).
 * Otherwise the popup's.
 */
export function mcpOAuthWaitingMessage(
  blocked: McpOAuthBlocked | null,
  inBrowser: boolean,
  popup: MessageId = "agent.mcpApps.drawer.waiting",
): MessageId {
  if (blocked) return mcpOAuthBlockedMessages(blocked).message;
  return inBrowser ? "agent.mcpApps.drawer.waitingInBrowser" : popup;
}
