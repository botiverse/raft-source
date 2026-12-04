import assert from "node:assert/strict";
import { createIntl, createIntlCache } from "react-intl";
import { en } from "../../../i18n/messages/en";
import { zhCn } from "../../../i18n/messages/zh-cn";
import type { VoiceDictationErrorCode } from "../voiceDictationTransport";
import {
  dictationHaloOpacity,
  dictationHaloScale,
  formatDictationClock,
  formatDictationResetTime,
  HALO_OPACITY_MAX,
  HALO_OPACITY_MIN,
  HALO_OPACITY_REDUCED_MOTION,
  HALO_RMS_CEILING,
  HALO_RMS_NOISE_FLOOR,
  HALO_SCALE_MIN,
  HALO_SCALE_RANGE,
  HALO_SCALE_REDUCED_MOTION,
  isVoiceDictationQuotaExhausted,
  isVoiceDictationQuotaLow,
  normalizeDictationRms,
  smoothDictationAudioLevel,
  voiceDictationErrorMessage,
  voiceDictationLowQuotaMessage,
  voiceDictationQuotaExhaustedTooltip,
} from "../voiceDictationPresentation";

const cache = createIntlCache();
const enIntl = createIntl({ locale: "en", messages: en, timeZone: "UTC" }, cache);
const zhIntl = createIntl({ locale: "zh-CN", messages: zhCn, timeZone: "Asia/Shanghai" }, cache);

test("formatDictationClock renders non-negative mm:ss strings", () => {
  assert.equal(formatDictationClock(-500), "0:00");
  assert.equal(formatDictationClock(0), "0:00");
  assert.equal(formatDictationClock(4200), "0:04");
  assert.equal(formatDictationClock(65_000), "1:05");
});

test("normalizeDictationRms gates room noise floor and calibrates real speech RMS into [0, 1]", () => {
  assert.equal(normalizeDictationRms(0), 0);
  assert.equal(normalizeDictationRms(-0.1), 0);
  assert.equal(normalizeDictationRms(Number.NaN), 0);
  assert.equal(normalizeDictationRms(HALO_RMS_NOISE_FLOOR), 0);
  assert.equal(normalizeDictationRms(0.01), 0);

  // Typical AGC conversational speech (0.03–0.12) produces clear, visible movement.
  const softSpeech = normalizeDictationRms(0.035);
  const normalSpeech = normalizeDictationRms(0.07);
  const loudSpeech = normalizeDictationRms(HALO_RMS_CEILING);
  assert.ok(softSpeech > 0.2 && softSpeech < normalSpeech);
  assert.ok(normalSpeech > 0.45 && normalSpeech < loudSpeech);
  assert.equal(loudSpeech, 1);
  assert.equal(normalizeDictationRms(0.9), 1);
});

test("smoothDictationAudioLevel uses fast attack (~60 ms) and slower release (~250 ms)", () => {
  const afterAttack = smoothDictationAudioLevel(0, 1, 100);
  // 1 - exp(-100/60) ≈ 0.811 -> rises sharply in a single 100 ms worklet tick.
  assert.ok(afterAttack > 0.78 && afterAttack < 0.85, `expected fast attack, got ${afterAttack}`);

  const afterRelease1 = smoothDictationAudioLevel(1, 0, 100);
  const afterRelease2 = smoothDictationAudioLevel(afterRelease1, 0, 100);
  // exp(-100/250) ≈ 0.670 -> decays gently instead of snapping to zero.
  assert.ok(afterRelease1 > 0.62 && afterRelease1 < 0.72, `expected smooth release, got ${afterRelease1}`);
  assert.ok(afterRelease2 > 0.40 && afterRelease2 < 0.50);

  // Tiny decay tail snaps cleanly back to exact rest (0).
  assert.equal(smoothDictationAudioLevel(0.004, 0, 100), 0);
});

test("dictationHaloScale and dictationHaloOpacity expand 0-6 px and 0.25-0.60, staying static under reduced motion", () => {
  const restScale = Number(HALO_SCALE_MIN.toFixed(3));
  const peakScale = Number((HALO_SCALE_MIN + HALO_SCALE_RANGE).toFixed(3));
  assert.equal(dictationHaloScale(0, false), restScale);
  assert.equal(dictationHaloScale(1, false), peakScale);
  assert.equal(dictationHaloScale(-0.5, false), restScale);
  assert.equal(dictationHaloScale(2, false), peakScale);
  assert.ok(dictationHaloScale(0.5, false) > restScale && dictationHaloScale(0.5, false) < peakScale);
  assert.equal(dictationHaloScale(0, true), HALO_SCALE_REDUCED_MOTION);
  assert.equal(dictationHaloScale(1, true), HALO_SCALE_REDUCED_MOTION);

  assert.equal(dictationHaloOpacity(0, false), HALO_OPACITY_MIN);
  assert.equal(dictationHaloOpacity(1, false), HALO_OPACITY_MAX);
  assert.ok(dictationHaloOpacity(0.5, false) > HALO_OPACITY_MIN && dictationHaloOpacity(0.5, false) < HALO_OPACITY_MAX);
  assert.equal(dictationHaloOpacity(0, true), HALO_OPACITY_REDUCED_MOTION);
  assert.equal(dictationHaloOpacity(1, true), HALO_OPACITY_REDUCED_MOTION);
});

