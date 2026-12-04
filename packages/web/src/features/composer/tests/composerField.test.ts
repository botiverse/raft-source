import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { textareaComposerField } from "../composerField";
import { insertPastedText } from "../composerPaste";

// #triage:#671: the textarea behind the one composer field interface. jsdom has
// no execCommand, so "typing" and "paste" take the fallback the browser would
// without it: the text written and an input event announcing it.

function textarea(value: string, start = value.length, end = start) {
  const el = document.createElement("textarea");
  el.value = value;
  document.body.appendChild(el);
  el.focus();
  el.setSelectionRange(start, end);
  return el;
}

function inputEvents(el: HTMLTextAreaElement) {
  const types: string[] = [];
  el.addEventListener("input", (event) => types.push((event as InputEvent).inputType));
  return types;
}

afterEach(() => {
  document.body.replaceChildren();
});

test("one field per textarea; reads its text and selection", () => {
  const el = textarea("hello", 1, 3);
  const field = textareaComposerField(el);
  assert.equal(textareaComposerField(el), field);
  assert.equal(field.getValue(), "hello");
  assert.deepEqual(field.getSelection(), { start: 1, end: 3 });
  assert.equal(field.hasFocus(), true);
  assert.equal(field.maxLength, -1);
});

test("typing: replaces the range, announces it, and lands the selection", () => {
  const el = textarea("a word", 2, 6);
  const events = inputEvents(el);
  const field = textareaComposerField(el);
  assert.equal(field.replaceRange({ from: 2, to: 6, text: "**word**", selection: { start: 4, end: 8 }, mode: "typing" }), true);
  assert.equal(el.value, "a **word**");
  assert.deepEqual(field.getSelection(), { start: 4, end: 8 });
  assert.deepEqual(events, ["insertText"]);
});

test("paste: announced as a paste, the caret after the text", () => {
  const el = textarea("ab", 1);
  const events = inputEvents(el);
  textareaComposerField(el).replaceRange({ from: 1, to: 1, text: "XY", mode: "paste" });
  assert.equal(el.value, "aXYb");
  assert.deepEqual([el.selectionStart, el.selectionEnd], [3, 3]);
  assert.deepEqual(events, ["insertFromPaste"]);
});

test("silent: no announcement; a blurred field keeps its caret where the text moved it", () => {
  const el = textarea("Hi there", 8);
  const events = inputEvents(el);
  const field = textareaComposerField(el);
  field.replaceRange({ from: 3, to: 8, text: "you", selection: { start: 6, end: 6 }, mode: "silent" });
  assert.equal(el.value, "Hi you");
  assert.deepEqual(field.getSelection(), { start: 6, end: 6 });
  el.blur();
  el.setSelectionRange(0, 0);
  field.replaceRange({ from: 3, to: 6, text: "all", selection: { start: 1, end: 1 }, mode: "silent" });
  assert.equal(el.value, "Hi all");
  assert.deepEqual(field.getSelection(), { start: 0, end: 0 });
  assert.deepEqual(events, []);
});

test("a disabled or read-only field takes no edit", () => {
  const el = textarea("x");
  el.readOnly = true;
  const field = textareaComposerField(el);
  assert.equal(field.isEditable(), false);
  assert.equal(field.replaceRange({ from: 0, to: 1, text: "y", mode: "typing" }), false);
  assert.equal(el.value, "x");
});

test("setValue writes the whole text without an announcement, the caret where asked", () => {
  const el = textarea("draft");
  const events = inputEvents(el);
  const field = textareaComposerField(el);
  field.setValue("restored draft", 3);
  assert.equal(el.value, "restored draft");
  assert.deepEqual(field.getSelection(), { start: 3, end: 3 });
  assert.deepEqual(events, []);
});

test("a paste fits the field's maxlength in place of its selection, never splitting a surrogate pair", () => {
  const el = textarea("abcd", 1, 3);
  el.maxLength = 4;
  const clipboard = { types: ["text/plain"], getData: () => "x😀y" };
  assert.equal(insertPastedText(textareaComposerField(el), clipboard), true);
  assert.equal(el.value, "axd");
});

test("native: nothing without the browser's own edit, so a blurred field keeps focus elsewhere and hears nothing", () => {
  const el = textarea("Hi ");
  const events = inputEvents(el);
  const button = document.createElement("button");
  document.body.appendChild(button);
  button.focus();
  assert.equal(textareaComposerField(el).replaceRange({ from: 3, to: 3, text: "there", mode: "native" }), false);
  assert.equal(el.value, "Hi ");
  assert.ok(document.activeElement === button, "focus stays on the button");
  assert.deepEqual(events, []);
});

test("native, typing and paste go through execCommand insertText over the range when the browser has it", () => {
  const el = textarea("a word", 2, 6);
  const calls: Array<{ command: string; text: string | undefined; selection: [number, number] }> = [];
  const doc = el.ownerDocument as Document & { execCommand: Document["execCommand"] };
  doc.execCommand = ((command: string, _ui?: boolean, text?: string) => {
    calls.push({ command, text, selection: [el.selectionStart, el.selectionEnd] });
    el.setRangeText(text ?? "", el.selectionStart, el.selectionEnd, "end");
    return true;
  }) as Document["execCommand"];
  try {
    const field = textareaComposerField(el);
    assert.equal(field.replaceRange({ from: 2, to: 6, text: "**word**", selection: { start: 4, end: 8 }, mode: "native" }), true);
    assert.deepEqual(field.getSelection(), { start: 4, end: 8 });
    field.replaceRange({ from: 0, to: 1, text: "A", mode: "paste" });
    assert.equal(el.value, "A **word**");
    assert.deepEqual(calls, [
      { command: "insertText", text: "**word**", selection: [2, 6] },
      { command: "insertText", text: "A", selection: [0, 1] },
    ]);
  } finally {
    delete (doc as { execCommand?: unknown }).execCommand;
  }
});
