import {
  BasicTracer,
  formatTraceparent,
  parseTraceparent,
} from "@botiverse/raft-shared";
import type {
  ActiveSpan,
  CompletedTraceSpan,
  TraceContext,
  TraceSink,
  TraceStatus,
} from "@botiverse/raft-shared";
import { webTraceSink } from "../observability/webSpanSink";
import { apiRouteTemplate } from "../observability/apiRouteTemplate";
import { absoluteRequestUrl, contentLengthOf, edgePopOf, performanceNow, performanceTimeOf, requestTiming, watchResourceTiming } from "../observability/resourceTiming";
import { finishViewSwitchRequest, noteViewSwitchRequest } from "../observability/viewSwitchSpan";
import type { ViewSwitchRequest } from "../observability/viewSwitchSpan";
import { isBootTimingActive } from "../boot/bootTiming";
import { bootHttpLaunchAttrs } from "../boot/desktopLaunchTelemetry";
import type { BootRefreshHandle } from "../boot/bootRefresh";

/**
 * A boot read Raft Desktop's main process sent on (apps/desktop
 * src/main/bootReadProxy.ts): the page has no Resource Timing for it (app://),
 * so its span carries `boot_via` and main's own numbers from this header
 * instead of segments: how long the API took to answer main, and where main's
 * warm connection was.
 */
export type WebHttpBootVia = "desktop_main" | "direct" | "direct_fallback";
// With the proxy on, every boot read says how it went, so "on but not proxied" never looks like "off":
// desktop_main = main sent it; direct = the boot script sent it itself (the proxy did not name this
// build's API); direct_fallback = main's answer was not used (refused, 401/5xx, failed) and the app
// asked the network again. Only desktop_main has no Resource Timing of its own.
const BOOT_PROXY_TIMING = /^upstream_ms=(\d{1,6});warm=(none|pending|settled|failed)$/;

function bootProxyAttrs(headers: unknown): Record<string, string | number> {
  try {
    if (!headers || typeof headers !== "object") return {};
    const getter = (headers as { get?: unknown }).get;
    const raw = typeof getter === "function"
      ? getter.call(headers, "x-raft-boot-proxy")
      : (headers as Record<string, unknown>)["x-raft-boot-proxy"];
    const match = typeof raw === "string" ? BOOT_PROXY_TIMING.exec(raw) : null;
    return match ? { proxy_upstream_ms: Number(match[1]), proxy_warm: match[2]! } : {};
  } catch {
    return {};
  }
}

/** How far before the converted send time a boot script's entry may start (wall vs monotonic clock). */
const BOOT_SENT_AT_SLACK_MS = 1_000;

export type WebHttpStatusBucket = "2xx" | "3xx" | "4xx" | "5xx" | "network_error" | "other";

export interface WebHttpClientSpan {
  readonly traceparent: string;
  /** A boot read with Raft Desktop's main-process proxy on: how it went (WebHttpBootVia). */
  bootVia?: WebHttpBootVia;
  /** The request as counted by the view switch in flight (observability/viewSwitchSpan.ts), if it is one of its requests. */
  viewSwitch?: ViewSwitchRequest | null;
  end(input: WebHttpClientTerminalInput): void;
}

export interface WebHttpTraceRequestConfig {
  method?: string;
  url?: string;
  baseURL?: string;
  headers: Record<string, unknown>;
}

export interface WebHttpClientTerminalInput {
  statusCode?: number;
  cancelled?: boolean;
  requestUrl?: string;
  responseData?: unknown;
  responseHeaders?: unknown;
  /** What the request failed with (an Axios error, or what `fetch` threw); read only for `error_code` when no response came. */
  failure?: unknown;
}

/** `error_code` of a request that got no HTTP response: the Axios error code, from a closed set. */
export type WebHttpNetworkErrorCode =
  | "ERR_NETWORK"
  | "ECONNABORTED"
  | "ETIMEDOUT"
  | "ERR_CANCELED"
  | "ERR_FR_TOO_MANY_REDIRECTS"
  | "ERR_INVALID_URL"
  | "other";

const NETWORK_ERROR_CODES = new Set<string>([
  "ERR_NETWORK",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ERR_CANCELED",
  "ERR_FR_TOO_MANY_REDIRECTS",
  "ERR_INVALID_URL",
]);

/**
 * The bounded code of a failure that got no HTTP response. An Axios error's
 * `code` when it is in the closed set; what `fetch` throws is read by its kind
 * (`AbortError` -> ERR_CANCELED, `TimeoutError` -> ETIMEDOUT, a `TypeError` ->
 * ERR_NETWORK). Anything else is `other`. The error's message is never read.
 */
