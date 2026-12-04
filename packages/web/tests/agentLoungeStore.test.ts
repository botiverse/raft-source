/**
 * Agent Lounge v0: a Lounge is a public channel on the wire (`type:
 * "channel"`, named `<agent>-lounge`) that carries `loungeAgentId`. The store
 * keeps it in its own slice so nothing that lists `channels` (the sidebar's
 * channel list, ⌘K, forward targets, browse) can show it, whichever way the
 * row arrives: a realtime event, a list, a single read, the open call.
 */
import assert from "node:assert/strict";
import { AxiosError } from "axios";
import api from "../src/api/client";
import { canReactInChannel, canToggleActivityMute, hydrateChannels, hydrateDmChannels, isLoungeChannel, patchChannel, removeChannel } from "../src/store/channelDomain";
import type { ChannelDomainState } from "../src/store/channelDomain";
import { createChannelRealtimeBindings } from "../src/store/channelRealtimeSync";
import { useChannelStore } from "../src/store/channelStore";
import type { ApiChannel } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";

const SERVER_ID = "server-lounge";
const originalPost = api.post;
const originalGet = api.get;

function loungeRow(overrides: Partial<ApiChannel> = {}): ApiChannel {
  return {
    id: "lounge-bugen",
    serverId: SERVER_ID,
    name: "bugen-lounge",
    description: null,
    type: "channel",
    createdAt: "2026-11-01T00:00:00.000Z",
    joined: false,
    loungeAgentId: "agent-bugen",
    ...overrides,
  };
}

function generalRow(): ApiChannel {
  return {
    id: "channel-general",
    serverId: SERVER_ID,
    name: "general",
    description: null,
    type: "channel",
    createdAt: "2026-10-01T00:00:00.000Z",
    joined: true,
    loungeAgentId: null,
  };
}

function emptyState(): ChannelDomainState {
  return { channels: [], dmChannels: [], loungeChannels: [], channelActivity: {}, channelLocalMembership: {} };
}

afterEach(() => {
  api.post = originalPost;
  api.get = originalGet;
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("only a row naming its agent is a Lounge", () => {
  assert.equal(isLoungeChannel(loungeRow()), true);
  assert.equal(isLoungeChannel(generalRow()), false);
  assert.equal(isLoungeChannel({ loungeAgentId: "" }), false);
  assert.equal(isLoungeChannel({}), false);
});

test("a patched Lounge goes to the Lounge slice, never to the channel list", () => {
  const next = patchChannel(patchChannel(emptyState(), generalRow()), loungeRow());
  assert.deepEqual(next.channels.map((c) => c.id), ["channel-general"]);
  assert.deepEqual(next.loungeChannels?.map((c) => c.id), ["lounge-bugen"]);
});

test("a later patch of a kept Lounge stays in the slice even without loungeAgentId", () => {
  const withLounge = patchChannel(emptyState(), loungeRow());
  const { loungeAgentId: _drop, ...withoutField } = loungeRow({ joined: true });
  void _drop;
  const next = patchChannel(withLounge, withoutField as ApiChannel);
  assert.equal(next.channels.length, 0);
  assert.equal(next.loungeChannels?.length, 1);
  assert.equal(next.loungeChannels?.[0]?.joined, true, "the patch is merged in");
  assert.equal(next.loungeChannels?.[0]?.loungeAgentId, "agent-bugen", "the agent is kept");
});

test("a channel list that carries a Lounge keeps it out of channels", () => {
  const next = hydrateChannels(emptyState(), [generalRow(), loungeRow()]);
  assert.deepEqual(next.channels.map((c) => c.id), ["channel-general"]);
  assert.deepEqual(next.loungeChannels?.map((c) => c.id), ["lounge-bugen"]);
});

test("removing a Lounge drops it from the slice", () => {
  const next = removeChannel(patchChannel(emptyState(), loungeRow()), "lounge-bugen");
  assert.equal(next.loungeChannels?.length, 0);
});

test("a channel:updated event for a Lounge does not reach the channel list", () => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme", role: "member" } } as never);
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] });
  const bindings = createChannelRealtimeBindings({ emit: () => undefined }, () => undefined);
  const channelUpdated = bindings.find((binding) => binding.event === "channel:updated");
  assert.ok(channelUpdated);
  channelUpdated.handler({ channel: loungeRow() });
  channelUpdated.handler({ channel: generalRow() });

  const state = useChannelStore.getState();
  assert.deepEqual(state.channels.map((c) => c.name), ["general"]);
  assert.deepEqual(state.loungeChannels.map((c) => c.id), ["lounge-bugen"]);
});

