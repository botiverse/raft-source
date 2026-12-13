import { StrictMode, useSyncExternalStore } from "react";
import ReactDOM from "react-dom/client";
import { Bookmark, FileText } from "lucide-react";
import { MessageItem, MessageItemContent, MessageItemToolbar, MessageItemToolbarButton, ScrollArea } from "@botiverse/raft-ui";

import { WorkspaceShell } from "../../src/workspace/shell/WorkspaceShell";
import { dropTargetAt, useShellDrag } from "../../src/workspace/shell/shellDropTarget";
import { frontWorkspaceTab, moveWorkspaceTab, placeOf, setWorkspaceAnchor, splitWorkspaceTab, toggleWorkspacePaneMaximized, useWorkspaceTabsStore } from "../../src/workspace/shell/tabsStore";
import { openObject, openObjectInShell } from "../../src/workspace/openObject";
import api from "../../src/api/client";
import { useChannelStore } from "../../src/store/channelStore";
import { useMessageStore } from "../../src/store/messageStore";
import { useTaskStore } from "../../src/store/taskStore";
import { useObjectDragSource } from "../../src/workspace/objectDragSource";
import { planRow, unitWidths, withWorkspaceShellColumns } from "../../src/components/layout/rowPlan";
import { useRowPlanStore } from "../../src/components/layout/rowPlanStore";
import { registerTabModule, tabKeyOf } from "../../src/workspace/tabModule";
import type { TabContentProps, TabKey } from "../../src/workspace/tabModule";
import type { TabId } from "../../src/workspace/tabId";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAuthStore } from "../../src/store/authStore";
import { setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../../src/store/serverFeatureFlags";
import { useServerStore } from "../../src/store/serverStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// The workspace tabs shell's panes (#proj-workspace:#479, PR 2), drawn with the real shell (WorkspaceShell: its
// columns, PaneGrid, panes, tab bars, menus and drag hint) beside a stand-in conversation, with stand-in documents
// as tabs, for local screenshots: ?mode=light|dark&state=split-right|split-down|drag-edge|drag-middle|maximized|menu.
// The route is a channel's (the shell's anchor); tabs are kept per person and server in localStorage, cleared here.
// state=scroll: a tall document scrolled down before each of split down, maximize, restore and its pane closed by
// moving its tab out; its scroller's scrollTop before and after each, and a background tab's and the other column's
// after all of them, go in `data-scroll-log` on <html> (JSON).
// state=scroll-end: a document scrolled to its end goes behind another tab, rows are added to it, and it comes back
// (also with its pane laid out anew by a split down while it is behind); its offsets at each scroll event and in the
// first frame go in `data-scroll-log`.
// PR 4, squeezed panes (tabs-and-panes.md, Squeezed panes keep their titles), with a stand-in rail and sidebar (309px)
// left of the row and the row laid out by the real plan (rowPlan `planRow`, as rowLayout lays it out; the shell's
// columns at its plan's widths), three columns open (the second, Q3 review; the third, Design brief and Pricing
// notes): state=giving-way (the columns give way, as at 1100px), merged (the third merged into the second, as at
// 900px), merged-chosen (a merged tab chosen there), folded (the first column split down in a short window: the
// pane used longest ago folds), merged-drag (merged as at 900px, Pricing notes chosen, Roadmap held over its left
// half: the line there; where it would land goes in `data-drop-log`). state=merged-chosen also logs Pricing
// notes' scrollTop before the merge and after the column came back (`data-scroll-log`).
// #486, an object dragged from a message: state=drag-message-edge|drag-message-middle, the conversation's message
// with an Artifact (Roadmap, not open yet) held over a pane's edge or its middle (the same shade a tab gets).
// state=drag-message-live: the same message as a message row (raft-ui MessageItem, with its hover toolbar) whose
// Roadmap link is a registered drag source, for a job to drag with the real mouse (nothing is held when it is ready).
// state=merged-folded: the squeezed fixture with the third column split down (Design brief over Pricing notes, the
// latter used last) in a short window, so Design brief's pane folds; each document has a stand-in composer (an
// input) for a job to type a draft in, narrow the window, choose a merged tab and widen again.
// #487, PR 5: the real file, thread and panel modules beside the conversation, their data stand-ins served by a fake
// API adapter: state=file-tab (a Markdown file, from a message), thread-tab (a thread kept as a tab), panel-tab (the
// channel's Tasks), each in front of a pane that also holds Launch plan.
// QA A11/F2 (#proj-workspace:#493): state=thread-tab-long (a thread tab, 35 replies) and task-tab-long (task #10's tab,
// its conversation 35 replies), for a browser test to scroll, switch channel or tab and back (`workspacePanesFixture`
// on window), and read where it landed (packages/visual-testing/tests/workspaceTabScroll.spec.ts).
// QA F1 (#proj-workspace:#493): state=file-tab-again (the Markdown file) and file-tab-html-again (an HTML file, in its
// hosted frame), each opened again from the message once it shows: its frame's located cue, for a shot within 1.2s.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const state = params.get("state") ?? "split-right";
const SERVER = { id: "fixture-server", name: "Acme", slug: "acme", avatarUrl: null, role: "member" };
const MESSAGE_DRAG_STATES = new Set(["drag-message-edge", "drag-message-middle"]);
const LIVE_MESSAGE_STATE = "drag-message-live";
const SQUEEZED_STATES = new Set(["giving-way", "merged", "merged-chosen", "merged-drag", "folded", "merged-folded"]);
const squeezedState = SQUEEZED_STATES.has(state);
const PR5_STATES = new Set(["file-tab", "thread-tab", "panel-tab", "file-tab-again", "file-tab-html-again", "thread-tab-long", "task-tab-long"]);
const pr5State = PR5_STATES.has(state);
const DOCS: Record<string, string> = {
  ...(squeezedState ? { roadmap: "Roadmap" } : {}),
  "launch-plan": "Launch plan",
  "pricing-notes": "Pricing notes",
  "q3-review": "Q3 review",
  "design-brief": "Design brief",
};

localStorage.clear();
window.history.replaceState(null, "", `/s/${SERVER.slug}/channel/general${window.location.search}`);
useServerStore.setState({ current: SERVER, servers: [SERVER] } as never);
useAuthStore.setState({ user: { id: "fixture-user", name: "Kirby" } } as never);
setServerFeatureFlagForTests(SERVER.id, WORKSPACE_TABS_FLAG_KEY, true);

/** state=scroll: how far its document is scrolled down before the panes change, in px. */
const SCROLLED = 1500;

/** state=scroll-end: rows added to a document after it was first drawn (replies that came while it was behind). */
const addedRows: Record<string, number> = {};
const addedRowsListeners = new Set<() => void>();
const subscribeAddedRows = (listener: () => void) => {
  addedRowsListeners.add(listener);
  return () => addedRowsListeners.delete(listener);
};
function addRows(id: string, count: number) {
  addedRows[id] = (addedRows[id] ?? 0) + count;
  for (const listener of addedRowsListeners) listener();
}

function DocContent({ tab }: TabContentProps<"artifact">) {
  const title = DOCS[tab.ref.artifactId] ?? tab.ref.artifactId;
  const added = useSyncExternalStore(subscribeAddedRows, () => addedRows[tab.ref.artifactId] ?? 0);
  if (state === "scroll" || state === "scroll-end" || state === "merged-chosen") {
    return (
      <ScrollArea className="min-h-0 flex-1" contentClassName="flex flex-col gap-3 p-6" data-doc-scroller="">
        <h1 className="text-title3 font-semibold text-foreground">{title}</h1>
        {Array.from({ length: 80 + added }, (_, index) => (
          <p key={index} className="text-body text-foreground">
            {index + 1}. The plan covers what ships first, who owns each part, and how we will know it worked.
          </p>
        ))}
      </ScrollArea>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-6">
      <h1 className="text-title3 font-semibold text-foreground">{title}</h1>
      {[0, 1, 2].map((index) => (
        <p key={index} className="text-body text-foreground">
          The plan covers what ships first, who owns each part, and how we will know it worked. Each section below
          lists its open questions and the people to ask.
        </p>
      ))}
      {state === "merged-folded" ? (
        <input aria-label={`Draft in ${title}`} className="mt-auto rounded border border-line-seam px-2 py-1 text-body" data-doc-composer="" />
      ) : null}
    </div>
  );
}

/** state=drag-message-live: a message row with its hover toolbar, its Roadmap link a drag source (as an Artifact link). */
function LiveMessage() {
  const dragSource = useObjectDragSource({ ref: { kind: "artifact", artifactId: "roadmap" }, title: "Roadmap" });
  return (
    <MessageItem id="message-fixture" data-message-id="fixture-message" className="mt-6">
      <MessageItemContent>
        <div className="text-body text-foreground">
          Kirby: the plan is in{" "}
          <a ref={dragSource} href="#roadmap" className="underline" data-testid="message-object">Roadmap</a>, with the dates.
        </div>
      </MessageItemContent>
      <MessageItemToolbar data-message-affordance="toolbar">
        <MessageItemToolbarButton aria-label="Reply in thread" data-message-affordance="thread"><FileText size={16} /></MessageItemToolbarButton>
        <MessageItemToolbarButton aria-label="Save message" data-message-affordance="bookmark"><Bookmark size={16} /></MessageItemToolbarButton>
      </MessageItemToolbar>
    </MessageItem>
  );
}

const NOTES_MD = [
  "# Launch notes",
  "",
  "What ships on Monday, who owns each part, and how we will know it worked.",
  "",
  "## Owners",
  "",
  "- Web: Kirby",
  "- Server: Tenny",
  "- Docs: Noel",
  "",
  "## Open questions",
  "",
  "1. Do we keep the old link working for a week?",
  "2. Who answers the first support tickets?",
].join("\n");
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 30, 9, minutes)).toISOString();
const REPLIES = [
  { id: "r-1", channelId: "th-1", senderType: "agent", senderId: "agent-1", senderName: "noel", senderDisplayName: "Noel", content: "I can take the docs. The draft is in the file above.", createdAt: at(5), seq: 2 },
  { id: "r-2", channelId: "th-1", senderType: "user", senderId: "fixture-user", senderName: "kirby", senderDisplayName: "Kirby", content: "Thanks. Tenny, can the server part land by Friday?", createdAt: at(7), seq: 3 },
  { id: "r-3", channelId: "th-1", senderType: "agent", senderId: "agent-2", senderName: "tenny", senderDisplayName: "Tenny", content: "Yes, behind the flag. I will post the PR here.", createdAt: at(9), seq: 4 },
];

