// Pure presentation helpers for composer voice dictation (#raft-feature-flag:#24, #36).
import type { IntlShape } from "react-intl";
import type { VoiceDictationQuotaWarningLevel } from "@botiverse/raft-shared/src/voiceDictationPolicy";
import { getDesktopBridge } from "../../utils/desktopBridge";
import {
  cachedDateTimeFormat,
  calendarDayKey,
  detectBrowserTimeFormat,
} from "../../utils/timeFormatting";
import type { TimeFormatOptions } from "../../utils/timeFormatting";
import type {
  VoiceDictationDurationWarning,
  VoiceDictationError,
  VoiceDictationFallbackNotice,
  VoiceDictationInfoNotice,
  VoiceDictationQuota,
} from "./voiceDictationTransport";

/** Active mic circle diameter (px); the halo constants below keep their pixel geometry around it. */
export const ACTIVE_MIC_DISC_PX = 28;
/** Resting halo scale around the active mic circle (2 px flat ring -> 32 px outer). */
export const HALO_SCALE_MIN = (ACTIVE_MIC_DISC_PX + 4) / ACTIVE_MIC_DISC_PX;
/** Additional outward expansion at peak speech (+6 px per side -> 44 px outer). */
export const HALO_SCALE_RANGE = 12 / ACTIVE_MIC_DISC_PX;
/** Fixed still halo scale when `prefers-reduced-motion: reduce` is active (3 px static ring). */
export const HALO_SCALE_REDUCED_MOTION = Number(((ACTIVE_MIC_DISC_PX + 6) / ACTIVE_MIC_DISC_PX).toFixed(3));

/** Halo opacity range matching Kirby spec (`0.25` at rest -> `0.60` at peak speech). */
export const HALO_OPACITY_MIN = 0.25;
export const HALO_OPACITY_MAX = 0.6;
export const HALO_OPACITY_REDUCED_MOTION = 0.35;

/** Normalized PCM RMS noise floor below which the halo stays completely still. */
export const HALO_RMS_NOISE_FLOOR = 0.015;
/** Normalized PCM RMS ceiling where conversational/emphatic speech hits full expansion. */
export const HALO_RMS_CEILING = 0.16;
/** Asymmetric envelope time constants: fast rise (~60 ms), smooth release (~250 ms). */
export const HALO_ATTACK_MS = 60;
export const HALO_RELEASE_MS = 250;
const HALO_SILENCE_SNAP_EPSILON = 0.005;

/** Format an elapsed dictation duration (ms) as `m:ss`, e.g. `0:04` or `1:23`. */
export function formatDictationClock(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;
}

/**
 * Calibrate raw AudioWorklet PCM `rms` (typical AGC speech `0.02–0.16`, room
 * floor `< 0.015`) into a perceptual visual level in `[0, 1]`. Values at or
 * below `HALO_RMS_NOISE_FLOOR` map cleanly to `0`.
 */
export function normalizeDictationRms(rms: number): number {
  if (!Number.isFinite(rms) || rms <= HALO_RMS_NOISE_FLOOR) return 0;
  const span = HALO_RMS_CEILING - HALO_RMS_NOISE_FLOOR;
  const linear = Math.min(1, (rms - HALO_RMS_NOISE_FLOOR) / span);
  return Number(Math.pow(linear, 0.65).toFixed(4));
}

/**
 * Asymmetric attack/release envelope follower for 100 ms worklet RMS updates:
 * rises rapidly (~60 ms) when speech begins and decays smoothly (~250 ms)
 * between syllables so the halo breathes rather than jitters.
 */
export function smoothDictationAudioLevel(
  previous: number,
  target: number,
  dtMs = 100,
): number {
  const prev = Number.isFinite(previous) ? Math.min(1, Math.max(0, previous)) : 0;
  const nextTarget = Number.isFinite(target) ? Math.min(1, Math.max(0, target)) : 0;
  const dt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 100;
  const tau = nextTarget >= prev ? HALO_ATTACK_MS : HALO_RELEASE_MS;
  const alpha = 1 - Math.exp(-dt / tau);
  const smoothed = prev + (nextTarget - prev) * alpha;
  if (nextTarget === 0 && smoothed < HALO_SILENCE_SNAP_EPSILON) return 0;
  return Number(Math.min(1, Math.max(0, smoothed)).toFixed(4));
}

