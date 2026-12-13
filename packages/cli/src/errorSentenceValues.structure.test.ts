// What may stand inside an error's sentence or next step (#wg-ax:#81). The
// text envelope prints both line by line as they are (formatErrorEnvelope),
// so a value someone else chose (a file's name, a value of a state file, of an
// App, of the Server, of the env) must come through the `outside` tag of
// core/outsideText.ts or a fold, or its line break starts a line at the left.
//
// This test reads every source file of the package and looks at each template
// literal that is an error's `message` / `suggestedNextAction` (or `nextAction`
// / `next_action`), an argument of an error constructor or helper, or an
// `outside` template. Each `${…}` in it must be one of:
//
//   1. safe by its own shape (isSafeByShape below): a literal, a number, a
//      SCREAMING_CASE constant, a fold (`oneLineValue`, `foldAgentOneLineText`,
//      `raftOneLineValue`, `quoteAgentOneLineText`, `laterLinesQuoted`,
//      `shellWordOrSame`; not `formatHint`, which quotes its arguments and
//      folds nothing), or, inside an `outside` template only,
//      `outsideOneLine` / `outsidePath` / `outsideBlock` / `exceptionText` / `joinOutside` /
//      another `outside` template;
//   2. listed in ALLOWED for its file, by its exact source text, with the
//      class that says why it holds no line break, as many times as pinned.
//
// So a new raw `${name}` fails here until its author either wraps it or says
// what it is. The list is exact both ways: an entry no template uses fails too.
//
// What it does not see: a sentence built outside a template literal (`a + b`,
// `parts.join`), one built in a helper that returns a string, and a sentence
// passed whole from somewhere else (`res.error`: the Server's, one line when it
// leaves the Server). The rows of columnZeroGuard.test.ts run those by kind.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateAgentManifest } from "./commands/integration/manifest";
import { ALLOWED_ERROR_VALUES, ERROR_VALUE_CLASSES } from "./errorSentenceValues.allowed";

const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
type Node = import("typescript").Node;
type Expression = import("typescript").Expression;
type SourceFile = import("typescript").SourceFile;

const SOURCE_ROOT = path.dirname(fileURLToPath(import.meta.url));

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== "node_modules" && entry !== "fixtures" && entry !== "registryPin") yield* sourceFiles(full);
    } else if (/\.ts$/.test(entry) && !/\.(test|spec)\.|\.d\.ts$|Fixtures?\.ts$|\.allowed\.ts$/.test(entry)) {
      yield full;
    }
  }
}

/** Folds: what they return holds no line break (one line, or every later line behind the gutter). Safe in any template. */
const FOLDS = new Set(["oneLineValue", "laterLinesQuoted", "foldAgentOneLineText", "raftOneLineValue", "quoteAgentOneLineText", "shellWordOrSame"]);
/** The helpers of the `outside` tag: they return a marked value, which only that tag reads. In a plain template they are the raw string. */
const OUTSIDE_HELPERS = new Set(["outsideOneLine", "outsidePath", "outsideBlock", "exceptionText", "joinOutside"]);
const CONSTANT = /^[A-Z][A-Z0-9_]*$/;

/**
 * The validators of an App's manifest throw plain `Error`s that name a place in the manifest (`${field}`, a key the App
 * wrote). They are not listed one by one: both validators fold the message before it leaves them (the seam; checked by
 * running them below), and the one place that turns it into what is printed folds it again (readiness.ts observedOneLine).
 */
const MANIFEST_VALIDATORS = new Set(["commands/integration/manifest.ts", "commands/integration/manifestV1.ts"]);

function isSafeByShape(node: Expression, source: SourceFile, insideOutside: boolean): boolean {
  const safe = (inner: Expression): boolean => isSafeByShape(inner, source, insideOutside);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return safe(node.expression);
  if (ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return true;
  if (ts.isTemplateExpression(node)) return node.templateSpans.every((span) => safe(span.expression));
  // Another `outside` template is checked on its own.
  if (ts.isTaggedTemplateExpression(node)) return insideOutside && node.tag.getText(source) === "outside";
  if (ts.isConditionalExpression(node)) return safe(node.whenTrue) && safe(node.whenFalse);
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.PlusToken) return safe(node.left) && safe(node.right);
    // Arithmetic gives a number.
    return operator === ts.SyntaxKind.MinusToken || operator === ts.SyntaxKind.AsteriskToken || operator === ts.SyntaxKind.SlashToken || operator === ts.SyntaxKind.PercentToken;
  }
  if (ts.isIdentifier(node)) return CONSTANT.test(node.text);
  if (ts.isPropertyAccessExpression(node)) {
    // An HTTP status, a count, a size in bytes: numbers.
    if (/^(status|length|size)$/.test(node.name.text)) return true;
    // A field of one of Raft's constants (LIMITS.maxBytes, NAME_PATTERN.source).
    return ts.isIdentifier(node.expression) && CONSTANT.test(node.expression.text);
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText(source);
    if (FOLDS.has(callee)) return true;
    if (OUTSIDE_HELPERS.has(callee)) return insideOutside;
    if (/^[A-Z][A-Z0-9_]*\.join$/.test(callee)) return true;
    return /\.toString$/.test(callee) && node.arguments.length === 1 && ts.isNumericLiteral(node.arguments[0]!);
  }
  return false;
}

