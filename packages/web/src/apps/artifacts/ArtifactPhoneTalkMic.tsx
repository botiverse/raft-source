import { useIntl } from "react-intl";
import { Mic } from "lucide-react";

import { useVoiceDictationAvailable } from "../../features/composer/voiceDictation";
import { useOwnerWindow } from "../../utils/ownerDocument";
import type { TalkMicPress } from "./artifactTalkMicPress";

/**
 * The mic at the end of the phone talk bar (#proj-workspace:#462, artin 2026-11-27): opens the reply box and starts
 * Raft's dictation in it, in the same press (`onPress`). The press goes on as the box mic's own, so it works as that
 * mic does: a tap dictates until the next tap, a hold until the finger lifts (Jasper, raft-design #1486); a keyboard
 * press dictates until the next. Only where the box's own mic shows (the comment box's gate: `voice_dictation_v1`,
 * not a guest, a browser that can capture audio); otherwise none, and the bar is as it was. 44px, the comments
 * button's look.
 */
export function ArtifactPhoneTalkMic({ onPress }: { onPress: (press: TalkMicPress | "keyboard") => void }) {
  const { formatMessage } = useIntl();
  const ownerWindow = useOwnerWindow();
  const available = useVoiceDictationAvailable({ variant: "compact", allowCompact: true, ownerWindow });
  if (!available) return null;
  return (
    <button
      type="button"
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return;
        // The field takes the focus, not this button (the keyboard comes up as the box opens).
        e.preventDefault();
        onPress({ pointerId: e.pointerId, pointerType: e.pointerType, button: e.button, isPrimary: e.isPrimary });
      }}
      // A pointer's click was its pointerdown's; only a keyboard's (detail 0) presses here.
      onClick={(e) => {
        if (e.detail === 0) onPress("keyboard");
      }}
      aria-label={formatMessage({ id: "message.composer.dictation.start" })}
      className="inline-flex size-11 shrink-0 items-center justify-center rounded-(--control-radius) text-foreground active:bg-fill-subtle [&_svg]:size-5"
      data-testid="artifact-phone-talk-mic"
    >
      <Mic aria-hidden />
    </button>
  );
}
