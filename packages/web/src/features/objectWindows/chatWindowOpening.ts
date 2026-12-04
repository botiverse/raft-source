import type { MouseEvent as ReactMouseEvent } from "react";
import type { IntlShape } from "react-intl";
import { showToast } from "../../components/toastBridge";
import {
  MAX_OBJECT_WINDOWS,
  canOpenObjectWindows,
  openObjectWindowDetailed,
  replaceObjectWindowObject,
  useObjectWindowStore,
} from "./objectWindowStore";
import { canUseChatObjectWindow } from "./chatObjectWindowFlag";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { isApplePlatform } from "../../utils/keyboardShortcuts";
import { useServerStore } from "../../store/serverStore";

/**
 * Chat object windows (`chat_object_window_v0`, #proj-workspace:#377 PR 2):
 * Channel, Human DM, Agent DM, and Agent Lounge windows in Raft Desktop.
 * One window per `channelId` (`key: channelId`); re-opening raises the
 * existing window instead of opening a duplicate.
 */
export const CHAT_OBJECT_WINDOW_KIND = "chat";

export interface ChatWindowPayload {
  channelId: string;
}

/** Read a `"chat"` object window payload defensively from unknown store data. */
export function chatWindowPayloadOf(payload: unknown): ChatWindowPayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { channelId } = payload as Partial<ChatWindowPayload>;
  if (typeof channelId !== "string" || channelId.length === 0) return null;
  return { channelId };
}

/** Platform check aligned with the Desktop shell bridge when available. */
export function isChatWindowApplePlatform(): boolean {
  const platform = getDesktopBridge()?.platform;
  if (platform) return platform === "darwin";
  return isApplePlatform(typeof navigator === "undefined" ? "" : navigator.platform);
}

/**
 * Primary click with Cmd (macOS) or Ctrl (Windows/Linux) ONLY.
 * Strictly excludes Alt (`⌘ Opt + click` reserved for split view) and Shift
 * (`Shift+click` reserved for #376), and rejects Ctrl+click on macOS.
 */