test("ensureChannel resolves a Lounge from GET /channels/:id into the slice", async () => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme", role: "member" } } as never);
  api.get = (async () => ({ data: loungeRow() })) as typeof api.get;
  const resolved = await useChannelStore.getState().ensureChannel("lounge-bugen");
  assert.equal(resolved?.loungeAgentId, "agent-bugen");
  assert.equal(useChannelStore.getState().channels.length, 0);
  assert.equal(useChannelStore.getState().loungeChannels.length, 1);
  // A second ensure reads the slice, not the network.
  api.get = (async () => { throw new Error("no second read"); }) as typeof api.get;
  assert.equal((await useChannelStore.getState().ensureChannel("lounge-bugen"))?.id, "lounge-bugen");
});

test("openLounge posts to the agent's Lounge and keeps the answer in the slice", async () => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme", role: "member" } } as never);
  const posts: string[] = [];
  api.post = (async (url: string) => {
    posts.push(url);
    // An answer whose row leaves loungeAgentId off still lands in the slice.
    const { loungeAgentId: _drop, ...row } = loungeRow();
    void _drop;
    return { data: { channel: row, joined: false, canPost: true } };
  }) as typeof api.post;

  const opened = await useChannelStore.getState().openLounge("agent-bugen");
  assert.deepEqual(posts, ["/agents/agent-bugen/lounge"]);
  assert.equal(opened.channel.id, "lounge-bugen");
  assert.equal(opened.joined, false);
  assert.equal(opened.canPost, true);
  const state = useChannelStore.getState();
  assert.equal(state.channels.length, 0);
  assert.equal(state.loungeChannels[0]?.loungeAgentId, "agent-bugen");
  assert.equal(state.loungeChannels[0]?.canPost, true);
});

test("findLounge reads the agent's Lounge with GET, never POST, and keeps the answer in the slice", async () => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme", role: "member" } } as never);
  const gets: string[] = [];
  api.post = (async () => { throw new Error("finding a Lounge never POSTs"); }) as typeof api.post;
  api.get = (async (url: string) => {
    gets.push(url);
    return { data: { channel: loungeRow(), joined: false, canPost: false } };
  }) as typeof api.get;

  const found = await useChannelStore.getState().findLounge("agent-bugen");
  assert.deepEqual(gets, ["/agents/agent-bugen/lounge"]);
  assert.equal(found?.channel.id, "lounge-bugen");
  assert.equal(found?.joined, false);
  assert.equal(found?.canPost, false);
  const state = useChannelStore.getState();
  assert.equal(state.channels.length, 0);
  assert.deepEqual(state.loungeChannels.map((c) => c.id), ["lounge-bugen"]);
});

test("findLounge answers null on 404 agent_lounge_not_found, and throws any other failure", async () => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme", role: "member" } } as never);
  const posts: string[] = [];
  api.post = (async (url: string) => { posts.push(url); return { data: {} }; }) as typeof api.post;
  const refusal = (status: number, code: string) => new AxiosError("refused", "ERR_BAD_REQUEST", undefined, undefined, {
    status, statusText: "", headers: {}, config: {} as never, data: { code, error: "refused" },
  });

  api.get = (async () => { throw refusal(404, "agent_lounge_not_found"); }) as typeof api.get;
  assert.equal(await useChannelStore.getState().findLounge("agent-bugen"), null);
  assert.equal(useChannelStore.getState().loungeChannels.length, 0);

  api.get = (async () => { throw refusal(403, "agent_lounge_guest"); }) as typeof api.get;
  await assert.rejects(useChannelStore.getState().findLounge("agent-bugen"));
  assert.deepEqual(posts, [], "never falls back to making one");
});

// People are not members of a Lounge (the server sends `joined: false` for a person, and says where the sidebar lists
// the Lounge in `listed`): nothing a person does there may wait for `joined`.

test("a Lounge answer's `listed` is kept on the Lounge row; an older server's answer leaves it unset", async () => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme", role: "member" } } as never);
  api.post = (async () => ({ data: { channel: loungeRow(), joined: false, canPost: true, listed: true } })) as typeof api.post;
  await useChannelStore.getState().openLounge("agent-bugen");
  assert.equal(useChannelStore.getState().loungeChannels[0]?.listed, true);

  api.get = (async () => ({ data: { channel: loungeRow(), joined: false, canPost: true, listed: false } })) as typeof api.get;
  await useChannelStore.getState().findLounge("agent-bugen");
  assert.equal(useChannelStore.getState().loungeChannels[0]?.listed, false, "the newer answer wins");

  useChannelStore.setState(useChannelStore.getInitialState(), true);
  api.post = (async () => ({ data: { channel: loungeRow(), joined: true, canPost: true } })) as typeof api.post;
  await useChannelStore.getState().openLounge("agent-bugen");
  assert.equal("listed" in (useChannelStore.getState().loungeChannels[0] ?? {}), false);
});

