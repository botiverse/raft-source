import "../../../../tests/helpers/domSetup";

// The conversation header's entries (Nova, 2026-11-17): Search, the details (Settings or the channel's name), an agent
// DM's Call and its avatar's menu (Lounge chosen, View profile), and the ⋯ record conversation_header_action_selected; Tasks / Files record channel_tab_selected.
// `compact`: the head was folded.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test } from "vitest";
import { CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import api from "../../../api/client";
import { flushProductEvents, resetProductEventsForTest } from "../../../analytics/track";
import { phoneHeadActionStorageKey } from "../../../components/layout/phoneHeadActionMemory";
import { useRowPlanStore } from "../../../components/layout/rowPlanStore";
import { useAgentStore } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import type { User } from "../../../store/authStore";
import { useChannelSideCardStore } from "../../../store/channelSideCardStore";
import { useChannelStore } from "../../../store/channelStore";
import type { Channel } from "../../../store/channelStore";
import { useMachineStore } from "../../../store/machineStore";
import { useMessageStore } from "../../../store/messageStore";
import { useServerStore } from "../../../store/serverStore";
import { AGENT_LOUNGE_FLAG_KEY, MOBILE_PHONE_HEADER_ACTION_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../../../store/serverFeatureFlags";
import { useTaskStore } from "../../../store/taskStore";
import { stubPhoneWidth } from "../../../../tests/helpers/desktopWidth";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { useAgentVoiceCallStore } from "../../agent/agentVoiceCallStore";
import { ChatPanel } from "../ChatPanel";

type SentEvent = { event: string; properties: Record<string, unknown> };

const originalGet = api.get;
const originalRect = HTMLElement.prototype.getBoundingClientRect;
const HEADER_EVENTS = new Set(["conversation_header_action_selected", "channel_tab_selected"]);
const originalOpenLounge = useChannelStore.getState().openLounge;
const originalStartCall = useAgentVoiceCallStore.getState().startCall;
const originalRangeRects = Range.prototype.getClientRects;
let restoreWidth: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restoreWidth?.();
  restoreWidth = null;
  Range.prototype.getClientRects = originalRangeRects;
  useChannelSideCardStore.getState().setCardOpen("tasks", false);
  useChannelSideCardStore.getState().setCardOpen("files", false);
  api.get = originalGet;
  HTMLElement.prototype.getBoundingClientRect = originalRect;
  useRowPlanStore.setState({ plan: null });
  resetServerFeatureFlagsForTests();
  for (const storage of new Set([window.localStorage, globalThis.localStorage])) storage?.removeItem(phoneHeadActionStorageKey("user-1", "server-1"));
  useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {}, openLounge: originalOpenLounge });
  useAgentVoiceCallStore.setState({ startCall: originalStartCall });
  useAgentStore.setState({ agents: [] });
  useMachineStore.setState({ machines: [] } as never);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useServerStore.setState({ current: null, members: [] });
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null, initialized: false, loading: false });
});

function captureProductEvents(): SentEvent[] {
  const sent: SentEvent[] = [];
  for (const storage of new Set([window.localStorage, globalThis.localStorage])) storage?.setItem("slock_access_token", "token-1");
  resetProductEventsForTest(async (url, init) => {
    if (url.endsWith("/product-events/config")) return new Response(JSON.stringify({ clientEventsAllowed: true }), { status: 200 });
    for (const { event, properties } of (JSON.parse(String(init?.body)) as { events: SentEvent[] }).events) sent.push({ event, properties });
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });
  return sent;
}

async function headerEvents(sent: SentEvent[]) {
  await flushProductEvents();
  return sent.filter((item) => HEADER_EVENTS.has(item.event)).map(({ event, properties }) => [event, properties]);
}

function makeChannel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: "channel-1",
    serverId: "server-1",
    name: "general",
    description: null,
    type: "channel",
    joined: true,
    activityMuteSupported: false,
    createdAt: "2026-07-10T00:00:00.000Z",
    ...overrides,
  };
}

/** The head as wide as `width` px; `planned`: the row is laid out by the plan (the head folds only then). */
function setHeadWidth(width: number, planned: boolean) {
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: 40, width, height: 40, toJSON: () => ({}) } as DOMRect;
  };
  useRowPlanStore.setState({ plan: planned ? ({ units: [], groups: [] } as never) : null });
}