const LONG_REPLIES = Array.from({ length: 35 }, (_, i) => ({ id: `lr-${i + 1}`, channelId: "th-1", senderType: "user", senderId: "fixture-user", senderName: "kirby", senderDisplayName: "Kirby", content: `Reply ${i + 1}: the plan covers what ships first, who owns each part, and how we will know it worked.`, createdAt: at(10 + i), seq: i + 2 }));

/** PR 5's data: the stores the modules read, and a fake API for what they ask. */
function seedPr5() {
  useChannelStore.setState({ channels: [{ id: "ch-1", name: "general", type: "channel", joined: true }] } as never);
  useMessageStore.setState((s) => ({
    channelMessages: { ...s.channelMessages, "ch-1": [
      { id: "m-1", channelId: "ch-1", senderType: "user", senderId: "fixture-user", senderName: "kirby", senderDisplayName: "Kirby", content: "Launch plan for Monday: who takes what?", createdAt: at(0), seq: 1, threadId: "th-1" },
      ...(state === "task-tab-long" ? [{ id: "tm-10", channelId: "ch-1", senderType: "user", senderId: "fixture-user", senderName: "kirby", senderDisplayName: "Kirby", content: "Write the launch post", createdAt: at(1), seq: 2, threadId: "tc-10", taskNumber: 10, taskStatus: "in_progress" }] : []),
    ] },
  }) as never);
  const task = (n: number, title: string, status: string) => ({ id: `t-${n}`, messageId: `tm-${n}`, channelId: "ch-1", channelName: "general", channelType: "channel", taskNumber: n, title, status, createdAt: at(n), updatedAt: at(n), createdById: "fixture-user", createdByType: "user", claimedById: null, claimedByType: null });
  useTaskStore.setState({
    tasksByChannelId: { "ch-1": [task(1, "Write the launch post", "in_progress"), task(2, "Check the old links", "todo"), task(3, "Answer the first tickets", "todo"), task(4, "Pick the launch date", "done"), ...(state === "task-tab-long" ? [{ ...task(10, "Write the launch post", "in_progress"), conversationChannelId: "tc-10" }] : [])] },
    loadedByChannelId: { "ch-1": true },
  } as never);
  api.defaults.adapter = async (config) => {
    const url = config.url ?? "";
    let data: unknown = {};
    if (url.includes("/attachments/f-1/preview")) data = { status: "ok", truncated: false, data: { kind: "markdown", markdown: NOTES_MD, previewByteLength: NOTES_MD.length, sourceByteLength: NOTES_MD.length } };
    else if (url.includes("/messages/channel/tc-10")) data = { messages: LONG_REPLIES.map((reply) => ({ ...reply, id: `t${reply.id}`, channelId: "tc-10" })), hasMore: false };
    else if (url.includes("/messages/channel/th-1")) data = { messages: state === "thread-tab-long" ? LONG_REPLIES : REPLIES, hasMore: false };
    else if (url.includes("/attachments/f-1/comments") || url.includes("/attachments/f-2/comments")) data = { comments: [], threadChannelId: null, viewer: null };
    else if (url.includes("/attachments/f-2/html-preview-url")) data = { url: `${window.location.origin}/visual-testing/workspace-panes/launch-page.html` };
    else if (url.includes("/channels/threads/followers")) data = { threads: [] };
    else if (url.includes("/tasks")) data = { tasks: [] };
    return { data, status: 200, statusText: "OK", headers: {}, config };
  };
}

