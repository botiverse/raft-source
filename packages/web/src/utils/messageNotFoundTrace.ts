/**
 * slock.message_not_found — one event each time a message read finds the
 * message not there (bug #555), whether or not the app says so: about 5,000
 * context 404s a week reach people, many repeated within a minute by the same
 * person, most at the moment a channel opens. This event says what led to
 * the read (a person's action, or an address or scroll position the app
 * replayed by itself), where it was, and joins the request's trace, where the
 * server's `message_context.not_found` event says why (reason,
 * message_id_hash).
 *
 * Fields (closed sets; no message, conversation, person or server id, no URL):
 *   surface       chat_window (a channel opened around a message: `?msg=`, a
 *                 jump; the "Message not found" toast, or the landed link's
 *                 page) | remembered_window (a channel reopened at the
 *                 remembered scroll position; silent, it falls back to the
 *                 latest messages) | thread_focus (a thread opened on a reply
 *                 it doesn't have) | quote_jump (a quote's original) |
 *                 permalink (a Raft link clicked in a message) |
 *                 permalink_preview (the quote card a message draws for a
 *                 Raft link in it: every render reads the context; silent) |
 *                 link_landing_local (the landed link's page with no request:
 *                 its `thread` names another conversation, or the
 *                 conversation is not in the sidebar's list)
 *   shown         the person was told (a toast or the page); false for a
 *                 silent fallback, for a read a later one superseded, and for
 *                 a known replay on chat_window / thread_focus: an address
 *                 the app replayed by itself (url_restore with restore_kind
 *                 reload, tab_restore, desktop_resume, history_traversal or
 *                 server_switch; not `other`) opens at the latest messages /
 *                 replies with no toast (isReplayedMessageNotFound)
 *   trigger       a person's action: user_link (an in-app link or jump) |
 *                 external_link (this page was opened on the link, from
 *                 outside or typed) | search | activity | saved | quote_jump
 *                 | thread_focus (a thread opened on a reply);
 *                 or a replay, nobody asked for this message just now:
 *                 remembered_scroll (the channel's remembered scroll anchor)
 *                 | url_restore (an address the app or browser replayed);
 *                 or render (a message on screen drew a permalink preview)
 *   trigger_kind  user_action | replay | render
 *   restore_kind  url_restore only: reload | tab_restore (the first load was
 *                 Back/Forward, a restored tab) | desktop_resume (Raft Desktop
 *                 reopened the page after an update) | history_traversal
 *                 (Back/Forward in the app) | server_switch (within
 *                 SERVER_SWITCH_MS of switching servers) | other (an address
 *                 the app wrote itself, e.g. a remembered tab or location)
 *   cause         http_404 | http_400 | http_403 | http_error (a request
 *                 answered "not found" but this surface doesn't keep which) |
 *                 local_miss (no request, or a 200 without the message)
 *   status_code   the HTTP status, with an http_* cause
 *   server_code   the answer's `code`: message_not_found | message_id_invalid
 *                 | channel_id_invalid | history_limited | other
 *   prefetched    the read was the one sent at the click (conversationPrefetch)
 *   superseded    the answer came after its view moved on (a later window
 *                 read, an unmounted preview): nobody saw it
 *
 * The failed request's trace id (random, not a person), when there was one,
 * is the event's own trace id (the log record's trace_id), so the event sits
 * on the same trace as the request's web.http.client and server.http.request.
 *
 * A person's action is noted where it starts (noteMessageOpenIntent) with the
 * message it asked for; a not-found for that message within INTENT_MS is that
 * action's. Anything else is a replay, classified by how the page got to the
 * address it shows (captureMessageNotFoundBoot, at boot).
 *
 * Consumer: bug #555 triage (Tenny); registered in packages/shared
 * traceFamilyRegistry; documented in docs/observability/reading-telemetry.md.
 */
import { isMessageLinkLanding, parseMessageLink } from "./messageLinkLanding";
import { desktopResumedLocation } from "./pageLanding";
import { traceIdFromError } from "./requestTraceId";
import { emitWebEvent } from "./webAuthTrace";
import type { EmitWebEventOptions } from "./webAuthTrace";

const MESSAGE_NOT_FOUND = "slock.message_not_found" as const;

/** How long after a person asked for a message its not-found is still theirs. */
export const INTENT_MS = 60_000;
/** How long after a server switch a replayed address counts as the switch's. */
export const SERVER_SWITCH_MS = 30_000;

