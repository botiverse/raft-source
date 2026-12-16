// L4 web auth tracing producer (transport layer).
//
// Contract: rfcs/016-auth-session-contract.md §"Observability Contract".
//
// HARD INVARIANT: tracing is fire-and-forget and failure-isolated. Nothing in
// this module may throw into auth control flow, mutate auth state, block
// refresh/restore, or clear a session. Tracing must never become a logout
// cause. Every exported entry point swallows its own errors; when the receiver
// env is unset (local/dev) the producer is a no-op (which is itself isolated).
//
// Receiver is a dedicated env (`VITE_WEB_TRACE_URL`) pointing at the
// prod-correct trace-upload worker. It is intentionally NOT shared with the
// feedback export URL/topology.

// NOTE: deliberately does NOT import the shared axios `api` client. Routing the
// attestation call through `api` would pass its 401 response interceptor, which
// runs refresh and can call clearAuthAndRedirect() (logout) on failure — an
// indirect auth-state mutation that would violate failure isolation. We mint
// the attestation with a raw fetch and never trigger refresh/logout.
// Only type-only imports here (erased at runtime). This module has ZERO static
// app-module imports — serverId comes via a sync getter registered by serverStore
// (setAuthTraceServerIdGetter). Otherwise webAuthTrace -> serverStore ->
// api/client -> auth policy -> webAuthTrace would be a runtime import cycle, and
// the only sync way to read serverId would be an async import inside flush()
// (which would read the token AFTER a clear-session removeItem had run).
import type { AuthVerdict, AuthVerdictSignal } from "./authVerdict";
import type { AuthRestoreState, AuthRestoreEvent } from "./authRestoreMachine";
import { sanitizeTraceContentSafetyAttrs } from "@botiverse/raft-shared";
import type { TraceStatus } from "@botiverse/raft-shared";
import { RUNTIME_API_BASE } from "../runtimeEndpoints";
import { clientPlatformHint } from "./clientPlatformHint";
import { WEB_APP_VERSION } from "./webAppVersion";
import { createPrivacyHold, privacyAllowsQueue, privacyAllowsSend, waitForUrgentTraceSend } from "./webTelemetryPrivacyHold";
import { commitTraceDropSnapshot, recordTraceDrops, resetTraceDropCounts, takeTraceDropSnapshot, traceDropEventAttrs } from "./webTraceDropCounts";

const API_BASE = RUNTIME_API_BASE;

const TRACE_URL_FROM_ENV = (import.meta.env?.VITE_WEB_TRACE_URL as string | undefined)?.replace(/\/+$/, "") || "";
// Mutable to support test-only enablement (see `__resetAuthTraceForTest`). At
// runtime this is set once at module load from the env and never changes. Tests
// flip it deterministically to exercise the transport paths that would
// otherwise no-op under an unset `VITE_WEB_TRACE_URL`.
let TRACE_URL: string = TRACE_URL_FROM_ENV;
let ENABLED: boolean = Boolean(TRACE_URL);
const DEPLOYMENT_ENV = (import.meta.env?.VITE_DEPLOYMENT_ENV as string | undefined) || "unknown";
const RELEASE_SHA = ((import.meta.env?.VITE_COMMIT_SHA as string | undefined) ?? "").trim() || "unknown";
// The running build's version: the desktop app stamps its own release version
// on the bundle it ships, so this tells desktop releases apart. The package
// version is the fallback (it used to be "unknown", AndyLok #triage:1683c617).
const APP_VERSION = WEB_APP_VERSION;

const WEB_TRACE_SCOPE = "web-trace-batch:create";
// Stay well under the worker contract ceilings (1000 records / 512KB per batch).
const MAX_BATCH_RECORDS = 100;
const FLUSH_DELAY_MS = 4000;

// --- Auth/web trace names/attrs (never raw secrets; raw boot diagnostics are non-secret only) ---

// Point in time auth facts. Each one is sent as an event (OTLP log record).
export type AuthTraceEventName =
  | "slock.auth.boot_init"
  | "slock.auth.restore"
  | "slock.auth.verdict"
  | "slock.auth.session_cleared"
  | "slock.auth.cross_tab_sync"
  | "slock.auth.socket_auth"
  | "slock.auth.protected_request" | "slock.auth.passkey_autofill_failed";

// Auth work with a real start and end. Each one is sent as a span, and the
// auth events emitted while it runs carry its trace_id and span_id.
export type AuthTraceSpanName =
  | "slock.auth.load_user"
  | "slock.auth.cross_tab_wait";

export type WebAgentActivityTraceEventName =
  | "slock.agent_activity.socket_received"
  | "slock.agent_activity.store_decision"
  | "slock.agent_activity.status_dot_applied";

// RFC 037 I4: domain reducers report one low-cardinality transition summary
// per applied event; the wiring emits it under this name.
export type StateTransitionTraceEventName = "slock.state.transition";

// RFC 040 negative-space family: producer contract breaches observed by the client.
export type StateViolationTraceEventName = "slock.state.violation";

// Client crash/exception family (L5 v0.1) — see utils/clientErrorTrace.ts.
export type ClientErrorTraceEventName = "slock.client_error";

export type UpdateGateTraceEventName = "slock.update_gate.decision";

export type WebHttpClientTraceEventName = "web.http.client";

// Attachment upload capability-probe fallback (task #187). Registered here
// rather than declared locally so the closed union stays the single source of
// truth for what the web may emit — a locally-declared name would type-check
// forever while silently leaving the registry.
export type UploadCapabilityFallbackTraceEventName = "slock.attachment.upload_capability_fallback";

