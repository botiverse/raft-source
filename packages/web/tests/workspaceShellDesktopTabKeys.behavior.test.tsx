/**
 * The workspace tabs' keys in Raft Desktop that the shell has to hand back (#proj-workspace:#479; raft-design
 * tabs-and-panes.md, Keyboard; apps/desktop paneKeys.ts and webPreviewTabs.ts):
 * - while the shell's keys are registered it tells the desktop app the tabs take the tab keys
 *   (raftDesktop.paneFocus.setTabKeys), and gives them back when it goes;
 * - ⌘W kept from the menu's Close Window comes back as the host command "close-tab": run as the key pressed where
 *   the focus is, so a lightbox takes it first, then the last-used pane's front tab goes, and with no tab nothing more;
 * - a tab key pressed in a page tab's own page (a native view) comes as a workspace tab key for the tab that shows
 *   that page: close it, the next or previous tab of its pane, reopen; a page shown in no tab gets nothing.
 */
import "./helpers/domSetup";
import "./helpers/installWindowResizeObserver";
import { useEffect } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/workspace/shell/moduleList", () => ({}));

import { openObject, registerLegacyOpener } from "../src/workspace/openObject";
import type { OpenOptions, PaneObjectKind, PaneObjectRef } from "../src/workspace/openObject";
import { registerTabModule } from "../src/workspace/tabModule";
import type { TabContentProps, TabModule, TabProviderProps } from "../src/workspace/tabModule";
import type { TabId } from "../src/workspace/tabId";
import { WorkspaceShellEntry } from "../src/workspace/WorkspaceShellEntry";
import { placeOf, resetWorkspaceTabsForTests, splitWorkspaceTab, useWorkspaceTabsStore } from "../src/workspace/shell/tabsStore";
import { pushShortcutLayer } from "../src/features/shortcuts/dispatcher";
import { executeHostCommand } from "../src/host/hostCommands";
import { runWorkspaceTabKey } from "../src/features/webPreview/workspaceTabKeys";
import { resetPageViewPlacesForTests, showPageViewIn } from "../src/features/webPreview/pageViewPlace";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";
import { stubDesktopWidth } from "./helpers/desktopWidth";

// The shell is the desktop layout's: a phone mounts none of it (WorkspaceShellEntry).
stubDesktopWidth();

const SERVER = "server-1";
const FROM_CONVERSATION: OpenOptions = { from: "conversation" };

function FakeProvider({ children }: TabProviderProps<PaneObjectKind>) {
  useEffect(() => {}, []);
  return <>{children}</>;
}

function FakeContent({ tab }: TabContentProps<PaneObjectKind>) {
  const id = tab.ref.kind === "artifact" ? tab.ref.artifactId : "x";
  return <div data-testid={`content-${id}`}>{id}</div>;
}

const artifactModule: TabModule<"artifact"> = {
  key: (ref) => ref.artifactId,
  useLabel: (tab) => ({ source: "object", icon: null, title: `Doc ${tab.ref.artifactId}` }),
  useAvailability: () => ({ state: "ready" }),
  Provider: FakeProvider as never,
  Content: FakeContent as never,
};

const cleanups: Array<() => void> = [];
const setTabKeys = vi.fn();

beforeEach(() => {
  localStorage.clear();
  setTabKeys.mockClear();
  resetWorkspaceTabsForTests();
  resetPageViewPlacesForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, name: "Acme", slug: "acme", avatarUrl: null, role: "member" }, servers: [] } as never);
  useAuthStore.setState({ user: { id: "u1" } } as never);
  cleanups.push(registerTabModule("artifact", artifactModule));
  cleanups.push(registerLegacyOpener("artifact", (() => true) as never));
  (window as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, paneFocus: { set: () => {}, setTabKeys } };
});

afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()?.();
  delete (window as { raftDesktop?: unknown }).raftDesktop;
  resetWorkspaceTabsForTests();
  resetPageViewPlacesForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
});

async function renderShellOn() {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  const view = render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
        <WorkspaceShellEntry />
      </MemoryRouter>
    </TestIntlProvider>,
  );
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

const tabCount = () => Object.keys(useWorkspaceTabsStore.getState().tabs).length;
const frontOf = (id: string) => placeOf(useWorkspaceTabsStore.getState(), tabIdOf(id))!.pane.front;
const hostDeps = { navigate: () => {}, stepHistory: () => {}, layerOpen: () => false };
const closeTabCommand = () => act(() => executeHostCommand({ type: "close-tab" }, hostDeps));