const render = () => {
  // After the shell's chunk registered the real modules: the stand-in documents replace the Artifact module.
  registerTabModule("artifact", {
    key: (ref) => ref.artifactId,
    useLabel: (tab) => ({ source: "object", icon: <FileText />, title: DOCS[tab.ref.artifactId] ?? tab.ref.artifactId }),
    useAvailability: () => ({ state: "ready" }),
    Content: DocContent,
  });
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <VisualTestingRoot mode={mode}>
        <div className="flex h-screen bg-layer-canvas">
          {squeezedState ? <div className="w-[309px] shrink-0 border-r border-line-seam bg-layer-sidebar" data-stand-in-sidebar="" /> : null}
          <div className="thread-layout-container relative flex h-screen min-w-0 flex-1 bg-layer-canvas" data-testid="thread-layout-container">
            <div className="thread-main-column flex min-w-0 flex-1 flex-col gap-2 overflow-hidden p-6" data-main-column="">
              <div className="text-headline font-semibold text-foreground"># general</div>
              <div className="text-body text-foreground">The conversation, beside its tabs.</div>
              {MESSAGE_DRAG_STATES.has(state) ? (
                <div className="text-body text-foreground" data-message-id="fixture-message">
                  Kirby: the plan is in <a href="#roadmap" className="underline" data-testid="message-object">Roadmap</a>.
                </div>
              ) : null}
              {state === LIVE_MESSAGE_STATE ? <LiveMessage /> : null}
            </div>
            <WorkspaceShell />
          </div>
        </div>
      </VisualTestingRoot>
    </StrictMode>,
  );
  if (pr5State) seedPr5();
  setTimeout(setUp, 300);
};

