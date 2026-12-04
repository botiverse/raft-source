#!/usr/bin/env node
/**
 * Floating popups and menus must use raft-ui positioned primitives rather than
 * hand-placed portals or static virtual anchors that drift on scroll/resize.
 *
 * Why: Popups placed with manual `createPortal(<ContextMenuPopup style={{ left, top }}>`
 * or `useViewportClamp` freeze at open-time coordinates when their scroll
 * container moves or the window resizes (#proj-raft-ui:#271). raft-ui's
 * `PopoverContent` / `ContextMenuContent` / `DropdownMenuContent` delegate
 * placement, viewport/frame-inset collision, and scroll/resize tracking to
 * Floating UI.
 *
 * Checks (over `packages/web/src`, skipping `raftbench` and `*.test.*`):
 * 1. No `useViewportClamp` references or definitions.
 * 2. No direct unpositioned raft-ui `*Popup` usage (JSX or imports of
 *    `PopoverPopup`, `ContextMenuPopup`, `DropdownMenuPopup`, `ComboboxPopup`,
 *    `PreviewCardPopup`, `SelectPopup`); render through `*Content`.
 * 3. No virtual anchor object literals implementing `getBoundingClientRect`
 *    without a nearby non-comment `contextElement` (outside the documented
 *    shared anchor helpers below).
 * 4. Menus are raft-ui `ContextMenu` (right click, long press) or
 *    `DropdownMenu` (from a button), never a menu on a Popover: no
 *    `AnchoredMenuPopover` (the in-house menu on raft-ui Popover, removed in
 *    #proj-workspace:#453) and no `PopoverContent` with `role="menu"`.
 * 5. The hand-rolled `components/ui/MenuItem` row is imported only by the
 *    files in `ALLOWED_MENU_ITEM_USERS` (lists that are not a Base UI menu);
 *    a menu's rows are raft-ui `DropdownMenuItem` / `ContextMenuItem`.
 *
 * Known limits:
 * - Line-based static regexes do not parse full ASTs; a hand-rolled
 *   `createPortal` using a plain `<div>` instead of `*Popup` still relies on
 *   code review.
 * - Files in `ALLOWED_VIRTUAL_ANCHOR_HELPERS` are skipped for rule 3 only.
 * - Files in `ALLOWED_POPOVER_MENUS` are skipped for rule 4's menu role only:
 *   menus on a Popover from before the rule, each to move to DropdownMenu. An
 *   entry that no longer has one fails, so the list only shrinks.
 * - `ALLOWED_MENU_ITEM_USERS` only shrinks the same way.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(fileURLToPath(new URL("..", import.meta.url)), "src");
const SKIP_DIRS = new Set(["raftbench"]);

const ALLOWED_VIRTUAL_ANCHOR_HELPERS = new Map([
  ["components/ui/popupAnchor.ts", "shared point-anchor helper with atomic element capture + viewport fallback"],
  ["components/message/messageSelectionShortcutUtils.ts", "shared text-selection virtual anchor with contextElement"],
  ["apps/artifacts/ArtifactCommentBubble.tsx", "shared artifact live-anchor helper (anchorAt) with contextElement + viewport fallback"],
  ["components/agentMigration/log/MigrationLogPage.tsx", "live SVG chart virtual anchor with dynamic contextElement getter"],
]);

// Menus built on PopoverContent before rule 4 (not AnchoredMenuPopover): each moves to DropdownMenu on its own.
// Empty since the Help menu moved to DropdownMenu (#proj-workspace:#454); the list only shrinks.
const ALLOWED_POPOVER_MENUS = new Map<string, string>([]);

// The hand-rolled menu row's users: rows of a list that is not a Base UI menu (#proj-workspace:#454).
const ALLOWED_MENU_ITEM_USERS = new Map([
  ["components/InlineBadgeMenuItem.tsx", "InlineBadgeEditor's options, in a picker Popover (search, a second step), not a menu root"],
]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!SKIP_DIRS.has(name)) out.push(...walk(p));
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

/** Strips block and line comments from source lines while preserving line indices. */
function stripCommentsByLine(source: string): string[] {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
  return stripped.split("\n");
}

const VIEWPORT_CLAMP = /\buseViewportClamp\b/;
const UNPOSITIONED_POPUP_TOKEN = /\b(?:Popover|ContextMenu|DropdownMenu|Combobox|PreviewCard|Select)Popup\b/;
// Matches object-literal implementations (`getBoundingClientRect: () => ...`,
// `getBoundingClientRect: fn`, `getBoundingClientRect() { ... }`, shorthand `{ getBoundingClientRect }`)
// while ignoring `.getBoundingClientRect()` method calls and TS interface type signatures (`=> DOMRect;`).
const VIRTUAL_ANCHOR_IMPL =
  /(?:^|[{,\s])getBoundingClientRect\s*(?::\s*(?:\([^)]*\)\s*=>|function\b|[a-zA-Z_$][\w$]*\s*[,}])|\(\s*\)\s*(?::[^{;]+)?\{|(?=[,}]))/;
