import { useState } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import type { VoiceDictationFeedbackRequest } from "@botiverse/raft-shared";
import { Button, Spinner, helperText } from "@botiverse/raft-ui";
import Banner from "../../components/ui/Banner";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import type { VoiceDictationFeedbackTarget } from "./voiceDictationController";
import type { VoiceDictationFeedbackDismissReason } from "./voiceDictationFeedbackPolicy";
import type {
  VoiceDictationDurationWarning,
  VoiceDictationError,
  VoiceDictationFallbackNotice,
  VoiceDictationInfoNotice,
  VoiceDictationQuota,
} from "./voiceDictationTransport";
import {
  voiceDictationDurationWarningMessage,
  voiceDictationErrorMessage,
  voiceDictationFallbackFailedMessage,
  voiceDictationLowQuotaMessage,
} from "./voiceDictationPresentation";

export interface ComposerVoiceDictationNoticeProps {
  error: VoiceDictationError | null;
  infoNotice?: VoiceDictationInfoNotice | null;
  lowQuota: VoiceDictationQuota | null;
  durationWarning?: VoiceDictationDurationWarning | null;
  fallbackNotice?: VoiceDictationFallbackNotice | null;
  onDismissError: () => void;
  onDismissInfoNotice?: () => void;
  onDismissLowQuota: () => void;
  onRetryFallback?: () => void;
  onDiscardFallback?: () => void;
  autoLearnFirstUseNotice?: boolean;
  onDismissAutoLearnFirstUseNotice?: () => void;
  onOpenAutoLearnSettings?: () => void;
  feedbackTarget?: VoiceDictationFeedbackTarget | null;
  onDismissFeedback?: (reason?: VoiceDictationFeedbackDismissReason) => void;
  onSubmitFeedback?: (payload: VoiceDictationFeedbackRequest) => Promise<void>;
}

/** Preserve composer focus when clicking buttons on a dictation notice. */
function keepFocusOnButtonPress(event: MouseEvent<HTMLElement>) {
  if (event.target instanceof Element && event.target.closest("button")) {
    event.preventDefault();
  }
}

/**
 * Screen-reader milestone tracker for the ticking 60 s countdown (#wg-live:#46,
 * Kirby spec msg=73487949): keeps the visible Banner non-live (`live={false}`)
 * and announces ONLY when the countdown first appears (e.g. 60 s) and once
 * more at 10 s, staying silent on all other per-second ticks.
 */
function useDurationWarningAnnouncement(
  durationWarning: VoiceDictationDurationWarning | null,
  message: string | null,
): string {
  const [tracker, setTracker] = useState<{
    sessionKey: string | null;
    announcedTen: boolean;
    announcement: string;
  }>({ sessionKey: null, announcedTen: false, announcement: "" });

  if (!durationWarning || !message) {
    if (tracker.sessionKey !== null || tracker.announcement !== "") {
      setTracker({ sessionKey: null, announcedTen: false, announcement: "" });
    }
    return "";
  }

  const nextKey = `${durationWarning.capReason}:${durationWarning.maxDurationSeconds}`;
  if (tracker.sessionKey !== nextKey) {
    const announcedTen = durationWarning.remainingSeconds <= 10;
    setTracker({ sessionKey: nextKey, announcedTen, announcement: message });
    return message;
  }

  if (durationWarning.remainingSeconds <= 10 && !tracker.announcedTen) {
    setTracker({ sessionKey: nextKey, announcedTen: true, announcement: message });
    return message;
  }

  return tracker.announcement;
}

/**
 * Synchronous lightweight banner host for dictation errors (including offline
 * engine-chunk load failures), weak-network fallback, final-60s countdown,
 * low quota, and first-time auto-learn notice. Keeps the heavy floating
 * feedback popover out of cold boot.
 */