const tabOf = (id: string): TabId => Object.values(useWorkspaceTabsStore.getState().tabs).find((tab) => tab.ref.kind === "artifact" && tab.ref.artifactId === id)!.tabId;
const paneOf = (id: string) => placeOf(useWorkspaceTabsStore.getState(), tabOf(id))!.pane.id;
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

/**
 * The row as rowLayout lays it out (rowPlan): the plan from the row's width and the shell's columns at their saved
 * widths, published for the shell, each column at its width (`--row-width`), a column not shown out of the row.
 */
function layRow() {
  const row = document.querySelector<HTMLElement>(".thread-layout-container")!;
  const shell = useRowPlanStore.getState().workspaceShellColumns;
  const plan = planRow({
    available: row.getBoundingClientRect().width,
    conversation: { saved: 400, contentMin: 360 },
    thread: null,
    columns: withWorkspaceShellColumns([], shell, 320),
    expanded: useRowPlanStore.getState().expanded,
    expandFold: false,
    wasFolded: false,
  });
  if (JSON.stringify(plan) !== JSON.stringify(useRowPlanStore.getState().plan)) useRowPlanStore.setState({ plan });
  row.setAttribute("data-row-plan", "");
  const widths = unitWidths(plan, (group) => plan.groups[group]![0]!);
  plan.units.forEach((unit, index) => {
    const element = row.querySelector<HTMLElement>(`[data-row-column="${unit.key}"]`);
    if (!element) return;
    if (widths[index]! > 0) {
      element.style.setProperty("--row-width", `${widths[index]}px`);
      element.setAttribute("data-row-width", "");
      element.removeAttribute("data-row-tab-hidden");
    } else {
      element.removeAttribute("data-row-width");
      element.setAttribute("data-row-tab-hidden", "");
    }
  });
}