/** Compute outer-halo scale from smoothed audio level in `[0, 1]` (0–6 px outward expansion). */
export function dictationHaloScale(audioLevel: number, reducedMotion: boolean): number {
  if (reducedMotion) return HALO_SCALE_REDUCED_MOTION;
  const clamped = Number.isFinite(audioLevel) ? Math.min(1, Math.max(0, audioLevel)) : 0;
  return Number((HALO_SCALE_MIN + clamped * HALO_SCALE_RANGE).toFixed(3));
}

/** Compute outer-halo opacity from smoothed audio level in `[0, 1]` (`0.25` -> `0.60`). */
export function dictationHaloOpacity(audioLevel: number, reducedMotion: boolean): number {
  if (reducedMotion) return HALO_OPACITY_REDUCED_MOTION;
  const clamped = Number.isFinite(audioLevel) ? Math.min(1, Math.max(0, audioLevel)) : 0;
  return Number((HALO_OPACITY_MIN + clamped * (HALO_OPACITY_MAX - HALO_OPACITY_MIN)).toFixed(3));
}

/**
 * Whether to show the quiet low-quota banner based on server-authoritative
 * `clientPolicy.quotaWarning` (#raft-feature-flag:#36). Zero remaining is
 * surfaced as `quota_exceeded` instead of a low-quota warning.
 */
export function isVoiceDictationQuotaLow(
  quota: VoiceDictationQuota | null,
  quotaWarning: VoiceDictationQuotaWarningLevel = "none",
): boolean {
  if (!quota || quota.limit <= 0 || quota.remaining <= 0) return false;
  return quotaWarning === "low" || quotaWarning === "critical";
}

