/**
 * The workspace tabs shell, PR 1 (#proj-workspace:#479; workspace/WorkspaceShellEntry.tsx):
 * - flag off: nothing of the shell in the DOM, and every open goes to the kind's legacy opener;
 * - flag on: opening an Artifact, a task or a page adds a tab in the side pane; opening the same
 *   object again bumps its openSeq and brings it to the front, with no second tab;
 * - each tab's Provider mounts once: switching the front tab and closing another tab never mount it again;
 * - Escape runs the front tab's stack of the pane it was pressed in, and not for a key already taken;
 * - a module that throws takes down its own tab only (the can't-open look), not the app;
 * - switching channel and back keeps every tab's Provider and Content mounted (only their DOM waits detached);
 * - Escape ignores IME keys, a frame's forwarded Escape runs the tab's stack, the listener goes with the shell;
 * - the tab's menu: the module's items first, outside its Provider, given `{ tab }`; then the shell's in order;
 * - the shell's router answers while the shell is mounted, even where a fresh read of the flag says off;
 * - a phone (under 768px) with the flag on has no tabs: the shell isn't mounted, every open is the legacy opener's
 *   (full screen, a route push), and Back returns (tabs-and-panes.md, Phone);
 * - the New tab (#proj-workspace:#490, its real module): + adds it at the pane's end, in front, its field focused;
 *   Escape clears the words, then does nothing of its own (the tab stays), and the shell's Escape goes on; ↩ turns
 *   it into the chosen object's tab in place, ⌥↩ opens one after it and keeps it; a task's reference finds the task by
 *   its number; a member opens their profile card, which Escape closes first.
 *
 * The real modules are left out (moduleList mocked): fake modules count their Provider's mounts.
 */
import "./helpers/domSetup";
import "./helpers/installWindowResizeObserver";
import { createContext, useContext, useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContextMenuItem } from "@botiverse/raft-ui";

vi.mock("../src/workspace/shell/moduleList", () => ({}));
// The New tab's page reads its channel's counts and searches: no server here, unless a test answers (`server.get`).
const server = vi.hoisted(() => ({ get: (_url: string, _config?: unknown): Promise<unknown> => Promise.reject(new Error("offline")) }));
vi.mock("../src/api/client", () => ({ default: { get: (url: string, config?: unknown) => server.get(url, config) } }));
// A fresh read of the flag can say off while the shell's hook still holds it on (useServerFeatureFlag keeps a flag on
// for a consumer that showed it on): `readOff` makes the read say off, the hook untouched.
const reads = vi.hoisted(() => ({ readOff: false }));
vi.mock("../src/store/serverFeatureFlags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store/serverFeatureFlags")>();
  return {
    ...actual,
    readServerFeatureFlag: (serverId: string | null | undefined, key: Parameters<typeof actual.readServerFeatureFlag>[1]) =>
      (reads.readOff && key === actual.WORKSPACE_TABS_FLAG_KEY ? false : actual.readServerFeatureFlag(serverId, key)),
  };
});

import { openObject, registerLegacyOpener } from "../src/workspace/openObject";
import type { OpenOptions, PaneObjectKind, PaneObjectRef } from "../src/workspace/openObject";
import { registerTabModule } from "../src/workspace/tabModule";
import type { TabContentProps, TabMenuProps, TabModule, TabProviderProps } from "../src/workspace/tabModule";
import { WorkspaceShellEntry } from "../src/workspace/WorkspaceShellEntry";
import { registerNewTabModule } from "../src/workspace/newTab/newTabModule";
import { renderToStaticMarkup } from "react-dom/server";
import { fileTypeIcon } from "../src/components/message/ChannelFilesPanelFileRow";
import { getChannelFileType } from "../src/utils/channelFiles";
import type { TabKey } from "../src/workspace/tabModule";
import { closeWorkspaceTab, frontWorkspaceTab, resetWorkspaceTabsForTests, setWorkspacePaneMaximized, useWorkspaceTabsStore } from "../src/workspace/shell/tabsStore";
import type { TabId } from "../src/workspace/tabId";
import { tabElementId } from "../src/workspace/shell/tabElements";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { isWorkspaceTabsOn } from "../src/workspace/workspaceTabsFlag";
import { useWorkspaceShellShown } from "../src/workspace/workspaceShellShown";
import { useWorkspaceTabKeysShown } from "../src/workspace/workspaceTabKeysShown";
import { TestIntlProvider } from "./helpers/intl";
import { stubDesktopWidth, stubPhoneWidth } from "./helpers/desktopWidth";

