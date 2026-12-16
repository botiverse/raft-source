import type { SubagentLineage } from "@botiverse/raft-shared";
import { claudeQuotaHitModelWindow } from "../claudeModelQuota";
import { isRuntimeUsageLimitText, PROVIDER_LIMIT_RESET_MAX_AHEAD_MS } from "../runtimeErrorDeliveryPolicy";
import { CREDENTIAL_PROBLEM_MESSAGES, isRuntimeBillingErrorText, isRuntimeInputTooLargeErrorText, isRuntimePlanAccessErrorText, RUNTIME_MODEL_REFUSAL_MESSAGE, type CredentialProblemCode } from "../runtimeErrorDiagnostics";
import { SendIntentArgumentScanner } from "./sendIntentScanner";
import { inspectClaudeZeroUsageEmptyResult } from "../claudeZeroUsageEmptyTurn";
import type { ParsedEvent, ProviderQuotaObservation, ProviderQuotaRateLimitType } from "./types";

type TelemetryAttrs = Extract<ParsedEvent, { kind: "telemetry" }>["attrs"];

/**
 * Extract EXPLICIT subagent lineage from a Claude stream row (APM 1.6 6b).
 *
 * Subagent-ness is derived ONLY from structured lineage fields Claude emits on
 * inner subagent assistant/user rows — `parent_tool_use_id`, `subagent_type`,
 * `task_description`/`task_id`. It is NEVER inferred from display text. Returns
 * undefined when no lineage is present so the caller keeps the row flat (6a).
 *
 * Only closed ids / bounded tokens are preserved — never raw prompt or output
 * (Q8 discipline). `task_description` is intentionally NOT copied here; it is
 * free-form content, and lineage is keyed on ids + the bounded `subagent_type`.
 */
function extractSubagentLineage(event: Record<string, any>): SubagentLineage["subagent"] | undefined {
  const parentToolUseId = finiteString(event.parent_tool_use_id);
  const subagentType = finiteString(event.subagent_type);
  if (!parentToolUseId && !subagentType) return undefined;
  const model = finiteString(event.message?.model);
  return {
    ...(parentToolUseId ? { parentToolUseId } : {}),
    ...(subagentType ? { subagentType } : {}),
    ...(model ? { model } : {}),
    phase: "active",
  };
}

/** Map a Claude `system` task-lifecycle subtype to a bounded subagent phase. */
function taskLifecyclePhase(subtype: string): "started" | "progress" | "notification" | null {
  switch (subtype) {
    case "task_started":
      return "started";
    case "task_progress":
      return "progress";
    case "task_notification":
      return "notification";
    default:
      return null;
  }
}

/**
 * What a `system` task-lifecycle envelope's `task_type` says the task is.
 * Claude Code runs sub-agents (`local_agent`, `remote_agent`) and also shell
 * commands (`local_bash`, foreground ones too once they run a few seconds) as
 * tasks with the same envelopes; only an agent task is a sub-agent. Any other
 * named type is "other". Undefined when the envelope names none (older
 * Claude Code, which only sent these for sub-agents).
 */
function taskKindFromType(value: unknown): "agent" | "command" | "mcp_task" | "other" | undefined {
  const taskType = finiteString(value);
  if (!taskType) return undefined;
  if (taskType === "local_bash") return "command";
  if (taskType === "mcp_task") return "mcp_task";
  // Agents and agent-team teammates (`in_process_teammate`) are sub-agents.
  return /agent|teammate/.test(taskType) ? "agent" : "other";
}

/** The closed terminal statuses a `task_notification` may carry; anything else is dropped, not echoed. */
function taskNotificationStatus(value: unknown): "completed" | "failed" | "stopped" | undefined {
  return value === "completed" || value === "failed" || value === "stopped" ? value : undefined;
}

function collectResultErrorDetail(message: Record<string, any>, fallback: string): string {
  const parts: string[] = [];
  if (Array.isArray(message.errors)) {
    for (const err of message.errors) {
      if (typeof err === "string" && err.trim()) parts.push(err.trim());
    }
  }
  if (typeof message.result === "string" && message.result.trim()) {
    parts.push(message.result.trim());
  }
  return parts.join(" | ") || fallback;
}

