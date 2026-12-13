// Pure layout and text-splitting helpers for the voice dictation composing
// underline mirror layer (#raft-feature-flag:#24, Kirby msg=8bbee671 #4).
// Keeps the composer `<textarea>` untouched while drawing a subtle dotted
// underline strictly beneath uncommitted `provisionalRange` words.
import type { CSSProperties } from "react";
import type { DictationRange } from "./voiceDictationText";

export interface ProvisionalTextParts {
  before: string;
  provisional: string;
  after: string;
}

export interface TextareaMirrorGeometry {
  clipStyle: CSSProperties;
  contentStyle: CSSProperties;
  dir: string;
}

/**
 * Splits `value` around `range` so only the non-whitespace uncommitted words
 * receive the dotted composing underline (excluding any leading/trailing
 * joining space inserted before or after the spoken phrase).
 */
export function splitProvisionalText(
  value: string,
  range: DictationRange | null,
): ProvisionalTextParts | null {
  if (!range || !value) return null;
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) return null;
  const rawStart = Math.max(0, Math.min(Math.trunc(range.start), value.length));
  const rawEnd = Math.max(rawStart, Math.min(Math.trunc(range.end), value.length));
  if (rawEnd <= rawStart) return null;

  const rawSlice = value.slice(rawStart, rawEnd);
  const leadingWs = /^\s+/.exec(rawSlice)?.[0].length ?? 0;
  const trailingWs = /\s+$/.exec(rawSlice)?.[0].length ?? 0;
  const start = rawStart + leadingWs;
  const end = rawEnd - trailingWs;
  if (end <= start) return null;

  return {
    before: value.slice(0, start),
    provisional: value.slice(start, end),
    after: value.slice(end),
  };
}

function parsePx(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Builds the exact clip-box and inner mirror styles matching a `<textarea>`'s
 * padding box, typography, line wrapping, direction, and scroll offset so the
 * transparent mirror layer aligns pixel-for-pixel across CJK, Latin, and
 * multi-line scrolled text.
 */
export function measureTextareaMirrorGeometry(
  textarea: HTMLTextAreaElement,
): TextareaMirrorGeometry | null {
  const win = textarea.ownerDocument.defaultView;
  if (!win || typeof win.getComputedStyle !== "function") return null;
  const cs = win.getComputedStyle(textarea);
  const borderLeft = parsePx(cs.borderLeftWidth);
  const borderTop = parsePx(cs.borderTopWidth);
  const width = textarea.clientWidth;
  const height = textarea.clientHeight;
  const dir = textarea.getAttribute("dir") || cs.direction || "auto";

  const clipStyle: CSSProperties = {
    position: "absolute",
    left: `${textarea.offsetLeft + borderLeft}px`,
    top: `${textarea.offsetTop + borderTop}px`,
    width: `${width}px`,
    height: `${height}px`,
    overflow: "hidden",
    pointerEvents: "none",
    userSelect: "none",
  };

  const contentStyle: CSSProperties = {
    boxSizing: "border-box",
    width: `${width}px`,
    minHeight: `${height}px`,
    margin: 0,
    border: 0,
    paddingTop: cs.paddingTop,
    paddingRight: cs.paddingRight,
    paddingBottom: cs.paddingBottom,
    paddingLeft: cs.paddingLeft,
    fontFamily: cs.fontFamily,
    fontSize: cs.fontSize,
    fontWeight: cs.fontWeight,
    fontStyle: cs.fontStyle,
    fontVariant: cs.fontVariant,
    lineHeight: cs.lineHeight,
    letterSpacing: cs.letterSpacing,
    wordSpacing: cs.wordSpacing,
    // The gap Chinese and Latin get from text-autospace (raft-ui sets it on
    // the root); a mirror without it would draw the underline off the words.
    textAutospace: (cs.getPropertyValue("text-autospace") || undefined) as CSSProperties["textAutospace"],
    tabSize: cs.tabSize,
    textIndent: cs.textIndent,
    textAlign: cs.textAlign as CSSProperties["textAlign"],
    textTransform: cs.textTransform as CSSProperties["textTransform"],
    direction: cs.direction as CSSProperties["direction"],
    wordBreak: cs.wordBreak as CSSProperties["wordBreak"],
    overflowWrap: (cs.overflowWrap || "break-word") as CSSProperties["overflowWrap"],
    whiteSpace: "pre-wrap",
    color: "transparent",
    transform: mirrorScrollTransform(textarea.scrollLeft, textarea.scrollTop),
    willChange: "transform",
  };

  return { clipStyle, contentStyle, dir };
}

export function mirrorScrollTransform(scrollLeft: number, scrollTop: number): string {
  const x = Number.isFinite(scrollLeft) ? -scrollLeft : 0;
  const y = Number.isFinite(scrollTop) ? -scrollTop : 0;
  return `translate3d(${x}px, ${y}px, 0)`;
}
