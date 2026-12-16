/**
 * slock.web.boot_timing — how long a page load took to each boot milestone,
 * one event per load (task #3 in #proj-frontend; consumer: AndyLok's daily app
 * report, registered in packages/shared traceFamilyRegistry).
 *
 * Fields (closed sets or milliseconds since navigation start; a milestone not
 * reached is null, never 0):
 *   landing            channel / dm / thread / message / tasks / activity /
 *                      artifacts / computers / members / saved / drafts /
 *                      apps / search / settings / root / other — what the URL opened
 *   boot_entry         full (standard workspace app entry) / public (lightweight
 *                      anonymous /artifacts/:id entry) / full_handoff (full entry
 *                      after a full-page reload handoff from the public entry)
 *   bundle_ms          the app's script started running (after the HTML and the startup chunks)
 *   tables_ms          the device's local tables step finished (store/localTables
 *                      hydrateLocalTables): the restore, or without a stored session the
 *                      clear; also marked when the read failed
 *   tables_rows_bucket rows those tables put back: 0 / 1-99 / 100-999 / 1k-9k / 10k+
 *                      (null when nothing was read: no stored session, a failed or
 *                      superseded read)
 *   locale_ms          the first render started: the initial locale's catalogs were in
 *                      (and, on the web, the app stylesheet; i18n/preloadLocaleMessages)
 *   mounted_ms         React's first commit (AppProviders' first layout effect, the same
 *                      tree on the web and Raft Desktop); mounted_ms - locale_ms is the
 *                      first render
 *   auth_sent_ms       GET /auth/me went out (after a token refresh, when there was one)
 *   auth_answered_ms   a GET /auth/me response finished arriving: its Resource Timing
 *                      responseEnd, the network's time, not when the page's code ran
 *                      for it. The last one that ended by auth_ms (the one auth_ms
 *                      applied, after a 401 and a refresh too); before auth_ms, the
 *                      first. Whoever sent it: the boot script, the app, or on Raft
 *                      Desktop with boot reads via main, the app://raft/__raft/boot-read
 *                      request (then its arrival in the renderer from main). Null without
 *                      Resource Timing or such a response (also where a protocol gives no
 *                      entry), and when auth_ms was marked but no response had ended by
 *                      then. auth_ms - auth_answered_ms is how long the answer waited for
 *                      the main thread only when the app sent the request itself; a boot
 *                      script's answer can come before auth_sent_ms, even bundle_ms, and
 *                      the difference then includes everything the app did before taking it
 *   auth_start_ms, auth_connect_start_ms, auth_connect_end_ms, auth_secure_start_ms,
 *   auth_request_start_ms, auth_response_start_ms, auth_reused_conn
 *                      the connection behind that same /auth/me response (the entry
 *                      auth_answered_ms took), from its Resource Timing: startTime (the
 *                      fetch began), connectStart / connectEnd (TCP + TLS; equal to each
 *                      other on a reused connection), secureConnectionStart, requestStart
 *                      (the request went out on the wire), responseStart (first byte).
 *                      auth_reused_conn: the request itself opened no connection
 *                      (connectStart = connectEnd), null without connect times. It does
 *                      not mean a warm connection was waiting: on a cross-origin API its
 *                      CORS preflight goes first and may have opened it, so a cold start
 *                      reads true too; the connection's cost is then in the gap below. Only for a response from this build's API itself:
 *                      all null for main's boot-read proxy (app:// has no network
 *                      timing; web.http.client proxy_upstream_ms / proxy_warm cover it),
 *                      without such an entry, and when the browser hid the phase times
 *                      (a cross-origin API without Timing-Allow-Origin; the API sends it
 *                      for its web and app://raft origins). auth_secure_start_ms is also
 *                      null without TLS or on a reused connection. A CORS preflight has
 *                      no entry of its own: on a cross-origin API (Raft Desktop's direct
 *                      reads) it is in (auth_request_start_ms - auth_start_ms) -
 *                      (auth_connect_end_ms - auth_connect_start_ms), with any queueing,
 *                      DNS, and a connection the preflight itself opened (the request then
 *                      reuses it); an API on the page's own origin needs none
 *   auth_ms            the signed-in user loaded
 *   servers_answered_ms  the same for GET /servers, paired with servers_ms
 *   servers_ms         the server list loaded
 *   layout_render_ms   the server's layout (MainLayout) first started rendering;
 *                      frame_ms - layout_render_ms is its first subtree render and commit
 *   frame_ms           the server's layout (MainLayout) mounted
 *   messages_sent_ms   the page load's first conversation window was asked for (latest
 *                      page, remembered scroll position or linked message)
 *   messages_ms        that window's read answered (or failed), before it is written into
 *                      the store; null when a cached list showed first (content came
 *                      before the answer) and for a window served without a read
 *   content_ms         the landed page's first content showed (messages for conversations,
 *                      first settled data for tasks/activity/artifacts/computers/members/saved,
 *                      frame_ms for other landings)
 *   fcp_ms             first contentful paint (the boot shell)
 *   max_long_task_ms   the longest long task (>= 50 ms) since navigation start that the
 *                      observer was handed before the report; the task that reports (often
 *                      the first commit's) is not in it: frame_ms - layout_render_ms covers it
 *   long_task_count    how many long tasks in that time
 *   total_blocking_ms  their total blocking time (each one's time over 50 ms); the three
 *                      are null where the browser has no long-task timing
 *                      (observability/webVitals.ts setBootLongTaskSnapshotProvider)
 *   token_refreshed_first  the stored token had expired and was refreshed before /auth/me
 *   nav_type           navigate / reload / back_forward / prerender
 *   outcome            rendered / hidden (the tab went to the background first) /
 *                      unloaded (left first) / timeout (60 s without content);
 *                      hidden and unloaded go out on the urgent path, the page
 *                      may be going away
 *   started_hidden     the load began in a background tab (throttled timings)
 *   browser_family     coarse UA bucket (shared with the auth boot trace)
 *   form_factor        phone (a viewport under 768 px wide, the app's phone layout) / computer
 *   platform           desktop_app / pwa / browser (as X-Raft-Client-Platform)
 *   ui_locale          the UI language code the app resolved
 *   prefetch_used      whether the first window's read was the boot script's request
 *                      (boot/bootPrefetch.ts bootWindowPrefetch: hit / miss_<why> /
 *                      the script's reason for not sending it / not_sent; not_asked
 *                      when a conversation landing reported before asking for its
 *                      window; route when the script sent none, or gave no reason
 *                      but the one read from the landing, and preloadServerRoute
 *                      sent it for a thread link before ChatPanel mounted,
 *                      noteRouteWindowRead); null off conversations
 *   prefetch_sent_ms   when the boot script sent that window's read (null when it did not)
 *   prefetch_answered_ms  when that read answered or failed (null when it did not, or not yet)
 *   prefetch_lists     whether the app took the boot script's list reads (channel list, DM
 *                      list, sidebar order; boot/bootPrefetch.ts bootListPrefetch): hit (all
 *                      it sent) / partial / miss (none) / not_sent (the script sent none:
 *                      no server id, or a Raft Desktop build from before it sent them)
 *   boot_reads_via_main   (Raft Desktop) on / off: main's boot-read proxy for this page
 *                      (Canary and Stable; on Stable a per-install coin, the on/off split);
 *                      not_canary (a Preview build, where it never runs; the name predates
 *                      Stable) / unknown (the build channel not known yet); not_desktop elsewhere
 *   launch_id          (Raft Desktop only) random per-launch v4 UUID in main memory
 *   window_seq         (Raft Desktop only) 0-based page sequence number within that launch
 *   launch_after       (Raft Desktop only) install (first run of this install) / update
 *                      (first run of a new version) / same_version; omitted elsewhere
 *   since_last_launch  (Raft Desktop only) lt_1m / lt_1h / lt_1d / ge_1d since the previous
 *                      launch, none when unknown (first run, unreadable record, clock went back)
 *   cached_paint       (Raft Desktop only, else null) the cached first paint, step 0 shadow mode
 *                      (boot/cachedFirstPaint/shadow.ts CachedPaint): shadow_ready (the boot
 *                      conversation's kept latest page was decrypted before content: step 1 would
 *                      have shown it; never `shown` in step 0) / shadow_late / miss_none / miss_key /
 *                      miss_stale / miss_decrypt / skipped_link / skipped_expired_token /
 *                      skipped_flag / skipped_no_key / discarded_auth; null off a conversation landing
 *   cached_paint_ms    when the decrypted rows were ready to commit (shadow_ready, discarded_auth)
 *   cached_age_bucket  how old the kept page was: <1h / <1d / <7d / >=7d (with cached_paint_ms)
 *   cached_diff        the kept page against the first fresh page of that conversation, by
 *                      (id, seq, bodyRevision/editedAt, deletedAt): same / appended / changed;
 *                      null when no fresh page landed before the report
 *   cached_start_ms    (Raft Desktop) when the cached read started; then the durations of its steps
 *   cached_key_ms      finished by the report (shadow.ts CachedReadPhases; null: not reached or failed):
 *   cached_read_ms     key from main over the bridge, IndexedDB read, AES-GCM decrypt of every row,
 *   cached_decrypt_ms  the rows' shapes built; cached_rows rows decrypted. A read still running at
 *   cached_build_ms    the report (shadow_late) sends slock.web.cached_paint_late when it settles
 *   cached_rows        (emitBootCachedPaintLate): when, how late, and every step's duration
 * releaseSha and the tab id come with every web event.
 *
 * content_ms is the first conversation page that settles, whichever channel it
 * is (a switch before the landing page arrives measures the new one) and
 * also when that load failed; for root and other landings it is frame_ms, so
 * those rows are not comparable to conversation landings.
 *
 * Deliberately NOT recorded: URLs, user/machine/install ids, or ids of servers,
 * channels or messages. `launch_id` / `window_seq` are ephemeral in-memory boot
 * grouping keys on Raft Desktop only (omitted on browsers and older shells).
 */