// The shell is the desktop layout's: a phone mounts none of it (WorkspaceShellEntry).
stubDesktopWidth();

const SERVER = "server-1";
const FROM_CONVERSATION: OpenOptions = { from: "conversation" };
const ARTIFACT: PaneObjectRef = { kind: "artifact", artifactId: "a1" };
const TASK: PaneObjectRef = { kind: "task", taskId: "t1", channelId: "ch-1" };
const PAGE: PaneObjectRef = { kind: "page", url: "https://example.com/" };

const providerMounts = new Map<TabId, number>();
const escapeCalls: string[] = [];
const escapeCloses = new Set<string>();
const forwards = new Map<string, (event?: KeyboardEvent) => void>();
/** What the fake Provider shares: its tab's id. Menu items read it to show whether they render inside the Provider. */
const ProviderContext = createContext<TabId | null>(null);
let navigate: NavigateFunction | null = null;

let pathname = "";

function NavigateProbe() {
  navigate = useNavigate();
  pathname = useLocation().pathname;
  return null;
}

function idOf(ref: PaneObjectRef): string {
  if (ref.kind === "artifact") return ref.artifactId;
  if (ref.kind === "task") return ref.taskId;
  if (ref.kind === "page") return ref.url ?? ref.app.clientId;
  return ref.kind;
}

function FakeProvider({ tab, children }: TabProviderProps<PaneObjectKind>) {
  // Once per mount: a tab's id never changes.
  useEffect(() => {
    providerMounts.set(tab.tabId, (providerMounts.get(tab.tabId) ?? 0) + 1);
  }, [tab.tabId]);
  return <ProviderContext.Provider value={tab.tabId}>{children}</ProviderContext.Provider>;
}

/** A page's own tab-menu item: names its tab (by `tab`) and whether it found the Provider's context. */
function FakeMenuItems({ tab }: TabMenuProps<PaneObjectKind>) {
  const insideProvider = useContext(ProviderContext);
  return (
    <ContextMenuItem data-testid="module-menu-item" data-tab-id={tab.tabId} data-inside-provider={insideProvider ? "yes" : "no"}>
      Reload
    </ContextMenuItem>
  );
}

function FakeContent({ tab, registerEscape, forwardEscape }: TabContentProps<PaneObjectKind>) {
  const id = idOf(tab.ref);
  forwards.set(id, forwardEscape);
  useEffect(() => registerEscape(() => {
    escapeCalls.push(id);
    return escapeCloses.has(id);
  }), [id, registerEscape]);
  return <div data-testid={`content-${id}`} data-open-seq={tab.openSeq}>{id}<input aria-label="reply" data-testid={`reply-${id}`} /></div>;
}

function fakeModule(kind: PaneObjectKind): TabModule<PaneObjectKind> {
  return {
    key: (ref) => idOf(ref),
    useLabel: (tab) => ({ source: "object", icon: null, title: `${kind} ${idOf(tab.ref)}` }),
    useAvailability: () => ({ state: "ready" }),
    Provider: FakeProvider,
    Content: FakeContent,
    ...(kind === "page" ? { objectMenu: { at: "tabMenu" as const, Items: FakeMenuItems } } : {}),
  };
}

const cleanups: Array<() => void> = [];
const legacy = { artifact: vi.fn(() => true), task: vi.fn(() => true), page: vi.fn(() => true) };

beforeEach(() => {
  localStorage.clear();
  providerMounts.clear();
  escapeCalls.length = 0;
  escapeCloses.clear();
  forwards.clear();
  reads.readOff = false;
  navigate = null;
  resetWorkspaceTabsForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, name: "Acme", slug: "acme", avatarUrl: null, role: "member" }, servers: [] } as never);
  useAuthStore.setState({ user: { id: "u1" } } as never);
  for (const kind of ["artifact", "task", "page"] as const) {
    cleanups.push(registerTabModule(kind, fakeModule(kind) as never));
    legacy[kind].mockClear();
    cleanups.push(registerLegacyOpener(kind, legacy[kind] as never));
  }
});

afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()?.();
  resetWorkspaceTabsForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
});

