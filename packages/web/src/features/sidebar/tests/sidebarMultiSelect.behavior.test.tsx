import "../../../../tests/helpers/domSetup";
import "../../../../tests/helpers/installResizeObserver";

// The sidebar's multi-select mode (task #376): Shift-click a row (or the row's Move to section ▸ Select several to
// move…, or a section's Select conversations…) starts it; each row is then a checkbox that a click ticks and that
// never opens; ⌘/Ctrl-click never ticks; a section's box ticks its rows; the bar's Move to moves them in one write,
// ends the mode and offers Undo; Escape and a switch to another server end it too.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, test } from "vitest";
import api from "../../../api/client";
import { setToastManager } from "../../../components/toastBridge";
import { useAgentStore } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import type { User } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import type { Channel } from "../../../store/channelStore";
import { DEFAULT_SIDEBAR_ORDER } from "../../../store/events/serverEvents";
import { useMessageStore } from "../../../store/messageStore";
import { useServerStore } from "../../../store/serverStore";
import type { SidebarOrderPreferences } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { Sidebar } from "../Sidebar";

const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };
const originalLeaveChannel = useChannelStore.getState().leaveChannel;

afterEach(() => {
  cleanup();
  Object.assign(api, originalApi);
  setToastManager(null);
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [], channelActivity: {}, leaveChannel: originalLeaveChannel } as never);
  useAgentStore.setState({ agents: [] });
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useServerStore.setState({ current: null, members: [], sidebarOrder: DEFAULT_SIDEBAR_ORDER } as never);
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null, initialized: false, loading: false });
  localStorage.clear();
});

function channel(id: string, name: string, overrides: Partial<Channel> = {}): Channel {
  return {
    id, serverId: "server-1", name, description: null, type: "channel", joined: true, activityMuteSupported: false,
    createdAt: "2026-07-10T00:00:00.000Z", ...overrides,
  };
}

const CHANNELS = [channel("c-all", "all"), channel("c-alpha", "alpha"), channel("c-beta", "beta"), channel("c-gamma", "gamma"), channel("c-delta", "delta"), channel("c-gtm", "gtm-launch")];
const DM = channel("dm-1", "dm-1", { type: "dm", peerType: "user", peerId: "user-2", peerName: "ada", peerDisplayName: "Ada" } as Partial<Channel>);
const ORDER: Partial<SidebarOrderPreferences> = {
  channelOrder: ["c-alpha", "c-beta", "c-gamma", "c-delta"],
  customSections: [{ id: "gtm", name: "GTM", emoji: null, sortMode: "manual" }],
  sectionOrder: ["system:pinned", "gtm", "system:joint", "system:channels", "system:dms"],
  sectionPlacements: [{ kind: "channel", id: "c-gtm", sectionId: "gtm", position: 0 }],
};
const SERVER = { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role: "member", plan: "free", hideHumansFromMembers: false, createdAt: "2026-07-10T00:00:00.000Z" };

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

type ShownToast = { title: string; actionProps?: { children: string; onClick: () => void } };
const toasts: ShownToast[] = [];
const patches: Array<Record<string, unknown>> = [];

async function renderSidebar() {
  toasts.length = 0;
  patches.length = 0;
  const pending = () => new Promise(() => {});
  Object.assign(api, {
    get: async () => ({ data: {} }),
    post: pending, put: pending, delete: pending,
    // The sidebar order's write: the server answers with nothing new, so what the client wrote stands.
    patch: async (_url: string, body: Record<string, unknown>) => {
      patches.push(body);
      return { data: {} };
    },
  });
  setToastManager({ add: (toast) => { toasts.push(toast); } });
  useAuthStore.setState({ user: { id: "user-1", name: "owner", displayName: "Owner" } as User, accessToken: "token", refreshToken: "refresh", initialized: true, loading: false });
  useServerStore.setState({ current: SERVER, servers: [], members: [], sidebarOrder: { ...DEFAULT_SIDEBAR_ORDER, ...ORDER } } as never);
  useChannelStore.setState({ channels: CHANNELS, dmChannels: [DM], loungeChannels: [], channelActivity: {}, loading: false, dmsLoading: false } as never);
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server"]}>
        <Sidebar />
        <Where />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
  await staged();
}

