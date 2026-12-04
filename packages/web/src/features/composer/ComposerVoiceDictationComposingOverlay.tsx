// Transparent mirror overlay drawing a subtle dotted composing underline
// beneath uncommitted streaming voice dictation text (`provisionalRange`)
// without modifying or remounting the composer `<textarea>` (#raft-feature-flag:#24).
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { DictationRange } from "./voiceDictationText";
import {
  measureTextareaMirrorGeometry,
  mirrorScrollTransform,
  splitProvisionalText,
} from "./voiceDictationComposingMirror";
import type { TextareaMirrorGeometry } from "./voiceDictationComposingMirror";

const TRAILING_LINE_SENTINEL = "\u200b";

export interface ComposerVoiceDictationComposingOverlayProps {
  getTextarea: () => HTMLTextAreaElement | null;
  provisionalRange: DictationRange | null;
  /** Active composer draft string (triggers layout sync whenever partial text updates). */
  textValue: string;
}

interface MirrorSnapshot {
  host: HTMLElement;
  value: string;
  geometry: TextareaMirrorGeometry;
}

function readMirrorSnapshot(textarea: HTMLTextAreaElement | null): MirrorSnapshot | null {
  const host = textarea?.parentElement ?? null;
  if (!textarea || !host) return null;
  const geometry = measureTextareaMirrorGeometry(textarea);
  if (!geometry) return null;
  return {
    host,
    value: textarea.value,
    geometry,
  };
}

function MountedComposingOverlay({
  getTextarea,
  provisionalRange,
  textValue,
}: {
  getTextarea: () => HTMLTextAreaElement | null;
  provisionalRange: DictationRange;
  textValue: string;
}) {
  const [mirror, setMirror] = useState<MirrorSnapshot | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const textarea = getTextarea();
    const syncGeometry = () => {
      setMirror(readMirrorSnapshot(textarea));
    };

    syncGeometry();
    if (!textarea || !textarea.parentElement) return;

    const syncScroll = () => {
      if (!contentRef.current) return;
      contentRef.current.style.transform = mirrorScrollTransform(
        textarea.scrollLeft,
        textarea.scrollTop,
      );
    };

    textarea.addEventListener("scroll", syncScroll, { passive: true });
    const win = textarea.ownerDocument.defaultView;
    win?.addEventListener("resize", syncGeometry);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(syncGeometry);
      observer.observe(textarea);
    }

    return () => {
      textarea.removeEventListener("scroll", syncScroll);
      win?.removeEventListener("resize", syncGeometry);
      observer?.disconnect();
    };
  }, [getTextarea, provisionalRange.end, provisionalRange.start, textValue]);

  if (!mirror) return null;
  const parts = splitProvisionalText(mirror.value, provisionalRange);
  if (!parts) return null;

  return createPortal(
    <div
      aria-hidden="true"
      data-testid="composer-voice-dictation-composing-overlay"
      style={mirror.geometry.clipStyle}
    >
      <div
        ref={contentRef}
        dir={mirror.geometry.dir}
        data-testid="composer-voice-dictation-composing-mirror"
        style={mirror.geometry.contentStyle}
      >
        {parts.before}
        <span
          data-testid="composer-voice-dictation-provisional-underline"
          className="underline decoration-dotted decoration-foreground-hint decoration-1 underline-offset-2"
        >
          {parts.provisional}
        </span>
        {parts.after}
        {parts.after.endsWith("\n") ? TRAILING_LINE_SENTINEL : null}
      </div>
    </div>,
    mirror.host,
  );
}

export function ComposerVoiceDictationComposingOverlay({
  getTextarea,
  provisionalRange,
  textValue,
}: ComposerVoiceDictationComposingOverlayProps) {
  if (!provisionalRange) return null;
  return (
    <MountedComposingOverlay
      getTextarea={getTextarea}
      provisionalRange={provisionalRange}
      textValue={textValue}
    />
  );
}