function isProviderApiFailureText(value: string, hasToolUse: boolean): boolean {
  return !hasToolUse
    && /^\s*API Error:/i.test(value)
    && (
      /\b(?:ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/i.test(value)
      || /\bUnable to connect to API\b/i.test(value)
      || /\b(?:timed out|timeout)\b/i.test(value)
      || /\b4\d{2}\b/.test(value)
      || /\b5\d{2}\b/.test(value)
    );
}

/**
 * #triage:#484: prompt/context-overflow wording Claude Code can emit on an
 * assistant error line while compacting, before retrying and emitting
 * `compact_boundary`. Matches both `isRuntimeInputTooLargeErrorText` and
 * Claude's own "Prompt is too long" / "Conversation too long" wording (which
 * `classifyRuntimeError` deliberately leaves as `RuntimeError`).
 */
function isClaudeCompactionInputTooLargeError(text: string): boolean {
  return isRuntimeInputTooLargeErrorText(text)
    || /\bprompt is too long\b|\bconversation too long\b|\bexceed(?:s)?\s+(?:the\s+)?context\s+limit\b|\bcontext[_\s]+length[_\s]+exceeded\b/i.test(text);
}

/**
 * #triage:#484: when an error `result` arrives with a deferred compaction
 * prompt-too-long error still held, prefer the `result`'s own error if it
 * carries a distinct non-input-too-large failure (e.g. `usage_limit_reached`,
 * `overloaded`, or specific non-generic failure text) instead of shadowing it.
 */
function shouldPreferResultErrorOverDeferredCompaction(event: Record<string, unknown>): boolean {
  if (event.is_error === true && claudeApiErrorLimit(event)?.usageLimitReached) return true;
  const codes = claudeProviderError(event)?.codes;
  if (codes?.some((code) => code !== "invalid_request" && code !== "invalid_request_error")) return true;
  const detail = collectResultErrorDetail(event, "");
  return detail.length > 0 && !/^execution failed$/i.test(detail) && !isClaudeCompactionInputTooLargeError(detail);
}

// task #379: wording Claude Code uses when an account or budget limit is used
// up (as opposed to a short throttle). Matched only on assistant messages that
// already carry the SDK `error` field, never on free model text.
const CLAUDE_QUOTA_EXHAUSTED_TEXT = [
  /\breached your\b[^.\n]{0,60}\blimit\b/i,
  /\bout of usage credits\b/i,
  /\bhit your\b[^.\n]{0,60}\b(?:budget|spend limit|limit)\b/i,
  /\bused your included\b[^.\n]{0,60}\busage\b/i,
];

/** `rawRateLimitType`: the window as Claude named it, known to this daemon or not (#proj-runtime:#102: `seven_day_<model>`). */
type ClaudeRateLimitObservation = { status: string; resetsAtSec?: number; rateLimitType?: ProviderQuotaRateLimitType; rawRateLimitType?: string };

/**
 * #proj-raft-computer:#68: Claude Code's typed API error on an assistant or
 * result line. Live stream-json (2.1.3xx) is snake_case: `error` (the SDK
 * category), `is_api_error_message`, `api_error_status`, `api_error_code`,
 * `api_error_origin`; the result line repeats the code with `subtype:
 * "success"` and `is_error: true`. Persisted session JSONL is camelCase
 * (`isApiErrorMessage`) with `error` and no status. Fixtures:
 * drivers/fixtures/claude-verification-required.{live,jsonl}.json.
 */
function claudeApiErrorCodes(event: Record<string, unknown>): string[] {
  return [event.error, event.api_error_code, event.apiErrorCode].filter((value): value is string => typeof value === "string" && value.length > 0);
}

/**
 * The typed API error a Claude line carries, for the error's trace class and
 * HTTP status: its codes (`api_error_code`, the SDK `error` category) and
 * `api_error_status`. Undefined when the line has none.
 */
function claudeProviderError(event: Record<string, unknown>): { codes?: string[]; httpStatus?: number } | undefined {
  const codes = [...new Set([event.api_error_code, event.apiErrorCode, event.error].filter((value): value is string => typeof value === "string" && value.length > 0))];
  const status = event.api_error_status ?? event.apiErrorStatus;
  const httpStatus = typeof status === "number" && Number.isInteger(status) ? status : undefined;
  if (codes.length === 0 && httpStatus === undefined) return undefined;
  return { ...(codes.length > 0 ? { codes } : {}), ...(httpStatus !== undefined ? { httpStatus } : {}) };
}

/**
 * An account problem only its holder can resolve, by Claude's typed code
 * (never its wording): the account must be verified.
 */
function classifyClaudeAccountProblem(codes: readonly string[]): CredentialProblemCode | null {
  return codes.includes("verification_required") ? "verification_required" : null;
}

type ClaudeProviderLimit = { kind: "quota_exhausted" | "transient_rate_limit"; resetsAt?: string; rateLimitType?: ProviderQuotaRateLimitType; modelWindow?: string };

/**
 * #proj-runtime:#66: Claude Code's typed kind for a request its account's
 * own usage limit refused (a session, weekly or per-model plan limit, or a
 * spend cap): `api_error` on the live stream-json assistant and result
 * lines, `apiError` in the session JSONL. Its `api_error_params.rate_limit_info`
 * says which limit and when it resets.
 */
const CLAUDE_USAGE_LIMIT_API_ERROR = "usage_limit_reached";

/** What a Claude API-error line itself says about the account limit that refused it. */
type ClaudeApiErrorLimit = { usageLimitReached: boolean; resetsAtSec?: number; rateLimitType?: ProviderQuotaRateLimitType; rawRateLimitType?: string };

function knownRateLimitType(value: unknown): ProviderQuotaRateLimitType | undefined {
  return typeof value === "string" && PROVIDER_QUOTA_RATE_LIMIT_TYPES.has(value) ? value as ProviderQuotaRateLimitType : undefined;
}

/**
 * #proj-runtime:#66: the limit a Claude API-error line carries. Live
 * stream-json (2.1.3xx) is snake_case on the line (`api_error`,
 * `api_error_code`, `api_error_params`); the session JSONL is camelCase
 * (`apiError`, `apiErrorCode`, `apiErrorParams`). Inside the params,
 * `rate_limit_info` keeps the shape `rate_limit_event` carries (camelCase
 * `status`, `resetsAt` in epoch seconds, `rateLimitType`). Undefined when the
 * line names no usage limit and carries no limit info.
 */
function claudeApiErrorLimit(event: Record<string, unknown>): ClaudeApiErrorLimit | undefined {
  const usageLimitReached = [event.api_error, event.apiError, event.api_error_code, event.apiErrorCode].includes(CLAUDE_USAGE_LIMIT_API_ERROR);
  const params = event.api_error_params ?? event.apiErrorParams;
  const paramFields = params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : undefined;
  const info = paramFields?.rate_limit_info ?? paramFields?.rateLimitInfo;
  const infoFields = info && typeof info === "object" && !Array.isArray(info) ? info as Record<string, unknown> : undefined;
  const resetsAtSec = finiteNumber(infoFields?.resetsAt ?? infoFields?.resets_at);
  const rawRateLimitType = finiteString(infoFields?.rateLimitType ?? infoFields?.rate_limit_type);
  const rateLimitType = knownRateLimitType(rawRateLimitType);
  if (!usageLimitReached && resetsAtSec === undefined && !rawRateLimitType) return undefined;
  return {
    usageLimitReached,
    ...(resetsAtSec !== undefined ? { resetsAtSec } : {}),
    ...(rateLimitType ? { rateLimitType } : {}),
    ...(rawRateLimitType ? { rawRateLimitType } : {}),
  };
}

/**
 * A reported reset (epoch seconds) as the ISO time a provider limit carries,
 * when it is one to believe: in the future and at most
 * PROVIDER_LIMIT_RESET_MAX_AHEAD_MS away (#proj-runtime:#66). Anything else
 * is no reset: the limit is kept, without one.
 */
function plausibleResetIso(resetsAtSec: number | undefined, nowMs: number): string | undefined {
  if (resetsAtSec === undefined) return undefined;
  const resetMs = resetsAtSec * 1000;
  return resetMs > nowMs && resetMs - nowMs <= PROVIDER_LIMIT_RESET_MAX_AHEAD_MS ? new Date(resetMs).toISOString() : undefined;
}

/**
 * `modelWindow` (#proj-runtime:#102, #proj-runtime:#161): structured per-model
 * window from `rateLimitType` (`seven_day_<model>`), for display and `/usage`
 * scope hints. Cross-model isolation is enforced unconditionally by ledger pool.
 */
function quotaExhausted(
  resetsAt: string | undefined,
  rateLimitType: ProviderQuotaRateLimitType | undefined,
  hit: { rawRateLimitType?: string; text: string },
): ClaudeProviderLimit {
  const modelWindow = claudeQuotaHitModelWindow({ rateLimitType: hit.rawRateLimitType });
  return { kind: "quota_exhausted", ...(resetsAt ? { resetsAt } : {}), ...(rateLimitType ? { rateLimitType } : {}), ...(modelWindow ? { modelWindow } : {}) };
}

function classifyClaudeProviderLimit(
  sdkError: string,
  text: string,
  lastRateLimit: ClaudeRateLimitObservation | null,
  nowMs: number,
  apiErrorLimit?: ClaudeApiErrorLimit,
): ClaudeProviderLimit | undefined {
  // #proj-runtime:#152: model-specific access/usage-credits refusals (e.g.
  // "Fable 5.2 requires usage credits. Switch to another model, or manage usage
  // credits...") need user action (`credential_invalid: user_model_access`), not
  // a retryable provider-limit backoff.
  if (isRuntimePlanAccessErrorText(text)) return undefined;
  if (sdkError === "billing_error") {
    // #proj-runtime:#139: real credit/billing exhaustion ("Credit balance is too low",
    // HTTP 402, etc.) is a BillingError (`credential_invalid: billing`), not a
    // subscription usage-limit window (`quota_exhausted`).
    return isRuntimeBillingErrorText(text) ? undefined : { kind: "quota_exhausted" };
  }
  // A rejected window is evidence only until its reported reset: after that
  // the same session can hit an ordinary throttle, which must stay transient.
  const rejectedWindowCurrent = lastRateLimit?.status === "rejected"
    && (lastRateLimit.resetsAtSec === undefined || lastRateLimit.resetsAtSec * 1000 > nowMs);
  // #proj-runtime:#66: the line's own limit info (the refused response's)
  // comes before the last `rate_limit_event` the session saw.
  const reportedResetsAt = plausibleResetIso(apiErrorLimit?.resetsAtSec, nowMs);
  if (apiErrorLimit?.usageLimitReached) {
    // Without its own info, a rate_limit_event fills in only if it is the
    // refusal (rejected, its window not reset): an allowed or warning reading
    // describes another window than the one that refused.
    const event = lastRateLimit && rejectedWindowCurrent ? lastRateLimit : null;
    return quotaExhausted(reportedResetsAt ?? plausibleResetIso(event?.resetsAtSec, nowMs), apiErrorLimit.rateLimitType ?? event?.rateLimitType, {
      rawRateLimitType: apiErrorLimit.rawRateLimitType ?? event?.rawRateLimitType,
      text,
    });
  }
  if (sdkError !== "rate_limit") return undefined;
  if (lastRateLimit && rejectedWindowCurrent) {
    return quotaExhausted(reportedResetsAt ?? plausibleResetIso(lastRateLimit.resetsAtSec, nowMs), apiErrorLimit?.rateLimitType ?? lastRateLimit.rateLimitType, {
      rawRateLimitType: apiErrorLimit?.rawRateLimitType ?? lastRateLimit.rawRateLimitType,
      text,
    });
  }
  if (CLAUDE_QUOTA_EXHAUSTED_TEXT.some((pattern) => pattern.test(text)) || isRuntimeUsageLimitText(text)) {
    return quotaExhausted(reportedResetsAt, apiErrorLimit?.rateLimitType, { rawRateLimitType: apiErrorLimit?.rawRateLimitType, text });
  }
  return { kind: "transient_rate_limit" };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** The fields of a Claude `stream_event` row the send-intent scan reads; everything is checked before use. */
interface ClaudeStreamEvent {
  type?: unknown;
  index?: unknown;
  content_block?: { type?: unknown; id?: unknown; name?: unknown } | null;
  delta?: { type?: unknown; partial_json?: unknown } | null;
}

function finiteString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const PROVIDER_QUOTA_STATUSES = new Set(["allowed", "allowed_warning", "rejected"]);
const PROVIDER_QUOTA_RATE_LIMIT_TYPES: ReadonlySet<string> = new Set<ProviderQuotaRateLimitType>([
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "seven_day_overage_included",
  "overage",
]);
/** The furthest ahead a reported reset is believed; later (or millisecond-scale) values are not resets. */
export const PROVIDER_QUOTA_MAX_RESET_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Read the top-level fields of a Claude Code `rate_limit_event.rate_limit_info`
 * (2.1.317 schema: `status`, `utilization`, `surpassedThreshold`,
 * `rateLimitType`, `resetsAt` in epoch seconds). Anything without a known
 * `status` is not a reading; fields of the wrong type are dropped, and so is
 * a `resetsAt` beyond the coming year (a past one is kept: that window already reset).
 */
export function parseClaudeRateLimitInfo(info: unknown, nowMs: number): ProviderQuotaObservation | undefined {
  if (!info || typeof info !== "object" || Array.isArray(info)) return undefined;
  const fields = info as Record<string, unknown>;
  const status = fields.status;
  if (typeof status !== "string" || !PROVIDER_QUOTA_STATUSES.has(status)) return undefined;
  const utilization = finiteNumber(fields.utilization);
  const surpassedThreshold = finiteNumber(fields.surpassedThreshold);
  const rateLimitType = typeof fields.rateLimitType === "string" && PROVIDER_QUOTA_RATE_LIMIT_TYPES.has(fields.rateLimitType)
    ? fields.rateLimitType as ProviderQuotaRateLimitType
    : undefined;
  const resetsAtSec = finiteNumber(fields.resetsAt);
  const resetsAtMs = resetsAtSec !== undefined ? resetsAtSec * 1000 : undefined;
  // A past reset is kept (that window has already reset, so the store expires
  // the reading at once); one beyond the coming year is not a reset.
  const plausibleReset = resetsAtMs !== undefined && resetsAtMs > 0 && resetsAtMs < nowMs + PROVIDER_QUOTA_MAX_RESET_AHEAD_MS;
  return {
    status: status as ProviderQuotaObservation["status"],
    ...(utilization !== undefined && utilization >= 0 ? { utilization } : {}),
    ...(surpassedThreshold !== undefined && surpassedThreshold >= 0 ? { surpassedThreshold } : {}),
    ...(rateLimitType ? { rateLimitType } : {}),
    ...(plausibleReset ? { resetsAtMs } : {}),
  };
}

function withDefined(attrs: Record<string, unknown>): TelemetryAttrs {
  return Object.fromEntries(Object.entries(attrs).filter(([, value]) => value !== undefined)) as TelemetryAttrs;
}

function collectNumericFields(value: unknown, fields: Record<string, string>): TelemetryAttrs {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const attrs: TelemetryAttrs = {};
  for (const [sourceKey, attrKey] of Object.entries(fields)) {
    const numberValue = finiteNumber((value as Record<string, unknown>)[sourceKey]);
    if (numberValue !== undefined) attrs[attrKey] = numberValue;
  }
  return attrs;
}

function collectModelUsageAttrs(value: unknown): TelemetryAttrs {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};

  const sanitized: Record<string, Record<string, number>> = {};
  const aggregate: Record<string, number> = {};
  const knownNumericFields = [
    "inputTokens",
    "outputTokens",
    "cacheReadInputTokens",
    "cacheCreationInputTokens",
    "webSearchRequests",
    "costUSD",
    "contextWindow",
    "maxOutputTokens",
  ];

  for (const [modelName, rawUsage] of Object.entries(value)) {
    if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) continue;
    const modelUsage: Record<string, number> = {};
    for (const field of knownNumericFields) {
      const numberValue = finiteNumber((rawUsage as Record<string, unknown>)[field]);
      if (numberValue === undefined) continue;
      modelUsage[field] = numberValue;
      const aggregateKey = field === "costUSD" ? "costUsd" : field;
      if (field === "contextWindow" || field === "maxOutputTokens") {
        aggregate[aggregateKey] = Math.max(aggregate[aggregateKey] ?? 0, numberValue);
      } else {
        aggregate[aggregateKey] = (aggregate[aggregateKey] ?? 0) + numberValue;
      }
    }
    if (Object.keys(modelUsage).length > 0) sanitized[modelName] = modelUsage;
  }

  const modelNames = Object.keys(sanitized).sort();
  if (modelNames.length === 0) return {};

  const orderedSanitized = Object.fromEntries(modelNames.map((modelName) => [modelName, sanitized[modelName]]));
  return withDefined({
    modelUsageModelCount: modelNames.length,
    modelUsageModels: modelNames.join(","),
    modelUsageJson: JSON.stringify(orderedSanitized),
    modelUsageInputTokens: aggregate.inputTokens,
    modelUsageOutputTokens: aggregate.outputTokens,
    modelUsageCachedInputTokens: aggregate.cacheReadInputTokens,
    modelUsageCacheCreationInputTokens: aggregate.cacheCreationInputTokens,
    modelUsageWebSearchRequests: aggregate.webSearchRequests,
    modelUsageCostUsd: aggregate.costUsd,
    modelUsageMaxContextWindow: aggregate.contextWindow,
    modelUsageMaxOutputTokens: aggregate.maxOutputTokens,
  });
}

