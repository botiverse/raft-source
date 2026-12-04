/**
 * Agent Lounge v0: the Lounges of agents a person has no DM with. The DM
 * list is asked with `include=lounges` everywhere, and answers an object,
 * `{ dms, lounges }`, where a server without the parameter still answers the
 * bare array of DMs. A `lounges` entry is a Lounge the sidebar lists for this
 * person though no DM row carries it; it never becomes a DM. An agent has one
 * Lounge: its DM row's summary comes before such an entry.
 */
import assert from "node:assert/strict";
import api from "../src/api/client";
import { DM_LIST_REQUEST, readDmListAnswer } from "../src/store/agentLoungeRequests";
import type { DmlessLounge } from "../src/store/agentLoungeRequests";
import { hydrateDmChannels, markLoungesListed } from "../src/store/channelDomain";
import type { ChannelDomainState } from "../src/store/channelDomain";
import { useChannelStore } from "../src/store/channelStore";
import type { ApiChannel } from "../src/store/channelStore";
import { DM_LIST_PATH } from "../src/store/dmListQuery";
import { useServerStore } from "../src/store/serverStore";
import { findAgentLoungeSummary, findLoungeAgentId } from "../src/store/storedChannel";

const originalGet = api.get;

afterEach(() => {
  api.get = originalGet;
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

function agentDm(overrides: Partial<ApiChannel> = {}): ApiChannel {
  return {
    id: "dm-nova", serverId: "server-1", name: "dm-nova", description: null, type: "dm", createdAt: "2026-11-01T00:00:00.000Z",
    peerType: "agent", peerId: "agent-nova", peerName: "nova", ...overrides,
  };
}

/** An entry as the store keeps it: what the web reads of the server's. */
function dmless(overrides: Partial<DmlessLounge> = {}): DmlessLounge {
  return {
    agentId: "agent-kirby", peerName: "kirby", peerDisplayName: "Kirby", peerAvatarUrl: "https://cdn.test/kirby.png",
    lounge: { channelId: "lounge-kirby", joined: false, listed: true, unreadCount: 3, mentionCount: 1 },
    ...overrides,
  };
}

/** The same entry as the server sends it, with the fields the web does not read. */
const wire = (entry: DmlessLounge) => ({ ...entry, peerType: "agent", peerDescription: "Ships things", lounge: { ...entry.lounge, canPost: true } });

function emptyState(): ChannelDomainState {
  return { channels: [], dmChannels: [], loungeChannels: [], channelActivity: {} };
}

test("the object answer gives its DMs and its Lounges of agents with no DM", () => {
  const read = readDmListAnswer({ dms: [agentDm()], lounges: [wire(dmless())] });
  assert.deepEqual(read.dms, [agentDm()]);
  assert.deepEqual(read.lounges, [dmless()], "the agent as a DM row names it and the summary, `listed` and the counts with it; nothing the web does not read");
});

test("the bare array an older server answers is its DMs, and says nothing of such Lounges", () => {
  assert.deepEqual(readDmListAnswer([agentDm()]), { dms: [agentDm()], lounges: null });
  assert.deepEqual(readDmListAnswer([]), { dms: [], lounges: null });
});

test("a Guest's object answer lists no Lounge; anything unreadable is nothing", () => {
  assert.deepEqual(readDmListAnswer({ dms: [agentDm()], lounges: [] }), { dms: [agentDm()], lounges: [] });
  assert.deepEqual(readDmListAnswer({ dms: [agentDm()] }), { dms: [agentDm()], lounges: null }, "no `lounges` key: it says nothing of them");
  assert.deepEqual(readDmListAnswer({}), { dms: [], lounges: null }, "an empty object unlists nothing");
  assert.deepEqual(readDmListAnswer(null), { dms: [], lounges: null });
  assert.deepEqual(readDmListAnswer("oops"), { dms: [], lounges: null });
  // An entry that names no agent or no Lounge is left out, the rest kept.
  const lounges = [wire(dmless()), { agentId: "agent-x" }, { lounge: { channelId: "lounge-y" } }, null, { agentId: "", lounge: { channelId: "lounge-z" } }];
  assert.deepEqual(readDmListAnswer({ dms: [], lounges }).lounges, [dmless()]);
  // Counts the server left off read as none.
  assert.deepEqual(
    readDmListAnswer({ dms: [], lounges: [{ agentId: "agent-kirby", lounge: { channelId: "lounge-kirby" } }] }).lounges,
    [{ agentId: "agent-kirby", peerName: "", peerDisplayName: null, peerAvatarUrl: null, lounge: { channelId: "lounge-kirby", joined: false, unreadCount: 0, mentionCount: 0 } }],
  );
});

test("every read of the DM list asks for the same URL, the boot script's", async () => {
  assert.equal(DM_LIST_PATH, "/channels/dm?include=lounges");
  assert.ok(api.getUri({ url: "/channels/dm", ...DM_LIST_REQUEST }).endsWith(DM_LIST_PATH), "the request's params spell the boot script's path");
  useServerStore.setState({ current: { id: "server-1", slug: "acme", name: "Acme", role: "member" } } as never);
  const asked: Array<{ url: string; config: unknown }> = [];
  api.get = (async (url: string, config?: unknown) => {
    asked.push({ url, config });
    return { data: { dms: [agentDm()], lounges: [wire(dmless())] } };
  }) as typeof api.get;
  await useChannelStore.getState().loadDMChannels();
  // A DM the store does not hold yet reads the whole list again.
  await useChannelStore.getState().addOrRefreshDM("dm-new");
  assert.deepEqual(asked, [{ url: "/channels/dm", config: DM_LIST_REQUEST }, { url: "/channels/dm", config: DM_LIST_REQUEST }]);
  const state = useChannelStore.getState();
  assert.deepEqual(state.dmChannels.map((dm) => dm.id), ["dm-nova"], "no DM is made up for the agent with none");
  assert.deepEqual(state.dmlessLounges, [dmless()]);
  assert.equal(state.loungeChannels.length, 0, "nor a Lounge row: that is the channel's own answer");
});

test("a bare array from an older server changes nothing: the DMs as before, no Lounge of an agent with no DM", async () => {
  useServerStore.setState({ current: { id: "server-1", slug: "acme", name: "Acme", role: "member" } } as never);
  const lounge = { channelId: "lounge-nova", joined: true };
  api.get = (async () => ({ data: [agentDm({ lounge })] })) as typeof api.get;
  await useChannelStore.getState().loadDMChannels();
  const state = useChannelStore.getState();
  assert.deepEqual(state.dmChannels.map((dm) => dm.id), ["dm-nova"]);
  assert.deepEqual(state.dmChannels[0]?.lounge, lounge);
  assert.deepEqual(state.dmlessLounges, []);
  assert.equal(state.dmsLoading, false);
});

test("a DM list answer replaces the Lounges of agents with no DM; a read that names none leaves them", () => {
  const first = hydrateDmChannels(emptyState(), [], [dmless()]);
  assert.deepEqual(first.dmlessLounges, [dmless()]);
  assert.equal(hydrateDmChannels(first, [], [dmless()]).dmlessLounges, first.dmlessLounges, "the same list keeps its array");
  assert.equal(hydrateDmChannels(first, [agentDm()]).dmlessLounges, first.dmlessLounges, "not told: as they were");
  assert.equal(hydrateDmChannels(first, [agentDm()], null).dmlessLounges, first.dmlessLounges, "an older server's bare array: as they were");
  assert.deepEqual(hydrateDmChannels(first, [], []).dmlessLounges, [], "the person opened a DM with the agent, or the Lounge is gone");
});

test("an agent has one Lounge: its DM row's summary comes before an entry of the list", () => {
  const dmSummary = { channelId: "lounge-nova", joined: false, listed: true, unreadCount: 1, mentionCount: 0 };
  const entry = dmless({ agentId: "agent-nova", lounge: { channelId: "lounge-nova", joined: false, listed: false, unreadCount: 9, mentionCount: 9 } });
  const both = hydrateDmChannels(emptyState(), [agentDm({ lounge: dmSummary })], [entry, dmless()]);
  assert.deepEqual(findAgentLoungeSummary(both, "agent-nova"), dmSummary, "the DM row's, not the entry's");
  assert.deepEqual(findAgentLoungeSummary(both, "agent-kirby"), dmless().lounge, "no DM with the agent: the entry's");
  assert.equal(findAgentLoungeSummary(both, "agent-nobody"), undefined);
  // A DM opened since the list was read carries no summary: the entry still says the agent's Lounge.
  const opened = hydrateDmChannels(emptyState(), [agentDm()], [entry]);
  assert.deepEqual(findAgentLoungeSummary(opened, "agent-nova"), entry.lounge);
});

test("a Lounge known only from the list's entry still reads as its agent's", () => {
  const state = hydrateDmChannels(emptyState(), [agentDm({ lounge: { channelId: "lounge-nova", joined: false } })], [dmless()]);
  assert.equal(findLoungeAgentId(state, "lounge-kirby"), "agent-kirby");
  assert.equal(findLoungeAgentId(state, "lounge-nova"), "agent-nova");
  assert.equal(findLoungeAgentId(state, "channel-1"), null);
});

test("a thread followed in such a Lounge lists it at once, as one carried by a DM row", () => {
  const unlisted = dmless({ lounge: { ...dmless().lounge, listed: false } });
  const state = hydrateDmChannels(emptyState(), [], [unlisted]);
  const next = markLoungesListed(state, ["lounge-kirby"]);
  assert.equal(next.dmlessLounges?.[0]?.lounge.listed, true);
  assert.equal(next.dmlessLounges?.[0]?.lounge.unreadCount, 3, "the rest of the entry is kept");
  assert.equal(markLoungesListed(next, ["lounge-kirby"]), next, "already listed: the same state");
  assert.equal(markLoungesListed(state, ["lounge-other"]), state);
});