export function ComposerVoiceDictationBanner({
  error,
  infoNotice,
  lowQuota,
  durationWarning = null,
  fallbackNotice,
  onDismissError,
  onDismissInfoNotice,
  onDismissLowQuota,
  onRetryFallback,
  onDiscardFallback,
  autoLearnFirstUseNotice = false,
  onDismissAutoLearnFirstUseNotice,
  onOpenAutoLearnSettings,
}: ComposerVoiceDictationNoticeProps) {
  const intl = useIntl();
  const { options: timeOptions } = useTimeFormatter();
  const dismissLabel = intl.formatMessage({ id: "message.composer.dictation.dismissNotice" });
  const visibleDurationWarning = !error && !fallbackNotice ? durationWarning : null;
  const durationMessage = visibleDurationWarning
    ? voiceDictationDurationWarningMessage(visibleDurationWarning, intl)
    : null;
  const durationAnnouncement = useDurationWarningAnnouncement(visibleDurationWarning, durationMessage);

  if (error) {
    const message = voiceDictationErrorMessage(error, intl, timeOptions);
    const intent = error.code === "session_limit_reached" ? "info" : "warning";
    return (
      <Banner
        intent={intent}
        density="sm"
        withIcon
        onMouseDown={keepFocusOnButtonPress}
        onClose={onDismissError}
        closeLabel={dismissLabel}
        data-testid="composer-voice-dictation-error"
      >
        {helperText(message, { why: "recovery", about: "dictation" })}
      </Banner>
    );
  }

  if (fallbackNotice) {
    if (fallbackNotice.status === "uploading_slow") {
      return (
        <Banner
          intent="info"
          density="sm"
          withIcon
          title={intl.formatMessage({ id: "message.composer.dictation.fallback.slowTranscribing" })}
          onMouseDown={keepFocusOnButtonPress}
          data-testid="composer-voice-dictation-fallback-uploading"
        />
      );
    }

    const message = voiceDictationFallbackFailedMessage(fallbackNotice.bufferedMs, intl);
    return (
      <Banner
        intent="warning"
        density="sm"
        withIcon
        onMouseDown={keepFocusOnButtonPress}
        data-testid="composer-voice-dictation-fallback-retry"
        actions={(
          <>
            <Button
              type="button"
              size="md"
              variant="ghost"
              onClick={onDiscardFallback}
              data-testid="composer-voice-dictation-fallback-discard"
            >
              {intl.formatMessage({ id: "message.composer.dictation.fallback.discard" })}
            </Button>
            <Button
              type="button"
              size="md"
              variant="default"
              disabled={fallbackNotice.retrying}
              aria-busy={fallbackNotice.retrying || undefined}
              onClick={onRetryFallback}
              data-testid="composer-voice-dictation-fallback-retry-button"
            >
              {fallbackNotice.retrying ? <Spinner size="xs" role="presentation" aria-hidden="true" /> : null}
              {intl.formatMessage({
                id: fallbackNotice.retrying
                  ? "message.composer.dictation.fallback.retrying"
                  : "message.composer.dictation.fallback.retry",
              })}
            </Button>
          </>
        )}
      >
        {helperText(message, { why: "recovery", about: "dictation" })}
      </Banner>
    );
  }

  if (visibleDurationWarning && durationMessage) {
    return (
      <>
        <span
          className="sr-only"
          role="status"
          aria-live="polite"
          data-testid="composer-voice-dictation-duration-announcement"
        >
          {durationAnnouncement}
        </span>
        <Banner
          intent="info"
          density="sm"
          withIcon
          live={false}
          title={<span className="tabular-nums">{durationMessage}</span>}
          onMouseDown={keepFocusOnButtonPress}
          data-testid="composer-voice-dictation-duration-warning"
          data-cap-reason={visibleDurationWarning.capReason}
        />
      </>
    );
  }

  if (infoNotice) {
    const message = intl.formatMessage({ id: "message.composer.dictation.notice.micFallbackToDefault" });
    return (
      <Banner
        intent="info"
        density="sm"
        withIcon
        onMouseDown={keepFocusOnButtonPress}
        onClose={onDismissInfoNotice}
        closeLabel={dismissLabel}
        data-testid="composer-voice-dictation-info"
      >
        {helperText(message, { why: "consequence", about: "dictation" })}
      </Banner>
    );
  }

  if (lowQuota) {
    const message = voiceDictationLowQuotaMessage(lowQuota, intl, timeOptions);
    return (
      <Banner
        intent="info"
        density="sm"
        withIcon
        live={false}
        onMouseDown={keepFocusOnButtonPress}
        onClose={onDismissLowQuota}
        closeLabel={dismissLabel}
        data-testid="composer-voice-dictation-quota"
      >
        {helperText(message, { why: "consequence", about: "dictation" })}
      </Banner>
    );
  }

  if (autoLearnFirstUseNotice && onDismissAutoLearnFirstUseNotice) {
    const message = intl.formatMessage({ id: "message.composer.dictation.notice.autoLearnFirstUse" });
    return (
      <Banner
        intent="info"
        density="sm"
        withIcon
        onMouseDown={keepFocusOnButtonPress}
        data-testid="composer-voice-dictation-autolearn-notice"
        actions={(
          <>
            <Button
              type="button"
              size="md"
              variant="ghost"
              onClick={onDismissAutoLearnFirstUseNotice}
              data-testid="composer-voice-dictation-autolearn-dismiss"
            >
              {intl.formatMessage({ id: "message.composer.dictation.notice.autoLearnDismiss" })}
            </Button>
            {onOpenAutoLearnSettings ? (
              <Button
                type="button"
                size="md"
                variant="outline"
                onClick={onOpenAutoLearnSettings}
                data-testid="composer-voice-dictation-autolearn-open-settings"
              >
                {intl.formatMessage({ id: "message.composer.dictation.notice.autoLearnOpenSettings" })}
              </Button>
            ) : null}
          </>
        )}
      >
        {helperText(message, { why: "consequence", about: "dictation" })}
      </Banner>
    );
  }

  return null;
}
