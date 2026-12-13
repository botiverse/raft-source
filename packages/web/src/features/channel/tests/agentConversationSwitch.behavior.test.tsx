import "../../../../tests/helpers/domSetup";

// Agent Lounge v0 (#proj-chat:#39 "B1"): in an agent DM's head and its Lounge's the avatar is a menu button, its
// corner mark saying which side is open; the menu lists the agent's two conversations (who can see each, the open one
// checked, the other one's unread) and View profile. One line under the name says who can see the conversation (the
// Lounge's own notice strip goes). Choosing the other side goes to that conversation. No Lounge | Private switch at the
// end of the head. With the Lounge flag off both heads are as before.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, test } from "vitest";
import api from "../../../api/client";
import { AGENT_CONVERSATION_SIDE_STORAGE_PREFIX, readAgentConversationSide } from "../../../components/agent/agentConversationSideMemory";
import { useAgentStore } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import type { User } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import type { Channel } from "../../../store/channelStore";
import { markRwAnswered, resetRwFreshness } from "../../../store/rwFreshness";
import { useThreadStore } from "../../../store/threadStore";
import { useMessageStore } from "../../../store/messageStore";
import { useProfileStore } from "../../../store/profileStore";
import { useServerStore } from "../../../store/serverStore";
import { AGENT_LOUNGE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../../../store/serverFeatureFlags";
import { useTaskStore } from "../../../store/taskStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { ChatPanel } from "../ChatPanel";

const originalGet = api.get;
const originalOpenLounge = useChannelStore.getState().openLounge;
const originalOpenDM = useChannelStore.getState().openDM;

afterEach(() => {
  cleanup();
  api.get = originalGet;
  resetServerFeatureFlagsForTests();
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [], channelActivity: {}, openLounge: originalOpenLounge, openDM: originalOpenDM });
  useAgentStore.setState({ agents: [], agentActivities: {} });
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  resetRwFreshness();
  useServerStore.setState({ current: null, members: [] });
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null, initialized: false, loading: false });
  useProfileStore.getState().closeProfile();
  localStorage.clear();
});

const NOVA = { id: "agent-1", name: "nova", displayName: "Nova", status: "active" } as Agent;