test("isVoiceDictationQuotaLow triggers only when nearly exhausted, never at zero or high remaining", () => {
  const resetsAt = "2026-11-27T00:00:00Z";
  assert.equal(isVoiceDictationQuotaLow(null), false);
  // Exhausted (0) is surfaced as an error, not a low-quota warning.
  assert.equal(isVoiceDictationQuotaLow({ used: 240, limit: 240, remaining: 0, resetsAt }), false);
  // Free tier (240): threshold capped at 20 permits.
  assert.equal(isVoiceDictationQuotaLow({ used: 219, limit: 240, remaining: 21, resetsAt }), false);
  assert.equal(isVoiceDictationQuotaLow({ used: 220, limit: 240, remaining: 20, resetsAt }), true);
  // Paid tier (1200): threshold also capped at 20 permits, not 120.
  assert.equal(isVoiceDictationQuotaLow({ used: 1179, limit: 1200, remaining: 21, resetsAt }), false);
  assert.equal(isVoiceDictationQuotaLow({ used: 1180, limit: 1200, remaining: 20, resetsAt }), true);
  // Small test/custom limits (10): minimum floor of 5 permits.
  assert.equal(isVoiceDictationQuotaLow({ used: 4, limit: 10, remaining: 6, resetsAt }), false);
  assert.equal(isVoiceDictationQuotaLow({ used: 5, limit: 10, remaining: 5, resetsAt }), true);

  // v2 seconds metering: Free (7200 s) & Paid (36000 s) both cap warning threshold at 600 s (10 min).
  assert.equal(isVoiceDictationQuotaLow({ used: 6599, limit: 7200, remaining: 601, resetsAt, unit: "seconds" }), false);
  assert.equal(isVoiceDictationQuotaLow({ used: 6600, limit: 7200, remaining: 600, resetsAt, unit: "seconds" }), true);
  assert.equal(isVoiceDictationQuotaLow({ used: 35399, limit: 36000, remaining: 601, resetsAt, unit: "seconds" }), false);
  assert.equal(isVoiceDictationQuotaLow({ used: 35400, limit: 36000, remaining: 600, resetsAt, unit: "seconds" }), true);
  // Degraded fail-open placeholder (used: 0, remaining: 180) must NOT show false "almost used up" notice.
  assert.equal(isVoiceDictationQuotaLow({ used: 0, limit: 7200, remaining: 180, resetsAt, unit: "seconds" }), false);
});

