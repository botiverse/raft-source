/**
 * The workspace tabs shell, PR 2 (#proj-workspace:#479; raft-design tabs-and-panes.md, Panes and columns, Two menus,
 * Maximize, Escape, Keyboard, Moving never reloads), drawn:
 * - Split right and Split down from the tab's menu add a column and stack a pane; the items a tab can't do are
 *   disabled in place;
 * - Maximize (⤢) hides the other panes, their tabs dimmed after a divider in its bar; Escape restores, as does the
 *   labelled Restore; choosing a dimmed tab restores and shows it;
 * - each tab's Provider mounts once across move, split and maximize, and its Content element stays the same;
 * - a tab's scroll offsets, which a browser drops when its body leaves the document as PaneGrid lays out anew, are
 *   back before paint after split down, maximize, restore and its pane closing (a stand-in scroller does the dropping);
 * - the keys: in the desktop app ⌘W closes the last-used pane's front tab and yields to an open lightbox (a modal
 *   layer); on the web the desktop-only keys do nothing; ⌘↩ maximizes on both, in a pane;
 * - the shortcuts panel lists the shell's keys only while it is mounted; flag off, nothing of PR 2 shows.
 *
 * Dragging is driven at the store's drop handler and dropTargetAt (workspaceShellPanes.test.ts): dnd-kit's pointer
 * and touch sensors need a layout jsdom doesn't have.
 */
import "./helpers/domSetup";
import "./helpers/installWindowResizeObserver";
import { createElement, useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/workspace/shell/moduleList", () => ({}));
// PR 5's real modules (thread, file, panel) with stand-in bodies: the thread panel, the channel's Tasks and Files,
// and the file preview's summary read.
const pr5 = vi.hoisted(() => ({
  threadPanelMounts: 0,
  threadPanelProps: [] as Array<Record<string, unknown>>,
  previews: new Map<string, unknown>(),
  downloads: [] as string[],
}));
vi.mock("../src/components/message/downloadAttachment", () => ({
  attachmentDownloadKey: (id: string) => `download:${id}`,
  downloadAttachmentById: (attachment: { id: string }) => {
    pr5.downloads.push(attachment.id);
    return Promise.resolve();
  },
  useAttachmentDownload: () => ({ downloading: false, progress: null, cancel: null }),
  useAttachmentSaved: () => null,
}));
vi.mock("../src/features/thread/DeferredThreadPanel", async () => {
  const { useEffect: useMountEffect } = await import("react");
  return {
    ThreadPanel: (props: Record<string, unknown>) => {
      pr5.threadPanelProps.push(props);
      useMountEffect(() => {
        pr5.threadPanelMounts += 1;
      }, []);
      return <input aria-label="Reply in thread" data-testid="thread-tab-composer" />;
    },
  };
});
vi.mock("../src/components/task/ChannelTasksPanel", () => ({ default: ({ channelId }: { channelId: string }) => <div data-testid="tasks-panel-body">{channelId}</div> }));
vi.mock("../src/components/message/ChannelFilesCard", () => ({ default: () => <div data-testid="files-panel-body" /> }));
vi.mock("../src/components/message/attachmentPreviewSummaryCache", () => ({
  fetchAttachmentPreviewSummary: (id: string) => Promise.resolve(pr5.previews.get(id) ?? null),
  fetchAttachmentPreviewCardSummary: () => Promise.resolve(null),
  resetAttachmentPreviewSummaryCache: () => {},
}));

import { openObject, openObjectInShell, registerLegacyOpener } from "../src/workspace/openObject";
import { registerThreadTabModule } from "../src/features/thread/threadTab/threadTabModule";
import { registerFileTabModule } from "../src/components/message/fileTab/fileTabModule";
import { registerPanelTabModule } from "../src/workspace/panelTab/panelTabModule";
import { useWorkspaceShellShown } from "../src/workspace/workspaceShellShown";
import { useThreadStore } from "../src/store/threadStore";
import { useChannelStore } from "../src/store/channelStore";
import { ThreadHeadTabMenu } from "../src/features/thread/ThreadHeadTabMenu";
import { useDocumentPreviewStore } from "../src/store/documentPreviewStore";
import type { OpenOptions, PaneObjectKind, PaneObjectRef } from "../src/workspace/openObject";
import { registerTabModule } from "../src/workspace/tabModule";
import type { TabContentProps, TabModule, TabProviderProps } from "../src/workspace/tabModule";
import type { TabId } from "../src/workspace/tabId";
import { WorkspaceShellEntry } from "../src/workspace/WorkspaceShellEntry";
import {
  frontWorkspaceTab,
  moveWorkspaceTab,
  placeOf,
  resetWorkspaceTabsForTests,
  splitWorkspaceTab,
  toggleWorkspacePaneMaximized,
  useWorkspaceTabsStore,
} from "../src/workspace/shell/tabsStore";
import { useWorkspaceTabKeysShown } from "../src/workspace/workspaceTabKeysShown";
import { useRowPlanStore } from "../src/components/layout/rowPlanStore";
import { pushShortcutLayer } from "../src/features/shortcuts/dispatcher";
import { visibleShortcutGroups } from "../src/features/keyboard-shortcuts/keyboardShortcutList";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";
import { stubDesktopWidth } from "./helpers/desktopWidth";

// The shell is the desktop layout's: a phone mounts none of it (WorkspaceShellEntry).
stubDesktopWidth();

const SERVER = "server-1";
const FROM_CONVERSATION: OpenOptions = { from: "conversation" };
const providerMounts = new Map<TabId, number>();

function FakeProvider({ tab, children }: TabProviderProps<PaneObjectKind>) {
  useEffect(() => {
    providerMounts.set(tab.tabId, (providerMounts.get(tab.tabId) ?? 0) + 1);
  }, [tab.tabId]);
  return <>{children}</>;
}

/**
 * A scroller that drops its offsets as a browser does when it leaves the document (jsdom keeps them): out of the
 * document it reads 0, and leaving resets it.
 */
class ScrollBox extends HTMLElement {
  disconnects = 0;
  #top = 0;
  get scrollTop() {
    return this.isConnected ? this.#top : 0;
  }
  set scrollTop(value: number) {
    this.#top = this.isConnected ? value : 0;
  }
  disconnectedCallback() {
    this.#top = 0;
    this.disconnects += 1;
  }
}
if (!customElements.get("scroll-box")) customElements.define("scroll-box", ScrollBox);

function FakeContent({ tab }: TabContentProps<PaneObjectKind>) {
  const id = tab.ref.kind === "artifact" ? tab.ref.artifactId : "x";
  return (
    <div data-testid={`content-${id}`} data-maximized={tab.maximized ? "" : undefined} data-visible={tab.visible ? "" : undefined}>
      {id}
      {createElement("scroll-box", { "data-testid": `scroller-${id}` })}
    </div>
  );
}

const artifactModule: TabModule<"artifact"> = {
  key: (ref) => ref.artifactId,
  useLabel: (tab) => ({ source: "object", icon: null, title: `Doc ${tab.ref.artifactId}` }),
  useAvailability: () => ({ state: "ready" }),
  Provider: FakeProvider as never,
  Content: FakeContent as never,
};

const cleanups: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  providerMounts.clear();
  resetWorkspaceTabsForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, name: "Acme", slug: "acme", avatarUrl: null, role: "member" }, servers: [] } as never);
  useAuthStore.setState({ user: { id: "u1" } } as never);
  cleanups.push(registerTabModule("artifact", artifactModule));
  cleanups.push(registerLegacyOpener("artifact", (() => true) as never));
});

afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()?.();
  delete (window as { raftDesktop?: unknown }).raftDesktop;
  resetWorkspaceTabsForTests();
  resetServerFeatureFlagsForTests();
  useRowPlanStore.setState(useRowPlanStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
});

function renderShell() {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
        <WorkspaceShellEntry />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

async function renderShellOn() {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  const view = renderShell();
  await waitFor(() => expect(useWorkspaceTabsStore.getState().anchor).toBe("channel:ch-1"));
  return view;
}

const artifact = (id: string): PaneObjectRef => ({ kind: "artifact", artifactId: id });

async function openDocs(...ids: string[]) {
  act(() => {
    for (const id of ids) openObject(artifact(id), FROM_CONVERSATION);
  });
  await screen.findByTestId(`content-${ids.at(-1)}`);
}

function tabIdOf(id: string): TabId {
  const tab = Object.values(useWorkspaceTabsStore.getState().tabs).find((each) => each.ref.kind === "artifact" && each.ref.artifactId === id);
  if (!tab) throw new Error(`no tab for ${id}`);
  return tab.tabId;
}

const paneIdOf = (id: string) => placeOf(useWorkspaceTabsStore.getState(), tabIdOf(id))!.pane.id;
const paneElement = (id: string) => document.querySelector<HTMLElement>(`[data-workspace-pane="${paneIdOf(id)}"]`)!;
const tabElement = (id: string) => document.getElementById(`workspace-tab-${tabIdOf(id)}`)!;
const columns = () => [...document.querySelectorAll<HTMLElement>("[data-workspace-shell]")];

async function openMenu(id: string) {
  act(() => {
    fireEvent.contextMenu(tabElement(id));
  });
  return screen.findByRole("menu");
}

it("Split right and Split down from the tab's menu add a column and stack a pane; what a tab can't do is disabled in place", async () => {
  await renderShellOn();
  await openDocs("a1", "a2", "a3");
  const menu = await openMenu("a3");
  act(() => {
    fireEvent.click(within(menu).getByTestId("workspace-tab-menu-move"));
  });
  const split = await screen.findByTestId("workspace-tab-menu-split-right");
  act(() => {
    fireEvent.click(split);
  });
  await waitFor(() => expect(columns()).toHaveLength(2));
  expect(paneIdOf("a3")).not.toBe(paneIdOf("a1"));
  expect(useRowPlanStore.getState().workspaceShellColumns.map((column) => column.key)).toEqual(["workspace-shell", "workspace-shell-2"]);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  // The new pane's one tab: Close pane, Split right and Split down disabled; Move to the left pane isn't (a column left of it).
  const lone = await openMenu("a3");
  expect(within(lone).getByTestId("workspace-tab-menu-close-pane").hasAttribute("data-disabled")).toBe(true);
  expect(within(lone).getByTestId("workspace-tab-menu-close-others").hasAttribute("data-disabled")).toBe(true);
  act(() => {
    fireEvent.click(within(lone).getByTestId("workspace-tab-menu-move"));
  });
  expect((await screen.findByTestId("workspace-tab-menu-split-right")).hasAttribute("data-disabled")).toBe(true);
  expect(screen.getByTestId("workspace-tab-menu-split-down").hasAttribute("data-disabled")).toBe(true);
  expect(screen.getByTestId("workspace-tab-menu-move-left").hasAttribute("data-disabled")).toBe(false);
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  });

  act(() => {
    splitWorkspaceTab(tabIdOf("a2"), "down");
  });
  await waitFor(() => expect(within(columns()[0]!).getAllByTestId("workspace-pane")).toHaveLength(2));
});

