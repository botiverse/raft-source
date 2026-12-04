import type { MessageId } from "../../i18n/messages";
import { projectSlackBridgeHealth } from "./slackBridgeProvisioning";
import type { SlackBridgeHealthReason, SlackBridgeSetupSnapshot } from "./slackBridgeProvisioning";

export const HEALTH_REASON_ID: Record<SlackBridgeHealthReason, MessageId> = {
  healthy: "settings.slackBridge.reason.healthy",
  install_missing: "settings.slackBridge.reason.installMissing",
  oauth_pending: "settings.slackBridge.reason.oauthPending",
  reauth_required: "settings.slackBridge.reason.reauthRequired",
  install_disconnected: "settings.slackBridge.reason.installDisconnected",
  install_revoked: "settings.slackBridge.reason.installRevoked",
  install_quarantined: "settings.slackBridge.reason.installQuarantined",
  credential_missing: "settings.slackBridge.reason.credentialMissing",
  credential_persist_unknown: "settings.slackBridge.reason.credentialPersistUnknown",
  credential_revoked: "settings.slackBridge.reason.credentialRevoked",
  binding_required: "settings.slackBridge.reason.bindingRequired",
  binding_paused: "settings.slackBridge.reason.bindingPaused",
  binding_revoked: "settings.slackBridge.reason.bindingRevoked",
  binding_quarantined: "settings.slackBridge.reason.bindingQuarantined",
  audience_mismatch: "settings.slackBridge.reason.audienceMismatch",
  audience_unavailable: "settings.slackBridge.reason.audienceUnavailable",
  connection_failed: "settings.slackBridge.reason.connectionFailed",
  scope_mismatch: "settings.slackBridge.reason.scopeMismatch",
  verification_required: "settings.slackBridge.reason.verificationRequired",
  delivery_blocked: "settings.slackBridge.reason.deliveryBlocked",
  pair_waiting: "settings.slackBridge.pairWaitingDescription",
};

export function channelPairKey(pair: { raftChannelId: string; slackChannelId: string }): string {
  return `${pair.raftChannelId}:${pair.slackChannelId}`;
}

/**
 * Mapped Slack channels the Raft app isn't (known to be) in, when that is
 * why sync is paused: the one notice a person fixes in Slack.
 */
export function membershipRecovery(snapshot: SlackBridgeSetupSnapshot) {
  const rawHealth = snapshot.rawHealth;
  const reason = rawHealth
    ? projectSlackBridgeHealth({
      ...rawHealth,
      install: rawHealth.install ?? null,
      credential: rawHealth.credential ?? null,
      bindings: rawHealth.bindings ?? [],
      audiences: rawHealth.audiences ?? [],
      lastVerifiedAt: rawHealth.lastVerifiedAt ?? null,
      agentMentionSync: rawHealth.agentMentionSync ?? null,
      failingSurface: rawHealth.failingSurface ?? null,
    }).reason
    : null;
  const withAccessIssues = snapshot.channelPairs
    .map((pair) => snapshot.slackChannels.find((channel) => channel.id === pair.slackChannelId))
    .filter((channel): channel is NonNullable<typeof channel> => channel?.isMember !== true);
  return {
    show: reason === "audience_mismatch" && withAccessIssues.length > 0,
    missing: withAccessIssues.filter((channel) => channel.isMember === false),
    unknown: withAccessIssues.some((channel) => channel.isMember === undefined),
  };
}

/**
 * #587 site 10: the health notices that wait on something outside this page
 * (an app invited back in Slack, a file source, Slack accepting a delivery).
 * While one shows, the page looks again when the person comes back to the tab.
 */
export function healthNoticesWaiting(snapshot: SlackBridgeSetupSnapshot): boolean {
  return membershipRecovery(snapshot).show
    || (snapshot.rawHealth?.attachmentSourceIssues?.length ?? 0) > 0
    || (snapshot.rawHealth?.outboundDeliveries?.length ?? 0) > 0;
}
