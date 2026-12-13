import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { undo } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import { applyComposerMarkdown } from "../composerMarkdown";
import { textareaComposerField } from "../composerField";
import type { ComposerField } from "../composerField";
import { insertPastedText } from "../composerPaste";
import { handleComposerFormatShortcut } from "../composerFormatShortcuts";
import { continueList, createLiveMarkdownEditor, exitListAtStart, liveMarkdownDecorations } from "../liveMarkdownEditor";
import type { LiveMarkdownEditor, LiveMarkdownEditorOptions } from "../liveMarkdownEditor";
import { pastedMarkdown } from "../liveMarkdownPaste";

// #triage:#671: the expanded composer's live Markdown editor, behind its
// ComposerField: Kirby's drawing and list rules, Tenny's conditions (IME
// freeze, dictation as one undo step, same bytes as the textarea, copy gives
// the source), mentions as one unit, rich paste as Markdown.

const editors: LiveMarkdownEditor[] = [];
afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
  document.body.replaceChildren();
});

function editor(value = "", overrides: Partial<LiveMarkdownEditorOptions> = {}) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const changes: Array<{ value: string; caret: number }> = [];
  const created = createLiveMarkdownEditor({
    parent,
    value,
    selection: { start: value.length, end: value.length },
    placeholder: "Message",
    maxLength: -1,
    contentAttributes: {},
    className: "",
    onChange: (next, caret) => changes.push({ value: next, caret }),
    onKeyDown: () => undefined,
    onPaste: () => false,
    onCompositionStart: () => undefined,
    onCompositionEnd: () => undefined,
    ...overrides,
  });
  editors.push(created);
  return { ...created, changes };
}

/** What the person types, as the editor's input handling records it. */
function type(view: LiveMarkdownEditor["view"], text: string) {
  view.dispatch(view.state.replaceSelection(text), { userEvent: "input.type" });
}

function shownText(view: LiveMarkdownEditor["view"]) {
  return Array.from(view.contentDOM.querySelectorAll(".cm-line"), (line) => line.textContent).join("\n");
}

function pasteEvent(data: Record<string, string>) {
  const event = new window.Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: { types: Object.keys(data), getData: (type: string) => data[type] ?? "", files: [], items: [] } });
  return event;
}

test("typing announces the text and caret; the composer's own writes do not, and stay out of Undo", () => {
  const { view, field, changes } = editor("Hi");
  type(view, " there");
  assert.deepEqual(changes, [{ value: "Hi there", caret: 8 }]);
  field.setValue("restored", 3);
  assert.equal(field.getValue(), "restored");
  assert.deepEqual(field.getSelection(), { start: 3, end: 3 });
  assert.equal(changes.length, 1);
  undo(view);
  assert.equal(field.getValue(), "restored", "a written draft is not the person's edit to undo");
});

test("marks hide away from the caret and show while it is in the span; blurred, every mark hides", () => {
  const { view } = editor("a **b** c");
  const kinds = (focused: boolean) => {
    const out: string[] = [];
    liveMarkdownDecorations(view.state, focused).between(0, view.state.doc.length, (from, to, deco) => {
      out.push(`${from}-${to}:${deco.spec.widget ? "widget" : deco.spec.class ?? "hidden"}`);
    });
    return out.sort();
  };
  view.dispatch({ selection: EditorSelection.cursor(0) });
  assert.deepEqual(kinds(true), ["2-4:hidden", "2-7:font-bold", "5-7:hidden"]);
  view.dispatch({ selection: EditorSelection.cursor(4) });
  assert.deepEqual(kinds(true), ["2-4:opacity-50", "2-7:font-bold", "5-7:opacity-50"]);
  assert.deepEqual(kinds(false), ["2-4:hidden", "2-7:font-bold", "5-7:hidden"]);
  assert.equal(shownText(view), "a b c");
});

test("a heading's # and a list's marker: the # shows on its line, the marker is always the bullet", () => {
  const { view } = editor("# Title\n- item");
  view.dispatch({ selection: EditorSelection.cursor(3) });
  const out: string[] = [];
  liveMarkdownDecorations(view.state, true).between(0, view.state.doc.length, (from, to, deco) => {
    out.push(`${from}-${to}:${deco.spec.widget ? "widget" : deco.spec.class ?? "hidden"}`);
  });
  assert.ok(out.includes("0-2:opacity-50"), out.join(" "));
  assert.ok(out.includes("8-10:widget"), out.join(" "));
});

