import {
  boundedRuntimeErrorDetail,
  FAILED_TURN_MAX_TARGETS,
  FAILED_TURN_MAX_TRIGGER_MESSAGE_IDS_PER_TARGET,
  FAILED_TURN_RESET_MAX_AHEAD_MS,
  isFailedTurnFailureClass,
  raftOneLineValue,
  type AgentMessage,
  type AgentRetryTurnFrame,
  type FailedTurnFailureClass,
  type FailedTurnTarget,
} from "@botiverse/raft-shared";
import { buildRuntimeErrorDiagnosticEnvelope, scrubRuntimeErrorDiagnosticText } from "./runtimeErrorDiagnostics";
import type { RuntimeErrorProviderLimit } from "./runtimeErrorDeliveryPolicy";

export type FailedTurnProviderLimitKind = RuntimeErrorProviderLimit["kind"];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/**
 * Extract conversation targets (UUIDs only — never message text) from delivered
 * chat messages that woke or steered a runtime turn.
 *
 * Thread messages carry `channel_id` (the thread channel UUID); the server
 * normalizes thread channel IDs to `(parentChannelId, parentMessageId)` on ingest.
 */
export function extractFailedTurnTargets(messages: readonly AgentMessage[]): FailedTurnTarget[] {
  const byKey = new Map<string, FailedTurnTarget>();
  for (const msg of messages) {
    if (!msg || !isUuid(msg.channel_id)) continue;
    const channelId = msg.channel_id.trim();
    const key = `${channelId}:`;
    let existing = byKey.get(key);
    if (!existing) {
      if (byKey.size >= FAILED_TURN_MAX_TARGETS) continue;
      existing = {
        channelId,
        parentMessageId: null,
        triggerMessageIds: [],
      };
      byKey.set(key, existing);
    }
    if (isUuid(msg.message_id)) {
      const mid = msg.message_id.trim();
      if (
        existing.triggerMessageIds.length < FAILED_TURN_MAX_TRIGGER_MESSAGE_IDS_PER_TARGET
        && !existing.triggerMessageIds.includes(mid)
      ) {
        existing.triggerMessageIds.push(mid);
      }
    }
  }
  return [...byKey.values()];
}

/** Merge two target lists (e.g. initial turn messages + steered messages), preserving order and caps. */
export function mergeFailedTurnTargets(
  base: readonly FailedTurnTarget[],
  extra: readonly FailedTurnTarget[],
): FailedTurnTarget[] {
  if (extra.length === 0) return base.map((t) => ({ ...t, triggerMessageIds: [...t.triggerMessageIds] }));
  const byKey = new Map<string, FailedTurnTarget>();
  for (const list of [base, extra]) {
    for (const target of list) {
      if (!isUuid(target.channelId)) continue;
      const channelId = target.channelId.trim();
      const parentMessageId = isUuid(target.parentMessageId) ? target.parentMessageId.trim() : null;
      const key = `${channelId}:${parentMessageId ?? ""}`;
      let existing = byKey.get(key);
      if (!existing) {
        if (byKey.size >= FAILED_TURN_MAX_TARGETS) continue;
        existing = { channelId, parentMessageId, triggerMessageIds: [] };
        byKey.set(key, existing);
      }
      for (const mid of target.triggerMessageIds) {
        if (!isUuid(mid)) continue;
        const cleanMid = mid.trim();
        if (
          existing.triggerMessageIds.length < FAILED_TURN_MAX_TRIGGER_MESSAGE_IDS_PER_TARGET
          && !existing.triggerMessageIds.includes(cleanMid)
        ) {
          existing.triggerMessageIds.push(cleanMid);
        }
      }
    }
  }
  return [...byKey.values()];
}