it("Maximize hides the other panes, their tabs dimmed after a divider; Escape restores; so do Restore and choosing a dimmed tab", async () => {
  await renderShellOn();
  await openDocs("a1", "a2", "a3");
  act(() => {
    splitWorkspaceTab(tabIdOf("a3"), "right");
  });
  await waitFor(() => expect(columns()).toHaveLength(2));
  const bar = within(paneElement("a1")).getByTestId("workspace-tab-bar");
  act(() => {
    fireEvent.click(within(bar).getByRole("button", { name: "Maximize" }));
  });
  await waitFor(() => expect(columns()[1]!.hidden).toBe(true));
  expect(columns()[0]!.hidden).toBe(false);
  // The other pane's tab, after the divider, dimmed (squeezed).
  const squeezed = within(paneElement("a1")).getAllByTestId("workspace-tab-squeezed");
  expect(squeezed).toHaveLength(1);
  expect(squeezed[0]!.hasAttribute("data-squeezed")).toBe(true);
  expect(paneElement("a1").querySelector("[data-slot=tab-bar-divider]")).not.toBeNull();
  // The module hears it: maximized; the hidden tab isn't visible.
  expect(screen.getByTestId("content-a2").hasAttribute("data-maximized")).toBe(true);
  expect(useRowPlanStore.getState().workspaceShellColumns.map((column) => column.key)).toEqual(["workspace-shell"]);
  expect(useRowPlanStore.getState().expanded).toBe("workspace-shell");

  // Escape with nothing else to close restores: the shell's own step, after the tab's layers. The row's own Escape
  // (rowPlanStore, a capture listener while a region is expanded and the row is planned) leaves a maximized pane to it.
  useRowPlanStore.setState({ plan: { fold: false, units: [], groups: [], widths: [], expanded: "workspace-shell", expandedUnit: "workspace-shell", rebalance: null } });
  const content = screen.getByTestId("content-a2");
  fireEvent.pointerDown(content);
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => {
    content.dispatchEvent(escape);
  });
  expect(escape.defaultPrevented).toBe(true);
  await waitFor(() => expect(columns()[1]!.hidden).toBe(false));
  expect(useRowPlanStore.getState().expanded).toBeNull();
  useRowPlanStore.setState({ plan: null });

  // The labelled Restore.
  act(() => toggleWorkspacePaneMaximized(paneIdOf("a1")));
  await waitFor(() => expect(columns()[1]!.hidden).toBe(true));
  act(() => {
    fireEvent.click(within(paneElement("a1")).getByRole("button", { name: "Restore" }));
  });
  await waitFor(() => expect(columns()[1]!.hidden).toBe(false));

  // Choosing a dimmed tab restores and shows it.
  act(() => toggleWorkspacePaneMaximized(paneIdOf("a1")));
  await waitFor(() => expect(columns()[1]!.hidden).toBe(true));
  const dimmed = within(paneElement("a1")).getByTestId("workspace-tab-squeezed");
  act(() => {
    fireEvent.click(within(dimmed).getByRole("tab"));
  });
  await waitFor(() => expect(columns()[1]!.hidden).toBe(false));
  expect(useWorkspaceTabsStore.getState().anchors["channel:ch-1"]!.focusedPane).toBe(paneIdOf("a3"));
});

it("each tab's Provider mounts once across move, split and maximize; its Content element stays the same", async () => {
  await renderShellOn();
  await openDocs("a1", "a2");
  const a1 = tabIdOf("a1");
  const a2 = tabIdOf("a2");
  const content = screen.getByTestId("content-a2");
  act(() => {
    splitWorkspaceTab(a2, "right");
  });
  await waitFor(() => expect(columns()).toHaveLength(2));
  act(() => toggleWorkspacePaneMaximized(paneIdOf("a2")));
  await waitFor(() => expect(columns()[0]!.hidden).toBe(true));
  act(() => toggleWorkspacePaneMaximized(paneIdOf("a2")));
  act(() => {
    moveWorkspaceTab(a2, { split: "bottom", of: paneIdOf("a1") });
  });
  await waitFor(() => expect(columns()).toHaveLength(1));
  act(() => {
    moveWorkspaceTab(a2, { into: paneIdOf("a1"), index: 0 });
  });
  await waitFor(() => expect(screen.getAllByTestId("workspace-pane")).toHaveLength(1));
  expect(screen.getByTestId("content-a2")).toBe(content);
  expect(paneElement("a1").contains(content)).toBe(true);
  expect(providerMounts.get(a1)).toBe(1);
  expect(providerMounts.get(a2)).toBe(1);
});

