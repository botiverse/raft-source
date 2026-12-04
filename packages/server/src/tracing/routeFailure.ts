// Route-failure error classification for server-side observability traces:
// a closed-set `error_subkind` (with its `error_kind` bucket) plus a bounded,
// sanitized `error_message`, so a 5xx hotspot can be pushed to a root-cause
// candidate without reading source. Design anchor #proj-daemon:40c26bd4
// (task #72/#73); contract owner: O11y contract / @Leiysky.
//   * `error_subkind` is a CLOSED SET; new values follow the §A.2 ratify-msg-id
//     flow. Classify only what the call site structurally knows; never derive a
//     subkind by string-matching a free-form error message.
//   * `unknown` is the outer catch-all ONLY: a climbing `unknown` rate is an
//     alerting signal that a real failure mode is unclassified.
import { sanitizeTraceContentSafetyAttrs } from "@botiverse/raft-shared";
import { addTraceEvent, errorClassOf } from "./semanticTrace";
import { errorDiagnosisAttrs } from "./queryTrace";

/**
 * Closed-set classification of why a server route handler failed:
 *  - `daemon_offline` — the server could not send to the daemon (WS not ready).
 *  - `daemon_timeout` — the server waited for a daemon response and timed out.
 *  - `unknown` — outer catch-all for anything the call site cannot
 *    structurally classify. NEVER guessed from a free-form message.
 */
export const ROUTE_FAILURE_SUBKINDS = [
  "daemon_offline",
  "daemon_timeout",
  "unknown",
] as const;

export type RouteFailureSubkind = (typeof ROUTE_FAILURE_SUBKINDS)[number];

export type RouteFailureKind =
  | "daemon_unavailable"
  | "server_exception";

/**
 * An error whose route-failure subkind is known at the throw site. The server
 * sets this for failures it structurally understands (e.g. a detect-request
 * timeout originates inside the orchestrator, so the orchestrator tags it).
 * Free-form daemon errors are NOT wrapped — they fall through to `unknown`.
 */
export class RouteFailureError extends Error {
  readonly subkind: RouteFailureSubkind;

  constructor(subkind: RouteFailureSubkind, message: string) {
    super(message);
    this.name = "RouteFailureError";
    // A dynamic value (a cross-replica rehydrate) can bypass the type; reject
    // anything outside the closed set at runtime too.
    if (!(ROUTE_FAILURE_SUBKINDS as readonly string[]).includes(subkind)) {
      throw new Error(`RouteFailureError: subkind "${subkind}" is not in the closed set`);
    }
    this.subkind = subkind;
  }
}

/**
 * Resolve the subkind for an arbitrary thrown value. Only structurally-known
 * sources (a `RouteFailureError`) produce a non-`unknown` value here; anything
 * else is `unknown` by design — we never sniff a free-form message string.
 */
export function resolveRouteFailureSubkind(err: unknown): RouteFailureSubkind {
  if (err instanceof RouteFailureError) {
    return err.subkind;
  }
  return "unknown";
}

export function resolveRouteFailureKind(subkind: RouteFailureSubkind): RouteFailureKind {
  switch (subkind) {
    case "daemon_offline":
    case "daemon_timeout":
      return "daemon_unavailable";
    case "unknown":
      return "server_exception";
  }
}

const MAX_ERROR_MESSAGE_LENGTH = 240;

/**
 * A libpq keyword-form DSN value for a secret-bearing key:
 *   password=hunter2 · passfile=/run/secrets/pgpass · sslkey=/etc/certs/client.key
 * The key name is left in place (it is diagnosis); only the value is removed.
 * A value may be quoted and contain spaces, so all three forms are matched here;
 * a bare \S+ would stop at the first space and leak the remainder. The caller's
 * later whitespace collapse only NORMALISES spacing -- it deletes nothing, so it
 * cannot stand in for this rule.
 */
const SPILLED_DSN_SECRET =
  /\b(pass(?:word|file)|sslkey|sslcert|sslrootcert|sslpassword|token|secret)\s*=\s*('(?:[^']|'')*'|"[^"]*"|\S+)/gi;
/// The replacement keeps the key: the key NAME is what makes the line diagnostic,
/// only the value is a secret. `$1` is the captured key, `$2` the value.
const SPILLED_DSN_SECRET_REPLACEMENT = "$1=[redacted]";