test("while an input method composes nothing drawn changes; it is drawn once the composition ends", async () => {
  const { view } = editor("");
  view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  type(view, "**粗体** ");
  assert.equal(shownText(view), "**粗体** ", "no mark hidden under the composition");
  view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "粗体" }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(shownText(view), "粗体 ");
});

test("a quote line keeps the message quote's inline padding past the editor's own line reset", () => {
  const { view } = editor("before\n> quoted\n```\ncode\n```");
  const lines = Array.from(view.contentDOM.querySelectorAll<HTMLElement>(".cm-line"));
  const [plain, quote, , code] = lines.map((line) => getComputedStyle(line));
  assert.match(plain!.paddingLeft, /^0(px)?$/, "a plain line keeps the reset");
  assert.equal(quote!.paddingInlineStart, "calc(var(--spacing) * 2.5)", "the message quote's ps-2.5");
  assert.equal(code!.paddingInlineStart, "calc(var(--spacing) * 2)", "the code block's px-2");
});

test("dictation's partial and final writes are one undo step", () => {
  const { view, field, changes } = editor("");
  type(view, "Note: ");
  field.replaceRange({ from: 6, to: 6, text: "he", selection: { start: 8, end: 8 }, mode: "silent" });
  field.replaceRange({ from: 6, to: 8, text: "hello wor", selection: { start: 15, end: 15 }, mode: "silent" });
  field.replaceRange({ from: 6, to: 15, text: "Hello world.", selection: { start: 18, end: 18 }, mode: "silent" });
  assert.equal(field.getValue(), "Note: Hello world.");
  assert.equal(changes.length, 1, "dictation's writes are the composer's own");
  // The next thing the person does ends the step.
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
  undo(view);
  assert.equal(field.getValue(), "Note: ", "one Undo takes the whole dictation back");
  undo(view);
  assert.equal(field.getValue(), "", "and the next takes back what was typed before it");
});

test("dictation's own Undo (a whole-text write) leaves no stale step behind", () => {
  const { view, field } = editor("");
  type(view, "Hi ");
  field.replaceRange({ from: 3, to: 3, text: "there", mode: "silent" });
  field.setValue("Hi ");
  undo(view);
  assert.equal(field.getValue(), "Hi ", "no dictation step, and no step from before the write (a textarea keeps none either)");
});

test("Enter in a list item starts the next; on an empty item, and Backspace after a marker, it becomes a paragraph", () => {
  const { view, field } = editor("- a");
  assert.equal(continueList(view), true);
  assert.equal(field.getValue(), "- a\n- ");
  assert.equal(continueList(view), true);
  assert.equal(field.getValue(), "- a\n");
  field.setValue("1. one", 6);
  continueList(view);
  assert.equal(field.getValue(), "1. one\n2. ");
  field.setValue("- b", 2);
  assert.equal(exitListAtStart(view), true);
  assert.equal(field.getValue(), "b");
  field.setValue("a - b", 3);
  assert.equal(continueList(view), false, "a dash in text is no list");
});

test("a picked mention is one unit: one Backspace deletes it whole; its text is the stored @name", () => {
  const { view, field, setMentionNames } = editor("hi @alice");
  setMentionNames(["alice"]);
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
  assert.equal(field.getValue(), "hi ");
});

test("rich paste becomes the Markdown messages draw; colours and fonts drop", () => {
  assert.equal(pastedMarkdown('<p><b>bold</b> and <span style="color:red;font-family:Comic Sans">red</span></p>'), "**bold** and red");
  assert.equal(pastedMarkdown("<h2>Title</h2><ul><li>one</li><li><i>two</i></li></ul>"), "## Title\n\n- one\n- _two_");
  // CommonMark reads the escaped parens of the destination as the URL's own.
  assert.equal(pastedMarkdown('<a href="https://example.com/a_(b)">link</a>'), "[link](https://example.com/a_\\(b\\))");
  assert.equal(pastedMarkdown("<pre><code>x = 1</code></pre>"), "```\nx = 1\n```");
  assert.equal(pastedMarkdown('<b style="font-weight:normal" id="docs-internal-guid-1"><span>plain</span></b>'), "plain");
});

