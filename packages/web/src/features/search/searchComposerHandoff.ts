// A hit opened in chat from the ⌘K search overlay hands focus to the composer
// of the conversation it opens (#triage:#579). The composer's own autofocus
// runs only as it mounts or its channel changes, so the conversation already
// on screen behind the overlay, and a thread's composer drawn after the
// channel's, were left with focus on the page. The result action names the
// conversation; the overlay asks once it has unmounted, as only then is the
// page behind it no longer hidden (focusRequest rule 1).

import { focusLost } from "../../utils/focusGuard";
import { animationFramesOf } from "../../utils/ownerDocument";
import { focusIsInComposer, requestComposerFocusOnceShown } from "../../components/message/composerFocusRequest";

/** A hand-off older than this was not followed by the overlay closing (the full results page) and is dropped. */
const HANDOFF_MS = 2_000;

let pending: { channelId: string; at: number } | null = null;

/** The result action names the conversation whose composer should take focus once the overlay closes. */
export function handOffFocusToComposer(channelId: string): void {
  pending = { channelId, at: Date.now() };
}

/** The overlay opened: a hand-off left by a search that opened no overlay (a conversation's own search) is not its. */
export function resetComposerHandoff(): void {
  pending = null;
}

/**
 * The overlay unmounted. `opened`: it closed because a hit was opened (not
 * Esc or the scrim, which give focus back to the top bar). Waits a frame for
 * the dialog to let go of the page, then focuses the composer's field, or as
 * it is drawn. A press or key of the person's own since (typing in the
 * channel's composer before a thread's is drawn), or focus they moved
 * somewhere other than a composer, keeps focus where it is.
 */
export function completeComposerHandoff(opened: boolean, doc: Document = document): void {
  const handoff = pending;
  pending = null;
  if (!opened || !handoff || Date.now() - handoff.at > HANDOFF_MS) return;
  // Typing comes next only where there is a keyboard; a touch screen keeps the composer's own rule.
  if (!doc.defaultView?.matchMedia("(hover: hover)").matches) return;
  let pressed = false;
  const onPress = () => {
    pressed = true;
    doc.removeEventListener("pointerdown", onPress, true);
    doc.removeEventListener("keydown", onPress, true);
  };
  doc.addEventListener("pointerdown", onPress, true);
  doc.addEventListener("keydown", onPress, true);
  const wanted = () => !pressed && (focusLost(undefined, doc) || focusIsInComposer(doc));
  animationFramesOf(doc).requestAnimationFrame(() => {
    requestComposerFocusOnceShown(handoff.channelId, wanted, { field: true });
  });
}
