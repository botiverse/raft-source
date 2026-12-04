import "../../../../tests/helpers/domSetup";
import "../../../../tests/helpers/installResizeObserver";

// Agent Lounge v0, default entry: with the Lounge flag on, an agent that offers a Lounge has ONE sidebar row, its DM
// row. Clicking it opens the agent's Lounge (made the first time); its unread and @ combine the DM and the Lounge, and
// it is selected while either is open. The Lounge's own row is gone (merged in). The private DM is the head's avatar menu
// away, and a link to the DM still opens the DM. With the flag off the sidebar is as before.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, test } from "vitest";
import api from "../../../api/client";
import {
  AGENT_CONVERSATION_SIDE_STORAGE_PREFIX,
  readAgentConversationSide,
  useRememberAgentConversationSide,
} from "../../../components/agent/agentConversationSideMemory";
import type { AgentConversationSide } from "../../channel/AgentConversationHeading";
import { useAppNavigate } from "../../../hooks/useAppNavigate";
import { useAgentStore } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import type { User } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import type { Channel } from "../../../store/channelStore";
import type { DmlessLounge } from "../../../store/agentLoungeRequests";
import { DEFAULT_SIDEBAR_ORDER } from "../../../store/events/serverEvents";
import { useMessageStore } from "../../../store/messageStore";
import { clearAllMarkedUnreadForRead, setScopeMarkedUnread } from "../../../store/markedUnreadStore";
import { __resetLoungeFollowListingForTests, noteLoungeThreadsFollowed } from "../../../store/loungeFollowListing";
import { markRwAnswered, resetRwFreshness } from "../../../store/rwFreshness";
import { useThreadStore } from "../../../store/threadStore";
import type { FollowedThread } from "../../../store/threadStore";
import { useServerStore } from "../../../store/serverStore";
import type { SidebarOrderPreferences } from "../../../store/serverStore";
import { AGENT_LOUNGE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../../../store/serverFeatureFlags";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { SidebarPeerRowBody } from "../rows/SidebarPeerRowBody";
import { Sidebar } from "../Sidebar";

const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };
const originalOpenLounge = useChannelStore.getState().openLounge;
const originalEnsureChannel = useChannelStore.getState().ensureChannel;

afterEach(() => {
  cleanup();
  // A DM list read the listing asked for in one test (debounced 1.5 s) must not land in the next one.
  __resetLoungeFollowListingForTests();
  Object.assign(api, originalApi);
  resetServerFeatureFlagsForTests();
  useChannelStore.setState({
    channels: [], dmChannels: [], loungeChannels: [], dmlessLounges: [], channelActivity: {},
    openLounge: originalOpenLounge, ensureChannel: originalEnsureChannel,
  } as never);
  useAgentStore.setState({ agents: [] });
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  resetRwFreshness();
  clearAllMarkedUnreadForRead();
  useServerStore.setState({ current: null, members: [], sidebarOrder: DEFAULT_SIDEBAR_ORDER } as never);
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null, initialized: false, loading: false });
  localStorage.clear();
});

const NOVA = { id: "agent-1", name: "nova", displayName: "Nova", status: "active", createdAt: "2026-07-10T00:00:00.000Z" } as Agent;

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

const LOUNGE = makeChannel({ id: "lounge-1", name: "nova-lounge", loungeAgentId: "agent-1", joined: true });
const DM = makeChannel({
  id: "dm-1", name: "dm-1", type: "dm", peerType: "agent", peerId: "agent-1", peerName: "nova", peerDisplayName: "Nova",
  lounge: { channelId: "lounge-1", joined: true, unreadCount: 0, mentionCount: 0 },
} as Partial<Channel>);

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function DmLink() {
  const nav = useAppNavigate();
  return <button type="button" data-testid="dm-link" onClick={() => nav.toDm("dm-1")}>link</button>;
}

const openedLounges: string[] = [];

