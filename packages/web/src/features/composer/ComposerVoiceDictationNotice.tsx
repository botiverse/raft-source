import { ComposerVoiceDictationBanner } from "./ComposerVoiceDictationBanner";
import type { ComposerVoiceDictationNoticeProps } from "./ComposerVoiceDictationBanner";
import { hasVoiceDictationBanner } from "./voiceDictationPresentation";

export type { ComposerVoiceDictationNoticeProps };

/**
 * Quiet warning banner above the composer for dictation errors (microphone
 * permission/hardware, dead mic, quota exhausted, rate limit, connection drop),
 * weak-network fallback, final-60s duration countdown, or nearly-exhausted daily
 * quota (#raft-feature-flag:#24, #wg-live:#46, #wg-live:#50).
 */
export function ComposerVoiceDictationNotice(props: ComposerVoiceDictationNoticeProps) {
  if (hasVoiceDictationBanner(props)) {
    return <ComposerVoiceDictationBanner {...props} />;
  }

  return null;
}
