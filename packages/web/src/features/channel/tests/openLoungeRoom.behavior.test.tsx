import "../../../../tests/helpers/domSetup";

// Agent Lounge v0: nobody but its agent is a member of a Lounge, so nobody is in its socket room by membership, and
// the messages posted there reach only the connections that asked for the room. The rule: while a Lounge is the
// conversation this person has open, this connection is in its room, however it was opened (its agent's row, a URL, a
// refresh), and again after the socket reconnects or is made anew. One place asks: the open conversation (ChatPanel).
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, test, vi } from "vitest";
import api from "../../../api/client";
import { getSocket, onSocketCreated, resetSocket } from "../../../api/socket";
import { useAgentStore } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import type { User } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import type { Channel } from "../../../store/channelStore";
import { useMessageStore } from "../../../store/messageStore";
import { useServerStore } from "../../../store/serverStore";
import { AGENT_LOUNGE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../../../store/serverFeatureFlags";
import { useTaskStore } from "../../../store/taskStore";
import { useThreadStore } from "../../../store/threadStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { ChatPanel } from "../ChatPanel";

const originalGet = api.get;
const originalPost = api.post;
const originalLoadTasks = useTaskStore.getState().loadTasks;
const originalLoadBilling = useServerStore.getState().loadBilling;
let stopWatchingSockets = () => {};

afterEach(() => {
  cleanup();
  stopWatchingSockets();
  resetSocket();
  api.get = originalGet;
  api.post = originalPost;
  resetServerFeatureFlagsForTests();
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [], channelActivity: {} });
  useAgentStore.setState({ agents: [], agentActivities: {} });
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useServerStore.setState({ current: null, members: [], billing: null, loadBilling: originalLoadBilling });
  useTaskStore.setState({ tasks: [], loadTasks: originalLoadTasks });
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null, initialized: false, loading: false });
  localStorage.clear();
});

const NOVA = { id: "agent-1", name: "nova", displayName: "Nova", status: "active" } as Agent;
const row = (overrides: Partial<Channel>): Channel => ({
  id: "channel-1", serverId: "server-1", name: "general", description: null, type: "channel", joined: true,
  activityMuteSupported: false, createdAt: "2026-07-10T00:00:00.000Z", ...overrides,
});
const DM = row({ id: "dm-1", name: "dm-1", type: "dm", peerType: "agent", peerId: "agent-1", peerName: "nova" } as Partial<Channel>);
/** The Lounge as GET /channels/:id gives it to someone who is not its member: nothing said it is listed, nothing opened it. */
const LOUNGE = row({ id: "lounge-1", name: "_lounge-nova-ab12", loungeAgentId: "agent-1", joined: false });
const GENERAL = row({});

/** Every `emit` of the socket in use, and of any socket made in its place, as [event, first argument]. */
function watchSocketEmits(): Array<[string, unknown]> {
  const emitted: Array<[string, unknown]> = [];
  const watch = (socket: ReturnType<typeof getSocket>) => {
    vi.spyOn(socket, "emit").mockImplementation(((event: string, first: unknown) => {
      emitted.push([event, first]);
      return socket;
    }) as never);
  };
  // Before anything mounts: a socket made later is watched before a mounted panel hears of it.
  stopWatchingSockets = onSocketCreated(watch);
  watch(getSocket());
  return emitted;
}

/** The server accepted a connection of the socket in use: what socket.io tells its `connect` listeners. */
function socketConnects() {
  act(() => {
    for (const listener of getSocket().listeners("connect")) (listener as () => void)();
  });
}

const count = (emitted: Array<[string, unknown]>, event: string, channelId: string) => emitted.filter(([name, id]) => name === event && id === channelId).length;

/** The conversation the route names, as the app's routes mount it, and a way to another one. */
function Routed() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const channel = pathname.includes("/dm/") ? DM : pathname.includes(GENERAL.id) ? GENERAL : LOUNGE;
  return (
    <>
      <button type="button" data-testid="go-to-dm" onClick={() => navigate(`/s/server/dm/${DM.id}`)}>dm</button>
      <ChatPanel key={channel.id} channel={channel} readOnly />
    </>
  );
}

async function openByUrl(path: string) {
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
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useAgentStore.setState({ agents: [NOVA] });
  useChannelStore.setState({ channels: [GENERAL], dmChannels: [DM], loungeChannels: [LOUNGE], channelActivity: {} } as never);
  useTaskStore.setState({ tasks: [], loadTasks: async () => {} } as never);
  await act(async () => {
    render(<MemoryRouter initialEntries={[path]}><Routed /></MemoryRouter>, { wrapper: TestIntlProvider });
    // The open conversation loads the socket module before it asks for its room.
    await vi.dynamicImportSettled();
  });
}

test("a Lounge opened by its URL is joined once, and again when the socket reconnects; leaving it leaves no room and asks for it no more", async () => {
  const emitted = watchSocketEmits();
  await openByUrl(`/s/server/channel/${LOUNGE.id}`);
  assert.equal(screen.queryAllByTestId("lounge-header").length > 0, true, "the Lounge is the open conversation");
  assert.equal(count(emitted, "join:channel", LOUNGE.id), 1, "asked once, by the open conversation");

  socketConnects();
  assert.equal(count(emitted, "join:channel", LOUNGE.id), 2, "a new connection is in no room: asked again");

  // Another conversation: the Lounge is not open any more.
  await act(async () => {
    fireEvent.click(screen.getByTestId("go-to-dm"));
    await vi.dynamicImportSettled();
  });
  assert.equal(screen.queryAllByTestId("lounge-header").length, 0);
  assert.equal(count(emitted, "leave:channel", LOUNGE.id), 0, "its room is not left: rooms are not counted, and it goes with the connection");
  socketConnects();
  assert.equal(count(emitted, "join:channel", LOUNGE.id), 2, "no longer open: not asked for again");
  assert.equal(count(emitted, "join:channel", DM.id), 0, "a DM's room is its people's by membership");
});

test("a socket made in place of the one the Lounge was joined on (the layout makes one as it starts) is asked too", async () => {
  const emitted = watchSocketEmits();
  await openByUrl(`/s/server/channel/${LOUNGE.id}`);
  assert.equal(count(emitted, "join:channel", LOUNGE.id), 1);
  act(() => {
    resetSocket();
    getSocket();
  });
  assert.equal(count(emitted, "join:channel", LOUNGE.id), 2);
  socketConnects();
  assert.equal(count(emitted, "join:channel", LOUNGE.id), 3, "and on its connects from then on");
});

test("opened from its agent's entry it is joined once too: the store keeps the answer, the open conversation asks for the room", async () => {
  const emitted = watchSocketEmits();
  api.post = (async () => ({ data: { channel: LOUNGE, joined: false, canPost: true, listed: false } })) as typeof api.post;
  await act(async () => {
    await useChannelStore.getState().openLounge("agent-1");
    await vi.dynamicImportSettled();
  });
  assert.equal(count(emitted, "join:channel", LOUNGE.id), 0, "kept in the store: not open anywhere yet");
  await openByUrl(`/s/server/channel/${LOUNGE.id}`);
  assert.equal(count(emitted, "join:channel", LOUNGE.id), 1);
});

test("a channel that is not a Lounge asks for no room when opened: its members are in it by membership", async () => {
  const emitted = watchSocketEmits();
  await openByUrl(`/s/server/channel/${GENERAL.id}`);
  assert.equal(emitted.filter(([name]) => name === "join:channel").length, 0);
});
