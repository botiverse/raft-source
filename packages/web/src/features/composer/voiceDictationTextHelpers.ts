// Pure formatting, span-matching, and DOM-application helpers for composer
// voice dictation text sessions (#raft-feature-flag:#24).
import type { ComposerField } from "./composerField";

export interface DictationRange {
  start: number;
  end: number;
}

export interface DictationTextEdit {
  kind: "partial" | "final" | "refined" | "undo";
  nextValue: string;
  replaceStart: number;
  replaceEnd: number;
  insertedText: string;
  selectionStart: number;
  selectionEnd: number;
  provisionalRange: DictationRange | null;
  /**
   * True when a single-shot final insertion had no preceding partial edits on
   * this utterance, so native `execCommand("insertText")` can also record it
   * in the browser's built-in undo stack.
   */
  preferNativeUndo: boolean;
}

export interface DictationUndoSnapshot {
  beforeValue: string;
  beforeStart: number;
  beforeEnd: number;
  afterValue: string;
  afterCaret: number;
}

export interface TrackedUtterance {
  id?: number;
  start: number;
  end: number;
  leadingWs: string;
  trailingWs: string;
  rawText: string;
  rawInserted: string;
  currentInserted: string;
  refined: boolean;
}

export interface DictationTextareaSync {
  /**
   * Synchronize MessageInput state (`lastSyncedValueRef`, React `content`, and
   * `quoteCtrl` active text block when segmented) after the DOM field updates.
   */
  syncComposerValue: (nextValue: string, caret: number) => void;
}

const REFINE_SESSION_MAX_CHARS = 8_000;
const ASCII_WORD_END_RE = /[A-Za-z0-9]$/;
const ASCII_WORD_START_RE = /^[A-Za-z0-9]/;
const ASCII_PUNCT_END_RE = /[.!?,;:]$/;
const ASCII_LETTER_START_RE = /^[A-Za-z]/;
const CJK_EDGE_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。？！、：；（）【】《》“”‘’]/u;

