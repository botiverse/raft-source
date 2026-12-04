import assert from "node:assert/strict";
import { composerMarkdownEdit } from "../composerMarkdown";
import type { ComposerMarkdownTool } from "../composerMarkdown";

// #triage:#629: what each expanded-composer format tool writes.

const BOLD: ComposerMarkdownTool = { kind: "wrap", before: "**", after: "**" };
const BULLET: ComposerMarkdownTool = { kind: "line", prefix: "- " };
const FENCE: ComposerMarkdownTool = { kind: "wrap", before: "```\n", after: "\n```", ownLines: true };

function apply(value: string, start: number, end: number, tool: ComposerMarkdownTool) {
  const edit = composerMarkdownEdit(value, start, end, tool);
  return { value: value.slice(0, edit.start) + edit.text + value.slice(edit.end), selection: [edit.selectionStart, edit.selectionEnd] };
}

test("wrap: around the selection, which stays on the inner text; with none, the caret between the marks", () => {
  assert.deepEqual(apply("a word", 2, 6, BOLD), { value: "a **word**", selection: [4, 8] });
  assert.deepEqual(apply("ab", 1, 1, BOLD), { value: "a****b", selection: [3, 3] });
});

test("line: each line the selection touches, not the line after a trailing line break", () => {
  assert.deepEqual(apply("one\ntwo\nthree", 1, 5, BULLET).value, "- one\n- two\nthree");
  assert.deepEqual(apply("a\nb", 0, 2, BULLET).value, "- a\nb");
  assert.deepEqual(apply("a\nb", 3, 3, BULLET), { value: "a\n- b", selection: [5, 5] });
});

test("a code fence sits on lines of its own, mid-line too", () => {
  assert.equal(apply("hello world", 6, 6, FENCE).value, "hello \n```\n\n```\nworld");
  assert.equal(apply("x", 0, 1, FENCE).value, "```\nx\n```");
  assert.equal(apply("a\nb\n", 2, 3, FENCE).value, "a\n```\nb\n```\n");
});
