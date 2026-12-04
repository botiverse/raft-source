// Whole-session snapshot text engine for thin-client voice dictation v2
// (#raft-feature-flag:#24, docs/contracts/voice-dictation-v2.md).
//
// Preserves all rich Web/Desktop composer guarantees on snapshot frames:
// - Deferred initial selection replacement (empty snapshots never delete selection).
// - Composing underline range on `text.slice(stableLen)`.
// - Post-stop prefix guard: when the user moved the caret or appended text
//   after the dictated span, accept a snapshot ONLY if `text.startsWith(lastStableText)`
//   (never update `lastStableText` on ignored frames).
// - Selection deferral over the replaced tail (flushes on collapse, blur, or
//   pre-send even after `done`; discards if the user edits/deletes the selection).
// - Right-boundary ASCII spacing without CJK spacing and clean Cmd/Ctrl+Z undo.
import {
  clampOffset,
  joinDictatedChunk,
  truncateCodeUnits,
} from "./voiceDictationTextHelpers";
import type {
  DictationRange,
  DictationTextEdit,
  DictationUndoSnapshot,
} from "./voiceDictationTextHelpers";
import type { VoiceDictationSnapshotEvent } from "./voiceDictationTransport";

export interface DeferredV2Snapshot {
  snapshot: VoiceDictationSnapshotEvent;
  expectedHead: string;
  spanStart: number;
  spanEnd: number;
  tailStart: number;
}

export interface V2SnapshotSessionState {
  active: boolean;
  used: boolean;
  finishing: boolean;
  finishingUserTouched: boolean;
  finishingRangeModified: boolean;
  imeComposing: boolean;
  baseValue: string;
  baseStart: number;
  baseEnd: number;
  spanStart: number;
  spanEnd: number;
  activated: boolean;
  lastLeadingJoinLen: number;
  lastSnapshotText: string;
  lastStableText: string;
  lastAppliedValue: string | null;
  lastAppliedCaret: number | null;
  lastCommittedValue: string;
  lastCommittedCaret: number;
  provisional: DictationRange | null;
  bufferedSnapshot: VoiceDictationSnapshotEvent | null;
  deferredSnapshot: DeferredV2Snapshot | null;
}

export function createEmptyV2SnapshotState(): V2SnapshotSessionState {
  return {
    active: false,
    used: false,
    finishing: false,
    finishingUserTouched: false,
    finishingRangeModified: false,
    imeComposing: false,
    baseValue: "",
    baseStart: 0,
    baseEnd: 0,
    spanStart: 0,
    spanEnd: 0,
    activated: false,
    lastLeadingJoinLen: 0,
    lastSnapshotText: "",
    lastStableText: "",
    lastAppliedValue: null,
    lastAppliedCaret: null,
    lastCommittedValue: "",
    lastCommittedCaret: 0,
    provisional: null,
    bufferedSnapshot: null,
    deferredSnapshot: null,
  };
}

export function beginV2SnapshotState(
  state: V2SnapshotSessionState,
  currentValue: string,
  start: number,
  end: number,
): void {
  state.active = true;
  state.used = false;
  state.finishing = false;
  state.finishingUserTouched = false;
  state.finishingRangeModified = false;
  state.imeComposing = false;
  state.baseValue = currentValue;
  state.baseStart = start;
  state.baseEnd = end;
  state.spanStart = start;
  state.spanEnd = end;
  state.activated = false;
  state.lastLeadingJoinLen = 0;
  state.lastSnapshotText = "";
  state.lastStableText = "";
  state.lastAppliedValue = currentValue;
  state.lastAppliedCaret = end;
  state.lastCommittedValue = currentValue;
  state.lastCommittedCaret = end;
  state.provisional = null;
  state.bufferedSnapshot = null;
  state.deferredSnapshot = null;
}

function formatV2Span(
  prefix: string,
  suffix: string,
  text: string,
  maxLength: number | undefined,
): { insertedText: string; leadingJoinLen: number } {
  const withLead = joinDictatedChunk(prefix, text);
  const leadingJoinLen = withLead.length - text.length;
  let full = withLead;
  if (suffix.length > 0 && full.length > 0 && joinDictatedChunk(full, suffix).length > suffix.length) {
    full = `${full} `;
  }
  const insertedText = maxLength !== undefined
    ? truncateCodeUnits(full, Math.max(0, maxLength - prefix.length - suffix.length))
    : full;
  return { insertedText, leadingJoinLen };
}

