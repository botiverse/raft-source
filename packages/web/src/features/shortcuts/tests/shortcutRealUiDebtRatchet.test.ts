/**
 * Required-Test Admission evidence (docs/sops/ci-check-maintenance.md)
 *
 * - Test/check: packages/web shortcut real-UI debt ratchet (this file, in the web unit run: `unit-fast`).
 * - Adjudicated decision: #triage:#727 (huxijin, 12-01): every keyboard shortcut has a real-UI test; the ids
 *   without one are a list that can only shrink. Defect class: the image viewer's arrow keys stopped working when
 *   its overlay changed (#triage:#721), and no test pressed them in a rendered viewer.
 * - RED proof (bypass): delete the `// shortcut-test: lightbox:page` line from
 *   tests/imageLightboxArrowKeys.behavior.test.tsx → "shortcuts with no real-UI test: add a test that renders the
 *   UI, presses the key and checks what it does, [...] lightbox:page"; restored file → 6 passed.
 * - Unique evidence: shortcutRegistry.test.ts and keyboardShortcutList.test.ts press keys through the matchers and
 *   check the handler files exist; neither shows that a rendered UI still answers the key.
 * - Cost: reads the web test files once (no DOM, no network); about a second.
 *
 * A test that presses a shortcut in a rendered UI (a DOM behavior test or a Playwright spec) says so with a line
 * `// shortcut-test: <id>` directly above its `test(` / `it(`. Ids without one yet are in
 * fixtures/shortcutRealUiDebt.ts; the desktop app's menu accelerators are exempt (DESKTOP_MENU below).
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { FEATURE_TEST_DIRS, isTestPath } from "../../../../scripts/testLocations";
import { SHORTCUT_COMMANDS } from "../registry";
import { SHORTCUT_REAL_UI_DEBT } from "./fixtures/shortcutRealUiDebt";

/**
 * Single keys the registry leaves out (it lists the shortcuts with a modifier) that a layer handles while open:
 * - lightbox:page: ← / → page through the image viewer (components/ImageLightbox.tsx)
 * - lightbox:zoom-reset: 0 resets the image viewer's zoom (components/ImageLightbox.tsx)
 * - message-menu:navigate: ↑ / ↓, Home and End move through a message's context menu
 *   (components/message/MessageItem.tsx, messageMenuKeyboard.ts)
 */
const LAYER_KEYS = ["lightbox:page", "lightbox:zoom-reset", "message-menu:navigate"] as const;

/**
 * The desktop app's menu accelerators (registry `desktopMenu`): Electron's menu takes the key before any page sees
 * it, so no web test can press them; apps/desktop's tests check the menu template's accelerators instead
 * (appMenu.test.ts, serverSwitching.test.ts). Exempt by name, so a new desktop menu command is a reviewed edit here.
 */
const DESKTOP_MENU = ["open-settings", "open-downloads", "history", "history-other", "switch-workspace", "step-workspace"] as const;