it("a tab's scroll offsets are back after split down, maximize, restore and its pane closing, its body never remade", async () => {
  await renderShellOn();
  await openDocs("a1", "a2", "a3");
  const a2 = tabIdOf("a2");
  const a3 = tabIdOf("a3");
  const scroller = (id: string) => screen.getByTestId(`scroller-${id}`) as ScrollBox;
  const box = scroller("a3");
  // a2 scrolled, then behind a3: a background tab, its offset out of reach while hidden, kept as it went behind.
  act(() => frontWorkspaceTab(a2));
  act(() => {
    scroller("a2").scrollTop = 400;
  });
  act(() => frontWorkspaceTab(a3));
  const body = document.querySelector<HTMLElement>(`[data-workspace-tab-body="${a3}"]`)!;
  const scrolled = (top: number) => {
    act(() => {
      box.scrollTop = top;
    });
    expect(box.scrollTop).toBe(top);
  };
  // Each change lays the column's PaneGrid out anew: the pane's slot goes, a3's body leaves the document with it
  // (the stand-in drops its offset), and it is back with its offset once laid into the new slot.
  const changes: Array<[string, () => void, () => void]> = [
    ["split down", () => splitWorkspaceTab(a3, "down"), () => expect(within(columns()[0]!).getAllByTestId("workspace-pane")).toHaveLength(2)],
    ["maximize", () => toggleWorkspacePaneMaximized(paneIdOf("a3")), () => expect(paneElement("a3").hasAttribute("data-maximized")).toBe(true)],
    ["restore", () => toggleWorkspacePaneMaximized(paneIdOf("a3")), () => expect(paneElement("a3").hasAttribute("data-maximized")).toBe(false)],
  ];
  let top = 1200;
  for (const [, change, done] of changes) {
    scrolled(top);
    const before = box.disconnects;
    act(change);
    await waitFor(done);
    expect(box.disconnects).toBeGreaterThan(before);
    expect(scroller("a3")).toBe(box);
    expect(document.querySelector(`[data-workspace-tab-body="${a3}"]`)).toBe(body);
    expect(box.isConnected).toBe(true);
    expect(box.scrollTop).toBe(top);
    top += 100;
  }
  // Split down left a2 at the front of the first pane: its slot went too, and it shows its own offset again.
  expect(placeOf(useWorkspaceTabsStore.getState(), a2)!.pane.front).toBe(a2);
  expect(scroller("a2").disconnects).toBeGreaterThan(0);
  expect(scroller("a2").scrollTop).toBe(400);

  // a3's pane closes as its last tab is dragged out into a1's pane; that pane's front tab (a2) goes behind it and
  // gets its own offset back when it is shown again.
  scrolled(top);
  act(() => {
    scroller("a2").scrollTop = 300;
  });
  const a2Disconnects = scroller("a2").disconnects;
  act(() => {
    moveWorkspaceTab(a3, { into: paneIdOf("a1"), index: 0 });
  });
  await waitFor(() => expect(screen.getAllByTestId("workspace-pane")).toHaveLength(1));
  expect(box.scrollTop).toBe(top);
  expect(scroller("a2").disconnects).toBeGreaterThan(a2Disconnects);
  act(() => frontWorkspaceTab(a2));
  expect(scroller("a2").scrollTop).toBe(300);

  // A move into a pane that stays (no layout anew): a2 leaves its pane's slot for a1's, and keeps its offset.
  act(() => {
    splitWorkspaceTab(tabIdOf("a1"), "right");
  });
  await waitFor(() => expect(columns()).toHaveLength(2));
  act(() => {
    scroller("a2").scrollTop = 250;
  });
  const moveDisconnects = scroller("a2").disconnects;
  act(() => {
    moveWorkspaceTab(a2, { into: paneIdOf("a1"), index: 0 });
  });
  await waitFor(() => expect(paneIdOf("a2")).toBe(paneIdOf("a1")));
  expect(screen.getAllByTestId("workspace-pane")).toHaveLength(2);
  expect(scroller("a2").disconnects).toBeGreaterThan(moveDisconnects);
  expect(scroller("a2").scrollTop).toBe(250);
});

const ctrl = (key: string, extra: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true, ...extra });

