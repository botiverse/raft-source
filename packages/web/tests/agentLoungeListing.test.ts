/**
 * Agent Lounge v0, once people are no longer members of a Lounge: the server
 * says in `listed` whether the sidebar lists a Lounge for this person (they
 * follow a thread there), on the agent DM row's `lounge` summary and in the
 * answers of GET / POST /agents/:id/lounge. A person's unread there is then
 * that of the threads they follow: the summary's counts until the client has
 * those threads live, the live threads from then on. A server that does not
 * send `listed` is an older one: the rules from before it hold.
 */
import assert from "node:assert/strict";
import { agentLoungeUnread, isAgentLoungeListed, loungeListedByServer, loungeLiveUnread } from "../src/components/agent/agentLounge";
import type { AgentLoungeSummary, Channel } from "../src/store/channelStore";
import type { FollowedThread } from "../src/store/threadStore";
import { sidebarSelectionEntry } from "../src/features/sidebar/selection/sidebarSelectionEntries";
import type { SidebarLoungeEntry } from "../src/features/sidebar/sidebarDisplayItems";

const LOUNGE_ID = "lounge-1";

function summary(overrides: Partial<AgentLoungeSummary> = {}): AgentLoungeSummary {
  return { channelId: LOUNGE_ID, joined: false, ...overrides };
}

function slice(overrides: Partial<Channel> = {}): Channel {
  return {
    id: LOUNGE_ID,
    serverId: "server-1",
    name: "_lounge-nova-ab12",
    description: null,
    type: "channel",
    createdAt: "2026-11-01T00:00:00.000Z",
    loungeAgentId: "agent-1",
    joined: false,
    ...overrides,
  };
}

test("listed: true lists the Lounge of someone who is not its member", () => {
  assert.equal(isAgentLoungeListed(summary({ listed: true, unreadCount: 3, mentionCount: 0 }), undefined), true);
  assert.equal(isAgentLoungeListed(summary({ listed: true }), slice()), true);
});

test("listed: false lists no row, even for a member an older row still says joined", () => {
  assert.equal(isAgentLoungeListed(summary({ listed: false }), undefined), false);
  assert.equal(isAgentLoungeListed(summary({ listed: false, joined: true }), slice({ joined: true })), false, "`listed` decides, not `joined`");
});

test("listed: false still lists a Lounge you were mentioned in", () => {
  assert.equal(isAgentLoungeListed(summary({ listed: false, unreadCount: 1, mentionCount: 1 }), slice()), true);
});

test("the Lounge row's own `listed` (GET / POST /agents/:id/lounge, a thread followed since) lists it too", () => {
  assert.equal(isAgentLoungeListed(undefined, slice({ listed: true })), true, "no DM row with the agent");
  assert.equal(isAgentLoungeListed(summary({ listed: false }), slice({ listed: true })), true, "opened after the DM list was read");
  assert.equal(isAgentLoungeListed(undefined, slice({ listed: false })), false);
});

test("no `listed` anywhere (an older server): joined, or mentioned, as before", () => {
  assert.equal(isAgentLoungeListed(summary({ joined: true }), undefined), true);
  assert.equal(isAgentLoungeListed(summary(), slice({ joined: true })), true, "the first post joined you: the store's row knows first");
  assert.equal(isAgentLoungeListed(summary(), slice()), false, "neither joined nor mentioned");
  assert.equal(isAgentLoungeListed(summary({ mentionCount: 2 }), slice()), true, "mentioned");
  assert.equal(isAgentLoungeListed(undefined, undefined), false, "no Lounge");
});

test("the server lists by `listed` when the summary or the Lounge row carries it", () => {
  assert.equal(loungeListedByServer(summary({ listed: false }), undefined), true);
  assert.equal(loungeListedByServer(undefined, slice({ listed: true })), true);
  assert.equal(loungeListedByServer(summary({ joined: true }), slice({ joined: true })), false);
  assert.equal(loungeListedByServer(undefined, undefined), false);
});

// Unread where the server lists by `listed`: that of the threads followed there. The summary is a snapshot (nothing
// refreshes it between two reads of the DM list); the followed-thread list is live. One replaces the other, they are
// never added: the summary already counts those threads.
const NO_CHANNEL = { channelUnread: undefined, channelMention: false };
const followed = (overrides: Partial<Parameters<typeof agentLoungeUnread>[0]> = {}) => ({
  summaryUnread: 0, summaryMentioned: false, listedByServer: true, member: false, ...overrides,
});

test("listed, fresh load (the followed-thread list not answered yet): the summary's snapshot, alone", () => {
  const lounge = followed({ summaryUnread: 2, summaryMentioned: true });
  assert.deepEqual(agentLoungeUnread(lounge, { ...NO_CHANNEL, threads: null }), { unread: 2, mentioned: true });
  // Messages arriving live in the Lounge itself add nothing, member or not: the snapshot already counted a member's.
  assert.deepEqual(agentLoungeUnread(lounge, { channelUnread: 7, channelMention: true, threads: null }), { unread: 2, mentioned: true });
  assert.deepEqual(agentLoungeUnread({ ...lounge, member: true }, { channelUnread: 7, channelMention: false, threads: null }), { unread: 2, mentioned: true });
});