function renderShell() {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
        <WorkspaceShellEntry />
        <NavigateProbe />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

async function renderShellOn() {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  const view = renderShell();
  // The shell's chunk has loaded and taken the channel as its anchor.
  await waitFor(() => expect(useWorkspaceTabsStore.getState().anchor).toBe("channel:ch-1"));
  return view;
}

const escapeKey = (init: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });

function tabIdOf(ref: PaneObjectRef): TabId {
  const tab = Object.values(useWorkspaceTabsStore.getState().tabs).find((each) => idOf(each.ref) === idOf(ref));
  if (!tab) throw new Error(`no tab for ${idOf(ref)}`);
  return tab.tabId;
}

function bodyOf(ref: PaneObjectRef): HTMLElement {
  return document.querySelector<HTMLElement>(`[data-workspace-tab-body="${tabIdOf(ref)}"]`)!;
}

it("flag off: no shell in the DOM, and opens go to the legacy openers", () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  const { container } = renderShell();
  expect(container.innerHTML).toBe("");
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
    openObject(TASK, FROM_CONVERSATION);
    openObject(PAGE, FROM_CONVERSATION);
  });
  expect(legacy.artifact).toHaveBeenCalledTimes(1);
  expect(legacy.task).toHaveBeenCalledTimes(1);
  expect(legacy.page).toHaveBeenCalledTimes(1);
  expect(document.querySelector("[data-workspace-shell]")).toBeNull();
  expect(useWorkspaceTabsStore.getState().tabs).toEqual({});
});

it("flag on: an Artifact, a task and a page open as tabs in the side pane; the same object again bumps openSeq and fronts it", async () => {
  await renderShellOn();
  act(() => {
    expect(openObject(ARTIFACT, FROM_CONVERSATION)).toBe(true);
    expect(openObject(TASK, FROM_CONVERSATION)).toBe(true);
    expect(openObject(PAGE, FROM_CONVERSATION)).toBe(true);
  });
  expect(legacy.artifact).not.toHaveBeenCalled();
  expect(legacy.task).not.toHaveBeenCalled();
  expect(legacy.page).not.toHaveBeenCalled();
  await screen.findByTestId("workspace-shell");
  expect(screen.getAllByTestId("workspace-pane")).toHaveLength(1);
  expect(screen.getAllByTestId("workspace-tab")).toHaveLength(3);
  expect(bodyOf(PAGE).hidden).toBe(false);
  expect(screen.getByTestId("content-https://example.com/")).toBeTruthy();

  act(() => {
    openObject({ ...ARTIFACT, commentId: "c-1" } as PaneObjectRef, FROM_CONVERSATION);
  });
  expect(screen.getAllByTestId("workspace-tab")).toHaveLength(3);
  await waitFor(() => expect(screen.getByTestId("content-a1").getAttribute("data-open-seq")).toBe("2"));
  expect(bodyOf(ARTIFACT).hidden).toBe(false);
  expect(bodyOf(PAGE).hidden).toBe(true);
  // The page's content stays mounted behind (an inline background tab is kept, hidden).
  expect(screen.getByTestId("content-https://example.com/")).toBeTruthy();
});

it("each tab's Provider mounts once: switching the front tab and closing another tab don't mount it again", async () => {
  await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
    openObject(TASK, FROM_CONVERSATION);
    openObject(PAGE, FROM_CONVERSATION);
  });
  await screen.findByTestId("workspace-shell");
  const artifact = tabIdOf(ARTIFACT);
  const taskTab = tabIdOf(TASK);
  const page = tabIdOf(PAGE);
  await waitFor(() => expect(providerMounts.size).toBe(3));

  // Content mounts the first time its tab is in front, then stays.
  act(() => frontWorkspaceTab(artifact));
  const artifactContent = await screen.findByTestId("content-a1");
  act(() => frontWorkspaceTab(taskTab));
  act(() => frontWorkspaceTab(artifact));
  act(() => closeWorkspaceTab(page));
  await waitFor(() => expect(screen.getAllByTestId("workspace-tab")).toHaveLength(2));

  expect(providerMounts.get(artifact)).toBe(1);
  expect(providerMounts.get(taskTab)).toBe(1);
  expect(providerMounts.get(page)).toBe(1);
  // The same element: never mounted again.
  expect(screen.getByTestId("content-a1")).toBe(artifactContent);
  expect(screen.queryByTestId("content-https://example.com/")).toBeNull();
});