test("paste: rich text goes in as Markdown, ⌘⇧V as plain text, files to the composer", () => {
  const html = { "text/html": "<b>bold</b>", "text/plain": "bold" };
  const { view, field } = editor("");
  view.contentDOM.dispatchEvent(pasteEvent(html));
  assert.equal(field.getValue(), "**bold**");
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "V", metaKey: true, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  view.contentDOM.dispatchEvent(pasteEvent(html));
  assert.equal(field.getValue(), "**bold**bold");

  const taken = editor("", { onPaste: () => true });
  taken.view.contentDOM.dispatchEvent(pasteEvent(html));
  assert.equal(taken.field.getValue(), "", "a paste the composer takes (files) inserts no text");
});

test("the field writes the same bytes as the textarea: format tools, a paste, a typed list", () => {
  const textarea = document.createElement("textarea");
  document.body.appendChild(textarea);
  textarea.focus();
  const { view, field: live } = editor("");
  const run = (field: ComposerField) => {
    field.replaceRange({ from: 0, to: 0, text: "Plan 中文", mode: "typing" });
    field.setSelection({ start: 5, end: 7 });
    applyComposerMarkdown(field, { kind: "wrap", before: "**", after: "**" });
    const end = field.getValue().length;
    field.setSelection({ start: end, end });
    insertPastedText(field, { types: ["text/plain"], getData: () => "\r\n- one\r\n- two" });
    applyComposerMarkdown(field, { kind: "line", prefix: "> " });
    return field.getValue();
  };
  const fromTextarea = run(textareaComposerField(textarea));
  view.focus();
  const fromEditor = run(live);
  assert.equal(fromEditor, fromTextarea);
  assert.equal(fromEditor, "Plan **中文**\n- one\n> - two");
});

test("maxlength: typing past it is refused, as a textarea refuses it", () => {
  const { view, field } = editor("abc", { maxLength: 4 });
  type(view, "d");
  type(view, "e");
  assert.equal(field.getValue(), "abcd");
});

function key(view: LiveMarkdownEditor["view"], init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  view.contentDOM.dispatchEvent(event);
  return event;
}

test("Shift+Enter and Backspace make the textarea's bytes on an indented line", () => {
  const { view, field } = editor("  a b");
  field.setSelection({ start: 3, end: 3 });
  key(view, { key: "Enter", shiftKey: true });
  assert.equal(field.getValue(), "  a\n b", "a plain line break: no copied indent, the space after the caret kept");
  field.setValue("    x", 4);
  key(view, { key: "Backspace" });
  assert.equal(field.getValue(), "   x", "one character, not an indent unit");
});

test("after the composer writes the text, Undo has nothing from before it to apply", () => {
  const { view, field } = editor("");
  type(view, "hi @ali");
  field.setValue("hi @alice ", 10);
  type(view, "great");
  undo(view);
  assert.equal(field.getValue(), "hi @alice ");
  undo(view);
  assert.equal(field.getValue(), "hi @alice ", "no step of the old text applied to the new one");
});

test("an edit that does not end dictation's run first moves it along; the step still undoes cleanly", () => {
  const { view, field } = editor("one two");
  field.replaceRange({ from: 7, to: 7, text: " three", mode: "silent" });
  // CodeMirror's own text drag: no keydown, no beforeinput.
  view.dispatch({ changes: { from: 0, to: 4 }, userEvent: "move.drop" });
  assert.equal(field.getValue(), "two three");
  key(view, { key: "a" });
  undo(view);
  assert.equal(field.getValue(), "two");
});

test("a silent write into a blurred editor puts the caret at the end of the text when that is where it goes", () => {
  const { field } = editor("Hi ");
  assert.equal(field.hasFocus(), false);
  field.setSelection({ start: 0, end: 0 });
  field.replaceRange({ from: 3, to: 3, text: "you", selection: { start: 6, end: 6 }, mode: "silent" });
  assert.deepEqual(field.getSelection(), { start: 6, end: 6 });
});

test("past maxlength an insertion is cut to what fits, as a textarea cuts it", () => {
  const { view, field } = editor("abc", { maxLength: 4 });
  view.dispatch({ changes: { from: 0, to: 1, insert: "xyz" }, userEvent: "input.type" });
  assert.equal(field.getValue(), "xybc");
});

test("Esc is not the editor's: it reaches the composer (which collapses the expanded box)", () => {
  const { view, field } = editor("a b");
  field.setSelection({ start: 0, end: 3 });
  assert.equal(key(view, { key: "Escape" }).defaultPrevented, false);
});