const TYPE_SIGNATURE_LINE = /getBoundingClientRect\s*:\s*\([^)]*\)\s*=>\s*DOMRect(?:ReadOnly)?\s*[;,]?\s*$/;
const CONTEXT_ELEMENT = /\bcontextElement\b/;
const ANCHORED_MENU_POPOVER = /\bAnchoredMenuPopover\b/;
const POPOVER_CONTENT_OPEN = /<PopoverContent\b/;
const MENU_ROLE = /\brole=(?:"menu"|'menu'|\{\s*["']menu["']\s*\})/;
const MENU_ITEM_IMPORT = /\bfrom\s+["'](?:\.{1,2}\/)+(?:components\/)?(?:ui\/)?MenuItem["']/;
/** How many lines a `<PopoverContent` opening tag is searched for a menu role. */
const TAG_SCAN_LINES = 40;

/** The opening tag starting at `index` (to its closing `>`, or TAG_SCAN_LINES lines). */
function openingTag(codeLines: string[], index: number): string {
  const from = codeLines[index]!.slice(codeLines[index]!.search(POPOVER_CONTENT_OPEN));
  const parts: string[] = [];
  let depth = 0;
  for (let i = index; i < Math.min(codeLines.length, index + TAG_SCAN_LINES); i += 1) {
    const line = i === index ? from : codeLines[i]!;
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      else if (ch === ">" && depth === 0 && line[c - 1] !== "=") {
        parts.push(line.slice(0, c + 1));
        return parts.join("\n");
      }
    }
    parts.push(line);
  }
  return parts.join("\n");
}

const offenders: string[] = [];
const popoverMenuFiles = new Set<string>();
const menuItemUsers = new Set<string>();
for (const file of walk(SRC)) {
  const rel = relative(SRC, file).replace(/\\/g, "/");
  const codeLines = stripCommentsByLine(readFileSync(file, "utf8"));
  codeLines.forEach((line, index) => {
    if (VIEWPORT_CLAMP.test(line)) {
      offenders.push(`${rel}:${index + 1} — useViewportClamp is removed; use raft-ui PopoverContent / ContextMenuContent / DropdownMenuContent`);
    }
    if (UNPOSITIONED_POPUP_TOKEN.test(line)) {
      offenders.push(`${rel}:${index + 1} — unpositioned raft-ui *Popup; use raft-ui *Content`);
    }
    if (ANCHORED_MENU_POPOVER.test(line)) {
      offenders.push(`${rel}:${index + 1} — AnchoredMenuPopover is removed; a menu is raft-ui ContextMenu (right click, long press) or DropdownMenu (from a button)`);
    }
    if (POPOVER_CONTENT_OPEN.test(line) && MENU_ROLE.test(openingTag(codeLines, index))) {
      popoverMenuFiles.add(rel);
      if (!ALLOWED_POPOVER_MENUS.has(rel)) offenders.push(`${rel}:${index + 1} — a menu on PopoverContent; use raft-ui ContextMenuContent or DropdownMenuContent`);
    }
    if (MENU_ITEM_IMPORT.test(line) && rel !== "components/ui/MenuItem.tsx") {
      menuItemUsers.add(rel);
      if (!ALLOWED_MENU_ITEM_USERS.has(rel)) offenders.push(`${rel}:${index + 1} — the hand-rolled MenuItem row; a menu's rows are raft-ui DropdownMenuItem or ContextMenuItem`);
    }
    if (!ALLOWED_VIRTUAL_ANCHOR_HELPERS.has(rel) && VIRTUAL_ANCHOR_IMPL.test(line) && !TYPE_SIGNATURE_LINE.test(line)) {
      const start = Math.max(0, index - 15);
      const end = Math.min(codeLines.length, index + 16);
      const windowText = codeLines.slice(start, end).join("\n");
      if (!CONTEXT_ELEMENT.test(windowText)) {
        offenders.push(`${rel}:${index + 1} — virtual anchor without contextElement; use capturePointAnchor() or include contextElement`);
      }
    }
  });
}

for (const rel of ALLOWED_POPOVER_MENUS.keys()) {
  if (!popoverMenuFiles.has(rel)) offenders.push(`${rel} — has no menu on a Popover any more; remove it from ALLOWED_POPOVER_MENUS`);
}

for (const rel of ALLOWED_MENU_ITEM_USERS.keys()) {
  if (!menuItemUsers.has(rel)) offenders.push(`${rel} — no longer imports MenuItem; remove it from ALLOWED_MENU_ITEM_USERS`);
}

if (offenders.length) {
  console.error("✗ hand-rolled popup placement, static virtual anchor, menu on a Popover or MenuItem row:\n" + offenders.map((o) => `  ${o}`).join("\n"));
  process.exit(1);
}
console.log("✓ popup portal check: no hand-placed *Popup elements, static virtual anchors or menus on a Popover");
