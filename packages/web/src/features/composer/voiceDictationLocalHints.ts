// Synchronous, zero-network collection of local recent/frequent contact, agent,
// and channel vocabulary hints for composer voice dictation (#wg-call:#9).
//
// Strictly scoped to the active `serverId` (NEVER cross-server): returns
// `undefined` whenever the live stores belong to another server or are not yet
// hydrated. Output is normalized with the shared helper from
// `@botiverse/raft-shared` (single-line, control chars stripped, <= 64 Unicode
// code points per item, case-insensitive dedup, <= 20 items).
import { normalizeVoiceDictationContactHints } from "@botiverse/raft-shared";
import { useAgentStore } from "../../store/agentStore";
import type { Agent } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { channelServerOf } from "../../store/channelServerMemo";
import { useChannelStore } from "../../store/channelStore";
import type { Channel } from "../../store/channelStore";
import {
  getRecentConversationScopeKey,
  useRecentConversationStore,
} from "../../store/recentConversationStore";
import { useServerStore } from "../../store/serverStore";
import type { ServerMember } from "../../store/serverStore";

export interface LocalVoiceDictationHintSnapshot {
  serverId: string;
  currentServerId: string | null;
  currentUserId?: string | null;
  recentConversationIds?: readonly string[];
  dmChannels: readonly Pick<Channel, "id" | "serverId" | "peerName" | "peerDisplayName" | "archivedAt">[];
  channels: readonly Pick<Channel, "id" | "serverId" | "name" | "type" | "joined" | "archivedAt">[];
  channelActivity: Readonly<Record<string, string | null | undefined>>;
  agents: readonly Pick<Agent, "id" | "serverId" | "name" | "displayName" | "deletedAt" | "raftbenchService">[];
  members: readonly Pick<ServerMember, "userId" | "serverId" | "name" | "displayName">[];
  /** Optional channelId -> serverId memo for extra cross-server isolation defense. */
  getChannelServerId?: (channelId: string) => string | null;
}

function activityMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function belongsToServer(
  itemServerId: string | null | undefined,
  memoServerId: string | null | undefined,
  serverId: string,
): boolean {
  if (itemServerId && itemServerId !== serverId) return false;
  if (memoServerId && memoServerId !== serverId) return false;
  return true;
}

/**
 * Pure contact-hint collector over an already-read snapshot of local stores.
 * Priority:
 * 1. Recent visited conversations for `(serverId, currentUserId)` (DMs & channels)
 * 2. Active DM partners ordered by most recent message activity
 * 3. Active agents on this server
 * 4. Joined non-archived channels ordered by recent activity
 * 5. Server members (excluding current user)
 */
export function collectVoiceDictationContactHintsFromSnapshot(
  snapshot: LocalVoiceDictationHintSnapshot,
): string[] | undefined {
  const { serverId, currentServerId } = snapshot;
  if (!serverId || !currentServerId || currentServerId !== serverId) {
    return undefined;
  }

  const getMemoServer = snapshot.getChannelServerId;
  const dmById = new Map<string, LocalVoiceDictationHintSnapshot["dmChannels"][number]>();
  const eligibleDms: LocalVoiceDictationHintSnapshot["dmChannels"][number][] = [];
  for (const dm of snapshot.dmChannels) {
    if (dm.archivedAt) continue;
    if (!belongsToServer(dm.serverId, getMemoServer?.(dm.id), serverId)) continue;
    dmById.set(dm.id, dm);
    eligibleDms.push(dm);
  }

  const channelById = new Map<string, LocalVoiceDictationHintSnapshot["channels"][number]>();
  const eligibleChannels: LocalVoiceDictationHintSnapshot["channels"][number][] = [];
  for (const ch of snapshot.channels) {
    if (ch.archivedAt || ch.type === "dm" || ch.type === "thread") continue;
    if (!belongsToServer(ch.serverId, getMemoServer?.(ch.id), serverId)) continue;
    channelById.set(ch.id, ch);
    if (ch.joined !== false) {
      eligibleChannels.push(ch);
    }
  }

  const candidates: string[] = [];
  const pushName = (raw: string | null | undefined) => {
    if (typeof raw === "string" && raw.trim().length > 0) {
      candidates.push(raw);
    }
  };
  const pushChannelName = (raw: string | null | undefined) => {
    if (typeof raw !== "string") return;
    const stripped = raw.trim().replace(/^#+/, "");
    if (stripped.length > 0) candidates.push(stripped);
  };

  // 1. Most recently visited conversations in this (serverId, userId) scope.
  for (const channelId of snapshot.recentConversationIds ?? []) {
    const dm = dmById.get(channelId);
    if (dm) {
      pushName(dm.peerDisplayName);
      pushName(dm.peerName);
      continue;
    }
    const ch = channelById.get(channelId);
    if (ch) {
      pushChannelName(ch.name);
    }
  }

  // 2. Active DM partners sorted by most recent message activity.
  const sortedDms = [...eligibleDms].sort(
    (a, b) => activityMs(snapshot.channelActivity[b.id]) - activityMs(snapshot.channelActivity[a.id]),
  );
  for (const dm of sortedDms) {
    pushName(dm.peerDisplayName);
    pushName(dm.peerName);
  }

  // 3. Active agents belonging to this server.
  for (const agent of snapshot.agents) {
    if (agent.deletedAt || agent.raftbenchService) continue;
    if (agent.serverId && agent.serverId !== serverId) continue;
    pushName(agent.displayName);
    pushName(agent.name);
  }

  // 4. Joined non-archived channels sorted by most recent activity.
  const sortedChannels = [...eligibleChannels].sort(
    (a, b) => activityMs(snapshot.channelActivity[b.id]) - activityMs(snapshot.channelActivity[a.id]),
  );
  for (const ch of sortedChannels) {
    pushChannelName(ch.name);
  }

  // 5. Server members on this server (skip self to save vocabulary slots for peers).
  for (const member of snapshot.members) {
    if (snapshot.currentUserId && member.userId === snapshot.currentUserId) continue;
    if (member.serverId && member.serverId !== serverId) continue;
    pushName(member.displayName);
    pushName(member.name);
  }

  return normalizeVoiceDictationContactHints(candidates);
}

/**
 * Synchronously collect up to 20 normalized contact/channel vocabulary hints
 * from in-memory client stores for `serverId`. Zero network calls; never
 * crosses Server boundaries.
 */
export function collectLocalVoiceDictationContactHints(serverId: string): string[] | undefined {
  if (!serverId) return undefined;
  const serverState = useServerStore.getState();
  const currentServerId = serverState.current?.id ?? null;
  if (!currentServerId || currentServerId !== serverId) return undefined;

  const currentUserId = useAuthStore.getState().user?.id ?? null;
  const scopeKey = getRecentConversationScopeKey(serverId, currentUserId);
  const recentConversationIds = scopeKey
    ? (useRecentConversationStore.getState().scopes[scopeKey]?.channelIds ?? [])
    : [];
  const channelState = useChannelStore.getState();
  const agentState = useAgentStore.getState();

  return collectVoiceDictationContactHintsFromSnapshot({
    serverId,
    currentServerId,
    currentUserId,
    recentConversationIds,
    dmChannels: channelState.dmChannels,
    channels: channelState.channels,
    channelActivity: channelState.channelActivity,
    agents: agentState.agents,
    members: serverState.members,
    getChannelServerId: channelServerOf,
  });
}
