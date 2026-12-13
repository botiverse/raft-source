import type { IntlShape } from "react-intl";
import {
  FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
  isQuotaAutoResumeEligible,
  RETRYABLE_FAILED_TURN_CLASSES,
} from "@botiverse/raft-shared";
import type {
  AgentFailedTurnNoticeWire,
  FailedTurnFailureClass,
} from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import { formatClock } from "../../utils/timeFormatting";

export type FailedTurnActionKind =
  | "retry"
  | "sign_in"
  | "change_model"
  | "open_settings"
  | "reset_session";

export interface FormattedFailedTurnNotice {
  /** Primary sentence shown in foreground ink (never truncated). */
  sentence: string;
  /** Muted "Others" guidance shown after the sentence when viewer cannot take the fix/retry action. */
  othersHint: string | null;
  /** Primary inline text button action, or null when no action is offered. */
  action: FailedTurnActionKind | null;
  /** Label for `action` (or null when `action` is null). */
  actionLabel: string | null;
  /** Accessible name for the Retry button (`Retry {agent}'s reply`). */
  retryAriaLabel: string | null;
  /** True when manager also gets ` · View logs` beside Retry (`RuntimeError`). */
  showViewLogs: boolean;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Formats remaining time until a known `quota_exhausted` reset (`3h`, `45m`, `2d` in en;
 * `3 小时`, `45 分钟`, `2 天` in zh-cn).
 */
export function formatFailedTurnResetDuration(
  formatMessage: IntlShape["formatMessage"],
  resetsAtMs: number,
  nowMs: number,
): string {
  const remaining = Math.max(0, resetsAtMs - nowMs);
  if (remaining >= DAY_MS) {
    return formatMessage({ id: "message.failedTurn.duration.days" }, { count: Math.round(remaining / DAY_MS) });
  }
  if (remaining >= HOUR_MS) {
    return formatMessage({ id: "message.failedTurn.duration.hours" }, { count: Math.round(remaining / HOUR_MS) });
  }
  const minutes = Math.ceil(remaining / MINUTE_MS);
  if (minutes <= 1) {
    return formatMessage({ id: "message.failedTurn.duration.soon" });
  }
  return formatMessage({ id: "message.failedTurn.duration.minutes" }, { count: minutes });
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Separator between the primary sentence and secondary "Others" hint:
 * English sentences take a space after `.`; Chinese sentences ending with
 * full-width punctuation (`。`, `！`, `？`) take no extra half-width space.
 */
export function failedTurnHintSeparator(sentence: string): string {
  return /[。！？]$/.test(sentence.trimEnd()) ? "" : " ";
}

function formatReason(
  formatMessage: IntlShape["formatMessage"],
  notice: AgentFailedTurnNoticeWire,
  nowMs: number,
  options: { autoResumeEnabled?: boolean; formatClock?: (value: number) => string } = {},
): { reason: string; quotaFutureReset: boolean } {
  const provider = notice.providerName?.trim() || null;
  const runtime = notice.runtimeName?.trim() || null;
  switch (notice.failureClass) {
    case "ProviderConnectionError":
      return {
        reason: provider
          ? formatMessage({ id: "message.failedTurn.reason.connection" }, { provider })
          : formatMessage({ id: "message.failedTurn.reason.connectionFallback" }),
        quotaFutureReset: false,
      };
    case "ProviderStreamError":
    case "ProviderServerError":
      return {
        reason: provider
          ? formatMessage({ id: "message.failedTurn.reason.provider" }, { provider })
          : formatMessage({ id: "message.failedTurn.reason.providerFallback" }),
        quotaFutureReset: false,
      };
    case "TimeoutError":
      return {
        reason: provider
          ? formatMessage({ id: "message.failedTurn.reason.timeout" }, { provider })
          : formatMessage({ id: "message.failedTurn.reason.timeoutFallback" }),
        quotaFutureReset: false,
      };
    case "RateLimitError":
      return {
        reason: provider
          ? formatMessage({ id: "message.failedTurn.reason.rateLimit" }, { provider })
          : formatMessage({ id: "message.failedTurn.reason.rateLimitFallback" }),
        quotaFutureReset: false,
      };
    case "quota_exhausted": {
      const resetsAtMs = parseTimestampMs(notice.resetsAt);
      if (options.autoResumeEnabled === true && isQuotaAutoResumeEligible(notice) && resetsAtMs !== null) {
        if (resetsAtMs > nowMs) {
          const time = options.formatClock ? options.formatClock(resetsAtMs) : formatClock(resetsAtMs);
          return {
            reason: formatMessage({ id: "message.failedTurn.reason.quotaAutoResumeAt" }, { time }),
            quotaFutureReset: true,
          };
        }
        return {
          reason: formatMessage({ id: "message.failedTurn.reason.quotaAutoResumeSoon" }),
          quotaFutureReset: true,
        };
      }
      if (resetsAtMs !== null && resetsAtMs > nowMs) {
        const duration = formatFailedTurnResetDuration(formatMessage, resetsAtMs, nowMs);
        return {
          reason: formatMessage({ id: "message.failedTurn.reason.quotaWithReset" }, { duration }),
          quotaFutureReset: true,
        };
      }
      return {
        reason: formatMessage({ id: "message.failedTurn.reason.quota" }),
        quotaFutureReset: false,
      };
    }
    case "AuthError":
      if (notice.authKind === "api_key") {
        return {
          reason: formatMessage({ id: "message.failedTurn.reason.authApiKey" }),
          quotaFutureReset: false,
        };
      }
      return {
        reason: runtime
          ? formatMessage({ id: "message.failedTurn.reason.auth" }, { runtime })
          : formatMessage({ id: "message.failedTurn.reason.authFallback" }),
        quotaFutureReset: false,
      };
    case "BillingError":
      return {
        reason: provider
          ? formatMessage({ id: "message.failedTurn.reason.billing" }, { provider })
          : formatMessage({ id: "message.failedTurn.reason.billingFallback" }),
        quotaFutureReset: false,
      };
    case "ModelConfigError":
      return {
        reason: formatMessage({ id: "message.failedTurn.reason.modelConfig" }),
        quotaFutureReset: false,
      };
    case "InputTooLargeError":
      return {
        reason: formatMessage({ id: "message.failedTurn.reason.inputTooLarge" }),
        quotaFutureReset: false,
      };
    case "MessageTooLargeError":
      return {
        reason: formatMessage({ id: "message.failedTurn.reason.messageTooLarge" }),
        quotaFutureReset: false,
      };
    case "RuntimeError":
    default:
      return {
        reason: formatMessage({ id: "message.failedTurn.reason.runtime" }),
        quotaFutureReset: false,
      };
  }
}

function formatOthersHint(
  formatMessage: IntlShape["formatMessage"],
  notice: AgentFailedTurnNoticeWire,
  namedId: MessageId,
  anonId: MessageId,
): string {
  const manager = notice.managerDisplayName?.trim();
  return manager
    ? formatMessage({ id: namedId }, { manager })
    : formatMessage({ id: anonId });
}

/**
 * Pure presentation projection matching Failed Turn Notice design artifact v6 (§3–§4).
 */
export function formatFailedTurnNotice(
  formatMessage: IntlShape["formatMessage"],
  notice: AgentFailedTurnNoticeWire,
  agentName: string,
  nowMs: number,
  options: { retrying?: boolean; autoResumeEnabled?: boolean; formatClock?: (value: number) => string } = {},
): FormattedFailedTurnNotice {
  const retrying = options.retrying === true;

  // Outsider collapsed class (guests & cross-server joint-channel viewers on account-sensitive failures).
  if (notice.failureClass === FAILED_TURN_OUTSIDER_COLLAPSED_CLASS) {
    return {
      sentence: formatMessage(
        {
          id: notice.partialOutput
            ? "message.failedTurn.outsiderStoppedBeforeFinishing"
            : "message.failedTurn.outsiderCouldntReply",
        },
        { agent: agentName },
      ),
      othersHint: null,
      action: null,
      actionLabel: null,
      retryAriaLabel: null,
      showViewLogs: false,
    };
  }

  const { reason, quotaFutureReset } = formatReason(formatMessage, notice, nowMs, options);
  const sentence = formatMessage(
    {
      id: notice.partialOutput
        ? "message.failedTurn.stoppedBeforeFinishing"
        : "message.failedTurn.couldntReply",
    },
    { agent: agentName, reason },
  );

  if (notice.canRetry) {
    return {
      sentence,
      othersHint: null,
      action: "retry",
      actionLabel: formatMessage({
        id: retrying ? "message.failedTurn.action.retrying" : "message.failedTurn.action.retry",
      }),
      retryAriaLabel: formatMessage({ id: "message.failedTurn.action.retryAriaLabel" }, { agent: agentName }),
      showViewLogs: notice.canManage && notice.failureClass === "RuntimeError",
    };
  }

  // Multi-target turn where the failure is retryable, but viewer cannot post in every target:
  // "Niko couldn't reply: {reason}. Its manager can retry it." (or "{Manager} can retry it.").
  if (RETRYABLE_FAILED_TURN_CLASSES.has(notice.failureClass as FailedTurnFailureClass)) {
    return {
      sentence,
      othersHint: formatOthersHint(
        formatMessage,
        notice,
        "message.failedTurn.others.canRetry",
        "message.failedTurn.others.canRetryAnon",
      ),
      action: null,
      actionLabel: null,
      retryAriaLabel: null,
      showViewLogs: false,
    };
  }

  // Manager fix actions (v6 §3 table).
  if (notice.canManage) {
    switch (notice.failureClass) {
      case "AuthError":
        if (notice.authKind === "api_key") {
          return {
            sentence,
            othersHint: null,
            action: "open_settings",
            actionLabel: formatMessage({ id: "message.failedTurn.action.openSettings" }),
            retryAriaLabel: null,
            showViewLogs: false,
          };
        }
        return {
          sentence,
          othersHint: null,
          action: "sign_in",
          actionLabel: formatMessage({ id: "message.failedTurn.action.signIn" }),
          retryAriaLabel: null,
          showViewLogs: false,
        };
      case "quota_exhausted":
      case "ModelConfigError":
        return {
          sentence,
          othersHint: null,
          action: "change_model",
          actionLabel: formatMessage({ id: "message.failedTurn.action.changeModel" }),
          retryAriaLabel: null,
          showViewLogs: false,
        };
      case "BillingError":
        return {
          sentence,
          othersHint: null,
          action: "open_settings",
          actionLabel: formatMessage({ id: "message.failedTurn.action.openSettings" }),
          retryAriaLabel: null,
          showViewLogs: false,
        };
      case "InputTooLargeError":
        return {
          sentence,
          othersHint: null,
          action: "reset_session",
          actionLabel: formatMessage({ id: "message.failedTurn.action.resetSession" }),
          retryAriaLabel: null,
          showViewLogs: false,
        };
      case "MessageTooLargeError":
      default:
        return {
          sentence,
          othersHint: null,
          action: null,
          actionLabel: null,
          retryAriaLabel: null,
          showViewLogs: false,
        };
    }
  }

  // Non-manager ("Others") guidance (v6 §3 table).
  switch (notice.failureClass) {
    case "quota_exhausted":
      return {
        sentence,
        // Known reset: nothing until reset passes, then flips to Retry.
        othersHint: quotaFutureReset
          ? null
          : formatOthersHint(
            formatMessage,
            notice,
            "message.failedTurn.others.canChangeModel",
            "message.failedTurn.others.canChangeModelAnon",
          ),
        action: null,
        actionLabel: null,
        retryAriaLabel: null,
        showViewLogs: false,
      };
    case "AuthError":
      if (notice.authKind === "api_key") {
        return {
          sentence,
          othersHint: formatOthersHint(
            formatMessage,
            notice,
            "message.failedTurn.others.canFix",
            "message.failedTurn.others.canFixAnon",
          ),
          action: null,
          actionLabel: null,
          retryAriaLabel: null,
          showViewLogs: false,
        };
      }
      return {
        sentence,
        othersHint: formatOthersHint(
          formatMessage,
          notice,
          "message.failedTurn.others.canSignIn",
          "message.failedTurn.others.canSignInAnon",
        ),
        action: null,
        actionLabel: null,
        retryAriaLabel: null,
        showViewLogs: false,
      };
    case "BillingError":
      return {
        sentence,
        othersHint: formatOthersHint(
          formatMessage,
          notice,
          "message.failedTurn.others.canFix",
          "message.failedTurn.others.canFixAnon",
        ),
        action: null,
        actionLabel: null,
        retryAriaLabel: null,
        showViewLogs: false,
      };
    case "ModelConfigError":
      return {
        sentence,
        othersHint: formatOthersHint(
          formatMessage,
          notice,
          "message.failedTurn.others.canChangeModel",
          "message.failedTurn.others.canChangeModelAnon",
        ),
        action: null,
        actionLabel: null,
        retryAriaLabel: null,
        showViewLogs: false,
      };
    case "InputTooLargeError":
      return {
        sentence,
        othersHint: formatOthersHint(
          formatMessage,
          notice,
          "message.failedTurn.others.canReset",
          "message.failedTurn.others.canResetAnon",
        ),
        action: null,
        actionLabel: null,
        retryAriaLabel: null,
        showViewLogs: false,
      };
    case "MessageTooLargeError":
    default:
      return {
        sentence,
        othersHint: null,
        action: null,
        actionLabel: null,
        retryAriaLabel: null,
        showViewLogs: false,
      };
  }
}