/** input + cache read + cache write of one request's `usage`: the context that request carried; null when absent. */
function claudeRequestContextTokens(usage: unknown): number | null {
  if (!usage || typeof usage !== "object") return null;
  const record = usage as Record<string, unknown>;
  const parts = [record.input_tokens, record.cache_read_input_tokens, record.cache_creation_input_tokens].map(finiteNumber);
  if (parts.every((part) => part === undefined)) return null;
  return parts.reduce<number>((sum, part) => sum + (part ?? 0), 0);
}

function parseClaudeResultUsageTelemetry(
  event: Record<string, any>,
  sessionId: string | null,
): Extract<ParsedEvent, { kind: "telemetry" }> | null {
  const usage = event.usage && typeof event.usage === "object" ? event.usage : undefined;
  const totalCostUsd = finiteNumber(event.total_cost_usd);
  const modelUsageAttrs = collectModelUsageAttrs(event.modelUsage);
  const hasTelemetrySource = usage !== undefined || totalCostUsd !== undefined || Object.keys(modelUsageAttrs).length > 0;
  if (!hasTelemetrySource) return null;

  const inputTokens = finiteNumber(usage?.input_tokens);
  const outputTokens = finiteNumber(usage?.output_tokens);
  const cachedInputTokens = finiteNumber(usage?.cache_read_input_tokens);
  const cacheCreationInputTokens = finiteNumber(usage?.cache_creation_input_tokens);

  const attrs: TelemetryAttrs = {
    ...withDefined({
      totalCostUsd,
      durationMs: finiteNumber(event.duration_ms),
      durationApiMs: finiteNumber(event.duration_api_ms),
      numTurns: finiteNumber(event.num_turns),
      resultSubtype: finiteString(event.subtype),
      stopReason: finiteString(event.stop_reason),
      resultIsError: typeof event.is_error === "boolean" ? event.is_error : undefined,
      fastModeState: finiteString(event.fast_mode_state),
      permissionDenialsCount: Array.isArray(event.permission_denials) ? event.permission_denials.length : undefined,
      serviceTier: finiteString(usage?.service_tier),
      inferenceGeo: finiteString(usage?.inference_geo),
      usageSpeed: finiteString(usage?.speed),
      usageIterationsCount: Array.isArray(usage?.iterations) ? usage.iterations.length : undefined,
    }),
    ...collectNumericFields(usage?.server_tool_use, {
      web_search_requests: "serverToolUseWebSearchRequests",
      web_fetch_requests: "serverToolUseWebFetchRequests",
    }),
    ...collectNumericFields(usage?.cache_creation, {
      ephemeral_1h_input_tokens: "cacheCreationEphemeral1hInputTokens",
      ephemeral_5m_input_tokens: "cacheCreationEphemeral5mInputTokens",
    }),
    ...modelUsageAttrs,
  };
  if (inputTokens !== undefined) attrs.inputTokens = inputTokens;
  if (outputTokens !== undefined) attrs.outputTokens = outputTokens;
  if (cachedInputTokens !== undefined) attrs.cachedInputTokens = cachedInputTokens;
  if (cacheCreationInputTokens !== undefined) attrs.cacheCreationInputTokens = cacheCreationInputTokens;

  const tokenComponents = [inputTokens, outputTokens, cachedInputTokens, cacheCreationInputTokens];
  const totalTokens = tokenComponents
    .reduce<number>((sum, value) => sum + (value ?? 0), 0);
  if (tokenComponents.some((value) => value !== undefined)) attrs.totalTokens = totalTokens;

  if (Object.keys(attrs).length === 0) return null;

  return {
    kind: "telemetry",
    name: "token_usage",
    source: "claude_result_usage",
    usageKind: "per_turn",
    ...(sessionId ? { sessionId } : {}),
    ...(typeof event.uuid === "string" && event.uuid ? { runtimeResultId: event.uuid } : {}),
    attrs,
  };
}

