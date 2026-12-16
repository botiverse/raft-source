import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "vite";

// Post-build check on dist/ (runs from `pnpm run build`): the emitted JS loads
// on the oldest WebKit the web app supports, Safari / iOS 15.0
// (docs/frontend/browser-support.md, scripts/browserTargets.ts).
//
// The build target lowers the syntax it can. What it cannot lower is a regular
// expression feature: a regex literal with a lookbehind (`(?<=…)`, `(?<!…)`,
// Safari 16.4) is a SyntaxError while WebKit parses the module, so the module,
// everything importing it, and the page never run (a white page on iOS 15,
// #proj-mobile:#624). The same pattern as a string, compiled by `new RegExp`,
// throws where it runs; at a module's top level that is the same white page.
//
// Fails on:
// - a regex literal with a lookbehind or the `v` flag (Safari 17);
// - a class static block (Safari 16.4), in case the target stops lowering it;
// - a string or template text holding a lookbehind (a pattern on its way to
//   `new RegExp`, possibly composed from parts), except
//   - an argument of `JSON.parse` (data: Shiki's TextMate grammars, whose
//     Oniguruma patterns Shiki compiles only when it highlights that language;
//     a pattern WebKit cannot compile leaves that code block unhighlighted);
//   - the exact strings in ALLOWED_LOOKBEHIND_STRINGS, each with its reason
//     (and, for a bare fragment, the one chunk it may be in).
//   An allowed string no chunk holds any more fails too: remove it.
export type AllowedLookbehind = {
  reason: string;
  /** Allowed only in a chunk whose path matches: for a fragment our own code could also write. */
  chunk?: RegExp;
};
/** Shiki's lazy chunk (src/components/markdown/shikiHighlighter.ts), where oniguruma-to-es is bundled. */
const SHIKI_CHUNK = /(^|\/)shikiHighlighter-[^/]*\.js$/;
export const ALLOWED_LOOKBEHIND_STRINGS: ReadonlyMap<string, AllowedLookbehind> = new Map<string, AllowedLookbehind>([
  // marked (inside mermaid) tests the engine with this in a try/catch and
  // builds its lookbehind patterns only where it compiles.
  ["(?<=1)(?<!1)", { reason: "marked: the lookbehind feature test" }],
  ["(?<!`)()", { reason: "marked: only where the feature test passed" }],
  // mdast-util-gfm-autolink-literal, patched (pnpm-workspace.yaml): compiled
  // only where the engine supports lookbehind.
  [String.raw`(?<=^|\s|\p{P}|\p{S})([-.\w+]+)@([-\w]+(?:\.[-\w]+)+)`, { reason: "mdast-util-gfm-autolink-literal: feature-detected" }],
  // oniguruma-to-es (Shiki's regex engine) reading and writing the lookbehinds
  // of the grammars it translates, when a code block of such a language is
  // highlighted; where WebKit cannot compile one, the block stays plain. Bare
  // fragments, so only in Shiki's chunk: `new RegExp("(?<=" + x)` elsewhere fails.
  ["(?<=", { reason: "oniguruma-to-es: a grammar's lookbehind", chunk: SHIKI_CHUNK }],
  ["(?<!", { reason: "oniguruma-to-es: a grammar's lookbehind", chunk: SHIKI_CHUNK }],
  ["$(?!\\n)(?<!\\n)", { reason: "oniguruma-to-es: \\z in a grammar", chunk: SHIKI_CHUNK }],
  ["(?<=\\A|\\n(?!\\z))", { reason: "oniguruma-to-es: ^ in a grammar", chunk: SHIKI_CHUNK }],
  ["(?:(?<=", { reason: "oniguruma-to-es: \\b in a grammar", chunk: SHIKI_CHUNK }],
  [")|(?<!", { reason: "oniguruma-to-es: \\b in a grammar", chunk: SHIKI_CHUNK }],
]);

export type SafariFloorFinding = { file: string; offset: number; kind: string; text: string };
export type SafariFloorScan = { findings: SafariFloorFinding[]; allowedSeen: Set<string> };

/**
 * Index of the first lookbehind group opener in a regex pattern source, or -1.
 * Escapes and character classes are skipped, so `\(?<=` and `[(?<=]` are not
 * lookbehinds; a named group `(?<name>…)` is not one either.
 */
export function findLookbehind(pattern: string): number {
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "\\") {
      i += 1;
    } else if (inClass) {
      if (char === "]") inClass = false;
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(" && pattern[i + 1] === "?" && pattern[i + 2] === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!")) {
      return i;
    }
  }
  return -1;
}

type Node = { type?: string; start?: number; [key: string]: unknown };

