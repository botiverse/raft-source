import api from "../api/client";
import { markBootMilestone, noteBootWindowRead } from "../boot/bootTiming";
import { forgetScroll, recallPersistedScrollMessageId } from "../components/message/messageTimelineShared";
import { currentMessageWindowRequestGeneration, latestPageLanded, useMessageStore } from "./messageStore";
import { latestPageRequest, messageWindowRequest } from "./messagePagePrefetch";
import type { HeldReadRequest } from "./heldRead";
import type { ChannelWindowLoadOptions } from "./messageStore";
import { useServerStore } from "./serverStore";

export type ChannelWindowChoice =
  | { kind: "message"; messageId: string }
  | { kind: "remembered"; messageId: string }
  | { kind: "latest" };

/** Which window opening this conversation loads: the linked message's, the remembered scroll position's, or the latest page. */
export function channelWindowChoice(channelId: string, focusMessageId: string | null): ChannelWindowChoice {
  if (focusMessageId) return { kind: "message", messageId: focusMessageId };
  const persistedId = recallPersistedScrollMessageId(`channel:${channelId}`);
  return persistedId ? { kind: "remembered", messageId: persistedId } : { kind: "latest" };
}

/** The read the loader opening this window sends (loadMessages, loadMessageContext, loadMessageWindowSilent). */
export function channelWindowRequest(channelId: string, choice: ChannelWindowChoice): HeldReadRequest {
  return choice.kind === "latest" ? latestPageRequest(channelId) : messageWindowRequest(channelId, choice.messageId);
}

/** That read's URL as the API client writes it (the boot script's list and boot timing key reads by it). */
export function channelWindowReadUrl(request: HeldReadRequest): string {
  return api.getUri({ url: request.url, ...request.config });
}

/** The window most recently opened, while its load is under way. */
type OpenWindow = { key: string; load: Promise<void>; preload: boolean; joined: boolean; generation: number };
let latest: OpenWindow | null = null;

/**
 * How long the route preload's settled latest page stands in for ChatPanel's
 * own opening (openChannelWindow, `preload`).
 */
export const PRELOAD_WINDOW_KEPT_MS = 10_000;

let settledPreload: { key: string; channelId: string; load: Promise<void>; settledAt: number; generation: number } | null = null;
/** The page load's first window open is timed (boot timing messages_sent / messages). */
let firstOpenTimed = false;

/**
 * Opening a conversation loads one window: around a linked message (`msg=`),
 * around the remembered scroll position, or the latest page.
 * When `options.takeCurrent === false` (e.g. a companion object window), the
 * load bypasses the main-window `latest`/`settledPreload` singleton and loads
 * into its bucket without claiming `currentChannelId`.
 */
export function openChannelWindow(
  channelId: string,
  focusMessageId: string | null,
  options: { preload?: boolean } & ChannelWindowLoadOptions = {},
): Promise<void> {
  const store = useMessageStore.getState();
  const takeCurrent = options.takeCurrent !== false;
  const loadOptions: ChannelWindowLoadOptions | undefined = takeCurrent
    ? (options.ownerDocument ? { ownerDocument: options.ownerDocument } : undefined)
    : { takeCurrent: false, ownerDocument: options.ownerDocument };
  if (!takeCurrent) {
    const choice = channelWindowChoice(channelId, focusMessageId);
    if (choice.kind === "message") return store.loadMessageContext(channelId, choice.messageId, loadOptions);
    if (choice.kind === "remembered") return store.loadMessageWindowSilent(channelId, choice.messageId, loadOptions);
    return store.loadMessages(channelId, undefined, loadOptions);
  }
  // A load is read for one person (receiver-private ingress): another person's is not joined.
  const key = `${useServerStore.getState().serverEpoch}:${store.currentUserId ?? ""}:${channelId}:${focusMessageId ?? ""}`;
  if (latest?.key === key) {
    latest.joined = true;
    return latest.load;
  }
  const choice = channelWindowChoice(channelId, focusMessageId);
  const kept = settledPreload;
  settledPreload = null;
  if (kept?.key === key && choice.kind === "latest" && !options.preload && keptPreloadUsable(kept)) return kept.load;
  const timed = !firstOpenTimed;
  firstOpenTimed = true;
  if (timed) {
    markBootMilestone("messages_sent");
    noteBootWindowReadFor(channelId, choice);
  }
  const load = choice.kind === "message"
    ? store.loadMessageContext(channelId, choice.messageId, loadOptions)
    : choice.kind === "remembered"
      ? store.loadMessageWindowSilent(channelId, choice.messageId, loadOptions)
      : store.loadMessages(channelId, undefined, loadOptions);
  if (timed) void load.then(() => markBootMilestone("messages"), () => markBootMilestone("messages"));
  const preload = !!options.preload && choice.kind === "latest";
  const generation = currentMessageWindowRequestGeneration();
  const entry: OpenWindow = { key, preload, joined: false, generation, load: load.finally(() => {
    if (latest !== entry) return;
    latest = null;
    if (entry.preload && !entry.joined) settledPreload = { key, channelId, load: entry.load, settledAt: Date.now(), generation };
  }) };
  latest = entry;
  return entry.load;
}

/** Boot timing's prefetch_used: the URL this window's loader reads (loadMessages, loadMessageContext, loadMessageWindowSilent). */
function noteBootWindowReadFor(channelId: string, choice: ChannelWindowChoice): void {
  try {
    noteBootWindowRead(channelWindowReadUrl(channelWindowRequest(channelId, choice)), choice.kind);
  } catch {
    // Telemetry only.
  }
}

function keptPreloadUsable(kept: { channelId: string; settledAt: number; generation: number }): boolean {
  if (Date.now() - kept.settledAt > PRELOAD_WINDOW_KEPT_MS) return false;
  if (currentMessageWindowRequestGeneration() !== kept.generation) return false;
  return useMessageStore.getState().currentChannelId === kept.channelId && latestPageLanded(kept.channelId, kept.generation);
}

/**
 * Back to the latest page (Back to bottom): the remembered position is
 * forgotten first, so this opening and the ones that join it are the latest page.
 */
export function openLatestChannelWindow(channelId: string, options: ChannelWindowLoadOptions = {}): Promise<void> {
  forgetScroll(`channel:${channelId}`);
  return openChannelWindow(channelId, null, options);
}

export function __resetChannelWindowOpenForTest(): void {
  latest = null;
  settledPreload = null;
  firstOpenTimed = false;
}
