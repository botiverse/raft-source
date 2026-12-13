import type { Channel } from "../../store/channelStore";

const STORAGE_PREFIX = "slock:sidebarJoinedChannelsOnly";

type SidebarVisibilityStorage = Pick<Storage, "getItem" | "setItem">;

function getDefaultStorage(): SidebarVisibilityStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function sidebarJoinedChannelsOnlyStorageKey(serverId: string): string {
  return `${STORAGE_PREFIX}:${serverId}`;
}

export function readSidebarJoinedChannelsOnly(
  serverId: string | undefined,
  storage?: SidebarVisibilityStorage,
): boolean {
  const target = storage ?? getDefaultStorage();
  if (!serverId || !target) return false;
  try {
    return target.getItem(sidebarJoinedChannelsOnlyStorageKey(serverId)) === "true";
  } catch {
    return false;
  }
}

export function writeSidebarJoinedChannelsOnly(
  serverId: string | undefined,
  joinedOnly: boolean,
  storage?: SidebarVisibilityStorage,
): void {
  const target = storage ?? getDefaultStorage();
  if (!serverId || !target) return;
  try {
    target.setItem(sidebarJoinedChannelsOnlyStorageKey(serverId), String(joinedOnly));
  } catch {
    // Storage can be unavailable in private/embedded browser contexts.
  }
}

export function filterSidebarChannelsByMembership(
  channels: Channel[],
  joinedOnly: boolean,
): Channel[] {
  return joinedOnly ? channels.filter((channel) => channel.joined === true) : channels;
}

/**
 * A conversion receipt is authoritative until finalize commits the Joint
 * projection. The API may briefly expose `type=joint` ahead of that receipt;
 * sidebar sections must keep such a channel in the ordinary list so the
 * visible classification matches the Settings state machine.
 */
export function hasActiveChannelConversion(
  channel: Pick<Channel, "conversionJob">,
): boolean {
  const status = channel.conversionJob?.status;
  return status === "pending" || status === "running" || status === "failed";
}

export function isSidebarJointChannel(
  channel: Pick<Channel, "type" | "conversionJob">,
): boolean {
  return channel.type === "joint" && !hasActiveChannelConversion(channel);
}

/**
 * A channel with people from outside the Server that no other server has
 * joined (a Guest or an open external invite; `hasExternalRelation`).
 */
export function isSidebarExternalOnlyChannel(
  channel: Pick<Channel, "type" | "hasExternalRelation">,
): boolean {
  return channel.hasExternalRelation === true && (channel.type === "channel" || channel.type === "private");
}

/**
 * People from outside the Server are in it: a joint channel or an external-only one
 * (a Guest, a guest server or an open invite). The channel's details tag it External.
 */
export function isExternalMembersChannel(
  channel: Pick<Channel, "type" | "conversionJob" | "hasExternalRelation">,
): boolean {
  return isSidebarJointChannel(channel) || isSidebarExternalOnlyChannel(channel);
}

/** Connected to a Slack channel: its messages also reach people in Slack. */
export function isSlackChannel(channel: Pick<Channel, "bridge">): boolean {
  return channel.bridge?.provider === "slack";
}

/** Connected to a Feishu group (F6c: its icon). */
export function isFeishuChannel(channel: Pick<Channel, "bridge">): boolean {
  return channel.bridge?.provider === "feishu";
}

/** Connected to a channel of any IM (Slack, Feishu): it has bridge metadata. */
export function isBridgedChannel(channel: Pick<Channel, "bridge">): boolean {
  return channel.bridge != null;
}

/**
 * The External section (formerly Joint Channels): every channel people outside the
 * Server read, so external channels and IM-bridged channels of any provider
 * (stdrc, #proj-raft-ui:5609bab0; Feishu bridge step 0-D). isSlackChannel keeps
 * its Slack meaning for the Slack icon and sync hints.
 */
export function isSidebarExternalSectionChannel(
  channel: Pick<Channel, "type" | "conversionJob" | "hasExternalRelation" | "bridge">,
): boolean {
  return isExternalMembersChannel(channel) || isBridgedChannel(channel);
}

export function shouldShowSidebarChannelEmptyState(channels: Channel[]): boolean {
  return channels.length === 0;
}

/** A channel's home section (where it sits unpinned and unplaced), as a sectionOrder key. */
export function sidebarChannelHomeSectionKey(
  channel: Pick<Channel, "type" | "conversionJob" | "hasExternalRelation" | "bridge">,
): "system:joint" | "system:channels" {
  return isSidebarExternalSectionChannel(channel) ? "system:joint" : "system:channels";
}