/** The calendar day after `dayKey` ("YYYY-MM-DD"; noon UTC so no zone or DST shifts it). */
function nextDayKey(dayKey: string): string {
  const day = new Date(`${dayKey}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

export interface FormattedDictationReset {
  /** Local clock text in the viewer's time zone and 12h/24h format (e.g. "08:00" or "4:00 PM"). */
  time: string;
  /** True when the reset instant falls on tomorrow in the viewer's local calendar day. */
  isTomorrow: boolean;
}

/**
 * Format an ISO `resetsAt` timestamp in the viewer's local time zone, distinguishing
 * whether the reset instant lands on today or tomorrow locally.
 */
export function formatDictationResetTime(
  resetsAt: string | undefined,
  options: Pick<TimeFormatOptions, "locale" | "timeZone" | "timeFormat" | "now"> = {},
): FormattedDictationReset | null {
  if (!resetsAt) return null;
  const parsed = Date.parse(resetsAt);
  if (!Number.isFinite(parsed)) return null;
  const date = new Date(parsed);
  const now = options.now ?? new Date();
  const timeZone = options.timeZone || undefined;
  const twelveHour = options.timeFormat === "12h"
    ? true
    : options.timeFormat === "24h"
      ? false
      : detectBrowserTimeFormat(options.locale) === "12h";
  try {
    const time = cachedDateTimeFormat(options.locale, {
      hour: twelveHour ? "numeric" : "2-digit",
      minute: "2-digit",
      ...(twelveHour ? { hour12: true } : { hourCycle: "h23" as const }),
      timeZone,
    }).format(date);
    const today = calendarDayKey(now, { timeZone });
    const resetDay = calendarDayKey(date, { timeZone });
    return {
      time,
      isTomorrow: resetDay !== today && resetDay === nextDayKey(today),
    };
  } catch {
    return null;
  }
}

type DictationResetIntl = Pick<IntlShape, "formatMessage" | "locale" | "timeZone">;

function resolveResetOptions(
  intl: DictationResetIntl,
  options?: Pick<TimeFormatOptions, "locale" | "timeZone" | "timeFormat" | "now">,
): Pick<TimeFormatOptions, "locale" | "timeZone" | "timeFormat" | "now"> {
  return {
    locale: options?.locale ?? intl.locale,
    timeZone: options?.timeZone ?? intl.timeZone,
    timeFormat: options?.timeFormat,
    now: options?.now,
  };
}

export interface VoiceDictationErrorMessageOptions
  extends Pick<TimeFormatOptions, "locale" | "timeZone" | "timeFormat" | "now"> {
  /** Override Raft Desktop platform detection (`"darwin"`, `"win32"`, `"linux"`, or `null` for Web) in tests. */
  desktopPlatform?: string | null;
}

function resolveDesktopPlatform(override?: string | null): string | null {
  if (override !== undefined) return override;
  const bridge = getDesktopBridge();
  if (!bridge) return null;
  return typeof bridge.platform === "string" && bridge.platform.length > 0 ? bridge.platform : "unknown";
}

/** Map a `VoiceDictationError` to a concise, actionable sentence for the user. */
export function voiceDictationErrorMessage(
  error: VoiceDictationError,
  intl: DictationResetIntl,
  options?: VoiceDictationErrorMessageOptions,
): string {
  const { formatMessage } = intl;
  switch (error.code) {
    case "mic_permission": {
      const platform = resolveDesktopPlatform(options?.desktopPlatform);
      if (platform === "darwin") {
        return formatMessage({ id: "message.composer.dictation.error.micPermissionDesktopMac" });
      }
      if (platform === "win32") {
        return formatMessage({ id: "message.composer.dictation.error.micPermissionDesktopWin" });
      }
      if (platform !== null) {
        return formatMessage({ id: "message.composer.dictation.error.micPermissionDesktop" });
      }
      return formatMessage({ id: "message.composer.dictation.error.micPermission" });
    }
    case "mic_busy":
      return formatMessage({ id: "message.composer.dictation.error.micBusy" });
    case "mic_none":
      return formatMessage({ id: "message.composer.dictation.error.micNone" });
    case "mic_unsupported":
      return formatMessage({ id: "message.composer.dictation.error.micUnsupported" });
    case "mic_ended":
      return formatMessage({ id: "message.composer.dictation.error.micEnded" });
    case "mic_silent":
      return formatMessage({ id: "message.composer.dictation.error.micSilent" });
    case "quota_exceeded": {
      const reset = formatDictationResetTime(error.quota?.resetsAt, resolveResetOptions(intl, options));
      if (!reset) {
        return formatMessage({ id: "message.composer.dictation.error.quotaExceededNoReset" });
      }
      return formatMessage(
        {
          id: reset.isTomorrow
            ? "message.composer.dictation.error.quotaExceededTomorrow"
            : "message.composer.dictation.error.quotaExceeded",
        },
        { time: reset.time },
      );
    }
    case "session_limit_reached":
      return formatMessage({ id: "message.composer.dictation.error.sessionLimitReached" });
    case "busy":
      return formatMessage({ id: "message.composer.dictation.error.busy" });
    case "rate_limited":
      return typeof error.retryAfterSeconds === "number" && error.retryAfterSeconds > 0
        ? formatMessage(
            { id: "message.composer.dictation.error.rateLimited" },
            { seconds: Math.ceil(error.retryAfterSeconds) },
          )
        : formatMessage({ id: "message.composer.dictation.error.rateLimitedNoSeconds" });
    case "unavailable":
      return formatMessage({ id: "message.composer.dictation.error.unavailable" });
    case "disabled":
      return formatMessage({ id: "message.composer.dictation.error.disabled" });
    case "http_fallback_disabled":
    case "connection_lost":
      return formatMessage({ id: "message.composer.dictation.error.connectionLost" });
    case "duration_exceeded":
      return formatMessage({ id: "message.composer.dictation.error.durationExceeded" });
    case "too_large":
      return formatMessage({ id: "message.composer.dictation.error.tooLarge" });
    case "timeout":
      return formatMessage({ id: "message.composer.dictation.error.timeout" });
    case "invalid_request":
    case "failed":
    default:
      return formatMessage({ id: "message.composer.dictation.error.failed" });
  }
}

/**
 * Format retained weak-network recording duration for Kirby's State B retry
 * banner (`Math.max(1, Math.ceil(durationMs / 1000))` seconds; #wg-live:#50):
 * - `< 60 s`: `{seconds} 秒` / `{seconds} s`
 * - `>= 60 s`: `{minutes} 分 {remSeconds} 秒` (or `{minutes} 分`) / `{minutes} min {remSeconds} s` (or `{minutes} min`)
 */
export function formatDictationFallbackDuration(
  durationMs: number,
  intl: Pick<IntlShape, "formatMessage">,
): string {
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const totalSeconds = Math.max(1, Math.ceil(safeMs / 1000));
  if (totalSeconds < 60) {
    return intl.formatMessage(
      { id: "message.composer.dictation.fallback.durationSeconds" },
      { seconds: totalSeconds },
    );
  }
  const minutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (remSeconds === 0) {
    return intl.formatMessage(
      { id: "message.composer.dictation.fallback.durationMinutes" },
      { minutes },
    );
  }
  return intl.formatMessage(
    { id: "message.composer.dictation.fallback.durationMinutesSeconds" },
    { minutes, seconds: remSeconds },
  );
}

/** Build Kirby's State B warning banner body for a failed HTTP fallback upload. */
export function voiceDictationFallbackFailedMessage(
  durationMs: number,
  intl: Pick<IntlShape, "formatMessage">,
): string {
  return intl.formatMessage(
    { id: "message.composer.dictation.fallback.failed" },
    { duration: formatDictationFallbackDuration(durationMs, intl) },
  );
}

/** Build Kirby's final-60s remaining duration countdown label (#wg-live:#46). */
export function voiceDictationDurationWarningMessage(
  warning: VoiceDictationDurationWarning,
  intl: Pick<IntlShape, "formatMessage">,
): string {
  const seconds = Math.max(1, Math.ceil(warning.remainingSeconds));
  return intl.formatMessage(
    {
      id: warning.capReason === "quota"
        ? "message.composer.dictation.durationCountdown.quota"
        : "message.composer.dictation.durationCountdown.session",
    },
    { seconds },
  );
}

/** Build the low-quota warning sentence once `isVoiceDictationQuotaLow(quota)` holds. */
export function voiceDictationLowQuotaMessage(
  quota: VoiceDictationQuota,
  intl: DictationResetIntl,
  options?: Pick<TimeFormatOptions, "locale" | "timeZone" | "timeFormat" | "now">,
): string {
  const remainingSeconds = quota.unit === "seconds" ? quota.remaining : quota.remaining * 30;
  const underOneMinute = remainingSeconds < 60;
  const minutes = underOneMinute ? 0 : Math.max(1, Math.round(remainingSeconds / 60));
  const reset = formatDictationResetTime(quota.resetsAt, resolveResetOptions(intl, options));
  if (!reset) {
    return underOneMinute
      ? intl.formatMessage({ id: "message.composer.dictation.lowQuotaUnderMinuteNoReset" })
      : intl.formatMessage({ id: "message.composer.dictation.lowQuotaNoReset" }, { minutes });
  }
  if (underOneMinute) {
    return intl.formatMessage(
      {
        id: reset.isTomorrow
          ? "message.composer.dictation.lowQuotaUnderMinuteTomorrow"
          : "message.composer.dictation.lowQuotaUnderMinute",
      },
      { time: reset.time },
    );
  }
  return intl.formatMessage(
    {
      id: reset.isTomorrow
        ? "message.composer.dictation.lowQuotaTomorrow"
        : "message.composer.dictation.lowQuota",
    },
    { minutes, time: reset.time },
  );
}

/** Whether daily voice dictation quota is currently exhausted (disables the mic until reset). */
export function isVoiceDictationQuotaExhausted(
  error: VoiceDictationError | null,
  quota: VoiceDictationQuota | null,
  now: Date = new Date(),
): boolean {
  const exhaustedByError = error?.code === "quota_exceeded";
  const exhaustedByQuota = quota !== null && quota.limit > 0 && quota.remaining <= 0;
  if (!exhaustedByError && !exhaustedByQuota) return false;
  const resetsAt = (exhaustedByError ? error.quota?.resetsAt : undefined) ?? quota?.resetsAt;
  if (resetsAt) {
    const parsed = Date.parse(resetsAt);
    if (Number.isFinite(parsed) && parsed <= now.getTime()) return false;
  }
  return true;
}

/** Short tooltip for the disabled mic button while daily quota is exhausted. */
export function voiceDictationQuotaExhaustedTooltip(
  resetsAt: string | undefined,
  intl: DictationResetIntl,
  options?: Pick<TimeFormatOptions, "locale" | "timeZone" | "timeFormat" | "now">,
): string {
  const reset = formatDictationResetTime(resetsAt, resolveResetOptions(intl, options));
  if (!reset) {
    return intl.formatMessage({ id: "message.composer.dictation.quotaExhaustedTooltipNoReset" });
  }
  return intl.formatMessage(
    {
      id: reset.isTomorrow
        ? "message.composer.dictation.quotaExhaustedTooltipTomorrow"
        : "message.composer.dictation.quotaExhaustedTooltip",
    },
    { time: reset.time },
  );
}

/** Whether any synchronous banner takes precedence over the post-dictation feedback popover. */
export function hasVoiceDictationBanner(props: {
  error: VoiceDictationError | null;
  infoNotice?: VoiceDictationInfoNotice | null;
  lowQuota: VoiceDictationQuota | null;
  durationWarning?: VoiceDictationDurationWarning | null;
  fallbackNotice?: VoiceDictationFallbackNotice | null;
  autoLearnFirstUseNotice?: boolean;
  onDismissAutoLearnFirstUseNotice?: () => void;
}): boolean {
  return Boolean(
    props.error
    || props.fallbackNotice
    || props.durationWarning
    || props.infoNotice
    || props.lowQuota
    || (props.autoLearnFirstUseNotice && props.onDismissAutoLearnFirstUseNotice),
  );
}
