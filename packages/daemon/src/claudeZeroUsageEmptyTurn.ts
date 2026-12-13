import type { RawEvent, TurnOutcome } from "@botiverse/oar";
import { scrubRuntimeErrorText } from "@botiverse/raft-shared";

/**
 * Trace event emitted when a Claude Code turn finishes with `subtype: "success"`,
 * `is_error !== true`, at least one model turn (`num_turns >= 1`), explicit
 * all-zero token usage, and zero real model output (`#proj-runtime:#148`).
 *
 * Privacy boundary (same Warden/Tenny discipline as `#proj-runtime:#125`):
 * - Trace attributes carry ONLY structural metadata (`host`, `num_turns`,
 *   `stop_reason`, `duration_ms`, `duration_api_ms`, `result_text_present`,
 *   `result_char_count`). Raw `result` text is never written to traces.
 * - Any credential-scrubbed `result` text is logged locally in the daemon log
 *   and surfaced to the user as the runtime error message (bounded + scrubbed
 *   by the normal visible-error pipeline).
 */
export const CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT = "daemon.agent.claude.zero_usage_empty_turn";

export const CLAUDE_ZERO_USAGE_EMPTY_TURN_MESSAGE =
  "Claude returned an empty response with 0 tokens (no model output). Check your Claude account or API status and retry.";

const MAX_LOCAL_LOG_CHARS = 512;

const CLAUDE_USAGE_TOKEN_KEYS = new Set([
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
]);

const CLAUDE_MODEL_USAGE_TOKEN_KEYS = new Set([
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
]);

/** Non-usage capacity/limit keys that can appear on `modelUsage[model]` and end with `Tokens`. */
const CLAUDE_MODEL_USAGE_LIMIT_KEYS = new Set([
  "maxOutputTokens",
]);

/** Projected OAR event kinds that prove a root Claude turn did real work. */
const OAR_PROGRESS_EVENT_KINDS = new Set([
  "tool_call_started",
  "tool_call_input",
  "tool_call_input_delta",
  "tool_call_ended",
  "tool_call_progress",
  "session_linked",
  "goal_changed",
]);

/** Closed token shape for trace-safe `stop_reason` values (guards against free-text from custom gateways). */
const SAFE_STOP_REASON_TOKEN_RE = /^[a-z0-9_.-]{1,64}$/i;

export interface ClaudeZeroUsageEmptyTurnMetadata {
  readonly numTurns: number;
  readonly stopReason?: string;
  readonly durationMs?: number;
  readonly durationApiMs?: number;
  readonly resultTextPresent: boolean;
  readonly resultCharCount: number;
}

export interface ClaudeZeroUsageEmptyResultMatch {
  readonly message: string;
  /** Single-line credential-scrubbed summary for LOCAL daemon logs only; never write to traces. */
  readonly localLogText: string;
  readonly metadata: ClaudeZeroUsageEmptyTurnMetadata;
}

export interface OarClaudeZeroUsageEmptyTurnMatch extends ClaudeZeroUsageEmptyResultMatch {
  readonly outcome: Extract<TurnOutcome, { kind: "failed" }>;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function safeStopReasonToken(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_STOP_REASON_TOKEN_RE.test(value) ? value : undefined;
}

function toSingleLineScrubbedLogText(raw: string): string {
  const scrubbed = scrubRuntimeErrorText(raw).replace(/\s+/g, " ").trim();
  if (scrubbed.length <= MAX_LOCAL_LOG_CHARS) return scrubbed;
  return `${scrubbed.slice(0, MAX_LOCAL_LOG_CHARS - 3)}...`;
}

/**
 * Collects any non-empty error/result text from a raw Claude `result` frame.
 * Matches `collectResultErrorDetail` in `claudeEventNormalizer.ts`.
 */
export function collectClaudeResultText(event: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(event.errors)) {
    for (const err of event.errors) {
      if (typeof err === "string" && err.trim()) parts.push(err.trim());
    }
  }
  if (typeof event.result === "string" && event.result.trim()) {
    parts.push(event.result.trim());
  }
  return parts.join(" | ");
}

