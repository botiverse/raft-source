/**
 * `web.view.switch`: from the input that switched the view (a click on a
 * channel, a DM, a thread, a message link or a search result; Back and
 * Forward) to the frame after the target view's message list first showed
 * its messages. Defined with the o11y owner and QA in #triage:8c0d2318;
 * docs/observability/reading-telemetry.md says how to read it.
 *
 * Start hooks: useAppNavigate's guarded navigation and the window's popstate
 * (beginViewSwitchToPath), threadStore.openThread / openTaskModal /
 * openTaskConversationSlot (beginViewSwitch), and a switch to another server in
 * place (beginServerViewSwitch, `scope = server`: the strip, the switcher,
 * the host's ⌘N). End hook: useViewSwitchPaint in the channel, thread, and
 * task conversation message lists. The HTTP client's trace
 * (utils/webHttpClientTrace.ts) reports the requests.
 *
 * Attributes are closed enums and numbers only: the view keys and ids kept
 * here to match requests and lists never leave this module. Tracing never
 * throws into the app.
 */
import { whenLocalTablesHydrated } from "../boot/localTablesReadiness";
import { getDesktopBridge } from "../utils/desktopBridge";
import { useEffect, useLayoutEffect } from "react";
import { BasicTracer } from "@botiverse/raft-shared";
import type { ActiveSpan, TraceSink, TraceStatus } from "@botiverse/raft-shared";
import { webTraceSink } from "./webSpanSink";
import { performanceNow } from "./resourceTiming";
import type { RequestTiming } from "./resourceTiming";
import { machineTraceAttrs } from "./machineInfo";

export type NonConversationPageSurface = "tasks" | "activity" | "artifacts" | "computers" | "members" | "saved";
export type ViewSwitchTarget = "channel" | "dm" | "thread" | "task" | "message_jump" | NonConversationPageSurface;
export type ViewSwitchCache = "hit" | "stale" | "miss";
/** `timeout`: the list showed no data within SWITCH_MAX_MS (a slow or lost answer); `error`: the list showed a failure. */
export type ViewSwitchEnd = "rendered" | "superseded" | "error" | "timeout" | "hidden";
/** What a conversation's list showed when the switch ended `rendered`: messages, or its loaded empty state. */
export type ViewSwitchContent = "messages" | "empty";
/** `server`: the switch also changed the current server (a click on another server's icon); `view`: within one server. */
export type ViewSwitchScope = "view" | "server";
/** The new server's channel list on the device at the start (store/localTables freshness): loaded in this tab, kept from an earlier visit, or none. */
export type ServerChannelListCache = "fresh" | "local" | "empty";
/** Where a server switch lands: its remembered place, or its root, which redirects to a channel once the channel list answers. */
export type ServerSwitchLanding = "place" | "root";

export interface ServerSwitchInput {
  /** The new server: its requests (X-Server-Id) are counted for `server_request_delay_ms`. Never emitted. */
  id: string;
  channelListCache: ServerChannelListCache;
}

/** What a message list shows: a skeleton or a "Loading replies…" placeholder, its messages (or its loaded empty state), or a failure. */
export type ViewListState = "pending" | "data" | "error";

export interface ViewSwitchRequest {
  /** When it was sent (the switch's clock). */
  sentAt: number;
  /** A message page or a window around a message (`message_requests`). */
  messages?: boolean;
  done: boolean;
  doneAt?: number;
  bytes?: number;
  timing?: RequestTiming | null;
  /** For a server switch's new server: 1 + the highest wave of its requests answered before this one was sent. */
  wave?: number;
}