/**
 * A refusal (`stop_reason: "refusal"`) as the turn's one error: Raft's fixed
 * words, never the CLI's notice or the model's text, with the typed marker the
 * daemon decides on (no fence, no delivery backoff).
 *
 * Claude Code 2.1.322 (bundled bin/claude.exe): on a refusal it appends a
 * synthetic API-error assistant message (`isApiErrorMessage: true`,
 * `error: "invalid_request"`, `message.stop_reason: "refusal"`,
 * `message.stop_details: { type: "refusal", category, explanation, ... }`,
 * text "API Error: ... can't respond to this message ..."), then a `result`
 * with `subtype: "success"`, `is_error: true` (the last assistant message was
 * an API error), `stop_reason: "refusal"`, the notice as `result`, and no
 * `stop_details`. It may first retry on a fallback model, which shows no
 * refusal at all.
 */
function modelRefusalError(): Extract<ParsedEvent, { kind: "error" }> {
  return {
    kind: "error",
    message: RUNTIME_MODEL_REFUSAL_MESSAGE,
    nativeReasonPresent: true,
    reasonProvenance: "runtime_error_event",
    modelRefusal: true,
  };
}

export class ClaudeEventNormalizer {
  constructor(private readonly nowMs: () => number = () => Date.now()) {}

