import type { MessageId } from "../../i18n/messages";
import type { Channel } from "../../store/channelStore";
import { slackSyncHeaderState } from "./slackSyncHeaderState";

/**
 * A bridged channel's sync state worth a warning Badge (raft-design channel.md: the same Badge on the
 * channel's header and its sidebar row, whichever chat app it is connected to). Each provider keeps its
 * own reasons; the Badge's words are shared: Sync paused, Sync waiting, Sync blocked.
 */
export type BridgeSyncState =
  | { kind: "paused"; tooltipId: MessageId }
  | { kind: "waiting"; tooltipId: MessageId; reasonId?: MessageId }
  | { kind: "stalled"; tooltipId: MessageId };

/**
 * `audience`: a member can't open Settings › IM bridges, so Feishu's member tooltips say to ask a server
 * owner or admin instead of pointing there (Kirby #74).
 */
export function bridgeSyncHeaderState(
  channel: Pick<Channel, "type" | "bridge">,
  audience: "manager" | "member" = "manager",
): BridgeSyncState | null {
  const provider = channel.bridge?.provider;
  if (provider === "slack") {
    const slack = slackSyncHeaderState(channel);
    if (!slack) return null;
    if (slack.kind === "paused") return slack;
    if (slack.kind === "waiting") return { kind: "waiting", tooltipId: "message.chatPanel.slackSyncWaiting.tooltip", reasonId: slack.reasonId };
    return { kind: "stalled", tooltipId: "message.chatPanel.slackSyncStalled.tooltip" };
  }
  if (provider === "feishu") {
    const state = feishuSyncHeaderState(channel);
    if (!state || audience === "manager") return state;
    return { ...state, tooltipId: Object.hasOwn(FEISHU_MEMBER_TOOLTIP_ID, state.tooltipId) ? FEISHU_MEMBER_TOOLTIP_ID[state.tooltipId]! : state.tooltipId };
  }
  return null;
}

/** The same reasons for someone who can't open Settings › IM bridges. */
const FEISHU_MEMBER_TOOLTIP_ID: Record<string, MessageId> = {
  "message.chatPanel.feishuSyncPaused.managerPaused": "message.chatPanel.feishuSyncPaused.member.managerPaused",
  "message.chatPanel.feishuSyncPaused.botRemoved": "message.chatPanel.feishuSyncPaused.member.botRemoved",
  "message.chatPanel.feishuSyncPaused.disbanded": "message.chatPanel.feishuSyncPaused.member.disbanded",
  "message.chatPanel.feishuSyncPaused.external": "message.chatPanel.feishuSyncPaused.member.external",
  "message.chatPanel.feishuSyncPaused.reauthorize": "message.chatPanel.feishuSyncPaused.member.reauthorize",
  "message.chatPanel.feishuSyncPaused.other": "message.chatPanel.feishuSyncPaused.member.other",
  "message.chatPanel.feishuSyncStalled.tooltip": "message.chatPanel.feishuSyncStalled.member.tooltip",
};

/** Why a Feishu pair stopped (feishuBridgeControlPlane, feishuBridgeInboundWorker, feishuBridgeMemberSync). */
const FEISHU_PAUSE_TOOLTIP_ID: Record<string, MessageId> = {
  manager_paused: "message.chatPanel.feishuSyncPaused.managerPaused",
  provider_bot_removed: "message.chatPanel.feishuSyncPaused.botRemoved",
  provider_channel_deleted: "message.chatPanel.feishuSyncPaused.disbanded",
  provider_conversation_external: "message.chatPanel.feishuSyncPaused.external",
};

/**
 * A Feishu pair's state worth a Badge: paused after it ran (an admin, the bot removed, the group disbanded
 * or turned external), the app's credentials refused, or Raft messages held for Feishu. Null while syncing
 * and while a pair waits for its first enable (`provisioning_…`: set up in Settings, not a stop).
 */
export function feishuSyncHeaderState(channel: Pick<Channel, "bridge">): BridgeSyncState | null {
  const bridge = channel.bridge;
  if (bridge?.provider !== "feishu") return null;
  // A pair waiting for its first enable has never synced: setup (and its credentials) is Settings' to show,
  // never a stopped-sync Badge, even while the install needs new credentials (peng #74).
  if (bridge.state === "paused" && bridge.stateReason?.startsWith("provisioning_")) return null;
  if (bridge.installState === "reauth_required") return { kind: "paused", tooltipId: "message.chatPanel.feishuSyncPaused.reauthorize" };
  if (bridge.installState) return { kind: "paused", tooltipId: "message.chatPanel.feishuSyncPaused.other" };
  if (bridge.state === "quarantined") return { kind: "stalled", tooltipId: "message.chatPanel.feishuSyncStalled.tooltip" };
  if (bridge.state === "paused") {
    const reason = bridge.stateReason;
    if (!reason || reason.startsWith("provisioning_")) return null;
    return {
      kind: "paused",
      tooltipId: Object.hasOwn(FEISHU_PAUSE_TOOLTIP_ID, reason) ? FEISHU_PAUSE_TOOLTIP_ID[reason]! : "message.chatPanel.feishuSyncPaused.other",
    };
  }
  if (bridge.outbound?.status === "waiting") return { kind: "waiting", tooltipId: "message.chatPanel.feishuSyncWaiting.tooltip" };
  if (bridge.outbound?.status === "stalled") return { kind: "stalled", tooltipId: "message.chatPanel.feishuSyncStalled.tooltip" };
  return null;
}