function makeChannel(overrides: Partial<Channel>): Channel {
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

const DM = makeChannel({ id: "dm-1", name: "dm-1", type: "dm", peerType: "agent", peerId: "agent-1", peerName: "nova" } as Partial<Channel>);
const LOUNGE = makeChannel({ id: "lounge-1", name: "nova-lounge", loungeAgentId: "agent-1" });

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

const openedLounges: string[] = [];

/** The conversation the route names, as the app's routes mount it: another route is another ChatPanel. */
function Routed() {
  const channel = useLocation().pathname.includes("/dm/") ? DM : LOUNGE;
  return <ChatPanel key={channel.id} channel={channel} readOnly />;
}

async function renderChat(channel: Channel, { lounge, dmListed = true, routed = false }: { lounge: boolean; dmListed?: boolean; routed?: boolean }) {
  openedLounges.length = 0;
  api.get = (async (url: string) => {
    if (url.endsWith("/members")) return { data: { humans: [], agents: [] } };
    if (url.endsWith("/notification-settings")) return { data: { activityMuted: false } };
    return { data: {} };
  }) as typeof api.get;
  useAuthStore.setState({ user: { id: "user-1", name: "owner", displayName: "Owner" } as User, accessToken: "token", refreshToken: "refresh", initialized: true, loading: false });
  useServerStore.setState({
    current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role: "member", plan: "free", hideHumansFromMembers: false, createdAt: "2026-07-10T00:00:00.000Z" },
    members: [],
    billing: null,
    loadBilling: async () => {},
  } as never);
  if (lounge) setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useAgentStore.setState({ agents: [NOVA] });
  useChannelStore.setState({
    channels: [],
    dmChannels: dmListed ? [DM] : [],
    loungeChannels: [LOUNGE],
    channelActivity: { [channel.id]: null },
    openLounge: async (agentId: string) => {
      openedLounges.push(agentId);
      return { channel: LOUNGE, joined: true, canPost: true };
    },
  } as never);
  useTaskStore.setState({ tasks: [], currentChannelId: channel.id, loadTasks: async () => {} } as never);
  const start = channel.type === "dm" ? `/s/server/dm/${channel.id}` : `/s/server/channel/${channel.id}`;
  await act(async () => {
    render(
      <MemoryRouter initialEntries={[start]}>
        {routed ? <Routed /> : <ChatPanel channel={channel} readOnly />}
        <Where />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
}

const trigger = () => screen.getByTestId("agent-conversation-menu-trigger");
const checked = (testId: string) => screen.getByTestId(testId).getAttribute("aria-checked");

/** Presses the avatar and waits for its menu. */
async function openMenu() {
  fireEvent.click(trigger());
  return screen.findByTestId("agent-conversation-menu");
}

/** Presses the avatar, then the item `testId` of its menu. */
async function chooseFromMenu(testId: string) {
  await openMenu();
  await act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
}

test("an agent DM's head: the avatar is a menu button marked Private, who can see it under the name, no switch", async () => {
  await renderChat(DM, { lounge: true });
  assert.ok(screen.getByRole("button", { name: "Private chat with Nova. Switch between Lounge and private chat" }) === trigger());
  assert.equal(trigger().getAttribute("aria-haspopup"), "menu");
  assert.equal(trigger().getAttribute("aria-expanded"), "false");
  assert.equal(trigger().querySelector('[data-testid="agent-conversation-avatar-mark"]')?.getAttribute("data-side"), "private", "the corner mark is the lock");
  assert.equal(screen.getByTestId("agent-conversation-audience").textContent, "Only you and Nova can see this.");
  assert.ok(screen.queryByTestId("agent-conversation-switch") === null && screen.queryByRole("radiogroup") === null, "no switch at the end of the head");
  assert.ok(screen.queryByTestId("agent-dm-open-lounge") === null, "no Lounge button either");

  const menu = await openMenu();
  assert.equal(menu.getAttribute("role"), "menu");
  assert.equal(menu.getAttribute("aria-label"), "Lounge or private chat with Nova");
  assert.equal(trigger().getAttribute("aria-expanded"), "true");
  assert.deepEqual(
    screen.getAllByRole("menuitemradio").map((item) => [item.getAttribute("data-testid"), item.getAttribute("aria-checked"), item.textContent]),
    [
      ["agent-conversation-menu-lounge", "false", "LoungeMembers and agents of this server can take part."],
      ["agent-conversation-menu-private", "true", "Private chatOnly you and Nova can see this."],
    ],
    "the two sides, who can see each, the open one checked",
  );
  assert.deepEqual(screen.getAllByRole("menuitem").map((item) => item.textContent), ["View profile"]);
});

test("choosing Lounge in an agent DM's menu opens the agent's Lounge", async () => {
  await renderChat(DM, { lounge: true });
  await chooseFromMenu("agent-conversation-menu-lounge");
  await waitFor(() => assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/lounge-1"));
  assert.deepEqual(openedLounges, ["agent-1"]);
});

test("a Lounge's head: the avatar's menu on Lounge, who can see it under the name instead of the notice strip", async () => {
  await renderChat(LOUNGE, { lounge: true });
  assert.ok(screen.getByRole("button", { name: "Nova's Lounge. Switch between Lounge and private chat" }) === trigger());
  assert.equal(trigger().querySelector('[data-testid="agent-conversation-avatar-mark"]')?.getAttribute("data-side"), "lounge", "the corner mark is the Lounge's");
  assert.equal(screen.getByTestId("agent-conversation-audience").textContent, "Members and agents of this server can take part.");
  assert.ok(screen.queryByTestId("lounge-audience-notice") === null, "no notice strip");
  assert.ok(screen.queryByTestId("agent-conversation-switch") === null, "no switch at the end of the head");
  await openMenu();
  assert.equal(checked("agent-conversation-menu-lounge"), "true");
  assert.equal(checked("agent-conversation-menu-private"), "false");
});

test("choosing the side that is open closes the menu and goes nowhere", async () => {
  await renderChat(LOUNGE, { lounge: true });
  await chooseFromMenu("agent-conversation-menu-lounge");
  await waitFor(() => assert.ok(screen.queryByTestId("agent-conversation-menu") === null, "the menu closed"));
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/lounge-1");
  assert.deepEqual(openedLounges, []);
});

// The button is the first thing in the title area and keeps its width; the name row and the line under it are what
// give way. A status changing length (Online, Working, a tool call…) leaves the button where it is.
function buttonSlot() {
  const button = trigger();
  const heading = screen.getByTestId("agent-conversation-heading");
  return {
    button,
    beforeHeading: button.parentElement === heading.parentElement && button.nextElementSibling === heading,
    classes: button.className,
    titleAreaClasses: heading.parentElement?.className ?? "",
  };
}

test("the avatar's button keeps its width before the name, in both heads", async () => {
  for (const channel of [LOUNGE, DM]) {
    await renderChat(channel, { lounge: true });
    const slot = buttonSlot();
    assert.ok(slot.beforeHeading, `${channel.id}: the button stands right before the name`);
    assert.ok(slot.classes.split(/\s+/).includes("shrink-0"), `${channel.id}: the button keeps its width`);
    assert.ok(slot.titleAreaClasses.split(/\s+/).includes("min-w-0"), `${channel.id}: the title area gives way`);
    assert.ok(screen.getByTestId("agent-conversation-audience").classList.contains("truncate"), `${channel.id}: who can see it truncates`);
    assert.ok(screen.getByTestId("agent-conversation-heading").querySelector('[role="radio"], [role="radiogroup"]') === null, `${channel.id}: nothing after the name`);
    cleanup();
  }
});

test("a status changing length leaves the avatar's button where it is", async () => {
  await renderChat(DM, { lounge: true });
  const before = buttonSlot();
  const heading = screen.getByTestId("agent-conversation-heading");
  assert.ok(heading.textContent?.includes("Likely online"));
  act(() => {
    useAgentStore.setState({ agentActivities: { "agent-1": { activity: "working", activityDetail: "Running pnpm --filter @botiverse/raft-web test:dom", detailKind: "tool" } } } as never);
  });
  assert.ok(heading.textContent?.includes("Running pnpm --filter @botiverse/raft-web test:dom"), "the status changed");
  const after = buttonSlot();
  assert.ok(after.button === before.button, "the same button, not remounted");
  assert.deepEqual({ ...after, button: null }, { ...before, button: null }, "same slot, same classes");
  // The status lives in the name row, which truncates; the button is outside it.
  // The innermost span with the words (the dot and the words are grouped in one span, #proj-raft-ui:#335).
  const status = [...heading.querySelectorAll("span")].filter((node) => node.textContent === "Running pnpm --filter @botiverse/raft-web test:dom").at(-1);
  assert.ok(status && !after.button.contains(status));
  assert.ok(status.classList.contains("truncate") && status.classList.contains("min-w-0"), "the status truncates");
});

test("choosing Private chat in a Lounge's menu goes to your DM with the agent, opening one when you have none", async () => {
  await renderChat(LOUNGE, { lounge: true });
  await chooseFromMenu("agent-conversation-menu-private");
  await waitFor(() => assert.equal(screen.getByTestId("where").textContent, "/s/server/dm/dm-1"));
  cleanup();

  const opened: string[] = [];
  await renderChat(LOUNGE, { lounge: true, dmListed: false });
  useChannelStore.setState({ openDM: async (agentId: string) => {
    opened.push(agentId);
    return { ...DM, id: "dm-new" };
  } } as never);
  await chooseFromMenu("agent-conversation-menu-private");
  await waitFor(() => assert.equal(screen.getByTestId("where").textContent, "/s/server/dm/dm-new"));
  assert.deepEqual(opened, ["agent-1"]);
});

test("View profile in the menu opens the agent's profile, as the avatar does in every other head", async () => {
  await renderChat(LOUNGE, { lounge: true });
  await chooseFromMenu("agent-conversation-menu-profile");
  const { profileType, profileId } = useProfileStore.getState();
  assert.deepEqual([profileType, profileId], ["agent", "agent-1"]);
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/lounge-1", "the conversation stays");
});

test("with the Lounge flag off both heads are as before: the avatar opens the profile, no line under the name, the Lounge keeps its strip", async () => {
  await renderChat(DM, { lounge: false });
  assert.ok(screen.queryByTestId("agent-conversation-menu-trigger") === null, "no menu button");
  assert.ok(screen.queryByTestId("agent-conversation-audience") === null, "no line under the name");
  assert.ok(screen.queryByTestId("agent-dm-open-lounge") === null, "no Lounge button");
  cleanup();
  await renderChat(LOUNGE, { lounge: false });
  assert.ok(screen.queryByTestId("agent-conversation-menu-trigger") === null, "no menu button");
  assert.ok(screen.queryByTestId("agent-conversation-audience") === null, "no line under the name");
  assert.ok(screen.getByTestId("lounge-audience-notice"));
  fireEvent.click(screen.getByRole("button", { name: "Nova" }));
  assert.equal(useProfileStore.getState().profileId, "agent-1", "the avatar opens the profile");
});

test("the other conversation's unread shows as the count on its menu item and on the switcher, said in words", async () => {
  // In the Lounge: your DM with the agent has 3 unread (the sidebar's agent row still counts them).
  useMessageStore.setState({ unreadCounts: { "dm-1": 3, "lounge-1": 7 } });
  await renderChat(LOUNGE, { lounge: true });
  assert.equal(trigger().querySelector('[data-testid="agent-conversation-menu-trigger-count"]')?.textContent, "3", "the count sticker on the switcher");
  assert.equal(document.getElementById(trigger().getAttribute("aria-describedby") ?? "")?.textContent, "3 unread in Private chat", "said to a screen reader on the button, with the side");
  await openMenu();
  const privateItem = screen.getByTestId("agent-conversation-menu-private");
  const loungeItem = screen.getByTestId("agent-conversation-menu-lounge");
  assert.equal(privateItem.querySelector('[data-testid="agent-conversation-menu-unread"]')?.textContent, "33 unread", "the count, and the same as words for a screen reader");
  assert.ok(loungeItem.querySelector('[data-testid="agent-conversation-menu-unread"]') === null, "the open side shows none");
  assert.match(privateItem.querySelector('[data-testid="agent-conversation-menu-unread"]')?.className ?? "", /\bbg-attention\b/, "pink, like every unread count");
  cleanup();

  // In the DM: the Lounge's live count; none once it is read.
  useMessageStore.setState({ unreadCounts: { "dm-1": 3, "lounge-1": 2 } });
  await renderChat(DM, { lounge: true });
  assert.equal(screen.getByTestId("agent-conversation-menu-trigger-count").textContent, "2");
  assert.equal(screen.getByTestId("agent-conversation-menu-trigger-unread").textContent, "2 unread in the Lounge");
  await openMenu();
  assert.equal(screen.getByTestId("agent-conversation-menu-lounge").querySelector('[data-testid="agent-conversation-menu-unread"]')?.textContent, "22 unread");
  assert.ok(screen.getByTestId("agent-conversation-menu-private").querySelector('[data-testid="agent-conversation-menu-unread"]') === null);
  const button = trigger();
  act(() => useMessageStore.setState({ unreadCounts: { "dm-1": 0, "lounge-1": 0 } }));
  assert.ok(screen.queryByTestId("agent-conversation-menu-unread") === null, "0 unread: no count");
  assert.ok(screen.queryByTestId("agent-conversation-menu-trigger-count") === null, "0 unread: no sticker on the switcher");
  assert.ok(trigger() === button, "the same button: not drawn anew as the count goes");
  assert.ok(!trigger().hasAttribute("aria-describedby"), "0 unread: nothing said");
});

test("in the DM, a Lounge the client has no live count for reads the DM row's summary; a muted Lounge counts nothing", async () => {
  const dmWithSummary = { ...DM, lounge: { channelId: "lounge-1", unreadCount: 4, mentionCount: 0, joined: true } } as Channel;
  await renderChat(dmWithSummary, { lounge: true });
  act(() => useChannelStore.setState({ dmChannels: [dmWithSummary] }));
  assert.equal(screen.getByTestId("agent-conversation-menu-trigger-unread").textContent, "4 unread in the Lounge");
  await openMenu();
  assert.equal(screen.getByTestId("agent-conversation-menu-unread").textContent, "44 unread");
  cleanup();
  useMessageStore.setState({ unreadCounts: { "lounge-1": 5 } });
  await renderChat(DM, { lounge: true });
  act(() => useChannelStore.setState({ loungeChannels: [{ ...LOUNGE, activityMuted: true }] }));
  assert.ok(screen.queryByTestId("agent-conversation-menu-trigger-count") === null, "a muted Lounge counts nothing");
  await openMenu();
  assert.ok(screen.queryByTestId("agent-conversation-menu-unread") === null, "a muted Lounge counts nothing");
});

test("in the DM, a Lounge the server lists by `listed` counts the threads followed there, never the Lounge channel's live count", async () => {
  // People are not members of a Lounge then. The summary counts those threads until the client has them live.
  const dmWithSummary = { ...DM, lounge: { channelId: "lounge-1", joined: false, listed: true, unreadCount: 4, mentionCount: 0 } } as Channel;
  useMessageStore.setState({ unreadCounts: { "lounge-1": 9 } });
  await renderChat(dmWithSummary, { lounge: true });
  act(() => useChannelStore.setState({ dmChannels: [dmWithSummary], loungeChannels: [{ ...LOUNGE, joined: false }] }));
  const said = () => screen.queryByTestId("agent-conversation-menu-trigger-unread")?.textContent ?? null;
  assert.equal(said(), "4 unread in the Lounge", "the summary's 4, not the channel's 9");
  // Live: one followed thread with 2 unread replies replaces the snapshot; read, nothing is left.
  const thread = (unreadCount: number) => ({ threadChannelId: "thread-1", parentMessageId: "message-1", parentChannelId: "lounge-1", unreadCount, lastReplyAt: null });
  act(() => {
    markRwAnswered("followed");
    useThreadStore.setState({ followedThreads: [thread(2)] } as never);
  });
  assert.equal(said(), "2 unread in the Lounge");
  await openMenu();
  assert.equal(screen.getByTestId("agent-conversation-menu-lounge").querySelector('[data-testid="agent-conversation-menu-unread"]')?.textContent, "22 unread");
  act(() => useThreadStore.setState({ followedThreads: [thread(0)] } as never));
  assert.ok(screen.queryByTestId("agent-conversation-menu-unread") === null, "nothing unread in the threads followed");
  assert.ok(screen.queryByTestId("agent-conversation-menu-trigger-count") === null, "no count on the switcher");
});

test("the side shown is remembered for the agent's sidebar row; nothing with the Lounge flag off", async () => {
  const side = () => readAgentConversationSide("user-1", "server-1", "agent-1");
  await renderChat(DM, { lounge: false });
  assert.ok(!Object.keys(localStorage).some((key) => key.startsWith(AGENT_CONVERSATION_SIDE_STORAGE_PREFIX)), "no menu, nothing kept");
  cleanup();
  await renderChat(DM, { lounge: true });
  assert.equal(side(), "private");
  cleanup();
  await renderChat(LOUNGE, { lounge: true });
  assert.equal(side(), "lounge");
});

test("switching through the menu shows the other head, remembers that side and gives its button the focus back", async () => {
  const side = () => readAgentConversationSide("user-1", "server-1", "agent-1");
  await renderChat(LOUNGE, { lounge: true, routed: true });
  assert.equal(trigger().getAttribute("data-side"), "lounge");
  assert.equal(side(), "lounge");
  const loungeButton = trigger();

  await chooseFromMenu("agent-conversation-menu-private");
  await waitFor(() => assert.equal(trigger().getAttribute("data-side"), "private"));
  assert.equal(screen.getByTestId("where").textContent, "/s/server/dm/dm-1");
  assert.equal(side(), "private", "the agent's sidebar row reopens Private chat");
  assert.ok(trigger() !== loungeButton && !loungeButton.isConnected, "another route: a new head and a new button");
  await waitFor(() => assert.ok(document.activeElement === trigger(), "focus is on the new head's button, not lost with the old one"));
  assert.ok(screen.queryByTestId("agent-conversation-menu") === null, "the menu is closed");

  await chooseFromMenu("agent-conversation-menu-lounge");
  await waitFor(() => assert.equal(trigger().getAttribute("data-side"), "lounge"));
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/lounge-1");
  assert.equal(side(), "lounge");
  await waitFor(() => assert.ok(document.activeElement === trigger()));
});

test("a head opened any other way leaves the focus where it is", async () => {
  await renderChat(DM, { lounge: true });
  assert.ok(document.activeElement !== trigger(), "the sidebar, a link or a reload does not focus the avatar");
});