async function renderSidebar({
  flag = true,
  start = "/s/server",
  dms = [DM],
  lounges = [LOUNGE],
  dmless = [],
  agents = [NOVA],
  role = "member",
  order = {},
}: {
  flag?: boolean;
  start?: string;
  dms?: Channel[];
  lounges?: Channel[];
  /** The DM list's Lounges of agents this person has no DM with. */
  dmless?: DmlessLounge[];
  agents?: Agent[];
  role?: string;
  order?: Partial<SidebarOrderPreferences>;
} = {}) {
  openedLounges.length = 0;
  const pending = () => new Promise(() => {});
  Object.assign(api, {
    get: async () => ({ data: {} }),
    post: pending, put: pending, patch: pending, delete: pending,
  });
  useAuthStore.setState({ user: { id: "user-1", name: "owner", displayName: "Owner" } as User, accessToken: "token", refreshToken: "refresh", initialized: true, loading: false });
  useServerStore.setState({
    current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role, plan: "free", hideHumansFromMembers: false, createdAt: "2026-07-10T00:00:00.000Z" },
    servers: [],
    members: [],
    sidebarOrder: { ...DEFAULT_SIDEBAR_ORDER, ...order },
  } as never);
  if (flag) setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useAgentStore.setState({ agents });
  useChannelStore.setState({
    channels: [],
    dmChannels: dms,
    loungeChannels: lounges,
    dmlessLounges: dmless,
    channelActivity: {},
    loading: false,
    dmsLoading: false,
    ensureChannel: async () => null,
    openLounge: async (agentId: string) => {
      openedLounges.push(agentId);
      useChannelStore.setState({ loungeChannels: [LOUNGE] } as never);
      return { channel: LOUNGE, joined: false, canPost: true };
    },
  } as never);
  await act(async () => {
    render(
      <MemoryRouter initialEntries={[start]}>
        <Sidebar />
        <Where />
        <DmLink />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
}

const dmSection = () => screen.getByTestId("sidebar-section-block-dms");
/** The rows of the Direct Messages section that stand for Nova (her DM's, her Lounge's). */
const novaRows = () => [...dmSection().querySelectorAll<HTMLElement>('[data-slot="sidebar-item"]')].filter((row) => /Nova/.test(row.textContent ?? ""));
const loungeRows = () => document.querySelectorAll("[data-sidebar-lounge-row]");
const where = () => screen.getByTestId("where").textContent;

test("flag on: one row for the agent, its DM row; the Lounge has no row of its own", async () => {
  await renderSidebar();
  assert.equal(novaRows().length, 1, "one row for Nova");
  assert.equal(loungeRows().length, 0, "no separate Lounge row");
  assert.ok(within(dmSection()).queryByText("Nova's Lounge") === null);
});

test("flag on: clicking the agent's row opens its Lounge", async () => {
  await renderSidebar();
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"));
  assert.deepEqual(openedLounges, [], "a Lounge the sidebar knows opens directly");
});

test("flag on: the first click on an agent with no Lounge yet makes it, then opens it", async () => {
  const dmWithoutLounge = { ...DM, lounge: undefined } as Channel;
  await renderSidebar({ dms: [dmWithoutLounge], lounges: [] });
  assert.equal(novaRows().length, 1);
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"));
  assert.deepEqual(openedLounges, ["agent-1"]);
});

/** The row's count for one side (SidebarPeerRowBody `dmSideUnread` / `loungeSideUnread`): its number, or null when that side has none. */
const sideCount = (row: HTMLElement, side: "private" | "lounge") => {
  const badge = within(row).queryByTestId(`sidebar-agent-unread-${side}`);
  return badge ? badge.querySelector("[aria-hidden]:not(svg)")?.textContent ?? "" : null;
};

test("flag on, an older server (no `listed`): the row's unread and @ are the DM's and the Lounge's live counts together", async () => {
  await renderSidebar();
  await act(async () => {
    useMessageStore.setState({ unreadCounts: { "dm-1": 2, "lounge-1": 3 }, mentionFlags: { "lounge-1": true } });
  });
  const [row] = novaRows();
  assert.deepEqual([sideCount(row, "private"), sideCount(row, "lounge")], ["2", "3"], "a count per side, together the row's 5");
  assert.ok(within(row).getByTestId("sidebar-agent-mention-marker"), "the Lounge's mention shows on the agent's row");
  await act(async () => {
    useMessageStore.setState({ unreadCounts: { "dm-1": 0, "lounge-1": 4 }, mentionFlags: {} });
  });
  assert.deepEqual([sideCount(novaRows()[0], "private"), sideCount(novaRows()[0], "lounge")], [null, "4"]);
  assert.ok(within(novaRows()[0]).queryByTestId("sidebar-agent-mention-marker") === null);
});

test("flag on: the row is selected while the Lounge or the DM is open", async () => {
  await renderSidebar({ start: "/s/server/channel/lounge-1" });
  assert.equal(novaRows()[0].getAttribute("data-active"), "true", "selected in the Lounge");
  cleanup();
  await renderSidebar({ start: "/s/server/dm/dm-1" });
  assert.equal(novaRows()[0].getAttribute("data-active"), "true", "selected in the DM");
  cleanup();
  await renderSidebar({ start: "/s/server" });
  assert.equal(novaRows()[0].getAttribute("data-active"), null);
});

test("flag on: a link to the DM still opens that DM", async () => {
  await renderSidebar();
  await act(async () => { fireEvent.click(screen.getByTestId("dm-link")); });
  await waitFor(() => assert.equal(where(), "/s/server/dm/dm-1"));
  assert.equal(novaRows()[0].getAttribute("data-active"), "true");
});

test("flag on: a Lounge you were only mentioned in, with no DM row, shows as the agent's row", async () => {
  const mentionedLounge = { ...LOUNGE, joined: false };
  const dmClosed = { ...DM, lounge: { channelId: "lounge-1", joined: false, unreadCount: 1, mentionCount: 1 } } as Channel;
  await renderSidebar({ dms: [dmClosed], lounges: [mentionedLounge], order: { hiddenDmIds: ["dm-1"] } });
  assert.equal(novaRows().length, 1, "one row for Nova");
  assert.ok(within(dmSection()).queryByText("Nova's Lounge") === null, "named after the agent");
  assert.ok(within(novaRows()[0]).getByTestId("sidebar-agent-mention-marker"));
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"));
});

// People are no longer members of a Lounge: the server sends `joined: false` for a person and says in `listed`
// whether the sidebar lists the Lounge (they follow a thread there). Its unread is then the summary's alone.
const followedLounge = (lounge: Partial<NonNullable<Channel["lounge"]>> = {}) => ({
  dms: [{ ...DM, lounge: { channelId: "lounge-1", joined: false, listed: true, unreadCount: 0, mentionCount: 0, ...lounge } } as Channel],
  lounges: [{ ...LOUNGE, joined: false }],
});

/** Every POST from here on is recorded and left pending (the read calls of a row menu). */
function recordPosts(): string[] {
  const posts: string[] = [];
  api.post = ((url: string) => { posts.push(url); return new Promise(() => {}); }) as typeof api.post;
  return posts;
}

const menuItem = (name: string) => screen.queryByRole("menuitem", { name });
// A row's menu mounts its items when it opens: on a loaded jsdom shard that can take longer than the default second.
const MENU_OPEN_TIMEOUT_MS = 5000;
const findMenuItem = (name: string) => screen.findByRole("menuitem", { name }, { timeout: MENU_OPEN_TIMEOUT_MS });
/**
 * Press a menu's item once it is there. The wait is outside `act`: React holds default-priority work scheduled
 * inside an `act` until it ends, so a wait inside it can miss what that work would draw.
 */
const clickMenuItem = async (name: string) => {
  const item = await findMenuItem(name);
  await act(async () => { fireEvent.click(item); });
};
/** The press closed its menu: the next right-click opens a new one. */
const menuClosed = () => waitFor(() => assert.ok(screen.queryByRole("menu") === null, "the menu is closed"), { timeout: MENU_OPEN_TIMEOUT_MS });

/** A followed thread of the Lounge with `unreadCount` unread replies, as the followed-thread list has it. */
const loungeThread = (id: string, unreadCount: number, hasMention = false) => ({
  threadChannelId: id, parentMessageId: `parent-${id}`, parentChannelId: "lounge-1", unreadCount, hasMention, lastReplyAt: null,
}) as FollowedThread;

/** The followed-thread list as the server answered it (from then on it is the Lounge's live unread). */
async function followedThreads(...threads: FollowedThread[]) {
  await act(async () => {
    markRwAnswered("followed");
    useThreadStore.setState({ followedThreads: threads });
  });
}

test("listed, before the followed threads are live: the agent's row adds the summary's unread and @, nothing from the Lounge channel's live count", async () => {
  await renderSidebar(followedLounge({ unreadCount: 3, mentionCount: 1 }));
  assert.ok(novaRows()[0].textContent?.includes("3"), `the threads followed there, got "${novaRows()[0].textContent}"`);
  assert.ok(within(novaRows()[0]).getByTestId("sidebar-agent-mention-marker"));
  // Messages arriving live in the Lounge itself are not unread for a person.
  await act(async () => {
    useMessageStore.setState({ unreadCounts: { "dm-1": 2, "lounge-1": 40 }, mentionFlags: { "lounge-1": true } });
  });
  assert.deepEqual([sideCount(novaRows()[0], "private"), sideCount(novaRows()[0], "lounge")], ["2", "3"], "the DM's 2 and the summary's 3; the channel's 40 is not counted");
});

test("listed, live: a reply in a followed thread raises the row's count and reading the thread lowers it, with no new summary", async () => {
  await renderSidebar(followedLounge({ unreadCount: 3, mentionCount: 1 }));
  const count = () => novaRows()[0].textContent;
  // The list is answered: the live threads replace the snapshot (2 unread replies, not 3 + 2).
  await followedThreads(loungeThread("thread-1", 2));
  assert.ok(count()?.includes("2") && !count()?.includes("3") && !count()?.includes("5"), `live threads, got "${count()}"`);
  assert.ok(within(novaRows()[0]).queryByTestId("sidebar-agent-mention-marker") === null, "the snapshot's mention is gone with it");
  // A reply that mentions them arrives in another followed thread.
  await followedThreads(loungeThread("thread-1", 2), loungeThread("thread-2", 1, true));
  assert.ok(count()?.includes("3"), `one more reply, got "${count()}"`);
  assert.ok(within(novaRows()[0]).getByTestId("sidebar-agent-mention-marker"));
  // They read both threads: nothing left, though the summary still says 3 and a mention.
  await followedThreads(loungeThread("thread-1", 0), loungeThread("thread-2", 0, true));
  assert.ok(!/\d/.test(count() ?? ""), `no count, got "${count()}"`);
  assert.ok(within(novaRows()[0]).queryByTestId("sidebar-agent-mention-marker") === null);
  // What the client counted for the Lounge's own channel is not a person's unread.
  await act(async () => { useMessageStore.setState({ unreadCounts: { "lounge-1": 40 }, mentionFlags: { "lounge-1": true } }); });
  assert.ok(!/\d/.test(count() ?? ""), `still no count, got "${count()}"`);
});

test("listed, still a member (an older membership): the Lounge channel's own unread counts with the followed threads', once", async () => {
  // Top-level unread and no followed thread: the summary's 4 at first, the channel's live 4 once the threads are live.
  const member = followedLounge({ joined: true, unreadCount: 4 });
  await renderSidebar({ dms: member.dms, lounges: [{ ...LOUNGE, joined: true }] });
  await act(async () => { useMessageStore.setState({ unreadCounts: { "lounge-1": 4 } }); });
  assert.ok(novaRows()[0].textContent?.includes("4") && !novaRows()[0].textContent?.includes("8"), `the snapshot alone, got "${novaRows()[0].textContent}"`);
  await followedThreads();
  assert.ok(novaRows()[0].textContent?.includes("4") && !novaRows()[0].textContent?.includes("8"), `the channel's live count, got "${novaRows()[0].textContent}"`);
  await followedThreads(loungeThread("thread-1", 2));
  assert.ok(novaRows()[0].textContent?.includes("6"), `4 top-level and 2 replies, got "${novaRows()[0].textContent}"`);
  await act(async () => { useMessageStore.setState({ unreadCounts: {} }); });
  assert.ok(novaRows()[0].textContent?.includes("2") && !novaRows()[0].textContent?.includes("6"), `the Lounge read, got "${novaRows()[0].textContent}"`);
});

test("following a thread in a Lounge the server does not list yet gives it its row at once", async () => {
  await renderSidebar({ ...followedLounge({ listed: false }), order: { hiddenDmIds: ["dm-1"] } });
  assert.equal(novaRows().length, 0);
  await act(async () => { noteLoungeThreadsFollowed(["lounge-1"]); });
  assert.equal(novaRows().length, 1, "listed without a new DM list");
});

test("a thread the server followed for you there (it shows in the followed-thread list) gives the Lounge its row, kept once read", async () => {
  await renderSidebar({ ...followedLounge({ listed: false }), order: { hiddenDmIds: ["dm-1"] } });
  assert.equal(novaRows().length, 0);
  await followedThreads(loungeThread("thread-1", 1));
  assert.equal(novaRows().length, 1, "listed by the list");
  assert.ok(novaRows()[0].textContent?.includes("1"));
  assert.equal(useChannelStore.getState().dmChannels[0]?.lounge?.listed, true, "kept in the store, as the server will say");
  // Read, and gone from the unread-only list: the row stays.
  await followedThreads();
  assert.equal(novaRows().length, 1);
});

test("listed: true keeps a row for a Lounge you are not a member of; listed: false lists none", async () => {
  // The DM is closed, so the row left for Nova is her Lounge's (drawn as the agent's row).
  await renderSidebar({ ...followedLounge(), order: { hiddenDmIds: ["dm-1"] } });
  assert.equal(novaRows().length, 1, "listed without being joined");
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"));
  cleanup();
  await renderSidebar({ ...followedLounge({ listed: false }), order: { hiddenDmIds: ["dm-1"] } });
  assert.equal(novaRows().length, 0, "the server lists it no more");
  cleanup();
  // An older server sends no `listed`: not joined and not mentioned is no row, as before.
  await renderSidebar({ dms: [{ ...DM, lounge: { channelId: "lounge-1", joined: false } } as Channel], lounges: [{ ...LOUNGE, joined: false }], order: { hiddenDmIds: ["dm-1"] } });
  assert.equal(novaRows().length, 0);
});

test("a Lounge row's menu has no Mute and no Mark as unread, joined or not; Pin and Close stay", async () => {
  for (const setup of [{ ...followedLounge(), order: { hiddenDmIds: ["dm-1"] } }, { dms: [], lounges: [LOUNGE] }]) {
    await renderSidebar(setup);
    await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
    assert.ok(await findMenuItem("Close chat"));
    assert.ok(menuItem("Pin"));
    assert.ok(menuItem("Mute") === null, "no Mute");
    assert.ok(menuItem("Unmute") === null, "nothing muted: no Unmute");
    // What is unread in a Lounge is a thread: the Lounge itself is not marked unread, and with nothing unread there is
    // no read entry either, so the menu starts at an entry, not at a divider.
    assert.ok(menuItem("Mark as unread") === null, "no Mark as unread");
    assert.ok(menuItem("Mark all read") === null && menuItem("Mark as read") === null, "nothing unread: no read entry");
    assert.equal(screen.getByRole("menuitem", { name: "Pin" }).previousElementSibling?.getAttribute("data-slot") ?? null, null, "Pin leads the menu");
    cleanup();
  }
});

test("a Lounge row's menu offers Mark all read while a followed thread there is unread", async () => {
  await renderSidebar({ ...followedLounge(), order: { hiddenDmIds: ["dm-1"] } });
  await followedThreads(loungeThread("thread-1", 2));
  const posts = recordPosts();
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  const read = await findMenuItem("Mark all read");
  assert.ok(menuItem("Mark as unread") === null);
  assert.equal(read.nextElementSibling?.getAttribute("data-slot"), "context-menu-separator", "a divider between it and Pin");
  await act(async () => { fireEvent.click(read); });
  await waitFor(() => assert.ok(posts.includes("/channels/lounge-1/conversation-read-all"), `posted ${posts.join(", ")}`));
});

test("the agent row's menu reads the Lounge as the row shows it: a mention with no count is something to read", async () => {
  // Only a mention there: the row shows its @ and no count, and the menu offers to read it.
  await renderSidebar(followedLounge({ mentionCount: 1 }));
  assert.ok(within(novaRows()[0]).getByTestId("sidebar-agent-mention-marker"), "the summary's mention, no count");
  assert.ok(!/\d/.test(novaRows()[0].textContent ?? ""), `no count, got "${novaRows()[0].textContent}"`);
  const posts = recordPosts();
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  await clickMenuItem("Mark as read");
  await waitFor(() => assert.deepEqual([...posts].sort(), ["/channels/dm-1/read-all", "/channels/lounge-1/conversation-read-all"]));
});

test("the agent row's menu does not take the Lounge channel's own count for unread when the row shows none", async () => {
  await renderSidebar(followedLounge());
  await followedThreads();
  // Messages arriving in the Lounge itself while it was open: not a person's unread, on the row or in its menu.
  await act(async () => { useMessageStore.setState({ unreadCounts: { "lounge-1": 4 }, mentionFlags: { "lounge-1": true } }); });
  assert.ok(!/\d/.test(novaRows()[0].textContent ?? ""), `no count on the row, got "${novaRows()[0].textContent}"`);
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  assert.ok(await findMenuItem("Mark as unread"), "nothing to read: the DM can be marked unread");
  assert.ok(menuItem("Mark as read") === null);
});

test("a Lounge row's menu offers Mark all read for a mention with no count", async () => {
  await renderSidebar({ ...followedLounge({ mentionCount: 1 }), order: { hiddenDmIds: ["dm-1"] } });
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  assert.ok(await findMenuItem("Mark all read"));
});

test("the agent's own row keeps Mark as unread, for the DM", async () => {
  await renderSidebar(followedLounge());
  const posts = recordPosts();
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  await clickMenuItem("Mark as unread");
  await waitFor(() => assert.deepEqual(posts, ["/channels/dm-1/unread"]));
});

test("a Lounge muted before keeps Unmute, so the mute can be undone", async () => {
  await renderSidebar({ dms: [], lounges: [{ ...LOUNGE, joined: false, listed: true, activityMuted: true }] });
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  assert.ok(await findMenuItem("Unmute"));
  assert.ok(menuItem("Mute") === null, "no Mute");
});

test("Mark as read on a Lounge you are not a member of reads it with the threads you follow there", async () => {
  await renderSidebar({ ...followedLounge({ unreadCount: 2 }), order: { hiddenDmIds: ["dm-1"] } });
  const posts = recordPosts();
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  await clickMenuItem("Mark all read");
  await waitFor(() => assert.ok(posts.includes("/channels/lounge-1/conversation-read-all"), `posted ${posts.join(", ")}`));
});

test("Mark as read on the agent's row clears the Lounge's followed threads with the DM", async () => {
  await renderSidebar(followedLounge({ unreadCount: 2 }));
  const posts = recordPosts();
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  // Unread only in the Lounge's summary: the row shows it, so the menu reads it.
  await clickMenuItem("Mark as read");
  await waitFor(() => assert.deepEqual([...posts].sort(), ["/channels/dm-1/read-all", "/channels/lounge-1/conversation-read-all"]));
});

// The DM list's `lounges` (GET /channels/dm?include=lounges): a Lounge listed for a person who has no DM with its
// agent. It gets the row a DM row's listed Lounge gets, and no DM row is made up for it.
const NOVA_DMLESS: DmlessLounge = {
  agentId: "agent-1", peerName: "nova", peerDisplayName: "Nova", peerDescription: null, peerAvatarUrl: "https://cdn.test/nova.png",
  lounge: { channelId: "lounge-1", joined: false, canPost: true, listed: true, unreadCount: 3, mentionCount: 1 },
};

test("a listed Lounge of an agent with no DM has its row, with its counts, and opens the Lounge", async () => {
  await renderSidebar({ dms: [], lounges: [], dmless: [NOVA_DMLESS] });
  assert.equal(novaRows().length, 1, "one row for Nova, with no DM");
  assert.ok(novaRows()[0].textContent?.includes("3"), `the summary's unread, got "${novaRows()[0].textContent}"`);
  assert.ok(within(novaRows()[0]).getByTestId("sidebar-agent-mention-marker"));
  assert.equal(novaRows()[0].getAttribute("data-sidebar-channel-id"), "lounge-1", "the Lounge's row, not a DM's");
  assert.deepEqual(useChannelStore.getState().dmChannels, [], "no DM was made up");
  // Live from the followed threads, as any Lounge.
  await followedThreads(loungeThread("thread-1", 5));
  assert.ok(novaRows()[0].textContent?.includes("5") && !novaRows()[0].textContent?.includes("3"), `live, got "${novaRows()[0].textContent}"`);
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"));
  assert.deepEqual(openedLounges, [], "a Lounge the sidebar knows opens directly");
});

test("such a Lounge's row is a Lounge row's: Mark all read, Pin, Close, and Close hides it", async () => {
  await renderSidebar({ dms: [], lounges: [], dmless: [NOVA_DMLESS] });
  const posts = recordPosts();
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  assert.ok(await findMenuItem("Mark all read"));
  assert.ok(menuItem("Pin"));
  assert.ok(menuItem("Mark as unread") === null && menuItem("Mute") === null);
  await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "Mark all read" })); });
  await waitFor(() => assert.deepEqual(posts, ["/channels/lounge-1/conversation-read-all"]));
  await menuClosed();
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  await clickMenuItem("Close chat");
  assert.deepEqual(useServerStore.getState().sidebarOrder.hiddenDmIds, ["lounge-1"]);
});

