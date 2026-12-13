import type { IntlShape } from "react-intl";
import type { ImBridgeProviderId } from "@botiverse/raft-shared";
import { HEALTH_REASON_ID } from "../../../components/settings/slackBridgeHealth";
import type { MessageId } from "../../../i18n/messages";
import { channelRefText } from "../../../utils/channelSigil";
import { imBridgeProviderDefinition } from "./imBridgeProviderDefinitions";
import type { ImBridgeLinkChangeNotice } from "./useImBridgeLinkChanges";

// The words IM bridge pages share: a reason sentence's values, a link's IM side, a connection's problem, a change's notice.

/** The values every reason sentence may use: `{provider}`, `{remote}` (Slack's #name), `{remoteQ}` (Feishu's quoted name). */
export function imBridgeReasonValues(
  intl: Pick<IntlShape, "formatMessage">,
  provider: ImBridgeProviderId,
  remoteName: string | null,
): Record<string, string> {
  const providerName = intl.formatMessage({ id: imBridgeProviderDefinition(provider).nameId });
  const remote = remoteName === null
    ? intl.formatMessage({ id: "settings.imBridges.remote.unknown" })
    : provider === "slack" ? channelRefText(remoteName) : remoteName;
  // A member never reads a Feishu group's name (managers only): the sentence then reads without it.
  const remoteQ = remoteName === null ? "" : intl.formatMessage({ id: "settings.imBridges.remote.quoted" }, { name: remoteName });
  return { provider: providerName, remote, remoteQ };
}

/**
 * The `{providers, select, ...}` value of a sentence that names the IMs someone can connect: the one provider when only
 * one is on for this server (Slack alone while Feishu's flag is off), else `other` (both).
 */
export function imBridgeProvidersSelect(providers: readonly ImBridgeProviderId[]): ImBridgeProviderId | "other" {
  const distinct = [...new Set(providers)];
  return distinct.length === 1 ? distinct[0]! : "other";
}

/** A link's IM side as the row's second line: "Feishu · Design group" (a member reads only "Feishu"). */
export function imBridgeRemoteLabel(intl: Pick<IntlShape, "formatMessage">, provider: ImBridgeProviderId, remoteName: string | null): string {
  const providerName = intl.formatMessage({ id: imBridgeProviderDefinition(provider).nameId });
  if (remoteName === null) return providerName;
  return intl.formatMessage(
    { id: "settings.imBridges.link.remote" },
    { provider: providerName, remote: provider === "slack" ? channelRefText(remoteName) : remoteName },
  );
}

/** A connection's problem, as its row's third line (only when it isn't normal). */
const FEISHU_HEALTH_REASON_ID: Record<string, MessageId> = {
  reauth_required: "settings.feishuBridge.reauth.title",
  permission_missing: "settings.feishuBridge.missingScope.title",
  binding_quarantined: "settings.imBridges.health.bindingQuarantined",
  callback_unverified: "settings.imBridges.health.nextCallback",
};

export function imBridgeConnectionProblemId(provider: ImBridgeProviderId, reason: string): MessageId | null {
  if (provider === "slack") return Object.hasOwn(HEALTH_REASON_ID, reason) ? HEALTH_REASON_ID[reason as keyof typeof HEALTH_REASON_ID] : null;
  return Object.hasOwn(FEISHU_HEALTH_REASON_ID, reason) ? FEISHU_HEALTH_REASON_ID[reason]! : null;
}

export function imBridgeNoticeText(intl: Pick<IntlShape, "formatMessage">, notice: ImBridgeLinkChangeNotice): string {
  if (notice.kind === "changed") return intl.formatMessage({ id: "settings.imBridges.notice.linkChanged" });
  if (notice.kind === "unread") {
    return intl.formatMessage({ id: notice.changed ? "settings.imBridges.notice.linkChangedUnread" : "settings.imBridges.notice.unread" });
  }
  if (notice.kind === "connection") {
    return intl.formatMessage({ id: "settings.imBridges.reason.connectionNeedsAttention" }, imBridgeReasonValues(intl, notice.provider, null));
  }
  return intl.formatMessage({ id: "settings.imBridges.notice.failed" });
}

/**
 * A row's reason, and for a member "· An owner or admin can fix it" after it. A reason that ends a sentence drops its
 * full stop before the suffix ("…then resume · …", not "…then resume. · …").
 */
export function imBridgeReasonLine(intl: Pick<IntlShape, "formatMessage">, reason: string | null, suffix: string | null): string | null {
  if (!reason || !suffix) return reason ?? suffix;
  return intl.formatMessage({ id: "settings.imBridges.reason.withSuffix" }, { reason: reason.replace(/[.。]$/u, ""), suffix });
}

/** A conversation as the picker lists it: Slack's "#name", a Feishu group's name; its id when the IM gave no name. */
export function imBridgeConversationLabel(provider: ImBridgeProviderId, name: string | null, id: string): string {
  if (name === null) return id;
  return provider === "slack" ? channelRefText(name) : name;
}

/** Why a conversation can't be chosen, under its name in the picker (v3 4.2). Unknown reasons get a plain line. */
export function imBridgeUnavailableConversationId(provider: ImBridgeProviderId, reason: string | null): MessageId {
  switch (reason) {
    case "not_member":
    case "bot_not_in_chat":
    case "feishu_bot_not_in_chat":
      return provider === "slack" ? "settings.imBridges.dialog.unavailable.slackAppNotIn" : "settings.imBridges.dialog.unavailable.feishuBotNotIn";
    case "linked_elsewhere":
      return "settings.imBridges.dialog.unavailable.linkedElsewhere";
    case "external":
    case "feishu_chat_external":
      return "settings.imBridges.dialog.unavailable.external";
    default:
      return "settings.imBridges.dialog.unavailable.other";
  }
}

/**
 * "#design is connected to Design group in Feishu": the toast after a link that syncs (v3 4.2). A conversation with
 * no name (never for an owner or admin) reads as the provider only.
 */
export function imBridgeLinkedToast(intl: Pick<IntlShape, "formatMessage">, channel: string, provider: ImBridgeProviderId, remoteName: string | null): string {
  if (remoteName === null) {
    return intl.formatMessage({ id: "settings.imBridges.toast.linkedUnnamed" }, { channel, provider: intl.formatMessage({ id: imBridgeProviderDefinition(provider).nameId }) });
  }
  return provider === "slack"
    ? intl.formatMessage({ id: "settings.imBridges.toast.linkedSlack" }, { channel, name: channelRefText(remoteName) })
    : intl.formatMessage({ id: "settings.imBridges.toast.linkedFeishu" }, { channel, name: remoteName });
}

/** "#design is connected to Design group.": the first half of a saved-but-waiting banner (v3 4.4). */
export function imBridgeSavedLead(
  intl: Pick<IntlShape, "formatMessage">,
  channel: string,
  provider: ImBridgeProviderId,
  remoteName: string | null,
  waitingOnConnection: boolean,
): string {
  const name = remoteName === null
    ? intl.formatMessage({ id: "settings.imBridges.remote.unknown" })
    : provider === "slack" ? channelRefText(remoteName) : remoteName;
  const id: MessageId = provider === "slack"
    ? waitingOnConnection ? "settings.imBridges.dialog.saved.slackNeedsConnection" : "settings.imBridges.dialog.saved.slack"
    : waitingOnConnection ? "settings.imBridges.dialog.saved.feishuNeedsConnection" : "settings.imBridges.dialog.saved.feishu";
  return intl.formatMessage({ id }, { channel, name });
}