function renderChat(channel: Channel, inWindow?: Parameters<typeof ChatPanel>[0]["inWindow"]) {
  api.get = (async (url: string) => {
    if (url.endsWith("/members")) return { data: { humans: [], agents: [] } };
    if (url.endsWith("/notification-settings")) return { data: { activityMuted: false } };
    // A shown channel reads the viewer's authority there (useChannelAuthority): its own row.
    if (url === `/channels/${channel.id}`) return { data: { ...channel, channelCapabilities: {} } };
    return { data: {} };
  }) as typeof api.get;
  useAuthStore.setState({ user: { id: "user-1", name: "owner", displayName: "Owner" } as User, accessToken: "token", refreshToken: "refresh", initialized: true, loading: false });
  useServerStore.setState({
    current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role: "member", plan: "free", hideHumansFromMembers: false, createdAt: "2026-07-10T00:00:00.000Z" },
    members: [],
    billing: null,
    loadBilling: async () => {},
  } as never);
  useChannelStore.setState(channel.type === "dm"
    ? { channels: [], dmChannels: [channel], channelActivity: { [channel.id]: null } }
    : { channels: [channel], dmChannels: [], channelActivity: { [channel.id]: null } });
  useTaskStore.setState({ tasks: [], currentChannelId: channel.id, loadTasks: async () => {} } as never);
  return render(
    <MemoryRouter initialEntries={["/s/server/channel/channel-1"]}>
      <ChatPanel channel={channel} readOnly inWindow={inWindow} />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
}

test("a wide channel header: Settings opening and closing the details, the name opening them, Search and Tasks record from the header, not compact", async () => {
  const sent = captureProductEvents();
  setHeadWidth(1200, true);
  await act(async () => {
    renderChat(makeChannel());
  });
  assert.equal(screen.getByTestId("channel-overflow-trigger").getAttribute("aria-label"), "Channel settings");
  fireEvent.click(screen.getByTestId("channel-overflow-trigger"));
  fireEvent.click(screen.getByTestId("channel-overflow-trigger"));
  fireEvent.click(screen.getByTestId("channel-header-title-button"));
  fireEvent.click(screen.getByTestId("channel-header-title-button"));
  fireEvent.click(screen.getByTestId("channel-topbar-search"));
  fireEvent.click(screen.getByTestId("channel-tasks-toggle"));
  assert.ok(screen.queryByTestId("channel-header-overflow-trigger") === null, "nothing folded: no ⋯");
  assert.deepEqual(await headerEvents(sent), [
    // Settings is a toggle: its second click closed the details (close_details). The name's second tap, with the
    // details already open, records nothing.
    ["conversation_header_action_selected", { action: "open_details", surface: "header", conversation: "channel", compact: false }],
    ["conversation_header_action_selected", { action: "close_details", surface: "header", conversation: "channel", compact: false }],
    ["conversation_header_action_selected", { action: "open_details", surface: "title", conversation: "channel", compact: false }],
    ["conversation_header_action_selected", { action: "search", surface: "header", conversation: "channel", compact: false }],
    ["channel_tab_selected", { tab: "tasks", surface: "side_card_toggle", was_active: false, compact: false }],
  ]);
});

test("a narrow channel header: the ⋯ opening and Search, Files and Settings chosen in it record more_menu, compact", async () => {
  const sent = captureProductEvents();
  setHeadWidth(160, true);
  await act(async () => {
    renderChat(makeChannel());
  });
  await waitFor(() => assert.ok(screen.getByTestId("channel-header-overflow-trigger")));
  assert.ok(screen.queryByTestId("channel-topbar-search") === null, "Search folded into ⋯");
  for (const item of ["channel-header-overflow-search", "channel-header-overflow-files", "channel-header-overflow-settings"]) {
    fireEvent.click(screen.getByTestId("channel-header-overflow-trigger"));
    fireEvent.click(await screen.findByTestId(item));
    await waitFor(() => assert.ok(screen.queryByTestId("channel-header-overflow-menu") === null, "the ⋯ closed"));
  }
  const menu = ["conversation_header_action_selected", { action: "open_menu", surface: "header", conversation: "channel", compact: true }];
  assert.deepEqual(await headerEvents(sent), [
    menu,
    ["conversation_header_action_selected", { action: "search", surface: "more_menu", conversation: "channel", compact: true }],
    menu,
    ["channel_tab_selected", { tab: "files", surface: "more_menu", was_active: false, compact: true }],
    menu,
    ["conversation_header_action_selected", { action: "open_details", surface: "more_menu", conversation: "channel", compact: true }],
  ]);
});