it("Escape runs the front tab's stack of the pane it was pressed in, and skips a key already taken", async () => {
  await renderShellOn();
  act(() => {
    openObject(TASK, FROM_CONVERSATION);
    openObject(ARTIFACT, FROM_CONVERSATION);
  });
  const content = await screen.findByTestId("content-a1");
  fireEvent.pointerDown(content);
  escapeCloses.add("a1");

  const escape = () => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  const first = escape();
  act(() => {
    content.dispatchEvent(first);
  });
  expect(escapeCalls).toEqual(["a1"]);
  expect(first.defaultPrevented).toBe(true);

  // Taken already (a menu, a field inside the content): the shell leaves it.
  const taken = escape();
  content.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
  act(() => {
    content.dispatchEvent(taken);
  });
  expect(escapeCalls).toEqual(["a1"]);

  // Nothing of the tab's open: the key goes on, not prevented.
  escapeCloses.clear();
  const unhandled = escape();
  act(() => {
    content.dispatchEvent(unhandled);
  });
  expect(escapeCalls).toEqual(["a1", "a1"]);
  expect(unhandled.defaultPrevented).toBe(false);
});

it("a module part that throws shows its tab's can't-open look; the other tabs and the app go on", async () => {
  function Broken(): never {
    throw new Error("broken body");
  }
  cleanups.push(registerTabModule("task", { ...fakeModule("task"), Content: Broken } as never));
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
  });
  await screen.findByTestId("content-a1");
  act(() => {
    openObject(TASK, FROM_CONVERSATION);
  });
  await waitFor(() => expect(bodyOf(TASK).querySelector('[data-testid="workspace-tab-unavailable"]')).not.toBeNull());
  expect(screen.getByTestId("content-a1")).toBeTruthy();
  expect(screen.getAllByTestId("workspace-tab")).toHaveLength(2);
  consoleError.mockRestore();
});

it("switching channel and back keeps each tab's Provider and Content mounted", async () => {
  await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
  });
  const content = await screen.findByTestId("content-a1");
  const artifact = tabIdOf(ARTIFACT);

  act(() => navigate!("/s/acme/channel/ch-2"));
  await waitFor(() => expect(useWorkspaceTabsStore.getState().anchor).toBe("channel:ch-2"));
  expect(screen.queryByTestId("workspace-shell")).toBeNull();
  // Detached with its pane, still mounted (an inline frame would reload; a fixed one lives in FrameHostLayer).
  expect(document.body.contains(content)).toBe(false);

  act(() => navigate!("/s/acme/channel/ch-1"));
  await screen.findByTestId("workspace-shell");
  expect(screen.getByTestId("content-a1")).toBe(content);
  expect(document.body.contains(content)).toBe(true);
  expect(providerMounts.get(artifact)).toBe(1);
});

it("Escape: an IME key is the composition's; a frame's forwarded Escape runs the tab's stack; the listener goes with the shell", async () => {
  const added = vi.spyOn(document, "addEventListener");
  const removed = vi.spyOn(document, "removeEventListener");
  const view = await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
  });
  const content = await screen.findByTestId("content-a1");
  fireEvent.pointerDown(content);
  escapeCloses.add("a1");

  const composing = escapeKey({ isComposing: true });
  act(() => {
    content.dispatchEvent(composing);
  });
  const safari = escapeKey();
  Object.defineProperty(safari, "keyCode", { value: 229 });
  act(() => {
    content.dispatchEvent(safari);
  });
  expect(escapeCalls).toEqual([]);
  expect(composing.defaultPrevented).toBe(false);

  act(() => forwards.get("a1")!());
  expect(escapeCalls).toEqual(["a1"]);

  const listener = added.mock.calls.find(([type]) => type === "keydown")?.[1];
  expect(listener).toBeTypeOf("function");
  view.unmount();
  expect(removed.mock.calls.some(([type, fn]) => type === "keydown" && fn === listener)).toBe(true);
});