// cindyz: the format bar's inline tools on the keyboard (Ctrl here: jsdom's platform is not a Mac). Tenny's rule:
// the same keys make the same text in the textarea and the editor, so both go through one handler and one field.
const FORMAT_KEYS: Array<{ init: KeyboardEventInit; selected: string; empty: string; caret: number }> = [
  { init: { key: "b", code: "KeyB", ctrlKey: true }, selected: "a **word** b", empty: "a ****word b", caret: 4 },
  { init: { key: "i", code: "KeyI", ctrlKey: true }, selected: "a _word_ b", empty: "a **word b", caret: 3 },
  { init: { key: "X", code: "KeyX", ctrlKey: true, shiftKey: true }, selected: "a ~~word~~ b", empty: "a ~~~~word b", caret: 4 },
  { init: { key: "e", code: "KeyE", ctrlKey: true }, selected: "a `word` b", empty: "a ``word b", caret: 3 },
  { init: { key: "U", code: "KeyU", ctrlKey: true, shiftKey: true }, selected: "a [word](https://) b", empty: "a [](https://)word b", caret: 3 },
];

function formatFields() {
  const textarea = document.createElement("textarea");
  document.body.appendChild(textarea);
  const area = textareaComposerField(textarea);
  textarea.addEventListener("keydown", (event) => handleComposerFormatShortcut(event, area));
  let liveField: ComposerField | null = null;
  const live = editor("", { onKeyDown: (event) => handleComposerFormatShortcut(event, liveField) });
  liveField = live.field;
  const press = (field: ComposerField, init: KeyboardEventInit) => {
    field.focus();
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    (field === area ? textarea : live.view.contentDOM).dispatchEvent(event);
    return event;
  };
  return { area, live, press };
}

test("format shortcuts: the selection wrapped in the bar's marks, the same text in the textarea and the editor", () => {
  const { area, live, press } = formatFields();
  for (const { init, selected } of FORMAT_KEYS) {
    const results = [area, live.field].map((field) => {
      field.setValue("a word b");
      field.focus();
      field.setSelection({ start: 2, end: 6 });
      const event = press(field, init);
      assert.equal(event.defaultPrevented, true, `${init.key}: the browser's own ${init.key} stays out`);
      return { value: field.getValue(), selection: field.getSelection() };
    });
    assert.equal(results[0]!.value, selected, init.key);
    assert.deepEqual(results[1], results[0], `${init.key}: the editor writes what the textarea writes`);
    const inner = selected.indexOf("word");
    assert.deepEqual(results[0]!.selection, { start: inner, end: inner + 4 }, "the selection stays on the text, as the bar leaves it");
  }
});

test("format shortcuts: with nothing selected the pair goes in with the caret between (italic `*` before a letter); pressed again, it goes", () => {
  const { area, live, press } = formatFields();
  for (const { init, empty, caret } of FORMAT_KEYS) {
    for (const field of [area, live.field]) {
      field.setValue("a word b");
      field.focus();
      field.setSelection({ start: 2, end: 2 });
      press(field, init);
      assert.equal(field.getValue(), empty, init.key);
      assert.deepEqual(field.getSelection(), { start: caret, end: caret });
      press(field, init);
      assert.equal(field.getValue(), "a word b", `${init.key}: the empty pair goes`);
    }
  }
});

// Kirby: the tools toggle, the same text in both fields. `{`..`}` the selection, `|` a caret.
const TOGGLES: Array<[string, KeyboardEventInit, string]> = [
  ["a {**word**} b", FORMAT_KEYS[0]!.init, "a {word} b"],
  ["a **{word}** b", FORMAT_KEYS[0]!.init, "a {word} b"],
  ["**hello {world}**", FORMAT_KEYS[0]!.init, "**hello** {world}"],
  ["{a **b** c}", FORMAT_KEYS[0]!.init, "**{a b c}**"],
  ["a **wo|rd** b", FORMAT_KEYS[0]!.init, "a wo|rd b"],
  ["{***both***}", FORMAT_KEYS[1]!.init, "{**both**}"],
  ["这是{~~重要~~}的", FORMAT_KEYS[2]!.init, "这是{重要}的"],
  ["x `co|de` y", FORMAT_KEYS[0]!.init, "x **`co|de`** y"],
  ["see [do|cs](https://d.e)", FORMAT_KEYS[4]!.init, "see do|cs"],
  ["{- one\n- two}", FORMAT_KEYS[0]!.init, "- **{one**\n- **two}**"],
  ["{foo}**bar**", FORMAT_KEYS[0]!.init, "**{foobar}**"],
  ["hi **word|**", FORMAT_KEYS[0]!.init, "hi **word**|"],
  ["**foo-{bar}-baz**", FORMAT_KEYS[0]!.init, "foo-{bar}-baz"],
  ["**|word**", FORMAT_KEYS[0]!.init, "|**word**"],
  ["{- [ ] task}", FORMAT_KEYS[2]!.init, "- [ ] ~~{task}~~"],
];

