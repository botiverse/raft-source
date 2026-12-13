// Dynamically loaded voice dictation engine (#proj-desktop:#29 Wave 2,
// #wg-live:#50): keeps `@holtjs/live/dictation`, the standalone same-origin
// AudioWorklet URL (`@holtjs/live/dictation-worklet?url`), the controller,
// text session, and permit adapter completely out of the startup bundle and
// off first paint (0 KB cold boot).
import dictationWorkletUrl from "@holtjs/live/dictation-worklet?url";
import { prewarmDictationMic, prewarmDictationOpus } from "@holtjs/live/dictation";
import type { DictationPermitRequester } from "@holtjs/live/dictation";
import { prewarmSharedVoiceDictationReusableStream } from "./voiceDictationReusablePool";

export { ComposerVoiceDictationRuntime } from "./voiceDictationRuntime";
export { dictationWorkletUrl };

export function prewarmVoiceDictationMic(): Promise<void> {
  return prewarmDictationMic({ workletUrl: dictationWorkletUrl });
}

export function prewarmVoiceDictationOpus(): Promise<void> {
  return prewarmDictationOpus();
}

export function prewarmVoiceDictationReusable(params: {
  serverId: string;
  userId: string;
  requestPermit?: DictationPermitRequester;
}): Promise<boolean> {
  return prewarmSharedVoiceDictationReusableStream(params);
}