test("a DM header's Search records conversation dm", async () => {
  const sent = captureProductEvents();
  setHeadWidth(1200, true);
  await act(async () => {
    renderChat(makeChannel({ id: "dm-1", name: "dm-1", type: "dm", peerType: "user", peerId: "user-2", peerName: "ann" } as Partial<Channel>));
  });
  fireEvent.click(screen.getByTestId("channel-topbar-search"));
  assert.equal(screen.getByTestId("channel-overflow-trigger").getAttribute("aria-label"), "Details and settings", "a DM is not a channel");
  assert.deepEqual(await headerEvents(sent), [
    ["conversation_header_action_selected", { action: "search", surface: "header", conversation: "dm", compact: false }],
  ]);
});

/** An agent DM whose agent offers a Lounge and can be called (the Lounge and Codex Realtime Call flags on). */
async function renderAgentDm() {
  useAgentStore.setState({
    agents: [{
      id: "agent-1",
      name: "nova",
      displayName: "Nova",
      status: "active",
      runtime: "codex",
      machineId: "machine-1",
      creatorType: "user",
      creatorId: "user-1",
    } as Agent],
  });
  useMachineStore.setState({ machines: [{ id: "machine-1", status: "online", codexRealtimeVoice: true }] } as never);
  useChannelStore.setState({ openLounge: () => new Promise(() => {}) } as never);
  useAgentVoiceCallStore.setState({ startCall: () => {} });
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  setServerFeatureFlagForTests("server-1", CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY, true);
  await act(async () => {
    renderChat(makeChannel({ id: "dm-1", name: "dm-1", type: "dm", peerType: "agent", peerId: "agent-1", peerName: "nova" } as Partial<Channel>));
  });
}

/** Presses the avatar, then the item `testId` of its menu. */
async function chooseFromAvatarMenu(testId: string) {
  fireEvent.click(screen.getByTestId("agent-conversation-menu-trigger"));
  fireEvent.click(await screen.findByTestId(testId));
  await waitFor(() => assert.ok(screen.queryByTestId("agent-conversation-menu") === null, "the avatar's menu closed"));
}

test("an agent DM's Call records start_call from the head and from inside the ⋯; its avatar's menu records open_lounge and open_profile", async () => {
  const sent = captureProductEvents();
  setHeadWidth(1200, true);
  await renderAgentDm();
  fireEvent.click(screen.getByTestId("agent-dm-call"));
  await chooseFromAvatarMenu("agent-conversation-menu-lounge");
  await chooseFromAvatarMenu("agent-conversation-menu-profile");
  cleanup();
  setHeadWidth(160, true);
  await renderAgentDm();
  await waitFor(() => assert.ok(screen.getByTestId("channel-header-overflow-trigger")));
  fireEvent.click(screen.getByTestId("channel-header-overflow-trigger"));
  fireEvent.click(await screen.findByTestId("channel-header-overflow-call"));
  await waitFor(() => assert.ok(screen.queryByTestId("channel-header-overflow-menu") === null, "the ⋯ closed"));
  fireEvent.click(screen.getByTestId("channel-header-overflow-trigger"));
  await screen.findByTestId("channel-header-overflow-call");
  assert.ok(screen.queryByTestId("channel-header-overflow-lounge") === null, "the avatar's menu, not a ⋯ item, opens the Lounge");
  await chooseFromAvatarMenu("agent-conversation-menu-lounge");
  const menu = ["conversation_header_action_selected", { action: "open_menu", surface: "header", conversation: "dm", compact: true }];
  assert.deepEqual(await headerEvents(sent), [
    ["conversation_header_action_selected", { action: "start_call", surface: "header", conversation: "dm", compact: false }],
    ["conversation_header_action_selected", { action: "open_lounge", surface: "header", conversation: "dm", compact: false }],
    ["conversation_header_action_selected", { action: "open_profile", surface: "title", conversation: "dm", compact: false }],
    menu,
    ["conversation_header_action_selected", { action: "start_call", surface: "more_menu", conversation: "dm", compact: true }],
    menu,
    ["conversation_header_action_selected", { action: "open_lounge", surface: "header", conversation: "dm", compact: true }],
  ]);
});

