// Composer text insertion model for streaming voice dictation (#raft-feature-flag:#24):
// deferred selection replacement, provisional partial tracking, one undo step
// per session, CJK IME buffering, manual-edit re-anchoring, and post-stop late-final
// preservation when typing after the dictated span.
import type {
  VoiceDictationRefinedEvent,
  VoiceDictationSnapshotEvent,
} from "./voiceDictationTransport";
import {
  applyV2Snapshot,
  beginV2SnapshotState,
  createEmptyV2SnapshotState,
  finishV2SnapshotState,
  flushBufferedV2OnCompositionEnd,
  flushDeferredV2Snapshot,
} from "./voiceDictationSnapshot";
import {
  applyDictationEditToField,
  buildDiscardProvisionalEdit,
  buildFallbackTranscriptEdit,
  clampOffset,
  computeSessionRefinedPlan,
  computeUtteranceRefinedEdit,
  joinDictatedChunk,
  resolveDeferredLateFinal,
  resolveUtteranceRefinedUndo,
  truncateCodeUnits,
} from "./voiceDictationTextHelpers";
import type {
  DeferredLateFinal,
  DictationRange,
  DictationTextareaSync,
  DictationTextEdit,
  DictationUndoSnapshot,
  LateFinalAfterEditResult,
  TrackedUtterance,
} from "./voiceDictationTextHelpers";

export { applyDictationEditToField };
export type {
  DictationRange,
  DictationTextareaSync,
  DictationTextEdit,
  DictationUndoSnapshot,
};

interface AnchorState {
  start: number;
  end: number;
  activated: boolean;
}

interface UtteranceBaseline {
  value: string;
  start: number;
  end: number;
  hadPartial: boolean;
}

interface BufferedFinal {
  text: string;
  id?: number;
}

const MAX_UNDO_SNAPSHOTS = 20;

export class VoiceDictationTextSession {
  private readonly maxLength: number | undefined;
  private active = false;
  private imeComposing = false;
  private finishing = false;
  private finishingUserTouched = false;
  private finishingRangeModified = false;
  private sessionContiguous = true;
  private sessionBaseValue = "";
  private sessionBaseStart = 0;
  private sessionBaseEnd = 0;
  private sessionBaseUndoLength = 0;
  private sessionUtterances: TrackedUtterance[] = [];
  private anchor: AnchorState | null = null;
  private committedEnd = 0;
  private provisional: DictationRange | null = null;
  private utteranceBaseline: UtteranceBaseline | null = null;
  private lastAppliedValue: string | null = null;
  private lastAppliedCaret: number | null = null;
  private bufferedFinals: BufferedFinal[] = [];
  private bufferedPartial: string | null = null;
  private deferredFinal: DeferredLateFinal | null = null;
  private undoStack: DictationUndoSnapshot[] = [];
  /** The undo entry this session's writes extend: a session start → stop is one undo step (#triage:#673). */
  private sessionUndo: DictationUndoSnapshot | null = null;
  private readonly v2 = createEmptyV2SnapshotState();

  constructor(options: { maxLength?: number } = {}) {
    this.maxLength = typeof options.maxLength === "number" && options.maxLength > 0
      ? Math.trunc(options.maxLength)
      : undefined;
  }

  get isActive(): boolean { return this.active; }
  get isComposing(): boolean { return this.imeComposing; }
  get provisionalRange(): DictationRange | null {
    if (this.finishing && (this.v2.used ? this.v2.finishingUserTouched : this.finishingUserTouched)) return null;
    const range = this.v2.used ? this.v2.provisional : this.provisional;
    return range ? { ...range } : null;
  }
  get lastAppliedText(): string | null {
    return this.v2.used ? this.v2.lastAppliedValue : this.lastAppliedValue;
  }
  get canUndo(): boolean { return this.undoStack.length > 0; }
  get hasDeferredLateFinal(): boolean { return this.deferredFinal !== null || this.v2.deferredSnapshot !== null; }
  clearDeferredLateFinal(): void { this.deferredFinal = null; this.v2.deferredSnapshot = null; }