import { authBootBrowserBucketFromUserAgent, emitWebEvent, emitWebEventAndFlushBeforeUnload } from "../utils/webAuthTrace";
import type { BootTimingTraceEventName } from "../utils/webAuthTrace";
import { clientPlatformHint } from "../utils/clientPlatformHint";
import { getDesktopBridge } from "../utils/desktopBridge";
import { desktopBuildChannel } from "../observability/machineInfo";
import { BOOT_VIA_MAIN_GLOBAL, bootListPrefetch, bootWindowPrefetch } from "./bootPrefetch";
import { readBootRefreshHandle } from "./bootRefresh";
import { RUNTIME_API_BASE } from "../runtimeEndpoints";
import { desktopLaunchKindAttrs, desktopLaunchTelemetryAttrs } from "./desktopLaunchTelemetry";

const BOOT_TIMING: BootTimingTraceEventName = "slock.web.boot_timing";
const CACHED_PAINT_LATE = "slock.web.cached_paint_late" as const;
const BOOT_TIMEOUT_MS = 60_000;

export type BootLanding =
  | "channel"
  | "dm"
  | "thread"
  | "message"
  | "tasks"
  | "activity"
  | "artifacts"
  | "computers"
  | "members"
  | "saved"
  | "drafts"
  | "apps"
  | "search"
  | "settings"
  | "root"
  | "other";