test("voiceDictationErrorMessage produces localized non-empty copy for every error code", () => {
  const codes: VoiceDictationErrorCode[] = [
    "disabled",
    "invalid_request",
    "quota_exceeded",
    "session_limit_reached",
    "busy",
    "rate_limited",
    "unavailable",
    "mic_permission",
    "mic_busy",
    "mic_none",
    "mic_unsupported",
    "mic_ended",
    "connection_lost",
    "failed",
  ];
  for (const code of codes) {
    const enMsg = voiceDictationErrorMessage({ code }, enIntl);
    const zhMsg = voiceDictationErrorMessage({ code }, zhIntl);
    assert.ok(enMsg.length > 0, `expected EN copy for ${code}`);
    assert.ok(zhMsg.length > 0, `expected ZH copy for ${code}`);
    assert.notEqual(enMsg, zhMsg, `expected distinct ZH copy for ${code}`);
    assert.doesNotMatch(enMsg, /session_limit_reached|quota_exceeded|E_QUOTA/, `no raw error codes in EN ${code}`);
    assert.doesNotMatch(zhMsg, /session_limit_reached|quota_exceeded|E_QUOTA/, `no raw error codes in ZH ${code}`);
  }
  assert.doesNotMatch(voiceDictationErrorMessage({ code: "session_limit_reached" }, enIntl), /\b\d+\s*(s|sec|min)/i);
  assert.doesNotMatch(voiceDictationErrorMessage({ code: "session_limit_reached" }, zhIntl), /\d+\s*(秒|分钟)/);

  // Same local day in America/Los_Angeles (2026-11-26 06:00 -> resets 2026-11-26 16:00).
  const quotaSameDayEn = voiceDictationErrorMessage(
    { code: "quota_exceeded", quota: { used: 7200, limit: 7200, resetsAt: "2026-11-27T00:00:00Z", unit: "seconds" } },
    enIntl,
    { timeZone: "America/Los_Angeles", now: new Date("2026-11-26T14:00:00Z") },
  );
  assert.equal(quotaSameDayEn, "Today's voice dictation limit is reached. Back at 4:00 PM.");

  // Next local day in Asia/Shanghai (2026-11-26 22:00 -> resets 2026-11-27 08:00).
  const quotaTomorrowZh = voiceDictationErrorMessage(
    { code: "quota_exceeded", quota: { used: 7200, limit: 7200, resetsAt: "2026-11-27T00:00:00Z", unit: "seconds" } },
    zhIntl,
    { timeZone: "Asia/Shanghai", now: new Date("2026-11-26T14:00:00Z") },
  );
  assert.equal(quotaTomorrowZh, "今天的语音输入额度已用完，明天 08:00 恢复。");

  // Same local day in Asia/Shanghai (2026-11-27 02:00 -> resets 2026-11-27 08:00).
  const quotaSameDayZh = voiceDictationErrorMessage(
    { code: "quota_exceeded", quota: { used: 7200, limit: 7200, resetsAt: "2026-11-27T00:00:00Z", unit: "seconds" } },
    zhIntl,
    { timeZone: "Asia/Shanghai", now: new Date("2026-11-26T18:00:00Z") },
  );
  assert.equal(quotaSameDayZh, "今天的语音输入额度已用完，08:00 恢复。");

  assert.equal(
    voiceDictationErrorMessage({ code: "session_limit_reached" }, zhIntl),
    "这次语音输入到上限了，说过的话都在，点麦克风继续。",
  );
  assert.equal(
    voiceDictationErrorMessage({ code: "session_limit_reached" }, enIntl),
    "This dictation hit its length limit. Everything you said is kept — tap the mic to continue.",
  );

  const rateLimitedWithSecZh = voiceDictationErrorMessage(
    { code: "rate_limited", retryAfterSeconds: 18 },
    zhIntl,
  );
  assert.match(rateLimitedWithSecZh, /18/);

  // Desktop platforms point to OS privacy settings instead of browser site settings.
  assert.match(
    voiceDictationErrorMessage({ code: "mic_permission" }, enIntl, { desktopPlatform: null }),
    /browser's site settings/i,
  );
  assert.match(
    voiceDictationErrorMessage({ code: "mic_permission" }, enIntl, { desktopPlatform: "darwin" }),
    /System Settings › Privacy & Security › Microphone/,
  );
  assert.match(
    voiceDictationErrorMessage({ code: "mic_permission" }, zhIntl, { desktopPlatform: "darwin" }),
    /系统设置 › 隐私与安全性 › 麦克风/,
  );
  assert.match(
    voiceDictationErrorMessage({ code: "mic_permission" }, enIntl, { desktopPlatform: "win32" }),
    /Settings › Privacy & security › Microphone/,
  );
  assert.match(
    voiceDictationErrorMessage({ code: "mic_permission" }, zhIntl, { desktopPlatform: "win32" }),
    /设置 › 隐私和安全性 › 麦克风/,
  );
  assert.match(
    voiceDictationErrorMessage({ code: "mic_permission" }, enIntl, { desktopPlatform: "linux" }),
    /system settings/i,
  );
});

