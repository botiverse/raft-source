import type { ChannelExternalMember } from "../../hooks/useChannelMembers";
import type { MessageId } from "../../i18n/messages";

// A bridged channel's external members are named by the chat app they come from (#botiverse-raft-IM-bridge:#74,
// Lagoon's mobile parity check): Slack keeps its words, Feishu gets its own, and anything else is "external".
// The provider is the one the server attached to each member (the pair's bridge metadata); a channel is bridged to
// one chat app, so its members agree, and if they ever don't the wording stays neutral.

type Provider = ChannelExternalMember["provider"];
export type ExternalMembersWording = Provider | "external";

export function externalMembersWording(members: readonly Pick<ChannelExternalMember, "provider">[]): ExternalMembersWording {
  const providers = new Set(members.map((member) => member.provider));
  if (providers.size !== 1) return "external";
  const [provider] = providers;
  return provider === "slack" || provider === "feishu" ? provider : "external";
}

/** The section of external members in the member list. */
export const EXTERNAL_PARTICIPANTS_ID: Record<ExternalMembersWording, MessageId> = {
  slack: "agent.channelMembers.slackParticipants",
  feishu: "agent.channelMembers.feishuParticipants",
  external: "agent.channelMembers.externalParticipants",
};

/** The members strip's summary when external members are there (values: humans, agents, slack = external = their count). */
export const EXTERNAL_MEMBERS_SUMMARY_ID: Record<ExternalMembersWording, MessageId> = {
  slack: "message.chatPanel.overflow.membersSummaryWithSlack",
  feishu: "message.chatPanel.overflow.membersSummaryWithFeishu",
  external: "message.chatPanel.overflow.membersSummaryWithExternal",
};

/** One external member's label (tooltip and accessible name), by the member's own chat app. */
export const EXTERNAL_MEMBER_LABEL_ID: Record<Provider, MessageId> = {
  slack: "message.chatPanel.overflow.slackMemberLabel",
  feishu: "message.chatPanel.overflow.feishuMemberLabel",
};