/**
 * Returns true ONLY when a Claude `result` frame carries an explicit `usage`
 * object whose token counts are ALL finite `0`, AND `modelUsage` (if present)
 * also has zero usage tokens across every model entry. Fails CLOSED (returns
 * false) on absent `usage`, empty `usage`, non-numeric/non-finite token values,
 * or any non-zero token count.
 */
function hasExplicitAllZeroClaudeUsage(event: Record<string, unknown>): boolean {
  const usage = asPlainRecord(event.usage);
  if (!usage) return false;

  let sawKnownTokenField = false;
  for (const [key, value] of Object.entries(usage)) {
    if (!CLAUDE_USAGE_TOKEN_KEYS.has(key) && !key.endsWith("_tokens")) continue;
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value !== 0) {
      return false;
    }
    if (CLAUDE_USAGE_TOKEN_KEYS.has(key)) {
      sawKnownTokenField = true;
    }
  }
  if (!sawKnownTokenField) return false;

  if (event.modelUsage !== undefined && event.modelUsage !== null) {
    const modelUsage = asPlainRecord(event.modelUsage);
    if (!modelUsage) return false;
    for (const entry of Object.values(modelUsage)) {
      const record = asPlainRecord(entry);
      if (!record) return false;
      for (const [key, value] of Object.entries(record)) {
        if (CLAUDE_MODEL_USAGE_LIMIT_KEYS.has(key)) continue;
        if (!CLAUDE_MODEL_USAGE_TOKEN_KEYS.has(key) && !key.endsWith("Tokens")) continue;
        if (value === undefined || value === null) continue;
        if (typeof value !== "number" || !Number.isFinite(value) || value !== 0) {
          return false;
        }
      }
    }
  }

  return true;
}

/**
 * Inspects a raw Claude `result` frame after confirming the turn produced zero
 * model output and had no already-reported error. Returns a match when the turn
 * executed at least one model round (`num_turns >= 1`), ended as `success`
 * without `is_error: true`, and reported explicit all-zero token usage.
 */
export function inspectClaudeZeroUsageEmptyResult(
  event: Record<string, unknown>,
  resultDetail = collectClaudeResultText(event),
): ClaudeZeroUsageEmptyResultMatch | null {
  const subtype = typeof event.subtype === "string" ? event.subtype : "success";
  if (subtype !== "success") return null;
  if (event.is_error === true) return null;
  if (event.stop_reason === "refusal") return null;
  if (Object.hasOwn(event, "structured_output") && event.structured_output !== undefined) return null;

  const numTurns = typeof event.num_turns === "number" && Number.isInteger(event.num_turns)
    ? event.num_turns
    : null;
  if (numTurns === null || numTurns < 1) return null;

  if (!hasExplicitAllZeroClaudeUsage(event)) return null;

  const trimmedDetail = resultDetail.trim();
  const resultTextPresent = trimmedDetail.length > 0;
  const message = resultTextPresent ? trimmedDetail : CLAUDE_ZERO_USAGE_EMPTY_TURN_MESSAGE;
  const stopReason = safeStopReasonToken(event.stop_reason);
  const durationMs = finiteNonNegativeNumber(event.duration_ms);
  const durationApiMs = finiteNonNegativeNumber(event.duration_api_ms);

  return {
    message,
    localLogText: toSingleLineScrubbedLogText(message),
    metadata: {
      numTurns,
      ...(stopReason ? { stopReason } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(durationApiMs !== undefined ? { durationApiMs } : {}),
      resultTextPresent,
      resultCharCount: trimmedDetail.length,
    },
  };
}

/**
 * Builds the trace-safe structural attribute map for
 * `daemon.agent.claude.zero_usage_empty_turn`. Every key passes
 * `LocalRotatingTraceSink.attrDropReason` without dropping.
 */
export function claudeZeroUsageEmptyTurnTraceAttrs(
  metadata: ClaudeZeroUsageEmptyTurnMetadata,
  host: "legacy" | "oar",
): Record<string, string | number | boolean> {
  return {
    host,
    num_turns: metadata.numTurns,
    ...(metadata.stopReason ? { stop_reason: metadata.stopReason } : {}),
    ...(metadata.durationMs !== undefined ? { duration_ms: metadata.durationMs } : {}),
    ...(metadata.durationApiMs !== undefined ? { duration_api_ms: metadata.durationApiMs } : {}),
    result_text_present: metadata.resultTextPresent,
    result_char_count: metadata.resultCharCount,
  };
}

function rawAssistantHasContent(native: Record<string, unknown>): boolean {
  const message = asPlainRecord(native.message);
  if (!message || !Array.isArray(message.content)) return false;
  for (const rawBlock of message.content) {
    const block = asPlainRecord(rawBlock);
    if (!block) continue;
    if (block.type === "tool_use") return true;
    if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) return true;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) return true;
  }
  return false;
}