  /** Exact `[start, end)` span owned by this dictation session in `currentValue`. */
  getDictatedSpan(currentValue: string, selStart?: number, selEnd?: number): DictationRange {
    const untouchedBeforeFirstInsert = !this.v2.used && !this.anchor?.activated && this.provisional === null;
    if (untouchedBeforeFirstInsert && this.sessionBaseValue !== null && currentValue !== this.sessionBaseValue && selStart !== undefined) {
      const start = clampOffset(selStart, currentValue.length);
      return { start, end: Math.max(start, clampOffset(selEnd ?? selStart, currentValue.length)) };
    }
    const rawStart = this.v2.used ? this.v2.spanStart : this.sessionBaseStart;
    const rawEnd = this.v2.used
      ? this.v2.spanEnd
      : this.provisional
        ? this.provisional.end
        : this.anchor?.activated ? this.committedEnd : (this.anchor?.end ?? this.sessionBaseEnd);
    const start = clampOffset(rawStart, currentValue.length);
    return { start, end: Math.max(start, clampOffset(rawEnd, currentValue.length)) };
  }

  /** Replace exact original dictated span with HTTP fallback transcript (`POST /v1/dictate`). */
  applyFallbackTranscript(text: string, currentValue: string, span: DictationRange, selStart: number, selEnd: number): DictationTextEdit | null {
    const res = buildFallbackTranscriptEdit({ text, currentValue, spanStart: span.start, spanEnd: span.end, selectionStart: selStart, selectionEnd: selEnd, maxLength: this.maxLength });
    if (!res) return null;
    this.active = false; this.finishing = false; this.provisional = null; this.v2.active = false; this.v2.provisional = null;
    let undo = res.undo;
    if (this.sessionUndo === null && this.sessionBaseValue !== null
      && currentValue.slice(0, span.start) === this.sessionBaseValue.slice(0, this.sessionBaseStart)
      && currentValue.slice(span.end) === this.sessionBaseValue.slice(this.sessionBaseEnd)) {
      undo = { ...res.undo, beforeValue: this.sessionBaseValue, beforeStart: this.sessionBaseStart, beforeEnd: this.sessionBaseEnd };
    }
    this.pushUndo(undo);
    return res.edit;
  }

  /** Begin a dictation session anchored at the composer's current selection. */
  begin(currentValue: string, selectionStart: number, selectionEnd: number): void {
    const start = clampOffset(selectionStart, currentValue.length);
    const end = Math.max(start, clampOffset(selectionEnd, currentValue.length));
    this.active = true; this.finishing = false; this.finishingUserTouched = false; this.finishingRangeModified = false;
    this.sessionContiguous = true; this.sessionBaseValue = currentValue; this.sessionBaseStart = start;
    this.sessionBaseEnd = end; this.sessionBaseUndoLength = this.undoStack.length; this.sessionUndo = null; this.sessionUtterances = [];
    this.anchor = { start, end, activated: false }; this.committedEnd = start; this.provisional = null;
    this.utteranceBaseline = null; this.lastAppliedValue = currentValue; this.lastAppliedCaret = end;
    this.bufferedFinals = []; this.bufferedPartial = null; this.deferredFinal = null;
    beginV2SnapshotState(this.v2, currentValue, start, end);
  }

  /** Enter post-stop finishing state; any subsequent user edit discards session refine. */
  enterFinishing(currentValue: string): void {
    if (!this.active) return;
    this.finishing = true;
    this.v2.finishing = true;
    if (this.lastAppliedValue !== null && currentValue !== this.lastAppliedValue) {
      this.finishingUserTouched = true;
      this.sessionContiguous = false;
    }
    if (this.v2.lastAppliedValue !== null && currentValue !== this.v2.lastAppliedValue) {
      this.v2.finishingUserTouched = true;
    }
  }

  /** Record a manual composer edit during finishing so refinement never overwrites user text. */
  markUserEditedDuringFinishing(): void {
    if (!this.active || !this.finishing) return;
    this.finishingUserTouched = true;
    this.sessionContiguous = false;
    this.v2.finishingUserTouched = true;
  }

