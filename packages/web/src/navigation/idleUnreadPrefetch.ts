/**
 * Idle prefetch of unread conversations (flag `idle_unread_prefetch_web`,
 * default off). A first visit to a conversation waits for its latest page
 * (about 680 ms at the median, mostly edge-to-origin round trips); a re-visit
 * shows its cached page at once and refreshes it (90-140 ms). While the app
 * is idle, this reads the latest page of a few unread conversations of the
 * current server, so opening one is a re-visit.
 *
 * - Which: the current server's sidebar conversations (channels and DMs, not
 *   hidden DMs, Lounges or threads) with unread > 0 and no page fetched yet,
 *   joined, not muted (activity muted or notification level `none`), not
 *   archived, and opening on their latest page (no remembered scroll
 *   position). Mentions and DMs first, then by latest activity.
 * - What: the read the click sends (latestPageRequest), through the same
 *   held slot (messagePagePrefetch.ts): a click or hover on that conversation
 *   while it is in flight joins it, and none is sent while a hover's or
 *   click's read is in flight (it would take that read's place in the slot).
 *   One at a time, GAP_MS apart.
 * - When: once the current conversation's messages are shown and there was
 *   no input for IDLE_DELAY_MS, then at the browser's next idle (whenIdle);
 *   the window visible and focused, online, not Save-Data, not the phone
 *   layout or a coarse primary pointer (likely mobile data), the socket's
 *   rooms joined and its sync horizon known. A navigation, a hover prefetch
 *   or any pointer / key / wheel / touch input pauses it until the next idle
 *   stretch; hidden or offline stops it until it comes back.
 * - How many: MAX_PER_SERVER_PER_SESSION per server per page session (a
 *   conversation once tried is not tried again; another server has its own).
 *   A 429 or any 5xx answer stops it for the rest of the session. Signing
 *   out (or another person signing in) starts a new session.
 * - Only on a server whose plan keeps all history: on a plan with a history
 *   cutoff the page read can record a `paywall_hit` product event
 *   (server routes/messages.ts, notePaywallHit) for a conversation the
 *   person never opened.
 *
 * The answer is kept by applyIdlePrefetchedLatestPage (no read marking, no
 * unread change) and lives by idlePrefetchedPages.ts' rules (time to live,
 * used only as a refreshed cached page). Each read is one `web.prefetch.idle`
 * span; an open that showed such a page carries `prefetch=idle` on its
 * `web.view.switch` (docs/observability/reading-telemetry.md).
 */
import { BasicTracer, getEffectiveLimits, PLAN_CONFIG } from "@botiverse/raft-shared";
import type { ServerPlan, TraceSink } from "@botiverse/raft-shared";
import { webTraceSink } from "../observability/webSpanSink";
import { useChannelStore } from "../store/channelStore";
import type { Channel } from "../store/channelStore";
import { channelWindowChoice } from "../store/channelWindowOpen";
import { roomsJoinIsDegraded } from "../store/heartbeatGate";
import { latestPageRequest, messagePageSlotBusy, prefetchIdleMessagePage } from "../store/messagePagePrefetch";
import { applyIdlePrefetchedLatestPage } from "../store/idlePrefetchedPageApply";
import { selectChannelWindowMeta, useMessageStore } from "../store/messageStore";
import { IDLE_UNREAD_PREFETCH_FLAG_KEY, readServerFeatureFlag, subscribeServerFeatureFlags } from "../store/serverFeatureFlags";
import { useServerStore } from "../store/serverStore";
import { isMobileViewport } from "../hooks/useMobileNav";
import { whenIdle } from "../utils/whenIdle";

/** Conversations read ahead per server per page session. */
export const MAX_PER_SERVER_PER_SESSION = 5;
/** No input for this long (after the current conversation shows its messages) before the first read. */
export const IDLE_DELAY_MS = 3_000;
/** At least this long between two reads. */
export const GAP_MS = 1_000;

export interface IdlePrefetchEnv {
  now(): number;
  /** setTimeout; returns its cancel. */
  setTimer(callback: () => void, ms: number): () => void;
  whenIdle(callback: () => void): void;
  visible(): boolean;
  focused(): boolean;
  online(): boolean;
  saveData(): boolean;
  /** The phone layout or a coarse primary pointer: likely on mobile data. */
  phoneOrTouch(): boolean;
  /** Listen for input (`onInput`) and for visibility / focus / network changes (`onChange`); returns the removal. */
  listen(onInput: () => void, onChange: () => void): () => void;
}

const INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
const CHANGE_EVENTS = ["focus", "blur", "online", "offline"] as const;

const browserEnv: IdlePrefetchEnv = {
  now: () => Date.now(),
  setTimer(callback, ms) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
  whenIdle: (callback) => whenIdle(callback),
  visible: () => typeof document === "undefined" || document.visibilityState === "visible",
  focused: () => typeof document === "undefined" || typeof document.hasFocus !== "function" || document.hasFocus(),
  online: () => typeof navigator === "undefined" || navigator.onLine !== false,
  saveData: () => typeof navigator !== "undefined" && (navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true,
  phoneOrTouch: () => {
    try {
      return isMobileViewport() || (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches);
    } catch {
      return true;
    }
  },
  listen(onInput, onChange) {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
    const options = { capture: true, passive: true } as const;
    for (const type of INPUT_EVENTS) window.addEventListener(type, onInput, options);
    for (const type of CHANGE_EVENTS) window.addEventListener(type, onChange);
    document.addEventListener("visibilitychange", onChange);
    return () => {
      for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, options);
      for (const type of CHANGE_EVENTS) window.removeEventListener(type, onChange);
      document.removeEventListener("visibilitychange", onChange);
    };
  },
};

let env: IdlePrefetchEnv = browserEnv;
let tracer = new BasicTracer({ sink: webTraceSink });

/** Per server: how many were read and which conversations were tried, this page session. */
const perServer = new Map<string, { count: number; tried: Set<string> }>();
let started = false;
let stopListening: (() => void) | null = null;
let cancelTimer: (() => void) | null = null;
let idlePending = false;
let inFlight = false;
/** The conversation whose read is in flight. */
let inFlightChannelId: string | null = null;
/** A 429 or 5xx: no more reads this session. */
let backedOff = false;
let lastInputAt = 0;
let lastReadAt = -Infinity;
/** Whose session the counts and backoff are: another person signing in starts afresh. */
let sessionUserId: string | null = null;
/** Bumped by a reset: a read from an earlier session settles without touching this one. */
let session = 0;
/** Conversations whose in-flight prefetch a click joined (conversationPrefetch.ts). */
const joined = new Set<string>();
/** Nothing was left to read at this state: no scan again until it changes (unread counts, lists, the open conversation). */
let exhaustedAt: readonly unknown[] | null = null;

function scanState(): readonly unknown[] {
  const messages = useMessageStore.getState();
  const channels = useChannelStore.getState();
  const servers = useServerStore.getState();
  return [messages.unreadCounts, messages.mentionFlags, messages.historyFetchedChannels, messages.currentChannelId, channels.channels, channels.dmChannels, servers.current?.id, servers.sidebarOrder];
}

