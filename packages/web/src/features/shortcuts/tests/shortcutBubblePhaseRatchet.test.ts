/**
 * Required-Test Admission evidence (docs/sops/ci-check-maintenance.md)
 *
 * - Test/check: packages/web shortcut bubble-phase ratchet (this file, in the web unit run: `unit-fast`).
 * - Adjudicated decision: #triage:#727 (huxijin, 12-01): shortcut dispatch defaults to the capture phase, so an
 *   overlay or popup can no longer swallow a shortcut's key (#triage:#721: the image viewer's arrows); the existing
 *   shortcuts kept `phase: "bubble"` so the switch changed nothing, and that list can only shrink.
 * - RED proof (bypass): delete the line "src/components/layout/MainLayout.tsx useShortcut(search)" from
 *   fixtures/shortcutBubblePhaseDebt.ts → `pnpm --filter @botiverse/raft-web exec vitest run
 *   src/features/shortcuts/tests/shortcutBubblePhaseRatchet.test.ts` fails "new bubble-phase shortcuts: [...]
 *   src/components/layout/MainLayout.tsx useShortcut(search)"; restored file → 3 passed.
 * - Unique evidence: tests/shortcutAttachedDocument.test.tsx checks what each phase does; nothing else notices a new `phase: "bubble"`.
 * - Cost: reads the web app's source once (no DOM, no network); about a second.
 *
 * Each `phase: "bubble"` of a shortcut registration in app code (src, outside test folders) is a line
 * `<file> <hook>(<command id>)` in fixtures/shortcutBubblePhaseDebt.ts: none may be added, and a line whose site is
 * gone or moved to capture must be deleted. Layers (useShortcutLayer, pushShortcutLayer) are out of scope: their
 * `phase` orders Escs between layers and keeps its bubble default.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isTestPath } from "../../../../scripts/testLocations";
import { SHORTCUT_BUBBLE_PHASE_DEBT } from "./fixtures/shortcutBubblePhaseDebt";

const WEB_ROOT = resolve(import.meta.dirname, "../../../..");
const DEBT_FILE = "packages/web/src/features/shortcuts/tests/fixtures/shortcutBubblePhaseDebt.ts";
const BUBBLE = /\bphase\s*:\s*["'`]bubble["'`]/g;
/** The registry's ways in: the hooks and the dispatcher's own functions, each with its id or scope first (layers to tell them apart). */
const CALL = /\b(useShortcut|useShortcutLayer|registerShortcutHandler|pushShortcutLayer)\(\s*["'`]([^"'`]+)["'`]/g;
/** The dispatcher itself names the phases in its types and docs. */
const DISPATCHER_DIR = "src/features/shortcuts/";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** Whether `index` in `text` is inside a line or block comment (enough for app code: no "//" in strings around these calls). */
function inComment(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf("\n", index) + 1;
  const before = text.slice(lineStart, index);
  if (before.includes("//") || /^\s*\*/.test(before)) return true;
  return text.lastIndexOf("/*", index) > text.lastIndexOf("*/", index);
}

function scan(): { sites: string[]; problems: string[] } {
  const sites: string[] = [];
  const problems: string[] = [];
  for (const path of sourceFiles(resolve(WEB_ROOT, "src"))) {
    const file = relative(WEB_ROOT, path).split("\\").join("/");
    if (isTestPath(file) || file.startsWith(DISPATCHER_DIR)) continue;
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(BUBBLE)) {
      if (inComment(text, match.index)) continue;
      // The registry call the option belongs to: the last one that starts before it.
      const calls = [...text.slice(0, match.index).matchAll(CALL)];
      const call = calls.at(-1);
      const line = text.slice(0, match.index).split("\n").length;
      if (!call) {
        problems.push(`${file}:${line}: a phase: "bubble" outside a useShortcut / useShortcutLayer call (with its id or scope as a string literal first)`);
        continue;
      }
      if (call[1] === "useShortcutLayer" || call[1] === "pushShortcutLayer") continue;
      sites.push(`${file} ${call[1]}(${call[2]})`);
    }
  }
  return { sites, problems };
}

/** The entries of `a` not matched one-for-one in `b`. */
function minus(a: readonly string[], b: readonly string[]): string[] {
  const left = [...b];
  return a.filter((entry) => {
    const at = left.indexOf(entry);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
}

const { sites, problems } = scan();

test("every phase: \"bubble\" in app code belongs to a registry call it can be listed by (or a layer's)", () => {
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("no new bubble-phase shortcut: a shortcut takes the capture default", () => {
  const added = minus(sites, SHORTCUT_BUBBLE_PHASE_DEBT);
  assert.deepEqual(added, [], `new bubble-phase shortcuts: register them in the capture phase (the default; a field, menu or list keeps the keys it owns, or mark the control data-shortcut-owner). The list (${DEBT_FILE}) only shrinks; don't add to it.\n${added.join("\n")}`);
});

test("the list only shrinks: a site gone or moved to capture is deleted from it", () => {
  const stale = minus(SHORTCUT_BUBBLE_PHASE_DEBT, sites);
  assert.deepEqual(stale, [], `fix ${DEBT_FILE}: these are no longer bubble-phase shortcuts; delete them from the list\n${stale.join("\n")}`);
});