export interface ClassifyFailedTurnInput {
  /** True when the turn was intentionally interrupted/aborted by user or daemon stop. */
  interrupted?: boolean;
  /** Structured/pre-classified error class (e.g. from providerErrorCodeClass or OAR failure code). */
  errorClass?: string | null;
  /** Raw runtime error detail text (scrubbed before emitting). */
  rawMessage?: string | null;
  /** Active provider-limit state observed for this failure, if any. */
  providerLimitKind?: FailedTurnProviderLimitKind | null;
  /** Known reset timestamp (epoch ms) for a quota_exhausted limit, if any. */
  providerLimitUntilMs?: number | null;
  /** True when the daemon classified this failure as an invalid credential hold. */
  credentialInvalid?: boolean;
  nowMs?: number;
}

export interface ClassifiedFailedTurnFailure {
  failureClass: FailedTurnFailureClass;
  resetsAt: string | null;
  rawDetail: string | null;
}

const ABORTED_CLASS_RE = /^(?:AbortError|OperationAbortedError|aborted|cancelled|canceled|interrupted)$/i;
const MESSAGE_TOO_LARGE_RE = /\b(?:message_too_large|message too large|payload too large|request entity too large|413)\b/i;
const INPUT_TOO_LARGE_TEXT_RE = /\bprompt is too long\b|\bconversation too long\b|\bexceed(?:s)?\s+(?:the\s+)?context\s+limit\b|\bcontext[_\s]+length[_\s]+exceeded\b/i;
const MODEL_CONFIG_TEXT_RE = /\bissue with the selected model\b|\bnot_found_error\b[^.\n]{0,80}\bmodel\b|\bmodel\b[^.\n]{0,80}\b(?:not found|does not exist|doesn't exist|not supported|not available|(?<!\btemporarily\s+)unavailable|invalid)\b|\b(?:unsupported|unknown|invalid)\s+model\b/i;
const TIMEOUT_TEXT_RE = /\b(?:ETIMEDOUT|timeout|timed out)\b/i;
const CONNECTION_TEXT_RE = /\b(?:ECONNRESET|EPIPE|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNABORTED)\b|\bUnable to connect to API\b|\bconnection error\b|\bsocket hang up\b|\bfetch failed\b/i;

function mapCandidateToFailureClass(candidate: string): FailedTurnFailureClass | null {
  if (!candidate) return null;
  if (isFailedTurnFailureClass(candidate)) return candidate;
  const lower = candidate.toLowerCase();
  if (lower === "auth" || lower === "authentication" || lower === "unauthorized" || lower === "credential_invalid") {
    return "AuthError";
  }
  if (lower === "billing" || lower === "insufficient_credits" || lower === "payment_required") {
    return "BillingError";
  }
  if (lower === "model_config" || lower === "model_unavailable" || lower === "model_not_found") {
    return "ModelConfigError";
  }
  if (lower === "input_too_large" || lower === "context_length_exceeded" || lower === "prompt_too_long") {
    return "InputTooLargeError";
  }
  if (lower === "rate_limit" || lower === "rate_limited") {
    return "RateLimitError";
  }
  if (lower === "quota_exhausted" || lower === "usage_limit") {
    return "quota_exhausted";
  }
  if (lower === "timeout" || lower === "timed_out") {
    return "TimeoutError";
  }
  if (lower === "connection" || lower === "network" || lower === "provider_connection") {
    return "ProviderConnectionError";
  }
  if (lower === "stream" || lower === "provider_stream") {
    return "ProviderStreamError";
  }
  if (lower === "server" || lower === "provider_server" || lower === "overloaded") {
    return "ProviderServerError";
  }
  return null;
}

/** Map a daemon `CredentialInvalidReason` onto its `FailedTurnFailureClass`. */
export function failureClassForCredentialInvalidReason(
  reason: "user_reauth" | "billing" | "user_model_access",
): FailedTurnFailureClass {
  if (reason === "billing") return "BillingError";
  if (reason === "user_model_access") return "ModelConfigError";
  return "AuthError";
}

function scrubRawDetail(rawMessage: string | null | undefined): string | null {
  if (!rawMessage || typeof rawMessage !== "string") return null;
  const scrubbed = boundedRuntimeErrorDetail(scrubRuntimeErrorDiagnosticText(rawMessage)).trim();
  return scrubbed.length > 0 ? scrubbed : null;
}

function normalizeResetIso(untilMs: number | null | undefined, nowMs: number): string | null {
  if (typeof untilMs !== "number" || !Number.isFinite(untilMs)) return null;
  const maxUntil = nowMs + FAILED_TURN_RESET_MAX_AHEAD_MS;
  if (untilMs <= nowMs || untilMs > maxUntil) return null;
  return new Date(untilMs).toISOString();
}

/**
 * Map a runtime turn failure onto the closed 12-value `FailedTurnFailureClass`
 * contract (#proj-runtime:#139, design v6).
 *
 * Returns `null` for `OperationAbortedError` / user-interrupted turns, which
 * must never create a failed-turn notice.
 */
export function classifyFailedTurnFailure(input: ClassifyFailedTurnInput): ClassifiedFailedTurnFailure | null {
  if (input.interrupted === true) return null;
  const rawMessage = typeof input.rawMessage === "string" ? input.rawMessage : "";
  const explicitClass = typeof input.errorClass === "string" ? input.errorClass.trim() : "";

  if (explicitClass && ABORTED_CLASS_RE.test(explicitClass)) return null;

  const diagnosticClass = rawMessage
    ? String(buildRuntimeErrorDiagnosticEnvelope(rawMessage).spanAttrs.runtime_error_class || "")
    : "";
  if (diagnosticClass && ABORTED_CLASS_RE.test(diagnosticClass)) return null;

  const rawDetail = scrubRawDetail(rawMessage);
  const nowMs = input.nowMs ?? Date.now();
  const normalizedReset = normalizeResetIso(input.providerLimitUntilMs, nowMs);
  const mappedExplicit = mapCandidateToFailureClass(explicitClass);
  const mappedDiagnostic = mapCandidateToFailureClass(diagnosticClass);

  // Explicit or text-diagnosed billing exhaustion ("Credit balance is too low", HTTP 402)
  // takes precedence over a generic quota_exhausted marker without a reset window.
  if (
    (mappedExplicit === "BillingError" || mappedDiagnostic === "BillingError")
    && normalizedReset === null
  ) {
    return { failureClass: "BillingError", resetsAt: null, rawDetail };
  }

  if (input.providerLimitKind === "quota_exhausted") {
    return {
      failureClass: "quota_exhausted",
      resetsAt: normalizedReset,
      rawDetail,
    };
  }

  if (input.credentialInvalid === true) {
    if (mappedExplicit === "BillingError" || mappedExplicit === "ModelConfigError") {
      return { failureClass: mappedExplicit, resetsAt: null, rawDetail };
    }
    return { failureClass: "AuthError", resetsAt: null, rawDetail };
  }

  if (input.providerLimitKind === "transient_rate_limit") {
    return { failureClass: "RateLimitError", resetsAt: null, rawDetail };
  }

  // Check explicit MessageTooLargeError / HTTP 413 before generic class fallbacks.
  if (
    explicitClass === "MessageTooLargeError"
    || explicitClass === "PayloadTooLargeError"
    || (rawMessage && MESSAGE_TOO_LARGE_RE.test(rawMessage))
  ) {
    return { failureClass: "MessageTooLargeError", resetsAt: null, rawDetail };
  }

  // Specific explicit classes win immediately (e.g. RateLimitError / AuthError /
  // BillingError); broad fallbacks (`RuntimeError`, `ProviderServerError`) defer
  // to a more specific diagnostic/text class first (e.g. Claude wrapping
  // "Prompt is too long", model 404, "Request timed out", or ECONNRESET).
  const isBroadExplicit = mappedExplicit === "RuntimeError" || mappedExplicit === "ProviderServerError";
  if (mappedExplicit && !isBroadExplicit) {
    return {
      failureClass: mappedExplicit,
      resetsAt: mappedExplicit === "quota_exhausted" ? normalizedReset : null,
      rawDetail,
    };
  }

  // Match Claude Code / runtime wording that the general diagnostic classifier
  // leaves as RuntimeError or NotFoundError ("Prompt is too long", model 404).
  if (rawMessage && INPUT_TOO_LARGE_TEXT_RE.test(rawMessage)) {
    return { failureClass: "InputTooLargeError", resetsAt: null, rawDetail };
  }
  if (rawMessage && MODEL_CONFIG_TEXT_RE.test(rawMessage)) {
    return { failureClass: "ModelConfigError", resetsAt: null, rawDetail };
  }

  if (mappedDiagnostic && mappedDiagnostic !== "RuntimeError") {
    return {
      failureClass: mappedDiagnostic,
      resetsAt: mappedDiagnostic === "quota_exhausted" ? normalizedReset : null,
      rawDetail,
    };
  }

  if (rawMessage && TIMEOUT_TEXT_RE.test(rawMessage)) {
    return { failureClass: "TimeoutError", resetsAt: null, rawDetail };
  }
  if (rawMessage && CONNECTION_TEXT_RE.test(rawMessage)) {
    return { failureClass: "ProviderConnectionError", resetsAt: null, rawDetail };
  }

  if (mappedExplicit) {
    return {
      failureClass: mappedExplicit,
      resetsAt: null,
      rawDetail,
    };
  }

  return { failureClass: "RuntimeError", resetsAt: null, rawDetail };
}

/**
 * Build the concise synthetic wake input sent to the runtime when a failed-turn
 * notice is retried — either manually by a person (#proj-runtime:#139) or
 * automatically after a provider usage limit resets (#proj-runtime:#151).
 * Carries only structural identifiers (never raw user message text).
 * Unrecognized `reason` values fall back to the manual retry prompt so the
 * server can add new reasons without breaking older daemons.
 */
export function buildFailedTurnRetryPrompt(
  frame: Pick<AgentRetryTurnFrame, "targets" | "targetRefs" | "partialOutput" | "reason">,
): string {
  const targetRefs = (frame.targetRefs ?? [])
    .filter((ref): ref is string => typeof ref === "string" && ref.trim().length > 0)
    .slice(0, 8)
    // The Server's refs, named mid-line: one holding a line break prints `?` (raftOneLineValue).
    .map((ref) => raftOneLineValue(ref.trim()));
  const triggerIds = frame.targets
    .flatMap((t) => t.triggerMessageIds)
    .filter((id) => isUuid(id))
    .slice(0, 8)
    .map((id) => id.slice(0, 8));
  const detailParts: string[] = [];
  if (targetRefs.length > 0) detailParts.push(`target: ${targetRefs.join(", ")}`);
  if (triggerIds.length > 0) detailParts.push(`trigger message IDs: ${triggerIds.join(", ")}`);
  const refNote = detailParts.length > 0 ? ` (${detailParts.join("; ")})` : "";
  if (frame.reason === "quota_reset") {
    const partialNote = frame.partialOutput
      ? " The interrupted turn may have already sent partial output or run tools; check what was already sent or changed before continuing so you do not duplicate actions."
      : " First check whether a recent turn or message already handled part of this work while waiting, so you do not duplicate actions.";
    return [
      `[Raft system notice: Your provider usage limit has reset; automatically resuming your interrupted turn${refNote}.]`,
      `Review the conversation and your recent actions (use \`raft inbox check\` / \`raft message read\` if needed) and continue any unfinished work.${partialNote}`,
    ].join("\n");
  }
  const partialNote = frame.partialOutput
    ? " The failed turn may have already sent partial output or run tools; check what was already sent or changed before continuing so you do not duplicate actions."
    : "";
  return [
    `[Raft system notice: Your previous turn ended in an error before finishing${refNote}, and a user requested a manual Retry.]`,
    `Review the conversation${partialNote ? " and your recent actions" : ""} (use \`raft inbox check\` / \`raft message read\` if needed) and complete your response.${partialNote}`,
  ].join("\n");
}
