import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isTestPath } from "../scripts/testLocations";

// Panes sit side by side on a desktop, and their heads' seams must join: every
// pane's top bar and the row under it (a workspace tab's tool row, a strip under
// a conversation's header) is one head height, seam included. That height has
// one source: raft-ui's PanelHeader, or, for a row that isn't a PanelHeader,
// PaneRow (src/components/layout/PaneRow.tsx). Both read the same token
// (`--shell-header-height`; `h-panel-header` in index.css). The announcement
// strip set its own `h-10`: 41px beside an Artifact's 44px version row, so the
// two seams missed by 3px (#triage:#779).
//
// What fails here:
// 1. A pane row component that sets its own height or doesn't draw its row
//    with PanelHeader / PaneRow (or hand it to another listed row).
// 2. A tab module with a ToolRow that isn't listed in TOOL_ROW_MODULES (a new
//    pane type: list its row so it's checked).
// 3. A component rendered between a conversation's header and its timeline
//    (ChatPanel's top regions) that isn't a listed pane row.
// 4. The head height spelled by hand (`h-(--header-height)`, `h-panel-header`,
//    ...) outside PaneRow and the listed exceptions.
// The real-layout check (seams measured side by side in a browser) is the
// visual spec packages/visual-testing/tests/paneRowSeams.spec.ts.

const SRC = path.resolve(__dirname, "../src");

type Row =
  | { file: string; draws: "PanelHeader" | "PaneRow" }
  | { file: string; delegates: readonly string[] };

/** Every pane row component: where it is and how it draws its row. */
const PANE_ROWS: Record<string, Row> = {
  // Workspace tab tool rows.
  ArtifactTabToolRow: { file: "apps/artifacts/ArtifactTabToolRow.tsx", draws: "PanelHeader" },
  TaskTabToolRow: { file: "components/task/TaskConversationDialog.tsx", delegates: ["TaskConversationLoadingBar", "TaskConversationBar"] },
  TaskConversationLoadingBar: { file: "components/task/TaskConversationDialog.tsx", draws: "PanelHeader" },
  TaskConversationBar: { file: "components/task/TaskConversationDialog.tsx", draws: "PanelHeader" },
  FileTabActions: { file: "components/message/fileTab/FileTabActions.tsx", draws: "PanelHeader" },
  PageTabToolRow: { file: "features/webPreview/PageTabParts.tsx", delegates: ["PageBrowserToolRow", "PageNativeToolRow", "PageFrameToolRow"] },
  PageBrowserToolRow: { file: "features/webPreview/PageTabParts.tsx", delegates: ["BrowserToolRow"] },
  PageNativeToolRow: { file: "features/webPreview/PageTabParts.tsx", delegates: ["DesktopWebPreviewAddressBar"] },
  PageFrameToolRow: { file: "features/webPreview/PageTabParts.tsx", draws: "PanelHeader" },
  BrowserToolRow: { file: "features/webPreview/BrowserToolRow.tsx", delegates: ["BrowserAddressBar", "BrowserFindBar"] },
  BrowserAddressBar: { file: "features/webPreview/BrowserAddressBar.tsx", draws: "PaneRow" },
  BrowserFindBar: { file: "features/webPreview/BrowserFindBar.tsx", draws: "PaneRow" },
  DesktopWebPreviewAddressBar: { file: "features/webPreview/DesktopWebPreviewHead.tsx", draws: "PaneRow" },
  // A conversation's strips, under its header (ChatPanel).
  ChannelAnnouncementStrip: { file: "components/channel/ChannelAnnouncementStrip.tsx", draws: "PaneRow" },
  ChannelAnnouncementStripPlaceholder: { file: "components/channel/ChannelAnnouncementStrip.tsx", draws: "PaneRow" },
  ChannelConversionStrip: { file: "components/channel/ChannelConversionStrip.tsx", delegates: ["ChannelConversionStatus"] },
  ChannelConversionStatus: { file: "components/channel/ChannelConversionStrip.tsx", draws: "PaneRow" },
  // A list beside the conversation it opens (desktop col 2, MASTER_LISTS).
  ActivityFilterRow: { file: "features/thread/ActivityFilterRow.tsx", draws: "PaneRow" },
};

/**
 * Lists that sit beside a conversation on a desktop (col 2, the conversation
 * opened from them beside it), and the row under their head, a listed pane row
 * (#triage:#781: Activity's filter row was raft-ui's list-toolbar height, 44px
 * beside a short window's 40px head). Not here, on purpose:
 * - Search's filter row: raft-ui's SearchShellFilters, its height raft-ui's
 *   (padding on `--header-height`); its head SearchPageHeader is listed in
 *   HEAD_HEIGHT_BY_HAND.
 * - The Tasks page's toolbar: a FitToolbar that wraps to a second line by
 *   design, so not one fixed row; packages/visual-testing/tests/toolbarRowAlignment.spec.ts measures it.
 * - Saved, Drafts: one PanelHeader, no row under it.
 */