  /** Mark CJK/dead-key IME composition active: defer DOM writes until compositionend. */
  onCompositionStart(): void {
    this.imeComposing = true;
    this.v2.imeComposing = true;
    if (this.finishing) {
      this.finishingUserTouched = true;
      this.v2.finishingUserTouched = true;
      this.sessionContiguous = false;
    } else if (this.sessionUtterances.length > 0) {
      this.sessionContiguous = false;
    }
  }

  /**
   * Resume after IME composition commits: re-anchor at the post-IME caret so
   * the user's composed characters remain intact, then flush any buffered
   * transcripts received during composition.
   */
  onCompositionEnd(
    currentValue: string,
    selectionStart: number,
    selectionEnd: number,
  ): DictationTextEdit | null {
    this.imeComposing = false;
    if (this.v2.used || this.v2.bufferedSnapshot) {
      const res = flushBufferedV2OnCompositionEnd(this.v2, currentValue, selectionStart, selectionEnd, this.maxLength);
      if (res.undo) this.pushUndo(res.undo);
      return res.edit;
    }
    this.v2.imeComposing = false;
    if (!this.active) {
      this.bufferedFinals = [];
      this.bufferedPartial = null;
      return null;
    }

    const initialStart = clampOffset(selectionStart, currentValue.length);
    const initialEnd = Math.max(initialStart, clampOffset(selectionEnd, currentValue.length));
    const finals = this.bufferedFinals;
    const partial = this.bufferedPartial;
    this.bufferedFinals = [];
    this.bufferedPartial = null;

    if (this.finishing) {
      let value = currentValue;
      let selStart = initialStart;
      let selEnd = initialEnd;
      let firstEdit: DictationTextEdit | null = null;
      let lastEdit: DictationTextEdit | null = null;
      for (const item of finals) {
        const edit = this.applyLateFinalAfterUserEdit(item.text, value, selStart, selEnd);
        if (edit) {
          firstEdit ??= edit;
          value = edit.nextValue;
          selStart = edit.selectionStart;
          selEnd = edit.selectionEnd;
          lastEdit = edit;
        }
      }
      if (!firstEdit || !lastEdit) return null;
      return {
        ...lastEdit,
        replaceStart: firstEdit.replaceStart,
        replaceEnd: firstEdit.replaceEnd,
        insertedText: value.slice(firstEdit.replaceStart, this.committedEnd),
        preferNativeUndo: false,
      };
    }

    // Re-anchor at the user's post-IME selection so we never overwrite composed text.
    this.reanchor(currentValue, initialStart, initialEnd);

    let value = currentValue;
    let selStart = initialStart;
    let selEnd = initialEnd;
    let lastEdit: DictationTextEdit | null = null;

    for (const item of finals) {
      const edit = this.onFinal(item.text, value, selStart, selEnd, item.id);
      if (edit) {
        value = edit.nextValue;
        selStart = edit.selectionStart;
        selEnd = edit.selectionEnd;
        lastEdit = edit;
      }
    }
    if (partial !== null) {
      const edit = this.onPartial(partial, value, selStart, selEnd);
      if (edit) {
        value = edit.nextValue;
        selStart = edit.selectionStart;
        selEnd = edit.selectionEnd;
        lastEdit = edit;
      }
    }
    if (!lastEdit) return null;
    return {
      ...lastEdit,
      replaceStart: initialStart,
      replaceEnd: initialEnd,
      insertedText: value.slice(initialStart, selEnd),
      preferNativeUndo: false,
    };
  }