// shortcut-test: close-tab
// shortcut-test: reopen-tab
// shortcut-test: next-tab-other
it("the desktop app: ⌘W closes the last-used pane's front tab, yields to an open lightbox, and takes the key with no tab left", async () => {
  (window as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true };
  await renderShellOn();
  await openDocs("a1", "a2");
  fireEvent.pointerDown(screen.getByTestId("content-a2"));

  // A lightbox (a modal layer of the registry) takes ⌘W first: no tab closes.
  const pop = pushShortcutLayer("lightbox", { modal: true });
  act(() => {
    document.body.dispatchEvent(ctrl("w"));
  });
  expect(Object.keys(useWorkspaceTabsStore.getState().tabs)).toHaveLength(2);
  pop();

  const first = ctrl("w");
  act(() => {
    document.body.dispatchEvent(first);
  });
  expect(first.defaultPrevented).toBe(true);
  await waitFor(() => expect(Object.keys(useWorkspaceTabsStore.getState().tabs)).toEqual([tabIdOf("a1")]));
  // ⌘⇧T brings it back.
  act(() => {
    document.body.dispatchEvent(ctrl("T", { shiftKey: true }));
  });
  await waitFor(() => expect(Object.keys(useWorkspaceTabsStore.getState().tabs)).toHaveLength(2));
  // ⌃Tab steps to the next tab of that pane.
  const front = () => placeOf(useWorkspaceTabsStore.getState(), tabIdOf("a1"))!.pane.front;
  const before = front();
  act(() => {
    document.body.dispatchEvent(ctrl("Tab"));
  });
  expect(front()).not.toBe(before);

  act(() => {
    document.body.dispatchEvent(ctrl("w"));
    document.body.dispatchEvent(ctrl("w"));
  });
  await waitFor(() => expect(Object.keys(useWorkspaceTabsStore.getState().tabs)).toHaveLength(0));
  // No tab left: ⌘W is still taken, so it never closes the window.
  const last = ctrl("w");
  act(() => {
    document.body.dispatchEvent(last);
  });
  expect(last.defaultPrevented).toBe(true);
});

// shortcut-test: maximize-pane
it("the web: ⌘W, ⌃Tab and F6 are the browser's (nothing happens); ⌘↩ in a pane maximizes and restores", async () => {
  await renderShellOn();
  await openDocs("a1", "a2");
  const content = screen.getByTestId("content-a2");
  fireEvent.pointerDown(content);
  const close = ctrl("w");
  act(() => {
    document.body.dispatchEvent(close);
    document.body.dispatchEvent(ctrl("Tab"));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "F6", bubbles: true, cancelable: true }));
  });
  expect(close.defaultPrevented).toBe(false);
  expect(Object.keys(useWorkspaceTabsStore.getState().tabs)).toHaveLength(2);
  expect(placeOf(useWorkspaceTabsStore.getState(), tabIdOf("a2"))!.pane.front).toBe(tabIdOf("a2"));

  const maximize = ctrl("Enter");
  act(() => {
    content.dispatchEvent(maximize);
  });
  expect(maximize.defaultPrevented).toBe(true);
  expect(useWorkspaceTabsStore.getState().anchors["channel:ch-1"]!.maximized).toBe(paneIdOf("a2"));
  act(() => {
    within(paneElement("a2")).getByTestId("workspace-tab-bar").dispatchEvent(ctrl("Enter"));
  });
  expect(useWorkspaceTabsStore.getState().anchors["channel:ch-1"]!.maximized ?? null).toBeNull();
});

it("the shortcuts panel lists the shell's keys only while the shell is mounted; the desktop-only ones only in the desktop app", async () => {
  const ids = (workspaceTabs: boolean, desktopApp: boolean) => visibleShortcutGroups({ apple: true, desktopApp, workspaceTabs })
    .flatMap((group) => group.rows.map((row) => row.id));
  expect(visibleShortcutGroups({ apple: true, desktopApp: true }).some((group) => group.id === "tabs")).toBe(false);
  expect(ids(true, false).filter((id) => ["close-tab", "next-tab", "next-pane", "maximize-pane"].includes(id))).toEqual(["maximize-pane"]);
  expect(ids(true, true).filter((id) => ["close-tab", "reopen-tab", "next-tab", "previous-tab", "next-pane", "previous-pane", "maximize-pane"].includes(id)))
    .toEqual(["close-tab", "reopen-tab", "next-tab", "previous-tab", "next-pane", "previous-pane", "maximize-pane"]);

  expect(useWorkspaceTabKeysShown.getState().shown).toBe(false);
  const view = await renderShellOn();
  await waitFor(() => expect(useWorkspaceTabKeysShown.getState().shown).toBe(true));
  view.unmount();
  expect(useWorkspaceTabKeysShown.getState().shown).toBe(false);
});

it("flag off: no columns in the row's plan, no keys, the panel lists nothing of the shell's", () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  const { container } = renderShell();
  expect(container.innerHTML).toBe("");
  expect(useRowPlanStore.getState().workspaceShellColumns).toEqual([]);
  expect(useWorkspaceTabKeysShown.getState().shown).toBe(false);
  const enter = ctrl("Enter");
  act(() => {
    document.body.dispatchEvent(enter);
  });
  expect(enter.defaultPrevented).toBe(false);
});

// ---------------------------------------------------------------- PR 5: files, threads, the channel's panels (#487)