  private currentSession: string | null = null;
  private lastRateLimit: ClaudeRateLimitObservation | null = null;
  // task #379: set when this turn's assistant message already reported a
  // runtime-declared API error, so the turn's `result` does not count it twice.
  private turnApiErrorReported = false;
  // #proj-runtime:#148: track whether this turn produced any real model output
  // or work (text, thinking, tool_use, tool_result, compaction, subagent task)
  // so a zero-usage `subtype: "success"` turn with no output is surfaced as a
  // runtime error rather than silently returning to idle.
  private turnModelOutputObserved = false;
  // Informational `<synthetic>` assistant messages (e.g. "No response
  // requested.") stay out of model output (never falsely resetting error
  // fences) while preserving clean completion when `result.is_error !== true`.
  private turnSyntheticInfoObserved = false;
  private lastSyntheticAssistantText: string | null = null;
  // #triage:#484: Claude Code can emit an input-too-large assistant error line
  // while compacting and then retry and recover with `compact_boundary`. Hold
  // that error until either `compact_boundary` / normal output discards it or
  // an error `result` flushes it.
  private compacting = false;
  private deferredCompactionError: Extract<ParsedEvent, { kind: "error" }> | null = null;
  /**
   * #proj-runtime:#54: the context the main agent's last model request carried
   * (input + cache read + cache write of that request's `usage`). The result's
   * usage is summed over every request of the turn, so it can't tell how big
   * the context is now; this one can.
   */
  private lastRequestContextTokens: number | null = null;
  /** task #25 step 2: the daemon asked to interrupt this turn; its failed result is the interrupt, not an error. */
  private interruptRequested = false;
  /**
   * Agent typing line: the main agent's streaming `tool_use` blocks by content
   * index (`content_block_start` names the id; `input_json_delta` carries the
   * arguments), reset by each `message_start`.
   */
  private streamingToolUseIds = new Map<number, string>();
  private readonly sendIntentScanner = new SendIntentArgumentScanner();
  /**
   * The kind `task_started` named for each task that is not a sub-agent: its
   * progress and notification envelopes name no `task_type`. Forgotten at the
   * task's notification.
   */
  private readonly nonAgentTasks = new Map<string, "command" | "mcp_task" | "other">();

  noteInterruptRequested(): void {
    this.interruptRequested = true;
  }

  get currentSessionId(): string | null {
    return this.currentSession;
  }

  normalizeLine(line: string): ParsedEvent[] {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return [];
    }

    const events: ParsedEvent[] = [];
    const eventSessionId = finiteString(event.session_id);
    if (eventSessionId) {
      if (eventSessionId !== this.currentSession) {
        // task #379: rate-limit observations and per-turn error state belong
        // to one session; another session must not inherit them.
        this.lastRateLimit = null;
        this.turnApiErrorReported = false;
        this.turnModelOutputObserved = false;
        this.turnSyntheticInfoObserved = false;
        this.lastSyntheticAssistantText = null;
        this.compacting = false;
        this.deferredCompactionError = null;
      }
      this.currentSession = eventSessionId;
    }

    const pushResultError = (message: Record<string, any>, fallback: string) => {
      const providerError = message.is_error === true ? claudeProviderError(message) : undefined;
      // #proj-runtime:#66: a result that ends on the account's usage limit
      // with no assistant line before it (the result repeats `api_error`).
      const apiErrorLimit = message.is_error === true ? claudeApiErrorLimit(message) : undefined;
      const providerLimit = apiErrorLimit?.usageLimitReached
        ? classifyClaudeProviderLimit("rate_limit", collectResultErrorDetail(message, ""), this.lastRateLimit, this.nowMs(), apiErrorLimit)
        : undefined;
      const rawDetail = collectResultErrorDetail(message, "");
      const hasNativeReason = rawDetail.length > 0;
      events.push({
        kind: "error",
        message: hasNativeReason ? rawDetail : fallback,
        ...(!hasNativeReason && fallback === "Execution failed" && !providerError && !providerLimit
          ? { nativeReasonPresent: false, reasonProvenance: "daemon_fallback" as const }
          : {}),
        ...(providerLimit ? { providerLimit } : {}),
        ...(providerError ? { providerError } : {}),
      });
    };

