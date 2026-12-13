// A refusal's sentence is one line (docs/contracts/agent-api-refusals.md).
// refusalBody folds every line break in it before it checks it, so that a
// stored value with a break can't make a refusal malformed (#wg-ax:#81). That
// fold would also hide a break a developer wrote into a sentence's own
// source, which the check used to catch under Vitest. This test catches it
// where it is written instead: no `error` of an object literal, and no
// sentence handed to sentenceQuoting or to a thrown error class, holds a line
// break in its own literal text (a `\n` escape, or a template that spans lines).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RAFT_FRAME_BREAKS } from "@botiverse/raft-shared";

const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
const SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BREAK = new RegExp(`[${[...RAFT_FRAME_BREAKS].map((code) => `\\u{${code.toString(16)}}`).join("")}]`, "u");

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== "node_modules" && entry !== "fixtures") yield* sourceFiles(full);
    } else if (/\.ts$/.test(entry) && !/\.(test|spec|realPg|realRw|testkit)\./.test(entry) && !/\.d\.ts$/.test(entry)) {
      yield full;
    }
  }
}

/** Whether a literal piece anywhere under `node` holds a break in its cooked text. */
function holdsLiteralBreak(node: import("typescript").Node): boolean {
  let found = false;
  const visit = (current: import("typescript").Node): void => {
    if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) found ||= BREAK.test(current.text);
    else if (ts.isTemplateExpression(current)) found ||= BREAK.test(current.head.text) || current.templateSpans.some((span) => BREAK.test(span.literal.text));
    if (!found) ts.forEachChild(current, visit);
  };
  visit(node);
  return found;
}

/** The sentences in `text` whose own source holds a line break, as `file:line: source`. */
function literalBreaks(text: string, file: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const at = (node: import("typescript").Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${node.getText(source).replace(/\s+/g, " ").slice(0, 120)}`;
  const visit = (node: import("typescript").Node): void => {
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "error" && holdsLiteralBreak(node.initializer)) found.push(at(node));
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.arguments) {
      const callee = node.expression.getText(source);
      // The sentence of sentenceQuoting (both forms) and of a thrown error class: its string arguments.
      if (/(^|\.)sentenceQuoting$|Error$/.test(callee)) {
        for (const argument of node.arguments) {
          if (!ts.isObjectLiteralExpression(argument) && !ts.isArrowFunction(argument) && !ts.isFunctionExpression(argument) && holdsLiteralBreak(argument)) found.push(at(argument));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("no refusal sentence is written with a line break in its own source", () => {
  const found: string[] = [];
  let files = 0;
  for (const file of sourceFiles(SOURCE_ROOT)) {
    files += 1;
    found.push(...literalBreaks(readFileSync(file, "utf8"), path.relative(SOURCE_ROOT, file)));
  }
  assert.ok(files > 500, `scanned ${files} files`);
  assert.deepEqual(found, [], "a sentence is one line: put a step or a command in `next` or `suggestedNextAction`");
});

test("the scan sees a break however it is written", () => {
  const hits = (code: string) => literalBreaks(code, "fixture.ts").length;
  assert.equal(hits('refuse(res, 400, { code: "X", error: "first line\\nsecond line" });'), 1);
  assert.equal(hits("refuse(res, 400, { code: 'X', error: `first line\nsecond ${x} line` });"), 1);
  assert.equal(hits("const r = { code: 'X', error: `a ${name}\\u2028b` };"), 1);
  assert.equal(hits('const r = { code: "X", error: ["a", "b"].join("\\n") };'), 1);
  assert.equal(hits('throw new ActionCardError(422, "INVALID", "first\\r\\nsecond");'), 1);
  assert.equal(hits('sentenceQuoting([x], `quoted ${x}\\nmore`, "without");'), 1);
  assert.equal(hits('throw new RefusalError(400, { code: "X", error: "a\\nb" });'), 1, "counted once, as the object's error");
  // Not a sentence: a next step may hold a command on a later line.
  assert.equal(hits('refuse(res, 404, { code: "X", error: "No such topic. Search for it.", suggestedNextAction: `Run:\\n${command}` });'), 0);
  assert.equal(hits('throw new ActionCardError(422, "INVALID", "one line", { suggestedNextAction: "Run:\\nraft x" });'), 0);
  assert.equal(hits('refuse(res, 400, { code: "X", error: `no computer named "${name}" in this server` });'), 0, "a value is not a literal");
});
