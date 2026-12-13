/**
 * The expanded composer's live Markdown editor (#triage:#671): CodeMirror 6
 * holding the Markdown source, drawn the way the message will show it
 * (Kirby's rules, #triage:#668 msg b7a3e2cb). Loaded on its own, only when the
 * composer expands with `composer_live_markdown_v0` on.
 *
 *  - The document IS the composer's text: what is kept, sent and copied is the
 *    Markdown source, byte for byte what the textarea would hold.
 *  - Bold, italic, strikethrough, code and links show their marks only while
 *    the caret is in that span; a heading's `#` and a quote's `>` while the
 *    caret is on that line; a list marker is always the bullet or number.
 *    What is drawn comes from the message renderer's own parse
 *    (liveMarkdownSpans.ts): what it cannot be sure of stays source.
 *  - While an input method composes, nothing drawn changes (Tenny's
 *    condition 1): the decorations follow the text without being rebuilt
 *    until the composition ends.
 *  - Voice dictation's silent writes stay out of the undo history and become
 *    one undo step together before the next thing the person does (condition 2).
 *  - A mention picked for the message is one unit: the caret skips it and one
 *    Backspace deletes it; its text stays the stored `@name`.
 *
 * The composer reaches it only through its `ComposerField` (composerField.ts).
 */
import { Annotation, Compartment, EditorSelection, EditorState, Prec, RangeSetBuilder, StateEffect, StateField, Transaction } from "@codemirror/state";
import type { ChangeSpec, Extension, Range, Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, placeholder as placeholderExtension } from "@codemirror/view";
import type { DecorationSet, KeyBinding, ViewUpdate } from "@codemirror/view";
import { defaultKeymap, deleteCharBackwardStrict, history, historyKeymap, insertNewline, isolateHistory, redo, undo } from "@codemirror/commands";
import { structuredRaftMentionRanges } from "@botiverse/raft-shared";
import type { ComposerField, ComposerFieldEdit, ComposerSelection } from "./composerField";
import type { DictationRange } from "./voiceDictationTextHelpers";
import { liveMarkdownSpans } from "./liveMarkdownSpans";
import type { LiveMarkdownSpan } from "./liveMarkdownSpans";
import { pastedMarkdown } from "./liveMarkdownPaste";
import { insertPastedText, pastedPlainText } from "./composerPaste";
import { MARKDOWN_BLOCKQUOTE_BASE_CLASS } from "../../components/markdown/MarkdownContent";

/** A write that is not the person's own edit: the composer already knows the text. */
const programmatic = Annotation.define<true>();
/** One of voice dictation's silent writes, which the open dictation run already accounts for. */
const dictationWrite = Annotation.define<true>();
const setMentionNames = StateEffect.define<readonly string[]>();
const setProvisionalRange = StateEffect.define<DictationRange | null>();
const refreshDrawing = StateEffect.define<null>();

const mentionNamesField = StateField.define<readonly string[]>({
  create: () => [],
  update: (names, tr) => tr.effects.find((effect) => effect.is(setMentionNames))?.value ?? names,
});

const provisionalField = StateField.define<DictationRange | null>({
  create: () => null,
  update(range, tr) {
    const next = tr.effects.find((effect) => effect.is(setProvisionalRange));
    if (next) return next.value;
    if (!range || !tr.docChanged) return range;
    return { start: tr.changes.mapPos(range.start, 1), end: tr.changes.mapPos(range.end, -1) };
  },
});