  /** Apply a live `partial` transcript hypothesis. */
  onPartial(text: string, currentValue: string, selectionStart: number, selectionEnd: number): DictationTextEdit | null {
    if (!this.active || this.isFinishingBlocked(currentValue)) return null;
    if (this.imeComposing) { this.bufferedPartial = text; return null; }
    if (this.finishing && this.hasSelectionMoved(currentValue, selectionStart, selectionEnd)) {
      this.finishingUserTouched = true;
      this.sessionContiguous = false;
      return null;
    }
    this.syncExternalChanges(currentValue, selectionStart, selectionEnd);
    const anchor = this.anchor;
    if (!anchor || (!anchor.activated && text === "")) return null;

    const { replaceStart, replaceEnd } = this.currentWriteSpan(anchor);
    if (!this.utteranceBaseline) {
      this.utteranceBaseline = { value: currentValue, start: replaceStart, end: replaceEnd, hadPartial: true };
    } else {
      this.utteranceBaseline.hadPartial = true;
    }

    const prefix = currentValue.slice(0, replaceStart);
    const suffix = currentValue.slice(replaceEnd);
    const insertedText = this.fitToMaxLength(prefix, suffix, joinDictatedChunk(prefix, text));
    const nextValue = `${prefix}${insertedText}${suffix}`;
    const caret = replaceStart + insertedText.length;

    anchor.activated = true;
    this.provisional = insertedText.length > 0 ? { start: replaceStart, end: caret } : null;
    this.committedEnd = replaceStart;
    this.lastAppliedValue = nextValue;
    this.lastAppliedCaret = caret;

    return {
      kind: "partial", nextValue, replaceStart, replaceEnd, insertedText,
      selectionStart: caret, selectionEnd: caret, provisionalRange: this.provisionalRange, preferNativeUndo: false,
    };
  }

  /** Commit a finalized utterance into the session's one undo step. */
  onFinal(text: string, currentValue: string, selectionStart: number, selectionEnd: number, id?: number): DictationTextEdit | null {
    if (!this.active) return null;
    if (this.imeComposing) {
      if (text !== "") this.bufferedFinals.push({ text, id });
      this.bufferedPartial = null;
      return null;
    }
    if (this.finishing) {
      const touched = this.isFinishingBlocked(currentValue);
      const moved = this.hasSelectionMoved(currentValue, selectionStart, selectionEnd);
      if (moved) { this.finishingUserTouched = true; this.sessionContiguous = false; }
      if (touched || moved) return this.applyLateFinalAfterUserEdit(text, currentValue, selectionStart, selectionEnd);
    }
    this.syncExternalChanges(currentValue, selectionStart, selectionEnd);
    const anchor = this.anchor;
    if (!anchor || (!anchor.activated && text === "")) return null;

    const { replaceStart, replaceEnd } = this.currentWriteSpan(anchor);
    const baseline = this.utteranceBaseline ?? { value: currentValue, start: replaceStart, end: replaceEnd, hadPartial: false };

    const prefix = currentValue.slice(0, replaceStart);
    const suffix = currentValue.slice(replaceEnd);
    const insertedText = this.fitToMaxLength(prefix, suffix, joinDictatedChunk(prefix, text));
    const nextValue = `${prefix}${insertedText}${suffix}`;
    const caret = replaceStart + insertedText.length;

    anchor.activated = true;
    this.provisional = null;
    this.utteranceBaseline = null;
    this.committedEnd = caret;
    this.lastAppliedValue = nextValue;
    this.lastAppliedCaret = caret;

    const rawText = text.trim();
    if (rawText.length > 0 && insertedText.trim().length > 0) {
      this.sessionUtterances.push({
        id, start: replaceStart, end: caret,
        leadingWs: /^\s+/.exec(insertedText)?.[0] ?? "",
        trailingWs: /\s+$/.exec(insertedText)?.[0] ?? "",
        rawText, rawInserted: insertedText, currentInserted: insertedText, refined: false,
      });
    }

    if (nextValue !== baseline.value) {
      this.pushUndo({
        beforeValue: baseline.value, beforeStart: baseline.start, beforeEnd: baseline.end,
        afterValue: nextValue, afterCaret: caret,
      });
    }

    return {
      kind: "final", nextValue, replaceStart, replaceEnd, insertedText,
      selectionStart: caret, selectionEnd: caret, provisionalRange: null, preferNativeUndo: !baseline.hadPartial,
    };
  }