export type MessageNotFoundSurface = "chat_window" | "remembered_window" | "thread_focus" | "quote_jump" | "permalink" | "permalink_preview" | "link_landing_local";
export type MessageOpenIntent = "user_link" | "search" | "activity" | "saved" | "quote_jump" | "thread_focus";
export type MessageNotFoundUserTrigger = MessageOpenIntent | "external_link";
export type MessageNotFoundTrigger = MessageNotFoundUserTrigger | "remembered_scroll" | "url_restore" | "render";
export type MessageNotFoundRestoreKind = "reload" | "tab_restore" | "desktop_resume" | "history_traversal" | "server_switch" | "other";
export type MessageNotFoundCause = "http_404" | "http_400" | "http_403" | "http_error" | "local_miss";
type ServerCode = "message_not_found" | "message_id_invalid" | "channel_id_invalid" | "history_limited" | "other";
export type MessageNotFoundOrigin =
  | { trigger: MessageNotFoundUserTrigger | "remembered_scroll" | "render" }
  | { trigger: "url_restore"; restoreKind: MessageNotFoundRestoreKind };

const USER_TRIGGERS: ReadonlySet<MessageNotFoundTrigger> = new Set<MessageNotFoundUserTrigger>([
  "user_link", "external_link", "search", "activity", "saved", "quote_jump", "thread_focus",
]);
const SERVER_CODES: ReadonlySet<string> = new Set<ServerCode>(["message_not_found", "message_id_invalid", "channel_id_invalid", "history_limited"]);

type Intent = { messageId: string; trigger: MessageOpenIntent; atMs: number };
/** The last few asks, newest last: one action may ask for two messages (Saved: a thread's parent, then the reply). */
let intents: Intent[] = [];
const MAX_INTENTS = 8;
let boot: { key: string | null; navigationType: string | null; desktopResumed: boolean } | null = null;
let lastPop: { key: string | null; atMs: number } | null = null;
let lastServerSwitchAtMs: number | null = null;

/** A message link's identity: its path and the message/thread it names, not the panel params beside them. */
function locationKey(pathname: string, search: string): string | null {
  const target = parseMessageLink(pathname, search);
  return target ? `${pathname}\u0000${target.messageId ?? ""}\u0000${target.thread ?? ""}` : null;
}

/** An address, and (captureMessageNotFoundLocation) when the read on it started. */
export type MessageNotFoundLocation = { pathname: string; search: string; atMs?: number };

function currentLocation(): MessageNotFoundLocation {
  if (typeof window === "undefined") return { pathname: "", search: "" };
  return { pathname: window.location.pathname, search: window.location.search };
}

/**
 * The address a read started on, and when (MessageNotFoundReport.location): a
 * late answer is classified by them, not by wherever the page is when it lands
 * (which would make a restored address's miss read `other`), nor by when it
 * lands (a slow 404 after a click is still the person's: INTENT_MS counts to
 * the request's start).
 */
export function captureMessageNotFoundLocation(nowMs: number = Date.now()): MessageNotFoundLocation {
  return { ...currentLocation(), atMs: nowMs };
}

/** The same message: equal, or one is the other's 8-hex short id. */
function sameMessage(a: string, b: string): boolean {
  return a === b || (a.length !== b.length && (a.startsWith(b) || b.startsWith(a)));
}

/** A person asked for this message (a click, a search result, Activity, Saved, a quote). */
export function noteMessageOpenIntent(messageId: string | null | undefined, trigger: MessageOpenIntent, nowMs: number = Date.now()): void {
  if (!messageId) return;
  intents = [...intents.filter((noted) => noted.messageId !== messageId), { messageId, trigger, atMs: nowMs }].slice(-MAX_INTENTS);
}

/** The app switched servers (serverStore); a replayed address soon after is the switch's. */
export function noteServerSwitch(nowMs: number = Date.now()): void {
  lastServerSwitchAtMs = nowMs;
}

/**
 * Called once at boot (main.tsx), before the router touches the URL: the
 * address this page loaded on and how (navigate / reload / back_forward), and
 * Back/Forward inside the app from then on.
 */