const WEB_ROOT = resolve(import.meta.dirname, "../../../..");
const DEBT_FILE = "packages/web/src/features/shortcuts/tests/fixtures/shortcutRealUiDebt.ts";
const MARKER = /^\s*\/\/ shortcut-test: (\S+)\s*$/;
/** A real-UI test: a DOM test (*.test.tsx where Vitest looks) or a Playwright spec under tests/e2e/. */
const isRealUiFile = (file: string) => (isTestPath(file) && file.endsWith(".test.tsx")) || /^tests\/e2e\/.*\.spec\.ts$/.test(file);
/** A test declaration: `test(`, `it(`, and their modifiers (`.skip`, `.only`, `.each(...)`...); not hooks or describe. */
const TEST_DECL = /^(\s*)(?:test|it)(?:\.(skip|todo|fixme|only|concurrent|fails|each\b[^(]*\([^)]*\)))?\s*\(/;
const DESCRIBE_DECL = /^(\s*)(?:test\.)?describe(?:\.(skip|todo|fixme|only|serial|parallel))?\s*\(/;
const SKIPPED = new Set(["skip", "todo", "fixme"]);
/** A skip at the top of the file: the whole file is skipped (Vitest's describe.skip, Playwright's test.skip(...)). */
const FILE_SKIP = /^(?:test\.)?(?:describe\.)?(?:skip|fixme)\s*\(/;
/** The marked test presses a key: fireEvent.keyDown, user-event's keyboard, Playwright's press, a dispatched keydown. */
const PRESS = /\bfireEvent\.keyDown\(|\buser(?:Event)?\.keyboard\(|\bpage\.keyboard\.press\(|\.press\(|new (?:\w+\.)*KeyboardEvent\(\s*["']keydown["']/;
/** A top-level helper of the file: `function name(` or `const name = (`... */
const HELPER_DECL = /^(?:async\s+)?(?:function\s+(\w+)|const\s+(\w+)\s*=)/;

/** The file's top-level helpers that press a key themselves (a `press(target, key)` or `ctrl(key)` the tests call). */
function pressHelpers(lines: readonly string[]): string[] {
  const names: string[] = [];
  lines.forEach((text, index) => {
    const decl = HELPER_DECL.exec(text);
    if (!decl) return;
    let end = index + 1;
    while (end < lines.length && !/^[^\s})\]]/.test(lines[end]!)) end += 1;
    if (PRESS.test(lines.slice(index, end + 1).join("\n"))) names.push((decl[1] ?? decl[2])!);
  });
  return names;
}

interface Marker {
  id: string;
  file: string;
  line: number;
}

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(path);
    return /\.(?:test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** tests/ and every src/features/<feature>/tests/ (FEATURE_TEST_DIRS is that glob). */
function testRoots(): string[] {
  const [parent] = FEATURE_TEST_DIRS.split("/*/");
  const features = resolve(WEB_ROOT, parent!);
  return [
    resolve(WEB_ROOT, "tests"),
    ...readdirSync(features, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && readdirSync(join(features, entry.name)).includes("tests"))
      .map((entry) => join(features, entry.name, "tests")),
  ];
}

/** Why the test under the marker at `index` does not count, or null when it does. */
function markerProblem(lines: readonly string[], index: number): string | null {
  let at = index + 1;
  while (at < lines.length && (lines[at]!.trim() === "" || lines[at]!.trim().startsWith("//"))) at += 1;
  const decl = TEST_DECL.exec(lines[at] ?? "");
  if (!decl) return "is not directly above a test( / it( (only comments may sit between): move it there";
  if (decl[2] && SKIPPED.has(decl[2])) return `marks a .${decl[2]} test, which never runs: mark a test that runs`;
  if (/@nightly\b/.test(lines[at]!)) return "marks a @nightly test, which no PR or staging run runs: mark a test that runs";
  const indent = decl[1]!.length;
  // The test's span: up to the next declaration at its depth or shallower, or the end of the file.
  let end = at + 1;
  while (end < lines.length) {
    const next = TEST_DECL.exec(lines[end]!) ?? DESCRIBE_DECL.exec(lines[end]!);
    if (next && next[1]!.length <= indent) break;
    end += 1;
  }
  // Its describes: each declaration above it at a shallower depth than the last one found.
  let depth = indent;
  for (let up = at - 1; up >= 0 && depth > 0; up -= 1) {
    const describe = DESCRIBE_DECL.exec(lines[up]!);
    if (!describe || describe[1]!.length >= depth) continue;
    depth = describe[1]!.length;
    if (describe[2] && SKIPPED.has(describe[2])) return `marks a test in a describe.${describe[2]}, which never runs: mark a test that runs`;
    if (/@nightly\b/.test(lines[up]!)) return "marks a test in a @nightly describe, which no PR or staging run runs: mark a test that runs";
  }
  const span = lines.slice(at, end).join("\n");
  const helperCall = pressHelpers(lines).some((name) => new RegExp(`\\b${name}\\(`).test(span));
  if (!PRESS.test(span) && !helperCall) {
    return "marks a test that presses no key (fireEvent.keyDown, userEvent/user.keyboard, page.keyboard.press, locator.press, a dispatched new KeyboardEvent(\"keydown\"), or a helper of the file that does one of these): mark the test that presses the shortcut";
  }
  return null;
}

function scanMarkers(): { markers: Marker[]; problems: string[] } {
  const markers: Marker[] = [];
  const problems: string[] = [];
  for (const path of testRoots().flatMap(testFiles)) {
    const file = relative(WEB_ROOT, path).split("\\").join("/");
    const lines = readFileSync(path, "utf8").split("\n");
    const found = lines.flatMap((text, index) => {
      const match = MARKER.exec(text);
      return match ? [{ id: match[1]!, file, line: index + 1 }] : [];
    });
    if (found.length === 0) continue;
    if (!isRealUiFile(file)) {
      problems.push(`${file}: not a real-UI test (a *.test.tsx DOM test or a tests/e2e Playwright spec); move its shortcut-test markers to one that renders the UI and presses the key`);
      continue;
    }
    if (lines.some((text) => FILE_SKIP.test(text))) {
      problems.push(`${file}: the whole file is skipped (a top-level .skip / .fixme), so its shortcut-test markers count for nothing; unskip it or mark a test that runs`);
      continue;
    }
    for (const marker of found) {
      const problem = markerProblem(lines, marker.line - 1);
      if (problem) problems.push(`${file}:${marker.line}: "${marker.id}" ${problem}`);
      else markers.push(marker);
    }
  }
  return { markers, problems };
}

const SHORTCUT_IDS: readonly string[] = [...SHORTCUT_COMMANDS.map((command) => command.id), ...LAYER_KEYS];
const known = new Set(SHORTCUT_IDS);
const exempt = new Set<string>(DESKTOP_MENU);
const { markers, problems } = scanMarkers();
const marked = new Set(markers.map((marker) => marker.id));

test("the ids are the registry's commands and the layer keys, each once; DESKTOP_MENU is the registry's desktop menu commands", () => {
  assert.equal(new Set(SHORTCUT_IDS).size, SHORTCUT_IDS.length, "a layer key's id must not repeat a registry id");
  assert.deepEqual(
    [...DESKTOP_MENU].sort(),
    SHORTCUT_COMMANDS.filter((command) => command.desktopMenu).map((command) => command.id).sort(),
    "DESKTOP_MENU lists exactly the registry's `desktopMenu` commands: add a new desktop menu command there (and only those)",
  );
});

test("each marker is directly above a test that runs and presses a key, in a real-UI test file", () => {
  assert.deepEqual(problems, [], `shortcut-test markers that don't count:\n${problems.join("\n")}`);
});

test("every marker names a known shortcut id", () => {
  const unknown = markers.filter((marker) => !known.has(marker.id)).map((marker) => `${marker.file}:${marker.line}: "${marker.id}"`);
  assert.deepEqual(unknown, [], `shortcut-test markers with an unknown id (fix the typo, or drop the marker if the shortcut is gone; ids are SHORTCUT_COMMANDS' ids and LAYER_KEYS in packages/web/src/features/shortcuts/tests/shortcutRealUiDebtRatchet.test.ts):\n${unknown.join("\n")}`);
});

test("every shortcut has a real-UI test, or is still in the debt list", () => {
  const debt = new Set(SHORTCUT_REAL_UI_DEBT);
  const missing = SHORTCUT_IDS.filter((id) => !marked.has(id) && !debt.has(id) && !exempt.has(id));
  assert.deepEqual(missing, [], `shortcuts with no real-UI test: add a test that renders the UI, presses the key and checks what it does, with a line \`// shortcut-test: <id>\` directly above its test( / it( (docs/development/test-judgment.md). The debt list (${DEBT_FILE}) only shrinks; don't add to it.\n${missing.join("\n")}`);
});

test("the debt list only shrinks: no id with a test, no unknown or exempt id, none twice", () => {
  const twice = SHORTCUT_REAL_UI_DEBT.filter((id, index) => SHORTCUT_REAL_UI_DEBT.indexOf(id) !== index);
  const found = [
    ...SHORTCUT_REAL_UI_DEBT.filter((id) => marked.has(id)).map((id) => `${id}: now has a real-UI test (a shortcut-test marker); delete it from the list`),
    ...SHORTCUT_REAL_UI_DEBT.filter((id) => !known.has(id)).map((id) => `${id}: not a shortcut id (gone or renamed); delete it from the list`),
    ...SHORTCUT_REAL_UI_DEBT.filter((id) => exempt.has(id)).map((id) => `${id}: a desktop menu accelerator, exempt (DESKTOP_MENU); delete it from the list`),
    ...twice.map((id) => `${id}: listed twice; delete the repeat`),
  ];
  assert.deepEqual(found, [], `fix ${DEBT_FILE}:\n${found.join("\n")}`);
});