  /** Apply a `v: 2` whole-session transcript snapshot (`{ deck: "text" }`). */
  onSnapshot(
    snapshot: VoiceDictationSnapshotEvent,
    currentValue: string,
    selectionStart: number,
    selectionEnd: number,
  ): DictationTextEdit | null {
    if (!this.active) return null;
    const res = applyV2Snapshot(this.v2, snapshot, currentValue, selectionStart, selectionEnd, this.maxLength);
    if (res.undo) this.pushUndo(res.undo);
    return res.edit;
  }

  /** Apply a `holt-live` two-stage refinement frame (`utterance` or `session`). */
  onRefined(
    event: VoiceDictationRefinedEvent,
    currentValue: string,
    selectionStart: number,
    selectionEnd: number,
  ): DictationTextEdit | null {
    if (!this.active) return null;
    if (this.imeComposing) {
      if (this.finishing) this.finishingUserTouched = true;
      this.sessionContiguous = false;
      return null;
    }
    if (event.text.trim().length === 0) return null;
    if (this.finishing && this.hasSelectionMoved(currentValue, selectionStart, selectionEnd)) {
      this.finishingUserTouched = true;
      this.sessionContiguous = false;
    }
    if (this.isFinishingBlocked(currentValue)) return null;
    return event.scope === "utterance"
      ? this.applyUtteranceRefined(event, currentValue, selectionStart, selectionEnd)
      : this.applySessionRefined(event, currentValue);
  }

  private applyUtteranceRefined(
    event: Extract<VoiceDictationRefinedEvent, { scope: "utterance" }>,
    currentValue: string,
    selectionStart: number,
    selectionEnd: number,
  ): DictationTextEdit | null {
    const target = this.sessionUtterances.find((u) => u.id === event.id);
    if (!target) return null;
    const oldStart = target.start;
    const oldEnd = target.end;
    const oldInserted = target.currentInserted;
    const computed = computeUtteranceRefinedEdit({
      target,
      refinedText: event.text,
      currentValue,
      selectionStart,
      selectionEnd,
      maxLength: this.maxLength,
    });
    if (!computed) return null;
    if (computed.kind === "noop") {
      target.refined = true;
      return null;
    }

    const nextValue = computed.nextValue!;
    const insertedText = computed.insertedText!;
    const newEnd = computed.newEnd!;
    const delta = computed.delta!;
    const nextSelStart = computed.nextSelStart!;
    const nextSelEnd = computed.nextSelEnd!;

    target.end = newEnd;
    target.currentInserted = insertedText;
    target.refined = true;
    for (const u of this.sessionUtterances) {
      if (u !== target && u.start >= oldEnd) {
        u.start += delta;
        u.end += delta;
      }
    }
    if (this.committedEnd >= oldEnd) this.committedEnd += delta;
    if (this.provisional && this.provisional.start >= oldEnd) {
      this.provisional = { start: this.provisional.start + delta, end: this.provisional.end + delta };
    }

    const undoPlan = resolveUtteranceRefinedUndo({
      baseline: this.utteranceBaseline,
      oldStart,
      oldEnd,
      oldInserted,
      insertedText,
      newEnd,
      delta,
      currentValue,
      nextValue,
      selStart: computed.selStart!,
      selEnd: computed.selEnd!,
      nextSelEnd,
    });
    this.pushUndo(undoPlan.snapshot);
    this.utteranceBaseline = undoPlan.nextBaseline;

    if (this.lastAppliedValue === currentValue) this.lastAppliedValue = nextValue;
    if (this.lastAppliedCaret !== null && this.lastAppliedCaret >= oldEnd) this.lastAppliedCaret += delta;

    return {
      kind: "refined",
      nextValue,
      replaceStart: oldStart,
      replaceEnd: oldEnd,
      insertedText,
      selectionStart: nextSelStart,
      selectionEnd: nextSelEnd,
      provisionalRange: this.provisionalRange,
      preferNativeUndo: false,
    };
  }