test("voiceDictationLowQuotaMessage rounds remaining minutes, handles under-1-minute, and localizes reset time", () => {
  assert.equal(formatDictationResetTime(undefined), null);
  assert.equal(formatDictationResetTime("not-a-date"), null);

  // Asia/Shanghai: 2026-11-26 22:00 CST -> resets 2026-11-27 08:00 CST ("明天 08:00").
  const lowTomorrowZh = voiceDictationLowQuotaMessage(
    { used: 6900, limit: 7200, remaining: 300, resetsAt: "2026-11-27T00:00:00Z", unit: "seconds" },
    zhIntl,
    { timeZone: "Asia/Shanghai", now: new Date("2026-11-26T14:00:00Z") },
  );
  assert.equal(lowTomorrowZh, "今天的语音输入还剩约 5 分钟，明天 08:00 恢复。");

  // Under 1 minute (< 60 s) -> "不到 1 分钟" / "Less than 1 minute".
  const lowUnderMinuteZh = voiceDictationLowQuotaMessage(
    { used: 7155, limit: 7200, remaining: 45, resetsAt: "2026-11-27T00:00:00Z", unit: "seconds" },
    zhIntl,
    { timeZone: "Asia/Shanghai", now: new Date("2026-11-26T14:00:00Z") },
  );
  assert.equal(lowUnderMinuteZh, "今天的语音输入还剩不到 1 分钟，明天 08:00 恢复。");

  const lowUnderMinuteEn = voiceDictationLowQuotaMessage(
    { used: 7155, limit: 7200, remaining: 45, resetsAt: "2026-11-27T00:00:00Z", unit: "seconds" },
    enIntl,
    { timeZone: "Asia/Shanghai", now: new Date("2026-11-26T14:00:00Z") },
  );
  assert.equal(lowUnderMinuteEn, "Less than 1 minute of voice dictation left today. Back tomorrow at 8:00 AM.");

  // Asia/Shanghai: 2026-11-27 02:00 CST -> resets 2026-11-27 08:00 CST ("08:00", same local day).
  const lowSameDayZh = voiceDictationLowQuotaMessage(
    { used: 232, limit: 240, remaining: 8, resetsAt: "2026-11-27T00:00:00Z" },
    zhIntl,
    { timeZone: "Asia/Shanghai", now: new Date("2026-11-26T18:00:00Z") },
  );
  assert.equal(lowSameDayZh, "今天的语音输入还剩约 4 分钟，08:00 恢复。");

  // EN same day in America/Los_Angeles (singular 1 minute pluralization check).
  const lowOneMinuteEn = voiceDictationLowQuotaMessage(
    { used: 7140, limit: 7200, remaining: 60, resetsAt: "2026-11-27T00:00:00Z", unit: "seconds" },
    enIntl,
    { timeZone: "America/Los_Angeles", now: new Date("2026-11-26T14:00:00Z") },
  );
  assert.equal(lowOneMinuteEn, "About 1 minute of voice dictation left today. Back at 4:00 PM.");

  // EN tomorrow in Asia/Shanghai.
  const lowTomorrowEn = voiceDictationLowQuotaMessage(
    { used: 6900, limit: 7200, remaining: 300, resetsAt: "2026-11-27T00:00:00Z", unit: "seconds" },
    enIntl,
    { timeZone: "Asia/Shanghai", now: new Date("2026-11-26T14:00:00Z") },
  );
  assert.equal(lowTomorrowEn, "About 5 minutes of voice dictation left today. Back tomorrow at 8:00 AM.");

  // Invalid resetsAt falls back cleanly while still keeping rounded minute count.
  const withoutReset = voiceDictationLowQuotaMessage(
    { used: 6900, limit: 7200, remaining: 300, resetsAt: "bad", unit: "seconds" },
    zhIntl,
  );
  assert.equal(withoutReset, "今天的语音输入还剩约 5 分钟。");
});

test("isVoiceDictationQuotaExhausted and tooltip disable mic until reset, never for busy/unavailable", () => {
  const now = new Date("2026-11-26T14:00:00Z");
  const futureReset = "2026-11-27T00:00:00Z";
  const pastReset = "2026-11-26T13:00:00Z";

  assert.equal(isVoiceDictationQuotaExhausted({ code: "busy" }, null, now), false);
  assert.equal(isVoiceDictationQuotaExhausted({ code: "unavailable" }, null, now), false);
  assert.equal(isVoiceDictationQuotaExhausted({ code: "session_limit_reached" }, null, now), false);
  assert.equal(
    isVoiceDictationQuotaExhausted(
      { code: "quota_exceeded", quota: { used: 7200, limit: 7200, resetsAt: futureReset, unit: "seconds" } },
      null,
      now,
    ),
    true,
  );
  // Persists even after dismissing the error banner while quota.remaining === 0 before resetsAt.
  assert.equal(
    isVoiceDictationQuotaExhausted(
      null,
      { used: 7200, limit: 7200, remaining: 0, resetsAt: futureReset, unit: "seconds" },
      now,
    ),
    true,
  );
  // Automatically unlocks once the reset instant has passed.
  assert.equal(
    isVoiceDictationQuotaExhausted(
      null,
      { used: 7200, limit: 7200, remaining: 0, resetsAt: pastReset, unit: "seconds" },
      now,
    ),
    false,
  );

  assert.equal(
    voiceDictationQuotaExhaustedTooltip(futureReset, zhIntl, { timeZone: "Asia/Shanghai", now }),
    "明天 08:00 恢复",
  );
  assert.equal(
    voiceDictationQuotaExhaustedTooltip(futureReset, enIntl, { timeZone: "Asia/Shanghai", now }),
    "Back tomorrow at 8:00 AM.",
  );
  assert.equal(
    voiceDictationQuotaExhaustedTooltip(futureReset, zhIntl, { timeZone: "Asia/Shanghai", now: new Date("2026-11-26T18:00:00Z") }),
    "08:00 恢复",
  );
  assert.equal(voiceDictationQuotaExhaustedTooltip(undefined, zhIntl), "明天再试");
  assert.equal(voiceDictationQuotaExhaustedTooltip(undefined, enIntl), "Try again tomorrow.");
});