test("for an agent the directory does not have, the row is titled and drawn from the entry's peer", async () => {
  await renderSidebar({ dms: [], lounges: [], dmless: [NOVA_DMLESS], agents: [] });
  assert.equal(loungeRows().length, 1, "the Lounge's own row");
  const row = loungeRows()[0] as HTMLElement;
  assert.equal(row.getAttribute("aria-label"), "Nova's Lounge", "the peer's display name");
  assert.ok(row.querySelector('img[src="https://cdn.test/nova.png"]'), "the peer's avatar");
  assert.ok(within(row).getByTestId("sidebar-lounge-unread").textContent?.includes("3"));
  assert.ok(within(row).getByTestId("sidebar-lounge-mention-marker"));
});

test("an unlisted entry, a Guest's empty list and an older server's bare array give no Lounge row", async () => {
  await renderSidebar({ dms: [], lounges: [], dmless: [{ ...NOVA_DMLESS, lounge: { ...NOVA_DMLESS.lounge, listed: false, unreadCount: 0, mentionCount: 0 } }] });
  assert.equal(novaRows().length, 0, "listed: false");
  cleanup();
  await renderSidebar({ dms: [], lounges: [], dmless: [] });
  assert.equal(novaRows().length, 0, "nothing listed");
});

test("an agent with a DM row that carries its Lounge and an entry too has one row, by the DM row's summary", async () => {
  const dmWithLounge = { ...DM, lounge: { channelId: "lounge-1", joined: false, listed: true, unreadCount: 1, mentionCount: 0 } } as Channel;
  const strayEntry = { ...NOVA_DMLESS, lounge: { ...NOVA_DMLESS.lounge, unreadCount: 9 } };
  await renderSidebar({ dms: [dmWithLounge], lounges: [], dmless: [strayEntry] });
  assert.equal(novaRows().length, 1, "one row for Nova");
  assert.equal(loungeRows().length, 0);
  assert.ok(novaRows()[0].textContent?.includes("1") && !novaRows()[0].textContent?.includes("9"), `the DM row's count, got "${novaRows()[0].textContent}"`);
  assert.equal(novaRows()[0].getAttribute("data-sidebar-channel-id"), "dm-1", "the agent's DM row");
});