async function setUpSqueezed() {
  for (const id of Object.keys(DOCS)) openObject({ kind: "artifact", artifactId: id }, { from: "conversation" });
  await settle();
  splitWorkspaceTab(tabOf("design-brief"), "right");
  await settle();
  splitWorkspaceTab(tabOf("q3-review"), "right");
  await settle();
  moveWorkspaceTab(tabOf("pricing-notes"), { into: paneOf("design-brief") });
  await settle();
  useRowPlanStore.subscribe((now, before) => {
    if (now.workspaceShellColumns !== before.workspaceShellColumns) requestAnimationFrame(layRow);
  });
  window.addEventListener("resize", () => requestAnimationFrame(layRow));
  layRow();
  await settle();
  if (state === "folded") {
    splitWorkspaceTab(tabOf("roadmap"), "down");
    await settle();
    layRow();
  }
  if (state === "merged-folded") {
    splitWorkspaceTab(tabOf("pricing-notes"), "down");
    await settle();
    layRow();
  }
  if (state === "merged-chosen") {
    const scroller = () => document.querySelector<HTMLElement>(`[data-workspace-tab-body="${tabOf("pricing-notes")}"] [data-doc-scroller]`)!;
    scroller().scrollTop = 900;
    await settle();
    const before = Math.round(scroller().scrollTop);
    // Merged by a narrower row (the job resizes the window from 1100px to 900px), the merged Pricing notes chosen.
    document.documentElement.setAttribute("data-wants-narrow", "");
    await new Promise<void>((resolve) => {
      const check = () => (window.innerWidth <= 900 ? resolve() : setTimeout(check, 50));
      check();
    });
    await settle();
    layRow();
    await settle();
    const merged = document.querySelector<HTMLElement>(`[data-slot="tab"][data-tab-value="${tabOf("pricing-notes")}"] [role="tab"]`);
    merged?.click();
    await settle();
    const chosen = Math.round(scroller().scrollTop);
    document.documentElement.setAttribute("data-scroll-log", JSON.stringify({ before, chosen }));
  }
  if (state === "merged-drag") {
    // Pricing notes chosen first, so it is in the bar (at 900px the merged tabs otherwise wait in All tabs).
    document.querySelector<HTMLElement>(`[data-slot="tab"][data-tab-value="${tabOf("pricing-notes")}"] [role="tab"]`)?.click();
    await settle();
    const dragged = tabOf("roadmap");
    const box = document.querySelector(`[data-slot="tab"][data-tab-value="${tabOf("pricing-notes")}"]`)!.getBoundingClientRect();
    const target = dropTargetAt(useWorkspaceTabsStore.getState(), dragged, box.left + 6, box.top + box.height / 2);
    useShellDrag.setState({ tabId: dragged, target });
    const panes: Record<string, string> = { [paneOf("q3-review")]: "Q3 review's pane", [paneOf("design-brief")]: "Design brief's pane", [paneOf("launch-plan")]: "Roadmap's pane" };
    const drop = target?.drop;
    document.documentElement.setAttribute("data-drop-log", JSON.stringify({ kind: target?.kind ?? null, into: drop && "into" in drop ? panes[drop.into] ?? drop.into : null, index: drop && "index" in drop ? drop.index : null }));
  }
}