// Failed direct R2 object PUT (#triage:#327) — see utils/directPutFailureTrace.ts.
export type DirectPutFailureTraceEventName = "slock.attachment.direct_put_failed";

// Inline media preview load failures (bug-triage task #14) — see
// utils/mediaPreviewErrorTrace.ts.
export type MediaPreviewErrorTraceEventName = "slock.media_preview.error";

// One per page load: how long the boot took to each milestone (task #3 in
// #proj-frontend) — see boot/bootTiming.ts.
export type BootTimingTraceEventName = "slock.web.boot_timing";

// View Context's menu, click and answer (#wg-ax:#28) — see utils/contextViewTrace.ts.
export type ContextViewTraceEventName = "slock.context_view";

// Names the web may emit as point in time events.
export type WebEventName =
  | AuthTraceEventName
  | WebAgentActivityTraceEventName
  | StateTransitionTraceEventName
  | StateViolationTraceEventName
  | ClientErrorTraceEventName
  | UpdateGateTraceEventName
  | UploadCapabilityFallbackTraceEventName | DirectPutFailureTraceEventName | "slock.attachment.upload_finished" // utils/attachmentUploadOutcomeTrace.ts
  | MediaPreviewErrorTraceEventName
  | BootTimingTraceEventName | "slock.web.cached_paint_late" /* boot/bootTiming.ts emitBootCachedPaintLate (#proj-desktop:#72) */ | "slock.web.vitals" | "slock.web.jank" | "slock.web.memory" | "slock.web.shell_keep_failed" | "slock.web.message_receive" | "slock.web.sync_gap_recovered"
  | "slock.web.message_merge_shadow" // Sync Core 1B shadow compare of mergeIncomingMessage: store/messageMergeShadow.ts (#raft-architecture:#61)
  | "slock.computer.version_notice" // the refused-Computer reinstall notice shown / acted on: utils/computerVersionNoticeTrace.ts (#proj-raft-computer:#148)
  | ContextViewTraceEventName | "slock.open_in_app" | "slock.message_not_found" // utils/openInAppTrace.ts (#proj-mobile:#128), utils/messageNotFoundTrace.ts (#555)
  | "slock.client_trace.dropped" // records given up after network failures: utils/webTraceDropCounts.ts (#triage:#563)
  | "slock.composer.mention_list" // how long the chat composer's @ list takes to appear: utils/mentionListTrace.ts (Hands f157b679)
  | "slock.composer.voice_dictation_session" // composer voice dictation pause/timing & pre-ready buffer metrics (zero transcript text): utils/voiceDictationTrace.ts (#raft-feature-flag:#24)
  | "slock.activity.item_reappeared" | "slock.activity.done_committed" // an Activity row after its Done: utils/activityDoneTrace.ts (#proj-o11y:#53)
  | "slock.activity.unread_state_flipped" // an Activity row's unread state flipping on its own: utils/activityUnreadTrace.ts (#proj-o11y:#53)
  | "desktop.update.check" | "desktop.update.install" | "desktop.update.applied" | "desktop.update.swap" | "desktop.update.swap_stage" | "desktop.window.recovery" | "desktop.memory"; // Desktop main-process events relayed over IPC (#proj-deskop:#20)

// Spans with a real duration. `slock.channel.join`: Join clicked to the channel on screen; `web.view.switch`: observability/viewSwitchSpan.ts; `desktop.update.download`: Desktop updater download+assemble+verify span (#proj-deskop:#20).
export type WebSpanName = AuthTraceSpanName | WebHttpClientTraceEventName | "slock.channel.join" | "web.view.switch" | "desktop.update.download";

export type WebTraceEventName = WebEventName | WebSpanName;

export type StatusBucket = "auth_401_403" | "server_5xx" | "network_undefined" | "other";

export type LogoutTrigger =
  | "terminal_verdict"
  | "restore_timeout"
  | "explicit_user_logout"
  | "dev_clear_local_state"
  | "unknown";

export type ClearSessionCaller = "clearAuthAndRedirect" | "logout" | "clearLocalState";

// Bounded route grouping for auth traces (NOT a raw path). Covers the phase-2
// emit contexts; additive-only. Producers must map to one of these, never pass
// window.location.pathname.
export type AuthRouteFamily =
  | "bootstrap"
  | "auth_refresh"
  | "auth_me"
  | "protected_request"
  | "socket_auth"
  | "login"
  | "logout"
  | "unknown";

export type CrossTabSyncPhase =
  | "adopt_pair"
  | "adopt_refresh_token"
  | "wait_start"
  | "wait_observed"
  | "wait_timeout";

export type TokenObservation = "none" | "refresh_only" | "token_pair";

export type WaitElapsedBucket =
  | "<100ms"
  | "100-999ms"
  | "1-3s"
  | "3-10s"
  | ">=10s";

export type AuthBootTokenPresenceBucket =
  | "none"
  | "access_only"
  | "refresh_only"
  | "token_pair"
  | "unknown";

export type AuthBootStorageAccessBucket =
  | "readable_writable"
  | "readable_write_error"
  | "read_error"
  | "unavailable";

export type AuthBootBrowserBucket =
  | "safari"
  | "ios_webkit"
  | "chrome"
  | "edge"
  | "firefox"
  | "other"
  | "unknown";

export type AuthBootLastSeenAgeBucket =
  | "<1h"
  | "1-24h"
  | "1-7d"
  | ">=7d"
  | "invalid"
  | "unknown";

// Closed-set: bound to the existing auth oracle/state-machine types so phase-2
// callsites cannot pass arbitrary values.
export type AuthSignalType = AuthVerdictSignal["type"];
export type AuthRestoreEventType = AuthRestoreEvent["type"];

