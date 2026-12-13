import { isSlackBotFallbackLabel } from "@botiverse/raft-shared";
import type { ExternalActorKind, ExternalMessageAuthorProjection } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";
import type { MessageId } from "../../i18n/messages";

export const EXTERNAL_ACTOR_KIND_MESSAGE_IDS: Record<ExternalActorKind, MessageId> = {
  human: "message.externalIdentity.kind.human",
  guest: "message.externalIdentity.kind.guest",
  remote: "message.externalIdentity.kind.remote",
  bot: "message.externalIdentity.kind.app",
  unknown: "message.externalIdentity.kind.unknown",
};

/** The label of each IM provider a bridge connects (Feishu bridge step 0-D); any other value is shown as given. */
const EXTERNAL_PROVIDER_LABEL_MESSAGE_IDS: Record<string, MessageId> = {
  slack: "message.externalIdentity.provider.slack",
  feishu: "message.externalIdentity.provider.feishu",
};

export function formatExternalProviderLabel(
  provider: string | null | undefined,
  formatMessage: IntlShape["formatMessage"],
): string | null {
  const normalized = provider?.trim();
  if (!normalized) return null;
  const key = normalized.toLowerCase();
  // Own keys only: an unknown value such as `constructor` is shown as given, never an inherited property.
  return Object.hasOwn(EXTERNAL_PROVIDER_LABEL_MESSAGE_IDS, key)
    ? formatMessage({ id: EXTERNAL_PROVIDER_LABEL_MESSAGE_IDS[key]! })
    : normalized;
}

/**
 * The second line of an external member in the @ picker: the member's own
 * provider, then the workspace (tenant) name when there is one, which tells
 * same-name members of two linked workspaces apart (#231).
 */
export function externalMemberMentionDescription(
  member: { provider: string; workspaceName: string | null },
  formatMessage: IntlShape["formatMessage"],
): string {
  const provider = formatExternalProviderLabel(member.provider, formatMessage) ?? member.provider;
  return member.workspaceName ? `${provider} · ${member.workspaceName}` : provider;
}

/** Only replace the synthetic Slack bot label after a verified profile was returned. */
export function externalSenderPresentation(author: ExternalMessageAuthorProjection | null | undefined) {
  const fallback = author?.provider === "slack" && author.actorKind === "bot"
    && isSlackBotFallbackLabel(author.displayName, author.externalActorId);
  return { displayName: (fallback ? author?.profileDisplayName : undefined) || author?.displayName,
    avatarUrl: (fallback ? author?.profileAvatarUrl : undefined) ?? author?.avatarUrl ?? null };
}