function sameScanState(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function resetSession(): void {
  session += 1;
  perServer.clear();
  joined.clear();
  inFlight = false;
  inFlightChannelId = null;
  backedOff = false;
  lastReadAt = -Infinity;
  exhaustedAt = null;
}

/** Another person is signed in than the one this session counted for: start afresh. */
function followUser(): void {
  const userId = useMessageStore.getState().currentUserId;
  if (userId === sessionUserId) return;
  sessionUserId = userId;
  resetSession();
}

function serverRecord(serverId: string): { count: number; tried: Set<string> } {
  let record = perServer.get(serverId);
  if (!record) {
    record = { count: 0, tried: new Set() };
    perServer.set(serverId, record);
  }
  return record;
}

/** The plan keeps all history: the page read cuts nothing, so it records no paywall_hit. */
function planKeepsAllHistory(plan: string | undefined): boolean {
  if (!plan || !Object.hasOwn(PLAN_CONFIG, plan)) return false;
  return getEffectiveLimits(plan as ServerPlan).messageHistoryDays === -1;
}

function muted(channel: Channel): boolean {
  return channel.activityMuted === true || channel.notificationLevel === "none";
}

/** The conversations to read ahead now, best first (ids). */
export function idlePrefetchCandidates(): string[] {
  const server = useServerStore.getState().current;
  if (!server) return [];
  const tried = serverRecord(server.id).tried;
  const { channels, dmChannels, channelActivity } = useChannelStore.getState();
  const hiddenDms = new Set(useServerStore.getState().sidebarOrder?.hiddenDmIds ?? []);
  const messages = useMessageStore.getState();
  const eligible = (channel: Channel): boolean => (messages.unreadCounts[channel.id] ?? 0) > 0
    && !messages.historyFetchedChannels[channel.id]
    && channel.id !== messages.currentChannelId
    && !tried.has(channel.id)
    && (!channel.serverId || channel.serverId === server.id)
    && !channel.archivedAt
    && !muted(channel)
    && channel.loungeAgentId == null
    && channelWindowChoice(channel.id, null).kind === "latest";
  const rows: Array<{ id: string; first: boolean; activityAt: number }> = [];
  for (const channel of channels) {
    if (channel.type === "thread" || channel.type === "dm" || channel.joined === false || !eligible(channel)) continue;
    rows.push({ id: channel.id, first: messages.mentionFlags[channel.id] === true, activityAt: activityTime(channelActivity[channel.id]) });
  }
  for (const dm of dmChannels) {
    if (hiddenDms.has(dm.id) || !eligible(dm)) continue;
    rows.push({ id: dm.id, first: true, activityAt: activityTime(channelActivity[dm.id]) });
  }
  rows.sort((a, b) => (a.first === b.first ? b.activityAt - a.activityAt : a.first ? -1 : 1));
  return rows.map((row) => row.id);
}

function activityTime(at: string | null | undefined): number {
  const time = at ? Date.parse(at) : NaN;
  return Number.isFinite(time) ? time : 0;
}

/** Everything but the idle time: whether a read may go out now. */
function mayRead(): boolean {
  if (!started || backedOff || inFlight) return false;
  const server = useServerStore.getState().current;
  if (!server || !readServerFeatureFlag(server.id, IDLE_UNREAD_PREFETCH_FLAG_KEY)) return false;
  if (!planKeepsAllHistory(server.plan)) return false;
  if (serverRecord(server.id).count >= MAX_PER_SERVER_PER_SESSION) return false;
  if (!env.visible() || !env.focused() || !env.online() || env.saveData() || env.phoneOrTouch()) return false;
  const messages = useMessageStore.getState();
  if (!messages.currentUserId || messages.syncHorizon === null || roomsJoinIsDegraded()) return false;
  // The current conversation's messages are shown.
  const current = messages.currentChannelId;
  return !!current && !messages.loading && !!messages.historyFetchedChannels[current] && !selectChannelWindowMeta(messages, current).loading;
}

function clearTimer(): void {
  cancelTimer?.();
  cancelTimer = null;
}

/** Wait for the idle stretch (and the gap after the last read), then the browser's idle time, then read. */
function arm(): void {
  if (!started || backedOff || inFlight || idlePending) return;
  clearTimer();
  if (!mayRead()) return;
  if (exhaustedAt && sameScanState(exhaustedAt, scanState())) return;
  exhaustedAt = null;
  const now = env.now();
  const wait = Math.max(0, lastInputAt + IDLE_DELAY_MS - now, lastReadAt + GAP_MS - now);
  cancelTimer = env.setTimer(() => {
    cancelTimer = null;
    idlePending = true;
    env.whenIdle(() => {
      idlePending = false;
      tick();
    });
  }, wait);
}

/** Arm unless already waiting (a store change or a flag answer must not push the wait back). */
function armIfQuiet(): void {
  followUser();
  if (cancelTimer || idlePending || inFlight) return;
  arm();
}

function tick(): void {
  followUser();
  if (!mayRead()) return;
  const now = env.now();
  // Input came during the wait for idle time: wait again.
  if (now - lastInputAt < IDLE_DELAY_MS || now - lastReadAt < GAP_MS) {
    arm();
    return;
  }
  // A hover's or click's read is in flight: sending now would take its place in the held slot, and its click would
  // read again. Wait a gap.
  if (messagePageSlotBusy()) {
    lastReadAt = now;
    arm();
    return;
  }
  const server = useServerStore.getState().current!;
  const messages = useMessageStore.getState();
  const userId = messages.currentUserId;
  const record = serverRecord(server.id);
  const before = scanState();
  const mySession = session;
  for (const channelId of idlePrefetchCandidates()) {
    const request = latestPageRequest(channelId);
    const epoch = useServerStore.getState().serverEpoch;
    const read = prefetchIdleMessagePage(request, userId, messages.channelMessages[channelId]);
    record.tried.add(channelId);
    if (!read) continue;
    record.count += 1;
    inFlight = true;
    inFlightChannelId = channelId;
    const span = tracer.startSpan("web.prefetch.idle", { surface: "web", kind: "client" });
    const sentAt = env.now();
    const ordinal = record.count;
    const settle = (attrs: Record<string, string | number | boolean>) => {
      const endAt = env.now();
      try {
        span.end(attrs.outcome === "failed" || attrs.outcome === "backoff" ? "error" : "ok", {
          attrs: { ...attrs, record_condition: "flag_idle_unread_prefetch_web", ordinal, duration_ms: Math.max(0, Math.round(endAt - sentAt)) },
        });
      } catch {
        // Diagnostic only.
      }
      if (mySession !== session) return;
      joined.delete(channelId);
      inFlight = false;
      inFlightChannelId = null;
      lastReadAt = endAt;
      arm();
    };
    read.request.then((answer) => {
      const wasJoined = joined.has(channelId);
      const kept = !wasJoined && mySession === session && useServerStore.getState().serverEpoch === epoch
        && applyIdlePrefetchedLatestPage(channelId, (answer as { data?: unknown } | undefined)?.data, read);
      // Taken by the open while in flight (a click joined it, or the view's loader took it).
      const taken = wasJoined || (!kept && useMessageStore.getState().currentChannelId === channelId);
      settle({ outcome: kept ? "kept" : taken ? "joined" : "not_kept" });
    }, (error: unknown) => {
      const status = (error as { response?: { status?: unknown } } | undefined)?.response?.status;
      const code = typeof status === "number" ? status : 0;
      const backoff = code === 429 || code >= 500;
      if (backoff && mySession === session) backedOff = true;
      settle({ outcome: backoff ? "backoff" : "failed", status: code });
    });
    return;
  }
  // Nothing left to read here: wait for a change to what decides it.
  exhaustedAt = before;
}

/** A click joined the idle prefetch's read of this conversation while in flight (conversationPrefetch.ts). */
export function noteIdlePrefetchJoined(channelId: string): void {
  if (inFlight && inFlightChannelId === channelId) joined.add(channelId);
}

/** A navigation or a hover prefetch (conversationPrefetch.ts): wait for the next idle stretch. */
export function pauseIdleUnreadPrefetch(): void {
  if (!started) return;
  lastInputAt = env.now();
  clearTimer();
  arm();
}

function onInput(): void {
  pauseIdleUnreadPrefetch();
}

function onChange(): void {
  // Hidden, unfocused or offline: mayRead fails and nothing is armed until the next change.
  clearTimer();
  arm();
}

/** Started by App while signed in; returns the stop. */
export function startIdleUnreadPrefetch(): () => void {
  if (started) return stopIdleUnreadPrefetch;
  started = true;
  lastInputAt = env.now();
  followUser();
  const unlisten = env.listen(onInput, onChange);
  const unsubscribeMessages = useMessageStore.subscribe(armIfQuiet);
  const unsubscribeServers = useServerStore.subscribe(armIfQuiet);
  const unsubscribeChannels = useChannelStore.subscribe(armIfQuiet);
  const unsubscribeFlags = subscribeServerFeatureFlags(armIfQuiet);
  stopListening = () => {
    unlisten();
    unsubscribeMessages();
    unsubscribeServers();
    unsubscribeChannels();
    unsubscribeFlags();
  };
  arm();
  return stopIdleUnreadPrefetch;
}

/** Stopped (signed out): the next start is a new session, with its own counts and no backoff. */
export function stopIdleUnreadPrefetch(): void {
  started = false;
  clearTimer();
  idlePending = false;
  stopListening?.();
  stopListening = null;
  sessionUserId = null;
  resetSession();
}

/** Test seam: a fake environment and trace sink; resets the session's counts and backoff. */
export function __resetIdleUnreadPrefetchForTest(options: { env?: IdlePrefetchEnv; sink?: TraceSink } = {}): void {
  stopIdleUnreadPrefetch();
  lastInputAt = 0;
  env = options.env ?? browserEnv;
  tracer = new BasicTracer({ sink: options.sink ?? webTraceSink, clock: env.now });
}