function computeProvisionalRange(
  spanStart: number,
  leadingJoinLen: number,
  insertedLength: number,
  snapshot: VoiceDictationSnapshotEvent,
): DictationRange | null {
  const stableEnd = spanStart + Math.min(insertedLength, leadingJoinLen + snapshot.stableLen);
  const textEnd = spanStart + Math.min(insertedLength, leadingJoinLen + snapshot.text.length);
  return textEnd > stableEnd ? { start: stableEnd, end: textEnd } : null;
}

function hasSelectionMoved(
  state: V2SnapshotSessionState,
  currentValue: string,
  selectionStart: number,
  selectionEnd: number,
): boolean {
  if (state.lastAppliedCaret === null) return false;
  const s = clampOffset(selectionStart, currentValue.length);
  const e = Math.max(s, clampOffset(selectionEnd, currentValue.length));
  return s !== state.lastAppliedCaret || e !== state.lastAppliedCaret;
}

/** True while a post-stop late v2 snapshot could still write into `[0, spanEnd)`. */
export function canAcceptLateV2Snapshot(
  state: V2SnapshotSessionState,
  currentValue: string,
): boolean {
  if (!state.active || !state.finishing || state.finishingRangeModified || state.lastAppliedValue === null) {
    return false;
  }
  return state.spanEnd <= state.lastAppliedValue.length
    && state.spanEnd <= currentValue.length
    && currentValue.slice(0, state.spanEnd) === state.lastAppliedValue.slice(0, state.spanEnd);
}

/** Where an undo entry starting at the last committed text goes back to. */
function committedUndoStart(state: V2SnapshotSessionState): Pick<DictationUndoSnapshot, "beforeValue" | "beforeStart" | "beforeEnd"> {
  const atBase = state.lastCommittedValue === state.baseValue;
  return {
    beforeValue: state.lastCommittedValue,
    beforeStart: atBase ? state.baseStart : state.lastCommittedCaret,
    beforeEnd: atBase ? state.baseEnd : state.lastCommittedCaret,
  };
}