test("listed, live: the followed threads' unread replies replace the snapshot (a reply raises it, a read lowers it)", () => {
  const lounge = followed({ summaryUnread: 2, summaryMentioned: true });
  // A reply arrived in a followed thread: 3 now, not 2 + 3.
  assert.deepEqual(agentLoungeUnread(lounge, { ...NO_CHANNEL, threads: { unread: 3, mentioned: false } }), { unread: 3, mentioned: false });
  // The person read that thread: nothing, though the snapshot still says 2 and a mention.
  assert.deepEqual(agentLoungeUnread(lounge, { ...NO_CHANNEL, threads: { unread: 0, mentioned: false } }), { unread: 0, mentioned: false });
  // Not a member: what the client counted for the Lounge's own channel while it was open is not theirs.
  assert.deepEqual(agentLoungeUnread(lounge, { channelUnread: 9, channelMention: true, threads: { unread: 1, mentioned: false } }), { unread: 1, mentioned: false });
});

test("listed, still a member (before the server ends membership): the channel's own live count is added to the threads', once", () => {
  // Top-level unread and no followed thread: the snapshot's 4 before the threads are live, the channel's 4 after.
  const member = followed({ summaryUnread: 4, member: true });
  assert.deepEqual(agentLoungeUnread(member, { channelUnread: 4, channelMention: false, threads: null }), { unread: 4, mentioned: false });
  assert.deepEqual(agentLoungeUnread(member, { channelUnread: 4, channelMention: false, threads: { unread: 0, mentioned: false } }), { unread: 4, mentioned: false });
  // With a followed thread too: 4 + 2, and a mention from either.
  assert.deepEqual(agentLoungeUnread(member, { channelUnread: 4, channelMention: true, threads: { unread: 2, mentioned: false } }), { unread: 6, mentioned: true });
  // Read the Lounge: the client keeps no count for it any more.
  assert.deepEqual(agentLoungeUnread(member, { ...NO_CHANNEL, threads: { unread: 2, mentioned: false } }), { unread: 2, mentioned: false });
});

test("unread from an older server (no `listed`): the channel's live count once the client has one, else the summary", () => {
  const lounge = { summaryUnread: 2, summaryMentioned: true, listedByServer: false, member: true };
  assert.deepEqual(agentLoungeUnread(lounge, { channelUnread: 7, channelMention: false, threads: null }), { unread: 7, mentioned: false });
  assert.deepEqual(agentLoungeUnread(lounge, { channelUnread: 0, channelMention: true, threads: null }), { unread: 0, mentioned: true });
  assert.deepEqual(agentLoungeUnread(lounge, { ...NO_CHANNEL, threads: null }), { unread: 2, mentioned: true });
});

test("what the stores hold live for a Lounge: its channel's count, and its followed threads once their list is answered", () => {
  const messages = { unreadCounts: { [LOUNGE_ID]: 3 }, mentionFlags: { [LOUNGE_ID]: true } };
  const thread = (parentChannelId: string, unreadCount: number, hasMention = false) => ({ parentChannelId, unreadCount, hasMention }) as FollowedThread;
  const followedThreads = [thread(LOUNGE_ID, 2), thread(LOUNGE_ID, 1, true), thread("channel-1", 5)];
  const lounge = { channelId: LOUNGE_ID, listedByServer: true };
  assert.deepEqual(loungeLiveUnread(lounge, messages, { followedThreads, answered: false }), { channelUnread: 3, channelMention: true, threads: null });
  assert.deepEqual(
    loungeLiveUnread(lounge, messages, { followedThreads, answered: true }),
    { channelUnread: 3, channelMention: true, threads: { unread: 3, mentioned: true } },
  );
  assert.deepEqual(
    loungeLiveUnread(lounge, { unreadCounts: {}, mentionFlags: {} }, { followedThreads: [], answered: true }),
    { channelUnread: undefined, channelMention: false, threads: { unread: 0, mentioned: false } },
    "an answered list with no unread thread there is none unread, not unknown",
  );
  // An older server: the threads are not its unread.
  assert.equal(loungeLiveUnread({ channelId: LOUNGE_ID, listedByServer: false }, messages, { followedThreads, answered: true }).threads, null);
});

// The sidebar's multi-select: Mark as read on ticked rows reads a Lounge as its own row's menu does.
test("a ticked row's Lounge is read with the threads followed there, member of it or not, and carries what its unread is worked out from", () => {
  const entry: SidebarLoungeEntry = {
    channelId: LOUNGE_ID, agentId: "agent-1", title: "Nova's Lounge", peerAvatarUrl: null, channel: slice({ joined: false }), createdAt: "",
    summaryUnread: 2, summaryMentioned: false, listedByServer: true, member: false, listed: true,
  };
  const context = { pinnedRefs: [], agentDmChannelId: { "agent-1": "dm-1" }, agentLoungeByAgentId: new Map([["agent-1", { agentId: "agent-1", entry }]]) };
  const loungeTarget = { id: LOUNGE_ID, threads: true, lounge: entry };
  // The Lounge's own row: the Lounge, and the agent's DM the row also stands for.
  assert.deepEqual(
    sidebarSelectionEntry("key", { type: "lounge", lounge: entry, label: "Nova" }, context).readTargets,
    [loungeTarget, { id: "dm-1", threads: false }],
  );
  // The agent's DM row: the DM, and its Lounge the same way.
  const dm = { ...slice({ id: "dm-1", type: "dm", loungeAgentId: null }), peerType: "agent" as const, peerId: "agent-1" };
  assert.deepEqual(
    sidebarSelectionEntry("key", { type: "dm", dm, label: "Nova" }, context).readTargets,
    [{ id: "dm-1", threads: false }, loungeTarget],
  );
});