interface ActiveSwitch {
  span: ActiveSpan;
  target: ViewSwitchTarget;
  view: string;
  /** Ids whose presence in a request URL makes it this switch's request. */
  matches: Set<string>;
  firstVisit: boolean;
  startAt: number;
  /** The input event's timeStamp to the start hook running (browser work before the handler, plus handler work before navigating); null when the start is not the event's. */
  inputDelayMs: number | null;
  requests: ViewSwitchRequest[];
  /** The first frame after the list showed its placeholder (a skeleton, "Loading replies…"); null when it never did. */
  placeholderAt: number | null;
  /** When the list first showed data, and how many requests had answered by then. */
  dataAt: number | null;
  /** What the list showed with its data (conversation lists only). */
  content: ViewSwitchContent | null;
  answeredBeforeData: number;
  lastAnswerAt: number | null;
  ended: boolean;
  /** `tab.visibility` at the start. */
  visibility: "visible" | "hidden";
  /** The click joined a first read sent while the mouse rested on the row, still in flight: how long before the start it went out. */
  intentLeadMs: number | null;
  /** A switch to another server: its id, what it had cached, where it lands, and the requests sent for it. */
  server: (ServerSwitchInput & { landing: ServerSwitchLanding; requests: ViewSwitchRequest[] }) | null;
  /** A root landing whose conversation is not known until the redirect (retargetServerViewSwitch). */
  pendingRoot: boolean;
  cancelPaint?: () => void;
  cancelPlaceholder?: () => void;
  cancelStop?: () => void;
}

/** An input event's timestamp is used when it is at most this old (a later handler, a slow prompt). */
const EVENT_MAX_AGE_MS = 10_000;
/** A switch whose list never shows data ends as `timeout` after this long. */
const SWITCH_MAX_MS = 30_000;
/** A hidden tab paints no frame: the end falls back to this long after the data. */
const PAINT_FALLBACK_MS = 1_000;
/** Cap wait for local-tables hydration before showing a cold desktop server shell. */
const SHELL_LOCAL_TABLES_CAP_MS = 80;
/** Cap wait for Chromium double-rAF so offscreen BrowserWindow views (1 Hz rAF) still hand off promptly. */
const PAINT_COMMIT_CAP_MS = 64;

type Raf = (callback: () => void) => () => void;
/** setTimeout behind the test seam; returns its cancel. */
type SetTimer = (callback: () => void, ms: number) => () => void;

const defaultSetTimer: SetTimer = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

const defaultRaf: Raf = (callback) => {
  if (typeof requestAnimationFrame !== "function") {
    const timer = setTimeout(callback, 0);
    return () => clearTimeout(timer);
  }
  const id = requestAnimationFrame(() => callback());
  return () => {
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
  };
};

let tracer = new BasicTracer({ sink: webTraceSink });
let clock: () => number = () => Date.now();
let raf: Raf = defaultRaf;
let setTimer: SetTimer = defaultSetTimer;
let active: ActiveSwitch | null = null;
let machineAttrs: () => Record<string, string | number | boolean> = machineTraceAttrs;
/** Views that have been switched to in this tab, for `first_visit`. */
let visited = new Set<string>();
/** Views whose list shows data now, with what it shows (conversation lists). */
let onScreen = new Map<string, ViewSwitchContent | null>();

/** The internal key of a conversation's main message list. */
export function conversationView(channelId: string): string {
  return `conversation:${channelId}`;
}

/** The internal key of a thread panel's replies, by the parent message. */
export function threadView(parentMessageId: string): string {
  return `thread:${parentMessageId}`;
}

/** The internal key of a task conversation dialog, by the task id (or pre-v2 parent message id). */
export function taskView(id: string): string {
  return `task:${id}`;
}

/** The internal key of a non-conversation server page (Tasks, Activity, Artifacts, Computers, Members, Saved). */
export function pageView(surface: NonConversationPageSurface, subKey?: string | null): string {
  return subKey ? `page:${surface}:${subKey}` : `page:${surface}`;
}

/**
 * The user's input that is being dispatched, or null. window.event is set
 * for every listener (React's scheduler MessageChannel, network callbacks),
 * so only a trusted event of an input type counts.
 */
const USER_INPUT_TYPES = new Set(["click", "auxclick", "pointerdown", "pointerup", "mousedown", "mouseup", "keydown", "keyup", "touchend", "popstate"]);

function userInputEvent(event: unknown): { timeStamp?: unknown } | null {
  try {
    const candidate = (event ?? (globalThis as { event?: unknown }).event) as { isTrusted?: unknown; type?: unknown } | null | undefined;
    if (!candidate || candidate.isTrusted !== true || typeof candidate.type !== "string") return null;
    return USER_INPUT_TYPES.has(candidate.type) ? candidate as { timeStamp?: unknown } : null;
  } catch {
    return null;
  }
}

