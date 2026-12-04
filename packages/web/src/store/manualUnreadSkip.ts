import { hasMainChatReadOwnerForChannel } from "./chatReadOwnerRegistry";

/**
 * Mark as Unread on the channel the person is in: every auto-read of it
 * (opening, scrolling to the bottom, live messages) is skipped, so the channel
 * stays unread while they are in it (store/autoReadHold's `isAutoReadHeld`
 * asks here too). The mark goes when they leave it (no chat panel shows it any
 * more, or another channel takes the window), mark it read, or send a message
 * in it. Kept per tab session, so a reload of that channel's page doesn't
 * read it either; a reload onto any other page (settings, Activity, the root
 * address) drops it, as the person is no longer in the channel.
 */
const MANUAL_UNREAD_SKIP_STORAGE_KEY = "slock_manual_unread_skip";

/** The channel or DM the page loaded on (`/s/<server>/channel/<id>`), if any. */
function bootConversationId(): string | null {
  const pathname = typeof location === "undefined" ? "" : location.pathname;
  return /^\/s\/[^/]+\/(?:channel|dm)\/([0-9A-Za-z_-]+)\/?$/.exec(pathname)?.[1] ?? null;
}

function loadManualUnreadSkips(): Set<string> {
  try {
    const raw = sessionStorage.getItem(MANUAL_UNREAD_SKIP_STORAGE_KEY);
    if (!raw) return new Set();
    const channelIds = JSON.parse(raw);
    const bootId = bootConversationId();
    const kept = Array.isArray(channelIds) && bootId && channelIds.includes(bootId) ? new Set([bootId]) : new Set<string>();
    if (kept.size !== (Array.isArray(channelIds) ? channelIds.length : 0)) persistManualUnreadSkips(kept);
    return kept;
  } catch {
    return new Set();
  }
}

function persistManualUnreadSkips(channelIds: Set<string>) {
  try {
    if (channelIds.size === 0) {
      sessionStorage.removeItem(MANUAL_UNREAD_SKIP_STORAGE_KEY);
    } else {
      sessionStorage.setItem(MANUAL_UNREAD_SKIP_STORAGE_KEY, JSON.stringify([...channelIds]));
    }
  } catch {
    // ignore storage errors
  }
}

const manualUnreadSkipChannels = loadManualUnreadSkips();

export function isManuallyUnread(channelId: string | null | undefined): boolean {
  return !!channelId && manualUnreadSkipChannels.has(channelId);
}

export function rememberManualUnread(channelId: string) {
  manualUnreadSkipChannels.add(channelId);
  persistManualUnreadSkips(manualUnreadSkipChannels);
}

export function forgetManualUnread(channelId: string) {
  if (!manualUnreadSkipChannels.delete(channelId)) return;
  persistManualUnreadSkips(manualUnreadSkipChannels);
}

/** Forgets the marks on channels no main chat panel shows: the person left them (or a reload opened another). */
export function forgetManualUnreadLeft() {
  let changed = false;
  for (const channelId of manualUnreadSkipChannels) {
    if (hasMainChatReadOwnerForChannel(channelId)) continue;
    manualUnreadSkipChannels.delete(channelId);
    changed = true;
  }
  if (changed) persistManualUnreadSkips(manualUnreadSkipChannels);
}