/** Apply a v2 `{ deck: "text" }` snapshot; returns the DOM edit plus any undo entry to record. */
export function applyV2Snapshot(
  state: V2SnapshotSessionState,
  snapshot: VoiceDictationSnapshotEvent,
  currentValue: string,
  selectionStart: number,
  selectionEnd: number,
  maxLength: number | undefined,
): { edit: DictationTextEdit | null; undo?: DictationUndoSnapshot } {
  if (!state.active) return { edit: null };
  state.used = true;
  const stableLen = Math.max(0, Math.min(snapshot.stableLen, snapshot.text.length));
  const normalized: VoiceDictationSnapshotEvent = {
    text: snapshot.text,
    stableLen,
    ...(snapshot.refined ? { refined: true } : {}),
  };

  if (state.imeComposing) {
    state.bufferedSnapshot = normalized;
    return { edit: null };
  }

  // Empty snapshot before activation must never delete an initial selection.
  if (!state.activated && normalized.text === "") return { edit: null };

  const selStart = clampOffset(selectionStart, currentValue.length);
  const selEnd = Math.max(selStart, clampOffset(selectionEnd, currentValue.length));
  const valueChanged = state.lastAppliedValue !== null && currentValue !== state.lastAppliedValue;
  const moved = hasSelectionMoved(state, currentValue, selStart, selEnd);

  if (state.finishing) {
    if (valueChanged || moved) state.finishingUserTouched = true;
    if (state.finishingUserTouched) {
      return applyPostStopTouchedV2Snapshot(state, normalized, currentValue, selStart, selEnd, maxLength);
    }
  } else if (valueChanged) {
    // Active recording with manual edit: only overwrite if `[0, spanEnd)` stayed intact.
    if (
      state.lastAppliedValue === null
      || state.spanEnd > state.lastAppliedValue.length
      || state.spanEnd > currentValue.length
      || currentValue.slice(0, state.spanEnd) !== state.lastAppliedValue.slice(0, state.spanEnd)
    ) {
      return { edit: null };
    }
  }

  // Standard untouched replacement (active or untouched post-stop, including session refine).
  const prefix = currentValue.slice(0, state.spanStart);
  const suffix = currentValue.slice(state.spanEnd);
  const { insertedText, leadingJoinLen } = formatV2Span(prefix, suffix, normalized.text, maxLength);
  const nextValue = `${prefix}${insertedText}${suffix}`;
  const newSpanEnd = state.spanStart + insertedText.length;
  const delta = insertedText.length - (state.spanEnd - state.spanStart);

  const nextSelStart = !state.finishing && (valueChanged || moved)
    ? (selStart >= state.spanEnd ? selStart + delta : Math.min(selStart, newSpanEnd))
    : newSpanEnd;
  const nextSelEnd = !state.finishing && (valueChanged || moved)
    ? (selEnd >= state.spanEnd ? selEnd + delta : Math.min(selEnd, newSpanEnd))
    : newSpanEnd;

  const prevStableLen = state.lastStableText.length;
  const prevValue = currentValue;
  // The person's own edit is where undo goes back to from now on, never past
  // it: the next entry starts at the text as they left it (with their caret),
  // so it does not extend the session's step and their edit stays.
  if (valueChanged) {
    state.lastCommittedValue = currentValue;
    state.lastCommittedCaret = selEnd;
  }
  const before = committedUndoStart(state);

  let undo: DictationUndoSnapshot | undefined;
  if (normalized.refined && nextValue !== prevValue) {
    undo = { ...before, afterValue: nextValue, afterCaret: newSpanEnd };
    state.lastCommittedValue = nextValue;
    state.lastCommittedCaret = newSpanEnd;
  } else if (!normalized.refined && normalized.stableLen > prevStableLen && nextValue !== state.lastCommittedValue) {
    undo = { ...before, afterValue: nextValue, afterCaret: newSpanEnd };
    state.lastCommittedValue = nextValue;
    state.lastCommittedCaret = newSpanEnd;
  }

  const provisionalRange = computeProvisionalRange(state.spanStart, leadingJoinLen, insertedText.length, normalized);

  const prevProvisional = state.provisional;
  const edit: DictationTextEdit = {
    kind: normalized.refined ? "refined" : provisionalRange ? "partial" : "final",
    nextValue,
    replaceStart: state.spanStart,
    replaceEnd: state.spanEnd,
    insertedText,
    selectionStart: nextSelStart,
    selectionEnd: nextSelEnd,
    provisionalRange,
    preferNativeUndo: false,
  };

  state.activated = true;
  state.spanEnd = newSpanEnd;
  state.lastLeadingJoinLen = leadingJoinLen;
  state.lastSnapshotText = normalized.text;
  state.lastStableText = normalized.text.slice(0, normalized.stableLen);
  state.lastAppliedValue = nextValue;
  state.lastAppliedCaret = nextSelEnd;
  state.provisional = provisionalRange;
  state.deferredSnapshot = null;

  return { edit: nextValue === prevValue && !provisionalRange && !prevProvisional ? null : edit, undo };
}

/** Resume after IME composition ends: re-anchor if not yet activated, then apply any buffered v2 snapshot. */
export function flushBufferedV2OnCompositionEnd(
  state: V2SnapshotSessionState,
  currentValue: string,
  selectionStart: number,
  selectionEnd: number,
  maxLength: number | undefined,
): { edit: DictationTextEdit | null; undo?: DictationUndoSnapshot } {
  state.imeComposing = false;
  const buffered = state.bufferedSnapshot;
  state.bufferedSnapshot = null;
  if (!state.active || !buffered) return { edit: null };
  if (!state.finishing && !state.activated) {
    const start = clampOffset(selectionStart, currentValue.length);
    const end = Math.max(start, clampOffset(selectionEnd, currentValue.length));
    beginV2SnapshotState(state, currentValue, start, end);
    state.used = true;
  }
  return applyV2Snapshot(state, buffered, currentValue, selectionStart, selectionEnd, maxLength);
}