it("the tab's menu: the module's items first, outside its Provider and given { tab }, then Move to another pane (no Pin, #489), Maximize, Close, Close others, Close to the right, Close pane, Reopen closed tab", async () => {
  await renderShellOn();
  act(() => {
    openObject(PAGE, FROM_CONVERSATION);
  });
  await screen.findByTestId("content-https://example.com/");
  const tab = within(screen.getByTestId("workspace-tab")).getByRole("tab");
  act(() => {
    fireEvent.contextMenu(tab);
  });
  const menu = await screen.findByRole("menu");
  const item = within(menu).getByTestId("module-menu-item");
  expect(item.getAttribute("data-tab-id")).toBe(tabIdOf(PAGE));
  expect(item.getAttribute("data-inside-provider")).toBe("no");
  const order = [...menu.querySelectorAll("[data-testid]")]
    .map((each) => each.getAttribute("data-testid"))
    .filter((id) => id === "module-menu-item" || id?.startsWith("workspace-tab-menu-"));
  expect(order).toEqual([
    "module-menu-item",
    "workspace-tab-menu-module-separator",
    "workspace-tab-menu-move",
    "workspace-tab-menu-maximize",
    "workspace-tab-menu-close",
    "workspace-tab-menu-close-others",
    "workspace-tab-menu-close-right",
    "workspace-tab-menu-close-pane",
    "workspace-tab-menu-reopen",
  ]);
  expect(within(menu).queryByText("Pin tab")).toBeNull();
  expect(within(menu).queryByText("Unpin tab")).toBeNull();
});

it("closing a tab from the strip (Delete, its menu's Close, its ×) moves the focus to the pane's tab in front then (#proj-workspace:#493 A7/A9)", async () => {
  await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
    openObject(TASK, FROM_CONVERSATION);
    openObject(PAGE, FROM_CONVERSATION);
  });
  await screen.findByTestId("workspace-shell");
  const [artifact, taskTab, page] = [tabIdOf(ARTIFACT), tabIdOf(TASK), tabIdOf(PAGE)];
  const tabElement = (tabId: TabId) => document.getElementById(tabElementId(tabId))!;
  act(() => frontWorkspaceTab(taskTab));
  // Delete on the front tab: its right neighbour comes to the front and takes the focus.
  act(() => tabElement(taskTab).focus());
  act(() => {
    fireEvent.keyDown(tabElement(taskTab), { key: "Delete" });
  });
  await waitFor(() => expect(document.activeElement).toBe(tabElement(page)));
  // Its menu's Close: the left neighbour (none on the right) comes to the front and takes it.
  act(() => {
    fireEvent.contextMenu(tabElement(page));
  });
  fireEvent.click(await screen.findByTestId("workspace-tab-menu-close"));
  await waitFor(() => expect(screen.getAllByTestId("workspace-tab")).toHaveLength(1));
  await waitFor(() => expect(document.activeElement).toBe(tabElement(artifact)));
  // Its ×: a tab opened again, the one closed, and the one left takes the focus.
  act(() => {
    openObject(TASK, FROM_CONVERSATION);
  });
  const reopened = tabIdOf(TASK);
  const close = screen.getAllByTestId("workspace-tab").find((each) => each.contains(tabElement(reopened)))!.querySelector<HTMLElement>("[data-tab-close]")!;
  act(() => close.focus());
  fireEvent.click(close);
  await waitFor(() => expect(screen.getAllByTestId("workspace-tab")).toHaveLength(1));
  await waitFor(() => expect(document.activeElement).toBe(tabElement(artifact)));
});

it("Maximize and Split from a tab's menu keep the focus in its content where it was there (#proj-workspace:#493 A11)", async () => {
  await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
    openObject(TASK, FROM_CONVERSATION);
  });
  const reply = await screen.findByTestId("reply-t1");
  const tabElement = (tabId: TabId) => document.getElementById(tabElementId(tabId))!;
  act(() => reply.focus());
  act(() => {
    fireEvent.contextMenu(tabElement(tabIdOf(TASK)));
  });
  const maximize = await screen.findByTestId("workspace-tab-menu-maximize");
  // The focus left the reply box for the menu: only the remembered content brings it back.
  await waitFor(() => expect(document.activeElement?.closest("[role=menu]")).not.toBeNull());
  fireEvent.click(maximize);
  await waitFor(() => expect(document.querySelector("[data-maximized]")).not.toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("reply-t1")));
  act(() => setWorkspacePaneMaximized("channel:ch-1", null));
  act(() => screen.getByTestId("reply-t1").focus());
  act(() => {
    fireEvent.contextMenu(tabElement(tabIdOf(TASK)));
  });
  fireEvent.click(await screen.findByTestId("workspace-tab-menu-move"));
  fireEvent.click(await screen.findByTestId("workspace-tab-menu-split-right"));
  await waitFor(() => expect(screen.getAllByTestId("workspace-pane")).toHaveLength(2));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("reply-t1")));
});