// Voice dictation caller-supplied fields (#wg-call:#9, #wg-call:#19) must never
// survive in sanitized error diagnostics (JSON payloads, key=value logs, or quoted forms).
const SPILLED_VOICE_DICTATION_QUOTED =
  /(['"]?(?:draft_?(?:before|after)|contact_?hints)['"]?\s*[:=]\s*)(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/gi;
const SPILLED_VOICE_DICTATION_ARRAY =
  /(['"]?(?:draft_?(?:before|after)|contact_?hints)['"]?\s*[:=]\s*)\[[^\]]*\]/gi;
const SPILLED_VOICE_DICTATION_BARE =
  /(['"]?(?:draft_?(?:before|after)|contact_?hints)['"]?\s*[:=]\s*)(?!\[redacted\])\S+/gi;

/**
 * Bounded, sanitized error message for trace attributes.
 *
 * Mirrors the #74 transport sanitizer (`sanitizeOriginalMessage` in
 * packages/cli/src/transportTrace.ts and `sanitizeTransportOriginalMessage` in
 * packages/daemon/src/agentCredentialProxy.ts) byte-for-byte: same redaction
 * patterns, same 240-char cap. Kept as a third copy intentionally so #73 does
 * not build on the unmerged #2241 branch.
 *
 * TODO(task #78): once #2241 and #73 both merge, collapse the cli/daemon/server
 * copies into one shared-package util (single source of truth) and add Bearer
 * redaction there across all three. Tracked by task #78 (sanitizer
 * consolidation, #proj-daemon) — do not let this comment rot.
 */
export function sanitizeRouteErrorMessage(message: string): string {
  if (/\bfailed query:/i.test(message)) {
    return "Database query failed";
  }
  const normalized = message
    .replace(/\bBearer\s+[^\s"'<>]+/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[jwt redacted]")
    .replace(/sk_(?:agent|machine|computer|daemon)_[A-Za-z0-9_-]+/g, "sk_[redacted]")
    .replace(/sap_[A-Za-z0-9_-]+/g, "sap_[redacted]")
    // Customer model provider API keys (#proj-runtime:#79) and sealed envelopes.
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "sk-ant-[redacted]")
    .replace(/\bsk-proj-[A-Za-z0-9_-]{8,}/g, "sk-proj-[redacted]")
    .replace(/\bsk-or-(?:v1-)?[A-Za-z0-9_-]{8,}/g, "sk-or-[redacted]")
    .replace(/\bsk-(?:svcacct|admin)-[A-Za-z0-9_-]{8,}/g, "sk-[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, "sk-[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "AIza[redacted]")
    .replace(/\bgsk_[A-Za-z0-9_-]{16,}/g, "gsk_[redacted]")
    .replace(/\bxai-[A-Za-z0-9_-]{16,}/g, "xai-[redacted]")
    .replace(/(?:[0-9a-f]{16}:)?env-aes-256-gcm:v\d+:[A-Za-z0-9_-]+/g, "[sealed redacted]")
    // Any scheme, not just http(s): a connection string pasted into an error
    // is `postgres://user:pw@host/...`, and an `https?`-only rule lets the whole
    // thing through -- credentials included. Kept in step with
    // TRACE_ERROR_MESSAGE_URL in ./queryTrace.ts.
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]")
    // libpq KEYWORD-FORM DSNs carry no scheme at all:
    //   host=db.internal user=raft password=hunter2
    // so the URL rule above cannot see them. Redact the VALUES of the keys that
    // can hold a secret. The key is kept -- its name is what makes the line
    // diagnostic -- which is why the rule captures it and puts it back. A value
    // may be quoted and contain spaces ('password="two words"'), so it is matched
    // in all three forms; a bare \S+ would stop at the first space and leak the
    // remainder.
    .replace(SPILLED_DSN_SECRET, SPILLED_DSN_SECRET_REPLACEMENT)
    .replace(SPILLED_VOICE_DICTATION_QUOTED, "$1[redacted]")
    .replace(SPILLED_VOICE_DICTATION_ARRAY, "$1[redacted]")
    .replace(SPILLED_VOICE_DICTATION_BARE, "$1[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${normalized.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`
    : normalized;
}

/**
 * Emit a route failure event with closed failure taxonomy. Call sites must pass
 * only structural context; do not add raw ids, raw paths, or unsanitized
 * messages here.
 */
export function traceRouteFailure(name: string, err: unknown, attrs: Record<string, unknown> = {}) {
  const errorSubkind = resolveRouteFailureSubkind(err);
  const safeAttrs = sanitizeTraceContentSafetyAttrs(attrs) ?? {};
  addTraceEvent(name, {
    error_class: errorClassOf(err),
    error_kind: resolveRouteFailureKind(errorSubkind),
    error_subkind: errorSubkind,
    error_message: sanitizeRouteErrorMessage(err instanceof Error ? err.message : String(err ?? "")),
    ...errorDiagnosisAttrs(err),
    ...safeAttrs,
  });
}
