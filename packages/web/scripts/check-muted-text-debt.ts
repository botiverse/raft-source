#!/usr/bin/env node
/**
 * Muted-text debt ratchet (raft-ui 0.103.0, Writing › Helper text): grey text
 * is helper text, a `HelperText` in one of raft-ui's explanation slots. raft-ui's
 * recommended config turns on `raft-ui/no-muted-text`, but slock had about
 * 1,300 hand-written muted and hint text colours when it upgraded, so
 * `.oxlintrc.json` turns the rule off and this script holds the debt instead.
 * Per file, it counts:
 *
 * - `colours`: hand-written muted/hint text colours and see-through body ink,
 *   exactly as the rule reports them (one oxlint run of the rule alone, with
 *   scripts/oxlint-muted-text.json);
 * - `markers`: `// raft-ui: muted <reason>` escape comments, and lint
 *   directives that turn `no-muted-text` off (named, or naming no rule), which keep a grey
 *   colour past the rule;
 * - `casts`: `as never`, `as any`, `as unknown as …`, and `@ts-expect-error`
 *   / `@ts-ignore` comments inside what an explanation slot is given (its
 *   children, FormSection's `description`): each gets a non-HelperText past
 *   the type check. Known gap: a cast made outside the slot (in a variable or
 *   a helper, or `as HelperText` on an `any`) is not counted; #proj-raft-ui:#296
 *   closes it with the AppBanner migration, as it does the reach of a block
 *   `oxlint-disable` once one is accepted into a file's baseline.
 *
 * Each count may only go down. A file over its baseline in any of the three,
 * or a new file with any, fails. A file under its baseline fails until the
 * baseline is lowered in the same PR (`--write`), so a fixed line can't be
 * quietly replaced by a new one later.
 *
 * Required gate: chained into the package `lint` script.
 *
 *   node --import @oxc-node/core/register scripts/check-muted-text-debt.ts
 *   ... --write   lower the baseline to src, only when nothing grew
 *   ... --init    write the baseline from scratch; refused once one exists
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { commentsOf } from "./check-scroll-area-debt";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(SCRIPT_DIR, "..");
const DEFAULT_BASELINE = resolve(SCRIPT_DIR, "muted-text-debt-baseline.json");
const RULE_CONFIG = resolve(SCRIPT_DIR, "oxlint-muted-text.json");
export const RULE_CODE = "raft-ui(no-muted-text)";
/** The directories `lint` runs the app config on. */
export const LINTED_DIRS = ["src", "visual-testing"];
const FEATURE_TESTS_RE = /^src\/features\/[^/]+\/tests\//;
const SOURCE_FILE_RE = /\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/;
const MAX_REPORT_BYTES = 256 * 1024 * 1024;

export const KINDS = ["colours", "markers", "casts"] as const;
export type Kind = (typeof KINDS)[number];
export type Counts = Partial<Record<Kind, number>>;
export type Baseline = Record<string, Counts>;

/** The escape the rule honours (`// raft-ui: muted <reason>`); counted with or without a reason. */
export const MARKER_RE = /\braft-ui:\s*muted\b/;

/** raft-ui's explanation slots (0.103.0 CHANGELOG, Breaking Changes), whose children are a HelperText. */
export const SLOTS = new Set([
  "FieldDescription",
  "SelectItemDescription",
  "DialogDescription",
  "AlertDialogDescription",
  "DrawerDescription",
  "PopoverDescription",
  "EmptyStateDescription",
  "CardDescription",
  "CardFooter",
  "BannerDescription",
  "DialogFooterNote",
  "MessageActionCardHint",
  "MessageActionCardHeaderDescription",
  "MessageActionCardScopeDescription",
  "MessageActionCardActionsNote",
]);
/** Elements whose `description` prop is a HelperText. */
const DESCRIPTION_PROP_SLOTS = new Set(["FormSection"]);

function tagName(node: ts.JsxTagNameExpression): string {
  return ts.isPropertyAccessExpression(node) ? `${tagName(node.expression as ts.JsxTagNameExpression)}.${node.name.text}` : node.getText();
}

function isCast(node: ts.Node): node is ts.AsExpression | ts.TypeAssertion {
  return ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);
}

/** `as never`, `as any`, or a double assertion through `unknown` (`x as unknown as T`): each gets a non-HelperText past the slot's type. */
function isLooseCast(node: ts.Node): boolean {
  if (!isCast(node)) return false;
  const kind = node.type.kind;
  if (kind === ts.SyntaxKind.NeverKeyword || kind === ts.SyntaxKind.AnyKeyword) return true;
  let inner: ts.Node = node.expression;
  while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
  return isCast(inner) && inner.type.kind === ts.SyntaxKind.UnknownKeyword;
}

const SUPPRESSION_RE = /@ts-(?:expect-error|ignore)\b/;

