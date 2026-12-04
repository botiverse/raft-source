// #132 PR 3 — "Report issue" can attach a Computer diagnostics bundle (the
// zip `api.exportDiagnostics()` builds, #16555) instead of only the runner log
// tail. Contract between web, server and daemon:
//
//   web → server   `diagnosticsBundleRange`: a closed preset, never a time or a
//                  path. The server turns it into a window.
//   server → daemon `diagnosticsBundle: { scope, from, to }` on
//                  `agent:diagnostic:feedback_transcript`. Exactly these three
//                  fields: `scope` is a closed enum, `from`/`to` are ISO-8601
//                  UTC instants. The server never sends a file name, a
//                  directory (no `--desktop-logs`) or a server id: the daemon
//                  collects runner logs only for the server the request came
//                  from (`servers/<thatServerId>/`) and rejects anything else
//                  (Tenny, #132 a5eb3049 point 6, c1361d22).
//   daemon → server the zip goes up as its own attachment kind through the
//                  existing signed direct upload, capped at
//                  FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES; the final
//                  outcome comes once in
//                  `agent:diagnostic:feedback_diagnostics_bundle_result`
//                  (and on `agent:diagnostic:feedback_transcript_result` only
//                  if it had already finished then).
//
// Only the machine OWNER may ask for the bundle: it is machine-wide (service
// log, installer records) and the machine may serve other servers. A member
// with editMachines who is not the owner keeps today's runner.log tail
// (`includeMachineLogTail`) and nothing more. The server enforces this; the
// daemon additionally refuses a second request while one is being packed and
// more than FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR per machine per hour.
//
// Everything here is additive: older daemons ignore `diagnosticsBundle` and
// never advertise DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE, so the server
// falls back to the runner.log tail for them.

/** Daemon capability: understands `diagnosticsBundle` on feedback_transcript. */
export const DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE = "feedback-diagnostics-bundle:v1";

/**
 * What the daemon collects. Closed set.
 *   full_bundle  the #16555 whitelist (service log, installer and upgrade
 *                records, state files, doctor) plus the runner logs of the
 *                requesting server only.
 */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_SCOPES = ["full_bundle"] as const;
export type FeedbackDiagnosticsBundleScope = (typeof FEEDBACK_DIAGNOSTICS_BUNDLE_SCOPES)[number];

export function isFeedbackDiagnosticsBundleScope(value: unknown): value is FeedbackDiagnosticsBundleScope {
  return typeof value === "string" && (FEEDBACK_DIAGNOSTICS_BUNDLE_SCOPES as readonly string[]).includes(value);
}

/** Server → daemon request. No other field is allowed. */
export interface FeedbackDiagnosticsBundleRequest {
  scope: FeedbackDiagnosticsBundleScope;
  /** ISO-8601 UTC instant, inclusive. */
  from: string;
  /** ISO-8601 UTC instant, exclusive; after `from`. */
  to: string;
}

/** Longest window the server will ask for (the Computer keeps 14 days of archives). */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * Strict parser (daemon side, and server before sending). Rejects unknown
 * fields, a scope outside the enum, non-UTC or unparseable instants, an empty
 * or reversed window and a window over the maximum. Returns a fresh object
 * built from the three fields only.
 */
export function parseFeedbackDiagnosticsBundleRequest(raw: unknown): FeedbackDiagnosticsBundleRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("diagnosticsBundle must be a JSON object");
  const v = raw as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    if (key !== "scope" && key !== "from" && key !== "to") throw new Error("diagnosticsBundle has an unknown field");
  }
  if (!isFeedbackDiagnosticsBundleScope(v.scope)) throw new Error("diagnosticsBundle.scope is not in the closed set");
  const instant = (x: unknown, name: string): string => {
    if (typeof x !== "string" || !ISO_UTC_RE.test(x)) throw new Error(`diagnosticsBundle.${name} must be an ISO-8601 UTC instant`);
    const ms = Date.parse(x);
    if (!Number.isFinite(ms)) throw new Error(`diagnosticsBundle.${name} is not a valid instant`);
    return new Date(ms).toISOString();
  };
  const from = instant(v.from, "from");
  const to = instant(v.to, "to");
  const span = Date.parse(to) - Date.parse(from);
  if (span <= 0) throw new Error("diagnosticsBundle.to must be after from");
  if (span > FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_WINDOW_MS) throw new Error("diagnosticsBundle window exceeds the maximum");
  return { scope: v.scope, from, to };
}

/**
 * Web → server range presets for the Report issue dialog (#132 plan §7).
 *   report_window  the report's own time window (default)
 *   last_24h / last_7d  ending at the report time
 */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_RANGES = ["report_window", "last_24h", "last_7d"] as const;
export type FeedbackDiagnosticsBundleRange = (typeof FEEDBACK_DIAGNOSTICS_BUNDLE_RANGES)[number];

