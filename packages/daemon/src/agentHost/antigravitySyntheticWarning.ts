import { createHash } from "node:crypto";
import type { RawEvent, TurnOutcome, UtcInstant } from "@botiverse/oar";
import { redactDiagnosticCredentials } from "@botiverse/raft-shared";
import { normalizeRuntimeErrorForFingerprint } from "../runtimeErrorDiagnostics";

/**
 * Trace event emitted when Antigravity (`agy acp`) finishes a turn with
 * `stopReason: "end_turn"` carrying a short synthetic `⚠` CLI notice and NO
 * model usage (`#proj-runtime:#125`).
 *
 * Privacy boundary (Warden & Tenny review, `#proj-runtime:#125` `a37fc4c5` /
 * `1580c38d`):
 * - Traces carry ONLY `warning_fingerprint` (16-char SHA-256 hex of the
 *   normalized warning text) and structural metadata (`classification`,
 *   `text_length`, `cli_version`, `turn_duration_ms`). Neither the raw CLI
 *   warning text nor any normalized text prefix is ever written to trace
 *   attributes, because CLI notices can carry account emails, organization
 *   names, or quota details whose audience is narrower than trace readers.
 * - The credential-redacted warning text alongside `warning_fingerprint` is
 *   written ONLY to the local daemon log so operators can correlate groups on
 *   their own Computer.
 * - Detection itself fires ONLY when ALL of the following hold for the entire
 *   root turn:
 *   1. `runtime === "antigravity"` and `session/prompt` ended with `end_turn`
 *      that OAR itself did not already classify as a failure.
 *   2. Zero model usage across the entire turn:
 *      - The `session/prompt` response carries no model usage (absent/null, or
 *        a plain object with at least one known token key where EVERY
 *        non-nullish field is a known token key equal to finite `0`; any
 *        positive/negative/NaN/non-numeric/unknown field fails closed and
 *        returns `null`).
 *      - Zero `usage_update` frames occurred anywhere in the turn (except an
 *        initial pre-text `used === 0` context-window frame).
 *      - Zero `tool_call` / `tool_call_update` frames occurred in the turn.
 *   3. Zero model reasoning (`agent_thought_chunk`), zero `toApp` requests,
 *      and only `agent_message_chunk` (plus ACP metadata frames) occurred on
 *      the root session during the turn.
 *   4. The accumulated text is short (<= 1024 chars) AND starts with `"⚠"`
 *      after optional leading whitespace (matching `agy`'s `\n⚠ ...` format).
 */
export const ANTIGRAVITY_SYNTHETIC_WARNING_EVENT = "daemon.agent.antigravity.synthetic_warning_turn";
export const ANTIGRAVITY_SYNTHETIC_WARNING_MAX_TEXT_CHARS = 1024;
export const ANTIGRAVITY_SYNTHETIC_WARNING_FINGERPRINT_HEX_CHARS = 16;

// Relaxed match for agy's individual-quota countdown notice: unlike OAR's
// pre-#125 exact-string match (`reason === "\n⚠ ${match[0]}\n"`), this allows
// trailing text (such as banked-reset instructions) after `Resets in ...`.
const ANTIGRAVITY_QUOTA_COUNTDOWN_RE = /Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\./u;