export interface AuthTraceAttrs {
  signalType?: AuthSignalType;
  status?: number | null;
  statusBucket?: StatusBucket;
  hasRefreshToken?: boolean;
  initialized?: boolean;
  restoreState?: AuthRestoreState;
  authVerdict?: AuthVerdict;
  restoreEvent?: AuthRestoreEventType;
  clearSessionCaller?: ClearSessionCaller;
  logoutTrigger?: LogoutTrigger;
  tokenGeneration?: number;
  requestTokenGeneration?: number;
  routeFamily?: AuthRouteFamily;
  crossTabSyncPhase?: CrossTabSyncPhase;
  tokenObservation?: TokenObservation;
  waitElapsedBucket?: WaitElapsedBucket;
  authRefreshAttemptId?: string;
  rotatedTokenRetries?: 0 | 1 | 2 | 3;
  rotatedTokenWaitMs?: number;
  retryIndex?: 0 | 1 | 2 | 3;
  bootTokenPresence?: AuthBootTokenPresenceBucket;
  bootStorageAccess?: AuthBootStorageAccessBucket;
  bootBrowser?: AuthBootBrowserBucket;
  bootLastSeenAge?: AuthBootLastSeenAgeBucket;
  bootUserAgentRaw?: string;
  bootLastSeenAgeMs?: number;
  bootStorageErrorName?: string;
  bootStorageErrorMessage?: string;
}

export interface WebTraceRecord {
  type: "span";
  schema_version: 1;
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  name: WebSpanName;
  surface: "web";
  kind: string;
  status: TraceStatus;
  start_time: string;
  end_time: string;
  attrs?: Record<string, unknown>;
}

/** A point in time web fact. The worker writes it as an OTLP log record. */
export interface WebEventRecord {
  type: "event";
  schema_version: 1;
  name: WebEventName;
  surface: "web";
  time: string;
  trace_id?: string;
  span_id?: string;
  attrs?: Record<string, unknown>;
}

export interface EmitWebEventOptions {
  traceId?: string;
  spanId?: string;
}

// A span always wraps real work, so both times are required. A fact with no
// duration must be emitted with emitWebEvent instead.
export interface BuildWebTraceRecordOptions {
  startTime: string;
  endTime: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string | null;
  kind?: string;
  status?: TraceStatus;
  surface?: "web";
}

/** A running web span. Call end once; the record is emitted at that point. */
export interface WebSpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  end(status: TraceStatus, attrs?: Record<string, unknown>, endTimeMs?: number): void;
}

/** Map an HTTP-ish status to the contract's bounded statusBucket. */
export function authStatusBucket(status: number | null | undefined): StatusBucket {
  if (status === 401 || status === 403) return "auth_401_403";
  if (typeof status === "number" && status >= 500) return "server_5xx";
  if (status === null || status === undefined) return "network_undefined";
  return "other";
}

export {
  authBootBrowserBucketFromUserAgent,
  authBootLastSeenAgeBucket,
  authBootTokenPresenceBucket,
  readAuthBootInitTraceAttrs,
} from "./authBootInitTrace";

function randomHex(bytes: number): string {
  try {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    // Non-crypto fallback; ids are correlation-only, not security-bearing.
    let out = "";
    for (let i = 0; i < bytes * 2; i++) out += Math.floor(Math.random() * 16).toString(16);
    return out;
  }
}

const tabId: string = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `tab-${randomHex(8)}`;
  }
})();