export type BootMilestone =
  | "tables"
  | "locale"
  | "mounted"
  | "auth_sent"
  | "auth"
  | "servers"
  | "layout_render"
  | "frame"
  | "messages_sent"
  | "messages"
  | "content";
export type BootEntry = "full" | "public" | "full_handoff";
export type BootTablesRowsBucket = "0" | "1-99" | "100-999" | "1k-9k" | "10k+";
type BootOutcome = "rendered" | "hidden" | "unloaded" | "timeout";

type Emitter = (name: BootTimingTraceEventName | typeof CACHED_PAINT_LATE, attrs: Record<string, unknown>, urgent: boolean) => void;

const defaultEmitter: Emitter = (name, attrs, urgent) => {
  if (urgent) void emitWebEventAndFlushBeforeUnload(name, attrs);
  else emitWebEvent(name, attrs);
};

export interface BootLongTaskSnapshot {
  maxLongTaskMs?: number;
  longTaskCount?: number;
  totalBlockingTimeMs?: number;
}

let longTaskSnapshotProvider: (() => BootLongTaskSnapshot | null) | null = null;

export interface BootCachedPaintAttrs {
  cached_paint: string | null;
  cached_paint_ms: number | null;
  cached_age_bucket: string | null;
  cached_diff: string | null;
  cached_start_ms: number | null;
  cached_key_ms: number | null;
  cached_read_ms: number | null;
  cached_decrypt_ms: number | null;
  cached_build_ms: number | null;
  cached_rows: number | null;
}
const NO_BOOT_CACHED_PAINT_ATTRS: BootCachedPaintAttrs = {
  cached_paint: null,
  cached_paint_ms: null,
  cached_age_bucket: null,
  cached_diff: null,
  cached_start_ms: null,
  cached_key_ms: null,
  cached_read_ms: null,
  cached_decrypt_ms: null,
  cached_build_ms: null,
  cached_rows: null,
};
type CachedPaintProvider = (windowKind: "latest" | "message" | "remembered" | null) => BootCachedPaintAttrs;
let cachedPaintProvider: CachedPaintProvider | null = null;