/** Comments in a node and its leading trivia, as TypeScript reads them (never the text of a string). */
function commentTexts(node: ts.Node): string[] {
  const source = node.getSourceFile().getFullText();
  const seen = new Set<number>();
  const texts: string[] = [];
  const visit = (current: ts.Node) => {
    if (current.kind !== ts.SyntaxKind.JsxText) {
      for (const range of [...(ts.getLeadingCommentRanges(source, current.pos) ?? []), ...(ts.getTrailingCommentRanges(source, current.end) ?? [])]) {
        if (range.pos < node.pos || range.end > node.end || seen.has(range.pos)) continue;
        seen.add(range.pos);
        texts.push(source.slice(range.pos, range.end));
      }
    }
    for (const child of current.getChildren()) visit(child);
  };
  visit(node);
  return texts;
}

/** Loose casts in a slot's value, and `@ts-expect-error` / `@ts-ignore` comments inside it, which silence the slot's type the same way. */
function countCasts(node: ts.Node): number {
  let count = commentTexts(node).filter((text) => SUPPRESSION_RE.test(text)).length;
  const visit = (current: ts.Node) => {
    if (isLooseCast(current)) count += 1;
    ts.forEachChild(current, visit);
  };
  visit(node);
  return count;
}

function isMutedText(attributes: ts.JsxAttributes): boolean {
  return attributes.properties.some((property) =>
    ts.isJsxAttribute(property) &&
    property.name.getText() === "variant" &&
    property.initializer !== undefined &&
    ts.isStringLiteral(property.initializer) &&
    property.initializer.text === "muted");
}

/** Loose casts and type-check suppressions on what an explanation slot is given, in one module. */
export function countSlotCasts(path: string, source: string): number {
  if (!/\bas\s+(?:never|any|unknown)\b|<(?:never|any)>|@ts-(?:expect-error|ignore)/.test(source)) return 0;
  const kind = /\.[jt]sx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind);
  let count = 0;
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node)) {
      const name = tagName(node.openingElement.tagName);
      const isSlot = SLOTS.has(name) || (/^Text(?:\.Sans|\.Mono|Sans|Mono)?$/.test(name) && isMutedText(node.openingElement.attributes));
      if (isSlot) {
        for (const child of node.children) if (ts.isJsxExpression(child)) count += countCasts(child);
      }
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const name = tagName(node.tagName);
      for (const property of node.attributes.properties) {
        if (!ts.isJsxAttribute(property) || !property.initializer || !ts.isJsxExpression(property.initializer)) continue;
        const prop = property.name.getText();
        if ((prop === "children" && SLOTS.has(name)) || (prop === "description" && DESCRIPTION_PROP_SLOTS.has(name))) {
          count += countCasts(property); // the attribute with its leading comments
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}

/** A disable directive and the rules it names (before its ` -- reason`): `oxlint-disable-next-line a, b -- why`. */
const DISABLE_RE = /^\s*(?:oxlint|eslint)-disable(?:-next-line|-line)?(?=\s|$)([\s\S]*)$/;

/** Whether a comment turns `no-muted-text` off: by name under any plugin alias, or by naming no rule at all. */
function disablesMutedText(text: string): boolean {
  const match = DISABLE_RE.exec(text);
  if (!match) return false;
  const rules = (match[1] ?? "").split(/\s--(?:\s|$)/)[0]!.split(/[\s,]+/).filter(Boolean);
  return rules.length === 0 || rules.some((rule) => rule === "no-muted-text" || rule.endsWith("/no-muted-text"));
}

/**
 * Escapes in one module: `// raft-ui: muted` markers, and lint directives that
 * turn `no-muted-text` off (named, or naming no rule), which hide a grey line
 * from the rule as a marker does, so they count the same.
 */
export function countMarkers(path: string, source: string): number {
  if (!MARKER_RE.test(source) && !/(?:oxlint|eslint)-disable/.test(source)) return 0;
  return commentsOf(path, source).filter((comment) => MARKER_RE.test(comment.text) || disablesMutedText(comment.text)).length;
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (SOURCE_FILE_RE.test(entry) && !entry.endsWith(".d.ts")) out.push(full);
  }
}

const posix = (path: string) => path.split("\\").join("/").replace(/^\.\//, "");

/** The rule's findings per package-relative path, from one oxlint run of the rule alone. */
export function colourCounts(output: string): Record<string, number> {
  let report: { diagnostics?: Array<{ code?: string; filename?: string }>; number_of_files?: number };
  try {
    report = JSON.parse(output);
  } catch {
    throw new Error("oxlint's output is not JSON");
  }
  if (!Array.isArray(report.diagnostics)) throw new Error("oxlint's report has no diagnostics list");
  if (typeof report.number_of_files !== "number" || report.number_of_files <= 0) throw new Error("oxlint's report covers no files");
  const counts: Record<string, number> = {};
  for (const diagnostic of report.diagnostics) {
    if (typeof diagnostic.filename !== "string") throw new Error(`a diagnostic has no filename: ${JSON.stringify(diagnostic)}`);
    if (diagnostic.code !== RULE_CODE) throw new Error(`unexpected diagnostic ${diagnostic.code ?? "(parse error)"} in ${diagnostic.filename}`);
    const path = posix(diagnostic.filename);
    counts[path] = (counts[path] ?? 0) + 1;
  }
  return counts;
}

function runRule(root: string): Record<string, number> {
  const run = spawnSync(
    join(root, "node_modules", ".bin", "oxlint"),
    ["-c", RULE_CONFIG, "--disable-nested-config", "-f", "json", ...LINTED_DIRS],
    { cwd: root, encoding: "utf8", maxBuffer: MAX_REPORT_BYTES, stdio: ["ignore", "pipe", "inherit"] },
  );
  if (run.error) throw new Error(`oxlint did not run: ${run.error.message}`);
  if (run.status !== 0 && run.status !== 1) throw new Error(`oxlint exited with ${run.status ?? `signal ${run.signal}`}`);
  return colourCounts(run.stdout);
}

/** Every linted file's debt, keyed by package-relative path. */
export function scanPackage(root = PACKAGE_ROOT): Baseline {
  const current: Baseline = {};
  const add = (path: string, kind: Kind, count: number) => {
    if (count > 0) (current[path] ??= {})[kind] = count;
  };
  for (const [path, count] of Object.entries(runRule(root))) add(path, "colours", count);
  const files: string[] = [];
  for (const dir of LINTED_DIRS) walk(join(root, dir), files);
  for (const file of files.sort()) {
    const path = relative(root, file).split(sep).join("/");
    if (FEATURE_TESTS_RE.test(path)) continue;
    const source = readFileSync(file, "utf8");
    add(path, "markers", countMarkers(path, source));
    add(path, "casts", countSlotCasts(path, source));
  }
  return current;
}

/** Files whose debt of any kind grew past the baseline, or that have debt and aren't listed. */
export function findGrowth(current: Baseline, baseline: Baseline): string[] {
  const problems: string[] = [];
  for (const [path, counts] of Object.entries(current).sort(([a], [b]) => a.localeCompare(b))) {
    for (const kind of KINDS) {
      const now = counts[kind] ?? 0;
      const was = baseline[path]?.[kind] ?? 0;
      if (now > was) {
        problems.push(
          `${path}: ${now} ${kind}, baseline ${was}. Grey text is helper text: put the sentence in a raft-ui explanation slot as helperText(content, { why, about }), cut it, or move data to its part.`,
        );
      }
    }
  }
  return problems;
}

/** Baseline entries above what src has now: lower them with `--write`. */
export function findStale(current: Baseline, baseline: Baseline): string[] {
  const problems: string[] = [];
  for (const [path, counts] of Object.entries(baseline).sort(([a], [b]) => a.localeCompare(b))) {
    for (const kind of KINDS) {
      const was = counts[kind] ?? 0;
      const now = current[path]?.[kind] ?? 0;
      if (now < was) problems.push(`${path}: ${kind} down to ${now} from ${was}; lower the baseline (--write).`);
    }
  }
  return problems;
}

export function totals(counts: Baseline): Record<Kind, number> {
  const sum = { colours: 0, markers: 0, casts: 0 };
  for (const entry of Object.values(counts)) for (const kind of KINDS) sum[kind] += entry[kind] ?? 0;
  return sum;
}

export function serializeBaseline(counts: Baseline): string {
  const sorted = Object.fromEntries(
    Object.entries(counts)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, entry]) => [path, Object.fromEntries(KINDS.filter((kind) => entry[kind]).map((kind) => [kind, entry[kind]]))]),
  );
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