function agentDmRow(overrides: Partial<ApiChannel> = {}): ApiChannel {
  return {
    id: "dm-bugen",
    serverId: SERVER_ID,
    name: "dm-bugen",
    description: null,
    type: "dm",
    createdAt: "2026-11-01T00:00:00.000Z",
    peerType: "agent",
    peerId: "agent-bugen",
    ...overrides,
  };
}

test("the agent DM row's Lounge summary comes with the DM list and survives a single-row patch of the DM", () => {
  const lounge = { channelId: "lounge-bugen", joined: false, listed: true, unreadCount: 2, mentionCount: 1 };
  const listed = hydrateDmChannels(emptyState(), [agentDmRow({ lounge })]);
  assert.deepEqual(listed.dmChannels[0]?.lounge, lounge, "`listed` and the counts are carried as sent");

  // POST /channels/dm, GET /channels/:id and channel:updated answer the DM without its Lounge.
  const patched = patchChannel(listed, agentDmRow({ description: "renamed" }), "dm");
  assert.equal(patched.dmChannels[0]?.description, "renamed");
  assert.deepEqual(patched.dmChannels[0]?.lounge, lounge, "the summary the list gave is kept");

  const newer = { ...lounge, unreadCount: 0, mentionCount: 0 };
  assert.deepEqual(patchChannel(listed, agentDmRow({ lounge: newer }), "dm").dmChannels[0]?.lounge, newer, "a row that carries one replaces it");
  // The list is the authority: a list without it (the Lounge is gone) drops it.
  assert.equal(hydrateDmChannels(patched, [agentDmRow()]).dmChannels[0]?.lounge, undefined);
});

test("reactions in a Lounge follow canPost, not joined", () => {
  assert.equal(canReactInChannel(loungeRow({ joined: false, canPost: true }) as never), true, "may post: may react");
  assert.equal(canReactInChannel(loungeRow({ joined: false }) as never), true, "canPost absent means may post");
  assert.equal(canReactInChannel(loungeRow({ joined: false, canPost: false }) as never), false, "read-only: no reactions");
  assert.equal(canReactInChannel(loungeRow({ joined: true, canPost: false }) as never), false, "a member an older server left read-only");
  assert.equal(canReactInChannel(loungeRow({ joined: false, canPost: true, archivedAt: "2026-11-02T00:00:00.000Z" }) as never), false, "archived");
});

test("reactions elsewhere are as before: a joined channel, any DM or thread, never an archived one", () => {
  const channel = (overrides: Partial<ApiChannel>) => ({ ...generalRow(), ...overrides }) as never;
  assert.equal(canReactInChannel(channel({ joined: true })), true);
  assert.equal(canReactInChannel(channel({ joined: false })), false);
  assert.equal(canReactInChannel(channel({ joined: undefined })), false, "membership not hydrated yet");
  // `canPost` is a Lounge's field: it never opens an ordinary channel the person has not joined.
  assert.equal(canReactInChannel(channel({ joined: false, canPost: true })), false);
  assert.equal(canReactInChannel(channel({ type: "dm", joined: undefined })), true);
  assert.equal(canReactInChannel(channel({ type: "thread", joined: undefined })), true);
  assert.equal(canReactInChannel(channel({ type: "dm", archivedAt: "2026-11-02T00:00:00.000Z" })), false);
  assert.equal(canReactInChannel(undefined), false);
  assert.equal(canReactInChannel(null), false);
});

test("a Lounge offers no Mute, joined or not; one muted before can still be unmuted", () => {
  assert.equal(canToggleActivityMute(loungeRow({ joined: true }) as never), false, "an older server's member");
  assert.equal(canToggleActivityMute(loungeRow({ joined: false }) as never), false);
  assert.equal(canToggleActivityMute(loungeRow({ joined: false, activityMuted: true }) as never), true, "Unmute stays");
  // An ordinary channel is untouched.
  assert.equal(canToggleActivityMute({ ...generalRow(), joined: true } as never), true);
  assert.equal(canToggleActivityMute({ ...generalRow(), joined: false } as never), false);
});