function rawUserHasToolResult(native: Record<string, unknown>): boolean {
  const message = asPlainRecord(native.message);
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((rawBlock) => asPlainRecord(rawBlock)?.type === "tool_result");
}

/**
 * Inspects an OAR Claude session's raw records at a `completed` `turn_ended`
 * boundary (`turnEndSeq`). Returns a failed-turn match when the root turn
 * finished with `subtype: "success"`, `num_turns >= 1`, explicit all-zero
 * usage, and zero model output / tool calls / compaction / subagent activity.
 */
export function detectOarClaudeZeroUsageEmptyTurn(
  records: readonly RawEvent[],
  turnEndSeq: number,
): OarClaudeZeroUsageEmptyTurnMatch | null {
  let turnEndIndex = -1;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i]!.seq === turnEndSeq) {
      turnEndIndex = i;
      break;
    }
  }
  if (turnEndIndex < 0) return null;

  const endRecord = records[turnEndIndex]!;
  // OAR stream-json `frameType(message)` emits `"result/<subtype>"` (e.g.
  // `"result/success"`) when `subtype` is a string, or bare `"result"` when absent.
  const isResultFrame = endRecord.kind === "frame"
    && endRecord.agentPath.length === 0
    && (endRecord.body.type === "result" || endRecord.body.type.startsWith("result/"));
  if (!isResultFrame) {
    return null;
  }
  const rootSessionId = endRecord.sessionId;
  const resultNative = asPlainRecord(endRecord.body.native);
  if (!resultNative || resultNative.type !== "result") return null;

  const match = inspectClaudeZeroUsageEmptyResult(resultNative);
  if (!match) return null;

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

  for (let i = startIndex; i < turnEndIndex; i += 1) {
    const record = records[i]!;
    if (record.sessionId !== rootSessionId) continue;
    if (record.agentPath.length > 0) return null;
    if (record.kind !== "frame") continue;

    for (const ev of record.body.events) {
      if (ev.kind === "text_delta" && ev.text.trim().length > 0) return null;
      if (ev.kind === "reasoning" && ev.content.kind !== "empty") return null;
      if (ev.kind === "compaction_ended" && ev.outcome === "completed") return null;
      if (OAR_PROGRESS_EVENT_KINDS.has(ev.kind) || ev.kind.startsWith("task_")) return null;
    }

    const native = asPlainRecord(record.body.native);
    if (!native) continue;
    if (native.type === "assistant" && rawAssistantHasContent(native)) return null;
    if (native.type === "user" && rawUserHasToolResult(native)) return null;
    if (native.type === "system" && native.subtype === "compact_boundary") return null;
  }

  return {
    ...match,
    outcome: {
      kind: "failed",
      failure: "unknown",
      reason: match.message,
    },
  };
}