function applyPostStopTouchedV2Snapshot(
  state: V2SnapshotSessionState,
  snapshot: VoiceDictationSnapshotEvent,
  currentValue: string,
  selStart: number,
  selEnd: number,
  maxLength: number | undefined,
): { edit: DictationTextEdit | null } {
  if (state.finishingRangeModified || state.lastAppliedValue === null) return { edit: null };
  if (!state.activated && state.spanStart !== state.spanEnd) {
    state.finishingRangeModified = true;
    state.provisional = null;
    state.deferredSnapshot = null;
    return { edit: null };
  }
  if (
    state.spanEnd > state.lastAppliedValue.length
    || state.spanEnd > currentValue.length
    || currentValue.slice(0, state.spanEnd) !== state.lastAppliedValue.slice(0, state.spanEnd)
  ) {
    state.finishingRangeModified = true;
    state.provisional = null;
    state.deferredSnapshot = null;
    return { edit: null };
  }

  // Prefix guard: reject any frame that rewrote the confirmed prefix and DO NOT update `lastStableText`.
  if (!snapshot.text.startsWith(state.lastStableText)) {
    return { edit: null };
  }

  const expectedHead = state.lastAppliedValue.slice(0, state.spanEnd);
  const tailStart = Math.min(state.spanEnd, state.spanStart + state.lastLeadingJoinLen + state.lastStableText.length);
  const selectionOverlapsTail = selStart !== selEnd && selStart < state.spanEnd && selEnd > tailStart;
  if (selectionOverlapsTail) {
    state.deferredSnapshot = {
      snapshot,
      expectedHead,
      spanStart: state.spanStart,
      spanEnd: state.spanEnd,
      tailStart,
    };
    return { edit: null };
  }

  state.deferredSnapshot = null;
  const edit = buildPostStopV2Edit(
    snapshot,
    currentValue,
    state.spanStart,
    state.spanEnd,
    tailStart,
    selStart,
    selEnd,
    maxLength,
    false,
  );
  if (!edit) return { edit: null };
  commitPostStopV2Edit(state, snapshot, edit);
  return { edit };
}

function buildPostStopV2Edit(
  snapshot: VoiceDictationSnapshotEvent,
  currentValue: string,
  spanStart: number,
  spanEnd: number,
  tailStart: number,
  selStart: number,
  selEnd: number,
  maxLength: number | undefined,
  allowOverlappingSelection: boolean,
): (DictationTextEdit & { newSpanEnd: number; leadingJoinLen: number }) | null {
  const selectionOverlaps = selStart !== selEnd && selStart < spanEnd && selEnd > tailStart;
  if (selectionOverlaps && !allowOverlappingSelection) return null;

  const prefix = currentValue.slice(0, spanStart);
  const suffix = currentValue.slice(spanEnd);
  const { insertedText, leadingJoinLen } = formatV2Span(prefix, suffix, snapshot.text, maxLength);
  const nextValue = `${prefix}${insertedText}${suffix}`;
  const newSpanEnd = spanStart + insertedText.length;
  const delta = insertedText.length - (spanEnd - spanStart);

  let nextSelStart: number;
  let nextSelEnd: number;
  if (selectionOverlaps) {
    nextSelStart = newSpanEnd;
    nextSelEnd = newSpanEnd;
  } else if (selStart === selEnd && selStart > tailStart && selStart < spanEnd) {
    const clamped = Math.min(selStart, newSpanEnd);
    nextSelStart = clamped;
    nextSelEnd = clamped;
  } else {
    nextSelStart = selStart >= spanEnd ? selStart + delta : selStart;
    nextSelEnd = selEnd >= spanEnd ? selEnd + delta : selEnd;
  }

  return {
    kind: "final",
    nextValue,
    replaceStart: spanStart,
    replaceEnd: spanEnd,
    insertedText,
    selectionStart: nextSelStart,
    selectionEnd: nextSelEnd,
    provisionalRange: null,
    preferNativeUndo: false,
    newSpanEnd,
    leadingJoinLen,
  };
}

