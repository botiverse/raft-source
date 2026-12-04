import type { RawEvent, TurnOutcome, UtcInstant } from "@botiverse/oar";
import { redactDiagnosticText } from "@botiverse/raft-shared";

/**
 * Trace event emitted when Antigravity (`agy acp`) finishes a turn with
 * `stopReason: "end_turn"` carrying a short synthetic `⚠` CLI notice and NO
 * model usage (`#proj-runtime:#125`).
 *
 * Privacy boundary (Warden review):
 * `warning_text` (<= 256 chars, additionally passed through
 * `redactDiagnosticText`) is emitted ONLY when ALL of the following hold for
 * the entire root turn:
 *   1. `runtime === "antigravity"` and `session/prompt` ended with `end_turn`
 *      that OAR itself did not already classify as a failure.
 *   2. Zero model usage across the entire turn:
 *      - The `session/prompt` response carries no model usage (absent/null, or
 *        a plain object with at least one known token key where EVERY
 *        non-nullish field is a known token key equal to finite `0`; any
 *        positive/negative/NaN/non-numeric/unknown field fails closed and
 *        returns `null`).
 *      - Zero `usage_update` frames occurred anywhere in the turn.
 *      - Zero `tool_call` / `tool_call_update` frames occurred in the turn.
 *   3. Zero model reasoning (`agent_thought_chunk`), zero `toApp` requests,
 *      and only `agent_message_chunk` (plus ACP metadata frames) occurred on
 *      the root session during the turn.
 *   4. The accumulated text is short (<= 1024 chars) AND starts with `"⚠"`
 *      after optional leading whitespace (matching `agy`'s `\n⚠ ...` format).
 *
 * Because zero model tokens and zero tool/reasoning steps occurred anywhere in
 * the turn, real user/assistant conversation text (including a real model reply
 * echoing `"⚠ ..."`) cannot reach this event.
 */
export const ANTIGRAVITY_SYNTHETIC_WARNING_EVENT = "daemon.agent.antigravity.synthetic_warning_turn";
export const ANTIGRAVITY_SYNTHETIC_WARNING_MAX_TEXT_CHARS = 1024;
export const ANTIGRAVITY_SYNTHETIC_WARNING_TRACE_MAX_CHARS = 256;

// Relaxed match for agy's individual-quota countdown notice: unlike OAR's
// pre-#125 exact-string match (`reason === "\n⚠ ${match[0]}\n"`), this allows
// trailing text (such as banked-reset instructions) after `Resets in ...`.
const ANTIGRAVITY_QUOTA_COUNTDOWN_RE = /Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\./u;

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
  /** Redacted, <= 256-char excerpt of the synthetic CLI notice for tracing. */
  readonly warningText: string;
  readonly outcome: Extract<TurnOutcome, { kind: "failed" }>;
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

  const warningText = redactDiagnosticText(trimmed).slice(0, ANTIGRAVITY_SYNTHETIC_WARNING_TRACE_MAX_CHARS);
  const resetsAt = parseQuotaResetIso(text, receivedAt || endRecord.receivedAt);
  if (resetsAt !== null) {
    return {
      classification: "quota_with_suffix",
      textLength: text.length,
      warningText,
      outcome: { kind: "failed", failure: "quota", reason: text, resetsAt: resetsAt as UtcInstant },
    };
  }
  return {
    classification: "unrecognized_warning",
    textLength: text.length,
    warningText,
    outcome: { kind: "failed", failure: "unknown", reason: text },
  };
}