test("flag off: the DM row opens the DM and the Lounge has no row, as before", async () => {
  await renderSidebar({ flag: false });
  assert.equal(novaRows().length, 1);
  assert.equal(loungeRows().length, 0);
  await act(async () => {
    useMessageStore.setState({ unreadCounts: { "dm-1": 2, "lounge-1": 3 }, mentionFlags: { "lounge-1": true } });
  });
  assert.ok(novaRows()[0].textContent?.includes("2"), "the DM's own count");
  assert.ok(within(novaRows()[0]).queryByTestId("sidebar-agent-mention-marker") === null);
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/dm/dm-1"));
  assert.deepEqual(openedLounges, []);
});

test("a Guest: the DM row opens the DM, as before", async () => {
  await renderSidebar({ role: "guest" });
  assert.equal(novaRows().length, 1);
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/dm/dm-1"));
});

test("flag on: Close on the agent's row hides its DM and its Lounge, so the Lounge does not take the row's place", async () => {
  await renderSidebar();
  await act(async () => { fireEvent.contextMenu(novaRows()[0]); });
  await clickMenuItem("Close chat");
  assert.deepEqual([...useServerStore.getState().sidebarOrder.hiddenDmIds].sort(), ["dm-1", "lounge-1"]);
  assert.equal(novaRows().length, 0);
});