const HOST_MESSAGE = { id: "m-1", channelId: "ch-1", senderId: "fixture-user", senderType: "user" } as const;
const NOTES_FILE = { kind: "file", fileId: "f-1", file: { filename: "launch-notes.md", mimeType: "text/markdown", sizeBytes: 1200 }, hostMessage: HOST_MESSAGE } as const;
const PAGE_FILE = { kind: "file", fileId: "f-2", file: { filename: "launch-page.html", mimeType: "text/html", sizeBytes: 420 }, hostMessage: HOST_MESSAGE } as const;

async function setUpPr5() {
  openObject({ kind: "artifact", artifactId: "launch-plan" }, { from: "conversation" });
  await settle();
  if (state === "file-tab" || state === "file-tab-again") {
    openObjectInShell(NOTES_FILE, { from: "conversation" });
  }
  if (state === "file-tab-html-again") {
    openObjectInShell(PAGE_FILE, { from: "conversation" });
  }
  if (state === "thread-tab" || state === "thread-tab-long") {
    openObjectInShell({ kind: "thread", parentMessageId: "m-1", channelId: "ch-1", threadChannelId: "th-1" }, { from: "conversation", asTab: true });
  }
  if (state === "task-tab-long") {
    openObjectInShell({ kind: "task", taskId: "t-10", channelId: "ch-1" }, { from: "conversation" });
  }
  if (state === "panel-tab") {
    openObjectInShell({ kind: "panel", panel: "tasks", channelId: "ch-1" }, { from: "conversation", toggle: true });
  }
  await settle();
  await settle();
  if (state === "file-tab-again" || state === "file-tab-html-again") {
    await new Promise((resolve) => setTimeout(resolve, 600));
    openObjectInShell(state === "file-tab-again" ? NOTES_FILE : PAGE_FILE, { from: "conversation" });
    await settle();
    document.documentElement.setAttribute("data-reopened", "");
  }
}