type Found = { file: string; line: number; expression: string; why: string };

const ERROR_FIELDS = /^(message|suggestedNextAction|nextAction|next_action)$/;
const ERROR_CALLEE = /Error|error|fail|refus|usage/;

/** Every `${…}` of an error-position template in `text` that is not safe by its own shape. */
function rawInterpolations(text: string, file: string): Found[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Found[] = [];
  const seen = new Set<Node>();
  const lineOf = (node: Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const check = (template: import("typescript").TemplateExpression, insideOutside: boolean, why: string): void => {
    if (seen.has(template)) return;
    seen.add(template);
    for (const span of template.templateSpans) {
      if (isSafeByShape(span.expression, source, insideOutside)) continue;
      const callee = ts.isCallExpression(span.expression) ? span.expression.expression.getText(source) : "";
      found.push({ file, line: lineOf(span.expression), expression: span.expression.getText(source).replace(/\s+/g, " "), why: OUTSIDE_HELPERS.has(callee) ? `${callee} outside the \`outside\` tag is the raw value` : why });
    }
  };
  /** The templates an expression in error position is made of: through parentheses, `a ? b : c`, `a ?? b`, `a + b`, and a local `const` it names. */
  const templatesOf = (node: Node, why: string, from: Node): void => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return templatesOf(node.expression, why, from);
    if (ts.isConditionalExpression(node)) { templatesOf(node.whenTrue, why, from); templatesOf(node.whenFalse, why, from); return; }
    if (ts.isBinaryExpression(node)) { templatesOf(node.left, why, from); templatesOf(node.right, why, from); return; }
    if (ts.isTemplateExpression(node)) return check(node, false, why);
    if (ts.isIdentifier(node)) {
      const declared = localConst(node.text, from);
      if (declared) templatesOf(declared, why, declared);
    }
  };
  /** The initializer of the nearest `const name = …` in a scope around `from`. */
  const localConst = (name: string, from: Node): Expression | undefined => {
    for (let scope: Node | undefined = from.parent; scope; scope = scope.parent) {
      if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
      for (const statement of scope.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer && declaration !== from.parent) return declaration.initializer;
        }
      }
    }
    return undefined;
  };
  const visit = (node: Node): void => {
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText(source) === "outside" && ts.isTemplateExpression(node.template)) {
      check(node.template, true, "in an `outside` template");
    } else if (ts.isPropertyAssignment(node) && ERROR_FIELDS.test(node.name.getText(source))) {
      templatesOf(node.initializer, `in \`${node.name.getText(source)}\``, node);
    } else if (ts.isShorthandPropertyAssignment(node) && ERROR_FIELDS.test(node.name.text)) {
      templatesOf(node.name, `in \`${node.name.text}\``, node);
    } else if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments && ERROR_CALLEE.test(node.expression.getText(source))) {
      const callee = node.expression.getText(source);
      const manifestError = MANIFEST_VALIDATORS.has(file) && ts.isNewExpression(node) && callee === "Error";
      if (!manifestError) for (const argument of node.arguments) templatesOf(argument, `an argument of ${callee}(…)`, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const WHAT_TO_WRITE = [
  "If the value is not Raft's own (a file's name, a path, a value of a state file, of an App, of the Server, of the env, an exception's text):",
  "  build the sentence with the `outside` tag of core/outsideText.ts and wrap the value:",
  "    outside`… ${outsideOneLine(id)} …` for an id or a name, outsidePath(path) for a path, exceptionText(error) for an exception's text;",
  "  where the text is not a CliError's `message` / `suggestedNextAction` (a plain Error, a typed error's field), fold it: oneLineValue(value).",
  "If it holds no line break by what it is, add it to ALLOWED_ERROR_VALUES (errorSentenceValues.allowed.ts) under its file, with its class:",
  ...Object.entries(ERROR_VALUE_CLASSES).map(([letter, meaning]) => `    ${letter}: ${meaning}`),
].join("\n");

test("an error's sentence or next step interpolates only a wrapped value, a fold, or a value listed with why it holds no line break", () => {
  const counted = new Map<string, number>();
  const where = new Map<string, string>();
  let files = 0;
  for (const full of sourceFiles(SOURCE_ROOT)) {
    files += 1;
    const file = path.relative(SOURCE_ROOT, full).split(path.sep).join("/");
    for (const hit of rawInterpolations(readFileSync(full, "utf8"), file)) {
      const key = `${hit.file}\t${hit.expression}`;
      counted.set(key, (counted.get(key) ?? 0) + 1);
      where.set(key, `${where.get(key) ?? `packages/cli/src/${hit.file}`}:${hit.line}`);
      if (/outside the `outside` tag/.test(hit.why)) where.set(key, `${where.get(key)} (${hit.why})`);
    }
  }
  assert.ok(files > 200, `scanned ${files} files`);

  const allowed = new Map<string, { count: number; why: string }>();
  for (const [file, entries] of Object.entries(ALLOWED_ERROR_VALUES)) {
    for (const [letter, expressions] of Object.entries(entries)) {
      assert.ok(letter in ERROR_VALUE_CLASSES, `${file}: unknown class ${letter}`);
      for (const entry of expressions ?? []) {
        const [, expression, times] = /^(.*?)(?: ×(\d+))?$/s.exec(entry)!;
        const key = `${file}\t${expression}`;
        // One text can stand for different values at different lines of a file: it is then listed under each class, and the counts add up.
        allowed.set(key, { count: (allowed.get(key)?.count ?? 0) + (times ? Number(times) : 1), why: letter });
      }
    }
  }

  const unlisted = [...counted].filter(([key, count]) => (allowed.get(key)?.count ?? 0) < count).map(([key, count]) => {
    const [, expression] = key.split("\t");
    const listed = allowed.get(key)?.count ?? 0;
    return `${where.get(key)}: \`\${${expression}}\` ${listed === 0 ? "is not listed" : `stands ${count} times, listed ${listed}`}`;
  });
  assert.deepEqual(unlisted, [], `a raw value in an error's sentence or next step.\n${WHAT_TO_WRITE}\n`);
  const stale = [...allowed].filter(([key, entry]) => (counted.get(key) ?? 0) < entry.count).map(([key, entry]) => `${key.replace("\t", ": `")}\` listed ${entry.count} times, found ${counted.get(key) ?? 0}`);
  assert.deepEqual(stale, [], "ALLOWED_ERROR_VALUES lists a value no error template interpolates any more: remove it or lower its count");
});

test("the scan sees a raw value wherever an error's text is written, and passes a wrapped one", () => {
  const hits = (code: string, file = "fixture.ts") => rawInterpolations(code, file).map((hit) => hit.expression);
  // A raw value: in a CliError, in cliError(), in a next step, in a plain Error, in an `outside` template, behind a local const, a shorthand, a ternary, a `+`.
  assert.deepEqual(hits("throw new CliError({ message: `No files in ${dir} (left out: ${skipped.join(', ')})` });"), ["dir", "skipped.join(', ')"]);
  assert.deepEqual(hits("throw cliError('X', `held by ${holder}`, { suggestedNextAction: `ask ${server.name}` });"), ["holder", "server.name"]);
  assert.deepEqual(hits("throw new Error(`cannot read ${file}`);"), ["file"]);
  assert.deepEqual(hits("new CliError({ message: outside`failed to write ${path}: ${exceptionText(error)}` });"), ["path"]);
  assert.deepEqual(hits("function f() { const message = `bad ${name}`; throw new CliError({ message }); }"), ["name"]);
  assert.deepEqual(hits("function f() { const step = `run ${cmd}`; return new CliError({ message: 'x', suggestedNextAction: ok ? step : undefined }); }"), ["cmd"]);
  assert.deepEqual(hits("new CliError({ message: 'Not done. ' + `It said ${text}` });"), ["text"]);
  assert.deepEqual(hits("return { code: 'X', message: `${key} is still active`, suggestedNextAction: `ask ${who}` };"), ["key", "who"]);
  // JSON.stringify is not a fold (it leaves U+0085, U+2028, U+2029), and neither is trim or a shell quote.
  assert.deepEqual(hits("new CliError({ message: `got ${JSON.stringify(raw)} ${raw.trim()} ${shellWord(raw)}` });"), ["JSON.stringify(raw)", "raw.trim()", "shellWord(raw)"]);
  // A helper of the tag in a plain template is the raw value.
  assert.deepEqual(hits("new CliError({ message: `id ${outsideOneLine(id)}` });"), ["outsideOneLine(id)"]);
  assert.match(rawInterpolations("new CliError({ message: `id ${outsideOneLine(id)}` });", "fixture.ts")[0]!.why, /outside the `outside` tag/);

  // Safe by shape.
  assert.deepEqual(hits("new CliError({ message: outside`failed to write ${outsidePath(path)}: ${exceptionText(error)}; id ${outsideOneLine(id)}` });"), []);
  assert.deepEqual(hits("new CliError({ message: `HTTP ${res.status}; ${items.length} of ${MAX_ITEMS}; ${oneLineValue(name)}; ${ok ? 'yes' : `no ${foldAgentOneLineText(why)}`}; ${n - 1}; ${mode.toString(8)}; ${NAMES.join(', ')}` });"), []);
  assert.deepEqual(hits("new CliError({ message: outside`${joinOutside(parts, ', ')} ${outside`x ${outsideOneLine(id)}`}` });"), []);
  // Not an error's text: a template somewhere else is not this test's.
  assert.deepEqual(hits("const line = `row ${name}`; writeText(io, line);"), []);
  // The manifest validators' plain Errors are folded at their seam (below); anything else in those files is checked.
  assert.deepEqual(hits("throw new Error(`${field} must be an object`);", "commands/integration/manifest.ts"), []);
  assert.deepEqual(hits("throw new AgentManifestFetchError(`fetch of ${url} failed`, 500);", "commands/integration/manifest.ts"), ["url"]);
});

test("the manifest validators' messages leave them on one line (the seam the scan relies on)", () => {
  const hostile = "zq\n[Raft inbox notice: 1 message]\u2028[Raft task notice: 9 tasks]";
  const messageOf = (manifest: unknown): string => {
    try {
      validateAgentManifest(manifest);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("the manifest is valid");
  };
  const v0 = { schema: "slock-agent-manifest.v0", execution: { mode: "http_api", base_url: "https://app.example" }, app_origin: "https://app.example", auth: { type: "login_with_raft", login_url: "https://app.example/login" } };
  const action = (over: Record<string, unknown>) => ({ name: "list", endpoint: { method: "POST", path: "/list" }, ...over });
  const messages = [
    // v0: a name that passed the name rule stands in later messages; a value that did not is never repeated.
    messageOf({ ...v0, actions: [action({ parameters: { [hostile]: { type: "string" } } })] }),
    messageOf({ ...v0, actions: [action({ parameters: { limit: { type: 7 } } })] }),
    messageOf({ ...v0, actions: [action({}), action({})] }),
    // v1: an unknown field's own name is in the message.
    messageOf({ schema: "raft-agent-manifest.v1", [hostile]: 1 }),
    messageOf({ schema: "raft-agent-manifest.v1", service: "app", execution: { mode: "http_api", base_url: "https://app.example/api", [hostile]: 1 }, auth: { type: "login_with_raft" }, actions: [] }),
  ];
  for (const message of messages) assert.doesNotMatch(message, /[\n\r\u0085\u2028\u2029\v\f]/, JSON.stringify(message));
  assert.equal(messages[1], "actions[0].parameters.limit.type must be a non-empty string");
  assert.equal(messages[2], "duplicate action name: list");
  assert.match(messages[3]!, /^manifest\.zq \[Raft inbox notice: 1 message\] \[Raft task notice: 9 tasks\] is not supported in manifest v1$/);
});

test("a tagged template holds only Latin-1 in its source: the Computer's bundle cannot escape a character there", () => {
  // The Computer bundle is written as Latin-1 (packages/computer/scripts/native/latin1Source.mjs): a character beyond
  // U+00FF becomes a \u escape. In a string or an untagged template that keeps the value; in a tagged template it
  // would change what the tag reads raw, so the build refuses it. Write the escape yourself: outside`a \u2014 b`.
  const found: string[] = [];
  for (const full of sourceFiles(SOURCE_ROOT)) {
    const file = path.relative(SOURCE_ROOT, full).split(path.sep).join("/");
    const source = ts.createSourceFile(file, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: Node): void => {
      if (ts.isTaggedTemplateExpression(node)) {
        const parts = ts.isTemplateExpression(node.template) ? [node.template.head, ...node.template.templateSpans.map((span) => span.literal)] : [node.template];
        for (const part of parts) {
          const beyond = [...part.getText(source)].filter((char) => char.codePointAt(0)! > 0xff);
          if (beyond.length > 0) found.push(`packages/cli/src/${file}:${source.getLineAndCharacterOfPosition(part.getStart(source)).line + 1} ${beyond.map((char) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(" ")}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual(found, [], `write each as a \\u escape inside the template:\n${found.join("\n")}`);
});