const THREAD = { kind: "thread", parentMessageId: "m-1", channelId: "ch-1", threadChannelId: "th-1" } as const;
const DOC_FILE = { kind: "file", fileId: "f-1", file: { filename: "notes.txt", mimeType: "text/plain", sizeBytes: 12 } } as const;
const GONE_FILE = { kind: "file", fileId: "f-2", file: { filename: "gone.md", mimeType: "text/markdown", sizeBytes: 12 } } as const;
const IMAGE_FILE = { kind: "file", fileId: "f-3", file: { filename: "shot.png", mimeType: "image/png", sizeBytes: 12 } } as const;
const TASKS_PANEL = { kind: "panel", panel: "tasks", channelId: "ch-1" } as const;
const DETAILS_PANEL = { kind: "panel", panel: "channelDetails", channelId: "ch-1" } as const;

function registerPr5Modules() {
  pr5.threadPanelMounts = 0;
  pr5.threadPanelProps.length = 0;
  pr5.previews.clear();
  pr5.downloads.length = 0;
  cleanups.push(registerThreadTabModule(), registerFileTabModule(), registerPanelTabModule());
  for (const kind of ["thread", "file", "panel"] as const) cleanups.push(registerLegacyOpener(kind, (() => true) as never));
}

const tabOfKind = (kind: PaneObjectKind) => Object.values(useWorkspaceTabsStore.getState().tabs).find((tab) => tab.kind === kind);

it("a thread: a click on its replies is today's (the pane beside it); Open as tab makes it a tab; then its replies front that tab, located, no second", async () => {
  registerPr5Modules();
  await renderShellOn();
  // A click: not the shell's, so the caller's own opener runs (MessageItem's openThread).
  expect(openObjectInShell(THREAD, FROM_CONVERSATION)).toBe(false);
  expect(tabOfKind("thread")).toBeUndefined();
  act(() => {
    expect(openObjectInShell(THREAD, { from: "conversation", asTab: true })).toBe(true);
  });
  await screen.findByTestId("thread-tab-composer");
  const tab = tabOfKind("thread")!;
  expect(pr5.threadPanelProps.at(-1)).toMatchObject({ inTab: true, threadIdentity: { parentMessageId: "m-1", parentChannelId: "ch-1", threadChannelId: "th-1" } });
  expect(document.getElementById(`workspace-tab-${tab.tabId}`)?.textContent).toContain("Thread");
  await openDocs("a1");
  act(() => {
    expect(openObjectInShell({ ...THREAD, focusedMessageId: "r-9" }, FROM_CONVERSATION)).toBe(true);
  });
  await waitFor(() => expect(useWorkspaceTabsStore.getState().tabs[tab.tabId]?.openSeq).toBe(2));
  expect(Object.values(useWorkspaceTabsStore.getState().tabs).filter((each) => each.kind === "thread")).toHaveLength(1);
  expect(placeOf(useWorkspaceTabsStore.getState(), tab.tabId)!.pane.front).toBe(tab.tabId);
  await waitFor(() => expect(document.querySelector(`[data-workspace-pane] [data-located]`)).not.toBeNull());
  await waitFor(() => expect(pr5.threadPanelProps.at(-1)).toMatchObject({ threadIdentity: { focusedMessageId: "r-9", focusNonce: 2 } }));
});

it("a thread tab moved to another pane and back: its Provider and panel mount once, the draft typed in it stays", async () => {
  registerPr5Modules();
  await renderShellOn();
  await openDocs("a1");
  act(() => {
    openObjectInShell(THREAD, { from: "conversation", asTab: true });
  });
  const composer = await screen.findByTestId<HTMLInputElement>("thread-tab-composer");
  fireEvent.change(composer, { target: { value: "half a reply" } });
  const thread = tabOfKind("thread")!.tabId;
  act(() => {
    splitWorkspaceTab(thread, "right");
  });
  await waitFor(() => expect(columns()).toHaveLength(2));
  act(() => {
    moveWorkspaceTab(thread, { into: paneIdOf("a1"), index: 0 });
  });
  await waitFor(() => expect(columns()).toHaveLength(1));
  expect(screen.getByTestId("thread-tab-composer")).toBe(composer);
  expect(composer.value).toBe("half a reply");
  expect(pr5.threadPanelMounts).toBe(1);
});

it("a thread tab's unread replies show on its tab while it is behind, and are read once it is in front", async () => {
  registerPr5Modules();
  const clearThreadUnread = vi.fn();
  const initial = useThreadStore.getState();
  useThreadStore.setState({
    clearThreadUnread,
    followedThreads: [{ threadChannelId: "th-1", parentMessageId: "m-1", parentChannelId: "ch-1", parentChannelName: "general", parentChannelType: "channel", parentMessagePreview: "Ship it\nnow", parentMessageSenderType: "user", parentMessageSenderId: "u2", latestActivitySeq: null, replyCount: 4, lastReplyAt: null, unreadCount: 3 } as never],
  });
  try {
    await renderShellOn();
    await openDocs("a1");
    act(() => {
      openObjectInShell(THREAD, { from: "conversation", asTab: true, background: true });
    });
    const thread = await waitFor(() => tabOfKind("thread")!.tabId);
    const tabElement = () => document.getElementById(`workspace-tab-${thread}`)!;
    await waitFor(() => expect(tabElement().textContent).toContain("3"));
    expect(tabElement().textContent).toContain("Ship it");
    expect(clearThreadUnread).not.toHaveBeenCalled();
    act(() => frontWorkspaceTab(thread));
    await waitFor(() => expect(clearThreadUnread).toHaveBeenCalledWith("th-1"));
  } finally {
    useThreadStore.setState({ clearThreadUnread: initial.clearThreadUnread, followedThreads: [] });
  }
});