function describe(counts: Baseline): string {
  const sum = totals(counts);
  return `${sum.colours} colours, ${sum.markers} markers, ${sum.casts} casts`;
}

function main(argv: string[]): void {
  let current: Baseline;
  try {
    current = scanPackage();
  } catch (error) {
    console.error(`muted-text debt ratchet: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  const first = argv.includes("--init");
  // --init writes the baseline from nothing: once one exists it would let a
  // run raise every count at once, so it refuses (only --write, which only
  // lowers, changes an existing baseline).
  if (first && existsSync(DEFAULT_BASELINE)) {
    console.error("muted-text debt ratchet: --init refused, the baseline exists; use --write, which only lowers it");
    process.exitCode = 1;
    return;
  }
  const baseline = first ? {} : (JSON.parse(readFileSync(DEFAULT_BASELINE, "utf8")) as Baseline);
  const growth = first ? [] : findGrowth(current, baseline);
  if (first || argv.includes("--write")) {
    if (growth.length > 0) {
      console.error("muted-text debt ratchet: not writing, the baseline only goes down:");
      for (const problem of growth) console.error(`  - ${problem}`);
      process.exitCode = 1;
      return;
    }
    writeFileSync(DEFAULT_BASELINE, serializeBaseline(current));
    console.log(`muted-text debt ratchet: wrote ${describe(current)} (was ${describe(baseline)})`);
    return;
  }
  const all = [...growth, ...findStale(current, baseline)];
  if (all.length > 0) {
    console.error(`muted-text debt ratchet (scripts/muted-text-debt-baseline.json, ${describe(baseline)}):`);
    for (const problem of all) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(`muted-text debt ratchet: OK (${describe(current)} left in ${Object.keys(current).length} files)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