// Remembered side (tygg): the agent's row reopens the side last open for that agent, per person, server and agent in
// this browser; written wherever the conversation is shown (ChatPanel's useRememberAgentConversationSide).
const SIDE_KEY = `${AGENT_CONVERSATION_SIDE_STORAGE_PREFIX}user-1:server-1:agent-1`;

/** Shows Nova's `side` as ChatPanel does, as the signed-in person of the rendered sidebar. */
function view(side: AgentConversationSide) {
  renderHook(() => useRememberAgentConversationSide("agent-1", side)).unmount();
}

test("remembered side: first click opens the Lounge; after viewing the DM the row opens the DM; after the Lounge again, the Lounge", async () => {
  await renderSidebar();
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"), "nothing remembered: the Lounge");

  view("private");
  assert.equal(localStorage.getItem(SIDE_KEY), "private");
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/dm/dm-1"), "the DM was open last: the DM");
  assert.deepEqual(openedLounges, []);

  view("lounge");
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"), "the Lounge was open last: the Lounge");
});

test("unread on one side: the row's count says which (lock: the DM, sofa: the Lounge) and the row still opens the side remembered", async () => {
  // An App bot's notices (Vault, Stamp) are in your DM with it; its Lounge is empty. The row's bare 1 opened the
  // empty Lounge and hid where the 1 was (#proj-desktop:#59). The count now says where; the click is not redirected.
  const VAULT = { ...NOVA, managedByAppInstallId: "install-1", managedByApp: { name: "Vault" } } as Agent;
  await renderSidebar({ agents: [VAULT] });
  await act(async () => { useMessageStore.setState({ unreadCounts: { "dm-1": 3 } }); });
  assert.equal(sideCount(novaRows()[0], "private"), "3", "the DM's count, after a lock");
  assert.equal(sideCount(novaRows()[0], "lounge"), null, "no Lounge count");
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"), "nothing remembered: the Lounge, as before");

  view("private");
  await act(async () => { useMessageStore.setState({ unreadCounts: { "dm-1": 0, "lounge-1": 2 } }); });
  assert.equal(sideCount(novaRows()[0], "private"), null);
  assert.equal(sideCount(novaRows()[0], "lounge"), "2", "the Lounge's count, after the sofa");
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/dm/dm-1"), "the DM was open last: the DM, though the unread is in the Lounge");
});

