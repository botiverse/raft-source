import { useLayoutEffect, useMemo, useRef } from "react";
import type { ComposerField, ComposerSelection } from "./composerField";

/**
 * The composer's field changing hands (#triage:#671): the textarea and the
 * live Markdown editor swap on Expand, on Collapse and when the editor's code
 * arrives. The caret, and focus if it was there, go from the field that
 * leaves to the one that arrives, as they stayed in the one textarea before.
 * Only within one commit: a field that leaves with none arriving (a quote
 * splitting the box) hands nothing to a later one.
 *
 * Call it after the layout effect that writes the composer's text into its
 * field: the caret is placed once the arriving field holds the text.
 */
export function useComposerFieldHandoff() {
  const left = useRef<{ selection: ComposerSelection; focused: boolean } | null>(null);
  const arrived = useRef<ComposerField | null>(null);
  useLayoutEffect(() => {
    const handed = left.current;
    const field = arrived.current;
    left.current = null;
    arrived.current = null;
    if (!handed || !field) return;
    const length = field.getValue().length;
    field.setSelection({ start: Math.min(handed.selection.start, length), end: Math.min(handed.selection.end, length) });
    if (handed.focused) field.focus({ preventScroll: true });
  });
  return useMemo(() => ({
    leave(field: ComposerField) {
      left.current = { selection: field.getSelection(), focused: field.hasFocus() };
    },
    arrive(field: ComposerField) {
      arrived.current = field;
    },
  }), []);
}