// On a phone every conversation head is Back, the name, Search and ⋯ (a pushed page's head has at most two icon
// buttons, raft-design page-structure.md): the rest is in ⋯, the same at every phone width (headFit phoneHeadFold).
const HEAD_BUTTONS = ["channel-topbar-search", "agent-dm-call", "channel-tasks-toggle", "channel-files-toggle", "channel-overflow-trigger", "channel-header-overflow-trigger"];
const headButtons = () => HEAD_BUTTONS.filter((testId) => screen.queryByTestId(testId) !== null);

/** jsdom's Range has no getClientRects, which a truncating title (the details') is measured with once the head has a width. */
function stubRangeRects() {
  Range.prototype.getClientRects = (() => []) as unknown as Range["getClientRects"];
}

/** A phone's width. */
function onPhone() {
  restoreWidth = stubPhoneWidth();
  stubRangeRects();
}

/** Opens the ⋯ and returns its items' test ids and names, in their order. */
async function openMoreMenu() {
  fireEvent.click(screen.getByTestId("channel-header-overflow-trigger"));
  const menu = await screen.findByTestId("channel-header-overflow-menu");
  return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => [item.dataset.testid, item.textContent]);
}

async function chooseFromMoreMenu(testId: string) {
  fireEvent.click(screen.getByTestId(testId));
  await waitFor(() => assert.ok(screen.queryByTestId("channel-header-overflow-menu") === null, "the ⋯ closed"));
}

test("a phone's channel header: Search and ⋯ at 360, 390 and 430; Tasks, Files and the details are in ⋯, open what their buttons did and record more_menu", async () => {
  onPhone();
  phoneHeadAction(null);
  for (const width of [360, 430]) {
    setHeadWidth(width, false);
    await act(async () => {
      renderChat(makeChannel());
    });
    assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-header-overflow-trigger"], `at ${width}px`);
    cleanup();
  }
  const sent = captureProductEvents();
  setHeadWidth(390, false);
  await act(async () => {
    renderChat(makeChannel());
  });
  assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-header-overflow-trigger"]);
  const more = screen.getByTestId("channel-header-overflow-trigger");
  assert.equal(more.getAttribute("aria-label"), "More actions");
  assert.equal(screen.getByTestId("channel-topbar-search").getAttribute("aria-label"), "Search this channel");
  assert.deepEqual(await openMoreMenu(), [
    ["channel-header-overflow-tasks", "Open Tasks"],
    ["channel-header-overflow-files", "Open files"],
    ["channel-header-overflow-settings", "Channel settings"],
  ]);
  assert.equal(screen.getByTestId("channel-header-overflow-menu").getAttribute("aria-label"), "More actions");
  await chooseFromMoreMenu("channel-header-overflow-tasks");
  assert.equal(useChannelSideCardStore.getState().open.tasks, true, "Tasks opened");
  // An open card's item says so by its name, as in a folded window head (the menu has no pressed state).
  assert.deepEqual((await openMoreMenu())[0], ["channel-header-overflow-tasks", "Close Tasks"]);
  await chooseFromMoreMenu("channel-header-overflow-files");
  assert.equal(useChannelSideCardStore.getState().open.files, true, "Files opened");
  fireEvent.click(screen.getByTestId("channel-topbar-search"));
  await openMoreMenu();
  await chooseFromMoreMenu("channel-header-overflow-settings");
  assert.ok(await screen.findByTestId("channel-details"), "the details opened");
  const menu = ["conversation_header_action_selected", { action: "open_menu", surface: "header", conversation: "channel", compact: true }];
  assert.deepEqual(await headerEvents(sent), [
    menu,
    ["channel_tab_selected", { tab: "tasks", surface: "more_menu", was_active: false, compact: true }],
    menu,
    ["channel_tab_selected", { tab: "files", surface: "more_menu", was_active: false, compact: true }],
    ["conversation_header_action_selected", { action: "search", surface: "header", conversation: "channel", compact: true }],
    menu,
    ["conversation_header_action_selected", { action: "open_details", surface: "more_menu", conversation: "channel", compact: true }],
  ]);
});

