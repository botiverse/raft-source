import { useEffect, useRef } from "react";

import { isModalLayerOpen } from "../../features/shortcuts";
import { onExternalLeave } from "../../utils/externalLeave";
import type { ExternalLeave } from "../../utils/externalLeave";
import { docOf, useOwnerDocument } from "../../utils/ownerDocument";
import { dismissalHearsLeave } from "./artifactPageSignals";
import { useArtifactDismissScope } from "./useArtifactDismiss";
import type { ArtifactDismissScope } from "./useArtifactDismiss";

/**
 * Whether a popover drawn in `doc` closes on this leave: one the dismissal layer hears
 * (`dismissalHearsLeave`: a press or Esc in an Artifact's page, a press in Desktop's native browser
 * view) from the same window, with no dialog or sheet of Raft's open over it (as the layer:
 * useArtifactDismiss). A page in an object window closes nothing in the main window, and the other
 * way round.
 */
export function popoverClosesOn(leave: ExternalLeave, doc: Document): boolean {
  return dismissalHearsLeave(leave) && docOf(leave.host ?? leave.view) === doc && !isModalLayerOpen(doc);
}

/**
 * Close on an external leave in `doc`'s window (`popoverClosesOn`) until the returned function is
 * called. Only a listener on the bus (externalLeave): what the page and the native browser view
 * report, nothing watched on a window. An Esc it closed on is taken (true), so that Esc closes
 * nothing else: this began listening after any card under the popover opened, and the bus asks the
 * newest listener first.
 */
export function closeOnExternalLeave(
  doc: Document,
  close: () => void,
  scope: ArtifactDismissScope | null = null,
): () => void {
  return onExternalLeave((leave) => {
    if (!popoverClosesOn(leave, doc)) return false;
    // Scope only Escape per pane so pressing Escape in pane B never closes pane A's popover;
    // a pointer press in pane B's frame is a click outside pane A's popover and still closes it.
    if (leave.kind === "escape" && scope?.ownsHost && leave.host && !scope.ownsHost(leave.host)) return false;
    close();
    return leave.kind === "escape";
  });
}

/**
 * For a non-modal popover of the Artifacts app (a Popover with no backdrop: the details, who is
 * here, who can see it, Discard All's confirm, Share): while `open`, a press in the Artifact's page
 * beside it, or an Esc there, calls `onClose`. The page is another document, so the popover's own
 * press outside never hears it. raft-ui closes a Popover when its window blurs to a frame, which is
 * a press there only while the focus comes from Raft's document; the page's own report is every
 * press, and its Esc. A modal (a menu, a select, a dialog, a phone's sheet) needs none: its
 * backdrop covers the frame.
 *
 * Not for a comment card or box: those are on the dismissal layer (useDismissable), whose rule also
 * keeps typed words. tests/artifactDismissGuard.test.ts keeps every Popover here on one or the other.
 */
export function useCloseOnExternalLeave(open: boolean, onClose: () => void): void {
  const doc = useOwnerDocument();
  const scope = useArtifactDismissScope();
  const latest = useRef(onClose);
  useEffect(() => {
    latest.current = onClose;
  });
  useEffect(() => {
    if (!open) return;
    return closeOnExternalLeave(doc, () => latest.current(), scope);
  }, [open, doc, scope]);
}
