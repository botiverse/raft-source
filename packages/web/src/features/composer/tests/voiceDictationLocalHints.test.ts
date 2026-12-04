import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import "../../../../tests/helpers/domSetup";
import {
  collectLocalVoiceDictationContactHints,
  collectVoiceDictationContactHintsFromSnapshot,
} from "../voiceDictationLocalHints";
import { useAgentStore } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import { rememberChannelServer, resetChannelServerMemoForTests } from "../../../store/channelServerMemo";
import { useChannelStore } from "../../../store/channelStore";
import {
  getRecentConversationScopeKey,
  useRecentConversationStore,
} from "../../../store/recentConversationStore";
import { useServerStore } from "../../../store/serverStore";

const SERVER_A = "11111111-1111-4111-8111-111111111111";
const SERVER_B = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

afterEach(() => {
  resetChannelServerMemoForTests();
  useServerStore.setState({ current: null, members: [] });
  useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {} });
  useAgentStore.setState({ agents: [] });
  useAuthStore.setState({ user: null });
  useRecentConversationStore.setState({ scopes: {} });
});

test("collectVoiceDictationContactHintsFromSnapshot enforces strict serverId isolation and never leaks cross-server names", () => {
  // Mismatched currentServerId returns undefined immediately.
  assert.equal(
    collectVoiceDictationContactHintsFromSnapshot({
      serverId: SERVER_A,
      currentServerId: SERVER_B,
      dmChannels: [{ id: "dm-b", serverId: SERVER_B, peerName: "bob_b", peerDisplayName: "Bob From B" }],
      channels: [{ id: "ch-b", serverId: SERVER_B, name: "secret-b", type: "channel", joined: true }],
      channelActivity: {},
      agents: [{ id: "ag-b", serverId: SERVER_B, name: "AgentB", displayName: "Agent B", deletedAt: null }],
      members: [{ userId: "u-b", serverId: SERVER_B, name: "member_b", displayName: "Member B" }],
    }),
    undefined,
  );

  // Even when currentServerId matches, per-item serverId or channelServerOf mismatches are filtered out.
  const hints = collectVoiceDictationContactHintsFromSnapshot({
    serverId: SERVER_A,
    currentServerId: SERVER_A,
    currentUserId: USER_ID,
    recentConversationIds: ["dm-a", "dm-memo-b"],
    dmChannels: [
      { id: "dm-a", serverId: SERVER_A, peerName: "alice", peerDisplayName: "Alice Chen" },
      { id: "dm-other", serverId: SERVER_B, peerName: "cross_dm", peerDisplayName: "Cross Server DM" },
      { id: "dm-memo-b", peerName: "memo_dm", peerDisplayName: "Memo Cross Server DM" },
    ],
    channels: [
      { id: "ch-a", serverId: SERVER_A, name: "wg-call", type: "channel", joined: true },
      { id: "ch-other", serverId: SERVER_B, name: "cross-channel", type: "channel", joined: true },
      { id: "ch-memo-b", name: "memo-cross-channel", type: "channel", joined: true },
    ],
    channelActivity: {},
    agents: [
      { id: "ag-a", serverId: SERVER_A, name: "Tenny", displayName: "Tenny", deletedAt: null },
      { id: "ag-other", serverId: SERVER_B, name: "CrossAgent", displayName: "Cross Agent", deletedAt: null },
    ],
    members: [
      { userId: USER_ID, serverId: SERVER_A, name: "myself", displayName: "My Self" },
      { userId: "u-a", serverId: SERVER_A, name: "kate_peer", displayName: "Kate Peer" },
      { userId: "u-other", serverId: SERVER_B, name: "cross_member", displayName: "Cross Member" },
    ],
    getChannelServerId: (id) => (id === "dm-memo-b" || id === "ch-memo-b" ? SERVER_B : SERVER_A),
  });

  assert.deepEqual(hints, ["Alice Chen", "alice", "Tenny", "wg-call", "Kate Peer", "kate_peer"]);
});

