import { ComposerVoiceDictationBanner } from "./ComposerVoiceDictationBanner";
import type { ComposerVoiceDictationNoticeProps } from "./ComposerVoiceDictationBanner";
import { DictationFeedbackOverlay } from "./ComposerVoiceDictationFeedbackOverlay";
import { hasVoiceDictationBanner } from "./voiceDictationPresentation";

export type { ComposerVoiceDictationNoticeProps };

/**
 * Quiet warning banner above the composer for dictation errors (microphone
 * permission/hardware, dead mic, quota exhausted, rate limit, connection drop),
 * weak-network fallback, final-60s duration countdown, nearly-exhausted daily
 * quota, or the floating post-dictation feedback popover (#raft-feature-flag:#24,
 * #wg-call:#6, #wg-live:#28, #wg-live:#46, #wg-live:#50).
 */
export function ComposerVoiceDictationNotice(props: ComposerVoiceDictationNoticeProps) {
  if (hasVoiceDictationBanner(props)) {
    return <ComposerVoiceDictationBanner {...props} />;
  }

  if (props.feedbackTarget && props.onDismissFeedback && props.onSubmitFeedback) {
    return (
      <DictationFeedbackOverlay
        key={props.feedbackTarget.sessionId}
        target={props.feedbackTarget}
        onDismiss={props.onDismissFeedback}
        onSubmit={props.onSubmitFeedback}
      />
    );
  }

  return null;
}