it("the shell tells the desktop app its tabs take the tab keys while it is mounted, with the Apps shown as tabs, and gives them back when it goes", async () => {
  const view = await renderShellOn();
  expect(setTabKeys.mock.calls).toEqual([[true, []]]);
  // An App's page shown as an App tab, then in the main area: told each time, and only when the list changes.
  const APP = "rail:server-1:app-1";
  const back = showPageViewIn(APP, { at: "tab", tabId: "t-1" });
  showPageViewIn("page:t-2", { at: "tab", tabId: "t-2" });
  const main = showPageViewIn(APP, { at: "main" });
  main();
  back();
  expect(setTabKeys.mock.calls).toEqual([[true, []], [true, [APP]], [true, []], [true, [APP]], [true, []]]);
  view.unmount();
  expect(setTabKeys.mock.calls.at(-1)).toEqual([false]);
  // Gone: a place changing tells nothing more.
  showPageViewIn(APP, { at: "tab", tabId: "t-1" });
  expect(setTabKeys).toHaveBeenCalledTimes(6);
});

it("with an older desktop app (no setTabKeys) nothing is claimed, and a tab key from a page acts on nothing", async () => {
  (window as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, paneFocus: { set: () => {} } };
  await renderShellOn();
  await openDocs("a1");
  cleanups.push(showPageViewIn("page:a1", { at: "tab", tabId: tabIdOf("a1") }));
  act(() => runWorkspaceTabKey({ command: "close-tab", owner: "page:a1" }));
  expect(tabCount()).toBe(1);
});

it("⌘W handed back by the desktop app runs as the key: a lightbox first, then the front tab; with no tab left nothing more", async () => {
  await renderShellOn();
  await openDocs("a1", "a2");
  const pop = pushShortcutLayer("lightbox", { modal: true });
  closeTabCommand();
  expect(tabCount()).toBe(2);
  pop();
  closeTabCommand();
  await waitFor(() => expect(Object.keys(useWorkspaceTabsStore.getState().tabs)).toEqual([tabIdOf("a1")]));
  closeTabCommand();
  await waitFor(() => expect(tabCount()).toBe(0));
  // Nothing left: the command does nothing more (the desktop app already kept the key from Close Window).
  closeTabCommand();
  expect(tabCount()).toBe(0);
});

it("a tab key from a page tab's own page acts on the tab that shows that page, in its own pane; a page shown in no tab gets nothing", async () => {
  await renderShellOn();
  await openDocs("a1", "a2", "a3", "a4");
  // Two panes: a1 a3 a4 | a2, the one used last being a2's.
  act(() => {
    splitWorkspaceTab(tabIdOf("a2"), "right");
  });
  const paneOf = (id: string) => placeOf(useWorkspaceTabsStore.getState(), tabIdOf(id))!.pane;
  await waitFor(() => expect(paneOf("a2").id).not.toBe(paneOf("a1").id));
  expect(paneOf("a1").tabIds).toEqual([tabIdOf("a1"), tabIdOf("a3"), tabIdOf("a4")]);
  const owner = "page:a1";
  cleanups.push(showPageViewIn(owner, { at: "tab", tabId: tabIdOf("a1") }));
  // ⌃Tab / ⌃⇧Tab in a1's page: the tab after / before a1 in a1's pane, never the pane used last.
  act(() => runWorkspaceTabKey({ command: "next-tab", owner }));
  expect([frontOf("a1"), frontOf("a2")]).toEqual([tabIdOf("a3"), tabIdOf("a2")]);
  act(() => runWorkspaceTabKey({ command: "previous-tab", owner }));
  expect(frontOf("a1")).toBe(tabIdOf("a4"));
  // ⌘W in a1's page closes a1, whatever pane was used last.
  act(() => runWorkspaceTabKey({ command: "close-tab", owner }));
  expect(Object.values(useWorkspaceTabsStore.getState().tabs).some((tab) => tab.ref.kind === "artifact" && tab.ref.artifactId === "a1")).toBe(false);
  expect(tabCount()).toBe(3);
  // ⌘⇧T pressed in another page tab's page (a2's, in the other pane) reopens a1.
  cleanups.push(showPageViewIn("page:a2", { at: "tab", tabId: tabIdOf("a2") }));
  act(() => runWorkspaceTabKey({ command: "reopen-tab", owner: "page:a2" }));
  await waitFor(() => expect(tabCount()).toBe(4));
  // A lightbox open over the tabs takes ⌘W first, from a page too; the other keys wait.
  const pop = pushShortcutLayer("lightbox", { modal: true });
  act(() => runWorkspaceTabKey({ command: "close-tab", owner }));
  act(() => runWorkspaceTabKey({ command: "next-tab", owner }));
  expect(tabCount()).toBe(4);
  pop();
  // An App's page shown in the main area, not in a tab: nothing. An unknown command or owner: nothing.
  cleanups.push(showPageViewIn("rail:server-1:app-1", { at: "main" }));
  act(() => runWorkspaceTabKey({ command: "close-tab", owner: "rail:server-1:app-1" }));
  act(() => runWorkspaceTabKey({ command: "new-tab", owner }));
  act(() => runWorkspaceTabKey({ command: "close-tab", owner: 42 }));
  expect(tabCount()).toBe(4);
});