test("a phone's channel header: its name still opens the details", async () => {
  onPhone();
  const sent = captureProductEvents();
  setHeadWidth(390, false);
  await act(async () => {
    renderChat(makeChannel());
  });
  fireEvent.click(screen.getByTestId("channel-header-title-button"));
  assert.ok(await screen.findByTestId("channel-details"));
  assert.deepEqual(await headerEvents(sent), [
    ["conversation_header_action_selected", { action: "open_details", surface: "title", conversation: "channel", compact: true }],
  ]);
});

test("a phone's DM, agent DM and Lounge headers: Search and ⋯; an agent DM's Call is the ⋯'s first item and records more_menu", async () => {
  onPhone();
  phoneHeadAction(null);
  setHeadWidth(390, false);
  // A DM and a Lounge are not channels: their Search and their details' item have no "channel" in their names.
  const searchName = () => screen.getByTestId("channel-topbar-search").getAttribute("aria-label");
  const cards = [["channel-header-overflow-tasks", "Open Tasks"], ["channel-header-overflow-files", "Open files"], ["channel-header-overflow-settings", "Details and settings"]];
  await act(async () => {
    renderChat(makeChannel({ id: "dm-1", name: "dm-1", type: "dm", peerType: "user", peerId: "user-2", peerName: "ann" } as Partial<Channel>));
  });
  assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-header-overflow-trigger"]);
  assert.equal(searchName(), "Search this conversation");
  assert.deepEqual(await openMoreMenu(), cards);
  cleanup();

  useAgentStore.setState({ agents: [{ id: "agent-1", name: "nova", displayName: "Nova", status: "active" } as Agent] });
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  await act(async () => {
    renderChat(makeChannel({ id: "lounge-1", name: "nova-lounge", loungeAgentId: "agent-1" } as Partial<Channel>));
  });
  assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-header-overflow-trigger"]);
  assert.equal(searchName(), "Search this conversation");
  assert.deepEqual(await openMoreMenu(), cards);
  cleanup();

  const sent = captureProductEvents();
  await renderAgentDm();
  assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-header-overflow-trigger"], "Call folds too");
  assert.ok(screen.getByTestId("agent-conversation-menu-trigger"), "the avatar's menu stays in the head");
  assert.equal(searchName(), "Search this conversation");
  assert.deepEqual(await openMoreMenu(), [["channel-header-overflow-call", "Call"], ...cards]);
  await chooseFromMoreMenu("channel-header-overflow-call");
  assert.deepEqual(await headerEvents(sent), [
    ["conversation_header_action_selected", { action: "open_menu", surface: "header", conversation: "dm", compact: true }],
    ["conversation_header_action_selected", { action: "start_call", surface: "more_menu", conversation: "dm", compact: true }],
  ]);
});