function tabVisibility(): "visible" | "hidden" {
  try {
    return typeof document !== "undefined" && document.visibilityState === "hidden" ? "hidden" : "visible";
  } catch {
    return "visible";
  }
}

/**
 * The input event's time on the tracer clock (event.timeStamp is on
 * performance.now()'s), and how long before now it was: the input delay
 * (the browser's work before the handler ran). Without a usable event, now
 * and no delay.
 */
function inputStart(event: unknown): { startAt: number; inputDelayMs: number | null } {
  const now = clock();
  try {
    const stamp = userInputEvent(event)?.timeStamp;
    const perfNow = performanceNow();
    if (typeof stamp !== "number" || !Number.isFinite(stamp) || stamp <= 0 || perfNow === null) return { startAt: now, inputDelayMs: null };
    const age = perfNow - stamp;
    return age >= 0 && age <= EVENT_MAX_AGE_MS ? { startAt: now - age, inputDelayMs: age } : { startAt: now, inputDelayMs: null };
  } catch {
    return { startAt: now, inputDelayMs: null };
  }
}

function slowestTiming(requests: readonly ViewSwitchRequest[]): RequestTiming | null {
  let slowest: RequestTiming | null = null;
  for (const request of requests) {
    if (request.timing && (!slowest || request.timing.durationMs > slowest.durationMs)) slowest = request.timing;
  }
  return slowest;
}

function finish(sw: ActiveSwitch, end: ViewSwitchEnd): void {
  if (sw.ended) return;
  sw.ended = true;
  if (active === sw) active = null;
  sw.cancelPaint?.();
  sw.cancelPlaceholder?.();
  sw.cancelStop?.();
  try {
    const at = clock();
    const answered = sw.dataAt === null ? 0 : sw.answeredBeforeData;
    const cache: ViewSwitchCache | undefined = sw.dataAt === null
      ? undefined
      : answered > 0 ? "miss" : sw.requests.length > 0 ? "stale" : "hit";
    const bytes = sw.requests.reduce((sum, request) => sum + (request.bytes ?? 0), 0);
    const slowest = slowestTiming(sw.requests)?.segments;
    // Data in hand: the last answer before the list showed it (a miss), else the start.
    const dataInHand = cache === "miss" && sw.lastAnswerAt !== null ? sw.lastAnswerAt : sw.startAt;
    const status: TraceStatus = end === "rendered" ? "ok" : end === "superseded" || end === "hidden" ? "cancelled" : "error";
    const sinceStart = (time: number) => Math.max(0, Math.round(time - sw.startAt));
    const server = sw.server;
    const firstMessageRead = sw.requests.filter((request) => request.messages).sort((a, b) => a.sentAt - b.sentAt)[0];
    sw.span.end(status, {
      attrs: {
        target: sw.target,
        scope: server ? "server" : "view",
        end,
        "tab.visibility": sw.visibility,
        first_visit: sw.firstVisit,
        requests: sw.requests.length,
        // Of those, the message pages and windows: more than one is a view reading its messages twice.
        message_requests: sw.requests.filter((request) => request.messages).length,
        bytes,
        // The input event to the switch's start (browser work, plus handler work before navigating): part of request_delay_ms.
        ...(sw.inputDelayMs !== null ? { input_delay_ms: Math.round(sw.inputDelayMs) } : {}),
        // Click to the first request sent: the wait before any network, input delay included (InNOut, AndyLok).
        ...(sw.requests.length > 0 ? {
          request_delay_ms: Math.max(0, Math.round(Math.min(...sw.requests.map((request) => request.sentAt)) - sw.startAt)),
        } : {}),
        ...(cache ? { cache } : {}),
        // The messages read went out on hover, this long before the click (useRowIntentPrefetch).
        ...(sw.intentLeadMs !== null ? { intent_lead_ms: sw.intentLeadMs } : {}),
        ...(slowest?.ttfb_ms !== undefined ? {
          queue_ms: (slowest.queue_ms ?? 0) + (slowest.connect_ms ?? 0),
          ttfb_ms: slowest.ttfb_ms,
          download_ms: slowest.download_ms,
        } : {}),
        ...(end === "rendered" ? { render_ms: Math.max(0, Math.round(at - dataInHand)) } : {}),
        // Segments from the click: the placeholder's first frame, then the data in the list (InNOut, tygg #_lounge-innout-8095:#2).
        ...(sw.placeholderAt !== null ? { placeholder_ms: sinceStart(sw.placeholderAt) } : {}),
        ...(sw.dataAt !== null ? { data_ms: sinceStart(sw.dataAt) } : {}),
        // A conversation's list: messages shown, or its loaded empty state.
        ...(end === "rendered" && sw.content !== null ? { content: sw.content } : {}),
        // Click to the first messages read sent: with request_delay_ms, how long the read that ends the switch waited behind others.
        ...(firstMessageRead ? { message_request_delay_ms: Math.max(0, Math.round(firstMessageRead.sentAt - sw.startAt)) } : {}),
        ...(server ? {
          channel_list_cache: server.channelListCache,
          landing: server.landing,
          // Every API request for the new server (its X-Server-Id) before the end: the channel's, its list's, members, settings…
          server_requests: server.requests.length,
          // The click to the first of them: the old server's teardown and the route render before anything for the new one goes out.
          ...(server.requests.length > 0 ? {
            server_request_delay_ms: Math.max(0, Math.round(Math.min(...server.requests.map((request) => request.sentAt)) - sw.startAt)),
            // Round trips in series: 1 when everything went out without waiting for an answer.
            server_request_waves: Math.max(...server.requests.map((request) => request.wave ?? 1)),
          } : {}),
          // The wave the first messages read went out in: 1 is at once, 2 after one answer (the channel list, the channel)…
          ...(firstMessageRead?.wave !== undefined ? { message_request_wave: firstMessageRead.wave } : {}),
        } : {}),
        ...machineAttrs(),
      },
    });
  } catch {
    // Diagnostic only.
  }
}

