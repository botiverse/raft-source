import type { HiddenHistoryMessage } from "../../store/hiddenHistoryStore";

/**
 * A message link's preview that the server answered "not found" for this
 * person (#triage:#555): remembered for a while, so the link isn't asked
 * again each time its message renders. Without it every visit to a
 * conversation sent one 404 per dead link on screen (the preview is silent, so
 * nobody saw them): a link to a message this person can't see, or to an id
 * that never existed. Only the Server's own 404 (`message_not_found`) is remembered, never a failed or slow
 * request, and only for MISS_KEPT_MS: joining the linked conversation later
 * shows the preview again after that.
 */
export const PERMALINK_PREVIEW_MISS_KEPT_MS = 10 * 60_000;
const MAX_MISSES = 500;

const misses = new Map<string, number>();

function keyOf(viewer: { userId: string | null | undefined; serverId: string | null | undefined }, link: { channelId: string | null | undefined; messageId: string }): string | null {
  if (!viewer.userId || !viewer.serverId) return null;
  return `${viewer.userId}\u0000${viewer.serverId}\u0000${link.channelId ?? ""}\u0000${link.messageId}`;
}

export function permalinkPreviewMissed(
  viewer: { userId: string | null | undefined; serverId: string | null | undefined },
  link: { channelId: string | null | undefined; messageId: string },
  now = Date.now(),
): boolean {
  const key = keyOf(viewer, link);
  if (!key) return false;
  const at = misses.get(key);
  if (at === undefined) return false;
  if (now - at < PERMALINK_PREVIEW_MISS_KEPT_MS) return true;
  misses.delete(key);
  return false;
}

export function rememberPermalinkPreviewMiss(
  viewer: { userId: string | null | undefined; serverId: string | null | undefined },
  link: { channelId: string | null | undefined; messageId: string },
  now = Date.now(),
): void {
  const key = keyOf(viewer, link);
  if (!key) return;
  misses.delete(key);
  misses.set(key, now);
  while (misses.size > MAX_MISSES) {
    const oldest = misses.keys().next().value;
    if (oldest === undefined) break;
    misses.delete(oldest);
  }
}

/**
 * Whether a failed preview read is the Server's own "not found" (a 404 with a code,
 * `message_not_found` today): not a bare 404 from a proxy or a deploy, not the plan's
 * history window (`history_limited`), not a request that failed.
 */
export function isPermalinkPreviewMiss(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response;
  // refusal-ok: the Server's own 404 (it carries a code; a proxy's bare 404 does not), except the
  // listed history_limited (behind the history window, not missing): the context route sends 404
  // only for those two, and message_not_found only names the miss.
  const code = response?.data?.code;
  return response?.status === 404 && typeof code === "string" && code !== "" && code !== "history_limited";
}

/**
 * A link whose preview the server answered "older than the plan's history
 * window" (404 `history_limited`) for this person (#triage:#555): the header
 * it sent (who and when) is kept, so the older-quote card renders without
 * asking again. That answer only changes with the server's plan, so the plan
 * is part of the key (an upgrade asks again) and there is no time limit; a
 * message never comes back inside the window by itself. Without it every
 * render of the row re-asked: one person sent 143 such 404s in a day for 3
 * links.
 */
const MAX_OLDER = 500;
const olderAnswers = new Map<string, HiddenHistoryMessage>();

type PreviewViewer = { userId: string | null | undefined; serverId: string | null | undefined; plan: string | null | undefined };

function olderKeyOf(viewer: PreviewViewer, link: { channelId: string | null | undefined; messageId: string }): string | null {
  const base = keyOf(viewer, link);
  // Only Free has a history window. Under another plan a history_limited
  // answer is the server still on the old plan (an upgrade mid-request), so it
  // is not kept.
  if (!base || viewer.plan !== "free") return null;
  return `${base}\u0000${viewer.plan}`;
}

export function permalinkPreviewOlderAnswer(
  viewer: PreviewViewer,
  link: { channelId: string | null | undefined; messageId: string },
): HiddenHistoryMessage | null {
  const key = olderKeyOf(viewer, link);
  if (!key) return null;
  return olderAnswers.get(key) ?? null;
}

export function rememberPermalinkPreviewOlder(
  viewer: PreviewViewer,
  link: { channelId: string | null | undefined; messageId: string },
  target: HiddenHistoryMessage,
): void {
  const key = olderKeyOf(viewer, link);
  if (!key) return;
  olderAnswers.delete(key);
  olderAnswers.set(key, target);
  while (olderAnswers.size > MAX_OLDER) {
    const oldest = olderAnswers.keys().next().value;
    if (oldest === undefined) break;
    olderAnswers.delete(oldest);
  }
}

export function __resetPermalinkPreviewMissesForTests(): void {
  misses.clear();
  olderAnswers.clear();
}