function dropUndefined(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function safeAssetIdFromSrc(src: string): string | null {
  try {
    const pathname = new URL(src, globalThis.location?.href ?? "https://slock.local/").pathname;
    const filename = pathname.split("/").filter(Boolean).pop();
    if (!filename || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(filename)) return null;
    return filename;
  } catch {
    const filename = src.split(/[/?#]/).filter(Boolean).pop();
    if (!filename || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(filename)) return null;
    return filename;
  }
}

function loadedWebAssetId(): string {
  try {
    const scripts = Array.from(globalThis.document?.scripts ?? []);
    const srcs = scripts
      .map((script) => script.getAttribute("src") || script.src || "")
      .filter(Boolean);
    const primary = srcs.find((src) => /\/assets\/index-[A-Za-z0-9_-]+\.js(?:[?#].*)?$/.test(src))
      ?? srcs.find((src) => /\/assets\/.+\.js(?:[?#].*)?$/.test(src));
    return (primary && safeAssetIdFromSrc(primary)) || "unknown";
  } catch {
    return "unknown";
  }
}

/** Build a single web-surface span record from a real start and end time. */
export function buildWebTraceRecord(
  name: WebSpanName,
  attrs: Record<string, unknown>,
  options: BuildWebTraceRecordOptions,
): WebTraceRecord {
  return {
    type: "span",
    schema_version: 1,
    trace_id: options.traceId ?? randomHex(16),
    span_id: options.spanId ?? randomHex(8),
    ...(options.parentSpanId ? { parent_span_id: options.parentSpanId } : {}),
    name,
    surface: options.surface ?? "web",
    kind: options.kind ?? "internal",
    status: options.status ?? "unset",
    start_time: options.startTime,
    end_time: options.endTime,
    attrs: withDefaultWebAttrs(attrs),
  };
}

/**
 * Start a web span. Ids are minted now so events emitted during the work can
 * carry them. The span record is built and enqueued when end() is called.
 * Never throws.
 */
export function startWebSpan(name: WebSpanName): WebSpanHandle {
  const traceId = randomHex(16);
  const spanId = randomHex(8);
  const startTime = new Date().toISOString();
  let ended = false;
  return {
    traceId,
    spanId,
    end(status: TraceStatus, attrs: Record<string, unknown> = {}, endTimeMs?: number): void {
      if (ended) return;
      ended = true;
      try {
        emitWebTraceRecord(buildWebTraceRecord(name, attrs, {
          traceId,
          spanId,
          status,
          startTime,
          endTime: new Date(endTimeMs ?? Date.now()).toISOString(),
        }));
      } catch {
        // Swallow: ending a span must never affect the work it measured.
      }
    },
  };
}

/** Build a single web event record with the same default attrs as spans. */
export function buildWebEventRecord(
  name: WebEventName,
  attrs: Record<string, unknown> = {},
  options: EmitWebEventOptions = {},
): WebEventRecord {
  return {
    type: "event",
    schema_version: 1,
    name,
    surface: "web",
    time: new Date().toISOString(),
    ...(options.traceId ? { trace_id: options.traceId } : {}),
    ...(options.spanId ? { span_id: options.spanId } : {}),
    attrs: withDefaultWebAttrs(attrs),
  };
}

function withDefaultWebAttrs(attrs: Record<string, unknown>): Record<string, unknown> {
  const safeAttrs = sanitizeTraceContentSafetyAttrs(attrs) ?? {};
  return dropUndefined({
    ...safeAttrs,
    tabId,
    releaseSha: RELEASE_SHA,
    deploymentEnv: DEPLOYMENT_ENV,
    appVersion: APP_VERSION,
    clientPlatform: clientPlatformHint(),
    webAssetId: loadedWebAssetId(),
  });
}

// --- Fire-and-forget batching transport ---
//
// Two independent paths share the trace receiver but NOT the queue/flushing
// machinery:
//
//   1. Scheduled batch path (`emitAuthTrace` / `emitWebEvent` /
//      `emitWebTraceRecord` -> `scheduleFlush` -> `flushAuthTraces`):
//      non-urgent records accumulate in `queue` and flush ~4s later. Guarded
//      by `flushing` to prevent overlapping batch sends. Spans go out in the
//      `records` array and events in the `events` array of one batch.
//
//   2. Urgent fire-and-send path (`emitAuthTraceAndFlush` ->
//      `sendUrgentAuthTraceBatch`): release-gate-critical events cannot wait
//      for the scheduled batch. `slock.auth.session_cleared` callers remove the
//      auth token synchronously immediately after emit, and logout verdicts are
//      the causal "why" immediately preceding those clears. Urgent emits
//      snapshot token+serverId synchronously at emit-time, build the event
//      synchronously, then fire a self-contained POST that bypasses the
//      `queue` and the `flushing` guard. Missing-credential urgents are a true
//      drop (no enqueue, no retry).
//
// This separation closes the concurrent-flush race surfaced in #2503 review
// (cross msg=d7fccfa7): an in-flight scheduled flush sets `flushing===true`,
// and a `void flushAuthTraces()` from `emitAuthTraceAndFlush` would early-
// return at that guard — before reaching the sync token capture — letting the
// caller delete the token before the clear-trace ever sees it. Independent
// urgent path means the clear-trace owns its own captured credentials and
// goes out regardless of the scheduled flush's state.

interface QueuedWebTraceRecord {
  record: WebTraceRecord | WebEventRecord;
  // Bind records emitted with an active server to that server. Records emitted
  // before server hydration remain unbound and may bind once, to the first
  // eligible active server. This prevents a later server switch from sending
  // an already-bound record under the wrong server attestation.
  serverId: string | null;
  // Principal identity is non-secret. Bind every record emitted after auth
  // hydration to that principal so a later login cannot attribute it to a
  // different account. Only boot_init may start unbound and bind once at the
  // first fully eligible flush.
  principalId: string | null;
  canBindPrincipal: boolean;
  eligibilityAttempts: number;
  // When a send of this record first failed retryably (no response, or 5xx);
  // null until then. Retried until RETRY_GIVE_UP_MS after it (#triage:#563).
  firstRetryableFailureAtMs: number | null;
}

let queue: QueuedWebTraceRecord[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
let lastTerminalAuthVerdictAttrs: AuthTraceAttrs | null = null;
let lastTerminalAuthVerdictAt = 0;
const TERMINAL_VERDICT_MIRROR_TTL_MS = 10_000;
// The scheduled path retries eligibility. Eight 4-second flush opportunities
// give boot/server hydration a bounded window without creating a permanent
// logged-out loop.
const MAX_ELIGIBILITY_ATTEMPTS = 8;
// #triage:#563 (same rules as the mobile app, #triage:#562): a send that got
// no response (the page is offline, the connection was reset) or a 5xx puts its
// batch back at the front of the queue, so an event describing a network
// failure (an upload that failed offline) is not lost with it. A 4xx still
// drops the batch. Retries wait 4 s, 15 s, 60 s, then every 5 minutes (or go at
// once on the browser's `online` event); a record is given up 30 minutes after
// its first failed send; the queue keeps at most 500 records, dropping the
// oldest. Records keep their original timestamps. Both give-ups are counted
// and reported as `slock.client_trace.dropped` events (reason aged_out /
// queue_cap) in the next accepted batch (webTraceDropCounts.ts).
const RETRY_DELAYS_MS = [4_000, 15_000, 60_000, 300_000] as const;
const RETRY_GIVE_UP_MS = 30 * 60_000;
const MAX_RETRY_QUEUE_RECORDS = 500;
/** Consecutive retryable failures of the scheduled send; 0 when the last send got through. */
let retryableFailureStreak = 0;

// The scheduled path reuses one scope attestation per (server, principal)
// until shortly before it expires (server TTL is 10 min). A busy page fills a
// batch about once a second, and fetching a fresh attestation for each one
// doubled the trace request rate. The receiver verifies signature + exp only.
const ATTESTATION_REUSE_MARGIN_MS = 60_000;
let cachedAttestation: { serverId: string; principalId: string; attestation: string; expiresAtMs: number } | null = null;
function reusableAttestation(serverId: string, principalId: string): string | null {
  const c = cachedAttestation;
  return c && c.serverId === serverId && c.principalId === principalId
    && c.expiresAtMs - Date.now() > ATTESTATION_REUSE_MARGIN_MS ? c.attestation : null;
}

// Registered synchronously by serverStore at startup. We do NOT import
// serverStore here (that would re-create the webAuthTrace -> serverStore ->
// api/client -> auth policy -> webAuthTrace cycle, and would force an async
// import inside flush() — which would read the access token AFTER a clear-session
// removeItem had already run). A sync getter lets the scheduled flush + the
// urgent send capture serverId + token synchronously, so an urgent send fired
// right before a clear-session token clear still has valid credentials.
let serverIdGetter: () => string | undefined = () => undefined;
let principalIdGetter: () => string | undefined = () => undefined;

export function setAuthTraceServerIdGetter(getter: () => string | undefined): void {
  serverIdGetter = getter;
}

export function setAuthTracePrincipalIdGetter(getter: () => string | undefined): void {
  principalIdGetter = getter;
}

// Test-only injection: a unit test can override the fetch implementation used
// by both transports (scheduled + urgent) so a stalled-fetch fixture can stand
// in for an in-flight scheduled flush while the urgent path is exercised. Prod
// callsites neither know about nor use this — `setAuthTraceFetchForTest(null)`
// (or `__resetAuthTraceForTest()`) restores the global `fetch`.
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
let injectedFetch: FetchLike | null = null;

export function setAuthTraceFetchForTest(fetchImpl: FetchLike | null): void {
  injectedFetch = fetchImpl;
}

function getFetch(): FetchLike {
  return injectedFetch ?? (globalThis.fetch as FetchLike);
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushAuthTraces();
  }, retryableFailureStreak > 0
    ? RETRY_DELAYS_MS[Math.min(retryableFailureStreak, RETRY_DELAYS_MS.length) - 1]
    : FLUSH_DELAY_MS);
}

/** Whether a queued record may go out under this server + principal (unbound boot records bind once). */
function sendableUnder(entry: QueuedWebTraceRecord, serverId: string, principalId: string): boolean {
  return (entry.serverId === null || entry.serverId === serverId)
    && (entry.principalId === principalId || (entry.principalId === null && entry.canBindPrincipal));
}

function recordTimeMs(record: WebTraceRecord | WebEventRecord): number {
  return Date.parse(record.type === "event" ? record.time : record.end_time);
}

/** A send with no response or a 5xx: the batch goes back to the front of the queue, bounded. */
function requeueAfterRetryableFailure(batch: QueuedWebTraceRecord[], serverId: string, principalId: string): void {
  const now = Date.now();
  const failed = batch.map((entry) => ({ ...entry, firstRetryableFailureAtMs: entry.firstRetryableFailureAtMs ?? now }));
  const kept = failed.filter((entry) => now - entry.firstRetryableFailureAtMs < RETRY_GIVE_UP_MS);
  const agedOut = failed.filter((entry) => now - entry.firstRetryableFailureAtMs >= RETRY_GIVE_UP_MS);
  recordTraceDrops(serverId, principalId, "aged_out", agedOut.map((entry) => recordTimeMs(entry.record)), now);
  queue = [...kept, ...queue];
  if (queue.length > MAX_RETRY_QUEUE_RECORDS) {
    const overCap = queue.slice(0, queue.length - MAX_RETRY_QUEUE_RECORDS);
    queue = queue.slice(overCap.length);
    // Records of another server/principal are dropped by the next flush anyway: not counted.
    const ownOverCap = overCap.filter((entry) => sendableUnder(entry, serverId, principalId));
    recordTraceDrops(serverId, principalId, "queue_cap", ownOverCap.map((entry) => recordTimeMs(entry.record)), now);
  }
  retryableFailureStreak += 1;
  // A timer set by an enqueue during this send used the shorter delay; the
  // finally block reschedules with the new one.
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("online", () => {
    try {
      if (!ENABLED || queue.length === 0 || retryableFailureStreak === 0) return;
      retryableFailureStreak = 0;
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      void flushAuthTraces();
    } catch {
      // Swallow: tracing failure must never affect the page.
    }
  });
}

/**
 * Flush queued auth-trace records to the receiver. Fully failure-isolated:
 * any error is swallowed. No response or a 5xx requeues the batch (bounded
 * backoff, #triage:#563); anything else drops it. Never throws, never touches
 * auth state.
 */
export async function flushAuthTraces(): Promise<void> {
  // Single flight. This check must stay OUTSIDE try/finally: a call that bails
  // here must not run the finally below, which would clear the flag owned by
  // the flush in progress and let the next call start a parallel flush (one
  // extra scope-attestation + web-traces pair per call, 9-10 per burst).
  if (flushing) return;
  let batch: QueuedWebTraceRecord[] = [];
  // Set while a fetch is in flight: an exception then means no response came.
  let awaitingResponse = false;
  let sendingAs: { serverId: string; principalId: string } | null = null; // for the catch below
  try {
    if (!ENABLED || queue.length === 0) return;
    if (!privacyAllowsSend()) return; // RAFT_PRIVACY_MODE: held (the answer flushes or drops it)

    // Capture auth context SYNCHRONOUSLY, before any await. Tokens are never
    // retained in the queue: every attempt reads only the current credential.
    const serverId = serverIdGetter();
    const principalId = principalIdGetter();
    const token = localStorage.getItem("slock_access_token");
    if (!serverId || !principalId || !token) {
      // Boot can emit before the active server/token is hydrated. Preserve the
      // batch for a bounded number of eligibility-only attempts, then drop it.
      // This closes the pre-attestation source hole without an infinite retry.
      queue = queue
        .map((entry) => ({ ...entry, eligibilityAttempts: entry.eligibilityAttempts + 1 }))
        .filter((entry) => entry.eligibilityAttempts < MAX_ELIGIBILITY_ATTEMPTS);
      return;
    }

    // A record captured under server A must never be attested/sent under B.
    // Unbound boot records bind once to the first eligible active server.
    queue = queue
      .filter((entry) => sendableUnder(entry, serverId, principalId))
      .map((entry) => ({
        ...entry,
        serverId: entry.serverId ?? serverId,
        principalId: entry.principalId ?? principalId,
        canBindPrincipal: false,
      }));
    if (queue.length === 0) return;

    flushing = true;
    sendingAs = { serverId, principalId };
    batch = queue.slice(0, MAX_BATCH_RECORDS);
    queue = queue.slice(batch.length);
    const records: WebTraceRecord[] = [];
    const events: WebEventRecord[] = [];
    for (const entry of batch) {
      if (entry.record.type === "event") events.push(entry.record);
      else records.push(entry.record);
    }

    // Raw fetch (NOT the axios `api` client): a 401 here must just drop the
    // batch, never trigger the refresh/logout response interceptor. This
    // scheduled path deliberately avoids `keepalive`; Safari has a small global
    // keepalive buffer, and repeated best-effort trace failures can otherwise
    // spam the console with "Reached maximum amount of queued data" errors.
    // Navigation-critical records use the urgent path below.
    const fetchImpl = getFetch();
    let attestation = reusableAttestation(serverId, principalId);
    if (!attestation) {
      cachedAttestation = null;
      awaitingResponse = true;
      const attestationResponse = await fetchImpl(`${API_BASE}/servers/${serverId}/scope-attestation`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "X-Server-Id": serverId,
        },
        body: JSON.stringify({ scope: WEB_TRACE_SCOPE }),
      });
      awaitingResponse = false;
      if (attestationResponse.status >= 500) {
        requeueAfterRetryableFailure(batch, serverId, principalId);
        return;
      }
      retryableFailureStreak = 0; // a non-5xx response: the network is back
      if (!attestationResponse.ok) return; // 4xx/5xx -> drop, no refresh/logout
      const data = (await attestationResponse.json()) as { attestation?: string; expiresAt?: string };
      if (!data?.attestation) return;
      attestation = data.attestation;
      const expiresAtMs = data.expiresAt ? Date.parse(data.expiresAt) : Number.NaN;
      // Only cache when the server says how long it is valid.
      if (Number.isFinite(expiresAtMs)) {
        cachedAttestation = { serverId, principalId, attestation, expiresAtMs };
      }
    }

    // Records given up earlier ride along, rebuilt from the counts on every
    // send (never queued); only an accepted send clears what it reported.
    const drops = takeTraceDropSnapshot(serverId, principalId);
    for (const attrs of traceDropEventAttrs(drops)) events.push(buildWebEventRecord("slock.client_trace.dropped", attrs));
    // Serialize before marking the send in flight: a record that cannot be
    // serialized is dropped, not retried for 30 minutes as if offline.
    const traceBody = JSON.stringify({
      attestation,
      records,
      ...(events.length > 0 ? { events } : {}),
    });
    awaitingResponse = true;
    const traceResponse = await fetchImpl(`${TRACE_URL}/api/web-traces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: traceBody,
    });
    awaitingResponse = false;
    if (traceResponse && traceResponse.status >= 500) {
      requeueAfterRetryableFailure(batch, serverId, principalId);
      return;
    }
    retryableFailureStreak = 0;
    if (traceResponse?.ok) commitTraceDropSnapshot(drops);
    // A rejected attestation (e.g. secret rotation) must not be reused.
    if (traceResponse && (traceResponse.status === 401 || traceResponse.status === 403)) {
      cachedAttestation = null;
    }
  } catch {
    // Swallow: tracing failure must never affect auth state.
    if (awaitingResponse && batch.length > 0 && sendingAs) requeueAfterRetryableFailure(batch, sendingAs.serverId, sendingAs.principalId);
  } finally {
    flushing = false;
    // If more accumulated while flushing, schedule another pass.
    if (ENABLED && queue.length > 0 && privacyAllowsSend()) scheduleFlush();
  }
}

/**
 * Urgent self-contained send path. Used by `emitAuthTraceAndFlush` for
 * release-gate-critical traces that cannot wait for the scheduled batch:
 * terminal logout verdicts and `slock.auth.session_cleared` events. This path:
 *
 *   - Carries its own credentials (snapshotted at emit-time in the caller)
 *     instead of reading them at send-time. The scheduled flush could be
 *     mid-fetch when we fire (`flushing === true`); without this independence,
 *     `flushAuthTraces` would short-circuit at the `flushing` guard before
 *     reaching its sync-capture and the urgent batch would silently lose its
 *     credentials.
 *   - Does NOT touch `queue` or `flushing`. The scheduled batch path is
 *     untouched and continues to run on its own cadence.
 *   - Drops on any failure (attestation 4xx/5xx, network error, malformed
 *     response) without throwing or mutating any auth state. keepalive so the
 *     request survives the navigation/page-unload that typically follows a
 *     logout redirect.
 *
 * Never throws, never awaited by the caller. Receiver-disabled (`!ENABLED`) or
 * missing-credential cases are filtered at the `emitAuthTraceAndFlush` caller
 * so we never reach this function without a serverId+token.
 */
async function sendUrgentAuthTraceBatch(
  event: WebEventRecord,
  serverId: string,
  token: string,
  principalId?: string,
): Promise<void> {
  try {
    const fetchImpl = getFetch();
    // Web events (the crash page): a still-valid scheduled-path attestation of
    // the same server + principal makes this one request; rejected -> two-step.
    const cached = principalId ? reusableAttestation(serverId, principalId) : null;
    if (cached) {
      const res = await fetchImpl(`${TRACE_URL}/api/web-traces`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attestation: cached, records: [], events: [event] }), keepalive: true });
      if (res.status !== 401 && res.status !== 403) return;
      cachedAttestation = null;
    }
    const attestationResponse = await fetchImpl(`${API_BASE}/servers/${serverId}/scope-attestation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Server-Id": serverId,
      },
      body: JSON.stringify({ scope: WEB_TRACE_SCOPE }),
      keepalive: true,
    });
    if (!attestationResponse.ok) return;
    const data = (await attestationResponse.json()) as { attestation?: string };
    if (!data?.attestation) return;

    // The worker accepts an empty `records` array when `events` is present.
    await fetchImpl(`${TRACE_URL}/api/web-traces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attestation: data.attestation, records: [], events: [event] }),
      keepalive: true,
    });
  } catch {
    // Swallow: urgent tracing failure must never affect auth state.
  }
}

interface CapturedUrgentAuthTrace {
  record: WebEventRecord;
  serverId: string;
  token: string;
  principalId?: string; // set for web events only: auth events skip the cached attestation (always two-step)
}

// RAFT_PRIVACY_MODE (webTelemetryPrivacyHold.ts): up to 20 urgent sends wait for the answer, which also flushes or drops the queue.
const urgentHold = createPrivacyHold(20, (c: CapturedUrgentAuthTrace) => sendUrgentAuthTraceBatch(c.record, c.serverId, c.token, c.principalId),
  (on) => { if (on) queue = []; else if (ENABLED && queue.length > 0) void flushAuthTraces(); });

function captureUrgentWebEvent(
  name: WebEventName,
  attrs: Record<string, unknown>, options: EmitWebEventOptions,
): CapturedUrgentAuthTrace | null {
  if (!ENABLED || !privacyAllowsQueue(0)) return null;
  const serverId = serverIdGetter();
  const token = localStorage.getItem("slock_access_token");
  if (!serverId || !token) return null;
  return { record: buildWebEventRecord(name, attrs, options), serverId, token, principalId: principalIdGetter() };
}

function captureUrgentAuthTrace(
  name: AuthTraceEventName,
  attrs: AuthTraceAttrs,
  options: EmitWebEventOptions,
): CapturedUrgentAuthTrace | null {
  if (!ENABLED || !privacyAllowsQueue(0)) return null;

  // Capture credentials SYNCHRONOUSLY, before constructing/sending. Caller
  // may removeItem(token) immediately after this capture; only values read
  // before that point can be relied on.
  const serverId = serverIdGetter();
  const token = localStorage.getItem("slock_access_token");
  if (!serverId || !token) return null; // true drop, no enqueue, no retry

  let recordAttrs = attrs;
  if (name === "slock.auth.verdict" && attrs.authVerdict === "logout") {
    lastTerminalAuthVerdictAttrs = { ...attrs };
    lastTerminalAuthVerdictAt = Date.now();
  } else if (
    name === "slock.auth.session_cleared"
    && attrs.logoutTrigger === "terminal_verdict"
    && lastTerminalAuthVerdictAttrs
    && Date.now() - lastTerminalAuthVerdictAt <= TERMINAL_VERDICT_MIRROR_TTL_MS
  ) {
    recordAttrs = { ...lastTerminalAuthVerdictAttrs, ...attrs };
    lastTerminalAuthVerdictAttrs = null;
    lastTerminalAuthVerdictAt = 0;
  }

  return {
    record: buildWebEventRecord(name, recordAttrs as Record<string, unknown>, options),
    serverId,
    token,
  };
}

/**
 * Emit an auth trace event. Fire-and-forget: enqueues an event record and
 * schedules a batched flush. Pass the ids of a running auth span (for example
 * `slock.auth.load_user`) so the event is attached to it. No-op when the
 * receiver env is unset. Never throws.
 */
export function emitAuthTrace(
  name: AuthTraceEventName,
  attrs: AuthTraceAttrs = {},
  options: EmitWebEventOptions = {},
): void {
  emitWebEvent(name, attrs as Record<string, unknown>, options);
}

/**
 * Emit a point in time web event. Use this for facts that have no real
 * duration instead of a span with equal start and end times. Pass traceId and
 * spanId to attach the event to a running span. Fire and forget, never throws.
 */
export function emitWebEvent(
  name: WebEventName,
  attrs: Record<string, unknown> = {},
  options: EmitWebEventOptions = {},
): void {
  try {
    enqueueWebRecord(buildWebEventRecord(name, attrs, options));
  } catch {
    // Swallow: emitting a trace must never affect auth control flow.
  }
}

/** Whether `emitWebEvent` would queue a record now (receiver set, privacy mode allows): lets samplers skip measuring. */
export const webTraceCanQueue = (): boolean => ENABLED && privacyAllowsQueue(queue.length);

/** Enqueue an already-completed web span while preserving its trace context. */
export function emitWebTraceRecord(record: WebTraceRecord): void {
  enqueueWebRecord(record);
}

function sanitizeWebRecord<T extends WebTraceRecord | WebEventRecord>(record: T): T {
  const attrs = sanitizeTraceContentSafetyAttrs(record.attrs);
  if (attrs === record.attrs) return record;
  if (attrs === undefined) {
    const { attrs: _dropped, ...rest } = record;
    return rest as T;
  }
  return { ...record, attrs };
}

function enqueueWebRecord(record: WebTraceRecord | WebEventRecord): void {
  try {
    if (!ENABLED || !privacyAllowsQueue(queue.length)) return;
    const safeRecord = sanitizeWebRecord(record);
    queue.push({
      record: safeRecord,
      serverId: serverIdGetter() ?? null,
      principalId: principalIdGetter() ?? null,
      canBindPrincipal: safeRecord.name === "slock.auth.boot_init",
      eligibilityAttempts: 0,
      firstRetryableFailureAtMs: null,
    });
    // A full batch goes at once, but not while backing off: a requeued backlog
    // would otherwise send on every new record while the page is offline.
    if (queue.length >= MAX_BATCH_RECORDS && retryableFailureStreak === 0) {
      void flushAuthTraces();
      return;
    }
    scheduleFlush();
  } catch {
    // Swallow: emitting a trace must never affect auth control flow.
  }
}

/**
 * Emit an auth trace event and send it IMMEDIATELY via the independent urgent
 * path (fire-and-forget). Use this for release-gate-critical events: terminal
 * logout verdicts and clear-session events. A deferred batch flush can lose
 * these because the caller removes the access token synchronously right after a
 * terminal decision.
 *
 * Why independent of `queue`/`flushing` (review #2503 cross msg=d7fccfa7):
 * if a scheduled flush is mid-fetch (`flushing === true`), routing the urgent
 * event through `flushAuthTraces` would short-circuit at the `flushing` guard
 * *before* reaching the sync token capture, then the caller would delete the
 * token before the urgent flush ever ran. Instead this function:
 *
 *   1. Snapshots token + serverId SYNCHRONOUSLY (well before any caller
 *      `removeItem`).
 *   2. Builds the record SYNCHRONOUSLY.
 *   3. Fires `sendUrgentAuthTraceBatch` with the captured credentials —
 *      bypassing `queue` and `flushing` entirely.
 *
 * Missing-credential urgents (no serverId or no token at emit-time) are a
 * TRUE drop: not enqueued, not retried. There is no later state in which a
 * just-cleared session magically regrows a valid token, and queueing it would
 * just feed the scheduled-flush retry loop. Per contract: fire-and-forget +
 * never become a logout cause.
 *
 * Never awaited, never throws, never blocks auth control flow.
 */
export function emitAuthTraceAndFlush(
  name: AuthTraceEventName,
  attrs: AuthTraceAttrs = {},
  options: EmitWebEventOptions = {},
): void {
  try {
    const captured = captureUrgentAuthTrace(name, attrs, options);
    if (!captured) return;
    void urgentHold.send(captured);
  } catch {
    // Swallow: emitting a trace must never affect auth control flow.
  }
}

/**
 * Emit an auth trace event through the urgent path and give the caller a
 * bounded wait for the two-hop send to issue the real `/api/web-traces` POST.
 *
 * This is intentionally NOT the general auth-trace API. Use it only at
 * terminal clear-session sinks that are about to unload/navigate the page. The
 * generic `emitAuthTraceAndFlush` contract stays fire-and-forget so trace
 * timing cannot taint ordinary auth control flow.
 */
export async function emitAuthTraceAndFlushBeforeUnload(
  name: AuthTraceEventName,
  attrs: AuthTraceAttrs = {},
  opts: { timeoutMs?: number } = {},
): Promise<void> {
  try {
    const captured = captureUrgentAuthTrace(name, attrs, {});
    if (!captured) return;
    await waitForUrgentTraceSend(
      urgentHold.send(captured),
      opts.timeoutMs ?? 500,
    );
  } catch {
    // Swallow: before-unload tracing failure must never change logout.
  }
}

/** Urgent non-auth event (keepalive, never queued), before a likely navigation; signed out: dropped. */
export async function emitWebEventAndFlushBeforeUnload(
  name: Exclude<WebEventName, AuthTraceEventName>,
  attrs: Record<string, unknown> = {},
  opts: { timeoutMs?: number } & EmitWebEventOptions = {},
): Promise<void> {
  try {
    const captured = captureUrgentWebEvent(name, attrs, opts);
    if (!captured) return;
    await waitForUrgentTraceSend(
      urgentHold.send(captured),
      opts.timeoutMs ?? 500,
    );
  } catch {
    // Swallow: before-unload tracing failure must never change recovery.
  }
}

/**
 * Test-only: reset module queue/timer/injection state. Optionally override the
 * trace URL so tests can deterministically exercise the transport (under
 * node:test the env-derived `TRACE_URL` is empty, which makes everything
 * no-op). Passing `traceUrl: null` (or omitting) restores the env-derived URL
 * + ENABLED state.
 */
export function __resetAuthTraceForTest(opts: { traceUrl?: string | null } = {}): void {
  queue = [];
  resetTraceDropCounts();
  cachedAttestation = null;
  retryableFailureStreak = 0;
  lastTerminalAuthVerdictAttrs = null;
  lastTerminalAuthVerdictAt = 0;
  flushing = false;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  injectedFetch = null;
  if (opts.traceUrl === undefined || opts.traceUrl === null) {
    TRACE_URL = TRACE_URL_FROM_ENV;
    ENABLED = Boolean(TRACE_URL);
  } else {
    TRACE_URL = opts.traceUrl.replace(/\/+$/, "");
    ENABLED = Boolean(TRACE_URL);
  }
}