export function captureMessageNotFoundBoot(): void {
  if (boot || typeof window === "undefined") return;
  const { pathname, search } = currentLocation();
  let navigationType: string | null = null;
  try {
    const [entry] = globalThis.performance?.getEntriesByType?.("navigation") ?? [];
    navigationType = (entry as PerformanceNavigationTiming | undefined)?.type ?? null;
  } catch {
    navigationType = null;
  }
  const resumed = desktopResumedLocation();
  const key = locationKey(pathname, search);
  boot = { key, navigationType, desktopResumed: !!resumed && locationKey(resumed.pathname, resumed.search) === key };
  window.addEventListener("popstate", () => {
    const now = currentLocation();
    lastPop = { key: locationKey(now.pathname, now.search), atMs: Date.now() };
  });
}

export interface MessageNotFoundTriggerInput {
  messageId: string | null;
  nowMs: number;
  intents: readonly Intent[];
  /** This page's address is a link it landed on (messageLinkLanding). */
  landing: boolean;
  /** The address now, as a message link's key (null when it isn't one). */
  locationKey: string | null;
  boot: { key: string | null; navigationType: string | null; desktopResumed: boolean } | null;
  lastPop: { key: string | null; atMs: number } | null;
  lastServerSwitchAtMs: number | null;
}

/** What led to this not-found: the person's action for this message, else how the app got to the address. */
export function classifyMessageNotFoundTrigger(input: MessageNotFoundTriggerInput): MessageNotFoundOrigin {
  const { messageId, nowMs } = input;
  const asked = messageId
    ? [...input.intents].reverse().find((noted) => sameMessage(noted.messageId, messageId) && nowMs - noted.atMs <= INTENT_MS)
    : undefined;
  if (asked) return { trigger: asked.trigger };
  if (input.landing) return { trigger: "external_link" };
  const restore = (restoreKind: MessageNotFoundRestoreKind): MessageNotFoundOrigin => ({ trigger: "url_restore", restoreKind });
  const key = input.locationKey;
  if (key !== null && input.lastPop?.key === key) return restore("history_traversal");
  if (key !== null && input.boot?.key === key) {
    if (input.boot.desktopResumed) return restore("desktop_resume");
    if (input.boot.navigationType === "reload") return restore("reload");
    if (input.boot.navigationType === "back_forward") return restore("tab_restore");
  }
  if (input.lastServerSwitchAtMs !== null && nowMs - input.lastServerSwitchAtMs <= SERVER_SWITCH_MS) return restore("server_switch");
  return restore("other");
}

/** The server's final answer that a message is not there, or not for this reader (400, 403, 404). */
export function isFinalNotFound(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return status === 400 || status === 403 || status === 404;
}

/** The cause, status, server code and trace id of a failed request's answer. */
export function messageNotFoundRequestFacts(error: unknown): {
  cause: MessageNotFoundCause;
  statusCode: number | null;
  serverCode: ServerCode | null;
  traceId: string | null;
} {
  const response = (error as { response?: { status?: unknown; data?: { code?: unknown } } } | null)?.response;
  const status = typeof response?.status === "number" ? response.status : null;
  const code = response?.data?.code;
  return {
    cause: status === 404 ? "http_404" : status === 400 ? "http_400" : status === 403 ? "http_403" : "http_error",
    statusCode: status,
    serverCode: typeof code === "string" ? (SERVER_CODES.has(code) ? code as ServerCode : "other") : null,
    traceId: traceIdFromError(error),
  };
}

export interface MessageNotFoundReport {
  surface: MessageNotFoundSurface;
  /** The message asked for (never sent: only matched against the noted intent). */
  messageId: string | null;
  /** Whether the person was told. */
  shown: boolean;
  /** The request's failure; none for a local miss. */
  error?: unknown;
  /** A surface that only knows a request answered "not found", and its trace id. */
  cause?: MessageNotFoundCause;
  traceId?: string | null;
  /** The surface knows what started it (a quote jump, a clicked permalink, the remembered scroll anchor). */
  trigger?: MessageNotFoundUserTrigger | "remembered_scroll" | "render";
  prefetched?: boolean;
  /** The read's answer came after its view moved on (a later read, an unmounted preview). */
  superseded?: boolean;
  /** The address the read started on (captureMessageNotFoundLocation); else the one now. Never sent. */
  location?: MessageNotFoundLocation;
}

type Emitter = (name: typeof MESSAGE_NOT_FOUND, attrs: Record<string, unknown>, options: EmitWebEventOptions) => void;
let emitter: Emitter = emitWebEvent;