/** A server's rows past the first screen mount a frame later (useStagedSidebarRows): let that land. */
async function staged() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const where = () => screen.getByTestId("where").textContent;
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-sidebar-drag-item] [data-slot="sidebar-item"]')];
const row = (name: string) => {
  const found = rows().find((candidate) => candidate.textContent?.includes(name));
  assert.ok(found, `a row for ${name}`);
  return found;
};
const ticked = () => rows().filter((candidate) => candidate.getAttribute("aria-checked") === "true").map((candidate) => candidate.textContent);
const bar = () => screen.queryByTestId("sidebar-selection-bar");
const selecting = () => bar() !== null;
const count = () => screen.getByTestId("sidebar-selection-count").textContent;
const sectionOf = (name: string) => row(name).closest("[data-testid^='sidebar-section-block-'], [data-testid^='sidebar-custom-section-']")?.getAttribute("data-testid");
/** A click, and what it starts settled (a sidebar-order write answering, a menu closing). */
const click = async (element: Element, init: MouseEventInit = {}) => {
  await act(async () => {
    fireEvent.click(element, init);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

test("Shift-click starts selecting with that row; rows are checkboxes that a click ticks and that never open", async () => {
  await renderSidebar();
  assert.equal(selecting(), false);
  assert.equal(row("beta").getAttribute("role"), null, "a row is a plain button until selecting");

  await click(row("beta"), { shiftKey: true });
  await waitFor(() => assert.equal(selecting(), true, "the bar shows"));
  assert.equal(where(), "/s/server", "the Shift-click did not open the channel");
  assert.equal(row("beta").getAttribute("role"), "checkbox");
  assert.equal(row("beta").getAttribute("aria-checked"), "true");
  assert.equal(row("alpha").getAttribute("role"), "checkbox");
  assert.equal(row("alpha").getAttribute("aria-checked"), "false");
  assert.match(count() ?? "", /1/);
  assert.ok(screen.getByRole("toolbar", { name: "Selected conversation actions" }) === bar(), "the bar is the named toolbar");

  await click(row("Ada"));
  assert.deepEqual(ticked(), ["beta", "Ada"]);
  assert.equal(where(), "/s/server", "a click while selecting ticks, it does not open");
  await click(row("Ada"));
  assert.deepEqual(ticked(), ["beta"], "a second click clears the row");

  // The second Shift-click selects the run, across sections, in the order on screen.
  await click(row("beta"));
  await click(row("gtm-launch"));
  await click(row("gamma"), { shiftKey: true });
  assert.deepEqual(ticked(), ["gtm-launch", "all", "alpha", "beta", "gamma"]);
  assert.match(count() ?? "", /5/);
});

test("⌘/Ctrl-click never ticks a row, in or out of the mode", async () => {
  await renderSidebar();
  await click(row("beta"), { metaKey: true, shiftKey: true });
  await click(row("beta"), { ctrlKey: true, shiftKey: true });
  assert.equal(selecting(), false, "a reserved click does not start selecting");

  await renderSidebarAgain();
  await click(row("alpha"), { shiftKey: true });
  const before = where();
  await click(row("gamma"), { metaKey: true });
  await click(row("gamma"), { ctrlKey: true });
  await click(row("gamma"), { metaKey: true, altKey: true });
  assert.deepEqual(ticked(), ["alpha"]);
  assert.equal(where(), before, "and opens nothing here, where no window can open");
});

async function renderSidebarAgain() {
  cleanup();
  await renderSidebar();
}

test("a section's box ticks all of its rows from none, and clears them from some", async () => {
  await renderSidebar();
  await click(row("Ada"), { shiftKey: true });
  const channels = screen.getByTestId("sidebar-section-block-channels");
  assert.equal(channels.getAttribute("role"), "group");
  const box = () => within(channels).getByRole("checkbox", { name: "Select all conversations in Channels" });
  assert.equal(box().getAttribute("aria-checked"), "false");
  await click(box());
  assert.deepEqual(ticked(), ["all", "alpha", "beta", "gamma", "delta", "Ada"]);
  assert.equal(box().getAttribute("aria-checked"), "true");
  await click(row("beta"));
  assert.equal(box().getAttribute("aria-checked"), "mixed");
  await click(box());
  assert.deepEqual(ticked(), ["Ada"], "a partial selection is cleared, not swapped for everything");
});

test("Escape ends the mode; so does ×", async () => {
  await renderSidebar();
  await click(row("beta"), { shiftKey: true });
  await act(async () => { fireEvent.keyDown(document.body, { key: "Escape" }); });
  assert.equal(selecting(), false);
  assert.equal(row("beta").getAttribute("role"), null);
  assert.equal(screen.getByTestId("sidebar-selection-announcement").textContent, "Stopped selecting");

  await click(row("beta"), { shiftKey: true });
  assert.equal(screen.getByTestId("sidebar-selection-announcement").textContent, "Selecting conversations. Space ticks or clears a row, Escape stops.");
  await click(screen.getByTestId("sidebar-selection-end"));
  assert.equal(selecting(), false);
  // A plain click opens the row again.
  await click(row("beta"));
  await waitFor(() => assert.equal(where(), "/s/server/channel/c-beta"));
});

test("switching to another server ends the mode, and coming back does not bring it back", async () => {
  await renderSidebar();
  await click(row("beta"), { shiftKey: true });
  assert.equal(selecting(), true);
  await act(async () => { useServerStore.setState({ current: { ...SERVER, id: "server-2" } } as never); });
  await staged();
  assert.equal(selecting(), false);
  await act(async () => { useServerStore.setState({ current: SERVER } as never); });
  await staged();
  assert.equal(selecting(), false);
  assert.deepEqual(ticked(), []);
});

test("the row menu's Move to section has Select several…, which starts with that row ticked", async () => {
  await renderSidebar();
  await act(async () => { fireEvent.contextMenu(row("gamma")); });
  await click(await screen.findByTestId("sidebar-ctx-move-to-section"));
  await click(await screen.findByTestId("sidebar-move-select-several"));
  assert.equal(selecting(), true);
  assert.deepEqual(ticked(), ["gamma"]);
  // While selecting, a row has no menu of its own.
  await act(async () => { fireEvent.contextMenu(row("alpha")); });
  assert.ok(screen.queryByTestId("sidebar-ctx-move-to-section") === null, "no row menu opened");
});

test("a section's menu has Select conversations…, which starts with nothing ticked and the actions off", async () => {
  await renderSidebar();
  await act(async () => { fireEvent.contextMenu(screen.getByTestId("sidebar-section-toggle-channels")); });
  await click(await screen.findByTestId("sidebar-section-select-conversations"));
  assert.equal(selecting(), true);
  assert.deepEqual(ticked(), []);
  assert.match(count() ?? "", /0/);
  assert.equal((screen.getByTestId("sidebar-selection-move") as HTMLButtonElement).disabled, true);
});

test("Move to moves the ticked rows in one write, ends the mode, and its toast's Undo puts each back", async () => {
  await renderSidebar();
  await click(row("alpha"), { shiftKey: true });
  await click(row("gamma"));
  await click(row("Ada"));
  await click(screen.getByTestId("sidebar-selection-move"));
  const target = await screen.findByTestId("sidebar-selection-move-to-gtm");
  // The sections scroll in raft-ui's menu; New section is its pinned footer, below them, never scrolled away.
  const newSection = screen.getByTestId("sidebar-selection-move-new-section");
  assert.ok(newSection.closest("[data-slot=dropdown-menu-pinned-footer]") !== null, "New section is pinned below the sections");
  assert.ok(target.closest("[data-slot=dropdown-menu-scroll]") !== null && newSection.closest("[data-slot=dropdown-menu-scroll]") === null, "the sections scroll, New section doesn't");
  await click(target);

  assert.equal(selecting(), false, "one action ends the mode");
  assert.equal(patches.length, 1, "one write for the whole selection");
  assert.deepEqual(
    (patches[0].sectionPlacements as Array<{ id: string; sectionId: string; position: number }>).map((placement) => `${placement.sectionId}:${placement.position}:${placement.id}`),
    ["gtm:0:c-gtm", "gtm:1:c-alpha", "gtm:2:c-gamma", "gtm:3:dm-1"],
  );
  for (const name of ["alpha", "gamma", "Ada"]) assert.equal(sectionOf(name), "sidebar-custom-section-gtm");
  assert.equal(sectionOf("beta"), "sidebar-section-block-channels");
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].title, "Moved 3 conversations to GTM");
  assert.equal(toasts[0].actionProps?.children, "Undo");

  await act(async () => {
    toasts[0].actionProps?.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(patches.length, 2, "Undo is one write too");
  assert.equal(sectionOf("alpha"), "sidebar-section-block-channels");
  assert.equal(sectionOf("gamma"), "sidebar-section-block-channels");
  assert.equal(sectionOf("Ada"), "sidebar-section-block-dms");
  assert.equal(sectionOf("gtm-launch"), "sidebar-custom-section-gtm", "what was there before the move stays");
});

test("Leave asks first, leaves the public channels and says what it left alone", async () => {
  await renderSidebar();
  const left: string[] = [];
  await act(async () => {
    useChannelStore.setState({
      leaveChannel: async (channelId: string) => {
        left.push(channelId);
        useChannelStore.setState((state) => ({ channels: state.channels.map((each) => (each.id === channelId ? { ...each, joined: false } : each)) }));
      },
    } as never);
  });
  await click(row("alpha"), { shiftKey: true });
  await click(row("beta"));
  await click(row("all"));
  await click(row("Ada"));
  // In the bar, or in More where the bar is narrow: either is the action's button.
  const leave = screen.queryByTestId("sidebar-selection-more-leave") ?? screen.getByTestId("sidebar-selection-leave");
  await click(leave);
  assert.deepEqual(left, [], "nothing is left before the answer");
  const dialog = await screen.findByRole("dialog");
  assert.match(dialog.textContent ?? "", /Leave 2 channels\?/);
  assert.match(dialog.textContent ?? "", /#alpha, #beta/);
  assert.match(dialog.textContent ?? "", /2 selected conversations stay as they are/);
  await click(screen.getByTestId("sidebar-selection-leave-confirm"));
  await waitFor(() => assert.deepEqual(left, ["c-alpha", "c-beta"]));
  await waitFor(() => assert.equal(selecting(), false, "the mode ended"));
  assert.equal(toasts.at(-1)?.title, "Left 2 channels");
  await waitFor(() => assert.ok(screen.queryByRole("dialog") === null, "the question closed"));
});