test("format shortcuts toggle: off where the text has the format, on (merged) where it has not, the same in the textarea and the editor", () => {
  const { area, live, press } = formatFields();
  const show = (field: ComposerField) => {
    const value = field.getValue();
    const { start, end } = field.getSelection();
    return start === end ? `${value.slice(0, start)}|${value.slice(start)}` : `${value.slice(0, start)}{${value.slice(start, end)}}${value.slice(end)}`;
  };
  for (const [from, init, to] of TOGGLES) {
    const caret = from.indexOf("|");
    const value = from.replace(/[{}|]/g, "");
    const start = caret >= 0 ? caret : from.indexOf("{");
    const end = caret >= 0 ? caret : from.indexOf("}") - 1;
    for (const field of [area, live.field]) {
      field.setValue(value);
      field.focus();
      field.setSelection({ start, end });
      press(field, init);
      assert.equal(show(field), to, `${from} (${field === area ? "textarea" : "editor"})`);
    }
  }
});

test("format shortcuts: nothing while an input method composes, nor on Ctrl+K (search's)", () => {
  const { area, live, press } = formatFields();
  for (const field of [area, live.field]) {
    field.setValue("a word b");
    field.focus();
    field.setSelection({ start: 2, end: 6 });
    assert.equal(press(field, { key: "b", ctrlKey: true, isComposing: true }).defaultPrevented, false);
    assert.equal(press(field, { key: "Process", code: "KeyB", ctrlKey: true, keyCode: 229 } as KeyboardEventInit).defaultPrevented, false);
    assert.equal(press(field, { key: "k", code: "KeyK", ctrlKey: true }).defaultPrevented, false, "Ctrl+K stays search's");
    assert.equal(field.getValue(), "a word b");
  }
});

test("format shortcuts in the editor: one Undo takes the marks back, not what was typed before; ⌘I is not the editor's select-parent", () => {
  let liveField: ComposerField | null = null;
  const { view, field } = editor("", { onKeyDown: (event) => handleComposerFormatShortcut(event, liveField) });
  liveField = field;
  view.focus();
  type(view, "Note ");
  key(view, { key: "b", code: "KeyB", ctrlKey: true });
  assert.equal(field.getValue(), "Note ****");
  type(view, "x");
  undo(view);
  undo(view);
  assert.equal(field.getValue(), "Note ", "the shortcut is one undo step of its own");
  field.setSelection({ start: 0, end: 4 });
  key(view, { key: "i", code: "KeyI", ctrlKey: true });
  assert.equal(field.getValue(), "_Note_ ");
  assert.deepEqual(field.getSelection(), { start: 1, end: 5 });
});

test("ComposerField.subscribe: both fields call back after a caret move, an edit and setValue (the bar's pressed state)", () => {
  const textarea = document.createElement("textarea");
  document.body.appendChild(textarea);
  const live = editor("abc");
  for (const field of [textareaComposerField(textarea), live.field]) {
    let calls = 0;
    const stop = field.subscribe!(() => { calls += 1; });
    field.setValue("hello", 2);
    assert.ok(calls > 0, "setValue (a send, a restored draft)");
    if (field === live.field) {
      calls = 0;
      field.setSelection({ start: 1, end: 3 });
      assert.ok(calls > 0, "a caret move, read after CodeMirror's update");
      calls = 0;
      live.view.dispatch({ changes: { from: 0, insert: "x" } });
      assert.ok(calls > 0, "an edit");
    }
    stop();
    calls = 0;
    field.setValue("bye", 0);
    assert.equal(calls, 0, "stopped");
  }
});

