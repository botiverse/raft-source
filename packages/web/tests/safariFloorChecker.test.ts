import assert from "node:assert/strict";
import { findLookbehind, scanChunkForSafariFloor } from "../scripts/check-safari-floor";

const kinds = (code: string) => scanChunkForSafariFloor(code).map((finding) => finding.kind.split(" (")[0]);

test("a lookbehind is found in a pattern, but not an escaped paren, a class or a named group", () => {
  assert.equal(findLookbehind(String.raw`a(?<=b)`), 1);
  assert.equal(findLookbehind(String.raw`(?<!b)`), 0);
  assert.equal(findLookbehind(String.raw`\(?<=b`), -1);
  assert.equal(findLookbehind(String.raw`[(?<=]b`), -1);
  assert.equal(findLookbehind(String.raw`[\]](?<!x)`), 4);
  assert.equal(findLookbehind(String.raw`(?<name>x)\k<name>`), -1);
});

test("what Safari 15 cannot parse or compile fails", () => {
  assert.deepEqual(kinds("export const a = /(?<![a-z])b/g;"), ["regex literal with a lookbehind"]);
  assert.deepEqual(kinds("export const a = /[\\p{L}--[a-z]]/v;"), ["regex literal with the v flag"]);
  assert.deepEqual(kinds("export class A { static { this.x = 1; } }"), ["class static block"]);
  // What a build target lowers a regex literal to: a string for `new RegExp`.
  assert.deepEqual(kinds('export const a = new RegExp("(?<=x)y", "g");'), ["lookbehind in a string"]);
  // Composed from parts, as a module-level rule catalogue does.
  assert.deepEqual(kinds("const left = String.raw`(?<![A-Z])`; export const a = new RegExp(`${left}k`);"), ["lookbehind in a string"]);
});

test("what Safari 15 runs passes", () => {
  assert.deepEqual(kinds("export const a = /(?<name>x)(?=y)(?!z)\\(?<=/dgimsuy; class B { #x = 1; static y = 2; has(o) { return #x in o; } }"), []);
  // Data for JSON.parse (Shiki's TextMate grammars), compiled only when used.
  assert.deepEqual(kinds('export const g = JSON.parse(`{"match":"(?<=\\\\\\\\.)x"}`);'), []);
  // marked's feature test, inside try/catch.
  assert.deepEqual(kinds("export const ok = (() => { try { return !!RegExp(`(?<=1)(?<!1)`); } catch { return false; } })();"), []);
});

test("an allowed bare fragment passes only in the chunk it belongs to", () => {
  const code = 'export const a = new RegExp("(?<=" + x + ")y");';
  assert.deepEqual(scanChunkForSafariFloor(code, "assets/shikiHighlighter-abc123.js"), []);
  assert.deepEqual(scanChunkForSafariFloor(code, "assets/boot-shared-abc123.js").map((finding) => finding.text), ["(?<="]);
});