  private applySessionRefined(
    event: Extract<VoiceDictationRefinedEvent, { scope: "session" }>,
    currentValue: string,
  ): DictationTextEdit | null {
    if (!this.sessionContiguous || this.sessionUtterances.length === 0 || this.provisional !== null) {
      return null;
    }
    if (this.lastAppliedValue !== null && currentValue !== this.lastAppliedValue) {
      this.finishingUserTouched = true;
      this.sessionContiguous = false;
      return null;
    }
    const plan = computeSessionRefinedPlan({
      utterances: this.sessionUtterances,
      raw: event.raw,
      refinedText: event.text,
      currentValue,
      maxLength: this.maxLength,
    });
    if (!plan) return null;

    // The refined text is still this session's: its one undo step now ends at
    // the refined text and goes back to where the session began.
    this.undoStack.length = Math.min(this.undoStack.length, this.sessionBaseUndoLength);
    this.sessionUndo = null;
    if (plan.nextValue !== this.sessionBaseValue) {
      this.pushUndo({
        beforeValue: this.sessionBaseValue, beforeStart: this.sessionBaseStart, beforeEnd: this.sessionBaseEnd,
        afterValue: plan.nextValue, afterCaret: plan.caret,
      });
    }

    this.sessionUtterances = plan.nextUtterances;
    this.committedEnd = plan.caret;
    this.lastAppliedValue = plan.nextValue;
    this.lastAppliedCaret = plan.caret;
    if (plan.nextValue === currentValue) return null;

    return {
      kind: "refined",
      nextValue: plan.nextValue,
      replaceStart: plan.replaceStart,
      replaceEnd: plan.replaceEnd,
      insertedText: plan.insertedText,
      selectionStart: plan.caret,
      selectionEnd: plan.caret,
      provisionalRange: null,
      preferNativeUndo: false,
    };
  }

  /** End the dictation session, keeping or discarding any uncommitted partial span. */
  finish(
    currentValue: string,
    selectionStart: number,
    selectionEnd: number,
    options: { keepProvisional?: boolean } = {},
  ): DictationTextEdit | null {
    if (!this.active) return null;
    const keepProvisional = options.keepProvisional !== false;

    let edit: DictationTextEdit | null = null;
    if (this.v2.used) {
      const res = finishV2SnapshotState(this.v2, currentValue, keepProvisional);
      if (res.undo) this.pushUndo(res.undo);
      edit = res.edit;
    } else {
      Object.assign(this.v2, createEmptyV2SnapshotState());
      if (!this.imeComposing) {
        this.syncExternalChanges(currentValue, selectionStart, selectionEnd);
        if (this.provisional) {
          if (keepProvisional) {
            const baseline = this.utteranceBaseline;
            if (baseline && currentValue !== baseline.value) {
              this.pushUndo({
                beforeValue: baseline.value,
                beforeStart: baseline.start,
                beforeEnd: baseline.end,
                afterValue: currentValue,
                afterCaret: this.provisional.end,
              });
            }
          } else {
            edit = buildDiscardProvisionalEdit(currentValue, this.provisional, this.utteranceBaseline);
          }
        }
      }
    }

    this.active = false; this.finishing = false; this.finishingUserTouched = false; this.finishingRangeModified = false;
    this.sessionContiguous = true; this.sessionUtterances = []; this.anchor = null; this.provisional = null;
    this.utteranceBaseline = null; this.lastAppliedValue = null; this.lastAppliedCaret = null;
    this.bufferedFinals = []; this.bufferedPartial = null;
    // Keep any selection-deferred late final alive past `finished` unless explicitly cancelled.
    if (!keepProvisional) { this.deferredFinal = null; this.v2.deferredSnapshot = null; }
    return edit;
  }