// Normalization patterns applied before hashing `warning_fingerprint`:
// strip emails, URLs, local paths (Windows backslash or forward-slash, tilde,
// Unix >=2 segments incl. non-ASCII), credentials, dates/times/UUIDs/request
// IDs, single- and multi-unit durations, and all remaining digits so instances
// of the same CLI notice group under one stable hash.
const WARNING_EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const WARNING_URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const WARNING_WINDOWS_PATH_RE = /\b[A-Za-z]:[\\/](?:[^\s"'<>|:,;()[\]\\/]+[\\/])*[^\s"'<>|:,;()[\]\\/]*/g;
const WARNING_TILDE_PATH_RE = /(?<![\p{L}\p{N}_])~\/[^\s"'<>|:,;()[\]]*/gu;
const WARNING_UNIX_PATH_RE = /(?<![\p{L}\p{N}_.])\/[^\s"'<>|:,;()[\]/]+(?:\/[^\s"'<>|:,;()[\]/]+)+/gu;
// Multi-unit compact durations like "1h30m", "2h30m15s", "1d2h" (applied AFTER
// `normalizeRuntimeErrorForFingerprint` so UUIDs like `...-123d-...` and
// decimal single-unit durations like `1.5h` are already normalized cleanly).
const WARNING_MULTI_UNIT_DURATION_RE = /\b(?:\d+d(?:\d+h(?:\d+m)?(?:\d+s)?|\d+m(?:\d+s)?|\d+s)|\d+h(?:\d+m(?:\d+s)?|\d+s)|\d+m\d+s)\b/gi;

const ACP_METADATA_FRAMES = new Set([
  "session_info_update",
  "config_option_update",
  "available_commands_update",
  "current_mode_update",
]);

const KNOWN_USAGE_TOKEN_KEYS = new Set([
  "totalTokens",
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "thoughtTokens",
]);

export type AntigravitySyntheticWarningClassification = "quota_with_suffix" | "unrecognized_warning";

export interface AntigravitySyntheticWarningMatch {
  readonly classification: AntigravitySyntheticWarningClassification;
  readonly textLength: number;
  /** 16-char lowercase SHA-256 hex fingerprint of the normalized warning text (trace-safe). */
  readonly warningFingerprint: string;
  /**
   * Single-line, credential-redacted warning text for LOCAL daemon logs only.
   * Never emit this (or any substring of it) in trace attributes.
   */
  readonly localLogText: string;
  readonly outcome: Extract<TurnOutcome, { kind: "failed" }>;
}

/**
 * Normalizes a synthetic Antigravity CLI warning by stripping emails, URLs,
 * local filesystem paths, credentials, dates/times/durations, IDs, and numbers.
 * Used solely as input to `fingerprintAntigravitySyntheticWarning` — never
 * written to traces.
 */
export function normalizeAntigravitySyntheticWarning(text: string): string {
  const scrubbed = redactDiagnosticCredentials(
    text
      .trim()
      .replace(WARNING_URL_RE, "<url>")
      .replace(WARNING_EMAIL_RE, "<email>")
      .replace(WARNING_WINDOWS_PATH_RE, "<path>")
      .replace(WARNING_TILDE_PATH_RE, "<path>")
      .replace(WARNING_UNIX_PATH_RE, "<path>"),
    { mask: "<redacted>" },
  );
  return normalizeRuntimeErrorForFingerprint(scrubbed)
    .replace(WARNING_MULTI_UNIT_DURATION_RE, "<duration>")
    .replace(/<duration>(?:\s+<duration>)+/g, "<duration>")
    .replace(/\d+/g, "<num>")
    .replace(/\s+/g, " ")
    .trim();
}

/** Stable 16-char SHA-256 hex fingerprint of a normalized synthetic warning. */
export function fingerprintAntigravitySyntheticWarning(text: string): string {
  const normalized = normalizeAntigravitySyntheticWarning(text);
  return createHash("sha256").update(normalized).digest("hex").slice(0, ANTIGRAVITY_SYNTHETIC_WARNING_FINGERPRINT_HEX_CHARS);
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Returns true if the `session/prompt` response reports any real model token
 * usage — failing CLOSED (true) on any unknown, non-numeric, non-finite (NaN /
 * Infinity), negative, positive, or empty `usage` shape so real model text can
 * never be misclassified as a synthetic CLI notice.
 */
function responseHasModelUsage(response: Record<string, unknown>): boolean {
  if (!("usage" in response) || response.usage == null) return false;
  const usage = asPlainRecord(response.usage);
  if (!usage) return true;
  let sawKnownZero = false;
  for (const [key, value] of Object.entries(usage)) {
    if (value == null) continue;
    if (!KNOWN_USAGE_TOKEN_KEYS.has(key)) return true;
    if (typeof value !== "number" || !Number.isFinite(value) || value !== 0) return true;
    sawKnownZero = true;
  }
  return !sawKnownZero;
}

function isZeroUsedContextUpdate(native: unknown): boolean {
  const envelope = asPlainRecord(native);
  const update = asPlainRecord(envelope?.update) ?? envelope;
  if (!update || !("used" in update)) return false;
  return typeof update.used === "number" && Number.isFinite(update.used) && update.used === 0;
}

function parseQuotaResetIso(text: string, receivedAt: number): string | null {
  const match = ANTIGRAVITY_QUOTA_COUNTDOWN_RE.exec(text);
  if (!match || !Number.isFinite(receivedAt) || receivedAt <= 0) return null;
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  const date = new Date(receivedAt + seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Inspects an Antigravity ACP session's raw OAR records at a `completed`
 * `turn_ended` boundary (`turnEndSeq`). Returns a synthetic-warning match if
 * the entire root turn ended with zero model usage and a short `⚠`-prefixed
 * CLI notice, otherwise `null`.
 */
export function detectAntigravitySyntheticWarning(
  records: readonly RawEvent[],
  turnEndSeq: number,
): AntigravitySyntheticWarningMatch | null {
  let turnEndIndex = -1;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i]!.seq === turnEndSeq) {
      turnEndIndex = i;
      break;
    }
  }
  if (turnEndIndex < 0) return null;

  const endRecord = records[turnEndIndex]!;
  if (endRecord.kind !== "frame" || endRecord.agentPath.length !== 0 || endRecord.body.type !== "session/prompt") {
    return null;
  }
  const rootSessionId = endRecord.sessionId;
  const response = asPlainRecord(endRecord.body.native);
  if (!response || response.stopReason !== "end_turn") return null;
  if (responseHasModelUsage(response)) return null;

  // Locate the start of this root turn: strictly after the latest root
  // `turn_ended` frame OR the non-queued `accepted` response to a `toRuntime`
  // `prompt` request on the same root session (matching OAR ACP's
  // `rootTurnRecords` boundary so session handshake frames like
  // `initialize`/`session/new`/`session/set_model` before turn 1 never block
  // detection).
  const promptRequestIds = new Set<string>();
  for (let i = 0; i < turnEndIndex; i += 1) {
    const record = records[i]!;
    if (
      record.sessionId === rootSessionId
      && record.agentPath.length === 0
      && record.kind === "request"
      && record.direction === "toRuntime"
      && record.body.kind === "prompt"
    ) {
      promptRequestIds.add(record.id);
    }
  }
  let startIndex = 0;
  for (let i = turnEndIndex - 1; i >= 0; i -= 1) {
    const record = records[i]!;
    if (record.sessionId !== rootSessionId || record.agentPath.length !== 0) continue;
    if (record.kind === "frame" && record.body.events.some((ev) => ev.kind === "turn_ended")) {
      startIndex = i + 1;
      break;
    }
    if (
      record.kind === "response"
      && record.body.kind === "accepted"
      && !("queued" in record.body && record.body.queued === "adapter")
      && promptRequestIds.has(record.requestId)
    ) {
      startIndex = i + 1;
      break;
    }
  }

  let text = "";
  let receivedAt = 0;
  for (let i = startIndex; i < turnEndIndex; i += 1) {
    const record = records[i]!;
    if (record.sessionId !== rootSessionId || record.agentPath.length !== 0) continue;
    if (record.kind === "request" && record.direction === "toApp") return null;
    if (record.kind !== "frame") continue;
    const { type, events } = record.body;
    if (ACP_METADATA_FRAMES.has(type)) continue;
    // Live agy 1.5.18 ACP emits a context-window initialization frame
    // `usage_update { used: 0, size: ... }` at the start of turn 1 before any
    // text arrives. Allow strictly `used === 0` before any text; fail closed on
    // any non-zero/missing `used` or any `usage_update` after text has begun.
    if (type === "usage_update") {
      if (text.length === 0 && isZeroUsedContextUpdate(record.body.native)) continue;
      return null;
    }
    // Any tool call, reasoning/thought, or other non-message frame anywhere in
    // the turn means real model activity occurred; fail closed.
    if (type !== "agent_message_chunk") return null;
    const chunk = events.find((ev) => ev.kind === "text_delta");
    if (!chunk || chunk.kind !== "text_delta" || text.length + chunk.text.length > ANTIGRAVITY_SYNTHETIC_WARNING_MAX_TEXT_CHARS) {
      return null;
    }
    text += chunk.text;
    receivedAt = record.receivedAt;
  }

  const trimmed = text.trim();
  if (!trimmed.startsWith("⚠")) return null;

  const warningFingerprint = fingerprintAntigravitySyntheticWarning(trimmed);
  const localLogText = redactDiagnosticCredentials(trimmed, { mask: "***REDACTED***" }).replace(/\s+/g, " ").trim();
  const resetsAt = parseQuotaResetIso(text, receivedAt || endRecord.receivedAt);
  if (resetsAt !== null) {
    return {
      classification: "quota_with_suffix",
      textLength: text.length,
      warningFingerprint,
      localLogText,
      outcome: { kind: "failed", failure: "quota", reason: text, resetsAt: resetsAt as UtcInstant },
    };
  }
  return {
    classification: "unrecognized_warning",
    textLength: text.length,
    warningFingerprint,
    localLogText,
    outcome: { kind: "failed", failure: "unknown", reason: text },
  };
}
