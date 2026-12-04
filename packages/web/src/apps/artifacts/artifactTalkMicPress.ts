/** A finger's (or mouse's) press on the phone talk bar's mic, as the reply box's mic needs it to go on with it. */
export interface TalkMicPress {
  pointerId: number;
  pointerType: string;
  button: number;
  isPrimary: boolean;
}

/**
 * Hand the talk bar mic's press to the reply box's own mic (#proj-workspace:#462, Jasper on raft-design #1486): the
 * same pointer goes down on it, so the message composer's gesture runs as on the box (useComposerVoiceDictation,
 * voiceDictationGesture: it captures that pointer; a tap dictates until the next tap, a hold until the finger lifts).
 * A keyboard press clicks it: dictation until the next press.
 */
export function pressBoxMic(mic: HTMLButtonElement | null, press: TalkMicPress | "keyboard"): void {
  if (!mic) return;
  if (press === "keyboard") {
    mic.click();
    return;
  }
  const view = mic.ownerDocument.defaultView;
  if (!view) return;
  const init = { bubbles: true, cancelable: true, composed: true, ...press };
  // A browser without PointerEvent: a mouse event of that type, which the gesture reads as pointer 0.
  mic.dispatchEvent(typeof view.PointerEvent === "function" ? new view.PointerEvent("pointerdown", init) : new view.MouseEvent("pointerdown", init));
}