/** Raft Desktop's cached first paint (boot/cachedFirstPaint) reports its fields through this. */
export function setBootCachedPaintProvider(provider: CachedPaintProvider | null): void {
  cachedPaintProvider = provider;
}

function cachedPaintAttrs(): BootCachedPaintAttrs {
  try {
    if (cachedPaintProvider) return cachedPaintProvider(windowRead?.kind ?? null);
  } catch {
    // Telemetry must never affect the boot.
  }
  return NO_BOOT_CACHED_PAINT_ATTRS;
}

/**
 * `slock.web.cached_paint_late` (Raft Desktop): the cached first paint's boot read that boot timing reported as
 * `shadow_late`, once it settled (boot/cachedFirstPaint/shadow.ts CachedPaintLateAttrs). Its own event because
 * boot timing has already gone; joined to it on tabId. Not urgent: a read settling as the page goes is not sent.
 */
export function emitBootCachedPaintLate(attrs: object): void {
  try {
    emitter(CACHED_PAINT_LATE, { ...attrs }, false);
  } catch {
    // Telemetry must never affect the boot.
  }
}

/** Register a read-only startup long-task snapshot provider (wired by webVitals.ts). */
export function setBootLongTaskSnapshotProvider(provider: (() => BootLongTaskSnapshot | null) | null): void {
  longTaskSnapshotProvider = provider;
}

let emitter: Emitter = defaultEmitter;
let startedHidden = false;
let detachListeners: () => void = () => {};
let landing: BootLanding = "other";
let bootEntry: BootEntry = "full";
let ownsContent = false;
let milestones: Partial<Record<BootMilestone, number>> = {};
let bundleMs: number | null = null;
let tokenRefreshedFirst = false;
let tablesRowsBucket: BootTablesRowsBucket | null = null;
/** Every GET /auth/me and /servers response seen (responseEnd in ms since navigation start), from a resource observer. */
let answered: Record<AnsweredRead, AnsweredResponse[]> = { auth: [], servers: [] };
let reported = false;
let started = false;
/** The first window's read as the API client writes its URL, and the boot script's likely reason for not sending it. */
let windowRead: { url: string; kind: "latest" | "message" | "remembered" } | null = null;
/** The window read preloadServerRoute sent for a thread link (noteRouteWindowRead), as the API client writes its URL. */
let routeWindowUrl: string | null = null;

/** Server routes whose page component explicitly reports its own content-settled milestone. */
const SERVER_DATA_PAGE_RE = /^\/s\/[^/]+\/(tasks|activity|inbox|threads|artifacts|computers|members|saved)\/?$/;