test("collectVoiceDictationContactHintsFromSnapshot ranks recent visits > active DMs > agents > joined channels > members, filters invalid items, and caps at 20", () => {
  const hints = collectVoiceDictationContactHintsFromSnapshot({
    serverId: SERVER_A,
    currentServerId: SERVER_A,
    currentUserId: USER_ID,
    recentConversationIds: ["dm-recent", "ch-recent"],
    dmChannels: [
      { id: "dm-older", serverId: SERVER_A, peerName: "older_dm", peerDisplayName: "Older DM" },
      { id: "dm-hot", serverId: SERVER_A, peerName: "hot_dm", peerDisplayName: "Hot\nDM\u200B" },
      { id: "dm-recent", serverId: SERVER_A, peerName: "recent_dm", peerDisplayName: "Recent DM" },
      { id: "dm-archived", serverId: SERVER_A, peerName: "archived_dm", peerDisplayName: "Archived DM", archivedAt: "2026-01-01T00:00:00Z" },
      { id: "dm-too-long", serverId: SERVER_A, peerName: "x".repeat(65), peerDisplayName: "y".repeat(70) },
    ],
    channels: [
      { id: "ch-recent", serverId: SERVER_A, name: "#proj-voice", type: "channel", joined: true },
      { id: "ch-unjoined", serverId: SERVER_A, name: "unjoined-chan", type: "channel", joined: false },
      { id: "ch-archived", serverId: SERVER_A, name: "archived-chan", type: "channel", joined: true, archivedAt: "2026-01-01T00:00:00Z" },
      { id: "ch-thread", serverId: SERVER_A, name: "thread-123", type: "thread", joined: true },
      { id: "ch-active", serverId: SERVER_A, name: "general", type: "channel", joined: true },
    ],
    channelActivity: {
      "dm-hot": "2026-11-27T18:00:00Z",
      "dm-older": "2026-11-26T18:00:00Z",
      "ch-active": "2026-11-27T17:00:00Z",
    },
    agents: [
      { id: "ag-1", serverId: SERVER_A, name: "Imprint", displayName: "Imprint", deletedAt: null },
      { id: "ag-deleted", serverId: SERVER_A, name: "DeletedBot", displayName: "Deleted Bot", deletedAt: "2026-11-01T00:00:00Z" },
      { id: "ag-bench", serverId: SERVER_A, name: "BenchBot", displayName: "Bench Bot", deletedAt: null, raftbenchService: true },
    ],
    members: Array.from({ length: 25 }, (_, i) => ({
      userId: `member-${i}`,
      serverId: SERVER_A,
      name: `member_${i}`,
      displayName: `Member ${i}`,
    })),
  });

  assert.ok(hints);
  assert.equal(hints.length, 20);
  // 1) Recent visits first, 2) Hot DM before Older DM, 3) Active agent, 4) Joined channel, 5) Members filling remainder.
  assert.deepEqual(hints.slice(0, 9), [
    "Recent DM",
    "recent_dm",
    "proj-voice",
    "Hot DM",
    "hot_dm",
    "Older DM",
    "older_dm",
    "Imprint",
    "general",
  ]);
  assert.equal(hints.includes("Archived DM"), false);
  assert.equal(hints.includes("unjoined-chan"), false);
  assert.equal(hints.includes("archived-chan"), false);
  assert.equal(hints.includes("thread-123"), false);
  assert.equal(hints.includes("Deleted Bot"), false);
  assert.equal(hints.includes("Bench Bot"), false);
  assert.equal(hints.some((h) => Array.from(h).length > 64), false);
});

test("collectLocalVoiceDictationContactHints reads live Zustand stores synchronously and respects current server boundary", () => {
  // Cold start (no hydrated server) returns undefined without throwing.
  assert.equal(collectLocalVoiceDictationContactHints(SERVER_A), undefined);

  useAuthStore.setState({ user: { id: USER_ID } as never });
  useServerStore.setState({
    current: { id: SERVER_A } as never,
    members: [{ userId: "u-2", serverId: SERVER_A, name: "lagoon", displayName: "Lagoon" } as never],
  });
  useChannelStore.setState({
    dmChannels: [
      { id: "dm-1", serverId: SERVER_A, name: "dm-1", type: "dm", peerName: "tenny", peerDisplayName: "Tenny" } as never,
      { id: "dm-cross", name: "dm-cross", type: "dm", peerName: "leaked", peerDisplayName: "Leaked Peer" } as never,
    ],
    channels: [
      { id: "ch-1", serverId: SERVER_A, name: "wg-call", type: "channel", joined: true } as never,
    ],
    channelActivity: { "dm-1": "2026-11-27T18:00:00Z" },
  });
  rememberChannelServer("dm-1", SERVER_A);
  rememberChannelServer("dm-cross", SERVER_B);
  useAgentStore.setState({
    agents: [{ id: "ag-1", serverId: SERVER_A, name: "Kate", displayName: "Kate", deletedAt: null } as never],
  });
  const scopeKey = getRecentConversationScopeKey(SERVER_A, USER_ID)!;
  useRecentConversationStore.getState().recordVisit(scopeKey, "dm-1");

  const hints = collectLocalVoiceDictationContactHints(SERVER_A);
  assert.deepEqual(hints, ["Tenny", "Kate", "wg-call", "Lagoon"]);

  // Requesting hints for another serverId while SERVER_A is active returns undefined.
  assert.equal(collectLocalVoiceDictationContactHints(SERVER_B), undefined);
});