export function isChatNewWindowClick(
  event: Pick<ReactMouseEvent | MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  apple = isChatWindowApplePlatform(),
): boolean {
  if (event.button !== 0 || event.altKey || event.shiftKey) return false;
  return apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** Platform shortcut hint key in the catalog (`⌘ Click` on macOS, `Ctrl+Click` elsewhere). */
export function chatNewWindowShortcutMessageId(
  apple = isChatWindowApplePlatform(),
): "objectWindow.openInNewWindow.shortcutMac" | "objectWindow.openInNewWindow.shortcutOther" {
  return apple ? "objectWindow.openInNewWindow.shortcutMac" : "objectWindow.openInNewWindow.shortcutOther";
}

/** Format the OS window title (`<conversation> · <serverName>`, falling back to conversation name). */
export function formatChatWindowTitle(conversationName: string, serverName?: string | null): string {
  const trimmedServer = serverName?.trim();
  return trimmedServer ? `${conversationName} · ${trimmedServer}` : conversationName;
}

export interface OpenChatWindowOptions {
  /** The element the window was opened from, so focus returns there on close. */
  from?: Element | null;
  /** Initial OS window title until the panel renders its resolved conversation name. */
  title?: string;
  /** Server whose `chat_object_window_v0` flag governs the click (defaults to active server). */
  serverId?: string | null;
}

export type OpenChatWindowResult = "opened" | "limit" | "disabled";

/** Show the max-windows toast when opening hit `MAX_OBJECT_WINDOWS`, returning `result`. */
export function warnIfObjectWindowLimitReached(
  result: OpenChatWindowResult,
  formatMessage: IntlShape["formatMessage"],
): OpenChatWindowResult {
  if (result === "limit") {
    showToast({
      title: formatMessage({ id: "objectWindow.maxWindowsReached" }, { max: MAX_OBJECT_WINDOWS }),
      type: "info",
    });
  }
  return result;
}

/**
 * Reopen a closed DM or Agent Lounge in the sidebar when opened in a Chat
 * object window (matching main-window route navigation in `useSidebarSync`).
 * Without this, reading a closed-but-unread DM in a Chat window drops its
 * unread count to 0 and makes it vanish from the sidebar.
 */
function reopenHiddenSidebarConversation(channelId: string, serverId: string | null): void {
  if (!channelId || !serverId) return;
  const { current, sidebarOrder, updateSidebarOrder } = useServerStore.getState();
  if (!current || current.id !== serverId) return;
  const hiddenDmIds = sidebarOrder?.hiddenDmIds;
  if (!hiddenDmIds?.includes(channelId) || typeof updateSidebarOrder !== "function") return;
  void updateSidebarOrder({ hiddenDmIds: hiddenDmIds.filter((id) => id !== channelId) });
}

/**
 * Try to open (or raise) the Chat object window for `channelId`: returns
 * `"opened"` when shown, `"limit"` when capped at `MAX_OBJECT_WINDOWS`, or
 * `"disabled"` when outside Raft Desktop, flag-off, or refused by the shell.
 */
export function tryOpenChatInWindow(channelId: string, options?: OpenChatWindowOptions): OpenChatWindowResult {
  if (!channelId || !canOpenObjectWindows()) return "disabled";
  const { current, servers } = useServerStore.getState();
  const serverId = options?.serverId === undefined ? (current?.id ?? null) : options.serverId;
  if (!canUseChatObjectWindow(serverId)) return "disabled";
  const ownerServer = serverId
    ? (current?.id === serverId ? current : servers.find((candidate) => candidate.id === serverId) ?? null)
    : null;
  const result = openObjectWindowDetailed(CHAT_OBJECT_WINDOW_KIND, { channelId } satisfies ChatWindowPayload, {
    key: channelId,
    from: options?.from ?? null,
    title: options?.title,
    server: ownerServer ? { id: ownerServer.id, name: ownerServer.name, slug: ownerServer.slug } : null,
  });
  if (result === "opened") {
    reopenHiddenSidebarConversation(channelId, serverId);
    return "opened";
  }
  if (result === "limit") return "limit";
  return "disabled";
}

/**
 * Open (or raise) the Chat object window for `channelId`. Returns `true` when
 * an object window now shows it; `false` when disabled, outside Raft Desktop,
 * or capped at `MAX_OBJECT_WINDOWS`.
 */
export function openChatInWindow(channelId: string, options?: OpenChatWindowOptions): boolean {
  return tryOpenChatInWindow(channelId, options) === "opened";
}

/** Open (or raise) a Chat object window, showing the limit toast when capped at `MAX_OBJECT_WINDOWS`. */
export function openChatInWindowOrWarn(
  channelId: string,
  options: OpenChatWindowOptions | undefined,
  formatMessage: IntlShape["formatMessage"],
): OpenChatWindowResult {
  return warnIfObjectWindowLimitReached(tryOpenChatInWindow(channelId, options), formatMessage);
}

/**
 * Switch an open Chat object window `name` in-place to `channelId` (used for
 * going between an agent's Lounge and private chat inside a window). If `channelId` already
 * has its own open window, raises that window and closes `name`.
 */
export function replaceChatWindow(name: string, channelId: string, options?: { title?: string }): boolean {
  if (!channelId) return false;
  // Capture owning server before replaceObjectWindowObject may close `name` when merging into an existing window.
  const serverId = useObjectWindowStore.getState().windows.get(name)?.server?.id ?? null;
  const replaced = replaceObjectWindowObject(name, { channelId } satisfies ChatWindowPayload, {
    key: channelId,
    title: options?.title,
  });
  if (replaced) {
    reopenHiddenSidebarConversation(channelId, serverId);
  }
  return replaced;
}
