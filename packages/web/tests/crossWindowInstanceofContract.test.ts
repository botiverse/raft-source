import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

// A surface drawn in an object window (features/objectWindows) is handed that window's nodes: another realm's, for
// which `node instanceof Node` / `Element` / `HTMLElement` in the main window's code is false. A handler that asks
// it before acting quietly does nothing there (a message's right-click opened no menu in a Chat window). The files
// listed here have been cleared of DOM `instanceof`: they ask utils/ownerDocument.ts (isDomNode, isElementNode,
// isHTMLElementNode), and this scan keeps the check from coming back to them. That is all it says of them: a listed
// file may still read other main-window globals (`document`, `window`, timers). It is a list, not the whole app: add
// a file when it is cleared.
//
// Caught: a DOM class by its bare name, or read off `window`, `globalThis` or `self` (the main window's either way).
// Not caught: a class read off another window (`value instanceof ownerWindow.HTMLElement`), which is the right one.
// Comments and string literals are skipped line by line, so naming the pattern in one is fine. That is as far as it
// goes: a block comment line that does not start with `*`, or a template literal's later lines, are read as code
// and fail closed. Three things fail open, and a check on the same line after one is missed: an apostrophe in JSX
// text (read as a string's start), a regex literal that holds `//` or a quote, and a template literal's `${…}`
// interpolation (skipped with the string around it).

const SRC = path.resolve(__dirname, "../src");
const DOM_INSTANCEOF = /\binstanceof\s+(?:(?:window|globalThis|self)\.)?(?:Node|Element|Text|Document|DocumentFragment|ShadowRoot|(?:HTML|SVG)\w*Element)\b/;
const CLEARED = [
  "components/message/MessageItem.tsx",
  "components/message/messageMenuKeyboard.ts",
];

// The line without its comments (a line comment, a block comment closed on the line, a JSX comment, a block
// comment's `*` line) and with its string literals emptied.
function codeOf(line: string): string {
  if (/^\s*\*/.test(line)) return "";
  let code = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === "/" && line[i + 1] === "/") break;
    if (char === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
    } else if (char === '"' || char === "'" || char === "`") {
      let end = i + 1;
      while (end < line.length && line[end] !== char) end += line[end] === "\\" ? 2 : 1;
      code += '""';
      i = end;
    } else {
      code += char;
    }
  }
  return code;
}

test("the files cleared of DOM instanceof test nodes with the cross-window helpers", () => {
  const offenders: string[] = [];
  for (const rel of CLEARED) {
    const lines = readFileSync(path.join(SRC, rel), "utf8").split("\n");
    lines.forEach((line, index) => {
      if (DOM_INSTANCEOF.test(codeOf(line))) offenders.push(`${rel}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `instanceof against the main window's DOM classes is false for an object window's nodes (use isDomNode / isElementNode / isHTMLElementNode from utils/ownerDocument.ts):\n  ${offenders.join("\n  ")}`);
});

test("the scan catches a DOM class of the main window, and leaves other instanceof, comments and strings alone", () => {
  const caught = [
    "if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;",
    "const from = event.currentTarget instanceof Element ? event.currentTarget : null;",
    "if (!(target instanceof HTMLElement)) return false;",
    "const editing = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement;",
    "if (node instanceof SVGElement) return;",
    "if (root instanceof ShadowRoot) return;",
    "if (target instanceof window.HTMLElement) return;",
    "if (target instanceof globalThis.Element) return;",
    "if (target instanceof self.Node) return;",
    "if (target instanceof Element) return; // as before",
    'const label = "menu"; if (target instanceof Element) return;',
    "{/* the row */} {target instanceof Element ? <Row /> : null}",
  ];
  const ignored = [
    "const message = error instanceof Error ? error.message : String(error);",
    "if (value instanceof Map || value instanceof Set) return;",
    "if (isElementNode(e.target) && e.target.closest(\"a\")) return;",
    "if (cause instanceof NodeLookupError) return;",
    "if (value instanceof ownerWindow.HTMLElement) return;",
    "// isElementNode, not `instanceof Element`: another realm's nodes.",
    " * what `instanceof Node` means, across windows.",
    "if (isElementNode(target)) return; // not target instanceof Element",
    "{/* target instanceof HTMLElement is false in an object window */}",
    "const hint = /* was: target instanceof Element */ isElementNode(target);",
    'throw new Error("target instanceof Element is false for another window\'s node");',
    "const note = `use isElementNode, never instanceof Element`;",
  ];
  assert.deepEqual(caught.filter((line) => !DOM_INSTANCEOF.test(codeOf(line))), []);
  assert.deepEqual(ignored.filter((line) => DOM_INSTANCEOF.test(codeOf(line))), []);
});