it("a file: a document opens as a tab, one per file, again fronts it located; an image is the Lightbox's unless asked as a tab; a file that won't load has the one look", async () => {
  registerPr5Modules();
  pr5.previews.set("f-1", { status: "ok", data: { kind: "text", text: "hello from notes" } });
  await renderShellOn();
  act(() => {
    expect(openObjectInShell(DOC_FILE, FROM_CONVERSATION)).toBe(true);
  });
  await waitFor(() => expect(screen.getByTestId("file-tab-body").textContent).toContain("hello from notes"));
  expect(screen.getByTestId("file-tab-download")).toBeTruthy();
  expect(screen.getByTestId("file-tab-tool-row").hasAttribute("data-located"), "a first open isn't located").toBe(false);
  const doc = tabOfKind("file")!.tabId;
  expect(document.getElementById(`workspace-tab-${doc}`)?.textContent).toContain("notes.txt");
  await openDocs("a1");
  act(() => {
    expect(openObjectInShell(DOC_FILE, { from: "panel" })).toBe(true);
  });
  await waitFor(() => expect(useWorkspaceTabsStore.getState().tabs[doc]?.openSeq).toBe(2));
  expect(Object.values(useWorkspaceTabsStore.getState().tabs).filter((each) => each.kind === "file")).toHaveLength(1);
  await waitFor(() => expect(document.querySelector("[data-workspace-pane] [data-located]")).not.toBeNull());
  // The selected tab doesn't paint its located fill and the file's view doesn't move: its row above the file takes the
  // cue (QA F1, #proj-workspace:#493).
  await waitFor(() => expect(screen.getByTestId("file-tab-tool-row").hasAttribute("data-located")).toBe(true));

  // An image: its click stays the Lightbox's (the caller's own); a drop (asTab) opens it as a tab.
  expect(openObjectInShell(IMAGE_FILE, FROM_CONVERSATION)).toBe(false);
  act(() => {
    expect(openObjectInShell(IMAGE_FILE, { from: "conversation", asTab: true })).toBe(true);
  });
  await waitFor(() => expect(Object.values(useWorkspaceTabsStore.getState().tabs).filter((each) => each.kind === "file")).toHaveLength(2));

  // Gone (its preview doesn't read): the one look, no name, Close tab closes it.
  act(() => {
    openObjectInShell(GONE_FILE, FROM_CONVERSATION);
  });
  const gone = await waitFor(() => Object.values(useWorkspaceTabsStore.getState().tabs).find((each) => each.ref.kind === "file" && each.ref.fileId === "f-2")!.tabId);
  const look = await waitFor(() => within(document.querySelector<HTMLElement>(`[data-workspace-tab-body="${gone}"]`)!).getByTestId("workspace-tab-unavailable"));
  expect(look.textContent).toContain("Can’t open this file");
  await waitFor(() => expect(document.getElementById(`workspace-tab-${gone}`)?.textContent).toContain("Can’t open"));
  expect(document.getElementById(`workspace-tab-${gone}`)?.outerHTML).not.toContain("gone.md");
  fireEvent.click(within(look).getByText("Close tab"));
  await waitFor(() => expect(useWorkspaceTabsStore.getState().tabs[gone]).toBeUndefined());
});

it("the channel's Tasks: opens as a tab in the side pane, pressed while on screen; pressed again in front closes it; the details stay today's", async () => {
  registerPr5Modules();
  useChannelStore.setState({ channels: [{ id: "ch-1", name: "general", type: "channel" }] } as never);
  try {
    await renderShellOn();
    act(() => {
      expect(openObjectInShell(TASKS_PANEL, { from: "conversation", toggle: true })).toBe(true);
    });
    await screen.findByTestId("tasks-panel-body");
    const tasks = tabOfKind("panel")!.tabId;
    expect(placeOf(useWorkspaceTabsStore.getState(), tasks)!.pane.side).toBe(true);
    await waitFor(() => expect(useWorkspaceShellShown.getState().panels["ch-1"]?.tasks).toBe(true));
    // Behind another tab: the press brings it to the front.
    await openDocs("a1");
    await waitFor(() => expect(useWorkspaceShellShown.getState().panels["ch-1"]?.tasks).toBeUndefined());
    act(() => {
      openObjectInShell(TASKS_PANEL, { from: "conversation", toggle: true });
    });
    await waitFor(() => expect(placeOf(useWorkspaceTabsStore.getState(), tasks)!.pane.front).toBe(tasks));
    await waitFor(() => expect(useWorkspaceShellShown.getState().panels["ch-1"]?.tasks).toBe(true));
    // In front and on screen: the press closes it.
    act(() => {
      openObjectInShell(TASKS_PANEL, { from: "conversation", toggle: true });
    });
    await waitFor(() => expect(useWorkspaceTabsStore.getState().tabs[tasks]).toBeUndefined());
    await waitFor(() => expect(useWorkspaceShellShown.getState().panels["ch-1"]?.tasks).toBeUndefined());
    // The channel details aren't a tab yet: today's opener.
    expect(openObjectInShell(DETAILS_PANEL, FROM_CONVERSATION)).toBe(false);
  } finally {
    useChannelStore.setState(useChannelStore.getInitialState(), true);
  }
});