function markData(sw: ActiveSwitch, content: ViewSwitchContent | null): void {
  sw.dataAt = clock();
  sw.content = content;
  sw.cancelPlaceholder?.();
  sw.answeredBeforeData = sw.requests.filter((request) => request.done).length;
  const cancelFrame = raf(() => finish(sw, "rendered"));
  // No frame in time: a hidden tab. Not time anyone waited, so not "rendered" (AndyLok).
  const cancelFallback = setTimer(() => finish(sw, "hidden"), PAINT_FALLBACK_MS);
  sw.cancelPaint = () => {
    cancelFrame();
    cancelFallback();
  };
}

export interface BeginViewSwitchInput {
  target: ViewSwitchTarget;
  /** conversationView(...), threadView(...), or taskView(...): the list whose data ends the switch. */
  view: string;
  /** Ids that appear in this switch's request URLs (channel, thread or message ids). */
  matches: ReadonlyArray<string | null | undefined>;
  /** The input event; defaults to the event being dispatched (window.event). */
  event?: Event | null;
  /** Only while a trusted user input is being dispatched: not for a restore at boot, a URL sync after Back or an open after an await. */
  requireInput?: boolean;
  /** A switch to another server (beginServerViewSwitch). */
  server?: ServerSwitchInput & { landing: ServerSwitchLanding };
  /** The view is a server root's placeholder until the redirect names the conversation. */
  pendingRoot?: boolean;
}

/**
 * Start a switch. The one in flight to the same view stays (a message link
 * also opens its thread through the URL); one to another view ends as
 * `superseded`. A switch to a list already showing data is not timed, except
 * a message jump, which ends at the next frame.
 */