const MASTER_LISTS: Record<string, readonly string[]> = {
  "features/thread/ThreadsInbox.tsx": ["ActivityFilterRow"],
};

/**
 * Each tab module with a ToolRow (`ToolRow: X` in its module) and the row component it shows. A module whose
 * tab has no ToolRow (thread, panel, New tab) shows its own PanelHeader as its body's first row.
 */
const TOOL_ROW_MODULES: Record<string, { slot: string; row: string }> = {
  "apps/artifacts/artifactTabModule.ts": { slot: "ArtifactTabToolRowSlot", row: "ArtifactTabToolRow" },
  "components/task/taskTab/taskTabModule.tsx": { slot: "TaskTabToolRowSlot", row: "TaskTabToolRow" },
  "components/message/fileTab/fileTabModule.tsx": { slot: "FileTabToolRow", row: "FileTabActions" },
  "features/webPreview/pageTabModule.tsx": { slot: "PageTabToolRow", row: "PageTabToolRow" },
};

/**
 * Heights inside a row's component that aren't the row's: by component, the class and why. Fill (`h-full`) and
 * `min-h-0` are always fine.
 */
const INNER_HEIGHTS: Record<string, readonly [string, string][]> = {
  ActivityFilterRow: [["md:pointer-fine:h-(--bar-button-size)", "Mark all read: a 28px bar button with a mouse, as a head's actions"]],
};

/** Files that spell the head height by hand, and why that's not a pane row's (rule 4). */
const HEAD_HEIGHT_BY_HAND: Record<string, string> = {
  "components/layout/PaneRow.tsx": "the primitive itself",
  "components/task/ChannelSideArea.tsx": "the side area's Tasks/Files switch: a phone's 48px row that is the head height with a mouse (to move onto PaneRow)",
  "components/brand/AuthBrandShell.tsx": "the signed-out pages' top bar, not a pane",
  "components/topbar/StandInTitleBar.tsx": "reads AuthBrandShell's bar class to replace its height (a desktop title bar)",
  "components/message/ForwardComposerDesktop.tsx": "a dialog's head, not a pane",
  "components/agent/AgentActivityLog.tsx": "a page toolbar inside an agent's page body, not under a pane head",
  "components/agent/AgentWorkspace.tsx": "an agent page's sub-bar inside its body, not a pane row",
  "components/auth/AccountIdentitySetupPage.tsx": "a full-page setup head, not a pane",
  "features/search/SearchPageHeader.tsx": "the search page's own head, alone in its column",
  "boot/bootSkeletons.tsx": "the boot skeleton's stand-in head, before raft-ui loads",
  "components/message/attachmentPreviewChrome.tsx": "a phone's comments sheet folded to its own PanelHeader: the sheet's height, not a pane row",
};

