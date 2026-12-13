/**
 * The composer's text field as everything around it uses it (#triage:#671,
 * Tenny's condition 4 in #triage:#668): autocomplete, file paste, quote reply,
 * drafts, the format tools and voice dictation read and write the field only
 * through `ComposerField`, never through a `<textarea>` directly, so the field
 * itself can be a textarea or the live-Markdown editor and nothing else
 * changes. Offsets are UTF-16 indexes into the field's text, as a textarea's.
 */
export interface ComposerSelection {
  start: number;
  end: number;
}

/**
 * How an edit enters the field:
 *  - `typing`: as typing the text would. The field's own Undo takes it back and
 *    the field announces it (a textarea's input event), so the composer's
 *    change handler sees it.
 *  - `paste`: the same, in an undo step of its own (a native paste is one).
 *  - `native`: through the field's own edit only, into its undo history; where
 *    the field has none (a browser without execCommand, or refusing it),
 *    nothing happens and `replaceRange` answers false, so the caller can
 *    write it `silent`ly instead (voice dictation's single-shot final).
 *  - `silent`: written without an announcement or an undo entry; the caller
 *    takes the new text into composer state itself (voice dictation's partial
 *    and refined results). A field without focus keeps its caret where the
 *    text around it moved it, or at the end of the text when `selection` is
 *    exactly there: placing a caret can pull focus on some browsers.
 */
export type ComposerEditMode = "typing" | "paste" | "native" | "silent";

export interface ComposerFieldEdit {
  /** The range the text replaces. */
  from: number;
  to: number;
  text: string;
  /** The selection after the edit. Left out, the field keeps its selection where the text around it moved it. */
  selection?: ComposerSelection;
  mode: ComposerEditMode;
}

export interface ComposerField {
  /** The element that holds focus and fires the field's DOM events. */
  readonly element: HTMLElement;
  getValue(): string;
  getSelection(): ComposerSelection;
  setSelection(selection: ComposerSelection): void;
  /**
   * Writes the whole text without an announcement or an undo entry: a restored
   * draft, a send clearing the box. The caret goes to `caret` when given.
   */
  setValue(value: string, caret?: number): void;
  /** Applies `edit`; false when the field takes no edits (disabled, read-only), or a `native` edit it cannot make. */
  replaceRange(edit: ComposerFieldEdit): boolean;
  focus(options?: FocusOptions): void;
  blur(): void;
  hasFocus(): boolean;
  /** Whether the field takes edits now. */
  isEditable(): boolean;
  /** The field's maximum length in UTF-16 units, or -1 for none. */
  readonly maxLength: number;
  /**
   * Calls `listener` after the text or the selection may have changed (typing, a caret move, `setValue`);
   * the returned function stops it. The format bar's pressed state follows the field with it.
   */
  subscribe?(listener: () => void): () => void;
}

/** A quote reply's text segment (ComposerQuoteBlocks) rather than the composer's one field. */
export function isQuoteBlockField(input: ComposerField): boolean {
  return Boolean(input.element.dataset.composerBlockId);
}

/** Ends the undo step typing has open in field, keeping its selection: a caret
 *  move ends it. insertText counts as typing, so without this a paste joins
 *  what was typed around it in one undo step; a native paste is a step of its
 *  own. */
function endTypingStep(field: HTMLTextAreaElement) {
  const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = field;
  if (field.value.length === 0) return;
  const elsewhere = start > 0 ? start - 1 : 1;
  field.setSelectionRange(elsewhere, elsewhere);
  field.setSelectionRange(start, end, direction ?? undefined);
}

// What can move a textarea's caret or change its text, besides `setValue`.
const TEXTAREA_CHANGE_EVENTS = ["select", "selectionchange", "input", "keyup", "pointerup", "focus"] as const;

class TextareaComposerField implements ComposerField {
  private readonly listeners = new Set<() => void>();