export function beginViewSwitch(input: BeginViewSwitchInput): void {
  try {
    // A server switch remounts the destination's list even when that conversation is on screen (a joint channel).
    if (!input.server && active && active.view === input.view && !active.ended) return;
    if (input.requireInput && !userInputEvent(input.event)) return;
    const already = !input.server && onScreen.has(input.view);
    if (already && input.target !== "message_jump") {
      if (active) finish(active, "superseded");
      return;
    }
    const { startAt, inputDelayMs } = inputStart(input.event);
    if (active) finish(active, "superseded");
    const sw: ActiveSwitch = {
      span: tracer.startSpan("web.view.switch", { surface: "web", kind: "internal", startTimeMs: startAt }),
      target: input.target,
      view: input.view,
      matches: new Set(input.matches.filter((id): id is string => typeof id === "string" && id.length > 0)),
      firstVisit: !visited.has(input.view),
      startAt,
      inputDelayMs,
      requests: [],
      placeholderAt: null,
      dataAt: null,
      content: null,
      answeredBeforeData: 0,
      lastAnswerAt: null,
      ended: false,
      visibility: tabVisibility(),
      intentLeadMs: null,
      server: input.server ? { ...input.server, requests: [] } : null,
      pendingRoot: input.pendingRoot === true,
    };
    if (!sw.pendingRoot) visited.add(input.view);
    active = sw;
    sw.cancelStop = setTimer(() => finish(sw, "timeout"), SWITCH_MAX_MS);
    if (already) markData(sw, onScreen.get(input.view) ?? null);
  } catch {
    // Diagnostic only.
  }
}

/** The switch the app path leads to: a channel/DM/thread/message, or a core non-conversation page; null for other pages. */
export function viewSwitchForPath(path: string): Omit<BeginViewSwitchInput, "event"> | null {
  try {
    const url = new URL(path, "http://raft.invalid");
    const route = /\/(channel|dm)\/([^/]+)\/?$/.exec(url.pathname);
    if (!route) {
      const pageMatch = /^\/s\/[^/]+\/(tasks|activity|inbox|threads|artifacts|computers|members|saved)\/?$/.exec(url.pathname);
      if (!pageMatch) return null;
      const raw = pageMatch[1]!;
      switch (raw) {
        case "tasks":
          return { target: "tasks", view: pageView("tasks"), matches: ["/tasks/server"] };
        case "activity":
        case "inbox":
        case "threads":
          return { target: "activity", view: pageView("activity"), matches: ["/inbox", "/activity"] };
        case "artifacts":
          return { target: "artifacts", view: pageView("artifacts"), matches: ["/artifacts"] };
        case "computers":
          return { target: "computers", view: pageView("computers"), matches: ["/machines"] };
        case "members":
          return { target: "members", view: pageView("members"), matches: ["/members", "/agents"] };
        case "saved":
          return { target: "saved", view: pageView("saved"), matches: ["/channels/saved"] };
        default:
          return null;
      }
    }
    const kind = route[1] as "channel" | "dm";
    const channelId = decodeURIComponent(route[2]!);
    const messageId = url.searchParams.get("msg");
    const task = url.searchParams.get("task");
    if (task && task !== "1") {
      const firstSep = task.indexOf(":");
      const rest = firstSep > 0 ? task.slice(firstSep + 1) : "";
      if (rest.startsWith("task:") && rest.length > 5) {
        const taskId = rest.slice(5);
        return { target: messageId ? "message_jump" : "task", view: taskView(taskId), matches: [taskId, messageId] };
      }
      const lastSep = task.lastIndexOf(":");
      if (lastSep > 0) {
        const parentMessageId = task.slice(lastSep + 1);
        return { target: messageId ? "message_jump" : "task", view: taskView(parentMessageId), matches: [parentMessageId, messageId] };
      }
    }
    const thread = url.searchParams.get("thread");
    const separator = thread ? thread.lastIndexOf(":") : -1;
    if (thread && separator > 0) {
      // Not the parent channel: its requests are not the thread's. The thread
      // channel's id joins once known (addViewSwitchMatch).
      const parentMessageId = thread.slice(separator + 1);
      if (task === "1") {
        return { target: messageId ? "message_jump" : "task", view: taskView(parentMessageId), matches: [parentMessageId, messageId] };
      }
      return {
        target: messageId ? "message_jump" : "thread",
        view: threadView(parentMessageId),
        matches: [parentMessageId, messageId],
      };
    }
    if (messageId) return { target: "message_jump", view: conversationView(channelId), matches: [channelId, messageId] };
    return { target: kind, view: conversationView(channelId), matches: [channelId] };
  } catch {
    return null;
  }
}