async function setUp() {
  try {
    if (pr5State) {
      await setUpPr5();
      await settle();
      document.documentElement.setAttribute("data-case-ready", "");
      return;
    }
    if (squeezedState) {
      await setUpSqueezed();
      await settle();
      document.documentElement.setAttribute("data-case-ready", "");
      return;
    }
    for (const id of Object.keys(DOCS)) openObject({ kind: "artifact", artifactId: id }, { from: "conversation" });
    await settle();
    splitWorkspaceTab(tabOf("design-brief"), "right");
    await settle();
    if (state === "split-down") splitWorkspaceTab(tabOf("q3-review"), "down");
    if (state === "scroll") await scrollSteps();
    if (state === "scroll-end") await scrollEndSteps();
    if (state === "maximized") {
      toggleWorkspacePaneMaximized(paneOf("launch-plan"));
      await settle();
      // The row's plan (rowLayout, rule 5) isn't here: lay it out as it would, the maximized pane's column taking the
      // row and the conversation down to 160px.
      const conversation = document.querySelector<HTMLElement>(".thread-main-column")!;
      conversation.style.flex = "0 0 160px";
      for (const column of document.querySelectorAll<HTMLElement>("[data-workspace-shell]:not([hidden])")) column.style.width = `${window.innerWidth - 160}px`;
    }
    if (state === "drag-edge" || state === "drag-middle") {
      const dragged = tabOf("pricing-notes");
      const target = state === "drag-edge" ? paneOf("launch-plan") : paneOf("design-brief");
      const box = document.querySelector(`[data-workspace-pane="${target}"]`)!.getBoundingClientRect();
      const x = state === "drag-edge" ? box.right - 20 : box.left + box.width / 2;
      useShellDrag.setState({ tabId: dragged, target: dropTargetAt(useWorkspaceTabsStore.getState(), dragged, x, box.top + box.height / 2) });
    }
    if (MESSAGE_DRAG_STATES.has(state)) {
      // What the pickup sets for an object from a message (shellDrag.tsx), with the hand over the pane.
      const ref = { kind: "artifact" as const, artifactId: "roadmap" };
      const target = state === "drag-message-edge" ? paneOf("launch-plan") : paneOf("design-brief");
      const box = document.querySelector(`[data-workspace-pane="${target}"]`)!.getBoundingClientRect();
      const x = state === "drag-message-edge" ? box.right - 20 : box.left + box.width / 2;
      useShellDrag.setState({
        tabId: null,
        object: { source: { ref, title: "Roadmap" }, key: tabKeyOf(ref) as TabKey },
        target: dropTargetAt(useWorkspaceTabsStore.getState(), { existing: null }, x, box.top + box.height / 2),
      });
    }
    await settle();
    document.documentElement.setAttribute("data-case-ready", "");
  } catch (error) {
    document.documentElement.setAttribute("data-case-error", String(error));
  }
}

/**
 * state=scroll: the Q3 review document scrolled down before each change of its pane (split down, maximize, restore,
 * its pane closed by moving the tab out into another), its scrollTop read in the first frame after the change (before
 * that frame's paint) and once settled. Pricing notes, scrolled and then behind Q3 review in the same pane (a
 * background tab), and Design brief, scrolled in the other column (hidden while Q3 review is maximized), are read after
 * all four.
 */
async function scrollSteps() {
  const scrollerOf = (id: string) => document.querySelector<HTMLElement>(`[data-workspace-tab-body="${tabOf(id)}"] [data-doc-scroller]`)!;
  const scroller = () => scrollerOf("q3-review");
  const first = scroller();
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  frontWorkspaceTab(tabOf("pricing-notes"));
  await settle();
  scrollerOf("pricing-notes").scrollTop = 700;
  scrollerOf("design-brief").scrollTop = 900;
  await settle();
  frontWorkspaceTab(tabOf("q3-review"));
  await settle();
  // Pricing notes after each step: 0 while it is out of sight (behind Q3 review, or in a cell the maximized pane hides).
  const background: Array<{ step: string; scrollTop: number }> = [];
  const log: Array<{ step: string; before: number; firstFrame: number; after: number; height: number; sameNode: boolean }> = [];
  const steps: Array<[string, () => void]> = [
    ["split-down", () => splitWorkspaceTab(tabOf("q3-review"), "down")],
    ["maximize", () => toggleWorkspacePaneMaximized(paneOf("q3-review"))],
    ["restore", () => toggleWorkspacePaneMaximized(paneOf("q3-review"))],
    ["pane-closed", () => moveWorkspaceTab(tabOf("q3-review"), { into: paneOf("launch-plan"), index: 0 })],
  ];
  for (const [step, change] of steps) {
    scroller().scrollTop = SCROLLED;
    await settle();
    const before = Math.round(scroller().scrollTop);
    change();
    await frame();
    const firstFrame = Math.round(scroller().scrollTop);
    await settle();
    const now = scroller();
    log.push({ step, before, firstFrame, after: Math.round(now.scrollTop), height: now.clientHeight, sameNode: now === first });
    background.push({ step, scrollTop: Math.round(scrollerOf("pricing-notes").scrollTop) });
  }
  const others = { designBrief: Math.round(scrollerOf("design-brief").scrollTop), pricingNotes: -1 };
  frontWorkspaceTab(tabOf("pricing-notes"));
  await settle();
  others.pricingNotes = Math.round(scrollerOf("pricing-notes").scrollTop);
  document.documentElement.setAttribute("data-scroll-log", JSON.stringify({ steps: log, background, others }));
}

