// A tagged template holds only Latin-1 in its source.
//
// The Computer's bundle is written as Latin-1 (packages/computer/scripts/native/latin1Source.mjs): one character
// beyond U+00FF makes V8 keep the whole source as UTF-16. The build escapes such a character wherever that keeps the
// value, and refuses one inside a tagged template, where an escape changes what the tag reads raw. That build runs
// after merge for an ordinary change, so this test catches it before: write the escape yourself, tag`a \u2014 b`
// (the tags here read the cooked string, so the text is the same).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { test } from "vitest";

const SOURCE_ROOT = path.dirname(fileURLToPath(import.meta.url));

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "dist" && entry.name !== "__snapshots__") sourceFiles(full, out);
    } else if (/\.(ts|tsx|mts)$/u.test(entry.name) && !/\.test\.|\.testkit\.|\.d\.ts$/u.test(entry.name)) out.push(full);
  }
  return out;
}

/** `file:line U+XXXX …` for each part of a tagged template in `text` that holds a character beyond U+00FF. */
export function beyondLatin1InTaggedTemplates(text: string, file: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node)) {
      const parts = ts.isTemplateExpression(node.template) ? [node.template.head, ...node.template.templateSpans.map((span) => span.literal)] : [node.template];
      for (const part of parts) {
        const beyond = [...part.getText(source)].filter((char) => char.codePointAt(0)! > 0xff);
        if (beyond.length > 0) found.push(`${file}:${source.getLineAndCharacterOfPosition(part.getStart(source)).line + 1} ${beyond.map((char) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(" ")}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("a tagged template holds only Latin-1 in its source", () => {
  const files = sourceFiles(SOURCE_ROOT);
  assert.ok(files.length > 100, `expected the package's sources, got ${files.length}`);
  const found = files.flatMap((full) => beyondLatin1InTaggedTemplates(readFileSync(full, "utf8"), path.relative(SOURCE_ROOT, full).split(path.sep).join("/")));
  assert.deepEqual(found, [], `write each as a \\u escape inside the template:\n${found.join("\n")}`);
});

test("the scan sees the character in a tagged template, and not in a string, an untagged template or a regular expression", () => {
  assert.deepEqual(beyondLatin1InTaggedTemplates("const a = tag`x \\u2014 ${y} z`;", "probe.ts"), []);
  assert.deepEqual(beyondLatin1InTaggedTemplates(`const a = tag\`x ${String.fromCodePoint(0x2014)} \${y} z ${String.fromCodePoint(0x2026)}\`;`, "probe.ts"), ["probe.ts:1 U+2014", "probe.ts:1 U+2026"]);
  assert.deepEqual(beyondLatin1InTaggedTemplates(`const a = "${String.fromCodePoint(0x2014)}"; const b = \`${String.fromCodePoint(0x2014)}\`; const c = /${String.fromCodePoint(0x2014)}/u; const d = tag\`caf${String.fromCodePoint(0xe9)}\`;`, "probe.ts"), []);
});