/**
 * A navigation to an app path: a conversation, its message or a thread starts
 * a switch; any other page ends the one in flight as `superseded`.
 */
export function beginViewSwitchToPath(path: string, event?: Event | null): void {
  try {
    const next = viewSwitchForPath(path);
    if (next) beginViewSwitch({ ...next, event });
    else if (active) finish(active, "superseded");
  } catch {
    // Diagnostic only.
  }
}

const SERVER_ROOT = /^\/s\/[^/?#]+\/?$/;

/**
 * A switch to another server in place, at the input (before the navigation):
 * `scope = server`, ended by the destination's list as any switch. A
 * remembered conversation or page is timed as `beginViewSwitchToPath` would;
 * the server's root waits for its redirect to a channel to know which list
 * ends it (retargetServerViewSwitch). Any other page is not timed.
 */
export function beginServerViewSwitch(path: string, server: ServerSwitchInput, event?: Event | null): void {
  try {
    const url = new URL(path, "http://raft.invalid");
    const next = viewSwitchForPath(path);
    if (next) {
      beginViewSwitch({ ...next, event, server: { ...server, landing: "place" } });
      return;
    }
    if (SERVER_ROOT.test(url.pathname)) {
      beginViewSwitch({
        target: "channel",
        view: `server-root:${server.id}`,
        matches: [],
        event,
        server: { ...server, landing: "root" },
        pendingRoot: true,
      });
      return;
    }
    if (active) finish(active, "superseded");
  } catch {
    // Diagnostic only.
  }
}

/**
 * The server root's redirect to its first channel (DefaultRoute): a server
 * switch that landed on the root is now timed to that channel's list. Null
 * (the root opens no conversation: the phone's channel list, an empty server)
 * ends it as `superseded`.
 */
export function retargetServerViewSwitch(path: string | null): void {
  try {
    const sw = active;
    if (!sw || sw.ended || !sw.pendingRoot) return;
    const next = path ? viewSwitchForPath(path) : null;
    if (!next) {
      finish(sw, "superseded");
      return;
    }
    sw.pendingRoot = false;
    sw.target = next.target;
    sw.view = next.view;
    for (const id of next.matches) if (id) sw.matches.add(id);
    sw.firstVisit = !visited.has(next.view);
    visited.add(next.view);
    if (onScreen.has(next.view)) markData(sw, onScreen.get(next.view) ?? null);
  } catch {
    // Diagnostic only.
  }
}

/** Back and Forward: the location has already changed when popstate fires. */
function onPopState(event: Event): void {
  const { pathname, search } = window.location;
  beginViewSwitchToPath(`${pathname}${search}`, event);
}

let installed = false;

/** Listen for Back and Forward. Once per page; nothing without a window. */
export function installViewSwitchTracking(): void {
  try {
    if (installed || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    installed = true;
    window.addEventListener("popstate", onPopState);
  } catch {
    // Diagnostic only.
  }
}

/** A messages page (`/messages/channel/:id?…`, not its sub-routes) or a window around a message (`/messages/context/:id`). */
const MESSAGE_READ = /\/messages\/(?:channel\/[^/?#]+(?:[?#]|$)|context\/)/;

/**
 * A request is being sent: when it is for the switch in flight (its URL
 * names one of the switch's ids) it is counted, and the returned handle
 * takes its answer. Requests sent after the end are not counted. `serverId`
 * (its X-Server-Id) counts it for a server switch's new server.
 */
export function noteViewSwitchRequest(url: string | undefined, serverId?: unknown): ViewSwitchRequest | null {
  try {
    const sw = active;
    if (!sw || sw.ended || !url) return null;
    let matched = false;
    for (const id of sw.matches) {
      if (url.includes(id)) {
        matched = true;
        break;
      }
    }
    const forServer = !!sw.server && typeof serverId === "string" && serverId === sw.server.id;
    if (!matched && !forServer) return null;
    const at = clock();
    const request: ViewSwitchRequest = { sentAt: at, done: false, messages: MESSAGE_READ.test(url) };
    if (sw.server && forServer) {
      // A request that could only go out once another answered is a wave later (a chain of round trips).
      let after = 0;
      for (const earlier of sw.server.requests) {
        if (earlier.done && earlier.doneAt !== undefined && earlier.doneAt <= at) after = Math.max(after, earlier.wave ?? 1);
      }
      request.wave = after + 1;
      sw.server.requests.push(request);
    }
    if (matched) sw.requests.push(request);
    return request;
  } catch {
    return null;
  }
}

/** An id learned after the start (a thread's channel, once resolved) joins the switch to that view's request matching. */
export function addViewSwitchMatch(view: string, id: string | null | undefined): void {
  try {
    const sw = active;
    if (sw && !sw.ended && sw.view === view && id) sw.matches.add(id);
  } catch {
    // Diagnostic only.
  }
}

/**
 * The switch's messages read went out while the mouse rested on the row
 * (fetch-on-intent), `leadMs` before now, and is still in flight: the click
 * joins it instead of sending one. It counts as one of the switch's requests
 * (a message read, sent at the start for `request_delay_ms`), so a switch
 * that waits for it is a `miss` as before; `intent_lead_ms` says how far
 * ahead it went.
 */
export function joinViewSwitchIntentRead(view: string, leadMs: number, answer: Promise<unknown>): void {
  try {
    const sw = active;
    if (!sw || sw.ended || sw.view !== view) return;
    sw.intentLeadMs = Math.max(0, Math.round(leadMs));
    const request: ViewSwitchRequest = { sentAt: sw.startAt, done: false, messages: true };
    sw.requests.push(request);
    const done = () => finishViewSwitchRequest(request, {});
    answer.then(done, done);
  } catch {
    // Diagnostic only.
  }
}

/** A counted request's answer arrived (or failed): its size and timing. */
export function finishViewSwitchRequest(
  request: ViewSwitchRequest | null | undefined,
  answer: { bytes?: number; timing?: RequestTiming | null },
): void {
  try {
    if (!request || request.done) return;
    request.done = true;
    request.doneAt = clock();
    request.bytes = answer.bytes;
    request.timing = answer.timing ?? null;
    const sw = active;
    if (sw && sw.dataAt === null && sw.requests.includes(request)) sw.lastAnswerAt = request.doneAt;
  } catch {
    // Diagnostic only.
  }
}

/**
 * A message list's state changed: data ends the switch to it at the next
 * frame, an error ends it now, and the first placeholder is timed to its
 * next frame. `content`: what a conversation's list shows with its data.
 */
export function reportViewList(view: string, state: ViewListState, content?: ViewSwitchContent | null): void {
  try {
    if (state === "data") onScreen.set(view, content ?? null);
    else onScreen.delete(view);
    const sw = active;
    if (!sw || sw.ended || sw.view !== view || sw.dataAt !== null) return;
    if (state === "data") markData(sw, content ?? null);
    else if (state === "error") finish(sw, "error");
    else if (sw.placeholderAt === null && !sw.cancelPlaceholder) {
      sw.cancelPlaceholder = raf(() => {
        if (!sw.ended && sw.dataAt === null) sw.placeholderAt = clock();
      });
    }
  } catch {
    // Diagnostic only.
  }
}

/** The list is gone (or shows another view). */
export function forgetViewList(view: string): void {
  onScreen.delete(view);
}

/**
 * End hook for a message list: what it shows for which view, after each
 * commit. `matchId` (a thread's channel id) joins the switch's request
 * matching; a layout effect, so before the list's fetch in its passive effects.
 */
export function useViewSwitchPaint(view: string | null, state: ViewListState, matchId?: string | null, content?: ViewSwitchContent | null): void {
  useServerViewContentPaint(view, view !== null && state !== "pending", typeof location === "undefined" ? "" : location.pathname + location.search);
  useLayoutEffect(() => {
    if (view) addViewSwitchMatch(view, matchId);
  }, [view, matchId]);
  useLayoutEffect(() => {
    if (!view) return undefined;
    reportViewList(view, state, content);
    return () => forgetViewList(view);
  }, [view, state, content]);
}

let presentedServerContent = false;

function matchesExpectedServerView(expected: string | null, view: string | null): boolean {
  if (!expected || !view) return false;
  if (expected === view) return true;
  const tasksView = pageView("tasks");
  return expected === tasksView && view.startsWith(`${tasksView}:`);
}

/** Immediately signals that a secondary desktop view finished rendering a terminal state. */
export function signalServerViewContentReady(): void {
  const bridge = getDesktopBridge()?.serverViews;
  if (presentedServerContent || !bridge?.serverId || !bridge.contentReady) return;
  presentedServerContent = true;
  bridge.contentReady();
}

function schedulePaintHandoff(route: string, onCommit: () => void): () => void {
  let cancelled = false;
  let done = false;
  let cancelOuter = () => {};
  let cancelInner = () => {};
  let cancelCap = () => {};
  const commit = () => {
    if (cancelled || done || presentedServerContent || location.pathname + location.search !== route) return;
    done = true;
    cancelOuter();
    cancelInner();
    cancelCap();
    onCommit();
  };
  cancelOuter = raf(() => {
    if (cancelled || done) return;
    cancelInner = raf(commit);
  });
  if (!done) cancelCap = setTimer(commit, PAINT_COMMIT_CAP_MS);
  return () => {
    cancelled = true;
    cancelOuter();
    cancelInner();
    cancelCap();
  };
}

/** Called by the resolved workspace and its committed destination lists. Only the
 * component that owns the current route can release a cold desktop view. */
export function useServerViewContentPaint(view: string | null, ready: boolean, route: string): void {
  useLayoutEffect(() => {
    const bridge = getDesktopBridge()?.serverViews;
    if (presentedServerContent || !ready || !bridge?.serverId || !bridge.contentReady) return;
    let expected = viewSwitchForPath(route)?.view ?? null;
    // Activity restores a thread beside the list. Its first list rows can
    // arrive while the destination thread still shows a loading indicator.
    if (expected === pageView("activity")) {
      const thread = new URLSearchParams(location.search).get("thread");
      const parent = thread?.split(":");
      if (parent?.length === 2 && parent[1]) expected = threadView(parent[1]);
    }
    if (!matchesExpectedServerView(expected, view) || !route.startsWith("/s/")) return;
    return schedulePaintHandoff(route, () => {
      presentedServerContent = true;
      bridge.contentReady?.();
    });
  }, [view, ready, route]);

  useEffect(() => {
    const bridge = getDesktopBridge()?.serverViews;
    if (presentedServerContent || view !== null || !ready || !bridge?.serverId || !bridge.contentReady || !route.startsWith("/s/")) {
      return undefined;
    }
    let cancelled = false;
    let armed = false;
    let cancelWait = () => {};
    let cancelTimer = () => {};
    let cancelPaint = () => {};
    const schedulePaintCommit = () => {
      if (cancelled || armed || presentedServerContent || location.pathname + location.search !== route) return;
      armed = true;
      cancelWait();
      cancelTimer();
      cancelPaint = schedulePaintHandoff(route, () => {
        presentedServerContent = true;
        bridge.contentReady?.();
      });
    };
    cancelWait = whenLocalTablesHydrated(schedulePaintCommit);
    if (!armed) {
      cancelTimer = setTimer(schedulePaintCommit, SHELL_LOCAL_TABLES_CAP_MS);
    }
    return () => {
      cancelled = true;
      cancelWait();
      cancelTimer();
      cancelPaint();
    };
  }, [view, ready, route]);
}

/** Test seam: a memory sink, a fixed clock, manual frames and timers, the machine attributes; resets all state. */
export function __resetViewSwitchForTest(options: { sink?: TraceSink; clock?: () => number; raf?: Raf; setTimer?: SetTimer; machine?: () => Record<string, string | number | boolean> } = {}): void {
  if (active) {
    active.cancelPaint?.();
    active.cancelPlaceholder?.();
    active.cancelStop?.();
  }
  active = null;
  presentedServerContent = false;
  visited = new Set();
  onScreen = new Map();
  clock = options.clock ?? (() => Date.now());
  raf = options.raf ?? defaultRaf;
  setTimer = options.setTimer ?? defaultSetTimer;
  machineAttrs = options.machine ?? machineTraceAttrs;
  tracer = new BasicTracer({ sink: options.sink ?? webTraceSink, clock });
}