export function webHttpNetworkErrorCode(failure: unknown): WebHttpNetworkErrorCode {
  try {
    if (!failure || typeof failure !== "object") return "other";
    const code = (failure as { code?: unknown }).code;
    if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) return code as WebHttpNetworkErrorCode;
    const name = (failure as { name?: unknown }).name;
    if (name === "AbortError") return "ERR_CANCELED";
    if (name === "TimeoutError") return "ETIMEDOUT";
    if (failure instanceof TypeError) return "ERR_NETWORK";
    return "other";
  } catch {
    return "other";
  }
}

const FORWARD_STABLE_CODES = new Set([
  "authority_changed",
  "channel_archived",
  "cross_server_source",
  "cross_source_bundle",
  "destination_unavailable",
  "forwarded_source_not_supported",
  "idempotency_conflict",
  "request_conflict",
  "source_attachment_changed",
  "source_not_found",
  "unsupported_source",
  "unsupported_source_message",
]);

function responseCode(responseData: unknown): string | undefined {
  if (!responseData || typeof responseData !== "object") return undefined;
  const code = (responseData as { code?: unknown }).code;
  return typeof code === "string" && FORWARD_STABLE_CODES.has(code) ? code : undefined;
}

function forwardOutcomeHeader(responseHeaders: unknown): string | undefined {
  if (!responseHeaders || typeof responseHeaders !== "object") return undefined;
  const getter = (responseHeaders as { get?: unknown }).get;
  const value = typeof getter === "function"
    ? getter.call(responseHeaders, "x-raft-forward-outcome")
    : (responseHeaders as Record<string, unknown>)["x-raft-forward-outcome"];
  return typeof value === "string" && ["success", "idempotent_replay", "partial_failure", "all_failed"].includes(value)
    ? value
    : undefined;
}

/**
 * Add only closed, low-cardinality Forward diagnostics to the existing HTTP
 * client span. The exact URL, request body, request id, and product ids never
 * enter the trace payload.
 */
export function forwardHttpDiagnosticAttrs(input: WebHttpClientTerminalInput): Record<string, unknown> {
  if (input.requestUrl !== "/messages/forward") return {};
  const bucket = statusBucket(input.statusCode);
  const knownCode = responseCode(input.responseData);
  const outcomeHeader = forwardOutcomeHeader(input.responseHeaders);
  const stableCode = knownCode ?? outcomeHeader
    ?? (input.cancelled ? "request_cancelled"
      : input.statusCode === undefined ? "network_error"
        : input.statusCode === 401 ? "auth_required"
          : input.statusCode === 403 ? "permission_denied"
            : input.statusCode === 404 ? "not_found"
              : input.statusCode === 409 ? "conflict"
                : input.statusCode >= 500 ? "server_error"
                  : input.statusCode >= 400 ? "client_error"
                    : "ok");
  return {
    route_family: "message_forward",
    response_state: input.statusCode === undefined ? "not_received_unknown" : "received",
    stable_code: stableCode,
    forward_outcome: input.cancelled
      ? "cancelled"
      : input.statusCode === undefined
        ? "unknown"
        : input.statusCode >= 200 && input.statusCode < 300
          ? outcomeHeader ?? "success"
          : "error",
    forward_status_bucket: bucket,
  };
}

function statusBucket(statusCode: number | undefined): WebHttpStatusBucket {
  if (statusCode === undefined) return "network_error";
  if (statusCode >= 200 && statusCode < 300) return "2xx";
  if (statusCode >= 300 && statusCode < 400) return "3xx";
  if (statusCode >= 400 && statusCode < 500) return "4xx";
  if (statusCode >= 500 && statusCode < 600) return "5xx";
  return "other";
}

const defaultTraceSink: TraceSink = webTraceSink;
let currentSink: TraceSink = defaultTraceSink;
let tracer = new BasicTracer({ sink: currentSink });

/** Test-only sink seam for proving Web + Server trace correlation in one sink. */
export function __setWebHttpClientTraceSinkForTest(sink: TraceSink | null): void {
  currentSink = sink ?? defaultTraceSink;
  tracer = new BasicTracer({ sink: currentSink });
}

const httpClientSpans = new WeakMap<object, WebHttpClientSpan>();

// The polled reads whose background-tab share is measured (#12928): their
// span says whether the tab was visible when the request was sent. Joined to
// the server span by trace id, and to the tab by the default tabId attr.
const TAB_VISIBILITY_ROUTES = [
  /^\/integrations\/permission-updates$/,
  /^\/messages\/sync(?:\?|$)/,
  /^\/channels\/joint-invites$/,
  /^\/servers\/[^/?]+\/seat-join-blocks$/,
];