/** Test seam. */
export function __setMessageNotFoundEmitterForTest(next: Emitter | null): void {
  emitter = next ?? emitWebEvent;
}

/** Test seam. */
export function __resetMessageNotFoundTraceForTest(): void {
  intents = [];
  boot = null;
  lastPop = null;
  lastServerSwitchAtMs = null;
}

/**
 * What led to a not-found for this message read from this address, by this
 * page's own state (intents, boot, Back/Forward, server switch, landing). The
 * intent window counts to the read's start when the location carries it.
 */
export function messageNotFoundOrigin({ messageId, location }: { messageId: string | null; location?: MessageNotFoundLocation }): MessageNotFoundOrigin {
  const { pathname, search, atMs } = location ?? currentLocation();
  return classifyMessageNotFoundTrigger({
    messageId,
    nowMs: atMs ?? Date.now(),
    intents,
    landing: isMessageLinkLanding(pathname, search),
    locationKey: locationKey(pathname, search),
    boot,
    lastPop,
    lastServerSwitchAtMs,
  });
}

function triggerKind(trigger: MessageNotFoundTrigger): "user_action" | "replay" | "render" {
  return USER_TRIGGERS.has(trigger) ? "user_action" : trigger === "render" ? "render" : "replay";
}

/** The replays the app knows positively; `other` is "can't tell", not one of them. */
const KNOWN_REPLAYS: ReadonlySet<MessageNotFoundRestoreKind> = new Set<MessageNotFoundRestoreKind>([
  "reload", "tab_restore", "desktop_resume", "history_traversal", "server_switch",
]);

/**
 * Nobody asked for this message just now, and the app knows it: it replayed
 * the address by itself (reload, restored tab, desktop resume, Back/Forward,
 * server switch) or the remembered scroll anchor. A surface that falls back
 * anyway does so quietly and reports `shown: false`. Anything else keeps its
 * "Message not found", `url_restore` / `other` included: several real opens
 * by a person note no intent (a permalink or ref chip opening a thread, an
 * Activity task row, a notification) and land there. Decided before
 * reporting, by the same classification the report uses; the event's
 * trigger is unchanged.
 */
export function isReplayedMessageNotFound(messageId: string | null, location?: MessageNotFoundLocation): boolean {
  try {
    const origin = messageNotFoundOrigin({ messageId, location });
    if (origin.trigger === "remembered_scroll") return true;
    return origin.trigger === "url_restore" && KNOWN_REPLAYS.has(origin.restoreKind);
  } catch {
    // Unsure: say so, as before.
    return false;
  }
}

/**
 * Nobody noted asking for this message: the app (or the browser) replayed the
 * address, a known replay or not (`url_restore`, `other` included). A surface
 * may check such a miss further before it says so (#triage:#713); a person's
 * action, or a landed link, is told as it is.
 */
export function isAddressReplayMessageNotFound(messageId: string | null, location?: MessageNotFoundLocation): boolean {
  try {
    return messageNotFoundOrigin({ messageId, location }).trigger === "url_restore";
  } catch {
    return false;
  }
}

/** Report one "message not found", told to the person or not (`shown`). Never throws. */
export function reportMessageNotFound(report: MessageNotFoundReport): void {
  try {
    const origin: MessageNotFoundOrigin = report.trigger
      ? { trigger: report.trigger }
      : messageNotFoundOrigin({ messageId: report.messageId, location: report.location });
    const facts = report.error !== undefined ? messageNotFoundRequestFacts(report.error) : null;
    const cause = facts?.cause ?? report.cause ?? "local_miss";
    const traceId = facts?.traceId ?? report.traceId ?? null;
    emitter(MESSAGE_NOT_FOUND, {
      surface: report.surface,
      shown: report.shown,
      trigger: origin.trigger,
      trigger_kind: triggerKind(origin.trigger),
      ...("restoreKind" in origin ? { restore_kind: origin.restoreKind } : {}),
      cause,
      ...(facts?.statusCode != null ? { status_code: facts.statusCode } : {}),
      ...(facts?.serverCode ? { server_code: facts.serverCode } : {}),
      ...(report.prefetched !== undefined ? { prefetched: report.prefetched } : {}),
      ...(report.superseded !== undefined ? { superseded: report.superseded } : {}),
    }, traceId ? { traceId } : {});
  } catch {
    // Reporting must never affect what the person sees.
  }
}