/** What a URL opens, as the boot sees it. */
export function bootLandingOf(pathname: string, search: string): BootLanding {
  if (pathname === "/") return "root";
  if (/^\/artifacts\/[^/?#]+(?:\/v\/[^/?#]+)?\/?$/.test(pathname)) return "artifacts";
  const conversation = /^\/s\/[^/]+\/(channel|dm)\/[^/?#]+\/?$/.exec(pathname);
  if (conversation) {
    const params = new URLSearchParams(search);
    if (params.has("thread")) return "thread";
    if (params.has("msg")) return "message";
    return conversation[1] === "dm" ? "dm" : "channel";
  }
  const section = /^\/s\/[^/]+\/([^/?#]+)(?:\/|$)/.exec(pathname)?.[1];
  switch (section) {
    case "tasks":
      return "tasks";
    case "activity":
    case "inbox":
    case "threads":
      return "activity";
    case "artifacts":
      return "artifacts";
    case "computers":
    case "computer":
    case "machine":
      return "computers";
    case "members":
    case "agent":
    case "human":
      return "members";
    case "saved":
      return "saved";
    case "drafts":
      return "drafts";
    case "apps":
      return "apps";
    case "search":
      return "search";
    case "settings":
      return "settings";
    default:
      return "other";
  }
}

function waitsForOwnContent(pathname: string, resolved: BootLanding): boolean {
  if (resolved === "channel" || resolved === "dm" || resolved === "thread" || resolved === "message") return true;
  return SERVER_DATA_PAGE_RE.test(pathname);
}

function now(): number {
  return Math.round(performance.now());
}

function navType(): string | null {
  const entry = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  return entry?.type ?? null;
}

/** The app's phone layout starts below 768 px (hooks/useMobileNav). */
function formFactor(): "phone" | "computer" {
  return window.matchMedia?.("(max-width: 767px)").matches ? "phone" : "computer";
}

function fcp(): number | null {
  const entry = performance.getEntriesByName?.("first-contentful-paint")[0];
  return entry ? Math.round(entry.startTime) : null;
}

/** A time on the epoch clock (Date.now()) as milliseconds since navigation start. */
function sinceNavigation(epochMs: number | null): number | null {
  if (epochMs === null || typeof performance === "undefined" || !Number.isFinite(performance.timeOrigin)) return null;
  return Math.round(epochMs - performance.timeOrigin);
}

function prefetchAttrs(): { prefetch_used: string | null; prefetch_sent_ms: number | null; prefetch_answered_ms: number | null } {
  if (!windowRead) return { prefetch_used: isConversationLanding() ? "not_asked" : null, prefetch_sent_ms: null, prefetch_answered_ms: null };
  const fallbackSkip = landing === "thread" ? "skipped_thread" : landing === "message" ? "skipped_msg" : windowRead.kind === "remembered" ? "skipped_scroll" : null;
  const outcome = bootWindowPrefetch(windowRead.url, fallbackSkip);
  // The boot script's own outcomes (hit, miss_*, a reason it gave) stay; only "it sent nothing" becomes the route's send.
  const used = routeWindowUrl === windowRead.url && (outcome.used === "not_sent" || outcome.used === fallbackSkip) ? "route" : outcome.used;
  return { prefetch_used: used, prefetch_sent_ms: sinceNavigation(outcome.sentAt), prefetch_answered_ms: sinceNavigation(outcome.answeredAt) };
}

type AnsweredRead = "auth" | "servers";
const ANSWERED_PATHS: Record<AnsweredRead, string> = { auth: "/auth/me", servers: "/servers" };
/** Raft Desktop main's boot-read proxy (apps/desktop src/main/bootReadProxy.ts BOOT_READ_PROXY_PREFIX + "/api"). */
const BOOT_READ_PROXY_API_BASE = "app://raft/__raft/boot-read/api";
let apiBases: string[] | null = null;

/** Where the timed reads can come from: this build's API, or main's boot-read proxy. */
function answeredApiBases(): string[] {
  if (apiBases) return apiBases;
  const bases = [BOOT_READ_PROXY_API_BASE];
  try {
    bases.push(new URL(RUNTIME_API_BASE, globalThis.location?.href).href.replace(/\/$/, ""));
  } catch {
    // No page URL to resolve a relative API base against: the proxy only.
  }
  apiBases = bases;
  return bases;
}

/** The base a resource URL is `read` on (exactly its path, any query), or null. */
function answeredReadBase(url: string, read: AnsweredRead): string | null {
  return answeredApiBases().find((base) => {
    const prefix = base + ANSWERED_PATHS[read];
    if (!url.startsWith(prefix)) return false;
    const next = url.charAt(prefix.length);
    return next === "" || next === "?" || next === "#";
  }) ?? null;
}

interface ResourceEntryLike {
  name: string;
  responseEnd: number;
  initiatorType?: string;
  startTime?: number;
  fetchStart?: number;
  connectStart?: number;
  connectEnd?: number;
  secureConnectionStart?: number;
  requestStart?: number;
  responseStart?: number;
}

/** The connection fields of the auth response's entry (ms since navigation start; see the header). */
export interface BootAuthConnectionAttrs {
  auth_start_ms: number | null;
  auth_connect_start_ms: number | null;
  auth_connect_end_ms: number | null;
  auth_secure_start_ms: number | null;
  auth_request_start_ms: number | null;
  auth_response_start_ms: number | null;
  auth_reused_conn: boolean | null;
}

const NO_CONNECTION_TIMING: BootAuthConnectionAttrs = {
  auth_start_ms: null,
  auth_connect_start_ms: null,
  auth_connect_end_ms: null,
  auth_secure_start_ms: null,
  auth_request_start_ms: null,
  auth_response_start_ms: null,
  auth_reused_conn: null,
};

interface AnsweredResponse {
  /** responseEnd, whole ms since navigation start. */
  end: number;
  connection: BootAuthConnectionAttrs;
}

/** A Resource Timing time, whole ms; 0 (the browser hid it or it did not happen) and anything not a finite number are null. */
function phaseMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

/**
 * The connection behind a response, from its Resource Timing entry. Only a
 * response from the API itself has one: main's boot-read proxy is an app://
 * request (no network timing of its own). requestStart 0 means the browser
 * hid the phase times (cross-origin without Timing-Allow-Origin): all null.
 */
export function bootAuthConnectionAttrs(entry: ResourceEntryLike, viaProxy: boolean): BootAuthConnectionAttrs {
  const requestStart = phaseMs(entry.requestStart);
  if (viaProxy || requestStart === null) return NO_CONNECTION_TIMING;
  const connectStart = phaseMs(entry.connectStart);
  const connectEnd = phaseMs(entry.connectEnd);
  // Unrounded: a reused connection reports connectStart = connectEnd (= fetchStart) exactly.
  const reused = typeof entry.connectStart === "number" && typeof entry.connectEnd === "number" ? entry.connectStart === entry.connectEnd : null;
  return {
    auth_start_ms: phaseMs(entry.startTime) ?? phaseMs(entry.fetchStart),
    auth_connect_start_ms: connectStart,
    auth_connect_end_ms: connectEnd,
    auth_secure_start_ms: reused ? null : phaseMs(entry.secureConnectionStart),
    auth_request_start_ms: requestStart,
    auth_response_start_ms: phaseMs(entry.responseStart),
    auth_reused_conn: reused,
  };
}

function noteResource(entry: ResourceEntryLike): void {
  if (entry.initiatorType !== "fetch" && entry.initiatorType !== "xmlhttprequest") return;
  if (!(entry.responseEnd > 0)) return;
  for (const read of ["auth", "servers"] as const) {
    const base = answeredReadBase(entry.name, read);
    if (base === null) continue;
    const end = Math.round(entry.responseEnd);
    if (answered[read].some((seen) => seen.end === end)) continue;
    answered[read].push({ end, connection: read === "auth" ? bootAuthConnectionAttrs(entry, base === BOOT_READ_PROXY_API_BASE) : NO_CONNECTION_TIMING });
  }
}

/**
 * Resource entries can be dropped from the page's buffer once it is full (250
 * by default; a boot loads many chunks), so an observer collects them from the
 * bundle's start (buffered: the boot script's, sent before it). Returns its stop.
 */
function observeAnsweredReads(): () => void {
  try {
    if (typeof PerformanceObserver === "undefined") return () => {};
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) noteResource(entry as unknown as ResourceEntryLike);
    });
    observer.observe({ type: "resource", buffered: true });
    return () => {
      try {
        // What it was given but had not delivered yet.
        for (const entry of observer.takeRecords()) noteResource(entry as unknown as ResourceEntryLike);
        observer.disconnect();
      } catch {
        // Telemetry must never affect the boot.
      }
    };
  } catch {
    return () => {};
  }
}

/**
 * When `read`'s response arrived: the last one that ended by `applied` (the
 * milestone it set; null when none had, never a later response), or before
 * the milestone the first. Entries the observer has not been given yet are
 * read from the buffer.
 */
function answeredResponse(read: AnsweredRead, applied: number | undefined): AnsweredResponse | null {
  try {
    for (const entry of performance.getEntriesByType?.("resource") ?? []) noteResource(entry as unknown as ResourceEntryLike);
  } catch {
    // No Resource Timing: what the observer saw, if anything.
  }
  const responses = [...answered[read]].sort((a, b) => a.end - b.end);
  if (responses.length === 0) return null;
  if (applied === undefined) return responses[0]!;
  const before = responses.filter((response) => response.end <= applied);
  return before.length > 0 ? before[before.length - 1]! : null;
}

/** Coarse buckets only: the count of an account's rows is not sent. */
export function bootTablesRowsBucket(rows: number): BootTablesRowsBucket {
  if (rows <= 0) return "0";
  if (rows < 100) return "1-99";
  if (rows < 1_000) return "100-999";
  if (rows < 10_000) return "1k-9k";
  return "10k+";
}

/** Whole milliseconds, or null for anything that is not a finite number. */
function wholeMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

function readLongTaskSnapshot(): BootLongTaskSnapshot | undefined {
  try {
    return longTaskSnapshotProvider?.() ?? undefined;
  } catch {
    return undefined;
  }
}

function isConversationLanding(): boolean {
  return landing === "channel" || landing === "dm" || landing === "thread" || landing === "message";
}

/** Whether Raft Desktop read this page's boot requests through main (apps/desktop bootReadProxy.ts). */
export function bootReadsViaMain(): "on" | "off" | "not_canary" | "unknown" | "not_desktop" {
  if (clientPlatformHint() !== "desktop_app") return "not_desktop";
  const via = (globalThis as Record<string, unknown>)[BOOT_VIA_MAIN_GLOBAL];
  if (typeof via === "string" && via) return "on";
  // The shell decides it on Canary and Stable ("release"; bootReadProxySetting.ts); a Preview is always off.
  const channel = desktopBuildChannel();
  if (channel === "canary" || channel === "release") return "off";
  return channel === null ? "unknown" : "not_canary";
}

function report(outcome: BootOutcome): void {
  if (reported) return;
  reported = true;
  detachListeners();
  try {
    const lt = readLongTaskSnapshot();
    const authAnswered = answeredResponse("auth", milestones.auth);
    if (outcome === "rendered") {
      try {
        getDesktopBridge()?.startupContentReady?.(lt);
      } catch {
        // Desktop shell mark must never affect boot telemetry.
      }
    }
    emitter(BOOT_TIMING, {
      landing,
      boot_entry: bootEntry,
      bundle_ms: bundleMs,
      tables_ms: milestones.tables ?? null,
      tables_rows_bucket: tablesRowsBucket,
      locale_ms: milestones.locale ?? null,
      mounted_ms: milestones.mounted ?? null,
      auth_sent_ms: milestones.auth_sent ?? null,
      auth_answered_ms: authAnswered?.end ?? null,
      ...(authAnswered?.connection ?? NO_CONNECTION_TIMING),
      auth_ms: milestones.auth ?? null,
      servers_answered_ms: answeredResponse("servers", milestones.servers)?.end ?? null,
      servers_ms: milestones.servers ?? null,
      layout_render_ms: milestones.layout_render ?? null,
      frame_ms: milestones.frame ?? null,
      messages_sent_ms: milestones.messages_sent ?? null,
      messages_ms: milestones.messages ?? null,
      content_ms: milestones.content ?? null,
      fcp_ms: fcp(),
      max_long_task_ms: wholeMs(lt?.maxLongTaskMs),
      long_task_count: wholeMs(lt?.longTaskCount),
      total_blocking_ms: wholeMs(lt?.totalBlockingTimeMs),
      token_refreshed_first: tokenRefreshedFirst,
      nav_type: navType(),
      outcome,
      browser_family: authBootBrowserBucketFromUserAgent(typeof navigator === "undefined" ? null : navigator.userAgent),
      form_factor: formFactor(),
      platform: clientPlatformHint(),
      ui_locale: document.documentElement.lang || null,
      started_hidden: startedHidden,
      ...prefetchAttrs(),
      prefetch_lists: bootListPrefetch(),
      boot_reads_via_main: bootReadsViaMain(),
      ...cachedPaintAttrs(),
      ...(desktopLaunchTelemetryAttrs() ?? {}),
      ...(desktopLaunchKindAttrs() ?? {}),
    }, outcome === "hidden" || outcome === "unloaded");
  } catch {
    // Telemetry must never affect the boot.
  }
}

/** Which boot entry started this page load (`full`, `public`, or `full_handoff`). */
export function currentBootEntry(): BootEntry {
  return bootEntry;
}

/** At module start (main.tsx): what this load opens, and the reports for leaving before content. */
export function startBootTiming(
  location: Pick<Location, "pathname" | "search"> = window.location,
  options?: { bootEntry?: BootEntry },
): void {
  if (started) return;
  started = true;
  bundleMs = now();
  bootEntry = options?.bootEntry ?? "full";
  landing = bootLandingOf(location.pathname, location.search);
  ownsContent = waitsForOwnContent(location.pathname, landing);
  startedHidden = document.visibilityState === "hidden";
  // Raft Desktop's pre-bundle script (#16413) may start or finish POST /auth/refresh
  // before the main bundle runs; record it while the handle is present so
  // token_refreshed_first does not undercount already-finished boot refreshes.
  if (readBootRefreshHandle()) tokenRefreshedFirst = true;
  // Every change, not only the first: a tab opened in the background turns
  // visible first, and may still go back before its content.
  const onVisibility = () => {
    if (document.visibilityState === "hidden") report("hidden");
  };
  const onPageHide = () => report("unloaded");
  const timer = setTimeout(() => report("timeout"), BOOT_TIMEOUT_MS);
  const stopObserving = observeAnsweredReads();
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);
  detachListeners = () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onPageHide);
    clearTimeout(timer);
    stopObserving();
  };
}

