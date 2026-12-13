import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { ComposerField } from "./composerField";
import { composerActiveFormats } from "./composerFormatToggle";
import type { ComposerInlineToolId } from "./composerMarkdown";

/**
 * The inline tools the composer's caret or selection is in (composerActiveFormats),
 * kept up as it moves: the format bar draws them pressed. It follows the field
 * the composer has now (the textarea, or the live editor once it is in) through
 * `ComposerField.subscribe`, which the editor calls after CodeMirror's update,
 * and reads again at most once a frame. `refresh`: read it again now (after a
 * tool wrote).
 */
export function useComposerActiveFormats(fieldRef: RefObject<ComposerField | null>) {
  const [active, setActive] = useState("");
  const refresh = useCallback(() => {
    const field = fieldRef.current;
    if (!field) return setActive("");
    const { start, end } = field.getSelection();
    setActive([...composerActiveFormats(field.getValue(), start, end)].sort().join(" "));
  }, [fieldRef]);
  const subscribed = useRef<{ field: ComposerField; stop: () => void } | null>(null);
  useEffect(() => {
    let frame: number | null = null;
    const view = fieldRef.current?.element.ownerDocument.defaultView ?? window;
    const scheduled = () => {
      if (frame !== null) return;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        refresh();
      });
    };
    // The field the composer has now: the live editor takes the textarea's place after it loads.
    const follow = () => {
      const field = fieldRef.current;
      if (subscribed.current?.field === field) return;
      subscribed.current?.stop();
      subscribed.current = field?.subscribe ? { field, stop: field.subscribe(scheduled) } : null;
      scheduled();
    };
    follow();
    const doc = view.document;
    doc.addEventListener("focusin", follow, true);
    return () => {
      doc.removeEventListener("focusin", follow, true);
      subscribed.current?.stop();
      subscribed.current = null;
      if (frame !== null) view.cancelAnimationFrame(frame);
    };
  }, [fieldRef, refresh]);
  const isActive = useCallback((tool: ComposerInlineToolId) => active.split(" ").includes(tool), [active]);
  return { isActive, refresh };
}