test("not a phone, the row not planned: the header keeps its four buttons however narrow; a Chat object window at a phone's width folds by its own width", async () => {
  setHeadWidth(390, false);
  await act(async () => {
    renderChat(makeChannel());
  });
  assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-tasks-toggle", "channel-files-toggle", "channel-overflow-trigger"]);
  cleanup();

  onPhone();
  const inWindow = { onOpenInMain: () => {}, sideCards: { tasks: false, files: false, onToggle: () => {} } };
  setHeadWidth(700, false);
  await act(async () => {
    renderChat(makeChannel(), inWindow);
  });
  assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-tasks-toggle", "channel-files-toggle", "channel-overflow-trigger"], "a 700px window: room for all");
  cleanup();
  setHeadWidth(240, false);
  await act(async () => {
    renderChat(makeChannel(), inWindow);
  });
  // 240 - 20 - 13 - 56 = 151 of room: Search, Tasks, ⋯ and Open in main window (4 * 32 + 12 = 140).
  await waitFor(() => assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-tasks-toggle", "channel-header-overflow-trigger"]));
});

// A DM and an Agent Lounge are not channels: Search, the details' toggle and the details column's Close are named
// without the word. A channel of any kind (public, private, joint) keeps it.
const HUMAN_DM = { id: "dm-1", name: "dm-1", type: "dm", peerType: "user", peerId: "user-2", peerName: "ann" } as Partial<Channel>;
const names = (...testIds: string[]) => testIds.map((testId) => screen.getByTestId(testId).getAttribute("aria-label"));

test("a desktop header's names: a DM's Search, details toggle and details Close say conversation and details; a public, private and joint channel say channel", async () => {
  stubRangeRects();
  setHeadWidth(1200, true);
  await act(async () => {
    renderChat(makeChannel(HUMAN_DM));
  });
  assert.deepEqual(names("channel-topbar-search", "channel-overflow-trigger"), ["Search this conversation", "Details and settings"]);
  fireEvent.click(screen.getByTestId("channel-overflow-trigger"));
  assert.deepEqual(names("channel-details-close"), ["Close details and settings"]);
  cleanup();

  for (const type of ["channel", "private", "joint"] as const) {
    await act(async () => {
      renderChat(makeChannel({ type } as Partial<Channel>));
    });
    assert.deepEqual(names("channel-topbar-search", "channel-overflow-trigger"), ["Search this channel", "Channel settings"], type);
    fireEvent.click(screen.getByTestId("channel-overflow-trigger"));
    assert.deepEqual(names("channel-details-close"), ["Close channel settings"], type);
    cleanup();
  }
});

test("a folded desktop header's ⋯: a DM's items say conversation and details, and Close details once they are open; a channel's say channel", async () => {
  stubRangeRects();
  // 120px: a DM's head, which has no icon before its name, keeps Search at 160.
  setHeadWidth(120, true);
  await act(async () => {
    renderChat(makeChannel(HUMAN_DM));
  });
  await waitFor(() => assert.ok(screen.getByTestId("channel-header-overflow-trigger")));
  const item = (items: (string | null | undefined)[][], testId: string) => items.find(([id]) => id === testId)?.[1];
  let items = await openMoreMenu();
  assert.equal(item(items, "channel-header-overflow-search"), "Search this conversation");
  assert.equal(item(items, "channel-header-overflow-settings"), "Details and settings");
  await chooseFromMoreMenu("channel-header-overflow-settings");
  assert.equal(item(await openMoreMenu(), "channel-header-overflow-settings"), "Close details and settings");
  cleanup();

  await act(async () => {
    renderChat(makeChannel());
  });
  await waitFor(() => assert.ok(screen.getByTestId("channel-header-overflow-trigger")));
  items = await openMoreMenu();
  assert.equal(item(items, "channel-header-overflow-search"), "Search this channel");
  assert.equal(item(items, "channel-header-overflow-settings"), "Channel settings");
  await chooseFromMoreMenu("channel-header-overflow-settings");
  assert.equal(item(await openMoreMenu(), "channel-header-overflow-settings"), "Close channel settings");
});

// mobile_phone_header_action_v0 (artin, 2026-11-25; the App's PhoneConversationHeaderActionConfig): on a phone the one
// button beside ⋯ is the first its variant names that the head has. `tasks,details`: Tasks, and Details where the head
// has no Tasks (taskChannelWrite headOffersTasks: a public channel read without joining it). The rest is in ⋯ in the
// head's order: Search, Call, Tasks, Files, the details.
function phoneHeadAction(variant: string | null) {
  if (variant === null) setServerFeatureFlagForTests("server-1", MOBILE_PHONE_HEADER_ACTION_FLAG_KEY, false);
  else setServerFeatureFlagForTests("server-1", MOBILE_PHONE_HEADER_ACTION_FLAG_KEY, true, variant);
}

test("phone head, flag on with tasks,details: a channel shows Tasks beside ⋯, which opens the Tasks card from the head; Search, Files and the details are in ⋯", async () => {
  onPhone();
  setHeadWidth(390, false);
  phoneHeadAction("tasks,details");
  const sent = captureProductEvents();
  await act(async () => {
    renderChat(makeChannel());
  });
  assert.deepEqual(headButtons(), ["channel-tasks-toggle", "channel-header-overflow-trigger"]);
  assert.equal(screen.getByTestId("channel-tasks-toggle").getAttribute("aria-label"), "Open Tasks");
  assert.deepEqual(await openMoreMenu(), [
    ["channel-header-overflow-search", "Search this channel"],
    ["channel-header-overflow-files", "Open files"],
    ["channel-header-overflow-settings", "Channel settings"],
  ]);
  await chooseFromMoreMenu("channel-header-overflow-search");
  fireEvent.click(screen.getByTestId("channel-tasks-toggle"));
  assert.equal(useChannelSideCardStore.getState().open.tasks, true, "Tasks opened");
  assert.equal(screen.getByTestId("channel-tasks-toggle").getAttribute("aria-pressed"), "true");
  assert.deepEqual(await headerEvents(sent), [
    ["conversation_header_action_selected", { action: "open_menu", surface: "header", conversation: "channel", compact: true }],
    ["conversation_header_action_selected", { action: "search", surface: "more_menu", conversation: "channel", compact: true }],
    ["channel_tab_selected", { tab: "tasks", surface: "side_card_toggle", was_active: false, compact: true }],
  ]);
});

test("phone head, flag on with tasks,details: a DM and a Lounge show Tasks; an agent DM shows Tasks with Call second in ⋯, as in the App", async () => {
  onPhone();
  setHeadWidth(390, false);
  phoneHeadAction("tasks,details");
  const rest = [
    ["channel-header-overflow-search", "Search this conversation"],
    ["channel-header-overflow-files", "Open files"],
    ["channel-header-overflow-settings", "Details and settings"],
  ];
  await act(async () => {
    renderChat(makeChannel(HUMAN_DM));
  });
  assert.deepEqual(headButtons(), ["channel-tasks-toggle", "channel-header-overflow-trigger"]);
  assert.deepEqual(await openMoreMenu(), rest);
  cleanup();

  useAgentStore.setState({ agents: [{ id: "agent-1", name: "nova", displayName: "Nova", status: "active", runtime: "claude" } as Agent] });
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  await act(async () => {
    renderChat(makeChannel({ id: "lounge-1", name: "nova-lounge", loungeAgentId: "agent-1" } as Partial<Channel>));
  });
  assert.deepEqual(headButtons(), ["channel-tasks-toggle", "channel-header-overflow-trigger"]);
  assert.deepEqual(await openMoreMenu(), rest);
  cleanup();

  await renderAgentDm();
  assert.deepEqual(headButtons(), ["channel-tasks-toggle", "channel-header-overflow-trigger"]);
  assert.deepEqual(await openMoreMenu(), [rest[0], ["channel-header-overflow-call", "Call"], rest[1], rest[2]]);
});

test("phone head, flag on with tasks,details: a public channel read without joining it has no Tasks in its head, so the details show; the name still opens them", async () => {
  onPhone();
  setHeadWidth(390, false);
  phoneHeadAction("tasks,details");
  const sent = captureProductEvents();
  await act(async () => {
    renderChat(makeChannel({ joined: false }));
  });
  assert.deepEqual(headButtons(), ["channel-overflow-trigger", "channel-header-overflow-trigger"]);
  assert.equal(screen.getByTestId("channel-overflow-trigger").getAttribute("aria-label"), "Channel settings");
  // The web lets anyone read a public channel's tasks: they stay in ⋯.
  assert.deepEqual(await openMoreMenu(), [
    ["channel-header-overflow-search", "Search this channel"],
    ["channel-header-overflow-tasks", "Open Tasks"],
    ["channel-header-overflow-files", "Open files"],
  ]);
  await chooseFromMoreMenu("channel-header-overflow-files");
  fireEvent.click(screen.getByTestId("channel-overflow-trigger"));
  assert.ok(await screen.findByTestId("channel-details"), "the details opened");
  assert.equal(screen.getByTestId("channel-overflow-trigger").getAttribute("aria-pressed"), "true");
  assert.deepEqual(await headerEvents(sent), [
    ["conversation_header_action_selected", { action: "open_menu", surface: "header", conversation: "channel", compact: true }],
    ["channel_tab_selected", { tab: "files", surface: "more_menu", was_active: false, compact: true }],
    ["conversation_header_action_selected", { action: "open_details", surface: "header", conversation: "channel", compact: true }],
  ]);
  cleanup();

  // An archived channel the viewer belongs to keeps its Tasks (readable there), as in the App.
  await act(async () => {
    renderChat(makeChannel({ archivedAt: "2026-11-20T00:00:00.000Z" } as Partial<Channel>));
  });
  assert.deepEqual(headButtons(), ["channel-tasks-toggle", "channel-header-overflow-trigger"]);
});

test("phone head while the flag is read: the variant remembered for the server draws its button at once; with none remembered the button's place stays empty, then the answer fills it and is remembered", async () => {
  onPhone();
  setHeadWidth(390, false);
  // Nothing remembered, the flag not read yet: ⋯ with everything in it, and an empty place where the button goes.
  await act(async () => {
    renderChat(makeChannel());
  });
  assert.deepEqual(headButtons(), ["channel-header-overflow-trigger"]);
  assert.ok(screen.queryByTestId("channel-head-primary-placeholder") !== null, "the button's place is kept");
  assert.deepEqual((await openMoreMenu()).map(([testId]) => testId), [
    "channel-header-overflow-search", "channel-header-overflow-tasks", "channel-header-overflow-files", "channel-header-overflow-settings",
  ]);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  // The answer lands: Tasks takes the empty place; nothing that was a button changes.
  await act(async () => {
    phoneHeadAction("tasks,details");
  });
  assert.deepEqual(headButtons(), ["channel-tasks-toggle", "channel-header-overflow-trigger"]);
  assert.ok(screen.queryByTestId("channel-head-primary-placeholder") === null, "the empty place is gone");
  assert.equal(window.localStorage.getItem(phoneHeadActionStorageKey("user-1", "server-1")), "tasks,details");
  cleanup();

  // The next load, the flag not read yet: the remembered variant draws Tasks from the outset.
  resetServerFeatureFlagsForTests();
  await act(async () => {
    renderChat(makeChannel());
  });
  assert.deepEqual(headButtons(), ["channel-tasks-toggle", "channel-header-overflow-trigger"]);
  cleanup();

  // Read off: remembered as off, so the next load draws Search until it is read.
  await act(async () => {
    phoneHeadAction(null);
    renderChat(makeChannel());
  });
  assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-header-overflow-trigger"]);
  assert.equal(window.localStorage.getItem(phoneHeadActionStorageKey("user-1", "server-1")), "");
  cleanup();
  resetServerFeatureFlagsForTests();
  await act(async () => {
    renderChat(makeChannel());
  });
  assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-header-overflow-trigger"]);
});

test("phone head: flag off, or on with no variant or none it knows, keeps Search and ⋯; none leaves ⋯ alone; desktop is unchanged with the flag on", async () => {
  onPhone();
  setHeadWidth(390, false);
  for (const variant of [null, "", "members", "search,tasks"]) {
    phoneHeadAction(variant);
    await act(async () => {
      renderChat(makeChannel());
    });
    assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-header-overflow-trigger"], String(variant));
    cleanup();
  }
  phoneHeadAction("none,tasks");
  await act(async () => {
    renderChat(makeChannel());
  });
  assert.deepEqual(headButtons(), ["channel-header-overflow-trigger"]);
  assert.deepEqual((await openMoreMenu()).map(([testId]) => testId), [
    "channel-header-overflow-search", "channel-header-overflow-tasks", "channel-header-overflow-files", "channel-header-overflow-settings",
  ]);
  cleanup();
  restoreWidth?.();
  restoreWidth = null;

  phoneHeadAction("tasks,details");
  setHeadWidth(1200, true);
  await act(async () => {
    renderChat(makeChannel({ joined: false }));
  });
  assert.deepEqual(headButtons(), ["channel-topbar-search", "channel-tasks-toggle", "channel-files-toggle", "channel-overflow-trigger"]);
});