it("the shell's router answers while the shell is mounted, even where a fresh read of the flag says off", async () => {
  await renderShellOn();
  reads.readOff = true;
  expect(isWorkspaceTabsOn()).toBe(false);
  act(() => {
    expect(openObject(ARTIFACT, FROM_CONVERSATION)).toBe(true);
  });
  expect(legacy.artifact).not.toHaveBeenCalled();
  await screen.findByTestId("content-a1");
});

it("a phone with the flag on has no tabs: the shell isn't mounted and every open is today's full-screen route, with Back", async () => {
  const restore = stubPhoneWidth();
  try {
    setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
    const { container } = renderShell();
    // Each legacy opener is a route push, as today's full-screen opens are.
    legacy.artifact.mockImplementation(() => { navigate?.("/s/acme/artifacts/a1"); return true; });
    legacy.task.mockImplementation(() => { navigate?.("/s/acme/tasks/t1"); return true; });
    legacy.page.mockImplementation(() => { navigate?.("/s/acme/page"); return true; });
    // Give the shell's chunk every chance to load: it must not.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.innerHTML).toBe("");
    expect(useWorkspaceShellShown.getState().mounted).toBe(false);
    expect(useWorkspaceTabKeysShown.getState().shown).toBe(false);
    expect(pathname).toBe("/s/acme/channel/ch-1");

    const opens: Array<[PaneObjectRef, OpenOptions, RegExp]> = [
      [ARTIFACT, FROM_CONVERSATION, /artifacts\/a1$/],
      [TASK, { from: "panel", pane: "side" } as OpenOptions, /tasks\/t1$/],
      [PAGE, { from: "conversation", asTab: true }, /page$/],
    ];
    for (const [ref, opts, path] of opens) {
      act(() => {
        expect(openObject(ref, opts)).toBe(true);
      });
      expect(pathname).toMatch(path);
      // Back returns to the conversation.
      act(() => navigate?.(-1));
      expect(pathname).toBe("/s/acme/channel/ch-1");
    }
    expect(legacy.artifact).toHaveBeenCalledTimes(1);
    expect(legacy.task).toHaveBeenCalledTimes(1);
    expect(legacy.page).toHaveBeenCalledTimes(1);
    expect(useWorkspaceTabsStore.getState().tabs).toEqual({});
    expect(document.querySelector("[data-workspace-shell], [data-workspace-pane], [data-workspace-tab-body]")).toBeNull();
  } finally {
    restore();
  }
});

it("the New tab: + adds it at the pane's end, in front, its field focused; Escape clears the words, then never closes it and lets a maximized pane restore", async () => {
  cleanups.push(registerNewTabModule());
  await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
  });
  await screen.findByTestId("workspace-shell");
  fireEvent.click(screen.getByRole("button", { name: "New tab" }));
  const field = await screen.findByTestId("workspace-new-tab-field");
  const tabs = () => screen.getAllByTestId("workspace-tab");
  expect(tabs()).toHaveLength(2);
  expect(tabs()[1]!.getAttribute("data-tab-kind")).toBe("newTab");
  const { anchor, anchors } = useWorkspaceTabsStore.getState();
  const pane = anchors[anchor!]!.panes[0]!;
  expect(pane.front).toBe(pane.tabIds[1]);
  await waitFor(() => expect(document.activeElement).toBe(field));

  fireEvent.change(field, { target: { value: "plan" } });
  expect((field as HTMLInputElement).value).toBe("plan");
  fireEvent.keyDown(field, { key: "Escape" });
  expect((field as HTMLInputElement).value).toBe("");
  // Empty: nothing of its own, the tab stays.
  fireEvent.keyDown(field, { key: "Escape" });
  expect(tabs()).toHaveLength(2);
  expect(screen.getByTestId("workspace-new-tab-field")).toBe(field);

  // The shell's Escape goes on: a maximized pane restores, last.
  act(() => setWorkspacePaneMaximized(anchor!, pane.id));
  fireEvent.change(field, { target: { value: "x" } });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(useWorkspaceTabsStore.getState().anchors[anchor!]!.maximized).toBe(pane.id);
  fireEvent.keyDown(field, { key: "Escape" });
  expect(useWorkspaceTabsStore.getState().anchors[anchor!]!.maximized ?? null).toBeNull();
  expect(tabs()).toHaveLength(2);
});