    switch (event.type) {
      case "rate_limit_event": {
        const info = event.rate_limit_info && typeof event.rate_limit_info === "object"
          ? event.rate_limit_info
          : {};
        const status = finiteString(info.status);
        if (status) {
          const rawRateLimitType = finiteString(info.rateLimitType);
          this.lastRateLimit = { status, resetsAtSec: finiteNumber(info.resetsAt), rateLimitType: knownRateLimitType(rawRateLimitType), ...(rawRateLimitType ? { rawRateLimitType } : {}) };
        }
        const providerQuota = parseClaudeRateLimitInfo(event.rate_limit_info, this.nowMs());
        events.push({
          kind: "telemetry",
          name: "rate_limits",
          source: "claude_rate_limit_event",
          sessionId: eventSessionId ?? undefined,
          attrs: withDefined({
            status: finiteString(info.status),
            resetsAt: finiteNumber(info.resetsAt),
            rateLimitType: finiteString(info.rateLimitType),
            overageStatus: finiteString(info.overageStatus),
            isUsingOverage: typeof info.isUsingOverage === "boolean" ? info.isUsingOverage : undefined,
          }),
          ...(providerQuota ? { providerQuota } : {}),
        });
        break;
      }

      case "system":
        if (event.subtype === "init" && eventSessionId) {
          events.push({ kind: "session_init", sessionId: eventSessionId });
        }
        // Black-box Claude CLI evidence on 2.1.107 emits:
        // - { type: "system", subtype: "status", status: "compacting" }
        // - { type: "system", subtype: "compact_boundary", ... }
        // We keep the parser narrow to those live-stream seams to avoid
        // double-emitting finish events from intermediate status updates.
        if (event.subtype === "status" && event.status === "compacting") {
          if (!extractSubagentLineage(event)) this.compacting = true;
          events.push({ kind: "compaction_started" });
        }
        if (event.subtype === "status" && event.status === "requesting") {
          events.push({
            kind: "internal_progress",
            source: "claude_system_status",
            itemType: "requesting",
            payloadBytes: Buffer.byteLength(line, "utf8"),
          });
        }
        if (event.subtype === "compact_boundary") {
          // `compact_metadata` (2.1.x): `{ trigger, pre_tokens, post_tokens?, duration_ms? }`.
          const metadata = event.compact_metadata && typeof event.compact_metadata === "object" ? event.compact_metadata as Record<string, unknown> : null;
          const before = nonNegativeInteger(metadata?.pre_tokens);
          const after = nonNegativeInteger(metadata?.post_tokens);
          // #proj-runtime:#67: the last request's context is gone with the
          // compaction; what it left (when reported) is the context now.
          if (!extractSubagentLineage(event)) {
            this.lastRequestContextTokens = after ?? null;
            this.compacting = false;
            this.deferredCompactionError = null;
          }
          events.push({
            kind: "compaction_finished",
            ...(before !== undefined ? { contextBeforeTokens: before } : {}),
            ...(after !== undefined ? { contextAfterTokens: after } : {}),
          });
          this.turnModelOutputObserved = true;
        }
        // Subagent (Claude `Agent` tool) lifecycle envelopes. These carry no
        // content rows of their own — the inner subagent assistant/user rows
        // arrive separately with parent_tool_use_id — so they become a
        // subagent-marked progress signal keyed on the closed lifecycle ids.
        // (APM 1.6 6b). No raw prompt/output is read.
        {
          const phase = typeof event.subtype === "string" ? taskLifecyclePhase(event.subtype) : null;
          if (phase) {
            const taskId = finiteString(event.task_id);
            const namedKind = taskKindFromType(event.task_type);
            const taskKind = namedKind ?? (taskId ? this.nonAgentTasks.get(taskId) : undefined);
            if (taskId && phase === "started" && (taskKind === "command" || taskKind === "mcp_task" || taskKind === "other")) this.nonAgentTasks.set(taskId, taskKind);
            // Forgotten only at the end the daemon takes as one (a closed status).
            if (taskId && phase === "notification" && taskNotificationStatus(event.status)) this.nonAgentTasks.delete(taskId);
            events.push({
              kind: "subagent_progress",
              source: "claude_task_lifecycle",
              phase,
              ...(taskKind ? { taskKind } : {}),
              ...(finiteString(event.task_id) ? { taskId: finiteString(event.task_id)! } : {}),
              // `system` task-lifecycle envelopes carry the outer Agent tool id
              // as `tool_use_id`; belt-and-suspenders fall back to
              // `parent_tool_use_id` in case a Claude version names it that way
              // on the envelope (confirmed field name = tool_use_id, @Huarong).
              ...(finiteString(event.tool_use_id) ?? finiteString(event.parent_tool_use_id)
                ? { parentToolUseId: (finiteString(event.tool_use_id) ?? finiteString(event.parent_tool_use_id))! }
                : {}),
              ...(finiteString(event.subagent_type) ? { subagentType: finiteString(event.subagent_type)! } : {}),
              ...(phase === "notification" && taskNotificationStatus(event.status) ? { taskStatus: taskNotificationStatus(event.status)! } : {}),
              ...(finiteString(event.last_tool_name) ? { lastToolName: finiteString(event.last_tool_name)! } : {}),
              payloadBytes: Buffer.byteLength(line, "utf8"),
            });
            this.turnModelOutputObserved = true;
          }
        }
        break;

      case "stream_event": {
        events.push({
          kind: "internal_progress",
          source: "claude_stream_event",
          itemType: typeof event.event?.type === "string" && event.event.type.length > 0
            ? event.event.type
            : "unknown",
          payloadBytes: Buffer.byteLength(line, "utf8"),
        });
        const sendIntent = this.scanStreamEventForSendIntent(event);
        if (sendIntent) events.push(sendIntent);
        break;
      }

      case "assistant": {
        const content = event.message?.content;
        // Inner subagent assistant rows carry EXPLICIT lineage; preserve it on
        // the emitted content events so the daemon marks them as subagent
        // activity (APM 1.6 6b). Absent lineage → flat, ordinary events.
        const subagent = extractSubagentLineage(event);
        if (!subagent) {
          const requestContext = claudeRequestContextTokens(event.message?.usage);
          if (requestContext !== null) this.lastRequestContextTokens = requestContext;
        }
        const withLineage = subagent ? { subagent } : {};
        if (Array.isArray(content)) {
          const hasToolUse = content.some((block) => block?.type === "tool_use");
          // task #379: Claude Code marks an assistant message that wraps an
          // API error (usage limit, auth, overload, ...) with a top-level SDK
          // `error` field; its text is a CLI-generated notice, not model
          // output, so it must not count as runtime progress.
          const sdkError = !hasToolUse && !subagent && typeof event.error === "string" && event.error
            ? event.error
            : null;
          const isApiErrorMessage = !hasToolUse && !subagent && event.is_api_error_message === true;
          const syntheticAssistant = !hasToolUse && !subagent && event.message?.model === "<synthetic>";
          const accountProblem = (sdkError || isApiErrorMessage) ? classifyClaudeAccountProblem(claudeApiErrorCodes(event)) : null;
          const providerError = (sdkError || isApiErrorMessage) ? claudeProviderError(event) : undefined;
          // A refusal (see `modelRefusalError`): the CLI's notice is not
          // shown; the turn's one error is the fixed refusal error. A main
          // agent's message only: a sub-agent's refusal reaches it as a tool result.
          const refusal = !subagent && event.message?.stop_reason === "refusal";
          const refusalNotice = refusal && (sdkError !== null || event.is_api_error_message === true);
          let assistantFrameErrorEmitted = false;
          for (const block of content) {
            if (block.type === "thinking" && block.thinking) {
              this.turnModelOutputObserved = true;
              events.push({ kind: "thinking", text: block.thinking, ...withLineage });
            } else if (block.type === "text" && block.text) {
              if (refusalNotice) continue;
              if (accountProblem) {
                if (this.turnApiErrorReported) continue;
                this.compacting = false;
                this.deferredCompactionError = null;
                this.turnApiErrorReported = true;
                events.push({
                  kind: "error",
                  message: CREDENTIAL_PROBLEM_MESSAGES[accountProblem],
                  nativeReasonPresent: true,
                  reasonProvenance: "runtime_error_event",
                  ...(providerError ? { providerError } : {}),
                });
              } else if (sdkError) {
                if (assistantFrameErrorEmitted) continue;
                const providerLimit = classifyClaudeProviderLimit(sdkError, block.text, this.lastRateLimit, this.nowMs(), claudeApiErrorLimit(event));
                const errorEvent: Extract<ParsedEvent, { kind: "error" }> = {
                  kind: "error",
                  message: block.text,
                  nativeReasonPresent: true,
                  reasonProvenance: "runtime_error_event",
                  ...(providerLimit ? { providerLimit } : {}),
                  ...(providerError ? { providerError } : {}),
                };
                if (this.compacting && !providerLimit && isClaudeCompactionInputTooLargeError(block.text)) {
                  this.deferredCompactionError = errorEvent;
                  assistantFrameErrorEmitted = true;
                } else {
                  this.compacting = false;
                  this.deferredCompactionError = null;
                  this.turnApiErrorReported = true;
                  assistantFrameErrorEmitted = true;
                  events.push(errorEvent);
                }
              } else if (isApiErrorMessage) {
                if (assistantFrameErrorEmitted) continue;
                // #proj-runtime:#148: Claude Code's `is_api_error_message: true`
                // frames can arrive without a top-level `error` field. Emit them
                // as runtime errors, never as model `text`, so they cannot mark
                // turn progress and wipe out the fingerprint fence / backoff at
                // `turn_end`.
                const apiErrorLimit = claudeApiErrorLimit(event);
                const providerLimit = apiErrorLimit?.usageLimitReached
                  ? classifyClaudeProviderLimit("rate_limit", block.text, this.lastRateLimit, this.nowMs(), apiErrorLimit)
                  : undefined;
                const errorEvent: Extract<ParsedEvent, { kind: "error" }> = {
                  kind: "error",
                  message: block.text,
                  nativeReasonPresent: true,
                  reasonProvenance: "runtime_error_event",
                  ...(providerLimit ? { providerLimit } : {}),
                  ...(providerError ? { providerError } : {}),
                };
                if (this.compacting && !providerLimit && isClaudeCompactionInputTooLargeError(block.text)) {
                  this.deferredCompactionError = errorEvent;
                  assistantFrameErrorEmitted = true;
                } else {
                  this.compacting = false;
                  this.deferredCompactionError = null;
                  this.turnApiErrorReported = true;
                  assistantFrameErrorEmitted = true;
                  events.push(errorEvent);
                }
              } else if (isProviderApiFailureText(block.text, hasToolUse)) {
                const errorEvent: Extract<ParsedEvent, { kind: "error" }> = { kind: "error", message: block.text };
                if (!subagent && this.compacting && isClaudeCompactionInputTooLargeError(block.text)) {
                  this.deferredCompactionError = errorEvent;
                } else {
                  if (!subagent) {
                    this.compacting = false;
                    this.deferredCompactionError = null;
                    // #proj-runtime:#139: the assistant message already reported this
                    // turn's provider API error; mark it so the turn's `result`
                    // (`is_error: true`) does not emit a second identical error event
                    // and prematurely trip the 3/3 fingerprint fence.
                    this.turnApiErrorReported = true;
                  }
                  events.push(errorEvent);
                }
              } else if (syntheticAssistant) {
                // Keep `<synthetic>` CLI notices out of model `text` (matching
                // OAR `claudeSyntheticAssistant`): if `result` has `is_error: true`,
                // `result` reports the failure without fake model progress resetting
                // the fence; if `is_error !== true` (e.g. "No response requested."),
                // the turn stays a clean completion.
                if (block.text.trim().length > 0) {
                  this.turnSyntheticInfoObserved = true;
                  this.lastSyntheticAssistantText = block.text.trim();
                }
              } else {
                if (!subagent) {
                  this.compacting = false;
                  this.deferredCompactionError = null;
                }
                if (block.text.trim().length > 0) {
                  this.turnModelOutputObserved = true;
                  events.push({ kind: "text", text: block.text, ...withLineage });
                }
              }
            } else if (block.type === "tool_use") {
              if (!subagent) {
                this.compacting = false;
                this.deferredCompactionError = null;
              }
              this.turnModelOutputObserved = true;
              events.push({
                kind: "tool_call",
                name: block.name || "unknown_tool",
                input: block.input,
                ...(typeof block.id === "string" && block.id ? { callId: block.id } : {}),
                ...withLineage,
              });
            }
          }
          if (refusal && !this.turnApiErrorReported) {
            this.compacting = false;
            this.deferredCompactionError = null;
            this.turnApiErrorReported = true;
            events.push(modelRefusalError());
          }
        }
        break;
      }

      case "user": {
        const content = event.message?.content;
        const subagent = extractSubagentLineage(event);
        const withLineage = subagent ? { subagent } : {};
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === "tool_result") {
              this.turnModelOutputObserved = true;
              events.push({
                kind: "tool_output",
                name: block.name || block.tool_use_id || "tool_result",
                ...(typeof block.tool_use_id === "string" && block.tool_use_id ? { callId: block.tool_use_id } : {}),
                ...claudeToolResultOutcome(block),
                ...withLineage,
              });
            }
          }
        }
        break;
      }

      case "result": {
        const subtype = typeof event.subtype === "string" ? event.subtype : "success";
        const stopReason = typeof event.stop_reason === "string" ? event.stop_reason : null;
        const resultSessionId = eventSessionId ?? this.currentSession;
        const usageTelemetry = parseClaudeResultUsageTelemetry(event, resultSessionId);
        if (usageTelemetry && this.lastRequestContextTokens !== null && usageTelemetry.kind === "telemetry") {
          usageTelemetry.attrs.lastRequestContextTokens = this.lastRequestContextTokens;
        }
        const isMaxTokenError = stopReason === "max_tokens" &&
          (event.is_error === true || subtype !== "success");
        // task #379: the assistant message already reported this turn's API
        // error; the generic result failure is the same fact, not a second one.
        const apiErrorAlreadyReported = this.turnApiErrorReported;
        this.turnApiErrorReported = false;
        const turnHadModelOutput = this.turnModelOutputObserved;
        this.turnModelOutputObserved = false;
        const turnHadSyntheticInfo = this.turnSyntheticInfoObserved;
        this.turnSyntheticInfoObserved = false;
        const syntheticAssistantFallback = this.lastSyntheticAssistantText;
        this.lastSyntheticAssistantText = null;
        const deferredCompactionError = this.deferredCompactionError;
        this.compacting = false;
        this.deferredCompactionError = null;
        const wasInterruptRequested = this.interruptRequested;
        const interrupted = wasInterruptRequested && subtype !== "success";
        this.interruptRequested = false;
        if (interrupted) {
          if (usageTelemetry) events.push(usageTelemetry);
          events.push({ kind: "turn_end", sessionId: resultSessionId || undefined, interrupted: true });
          break;
        }

        // #proj-raft-computer:#68: a result whose typed API error is an
        // account problem, with no assistant line before it: the same fixed text.
        const resultAccountProblem = event.is_error === true && !apiErrorAlreadyReported
          ? classifyClaudeAccountProblem(claudeApiErrorCodes(event))
          : null;
        const resultProviderError = resultAccountProblem ? claudeProviderError(event) : undefined;
        // A refusal, whatever `is_error` says (the CLI sets it for its
        // refusal notice): the fixed refusal error, never the generic result
        // error, and once per turn (see `modelRefusalError`). Only a `success`
        // result: the result's stop_reason is the last one the stream saw, so
        // an execution, budget or max-turns stop after a refusal keeps its own
        // error (with its fence and backoff).
        if (stopReason === "refusal" && subtype === "success") {
          if (!apiErrorAlreadyReported) events.push(modelRefusalError());
        } else {
          switch (subtype) {
            case "success":
              if (resultAccountProblem) {
                events.push({
                  kind: "error",
                  message: CREDENTIAL_PROBLEM_MESSAGES[resultAccountProblem],
                  nativeReasonPresent: true,
                  reasonProvenance: "runtime_error_event",
                  ...(resultProviderError ? { providerError: resultProviderError } : {}),
                });
              } else if (event.is_error) {
                if (deferredCompactionError) {
                  if (shouldPreferResultErrorOverDeferredCompaction(event)) {
                    pushResultError(event, syntheticAssistantFallback || "Execution failed");
                  } else {
                    events.push(deferredCompactionError);
                  }
                } else if (!apiErrorAlreadyReported) {
                  pushResultError(event, syntheticAssistantFallback || "Execution failed");
                }
              } else if (!apiErrorAlreadyReported && !wasInterruptRequested && !turnHadModelOutput && !turnHadSyntheticInfo) {
                const emptyTurn = inspectClaudeZeroUsageEmptyResult(event, collectResultErrorDetail(event, ""));
                if (emptyTurn) {
                  if (deferredCompactionError && !emptyTurn.metadata.resultTextPresent) {
                    events.push(deferredCompactionError);
                  } else {
                    events.push({
                      kind: "error",
                      message: emptyTurn.message,
                      nativeReasonPresent: emptyTurn.metadata.resultTextPresent,
                      reasonProvenance: emptyTurn.metadata.resultTextPresent ? "runtime_error_event" : "daemon_fallback",
                      zeroUsageEmptyTurn: emptyTurn.metadata,
                    });
                  }
                }
              }
              break;

            case "error_during_execution":
              if (stopReason !== "max_tokens" || isMaxTokenError) {
                if (deferredCompactionError) {
                  if (shouldPreferResultErrorOverDeferredCompaction(event)) {
                    pushResultError(event, "Execution failed");
                  } else {
                    events.push(deferredCompactionError);
                  }
                } else if (!apiErrorAlreadyReported) {
                  pushResultError(event, "Execution failed");
                }
              }
              break;

            case "error_max_budget_usd":
              pushResultError(event, "Budget limit exceeded");
              break;

            case "error_max_turns":
              pushResultError(event, "Max turns exceeded");
              break;

            case "error_max_structured_output_retries":
              pushResultError(event, "Structured output retries exceeded");
              break;
          }
        }
        if (usageTelemetry) events.push(usageTelemetry);
        events.push({ kind: "turn_end", sessionId: resultSessionId || undefined });
        break;
      }
    }

    return events;
  }

  /**
   * Agent typing line: a `raft message send` target in the main agent's
   * streaming Bash arguments. A subagent's stream (explicit
   * `parent_tool_use_id`) is not the agent speaking for itself and is skipped.
   */
  private scanStreamEventForSendIntent(row: Record<string, unknown>): Extract<ParsedEvent, { kind: "send_intent" }> | null {
    if (extractSubagentLineage(row)) return null;
    const streamEvent = row.event as ClaudeStreamEvent | null | undefined;
    if (!streamEvent || typeof streamEvent !== "object") return null;
    switch (streamEvent.type) {
      case "message_start":
        this.streamingToolUseIds.clear();
        return null;
      case "content_block_start": {
        const block = streamEvent.content_block;
        if (typeof streamEvent.index !== "number" || block?.type !== "tool_use") return null;
        const id = finiteString(block.id);
        if (!id) return null;
        this.streamingToolUseIds.set(streamEvent.index, id);
        // Registers the name; an input already present at start is `{}`.
        return this.sendIntentScanner.append(id, finiteString(block.name), undefined);
      }
      case "content_block_delta": {
        const delta = streamEvent.delta;
        if (typeof streamEvent.index !== "number" || delta?.type !== "input_json_delta") return null;
        const id = this.streamingToolUseIds.get(streamEvent.index);
        if (!id || typeof delta.partial_json !== "string") return null;
        return this.sendIntentScanner.append(id, undefined, delta.partial_json);
      }
      case "content_block_stop":
        if (typeof streamEvent.index === "number") this.streamingToolUseIds.delete(streamEvent.index);
        return null;
      default:
        return null;
    }
  }
}

/**
 * Whether a tool_result means the tool call itself failed. Claude Code reports
 * a Bash command that exited non-zero as `is_error: true` with the content
 * starting "Exit code N": the command ran, so that is `ok: true` with the exit
 * code. Any other error result is a failed call.
 *
 * FRAGILE: Claude Code has no structured exit code on tool_result, so this
 * matches its text. If the wording changes, every non-zero Bash exit falls back
 * to `ok: false` (a run with failing tests would show as failed steps). The
 * format is pinned by the "Exit code N format" test in
 * claudeEventNormalizer.test.ts; update both together.
 */
export function claudeToolResultOutcome(block: { is_error?: unknown; content?: unknown }): { ok?: boolean; exitCode?: number } {
  // `is_error` defaults to false in the Messages API.
  if (block.is_error !== true) return { ok: true };
  const text = typeof block.content === "string"
    ? block.content
    : Array.isArray(block.content)
      ? block.content.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("")
      : "";
  const exit = /^Exit code (\d+)\b/.exec(text);
  return exit ? { ok: true, exitCode: Number(exit[1]) } : { ok: false };
}