test("unread on both sides: two counts side by side, the DM's first; none: no count", async () => {
  await renderSidebar();
  await act(async () => { useMessageStore.setState({ unreadCounts: { "dm-1": 1, "lounge-1": 2 } }); });
  const [row] = novaRows();
  assert.equal(sideCount(row, "private"), "1");
  assert.equal(sideCount(row, "lounge"), "2");
  const badges = [...row.querySelectorAll("[data-testid^=sidebar-agent-unread-]")].map((el) => el.getAttribute("data-testid"));
  assert.deepEqual(badges, ["sidebar-agent-unread-private", "sidebar-agent-unread-lounge"]);
  assert.match(row.textContent ?? "", /1 unread in Private chat/, "each count names its side for a screen reader");

  await act(async () => { useMessageStore.setState({ unreadCounts: {} }); });
  assert.equal(sideCount(novaRows()[0], "private"), null);
  assert.equal(sideCount(novaRows()[0], "lounge"), null);
});

test("unread that belongs to neither side: the plain total with no icon, said as \"N unread\"; grey when muted", () => {
  // The sidebar's own rows add up the two sides, so only the row body can be given such a total.
  const body = (unread: number, activityMuted = false) => (
    <TestIntlProvider>
      <SidebarPeerRowBody
        avatar={null} displayName="Nova" description={null} hasDraft={false} agentMeta={null}
        unread={unread} dmSideUnread={0} loungeSideUnread={0} activityMuted={activityMuted}
      />
    </TestIntlProvider>
  );
  const view = render(body(3));
  const total = view.getByTestId("sidebar-agent-unread-total");
  assert.equal(total.querySelector("[aria-hidden]")?.textContent, "3");
  assert.equal(total.querySelector(".sr-only")?.textContent, "3 unread");
  assert.ok(total.querySelector("svg") === null, "no side icon");
  assert.ok(view.queryByTestId("sidebar-agent-unread-private") === null);
  assert.ok(view.queryByTestId("sidebar-agent-unread-lounge") === null);
  const slot = total.getAttribute("data-slot");

  view.rerender(body(120, true));
  const muted = view.getByTestId("sidebar-agent-unread-total");
  assert.equal(muted.querySelector("[aria-hidden]")?.textContent, "99+");
  assert.equal(muted.querySelector(".sr-only")?.textContent, "120 unread");
  assert.notEqual(muted.getAttribute("data-slot"), slot, "muted: the grey meta number, not the count sticker");

  view.rerender(body(0));
  assert.ok(view.queryByTestId("sidebar-agent-unread-total") === null);
});