it("the New tab's choosing: ⌥↩ opens the result after the New tab and keeps it, with its words; ↩ turns the New tab into it, in place", async () => {
  cleanups.push(registerNewTabModule());
  await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
  });
  await screen.findByTestId("workspace-shell");
  fireEvent.click(screen.getByRole("button", { name: "New tab" }));
  const field = await screen.findByTestId("workspace-new-tab-field");
  const pane = () => {
    const { anchor, anchors } = useWorkspaceTabsStore.getState();
    return anchors[anchor!]!.panes[0]!;
  };
  const kinds = () => pane().tabIds.map((tabId) => useWorkspaceTabsStore.getState().tabs[tabId]!.ref.kind);
  const newTab = pane().front!;

  // An address: Open ‹address›, the first result, highlighted.
  fireEvent.change(field, { target: { value: "example.org" } });
  await waitFor(() => expect(document.querySelector("[data-option-id=address]")?.textContent).toContain("example.org"));
  fireEvent.keyDown(field, { key: "Enter", altKey: true });
  expect(kinds()).toEqual(["artifact", "newTab", "page"]);
  expect(pane().front).toBe(newTab);
  expect((field as HTMLInputElement).value).toBe("example.org");

  fireEvent.change(field, { target: { value: "example.net" } });
  await waitFor(() => expect(document.querySelector("[data-option-id=address]")?.textContent).toContain("example.net"));
  fireEvent.keyDown(field, { key: "Enter" });
  expect(kinds()).toEqual(["artifact", "page", "page"]);
  expect(useWorkspaceTabsStore.getState().tabs[newTab]).toBeUndefined();
  expect(useWorkspaceTabsStore.getState().tabs[pane().front!]!.ref).toEqual({ kind: "page", url: "https://example.net/" });
  expect(pane().tabIds.indexOf(pane().front!)).toBe(1);
});