/** Truncate safely without splitting a UTF-16 surrogate pair. */
export function truncateCodeUnits(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  let end = maxLength;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function clampOffset(offset: number, length: number): number {
  if (!Number.isFinite(offset)) return length;
  return Math.max(0, Math.min(Math.trunc(offset), length));
}

export function utteranceSeparator(prev: string, next: string): string {
  if (!prev || !next) return "";
  const lastChar = [...prev].at(-1) ?? "";
  const firstChar = [...next][0] ?? "";
  return CJK_EDGE_RE.test(lastChar) || CJK_EDGE_RE.test(firstChar) ? "" : " ";
}

/**
 * Adds a single joining space only when two adjacent ASCII word characters
 * (or ASCII punctuation followed by an ASCII letter) would otherwise run
 * together. Leaves CJK text, numeric punctuation (e.g. `3.14`), and
 * already-spaced boundaries untouched.
 */
export function joinDictatedChunk(prefix: string, chunk: string): string {
  if (!chunk) return "";
  if (
    (ASCII_WORD_END_RE.test(prefix) && ASCII_WORD_START_RE.test(chunk))
    || (ASCII_PUNCT_END_RE.test(prefix) && ASCII_LETTER_START_RE.test(chunk))
  ) {
    return ` ${chunk}`;
  }
  return chunk;
}

export function formatRefinedSpan(
  prefix: string,
  suffix: string,
  refinedText: string,
  leadingWs: string,
  trailingWs: string,
): string {
  const core = refinedText.trim();
  if (!core) return "";
  const joined = joinDictatedChunk(prefix, core);
  const lead = leadingWs && !/\s$/.test(prefix)
    ? leadingWs
    : joined.slice(0, joined.length - core.length);
  const trail = trailingWs && suffix.length > 0 && !/^\s/.test(suffix) ? trailingWs : "";
  return `${lead}${core}${trail}`;
}

export function resolveSessionCoveredCount(
  utterances: readonly TrackedUtterance[],
  serverRaw: string,
): number {
  if (utterances.length === 0) return 0;
  const trimmedRaw = serverRaw.trim();
  if (trimmedRaw.length > 0) {
    let acc = "";
    for (let i = 0; i < utterances.length; i += 1) {
      const part = utterances[i]!.rawText;
      if (!part) continue;
      acc += utteranceSeparator(acc, part) + part;
      if (acc === trimmedRaw) return i + 1;
    }
  }
  // Mirror holt-live's 8,000-char contiguous prefix cap latch so trailing
  // utterances beyond the cap are never spliced or dropped.
  let chars = 0;
  let prev = "";
  let count = 0;
  for (const u of utterances) {
    const sepLen = utteranceSeparator(prev, u.rawText).length;
    if (chars + sepLen + u.rawText.length > REFINE_SESSION_MAX_CHARS) break;
    chars += sepLen + u.rawText.length;
    prev = u.rawText;
    count += 1;
  }
  return count;
}

export interface UtteranceRefinedComputeResult {
  kind: "noop" | "edit";
  nextValue?: string;
  insertedText?: string;
  newEnd?: number;
  delta?: number;
  selStart?: number;
  selEnd?: number;
  nextSelStart?: number;
  nextSelEnd?: number;
}

export function computeUtteranceRefinedEdit(params: {
  target: TrackedUtterance;
  refinedText: string;
  currentValue: string;
  selectionStart: number;
  selectionEnd: number;
  maxLength: number | undefined;
}): UtteranceRefinedComputeResult | null {
  const { target, refinedText, currentValue, selectionStart, selectionEnd, maxLength } = params;
  const oldStart = target.start;
  const oldEnd = target.end;
  const oldInserted = target.currentInserted;
  if (oldEnd > currentValue.length || currentValue.slice(oldStart, oldEnd) !== oldInserted) {
    return null;
  }

  const selStart = clampOffset(selectionStart, currentValue.length);
  const selEnd = Math.max(selStart, clampOffset(selectionEnd, currentValue.length));
  const caretStrictlyInside = selStart === selEnd && selStart > oldStart && selStart < oldEnd;
  const selectionOverlaps = selStart !== selEnd && selStart < oldEnd && selEnd > oldStart;
  if (caretStrictlyInside || selectionOverlaps) return null;

  const prefix = currentValue.slice(0, oldStart);
  const suffix = currentValue.slice(oldEnd);
  const formatted = formatRefinedSpan(prefix, suffix, refinedText, target.leadingWs, target.trailingWs);
  if (!formatted) return null;
  const insertedText = maxLength !== undefined
    ? truncateCodeUnits(formatted, Math.max(0, maxLength - prefix.length - suffix.length))
    : formatted;
  if (insertedText === oldInserted) {
    return { kind: "noop" };
  }

  const nextValue = `${prefix}${insertedText}${suffix}`;
  const newEnd = oldStart + insertedText.length;
  const delta = insertedText.length - (oldEnd - oldStart);
  return {
    kind: "edit",
    nextValue,
    insertedText,
    newEnd,
    delta,
    selStart,
    selEnd,
    nextSelStart: selStart >= oldEnd ? selStart + delta : selStart,
    nextSelEnd: selEnd >= oldEnd ? selEnd + delta : selEnd,
  };
}

export function resolveUtteranceRefinedUndo(params: {
  baseline: { value: string; start: number; end: number; hadPartial: boolean } | null;
  oldStart: number;
  oldEnd: number;
  oldInserted: string;
  insertedText: string;
  newEnd: number;
  delta: number;
  currentValue: string;
  nextValue: string;
  selStart: number;
  selEnd: number;
  nextSelEnd: number;
}): {
  snapshot: DictationUndoSnapshot;
  nextBaseline: { value: string; start: number; end: number; hadPartial: boolean } | null;
} {
  const {
    baseline, oldStart, oldEnd, oldInserted, insertedText, newEnd, delta,
    currentValue, nextValue, selStart, selEnd, nextSelEnd,
  } = params;
  if (
    baseline
    && baseline.start >= oldEnd
    && oldEnd <= baseline.value.length
    && baseline.value.slice(oldStart, oldEnd) === oldInserted
  ) {
    const baseAfter = `${baseline.value.slice(0, oldStart)}${insertedText}${baseline.value.slice(oldEnd)}`;
    return {
      snapshot: {
        beforeValue: baseline.value,
        beforeStart: oldEnd,
        beforeEnd: oldEnd,
        afterValue: baseAfter,
        afterCaret: newEnd,
      },
      nextBaseline: {
        ...baseline,
        value: baseAfter,
        start: baseline.start + delta,
        end: baseline.end + delta,
      },
    };
  }
  return {
    snapshot: {
      beforeValue: currentValue,
      beforeStart: selStart,
      beforeEnd: selEnd,
      afterValue: nextValue,
      afterCaret: nextSelEnd,
    },
    nextBaseline: baseline,
  };
}

export interface SessionRefinedPlan {
  nextValue: string;
  replaceStart: number;
  replaceEnd: number;
  insertedText: string;
  caret: number;
  nextUtterances: TrackedUtterance[];
}

export function computeSessionRefinedPlan(params: {
  utterances: readonly TrackedUtterance[];
  raw: string;
  refinedText: string;
  currentValue: string;
  maxLength: number | undefined;
}): SessionRefinedPlan | null {
  const { utterances, raw, refinedText, currentValue, maxLength } = params;
  const coveredCount = resolveSessionCoveredCount(utterances, raw);
  if (coveredCount <= 0) return null;

  for (let i = 0; i < coveredCount; i += 1) {
    const u = utterances[i]!;
    if (i > 0 && u.start !== utterances[i - 1]!.end) return null;
    if (u.end > currentValue.length || currentValue.slice(u.start, u.end) !== u.currentInserted) {
      return null;
    }
  }

  const first = utterances[0]!;
  const lastCovered = utterances[coveredCount - 1]!;
  const replaceStart = first.start;
  const replaceEnd = lastCovered.end;
  const prefix = currentValue.slice(0, replaceStart);
  const suffix = currentValue.slice(replaceEnd);
  const formatted = formatRefinedSpan(prefix, suffix, refinedText, first.leadingWs, lastCovered.trailingWs);
  if (!formatted) return null;

  const insertedText = maxLength !== undefined
    ? truncateCodeUnits(formatted, Math.max(0, maxLength - prefix.length - suffix.length))
    : formatted;
  const nextValue = `${prefix}${insertedText}${suffix}`;
  const newSpanEnd = replaceStart + insertedText.length;
  const delta = insertedText.length - (replaceEnd - replaceStart);
  const trailing = utterances.slice(coveredCount).map((u) => ({
    ...u,
    start: u.start + delta,
    end: u.end + delta,
  }));
  const caret = trailing.length > 0 ? trailing[trailing.length - 1]!.end : newSpanEnd;
  const nextUtterances: TrackedUtterance[] = [
    {
      start: replaceStart,
      end: newSpanEnd,
      leadingWs: first.leadingWs,
      trailingWs: lastCovered.trailingWs,
      rawText: raw.trim(),
      rawInserted: utterances.slice(0, coveredCount).map((u) => u.rawInserted).join(""),
      currentInserted: insertedText,
      refined: true,
    },
    ...trailing,
  ];
  return { nextValue, replaceStart, replaceEnd, insertedText, caret, nextUtterances };
}

export interface LateFinalAfterEditParams {
  text: string;
  currentValue: string;
  selectionStart: number;
  selectionEnd: number;
  expectedHead: string;
  replaceStart: number;
  replaceEnd: number;
  maxLength: number | undefined;
  /** Allow applying across an overlapping selection (textarea blur or pre-send). */
  allowOverlappingSelection?: boolean;
}

export interface LateFinalAfterEditResult {
  edit: DictationTextEdit;
  newCommittedEnd: number;
}

export interface DeferredLateFinal {
  text: string;
  expectedHead: string;
  replaceStart: number;
  replaceEnd: number;
}

export type DeferredLateFinalResolution =
  | { status: "discard" }
  | { status: "wait" }
  | { status: "apply"; result: LateFinalAfterEditResult };

/**
 * Computes a late post-stop `final` insertion when the user has already started
 * typing or moved the caret after stopping dictation (`#raft-feature-flag:#24`).
 *
 * Applies ONLY when every character up to `replaceEnd` (prefix + dictated span)
 * still matches `expectedHead` and (unless `allowOverlappingSelection` is set
 * for blur/pre-send) no non-collapsed selection overlaps the replaced span.
 *
 * Caret/selection rules:
 * - Non-collapsed selection overlapping `[replaceStart, replaceEnd)`: wait
 *   (deferred until selection collapses, textarea blurs, or pre-send).
 * - Selection/caret at or before `replaceStart`: leave untouched.
 * - Collapsed caret strictly inside `(replaceStart, replaceEnd)`: preserve the
 *   same offset relative to `replaceStart`, clamped to the new tail end.
 * - Selection/caret at or after `replaceEnd`: shift by `+delta` so ongoing
 *   typing after the dictated span is never disrupted.
 */
export function buildLateFinalEditAfterUserEdit(
  params: LateFinalAfterEditParams,
): LateFinalAfterEditResult | null {
  const {
    text,
    currentValue,
    selectionStart,
    selectionEnd,
    expectedHead,
    replaceStart,
    replaceEnd,
    maxLength,
    allowOverlappingSelection = false,
  } = params;
  if (!text) return null;
  if (replaceEnd > currentValue.length || currentValue.slice(0, replaceEnd) !== expectedHead) {
    return null;
  }

  const selStart = clampOffset(selectionStart, currentValue.length);
  const selEnd = Math.max(selStart, clampOffset(selectionEnd, currentValue.length));
  const selectionOverlaps = selStart !== selEnd && selStart < replaceEnd && selEnd > replaceStart;
  if (selectionOverlaps && !allowOverlappingSelection) return null;

  const prefix = currentValue.slice(0, replaceStart);
  const suffix = currentValue.slice(replaceEnd);
  let joined = joinDictatedChunk(prefix, text);
  if (suffix.length > 0 && joinDictatedChunk(joined, suffix).length > suffix.length) {
    joined = `${joined} `;
  }
  const insertedText = maxLength !== undefined
    ? truncateCodeUnits(joined, Math.max(0, maxLength - prefix.length - suffix.length))
    : joined;
  const nextValue = `${prefix}${insertedText}${suffix}`;
  const newCommittedEnd = replaceStart + insertedText.length;
  const delta = insertedText.length - (replaceEnd - replaceStart);

  let nextSelStart: number;
  let nextSelEnd: number;
  if (selectionOverlaps) {
    nextSelStart = newCommittedEnd;
    nextSelEnd = newCommittedEnd;
  } else if (selStart === selEnd && selStart > replaceStart && selStart < replaceEnd) {
    const clamped = Math.min(selStart, newCommittedEnd);
    nextSelStart = clamped;
    nextSelEnd = clamped;
  } else {
    nextSelStart = selStart >= replaceEnd ? selStart + delta : selStart;
    nextSelEnd = selEnd >= replaceEnd ? selEnd + delta : selEnd;
  }

  return {
    newCommittedEnd,
    edit: {
      kind: "final",
      nextValue,
      replaceStart,
      replaceEnd,
      insertedText,
      selectionStart: nextSelStart,
      selectionEnd: nextSelEnd,
      provisionalRange: null,
      preferNativeUndo: false,
    },
  };
}

/**
 * Evaluates a candidate or deferred post-stop late `final`: discards if text in
 * `[0, replaceEnd)` changed, waits if a non-collapsed selection still overlaps
 * `[replaceStart, replaceEnd)` (unless `force` on blur/pre-send), or computes
 * the replacement edit.
 */
export function resolveDeferredLateFinal(
  deferred: DeferredLateFinal,
  currentValue: string,
  selectionStart: number,
  selectionEnd: number,
  maxLength: number | undefined,
  force: boolean,
): DeferredLateFinalResolution {
  const { replaceStart, replaceEnd, expectedHead } = deferred;
  if (replaceEnd > currentValue.length || currentValue.slice(0, replaceEnd) !== expectedHead) {
    return { status: "discard" };
  }
  const selStart = clampOffset(selectionStart, currentValue.length);
  const selEnd = Math.max(selStart, clampOffset(selectionEnd, currentValue.length));
  const selectionOverlaps = selStart !== selEnd && selStart < replaceEnd && selEnd > replaceStart;
  if (selectionOverlaps && !force) {
    return { status: "wait" };
  }
  const result = buildLateFinalEditAfterUserEdit({
    ...deferred,
    currentValue,
    selectionStart: selStart,
    selectionEnd: selEnd,
    maxLength,
    allowOverlappingSelection: force,
  });
  return result ? { status: "apply", result } : { status: "discard" };
}

export function buildDiscardProvisionalEdit(
  currentValue: string,
  provisional: DictationRange,
  baseline: { value: string; start: number; end: number } | null,
): DictationTextEdit {
  const replaceStart = provisional.start;
  const replaceEnd = provisional.end;
  const nextValue = baseline
    ? baseline.value
    : `${currentValue.slice(0, replaceStart)}${currentValue.slice(replaceEnd)}`;
  const selectionStart = baseline ? baseline.start : replaceStart;
  const selectionEnd = baseline ? baseline.end : replaceStart;
  return {
    kind: "final",
    nextValue,
    replaceStart,
    replaceEnd,
    insertedText: "",
    selectionStart,
    selectionEnd,
    provisionalRange: null,
    preferNativeUndo: false,
  };
}

export function attachDeferredFinalListeners(
  input: ComposerField,
  callbacks: {
    onSelectionOrInput: () => void;
    onBlur: () => void;
  },
): () => void {
  const field = input.element;
  const doc = field.ownerDocument;
  field.addEventListener("input", callbacks.onSelectionOrInput);
  field.addEventListener("mouseup", callbacks.onSelectionOrInput);
  field.addEventListener("keyup", callbacks.onSelectionOrInput);
  field.addEventListener("select", callbacks.onSelectionOrInput);
  field.addEventListener("blur", callbacks.onBlur);
  doc.addEventListener("selectionchange", callbacks.onSelectionOrInput);
  return () => {
    field.removeEventListener("input", callbacks.onSelectionOrInput);
    field.removeEventListener("mouseup", callbacks.onSelectionOrInput);
    field.removeEventListener("keyup", callbacks.onSelectionOrInput);
    field.removeEventListener("select", callbacks.onSelectionOrInput);
    field.removeEventListener("blur", callbacks.onBlur);
    doc.removeEventListener("selectionchange", callbacks.onSelectionOrInput);
  };
}

/**
 * Applies a `DictationTextEdit` to the active composer field (the plain box or
 * a quote reply's text segment) through its `ComposerField`.
 */
export function applyDictationEditToField(
  input: ComposerField,
  edit: DictationTextEdit,
  sync: DictationTextareaSync,
): boolean {
  if (!input.isEditable()) return false;

  const wasFocused = input.hasFocus();
  const selection = { start: edit.selectionStart, end: edit.selectionEnd };
  let appliedNatively = false;

  // A single-shot final with no partials before it also goes into the
  // field's own undo history.
  if (edit.preferNativeUndo) {
    appliedNatively = input.replaceRange({ from: edit.replaceStart, to: edit.replaceEnd, text: edit.insertedText, mode: "native" });
  }

  if (!appliedNatively || input.getValue() !== edit.nextValue) {
    if (input.getValue().length >= edit.replaceEnd && edit.kind !== "undo") {
      const caretAtInsertEnd = edit.selectionStart === edit.replaceStart + edit.insertedText.length
        && edit.selectionEnd === edit.replaceStart + edit.insertedText.length;
      input.replaceRange({
        from: edit.replaceStart,
        to: edit.replaceEnd,
        text: edit.insertedText,
        selection: caretAtInsertEnd && edit.kind !== "refined" ? selection : undefined,
        mode: "silent",
      });
    }
    if (input.getValue() !== edit.nextValue) input.setValue(edit.nextValue);
  }

  // Always mirror into composer state before restoring selection so the layout
  // effect in MessageInput never mistakes dictation writes for bypassed edits.
  sync.syncComposerValue(edit.nextValue, edit.selectionEnd);

  if (wasFocused || appliedNatively) input.setSelection(selection);
  return true;
}

/**
 * Build an exact-span replacement edit for a whole-utterance HTTP fallback
 * transcript (`POST /v1/dictate`, #wg-live:#50). Only invoked after verifying
 * the composer value has NOT been edited since stop; preserves caret position
 * across caret-only moves without overwriting any surrounding text.
 */
export function buildFallbackTranscriptEdit(options: {
  text: string;
  currentValue: string;
  spanStart: number;
  spanEnd: number;
  selectionStart: number;
  selectionEnd: number;
  maxLength: number | undefined;
}): { edit: DictationTextEdit; undo: DictationUndoSnapshot } | null {
  const { text, currentValue, maxLength } = options;
  if (text.length === 0) return null;
  const spanStart = clampOffset(options.spanStart, currentValue.length);
  const spanEnd = Math.max(spanStart, clampOffset(options.spanEnd, currentValue.length));
  const selStart = clampOffset(options.selectionStart, currentValue.length);
  const selEnd = Math.max(selStart, clampOffset(options.selectionEnd, currentValue.length));

  const prefix = currentValue.slice(0, spanStart);
  const suffix = currentValue.slice(spanEnd);
  let full = joinDictatedChunk(prefix, text);
  if (suffix.length > 0 && full.length > 0 && joinDictatedChunk(full, suffix).length > suffix.length) {
    full = `${full} `;
  }
  const insertedText = maxLength !== undefined
    ? truncateCodeUnits(full, Math.max(0, maxLength - prefix.length - suffix.length))
    : full;
  const nextValue = `${prefix}${insertedText}${suffix}`;
  const newSpanEnd = spanStart + insertedText.length;
  const delta = insertedText.length - (spanEnd - spanStart);

  let nextSelStart: number;
  let nextSelEnd: number;
  if (selEnd <= spanStart && (selStart < spanStart || spanStart !== spanEnd)) {
    nextSelStart = selStart;
    nextSelEnd = selEnd;
  } else if (selStart >= spanEnd && (selStart > spanEnd || selEnd > spanEnd)) {
    nextSelStart = selStart + delta;
    nextSelEnd = selEnd + delta;
  } else {
    nextSelStart = newSpanEnd;
    nextSelEnd = newSpanEnd;
  }

  return {
    edit: {
      kind: "final",
      nextValue,
      replaceStart: spanStart,
      replaceEnd: spanEnd,
      insertedText,
      selectionStart: nextSelStart,
      selectionEnd: nextSelEnd,
      provisionalRange: null,
      preferNativeUndo: false,
    },
    undo: {
      beforeValue: currentValue,
      beforeStart: spanStart,
      beforeEnd: spanEnd,
      afterValue: nextValue,
      afterCaret: newSpanEnd,
    },
  };
}