test("a DM marked unread with nothing counted: the quiet dot; the row opens the side remembered", async () => {
  await renderSidebar();
  await act(async () => { setScopeMarkedUnread("dm-1", true); });
  assert.ok(within(novaRows()[0]).getByTestId("sidebar-marked-unread-dot"));
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"));
});

test("remembered side: a value it can't read opens the Lounge", async () => {
  localStorage.setItem(SIDE_KEY, "{\"side\":\"private\"}");
  await renderSidebar();
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"));
});

test("remembered side: private, but no DM with the agent, opens (makes) the Lounge", async () => {
  localStorage.setItem(SIDE_KEY, "private");
  // Only the Lounge is listed (joined), drawn as the agent's row; there is no DM.
  await renderSidebar({ dms: [], lounges: [LOUNGE] });
  assert.equal(novaRows().length, 1);
  await act(async () => { fireEvent.click(novaRows()[0]); });
  await waitFor(() => assert.equal(where(), "/s/server/channel/lounge-1"));
});

test("remembered side: kept per person, server and agent", () => {
  localStorage.setItem(SIDE_KEY, "private");
  assert.equal(readAgentConversationSide("user-1", "server-1", "agent-1"), "private");
  assert.equal(readAgentConversationSide("user-2", "server-1", "agent-1"), "lounge");
  assert.equal(readAgentConversationSide("user-1", "server-2", "agent-1"), "lounge");
  assert.equal(readAgentConversationSide("user-1", "server-1", "agent-2"), "lounge");
  assert.equal(readAgentConversationSide(null, "server-1", "agent-1"), "lounge");
});