  constructor(readonly element: HTMLTextAreaElement) {}

  subscribe(listener: () => void) {
    const doc = this.element.ownerDocument;
    // A document `selectionchange` while the textarea has focus: browsers that fire none at the textarea.
    const onDocumentSelection = () => {
      if (this.hasFocus()) listener();
    };
    for (const name of TEXTAREA_CHANGE_EVENTS) this.element.addEventListener(name, listener);
    doc.addEventListener("selectionchange", onDocumentSelection);
    this.listeners.add(listener);
    return () => {
      for (const name of TEXTAREA_CHANGE_EVENTS) this.element.removeEventListener(name, listener);
      doc.removeEventListener("selectionchange", onDocumentSelection);
      this.listeners.delete(listener);
    };
  }

  get maxLength() {
    return this.element.maxLength;
  }

  getValue() {
    return this.element.value;
  }

  getSelection(): ComposerSelection {
    return { start: this.element.selectionStart, end: this.element.selectionEnd };
  }

  setSelection({ start, end }: ComposerSelection) {
    this.element.setSelectionRange(start, end);
  }

  setValue(value: string, caret?: number) {
    if (this.element.value !== value) this.element.value = value;
    if (caret !== undefined) this.element.setSelectionRange(caret, caret);
    for (const listener of this.listeners) listener();
  }

  replaceRange({ from, to, text, selection, mode }: ComposerFieldEdit): boolean {
    const field = this.element;
    if (!this.isEditable()) return false;
    if (mode === "silent") {
      if (typeof field.setRangeText === "function" && field.value.length >= to) {
        const caretAtEnd = selection !== undefined && selection.start === from + text.length && selection.end === selection.start;
        field.setRangeText(text, from, to, caretAtEnd ? "end" : "preserve");
      } else {
        field.value = `${field.value.slice(0, from)}${text}${field.value.slice(to)}`;
      }
      if (selection && this.hasFocus()) field.setSelectionRange(selection.start, selection.end);
      return true;
    }
    const doc = field.ownerDocument;
    if (mode === "native") {
      if (typeof doc.execCommand !== "function") return false;
      if (!this.hasFocus()) field.focus({ preventScroll: true });
      field.setSelectionRange(from, to);
      const inserted = doc.execCommand(text || from === to ? "insertText" : "delete", false, text);
      if (inserted && selection) field.setSelectionRange(selection.start, selection.end);
      return inserted;
    }
    if (mode === "typing") field.focus({ preventScroll: true });
    if (mode === "paste") endTypingStep(field);
    field.setSelectionRange(from, to);
    // Through the browser's own edit, so Undo takes it back and React's
    // onChange sees it; where the browser refuses (no execCommand), the text
    // is written and an input event announces it.
    // No text: a delete (an empty insertText is not one everywhere).
    const inserted = typeof doc.execCommand === "function" && doc.execCommand(text || from === to ? "insertText" : "delete", false, text);
    if (!inserted) {
      field.setRangeText(text, from, to, "end");
      field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: mode === "paste" ? "insertFromPaste" : "insertText", data: text }));
    } else if (mode === "paste") {
      endTypingStep(field);
    }
    if (selection) field.setSelectionRange(selection.start, selection.end);
    return true;
  }

  focus(options?: FocusOptions) {
    this.element.focus(options);
  }

  blur() {
    this.element.blur();
  }

  hasFocus() {
    return this.element.ownerDocument.activeElement === this.element;
  }

  isEditable() {
    return !this.element.disabled && !this.element.readOnly;
  }
}

const textareaFields = new WeakMap<HTMLTextAreaElement, ComposerField>();

/** The `ComposerField` of a textarea (one per element). */
export function textareaComposerField(field: HTMLTextAreaElement): ComposerField {
  let input = textareaFields.get(field);
  if (!input) {
    input = new TextareaComposerField(field);
    textareaFields.set(field, input);
  }
  return input;
}