function isJsonParseCall(node: Node): boolean {
  const callee = node.callee as Node | undefined;
  if (node.type !== "CallExpression" || callee?.type !== "MemberExpression") return false;
  const object = callee.object as Node;
  const property = callee.property as Node;
  return object.type === "Identifier" && object.name === "JSON" && property.type === "Identifier" && property.name === "parse";
}

function excerpt(text: string): string {
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * What in one emitted chunk would not parse, or would throw on compile, in
 * Safari 15; `allowedSeen` collects the ALLOWED_LOOKBEHIND_STRINGS it holds.
 */
export function scanChunkForSafariFloor(code: string, file = "chunk.js", allowedSeen = new Set<string>()): SafariFloorFinding[] {
  const findings: SafariFloorFinding[] = [];
  const add = (node: Node, kind: string, text: string) => findings.push({ file, offset: node.start ?? -1, kind, text: excerpt(text) });
  const checkString = (node: Node, value: unknown) => {
    if (typeof value !== "string" || findLookbehind(value) < 0) return;
    const allowed = ALLOWED_LOOKBEHIND_STRINGS.get(value);
    if (allowed && (!allowed.chunk || allowed.chunk.test(file))) allowedSeen.add(value);
    else add(node, "lookbehind in a string (throws when compiled by new RegExp in Safari < 16.4)", value);
  };
  // `raw`: inside a tagged template (String.raw`…`), whose tag reads the raw text.
  const visit = (node: unknown, inJsonParse: boolean, raw: boolean): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, inJsonParse, raw);
      return;
    }
    const current = node as Node;
    if (current.type === "Literal") {
      const regex = current.regex as { pattern: string; flags: string } | undefined;
      if (regex) {
        if (findLookbehind(regex.pattern) >= 0) add(current, "regex literal with a lookbehind (SyntaxError in Safari < 16.4)", `/${regex.pattern}/${regex.flags}`);
        if (regex.flags.includes("v")) add(current, "regex literal with the v flag (SyntaxError in Safari < 17)", `/${regex.pattern}/${regex.flags}`);
      } else if (!inJsonParse) {
        checkString(current, current.value);
      }
      return;
    }
    if (current.type === "TemplateElement") {
      const value = current.value as { raw: string; cooked: string | null };
      if (!inJsonParse) checkString(current, raw ? value.raw : value.cooked);
      return;
    }
    if (current.type === "StaticBlock") add(current, "class static block (SyntaxError in Safari < 16.4)", "static { ... }");
    const childInJsonParse = inJsonParse || isJsonParseCall(current);
    for (const [key, child] of Object.entries(current)) {
      if (key === "type" || key === "start" || key === "end" || key === "range" || key === "loc") continue;
      visit(child, childInJsonParse, current.type === "TaggedTemplateExpression" ? key === "quasi" : current.type === "TemplateLiteral" ? raw : false);
    }
  };
  visit(parseAst(code, { sourceType: "module" }, file), false, false);
  return findings;
}

async function listJs(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listJs(path));
    else if (entry.isFile() && /\.m?js$/.test(entry.name)) files.push(path);
  }
  return files;
}

async function main() {
  // Optional dist directory argument, for checking a build written elsewhere.
  const dist = resolve(process.argv[2] ?? fileURLToPath(new URL("../dist/", import.meta.url)));
  // `_worker.js` is the Cloudflare Pages worker, not loaded by a browser.
  const files = (await listJs(dist)).filter((file) => relative(dist, file) !== "_worker.js");
  if (files.length === 0) {
    console.error(`[safari-floor] no JS files under ${dist}`);
    process.exit(1);
  }
  const findings: SafariFloorFinding[] = [];
  const allowedSeen = new Set<string>();
  for (const file of files) findings.push(...scanChunkForSafariFloor(await readFile(file, "utf8"), relative(dist, file), allowedSeen));
  const stale = [...ALLOWED_LOOKBEHIND_STRINGS.keys()].filter((value) => !allowedSeen.has(value));
  if (findings.length > 0 || stale.length > 0) {
    console.error(`[safari-floor] ${findings.length} construct(s) that break the page in Safari / iOS 15 (docs/frontend/browser-support.md):`);
    for (const finding of findings) console.error(`  ${finding.file} @${finding.offset}: ${finding.kind}\n    ${finding.text}`);
    for (const value of stale) console.error(`  ALLOWED_LOOKBEHIND_STRINGS has ${JSON.stringify(value)}, which no chunk holds any more: remove it`);
    process.exit(1);
  }
  console.log(`[safari-floor] ${files.length} JS files parse and compile their regexes in Safari / iOS 15`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