// Message styles, from the same classes the message body draws with.
const INLINE_CLASS: Record<string, string> = {
  strong: "font-bold",
  emphasis: "italic",
  delete: "line-through",
  inlineCode: "rounded-sticker bg-fill-muted px-1 font-mono [font-size:0.875em] text-foreground",
  link: "text-info underline decoration-1 underline-offset-2",
};
const HEADING_CLASS: Record<number, string> = {
  1: "text-[1.286em] font-bold leading-tight",
  2: "text-[1.143em] font-bold leading-tight",
  3: "text-[1.071em] font-bold leading-tight",
  4: "font-bold leading-tight",
  5: "font-bold leading-tight",
  6: "font-bold leading-tight",
};
// The marks shown under the caret: the text's own ink, dimmed (not a grey text colour: raft-ui keeps those for helper text).
const SYNTAX_CLASS = "opacity-50";
const MENTION_CLASS = "font-bold text-foreground";
/**
 * Lines drawn as the message draws its blocks. CodeMirror's own line padding
 * (unlayered CSS, as the editor theme below must be to reset it) outranks
 * Tailwind's layered utilities, so the inline padding these blocks take from
 * the message classes is restated in the theme for their marker class
 * (`cm-live-quote`, `cm-live-code`), in the same spacing tokens (#triage:#673).
 */
const QUOTE_LINE_CLASS = `${MARKDOWN_BLOCKQUOTE_BASE_CLASS} cm-live-quote`;
const CODE_LINE_CLASS = "bg-fill-muted font-mono [font-size:0.875em] cm-live-code";
const PROVISIONAL_CLASS = "underline decoration-dotted decoration-foreground-hint decoration-1 underline-offset-2";

class ListMarkerWidget extends WidgetType {
  constructor(readonly ordered: boolean, readonly number: number) {
    super();
  }

  eq(other: ListMarkerWidget) {
    return other.ordered === this.ordered && other.number === this.number;
  }

  toDOM() {
    const marker = document.createElement("span");
    marker.className = "inline-block min-w-5 pe-1.5";
    marker.setAttribute("aria-hidden", "true");
    marker.textContent = this.ordered ? `${this.number}.` : "•";
    return marker;
  }
}

const hidden = Decoration.replace({});
const syntax = Decoration.mark({ class: SYNTAX_CLASS });

function caretTouches(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((range) => range.from <= to && range.to >= from);
}

function caretOnLines(state: EditorState, from: number, to: number): boolean {
  const first = state.doc.lineAt(from).from;
  const last = state.doc.lineAt(to).to;
  return caretTouches(state, first, last);
}

/** What the editor draws for `state`, given whether it has focus (blurred, every mark hides). */
export function liveMarkdownDecorations(state: EditorState, focused: boolean): DecorationSet {
  const source = state.doc.toString();
  const ranges: Range<Decoration>[] = [];
  const lineClasses = new Map<number, string[]>();
  const addLineClass = (pos: number, className: string) => {
    const from = state.doc.lineAt(pos).from;
    lineClasses.set(from, [...(lineClasses.get(from) ?? []), className]);
  };
  const reveal = (span: LiveMarkdownSpan) => focused && (span.kind === "inline"
    ? caretTouches(state, span.from, span.to)
    : caretOnLines(state, span.from, span.to));
  for (const span of liveMarkdownSpans(source)) {
    switch (span.kind) {
      case "inline": {
        ranges.push(Decoration.mark({ class: INLINE_CLASS[span.style] }).range(span.from, span.to));
        const shown = reveal(span);
        for (const mark of span.marks) ranges.push((shown ? syntax : hidden).range(mark.from, mark.to));
        break;
      }
      case "heading":
        addLineClass(span.from, HEADING_CLASS[span.depth] ?? HEADING_CLASS[6]!);
        ranges.push((reveal(span) ? syntax : hidden).range(span.mark.from, span.mark.to));
        break;
      case "quoteLine":
        addLineClass(span.from, QUOTE_LINE_CLASS);
        ranges.push((reveal(span) ? syntax : hidden).range(span.mark.from, span.mark.to));
        break;
      case "listMarker":
        ranges.push(Decoration.replace({ widget: new ListMarkerWidget(span.ordered, span.number) }).range(span.mark.from, span.mark.to));
        break;
      case "codeBlock":
        for (let line = state.doc.lineAt(span.from); ; line = state.doc.line(line.number + 1)) {
          addLineClass(line.from, CODE_LINE_CLASS);
          if (line.to >= span.to || line.number === state.doc.lines) break;
        }
        for (const fence of span.fences) if (fence.to > fence.from) ranges.push(syntax.range(fence.from, fence.to));
        break;
    }
  }
  for (const name of state.field(mentionNamesField)) {
    for (const { start, end } of structuredRaftMentionRanges(source, name)) ranges.push(Decoration.mark({ class: MENTION_CLASS }).range(start, end));
  }
  const provisional = state.field(provisionalField);
  if (provisional && provisional.end > provisional.start) ranges.push(Decoration.mark({ class: PROVISIONAL_CLASS }).range(provisional.start, provisional.end));
  for (const [from, classes] of lineClasses) ranges.push(Decoration.line({ class: classes.join(" ") }).range(from));
  return Decoration.set(ranges, true);
}

