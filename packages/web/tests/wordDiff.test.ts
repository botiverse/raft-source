import assert from "node:assert/strict";
import { wordDiff } from "../src/lib/wordDiff";

const join = (parts: ReturnType<typeof wordDiff>, kinds: readonly string[]) =>
  parts.filter((part) => kinds.includes(part.kind)).map((part) => part.text).join("");

test("the same text is one kept part; empty is nothing", () => {
  assert.deepEqual(wordDiff("Hands", "Hands"), [{ kind: "same", text: "Hands" }]);
  assert.deepEqual(wordDiff("", ""), []);
});

test("whole words change, never letters inside a word", () => {
  const parts = wordDiff("Use it when someone asks for a review.", "Use it when someone asks for a PR, or the CI result of a PR.");
  assert.deepEqual(parts.filter((part) => part.kind === "delete"), [{ kind: "delete", text: "review" }]);
  assert.deepEqual(parts.filter((part) => part.kind === "insert"), [{ kind: "insert", text: "PR, or the CI result of a PR" }]);
  // Reading the kept and deleted parts gives the old text; the kept and inserted ones, the new.
  assert.equal(join(parts, ["same", "delete"]), "Use it when someone asks for a review.");
  assert.equal(join(parts, ["same", "insert"]), "Use it when someone asks for a PR, or the CI result of a PR.");
});

test("Chinese and Japanese compare character by character", () => {
  const parts = wordDiff("在 GitHub 上开 PR", "在 GitHub 上替 Agent 开 PR");
  assert.equal(join(parts, ["insert"]), "替 Agent ");
  assert.equal(join(parts, ["delete"]), "");
});

test("from nothing, or to nothing, is all inserted or all deleted", () => {
  assert.deepEqual(wordDiff("", "New text"), [{ kind: "insert", text: "New text" }]);
  assert.deepEqual(wordDiff("Old text", ""), [{ kind: "delete", text: "Old text" }]);
});

test("texts too long to compare read as replaced", () => {
  const before = Array.from({ length: 600 }, (_, index) => `a${index}`).join(" ");
  const after = Array.from({ length: 600 }, (_, index) => `b${index}`).join(" ");
  assert.deepEqual(wordDiff(before, after), [{ kind: "delete", text: before }, { kind: "insert", text: after }]);
});