/** `tab.visibility` (document.visibilityState now) for those routes; nothing for any other. */
export function tabVisibilityAttrs(url: string | undefined): Record<string, string> {
  if (!url || !TAB_VISIBILITY_ROUTES.some((route) => route.test(url))) return {};
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  return { "tab.visibility": hidden ? "hidden" : "visible" };
}

/**
 * Start one real browser HTTP-client span. The span exists even without a
 * previously-active web span: the outgoing request itself is the operation,
 * so its context is safe to propagate and is never a detached/fabricated id.
 * It carries the route template (`http.route`, never the URL's ids or query),
 * and at its end the response size and the Resource Timing segments.
 */
export function startWebHttpClientSpan(
  method: string | undefined,
  url?: string,
  continued?: { parent: TraceContext; startTimeMs: number; via?: WebHttpBootVia },
  baseURL?: string,
): WebHttpClientSpan {
  const route = apiRouteTemplate(url);
  const span: ActiveSpan = tracer.startSpan("web.http.client", {
    surface: "web",
    kind: "client",
    ...(continued ? { parent: continued.parent, startTimeMs: continued.startTimeMs } : {}),
    attrs: {
      method: (method || "GET").toUpperCase(),
      "http.route": route,
      ...tabVisibilityAttrs(url),
      ...bootHttpLaunchAttrs(route, continued !== undefined || isBootTimingActive()),
    },
  });
  watchResourceTiming();
  const absoluteUrl = absoluteRequestUrl(baseURL, url);
  // A boot script's request went out before the app took it over (now): its Resource Timing entry starts
  // then. Its send time is a Date.now(), whose clock may drift from performance.now()'s; the slack
  // allows for that, and nothing else asked for this URL before the boot script did.
  const sentAt = continued ? performanceTimeOf(continued.startTimeMs) : performanceNow();
  const adoptedAt = continued ? performanceNow() : null;

  const handle: WebHttpClientSpan = {
    traceparent: formatTraceparent(span.context),
    ...(continued?.via ? { bootVia: continued.via } : {}),
    end(input) {
      const bucket = statusBucket(input.statusCode);
      const traceStatus: TraceStatus = input.cancelled
        ? "cancelled"
        : Number(input.statusCode) < 400
          ? "ok"
          : "error";
      // Proxied: there is no entry of its own, and one found under its URL would be another request's.
      const timing = input.statusCode === undefined || handle.bootVia === "desktop_main" ? null : requestTiming(absoluteUrl, sentAt, continued ? BOOT_SENT_AT_SLACK_MS : undefined);
      const bytes = timing?.bytes ?? contentLengthOf(input.responseHeaders);
      const adoptLag = adoptedAt !== null && timing ? Math.round(adoptedAt - timing.responseEnd) : null;
      const edgePop = edgePopOf(input.responseHeaders);
      finishViewSwitchRequest(handle.viewSwitch, { bytes, timing });
      span.end(traceStatus, {
        attrs: {
          outcome: input.cancelled ? "cancelled" : traceStatus === "ok" ? "success" : "error",
          status_bucket: bucket,
          status_code: input.statusCode,
          ...(bytes !== undefined ? { response_bytes: bytes } : {}),
          ...(edgePop !== undefined ? { edge_pop: edgePop } : {}),
          ...(input.statusCode === undefined && input.failure !== undefined
            ? { error_code: webHttpNetworkErrorCode(input.failure) }
            : {}),
          ...timing?.segments,
          ...(handle.bootVia ? { boot_via: handle.bootVia } : {}),
          ...(handle.bootVia === "desktop_main" ? bootProxyAttrs(input.responseHeaders) : {}),
          // Negative: the entry is not this request's (a later one to the same URL); say nothing.
          ...(adoptLag !== null && adoptLag >= 0 ? { adopt_lag_ms: adoptLag } : {}),
          ...forwardHttpDiagnosticAttrs(input),
        },
      });
    },
  };
  return handle;
}

/** Attach exactly one live span to one Axios request attempt. */
export function attachWebHttpClientTrace(config: WebHttpTraceRequestConfig): void {
  try {
    if (httpClientSpans.has(config)) return;
    const httpSpan = startWebHttpClientSpan(config.method, config.url, undefined, config.baseURL);
    httpSpan.viewSwitch = noteViewSwitchRequest(config.url, config.headers["X-Server-Id"]);
    config.headers.traceparent = httpSpan.traceparent;
    httpClientSpans.set(config, httpSpan);
  } catch {
    // HTTP tracing is diagnostic-only and must never block the real request.
  }
}

/** A boot read the proxy was on for went to the network after all: its span says how (boot_via). */
export function markWebHttpBootVia(config: WebHttpTraceRequestConfig, via: Exclude<WebHttpBootVia, "desktop_main">): void {
  const httpSpan = httpClientSpans.get(config);
  if (httpSpan) httpSpan.bootVia = via;
}