it("flag off: the shell takes no file, thread or panel open (the callers' today runs) and its entries don't show", () => {
  registerPr5Modules();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  const { container } = renderShell();
  expect(container.innerHTML).toBe("");
  expect(openObjectInShell(DOC_FILE, FROM_CONVERSATION)).toBe(false);
  expect(openObjectInShell(THREAD, { from: "conversation", asTab: true })).toBe(false);
  expect(openObjectInShell(TASKS_PANEL, { from: "conversation", toggle: true })).toBe(false);
  expect(useWorkspaceShellShown.getState().mounted).toBe(false);
  expect(useWorkspaceTabsStore.getState().tabs).toEqual({});
});

it("the thread column's head: with the shell, its right-click menu's Open as tab makes the thread a tab and closes the column; without, nothing is added", async () => {
  registerPr5Modules();
  const close = vi.fn();
  const head = () => (
    <TestIntlProvider>
      <ThreadHeadTabMenu enabled parentChannelId="ch-1" parentMessageId="m-1" threadChannelId="th-1" expandShown={false} onClose={close}>
        <div data-testid="thread-head">Thread</div>
      </ThreadHeadTabMenu>
    </TestIntlProvider>
  );
  const off = render(head());
  expect(document.querySelector("[data-testid=thread-head-tab-menu-trigger]")).toBeNull();
  off.unmount();

  await renderShellOn();
  await waitFor(() => expect(useWorkspaceShellShown.getState().mounted).toBe(true));
  render(head());
  act(() => {
    fireEvent.contextMenu(screen.getByTestId("thread-head"));
  });
  fireEvent.click(await screen.findByTestId("thread-head-open-as-tab"));
  await waitFor(() => expect(tabOfKind("thread")).toBeDefined());
  expect(close).toHaveBeenCalledTimes(1);
});

it("a file tab moved to another pane and back keeps its body (never made again); a document the server can't preview does today's notice and download, and no tab stays", async () => {
  registerPr5Modules();
  pr5.previews.set("f-1", { status: "ok", data: { kind: "text", text: "hello from notes" } });
  pr5.previews.set("f-2", { status: "unsupported", reason: "too_large" });
  await renderShellOn();
  await openDocs("a1");
  act(() => {
    openObjectInShell(DOC_FILE, FROM_CONVERSATION);
  });
  await waitFor(() => expect(screen.getByTestId("file-tab-body").textContent).toContain("hello from notes"));
  const body = screen.getByTestId("file-tab-body");
  const file = tabOfKind("file")!.tabId;
  act(() => {
    splitWorkspaceTab(file, "right");
  });
  await waitFor(() => expect(columns()).toHaveLength(2));
  act(() => {
    moveWorkspaceTab(file, { into: paneIdOf("a1"), index: 0 });
  });
  await waitFor(() => expect(columns()).toHaveLength(1));
  expect(screen.getByTestId("file-tab-body")).toBe(body);

  act(() => {
    openObjectInShell(GONE_FILE, FROM_CONVERSATION);
  });
  await waitFor(() => expect(pr5.downloads).toEqual(["f-2"]));
  expect(useDocumentPreviewStore.getState().unavailableNotice).toMatchObject({ filename: "gone.md", reason: "too_large" });
  await waitFor(() => expect(Object.values(useWorkspaceTabsStore.getState().tabs).some((each) => each.ref.kind === "file" && each.ref.fileId === "f-2")).toBe(false));
  act(() => useDocumentPreviewStore.getState().clearUnavailableNotice());
});

it("an open from an object window is never the shell's: a file, a thread or a panel opens there as today", async () => {
  registerPr5Modules();
  await renderShellOn();
  const elsewhere = document.implementation.createHTMLDocument("object window").createElement("button");
  expect(openObjectInShell(DOC_FILE, { from: "conversation", triggerEl: elsewhere })).toBe(false);
  expect(openObjectInShell(THREAD, { from: "conversation", asTab: true, triggerEl: elsewhere })).toBe(false);
  expect(openObjectInShell(TASKS_PANEL, { from: "conversation", toggle: true, triggerEl: elsewhere })).toBe(false);
  expect(useWorkspaceTabsStore.getState().tabs).toEqual({});
});