const HEIGHT_CLASS = /(?<![\w-])(?:!?[\w@/[\]()=&*,:.-]+:)*!?(?:min-|max-)?h-(?:\d[\w.]*|\[[^\]\s]*\]|\([^)\s]*\)|panel-header|list-toolbar)(?![\w-])/g;
const HEAD_HEIGHT_BY_HAND_CLASS = /(?<![\w-])(?:!?[\w@/[\]()=&*,:.-]+:)*!?(?:min-)?h-(?:\(--(?:shell-)?header-height[^\s"'`]*|\[var\(--(?:shell-)?header-height\)[^\s"'`]*|panel-header)(?![\w-])/g;

function read(rel: string): string {
  return readFileSync(path.join(SRC, rel), "utf8");
}

/** The source of a top-level `function Name(` (exported or not), up to the next top-level declaration. */
function componentBody(source: string, name: string): string | null {
  const start = source.search(new RegExp(`^(?:export )?(?:default )?function ${name}\\b`, "m"));
  if (start < 0) return null;
  const rest = source.slice(start + 1);
  const end = rest.search(/^(?:export |function |const |let |type |interface |\/\*\*)/m);
  return end < 0 ? source.slice(start) : source.slice(start, start + 1 + end);
}

/** Source without its comments (block, line and JSX), so a tag or a class named in a comment doesn't count. */
function withoutComments(source: string): string {
  return source.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** The text of each module-level `const NAME = ...;` that `body` mentions by name. */
function classConstantsUsed(source: string, body: string): string[] {
  const out: string[] = [];
  for (const match of withoutComments(source).matchAll(/^(?:export )?const ([A-Z][A-Z0-9_]*)\b[^;]*;/gm)) {
    if (new RegExp(`\\b${match[1]}\\b`).test(body)) out.push(match[0]);
  }
  return out;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(full) && !isTestPath(`src/${path.relative(SRC, full).split(path.sep).join("/")}`)) out.push(full);
  }
  return out;
}

test("every pane row draws its row with PanelHeader or PaneRow and sets no height of its own", () => {
  const offenders: string[] = [];
  for (const [name, row] of Object.entries(PANE_ROWS)) {
    const source = read(row.file);
    const found = componentBody(source, name);
    if (found === null) {
      offenders.push(`${row.file}: no function ${name} (moved or renamed? update PANE_ROWS)`);
      continue;
    }
    const body = withoutComments(found);
    if ("delegates" in row) {
      for (const target of row.delegates) {
        if (!new RegExp(`<${target}\\b`).test(body)) offenders.push(`${name} (${row.file}) no longer renders <${target}>: update PANE_ROWS`);
        if (!PANE_ROWS[target]) offenders.push(`${name} hands its row to ${target}, which isn't in PANE_ROWS`);
      }
    } else {
      const tag = row.draws === "PanelHeader" ? /<PanelHead(?:er)?\b/ : /<PaneRow\b/;
      if (!tag.test(body)) offenders.push(`${name} (${row.file}) doesn't draw its row with <${row.draws}>`);
    }
    const allowed = new Map(INNER_HEIGHTS[name] ?? []);
    // The body and the module's class constants it uses (a row's classes are often a `const X_CLASS = "..."`).
    for (const match of [body, ...classConstantsUsed(source, body)].join("\n").matchAll(HEIGHT_CLASS)) {
      const cls = match[0];
      if (/(?:^|:)!?min-h-0$/.test(cls) || allowed.has(cls)) continue;
      offenders.push(`${name} (${row.file}) sets its own height: ${cls}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "a pane's row takes its height from PanelHeader or PaneRow (components/layout/PaneRow.tsx), so its seam joins the pane beside it; a height inside it that isn't the row's goes in INNER_HEIGHTS with why",
  );
});

test("every tab module with a ToolRow is listed, so its row is checked", () => {
  const found = new Map<string, string>();
  for (const file of walk(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join("/");
    for (const match of readFileSync(file, "utf8").matchAll(/^\s+ToolRow:\s*(\w+)/gm)) found.set(rel, match[1]);
  }
  assert.deepEqual(
    [...found.keys()].filter((rel) => !TOOL_ROW_MODULES[rel]).map((rel) => `${rel} (ToolRow: ${found.get(rel)})`),
    [],
    "a new tab module with a ToolRow: add it to TOOL_ROW_MODULES and its row components to PANE_ROWS",
  );
  for (const [rel, { slot, row }] of Object.entries(TOOL_ROW_MODULES)) {
    assert.equal(found.get(rel), slot, `${rel}: its ToolRow is no longer ${slot}: update TOOL_ROW_MODULES`);
    assert.ok(PANE_ROWS[row], `${rel}: its row ${row} isn't in PANE_ROWS`);
  }
});

test("what sits between a conversation's header and its timeline is a listed pane row", () => {
  const source = read("features/channel/ChatPanel.tsx");
  const start = source.indexOf("ref={conversationColumnRef}");
  const end = source.indexOf('data-testid="message-content-surface"', start);
  assert.ok(start >= 0 && end > start, "ChatPanel's conversation column moved: update this test");
  const region = source.slice(start, end);
  const tags = [...new Set([...region.matchAll(/<([A-Z]\w*)\b/g)].map((match) => match[1]))];
  assert.ok(tags.includes("ChannelAnnouncementStrip"), "the announcement strip is no longer in ChatPanel's top regions: update this test");
  assert.deepEqual(
    tags.filter((tag) => !PANE_ROWS[tag]),
    [],
    "a new strip under a conversation's header: draw it with PaneRow (phone=\"line\" for one line on a phone) and list it in PANE_ROWS",
  );
});

test("a list beside a conversation draws the row under its head as a listed pane row", () => {
  for (const [file, rows] of Object.entries(MASTER_LISTS)) {
    const source = withoutComments(read(file));
    for (const row of rows) {
      assert.ok(new RegExp(`<${row}\\b`).test(source), `${file} no longer renders <${row}>: update MASTER_LISTS`);
      assert.ok(PANE_ROWS[row], `${file}: its row ${row} isn't in PANE_ROWS`);
    }
  }
});

test("the head height is spelled by hand only in PaneRow and the listed non-pane heads", () => {
  const offenders: string[] = [];
  const seen = new Set<string>();
  for (const file of walk(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join("/");
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(HEAD_HEIGHT_BY_HAND_CLASS)) {
      const lineStart = source.lastIndexOf("\n", match.index) + 1;
      if (/^\s*(?:\/\/|\*|\/\*)/.test(source.slice(lineStart, match.index))) continue; // a comment naming it
      seen.add(rel);
      if (HEAD_HEIGHT_BY_HAND[rel]) continue;
      offenders.push(`${rel}:${source.slice(0, match.index).split("\n").length} ${match[0]}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "a pane's row takes the head height from PanelHeader or PaneRow (components/layout/PaneRow.tsx), not by hand; a head that isn't a pane's goes in HEAD_HEIGHT_BY_HAND with why",
  );
  for (const rel of Object.keys(HEAD_HEIGHT_BY_HAND)) {
    assert.ok(seen.has(rel), `${rel} no longer spells the head height: drop it from HEAD_HEIGHT_BY_HAND`);
  }
});