/**
 * state=scroll-end: Q3 review scrolled to its end, then behind Pricing notes in the same pane, 12 rows added to it, and
 * brought back to the front: once as is, once with its pane laid out anew while it is behind (Launch plan split down).
 * Each case logs the end before and after the rows came, and the offsets the scroller had at each scroll event while it
 * came back and in the first frame after it did (before that frame's paint).
 */
async function scrollEndSteps() {
  const scroller = () => document.querySelector<HTMLElement>(`[data-workspace-tab-body="${tabOf("q3-review")}"] [data-doc-scroller]`)!;
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const read = (element: HTMLElement) => ({
    scrollTop: Math.round(element.scrollTop),
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    atEnd: Math.abs(element.scrollTop + element.clientHeight - element.scrollHeight) <= 1,
  });
  const cases: Array<[string, () => void]> = [
    ["behind", () => undefined],
    ["split-down-while-behind", () => splitWorkspaceTab(tabOf("launch-plan"), "down")],
  ];
  const log: unknown[] = [];
  for (const [name, whileBehind] of cases) {
    frontWorkspaceTab(tabOf("q3-review"));
    await settle();
    const element = scroller();
    element.scrollTop = element.scrollHeight;
    await settle();
    const atEndBefore = read(element);
    frontWorkspaceTab(tabOf("pricing-notes"));
    await settle();
    whileBehind();
    await settle();
    addRows("q3-review", 12);
    await settle();
    const events: Array<ReturnType<typeof read>> = [];
    const onScroll = (event: Event) => {
      if (event.target === element) events.push(read(element));
    };
    document.addEventListener("scroll", onScroll, true);
    frontWorkspaceTab(tabOf("q3-review"));
    await frame();
    const firstFrame = read(scroller());
    await settle();
    document.removeEventListener("scroll", onScroll, true);
    log.push({ case: name, atEndBefore, events, firstFrame, settled: read(scroller()), sameNode: scroller() === element });
  }
  document.documentElement.setAttribute("data-scroll-log", JSON.stringify(log));
}

/** state=thread-tab-long|task-tab-long: what a browser test does to the tab between reading its scroll and again. */
const workspacePanesFixture = {
  /** Another channel on screen (the shell's anchor: this one's panes unmount, its tabs' bodies wait detached). */
  switchChannelAway: () => setWorkspaceAnchor("channel:other"),
  switchChannelBack: () => setWorkspaceAnchor("channel:general"),
  /** Launch plan in front of the tab in its pane (the tab's body hidden), then the tab in front again. */
  frontOtherTab: () => frontWorkspaceTab(tabOf("launch-plan")),
  frontTabAgain: () => frontWorkspaceTab(Object.values(useWorkspaceTabsStore.getState().tabs).find((tab) => tab.ref.kind !== "artifact")!.tabId),
};
Object.assign(window, { workspacePanesFixture });

const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(render);
else render();