function commitPostStopV2Edit(
  state: V2SnapshotSessionState,
  snapshot: VoiceDictationSnapshotEvent,
  edit: DictationTextEdit & { newSpanEnd: number; leadingJoinLen: number },
): void {
  if (!state.active) return;
  state.activated = true;
  state.spanEnd = edit.newSpanEnd;
  state.lastLeadingJoinLen = edit.leadingJoinLen;
  state.lastSnapshotText = snapshot.text;
  state.lastStableText = snapshot.text.slice(0, snapshot.stableLen);
  state.lastAppliedValue = edit.nextValue;
  state.lastAppliedCaret = edit.selectionEnd;
  state.provisional = null;
}

/** Flush a post-stop v2 snapshot deferred behind an overlapping selection (even after `done`). */
export function flushDeferredV2Snapshot(
  state: V2SnapshotSessionState,
  currentValue: string,
  selectionStart: number,
  selectionEnd: number,
  maxLength: number | undefined,
  force: boolean,
): DictationTextEdit | null {
  const deferred = state.deferredSnapshot;
  if (!deferred) return null;
  if (
    deferred.spanEnd > currentValue.length
    || currentValue.slice(0, deferred.spanEnd) !== deferred.expectedHead
  ) {
    state.deferredSnapshot = null;
    if (state.active && state.finishing) state.finishingRangeModified = true;
    return null;
  }
  const selStart = clampOffset(selectionStart, currentValue.length);
  const selEnd = Math.max(selStart, clampOffset(selectionEnd, currentValue.length));
  const selectionOverlaps = selStart !== selEnd && selStart < deferred.spanEnd && selEnd > deferred.tailStart;
  if (selectionOverlaps && !force) return null;

  state.deferredSnapshot = null;
  const edit = buildPostStopV2Edit(
    deferred.snapshot,
    currentValue,
    deferred.spanStart,
    deferred.spanEnd,
    deferred.tailStart,
    selStart,
    selEnd,
    maxLength,
    force,
  );
  if (!edit) return null;
  commitPostStopV2Edit(state, deferred.snapshot, edit);
  return edit;
}

/** End a v2 snapshot session (keeping or discarding any uncommitted partial tail). */
export function finishV2SnapshotState(
  state: V2SnapshotSessionState,
  currentValue: string,
  keepProvisional: boolean,
): { edit: DictationTextEdit | null; undo?: DictationUndoSnapshot } {
  let edit: DictationTextEdit | null = null;
  let undo: DictationUndoSnapshot | undefined;

  if (state.active && state.used && !state.imeComposing) {
    if (keepProvisional) {
      // Only what dictation itself wrote: after the person's own edit the tail is theirs to undo.
      if (state.provisional && currentValue !== state.lastCommittedValue && currentValue === state.lastAppliedValue) {
        undo = { ...committedUndoStart(state), afterValue: currentValue, afterCaret: state.spanEnd };
      }
    } else if (state.provisional) {
      if (state.lastStableText.length === 0) {
        edit = {
          kind: "final",
          nextValue: state.baseValue,
          replaceStart: state.spanStart,
          replaceEnd: state.spanEnd,
          insertedText: state.baseValue.slice(state.baseStart, state.baseEnd),
          selectionStart: state.baseStart,
          selectionEnd: state.baseEnd,
          provisionalRange: null,
          preferNativeUndo: false,
        };
      } else {
        const pStart = clampOffset(state.provisional.start, currentValue.length);
        const pEnd = Math.max(pStart, clampOffset(state.provisional.end, currentValue.length));
        edit = {
          kind: "final",
          nextValue: `${currentValue.slice(0, pStart)}${currentValue.slice(pEnd)}`,
          replaceStart: pStart,
          replaceEnd: pEnd,
          insertedText: "",
          selectionStart: pStart,
          selectionEnd: pStart,
          provisionalRange: null,
          preferNativeUndo: false,
        };
      }
    }
  }

  const keptDeferred = keepProvisional ? state.deferredSnapshot : null;
  Object.assign(state, createEmptyV2SnapshotState());
  state.deferredSnapshot = keptDeferred;
  return { edit, undo };
}