/** A boot milestone was reached; the first time counts. Content reports the load. */
export function markBootMilestone(milestone: BootMilestone): void {
  if (!started || reported || milestones[milestone] !== undefined) return;
  milestones[milestone] = now();
  if (milestone === "frame" && !ownsContent) milestones.content = milestones.frame;
  if (milestones.content !== undefined) report("rendered");
}

/**
 * A read of a conversation window (messageStore's loaders await it through
 * here): while the page load's first window is being timed, its answer marks
 * `messages`, when it arrives or fails and before the loader writes it into
 * the store. That write is what settles `content`, which reports the load, so
 * a mark made after the loader finished always came too late (the field was
 * null on nearly every production row). Returns the same promise: the mark is
 * attached beside it and adds no step to the loader. Nothing is attached once
 * `messages` is marked or the load is reported.
 */
export function bootWindowRead<T>(read: Promise<T>): Promise<T> {
  if (started && !reported && milestones.messages_sent !== undefined && milestones.messages === undefined) {
    const mark = () => markBootMilestone("messages");
    void read.then(mark, mark);
  }
  return read;
}

/**
 * The page load's first conversation window (channelWindowOpen, with
 * messages_sent): its read's URL as the API client writes it, and which window
 * it is (when the boot script's list gives no reason for not sending it, the
 * web's inline script's rules do: no thread or message link, no remembered
 * scroll position).
 */