  /**
   * Flush a late `final` or v2 snapshot deferred behind an overlapping selection
   * (returns an edit on collapse/blur/pre-send when span text is unchanged).
   */
  flushDeferredLateFinal(
    currentValue: string,
    selectionStart: number,
    selectionEnd: number,
    force = false,
  ): DictationTextEdit | null {
    if (this.v2.deferredSnapshot) {
      return flushDeferredV2Snapshot(this.v2, currentValue, selectionStart, selectionEnd, this.maxLength, force);
    }
    if (!this.deferredFinal) return null;
    const resolved = resolveDeferredLateFinal(
      this.deferredFinal,
      currentValue,
      selectionStart,
      selectionEnd,
      this.maxLength,
      force,
    );
    if (resolved.status === "wait") return null;
    this.deferredFinal = null;
    if (resolved.status === "discard") {
      if (this.active && this.finishing) this.finishingRangeModified = true;
      return null;
    }
    return this.commitLateFinalResult(resolved.result);
  }

  /**
   * Revert the most recent dictation session (everything it wrote, all its
   * utterances and refinements) if the box still holds its exact value (matching MessageInput's mention-undo guard).
   * Returns `null` when the user has already edited further, letting native
   * browser Undo handle it.
   */
  undo(currentValue: string): DictationTextEdit | null {
    const top = this.undoStack[this.undoStack.length - 1];
    if (!top || currentValue !== top.afterValue) return null;
    this.undoStack.pop();
    if (top === this.sessionUndo) this.sessionUndo = null;
    this.deferredFinal = null;
    this.v2.deferredSnapshot = null;

    // If dictating when the user hits Cmd+Z, drop any live provisional state
    // and re-anchor at the restored selection.
    if (this.active) {
      this.sessionContiguous = false;
      if (this.finishing) {
        this.finishingUserTouched = true;
        this.v2.finishingUserTouched = true;
        this.v2.finishingRangeModified = true;
      }
      this.anchor = { start: top.beforeStart, end: top.beforeEnd, activated: false };
      this.committedEnd = top.beforeStart;
      this.provisional = null;
      this.v2.provisional = null;
      this.utteranceBaseline = null;
      this.lastAppliedValue = top.beforeValue;
      this.lastAppliedCaret = top.beforeEnd;
      if (this.v2.used && !this.finishing) {
        beginV2SnapshotState(this.v2, top.beforeValue, top.beforeStart, top.beforeEnd);
        this.v2.used = true;
      }
    }

    return {
      kind: "undo",
      nextValue: top.beforeValue,
      replaceStart: 0,
      replaceEnd: currentValue.length,
      insertedText: top.beforeValue,
      selectionStart: top.beforeStart,
      selectionEnd: top.beforeEnd,
      provisionalRange: null,
      preferNativeUndo: false,
    };
  }

  /** Clear undo history (e.g. on channel switch or message submit). */
  clearUndoHistory(): void {
    this.undoStack = [];
    this.sessionBaseUndoLength = 0;
    this.sessionUndo = null;
  }

  private isFinishingBlocked(currentValue: string): boolean {
    if (!this.finishing) return false;
    if (this.lastAppliedValue !== null && currentValue !== this.lastAppliedValue) {
      this.finishingUserTouched = true;
      this.sessionContiguous = false;
    }
    return this.finishingUserTouched;
  }

  private hasSelectionMoved(currentValue: string, selectionStart: number, selectionEnd: number): boolean {
    if (this.lastAppliedCaret === null) return false;
    const start = clampOffset(selectionStart, currentValue.length);
    const end = Math.max(start, clampOffset(selectionEnd, currentValue.length));
    return start !== this.lastAppliedCaret || end !== this.lastAppliedCaret;
  }

  private applyLateFinalAfterUserEdit(
    text: string,
    currentValue: string,
    selectionStart: number,
    selectionEnd: number,
  ): DictationTextEdit | null {
    if (!text || this.finishingRangeModified || !this.anchor || this.lastAppliedValue === null) return null;
    if (!this.anchor.activated && this.anchor.start !== this.anchor.end) {
      this.finishingRangeModified = true;
      this.deferredFinal = null;
      return null;
    }
    const { replaceStart, replaceEnd } = this.currentWriteSpan(this.anchor);
    if (replaceEnd > this.lastAppliedValue.length) return null;
    const candidate: DeferredLateFinal = {
      text,
      expectedHead: this.lastAppliedValue.slice(0, replaceEnd),
      replaceStart,
      replaceEnd,
    };
    const resolved = resolveDeferredLateFinal(candidate, currentValue, selectionStart, selectionEnd, this.maxLength, false);
    if (resolved.status === "wait") {
      this.deferredFinal = candidate;
      return null;
    }
    this.deferredFinal = null;
    if (resolved.status === "discard") {
      this.finishingRangeModified = true;
      return null;
    }
    return this.commitLateFinalResult(resolved.result);
  }