export function isFeedbackDiagnosticsBundleRange(value: unknown): value is FeedbackDiagnosticsBundleRange {
  return typeof value === "string" && (FEEDBACK_DIAGNOSTICS_BUNDLE_RANGES as readonly string[]).includes(value);
}

/**
 * Attachment kind the bundle is signed and stored as (in
 * FEEDBACK_ATTACHMENT_KINDS since the server's own signing branch, with its
 * object key, content type and size cap, landed with it).
 */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND = "computer_diagnostics_bundle";

/** Object-store prefix the server files the zip under (outside trace-bundles/). */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_OBJECT_KEY_PREFIX = "feedback-diagnostics-bundles/";

/** Zip content type the server signs for. */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_CONTENT_TYPE = "application/zip";

/** Compressed zip cap; equals the Computer's DIAGNOSTICS_BUNDLE_MAX_ZIP_BYTES and the Hands attachment limit. */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_BYTES = 10 * 1024 * 1024;
/** Upper bound the server signs a direct upload for (no re-compression, so no slack is needed). */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES = FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_BYTES;

/** Per-machine rate limit, enforced by both server and daemon. */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR = 3;

/**
 * Outcome reported beside the transcript result. Additive; absent from older
 * daemons. Never decides the transcript result.
 *   uploaded      stored as FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND
 *   busy          another bundle for this machine was still being packed
 *   rate_limited  over FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR
 *   rejected      the request failed parseFeedbackDiagnosticsBundleRequest
 *   unsupported   the server/worker did not accept the attachment kind
 *   failed        packing, signing or upload failed (see `error`)
 *   timeout       did not finish within the bounded wait
 */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_STATUSES = ["uploaded", "busy", "rate_limited", "rejected", "unsupported", "failed", "timeout"] as const;
export type FeedbackDiagnosticsBundleStatus = (typeof FEEDBACK_DIAGNOSTICS_BUNDLE_STATUSES)[number];

export interface FeedbackDiagnosticsBundleOutcome {
  status: FeedbackDiagnosticsBundleStatus;
  traceBundleId?: string;
  /** Compressed zip bytes uploaded. */
  bytes?: number;
  /** The zip was cut to fit the cap (oldest archives dropped; listed in its manifest). */
  truncated?: boolean;
  error?: string;
}

/** "report_window" reaches this far back from the report instant (the Computer's own tail uses 15 minutes; the bundle is cheap to widen). */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_REPORT_WINDOW_MS = 60 * 60 * 1000;

const RANGE_MS: Readonly<Record<FeedbackDiagnosticsBundleRange, number>> = {
  report_window: FEEDBACK_DIAGNOSTICS_BUNDLE_REPORT_WINDOW_MS,
  last_24h: 24 * 60 * 60 * 1000,
  last_7d: 7 * 24 * 60 * 60 * 1000,
};

/**
 * The server's only way to turn a web preset into the daemon request: a window
 * ending one minute after the report instant (clock skew between the browser
 * and the Computer) and reaching the preset's length back.
 */
export function feedbackDiagnosticsBundleRequestFor(range: FeedbackDiagnosticsBundleRange, reportGeneratedAt: string): FeedbackDiagnosticsBundleRequest {
  const at = Date.parse(reportGeneratedAt);
  if (!Number.isFinite(at)) throw new Error("reportGeneratedAt is not a valid instant");
  return parseFeedbackDiagnosticsBundleRequest({
    scope: "full_bundle",
    from: new Date(at - RANGE_MS[range]).toISOString(),
    to: new Date(at + 60_000).toISOString(),
  });
}

/**
 * Server-side reader for the daemon's outcome (untrusted: the socket layer only
 * JSON.parses). Returns a fresh object of known fields, or null when absent or
 * malformed; never throws.
 */
export function readFeedbackDiagnosticsBundleOutcome(raw: unknown): FeedbackDiagnosticsBundleOutcome | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.status !== "string" || !(FEEDBACK_DIAGNOSTICS_BUNDLE_STATUSES as readonly string[]).includes(v.status)) return null;
  const out: FeedbackDiagnosticsBundleOutcome = { status: v.status as FeedbackDiagnosticsBundleStatus };
  if (typeof v.traceBundleId === "string" && v.traceBundleId.length > 0 && v.traceBundleId.length <= 128) out.traceBundleId = v.traceBundleId;
  if (typeof v.bytes === "number" && Number.isSafeInteger(v.bytes) && v.bytes >= 0 && v.bytes <= FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES) out.bytes = v.bytes;
  if (typeof v.truncated === "boolean") out.truncated = v.truncated;
  if (typeof v.error === "string" && v.error.length > 0) out.error = v.error.slice(0, 500);
  return out;
}