export function noteBootWindowRead(url: string, kind: "latest" | "message" | "remembered"): void {
  if (!started || reported || windowRead) return;
  windowRead = { url, kind };
}

/**
 * preloadServerRoute sent a thread link's first window read (held for
 * ChatPanel's loader to take, messagePagePrefetch.ts) as soon as the server
 * was current: that is when the app asked for it (messages_sent), and
 * prefetch_used reports `route` when the boot script had not sent it.
 */
export function noteRouteWindowRead(url: string, kind: "latest" | "remembered"): void {
  if (!started || reported || windowRead) return;
  markBootMilestone("messages_sent");
  noteBootWindowRead(url, kind);
  routeWindowUrl = url;
}

/** Whether this load is still in its boot phase (started and not yet reported). */
export function isBootTimingActive(): boolean {
  return started && !reported;
}

/** Whether this load's event has gone out (main.tsx stops watching for content then). */
export function isBootTimingReported(): boolean {
  return reported;
}

/**
 * The device's local tables were read back (boot/appBoot.ts): `tables`, and
 * the bucket of the rows they put back (null when nothing was read). Once.
 */
export function markBootTablesRestored(rows: number | null): void {
  if (!started || reported || milestones.tables !== undefined) return;
  tablesRowsBucket = typeof rows === "number" && Number.isFinite(rows) ? bootTablesRowsBucket(rows) : null;
  markBootMilestone("tables");
}

/** The stored token had expired and was refreshed before /auth/me (authStore). */
export function markBootTokenRefreshedFirst(): void {
  tokenRefreshedFirst = true;
}

/** Test seam. */
export function __resetBootTimingForTest(next: Emitter | null = null): void {
  detachListeners();
  detachListeners = () => {};
  emitter = next ?? defaultEmitter;
  startedHidden = false;
  landing = "other";
  bootEntry = "full";
  ownsContent = false;
  milestones = {};
  bundleMs = null;
  tokenRefreshedFirst = false;
  tablesRowsBucket = null;
  answered = { auth: [], servers: [] };
  apiBases = null;
  reported = false;
  started = false;
  windowRead = null;
  routeWindowUrl = null;
  longTaskSnapshotProvider = null;
  cachedPaintProvider = null;
}