  private commitLateFinalResult(result: LateFinalAfterEditResult): DictationTextEdit {
    if (this.active && this.anchor) {
      this.anchor.activated = true; this.provisional = null; this.utteranceBaseline = null; this.sessionContiguous = false;
      this.committedEnd = result.newCommittedEnd; this.lastAppliedValue = result.edit.nextValue; this.lastAppliedCaret = result.edit.selectionEnd;
    }
    return result.edit;
  }

  private currentWriteSpan(anchor: AnchorState): { replaceStart: number; replaceEnd: number } {
    if (this.provisional) return { replaceStart: this.provisional.start, replaceEnd: this.provisional.end };
    if (!anchor.activated) return { replaceStart: anchor.start, replaceEnd: anchor.end };
    return { replaceStart: this.committedEnd, replaceEnd: this.committedEnd };
  }

  private syncExternalChanges(currentValue: string, selectionStart: number, selectionEnd: number): void {
    const start = clampOffset(selectionStart, currentValue.length);
    const end = Math.max(start, clampOffset(selectionEnd, currentValue.length));
    const valueChanged = this.lastAppliedValue !== null && currentValue !== this.lastAppliedValue;
    const selectionMoved = this.lastAppliedCaret !== null && (start !== this.lastAppliedCaret || end !== this.lastAppliedCaret);
    if (valueChanged || selectionMoved) {
      if (this.finishing && valueChanged) { this.finishingUserTouched = true; this.sessionContiguous = false; }
      this.reanchor(currentValue, start, end);
    }
  }

  private reanchor(currentValue: string, selectionStart: number, selectionEnd: number): void {
    const start = clampOffset(selectionStart, currentValue.length);
    const end = Math.max(start, clampOffset(selectionEnd, currentValue.length));
    if (this.sessionUtterances.length === 0) {
      this.sessionBaseValue = currentValue; this.sessionBaseStart = start; this.sessionBaseEnd = end; this.sessionBaseUndoLength = this.undoStack.length;
    } else {
      this.sessionContiguous = false;
    }
    this.anchor = { start, end, activated: false }; this.committedEnd = start; this.provisional = null;
    this.utteranceBaseline = null; this.lastAppliedValue = currentValue; this.lastAppliedCaret = end;
  }

  private fitToMaxLength(prefix: string, suffix: string, candidate: string): string {
    if (this.maxLength === undefined) return candidate;
    return truncateCodeUnits(candidate, Math.max(0, this.maxLength - prefix.length - suffix.length));
  }

  /**
   * Records a write of this session's. One that carries on from the session's
   * entry (nothing else changed the text in between) extends it, so the
   * session stays one undo step however many utterances it has; after someone
   * else's edit, the write is a step of its own and that edit stays.
   */
  private pushUndo(snapshot: DictationUndoSnapshot): void {
    const top = this.undoStack[this.undoStack.length - 1];
    if (top && top === this.sessionUndo && top.afterValue === snapshot.beforeValue) {
      const extended = { ...top, afterValue: snapshot.afterValue, afterCaret: snapshot.afterCaret };
      this.undoStack[this.undoStack.length - 1] = extended;
      this.sessionUndo = extended;
      return;
    }
    this.sessionUndo = snapshot;
    this.undoStack.push(snapshot);
    if (this.undoStack.length > MAX_UNDO_SNAPSHOTS) {
      this.undoStack.shift();
      if (this.sessionBaseUndoLength > 0) {
        this.sessionBaseUndoLength -= 1;
      }
    }
  }
}