it("the New tab's typing: #7 finds this channel's task 7 by its number; a member opens their profile card, closed by Escape before the words wherever the focus is; an image file is no result", async () => {
  const asked: string[] = [];
  server.get = async (url, config) => {
    const app = (config as { params?: { app?: string } } | undefined)?.params?.app;
    asked.push(app ? `${url}?app=${app}` : url);
    if (url === "/tasks/channel/ch-1/number/7") return { data: { task: { id: "t7", channelId: "ch-1", channelName: "general", channelType: "channel", taskNumber: 7, title: "Write the launch post", status: "todo", createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z" } } };
    if (url === "/channels/ch-1/files") {
      const file = (id: string, filename: string, mimeType: string) => ({ id, messageId: `m-${id}`, channelId: "ch-1", filename, mimeType, sizeBytes: 10, createdAt: "2026-11-30T00:00:00Z", uploader: { type: "user", id: "u1", name: "u", displayName: "U" }, source: { type: "channel", channelId: "ch-1", parentMessageId: null, parentMessageShortId: null } });
      return { data: { files: [file("f-png", "plan.png", "image/png"), file("f-md", "plan.md", "text/markdown")], nextCursor: null } };
    }
    if (url === "/search") return { data: { groups: [{ app: "people", items: [{ kind: "human", id: "u-martin", name: "martin", displayName: "Martin", avatarUrl: null, role: "member", guest: false, dmChannelId: null, canPost: false, requiredAction: "create_dm" }], nextCursor: null, total: 1 }] } };
    return Promise.reject(new Error("offline"));
  };
  cleanups.push(() => {
    server.get = () => Promise.reject(new Error("offline"));
  });
  cleanups.push(registerNewTabModule());
  cleanups.push(registerTabModule("task", fakeModule("task") as never));
  // A file opens as a tab unless it is an image (the Lightbox's), as the file module says.
  cleanups.push(registerTabModule("file", { ...fakeModule("file"), key: (ref: { fileId: string }) => ref.fileId, placeOpen: (ref: { file: { mimeType: string } }) => (ref.file.mimeType.startsWith("image/") ? { at: "elsewhere" } : null) } as never));
  await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
  });
  await screen.findByTestId("workspace-shell");
  fireEvent.click(screen.getByRole("button", { name: "New tab" }));
  const field = await screen.findByTestId("workspace-new-tab-field");

  fireEvent.change(field, { target: { value: "#7" } });
  const task = await screen.findByText("Write the launch post");
  expect(asked).toContain("/tasks/channel/ch-1/number/7");
  // The first result is highlighted: ↩ needs no arrow.
  expect(field.getAttribute("aria-activedescendant")).toBe(task.closest("[role=option]")!.id);

  fireEvent.change(field, { target: { value: "mart" } });
  // The matched letters are marked, so the name is split: the row is found by its words.
  const person = await waitFor(() => {
    const row = screen.getAllByTestId("workspace-new-tab-option").find((each) => each.textContent?.includes("Martin"));
    if (!row) throw new Error("no Martin row");
    return row;
  });
  fireEvent.click(person);
  await screen.findByTestId("workspace-new-tab-profile-card");
  fireEvent.keyDown(field, { key: "Escape" });
  await waitFor(() => expect(screen.queryByTestId("workspace-new-tab-profile-card")).toBeNull());
  expect((field as HTMLInputElement).value).toBe("mart");
  // With the focus gone from the field (a press in the card), Escape still closes the card first, and only it.
  fireEvent.click(person);
  await screen.findByTestId("workspace-new-tab-profile-card");
  act(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    document.body.dispatchEvent(escapeKey());
  });
  await waitFor(() => expect(screen.queryByTestId("workspace-new-tab-profile-card")).toBeNull());
  expect((field as HTMLInputElement).value).toBe("mart");
  fireEvent.keyDown(field, { key: "Escape" });
  expect((field as HTMLInputElement).value).toBe("");

  // The channel's files by name: an image is no result.
  fireEvent.change(field, { target: { value: "plan" } });
  await waitFor(() => expect(screen.getAllByTestId("workspace-new-tab-option").some((each) => each.textContent?.includes("plan.md"))).toBe(true));
  expect(screen.getAllByTestId("workspace-new-tab-option").some((each) => each.textContent?.includes("plan.png"))).toBe(false);
  // Its icon is its type's, as the Files panel's rows draw it: not the paperclip of the Files panel's own row.
  const mdRow = screen.getAllByTestId("workspace-new-tab-option").find((each) => each.textContent?.includes("plan.md"))!;
  const MarkdownIcon = fileTypeIcon(getChannelFileType({ filename: "plan.md", mimeType: "text/markdown" }));
  expect(mdRow.querySelector("svg")!.outerHTML).toBe(renderToStaticMarkup(<MarkdownIcon />));
});

it("the New tab: a single file in Recently seen shows its type icon as the Files panel's rows draw it; the paperclip is only the Files panel's row", async () => {
  cleanups.push(registerNewTabModule());
  cleanups.push(registerTabModule("file", { ...fakeModule("file"), key: (ref: { fileId: string }) => ref.fileId } as never));
  await renderShellOn();
  act(() => {
    openObject(ARTIFACT, FROM_CONVERSATION);
  });
  await screen.findByTestId("workspace-shell");
  const file = { filename: "signups.csv", mimeType: "text/csv", sizeBytes: 10 };
  act(() => {
    useWorkspaceTabsStore.setState({ seen: [{ key: "file:f-csv" as TabKey, ref: { kind: "file", fileId: "f-csv", file }, label: { source: "object", icon: null, title: file.filename }, anchor: "tasks", at: Date.now() }] });
  });
  fireEvent.click(screen.getByRole("button", { name: "New tab" }));
  await screen.findByTestId("workspace-new-tab-field");
  const row = (id: string) => document.querySelector(`[data-option-id="${id}"] svg`);
  await waitFor(() => expect(row("seen:file:f-csv")).not.toBeNull());
  const FilesRowIcon = fileTypeIcon(getChannelFileType(file));
  expect(row("seen:file:f-csv")!.outerHTML).toBe(renderToStaticMarkup(<FilesRowIcon />));
  expect(row("seen:file:f-csv")!.outerHTML).not.toBe(row("panel:files")!.outerHTML);
});