/**
 * The attempt is answered by a request the boot script sent earlier
 * (boot/bootPrefetch.ts): its span is replaced by one in that request's trace
 * (the server's span of it is in the same trace), started when it went out.
 * The span replaced was never ended, so it is never recorded.
 */
export function continueWebHttpClientTrace(config: WebHttpTraceRequestConfig, traceparent: string | undefined, sentAtMs: number, via?: WebHttpBootVia): void {
  try {
    const parent = parseTraceparent(traceparent);
    if (!parent) return;
    const httpSpan = startWebHttpClientSpan(config.method, config.url, { parent, startTimeMs: sentAtMs, ...(via ? { via } : {}) }, config.baseURL);
    httpSpan.viewSwitch = httpClientSpans.get(config)?.viewSwitch;
    config.headers.traceparent = traceparent;
    httpClientSpans.set(config, httpSpan);
  } catch {
    // Diagnostic only, as above.
  }
}

/** Finish and detach the span for one attempt before Axios may retry it. */
export function finishWebHttpClientTrace(
  config: object,
  input: Omit<WebHttpClientTerminalInput, "requestUrl">,
): void {
  const httpSpan = httpClientSpans.get(config);
  httpClientSpans.delete(config);
  try {
    httpSpan!.end({
      ...input,
      requestUrl: (config as { url?: string }).url,
    });
  } catch {
    // Trace completion/upload is failure-isolated from the response path.
  }
}

const observedBootRefreshHandles = new WeakSet<BootRefreshHandle>();

/**
 * Emits one `web.http.client` span for Raft Desktop's pre-bundle
 * `POST /auth/refresh` (`/app-boot-prefetch.js`, #16413) once it settles (or
 * immediately if it already finished before the bundle evaluated). Uses the
 * exact `traceparent` sent on the wire so the server span is its child, and
 * emits nothing when a sibling window rotated under the Web Lock without this
 * page sending a request. Failure-isolated and idempotent per handle.
 */
export function observePreBundleBootRefreshTrace(
  handle: BootRefreshHandle | null,
  baseURL?: string,
): void {
  try {
    if (!handle || observedBootRefreshHandles.has(handle)) return;
    observedBootRefreshHandles.add(handle);
    watchResourceTiming();
    const emit = () => {
      try {
        if (!handle.tp || typeof handle.t !== "number") return;
        const context = parseTraceparent(handle.tp);
        if (!context) return;
        const startTimeMs = handle.t;
        const endTimeMs = typeof handle.d === "number" && handle.d >= startTimeMs ? handle.d : Date.now();
        const statusCode = typeof handle.st === "number" ? handle.st : undefined;
        const cancelled = statusCode === undefined && webHttpNetworkErrorCode(handle.err) === "ERR_CANCELED";
        const bucket = statusBucket(statusCode);
        const traceStatus: TraceStatus = cancelled
          ? "cancelled"
          : statusCode !== undefined && statusCode < 400
            ? "ok"
            : "error";
        const absoluteUrl = absoluteRequestUrl(baseURL, "/auth/refresh");
        const sentAt = performanceTimeOf(startTimeMs);
        const timing = statusCode === undefined ? null : requestTiming(absoluteUrl, sentAt, BOOT_SENT_AT_SLACK_MS);
        const bytes = timing?.bytes ?? contentLengthOf(handle.h);
        const edgePop = edgePopOf(handle.h);
        const route = "/api/auth/refresh";
        const completed: CompletedTraceSpan = {
          context,
          name: "web.http.client",
          surface: "web",
          kind: "client",
          status: traceStatus,
          startTimeMs,
          endTimeMs,
          durationMs: Math.max(0, endTimeMs - startTimeMs),
          attrs: {
            method: "POST",
            "http.route": route,
            outcome: cancelled ? "cancelled" : traceStatus === "ok" ? "success" : "error",
            status_bucket: bucket,
            ...(statusCode !== undefined ? { status_code: statusCode } : {}),
            ...(bytes !== undefined ? { response_bytes: bytes } : {}),
            ...(edgePop !== undefined ? { edge_pop: edgePop } : {}),
            ...(statusCode === undefined && handle.err !== undefined
              ? { error_code: webHttpNetworkErrorCode(handle.err) }
              : {}),
            ...timing?.segments,
            ...bootHttpLaunchAttrs(route, true),
          },
          events: [],
        };
        currentSink.record(completed);
      } catch {
        // Diagnostic only.
      }
    };
    if (handle.done) emit();
    else void handle.p.finally(emit);
  } catch {
    // Diagnostic only.
  }
}