/** The ranges the caret treats as one character: a picked mention and a list marker. */
function atomicRanges(state: EditorState) {
  const source = state.doc.toString();
  const marked: SourceSpan[] = [];
  for (const name of state.field(mentionNamesField)) {
    for (const { start, end } of structuredRaftMentionRanges(source, name)) marked.push({ from: start, to: end });
  }
  for (const span of liveMarkdownSpans(source)) if (span.kind === "listMarker") marked.push(span.mark);
  marked.sort((a, b) => a.from - b.from);
  const builder = new RangeSetBuilder<Decoration>();
  let end = -1;
  for (const range of marked) {
    if (range.from < end) continue;
    builder.add(range.from, range.to, hidden);
    end = range.to;
  }
  return builder.finish();
}

interface SourceSpan {
  from: number;
  to: number;
}

/**
 * Draws the source. While an input method composes, the drawing is only moved
 * along with the text, never rebuilt (a rebuild under a composition breaks
 * CJK input: dropped or doubled characters, worst on Android); it is rebuilt
 * once the composition ends.
 */
const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    atoms: DecorationSet;
    composing = false;

    constructor(readonly view: EditorView) {
      this.decorations = liveMarkdownDecorations(view.state, view.hasFocus);
      this.atoms = atomicRanges(view.state);
    }

    update(update: ViewUpdate) {
      const frozen = this.composing || update.view.composing;
      if (frozen) {
        if (update.docChanged) {
          this.decorations = this.decorations.map(update.changes);
          this.atoms = this.atoms.map(update.changes);
        }
        return;
      }
      const effects = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refreshDrawing) || effect.is(setMentionNames) || effect.is(setProvisionalRange)));
      if (update.docChanged || update.selectionSet || update.focusChanged || effects) {
        this.decorations = liveMarkdownDecorations(update.state, update.view.hasFocus);
        if (update.docChanged || effects) this.atoms = atomicRanges(update.state);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atoms ?? Decoration.none),
    eventHandlers: {
      compositionstart() {
        this.composing = true;
      },
      compositionend() {
        this.composing = false;
        // After the editor has taken the composition's text in.
        const { view } = this;
        setTimeout(() => {
          if (!view.composing) view.dispatch({ effects: refreshDrawing.of(null) });
        }, 0);
      },
    },
  },
);

/** The list marker a line starts with: its indent, the marker and its space, and the item's text after it. */
const LIST_LINE = /^(\s*)([*+-]|(\d{1,9})([.)]))([ \t]+)(.*)$/;

/**
 * Enter in a list item (Kirby): on an item with text, a new item of the same
 * list (the next number); on an empty item, the item becomes a paragraph.
 */
