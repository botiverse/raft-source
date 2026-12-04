import { normalizeActivityMuteState, normalizeMessageDisplayPrefs } from "../../store/channelDomain";
import { parseSearchOpenParam } from "../../store/searchContentStore";
import { parseTaskConversationParam } from "../../utils/taskConversation";

export const normalizeActivityMuteSettings = normalizeActivityMuteState;
export const normalizeMessageDisplaySettings = normalizeMessageDisplayPrefs;

export function getThreadParentMessageIdFromParam(threadParam: string | null): string | null {
  if (!threadParam) return null;
  const idx = threadParam.indexOf(":");
  if (idx <= 0) return null;
  const parentMessageId = threadParam.slice(idx + 1);
  return parentMessageId || null;
}

export function resolveChatPanelQueryFocusMessageId(searchParams: URLSearchParams): string | null {
  const rawFocusMessageId = searchParams.get("msg");
  // A task conversation deep link (`?task=<chId>:task:<taskId>&msg=<msgId>`) focuses the message inside the task dialog, never the parent channel.
  if (parseTaskConversationParam(searchParams.get("task"))) return null;
  const threadParam = searchParams.get("thread");
  if (!threadParam) return rawFocusMessageId;

  const parentMessageId = getThreadParentMessageIdFromParam(threadParam);
  return rawFocusMessageId === parentMessageId ? rawFocusMessageId : null;
}

/** Search, Activity and Tasks: the routes whose main area shows an `open=` slot. */
const CONTENT_ROUTE = /^\/s\/[^/]+\/(?:search|activity|tasks)(?:\/|$)/;
/** A conversation's own page; a server slug may itself read `channel` or `dm`. */
const CONVERSATION_ROUTE = /^\/s\/[^/]+\/(?:channel|dm)\/([^/]+)(?:\/search)?\/?$/;

/**
 * What the URL shows in the main area, as far as a conversation panel cares:
 * on a content route its `open=` slot (`id` null for a slot that is no
 * conversation: a thread, profile, task), else the `/channel|dm/<id>` page.
 * Null when it names nothing (the assistant's page): its `msg` is the panel's.
 */
export function getUrlConversation(pathname: string, searchParams: URLSearchParams): { id: string | null } | null {
  if (CONTENT_ROUTE.test(pathname)) {
    const slot = parseSearchOpenParam(searchParams.get("open"));
    if (!slot) return null;
    return { id: slot.kind === "channel" || slot.kind === "dm" ? slot.id : null };
  }
  const match = CONVERSATION_ROUTE.exec(pathname);
  if (!match) return null;
  try {
    return { id: decodeURIComponent(match[1]) };
  } catch {
    return { id: match[1] };
  }
}

/** The URL shows something other than `channelId`'s conversation: it hasn't caught up with the panel yet. */
export function urlNamesAnotherConversation(pathname: string, searchParams: URLSearchParams, channelId: string | null): boolean {
  const shown = getUrlConversation(pathname, searchParams);
  return shown !== null && shown.id !== channelId;
}

/**
 * The URL's search params as the panel showing `channelId` reads them: `msg`
 * dropped when the URL names another conversation. A Search/Activity row opens
 * its conversation from the store a render before the router commits its
 * `open=`/`msg=`, so the panel for the new row would otherwise load the previous
 * row's message in its channel (context `wrong_channel`, #triage:#555).
 */
export function chatPanelSearchParamsFor(
  pathname: string,
  searchParams: URLSearchParams,
  channelId: string | null,
): URLSearchParams {
  if (!searchParams.has("msg") || !urlNamesAnotherConversation(pathname, searchParams, channelId)) return searchParams;
  const next = new URLSearchParams(searchParams);
  next.delete("msg");
  return next;
}

export const WORKING_ID_SEPARATOR = "\u0000";