export function continueList(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (!range.empty || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(range.head);
  const match = LIST_LINE.exec(line.text);
  if (!match || !isListMarkerAt(state, line.from + match[1]!.length)) return false;
  const [, indent, bullet, number, delimiter, , rest] = match;
  const markerEnd = line.from + line.text.length - rest!.length;
  if (range.head < markerEnd) return false;
  if (!rest!.trim()) {
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "" }, userEvent: "delete.list" });
    return true;
  }
  const marker = number ? `${Number(number) + 1}${delimiter}` : bullet;
  view.dispatch(state.replaceSelection(`\n${indent}${marker} `), { userEvent: "input.list" });
  return true;
}

/** Backspace right after a list item's marker: the item becomes a paragraph (Kirby). */
export function exitListAtStart(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (!range.empty || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(range.head);
  const match = LIST_LINE.exec(line.text);
  if (!match || !isListMarkerAt(state, line.from + match[1]!.length)) return false;
  const markerFrom = line.from + match[1]!.length;
  const markerEnd = line.from + line.text.length - match[6]!.length;
  if (range.head !== markerEnd) return false;
  view.dispatch({ changes: { from: markerFrom, to: markerEnd, insert: "" }, userEvent: "delete.list" });
  return true;
}

/** Whether the message renderer reads a list marker at `pos` (not `-` in code, say). */
function isListMarkerAt(state: EditorState, pos: number): boolean {
  return liveMarkdownSpans(state.doc.toString()).some((span) => span.kind === "listMarker" && span.mark.from === pos);
}

/** As much of `text` as fits in `room` code units, never ending inside a surrogate pair. */
function fitText(text: string, room: number): string {
  if (text.length <= room) return text;
  const fitted = text.slice(0, Math.max(0, room));
  const last = fitted.charCodeAt(fitted.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? fitted.slice(0, -1) : fitted;
}

/** Changes that turn `doc` into `next`, as one replacement of the part that differs. */
function diff(doc: Text, next: string): ChangeSpec | null {
  const current = doc.toString();
  if (current === next) return null;
  let start = 0;
  const max = Math.min(current.length, next.length);
  while (start < max && current.charCodeAt(start) === next.charCodeAt(start)) start += 1;
  let end = 0;
  while (end < max - start && current.charCodeAt(current.length - 1 - end) === next.charCodeAt(next.length - 1 - end)) end += 1;
  return { from: start, to: current.length - end, insert: next.slice(start, next.length - end) };
}

export interface LiveMarkdownEditorOptions {
  parent: HTMLElement;
  value: string;
  selection: ComposerSelection;
  placeholder: string;
  /** -1 for none. */
  maxLength: number;
  contentAttributes: Record<string, string>;
  className: string;
  /** The person changed the text (typing, a paste, Undo, a format tool): the composer's change handler. */
  onChange: (value: string, caret: number) => void;
  /** The composer's own keys (send, the pickers, dictation); it calls preventDefault on what it takes. */
  onKeyDown: (event: KeyboardEvent) => void;
  /** The composer's paste (files); true when it took the paste. */
  onPaste: (event: ClipboardEvent) => boolean;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
}

export interface LiveMarkdownEditor {
  readonly field: ComposerField;
  readonly view: EditorView;
  setMentionNames(names: readonly string[]): void;
  setProvisionalRange(range: DictationRange | null): void;
  setPlaceholder(text: string): void;
  destroy(): void;
}

/**
 * CodeMirror's default keys, less the ones that write text a textarea would
 * not (Mod-Enter's blank line, indenting, moving and copying lines): the same
 * keys must make the same text in both (Tenny's condition 5).
 */
const TEXTAREA_ALIKE_KEYS = new Set(["Mod-Enter", "Mod-[", "Mod-]", "Alt-ArrowUp", "Alt-ArrowDown", "Shift-Alt-ArrowUp", "Shift-Alt-ArrowDown", "Shift-Mod-k", "Mod-/", "Alt-A", "Ctrl-m", "Mod-Alt-\\", "Shift-Mod-\\", "Escape"]);
const textareaAlikeKeymap: readonly KeyBinding[] = defaultKeymap.filter((binding) => !binding.key || !TEXTAREA_ALIKE_KEYS.has(binding.key));
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"]);

/** Plain text only for the paste the next ⌘⇧V / Ctrl+Shift+V makes, whatever the browser hands it. */
function isPlainPasteKey(event: KeyboardEvent) {
  return (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "v";
}

export function createLiveMarkdownEditor(options: LiveMarkdownEditorOptions): LiveMarkdownEditor {
  // Voice dictation's silent writes since the last thing the person did: the
  // part of the text they replaced (`from`..`to` now, `before` as it was).
  let dictation: { from: number; to: number; before: string } | null = null;
  let plainPaste = false;
  let view: EditorView;
  const changeListeners = new Set<() => void>();

  /** Dictation's writes as one undo step: put the text back as it was, then write it again as one edit. */
  const commitDictation = () => {
    const run = dictation;
    dictation = null;
    if (!run) return;
    const after = view.state.sliceDoc(run.from, run.to);
    if (after === run.before) return;
    const selection = view.state.selection;
    view.dispatch({
      changes: { from: run.from, to: run.to, insert: run.before },
      annotations: [programmatic.of(true), Transaction.addToHistory.of(false)],
    });
    view.dispatch({
      changes: { from: run.from, to: run.from + run.before.length, insert: after },
      selection,
      userEvent: "input.dictation",
      annotations: [programmatic.of(true), isolateHistory.of("full")],
    });
  };

  // Past maxlength, an insertion is cut to what fits, as a textarea cuts it (never inside a surrogate pair).
  const fitsMaxLength = EditorState.transactionFilter.of((tr) => {
    if (options.maxLength < 0 || !tr.docChanged || tr.annotation(programmatic) || tr.newDoc.length <= options.maxLength) return tr;
    if (tr.startState.doc.length >= tr.newDoc.length) return tr;
    const edits: Array<{ from: number; to: number; insert: string }> = [];
    tr.changes.iterChanges((from, to, _fromB, _toB, inserted) => edits.push({ from, to, insert: inserted.toString() }));
    if (edits.length !== 1) return [];
    const [edit] = edits as [{ from: number; to: number; insert: string }];
    const insert = fitText(edit.insert, options.maxLength - (tr.startState.doc.length - (edit.to - edit.from)));
    return { changes: { ...edit, insert }, selection: EditorSelection.cursor(edit.from + insert.length), userEvent: tr.annotation(Transaction.userEvent) };
  });

  // After CodeMirror has the new state: what the format bar reads (ComposerField.subscribe).
  const notifyChange = EditorView.updateListener.of((update) => {
    if (update.docChanged || update.selectionSet) for (const listener of changeListeners) listener();
  });

  const announce = EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;
    // An edit that did not end the run first (CodeMirror's own text drag, say) moves its range with the text.
    for (const tr of update.transactions) {
      if (!dictation || !tr.docChanged || tr.annotation(dictationWrite)) continue;
      const from = tr.changes.mapPos(dictation.from, -1);
      const to = Math.max(from, tr.changes.mapPos(dictation.to, 1));
      dictation = { ...dictation, from, to };
    }
    if (update.transactions.every((tr) => !tr.docChanged || tr.annotation(programmatic))) return;
    options.onChange(update.state.doc.toString(), update.state.selection.main.head);
  });

  const domHandlers = Prec.highest(EditorView.domEventHandlers({
    keydown(event) {
      if (isPlainPasteKey(event)) plainPaste = true;
      // The composer's keys first: send, the pickers, and dictation's own Undo of what it just wrote.
      options.onKeyDown(event);
      if (event.defaultPrevented) return true;
      // Anything else the person does ends the dictation's undo step first.
      if (!MODIFIER_KEYS.has(event.key)) commitDictation();
      return false;
    },
    beforeinput() {
      commitDictation();
      return false;
    },
    paste(event) {
      commitDictation();
      const plainOnly = plainPaste;
      plainPaste = false;
      if (options.onPaste(event)) {
        event.preventDefault();
        return true;
      }
      const data = event.clipboardData;
      const html = plainOnly ? "" : data?.getData("text/html") ?? "";
      const markdown = html ? pastedMarkdown(html) : "";
      if (markdown) {
        const { start, end } = field.getSelection();
        const room = options.maxLength < 0 ? markdown.length : options.maxLength - (view.state.doc.length - (end - start));
        field.replaceRange({ from: start, to: end, text: fitText(markdown, room), mode: "paste" });
        event.preventDefault();
        return true;
      }
      if (pastedPlainText(data) && insertPastedText(field, data)) {
        event.preventDefault();
        return true;
      }
      return false;
    },
    compositionstart() {
      commitDictation();
      options.onCompositionStart();
      return false;
    },
    compositionend() {
      options.onCompositionEnd();
      return false;
    },
    // A dropped file is the composer's attachment (its root takes the drop), never text read into the editor.
    drop(event) {
      commitDictation();
      return Boolean(event.dataTransfer?.types.includes("Files"));
    },
  }));
  const placeholderSlot = new Compartment();
  const historySlot = new Compartment();
  const attributesSlot = new Compartment();
  const attributes = (label: string) => EditorView.contentAttributes.of({ ...options.contentAttributes, "aria-label": label, "aria-multiline": "true", role: "textbox" });

  const extensions: Extension[] = [
    historySlot.of(history()),
    domHandlers,
    keymap.of([
      { key: "Enter", run: continueList },
      // A plain line break and a one-character delete, as a textarea makes them (no copied indent, no indent unit).
      { key: "Enter", run: insertNewline, shift: insertNewline },
      { key: "Backspace", run: exitListAtStart },
      { key: "Backspace", run: deleteCharBackwardStrict, shift: deleteCharBackwardStrict },
      { key: "Mod-z", run: (target) => { commitDictation(); return undo(target); }, preventDefault: true },
      { key: "Mod-y", run: (target) => { commitDictation(); return redo(target); }, preventDefault: true },
      { key: "Mod-Shift-z", run: (target) => { commitDictation(); return redo(target); }, preventDefault: true },
      ...historyKeymap,
      ...textareaAlikeKeymap,
    ]),
    EditorView.lineWrapping,
    EditorView.perLineTextDirection.of(true),
    attributesSlot.of(attributes(options.placeholder)),
    EditorView.editorAttributes.of({ class: options.className }),
    placeholderSlot.of(placeholderExtension(options.placeholder)),
    mentionNamesField,
    provisionalField,
    livePreview,
    fitsMaxLength,
    announce,
    notifyChange,
    EditorView.theme({
      "&": { color: "inherit", backgroundColor: "transparent", fontSize: "inherit" },
      "&.cm-focused": { outline: "none" },
      ".cm-scroller": { fontFamily: "inherit", lineHeight: "inherit", overflow: "auto" },
      ".cm-content": { padding: "0", caretColor: "currentColor" },
      ".cm-line": { padding: "0" },
      // The message quote's `ps-2.5` (MARKDOWN_BLOCKQUOTE_BASE_CLASS) and the code block's `px-2`.
      ".cm-line.cm-live-quote": { paddingInlineStart: "calc(var(--spacing) * 2.5)" },
      ".cm-line.cm-live-code": { paddingInlineStart: "calc(var(--spacing) * 2)", paddingInlineEnd: "calc(var(--spacing) * 2)" },
      // As dim as the textarea's placeholder reads, in the text's own ink (see SYNTAX_CLASS).
      ".cm-placeholder": { color: "inherit", opacity: "0.5" },
    }),
  ];

  view = new EditorView({
    parent: options.parent,
    state: EditorState.create({
      doc: options.value,
      selection: EditorSelection.range(options.selection.start, options.selection.end),
      extensions,
    }),
  });

  const field: ComposerField = {
    element: view.contentDOM,
    get maxLength() {
      return options.maxLength;
    },
    getValue: () => view.state.doc.toString(),
    getSelection: () => {
      const { main } = view.state.selection;
      return { start: main.from, end: main.to };
    },
    setSelection: ({ start, end }) => {
      const length = view.state.doc.length;
      view.dispatch({ selection: EditorSelection.range(Math.min(start, length), Math.min(end, length)), annotations: programmatic.of(true) });
    },
    setValue: (value, caret) => {
      // The composer writes the whole text (a send clearing it, dictation's own Undo, a mention): no undo step
      // of dictation's is left to make, as a textarea keeps none across such a write.
      dictation = null;
      const changes = diff(view.state.doc, value);
      if (!changes && caret === undefined) return;
      const at = caret === undefined ? undefined : Math.min(caret, value.length);
      view.dispatch({
        changes: changes ?? [],
        selection: at === undefined ? undefined : EditorSelection.cursor(at),
        annotations: [programmatic.of(true), Transaction.addToHistory.of(false)],
      });
      // Nor any undo step from before it: those were made on a text that is gone (a textarea loses its own the same way).
      if (changes) {
        view.dispatch({ effects: historySlot.reconfigure([]) });
        view.dispatch({ effects: historySlot.reconfigure(history()) });
      }
    },
    replaceRange: (edit: ComposerFieldEdit) => {
      if (!field.isEditable()) return false;
      const selection = edit.selection ? EditorSelection.range(edit.selection.start, edit.selection.end) : undefined;
      if (edit.mode === "silent") {
        const doc = view.state.doc;
        if (!dictation) dictation = { from: edit.from, to: edit.to, before: doc.sliceString(edit.from, edit.to) };
        else {
          if (edit.from < dictation.from) {
            dictation.before = doc.sliceString(edit.from, dictation.from) + dictation.before;
            dictation.from = edit.from;
          }
          if (edit.to > dictation.to) {
            dictation.before += doc.sliceString(dictation.to, edit.to);
            dictation.to = edit.to;
          }
        }
        dictation.to += edit.text.length - (edit.to - edit.from);
        view.dispatch({
          changes: { from: edit.from, to: edit.to, insert: edit.text },
          // Blurred, the caret moves with the text, or to the end of the text written when that is where it goes (as the textarea's does).
          selection: view.hasFocus || (selection?.empty && selection.head === edit.from + edit.text.length) ? selection : undefined,
          annotations: [programmatic.of(true), dictationWrite.of(true), Transaction.addToHistory.of(false)],
        });
        return true;
      }
      commitDictation();
      if (edit.mode === "typing" || edit.mode === "native") view.focus();
      view.dispatch({
        changes: { from: edit.from, to: edit.to, insert: edit.text },
        selection: selection ?? EditorSelection.cursor(edit.from + edit.text.length),
        userEvent: edit.mode === "paste" ? "input.paste" : "input",
        annotations: edit.mode === "paste" ? isolateHistory.of("full") : [],
        scrollIntoView: true,
      });
      return true;
    },
    focus: (focusOptions) => {
      if (focusOptions?.preventScroll) view.contentDOM.focus({ preventScroll: true });
      else view.focus();
    },
    blur: () => view.contentDOM.blur(),
    hasFocus: () => view.hasFocus,
    isEditable: () => view.state.facet(EditorView.editable) && !view.state.readOnly,
    subscribe: (listener) => {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
  };

  return {
    field,
    view,
    setMentionNames: (names) => view.dispatch({ effects: setMentionNames.of(names) }),
    setProvisionalRange: (range) => view.dispatch({ effects: setProvisionalRange.of(range) }),
    setPlaceholder: (text) => view.dispatch({ effects: [placeholderSlot.reconfigure(placeholderExtension(text)), attributesSlot.reconfigure(attributes(text))] }),
    destroy: () => {
      commitDictation();
      view.destroy();
    },
  };
}
