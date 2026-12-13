/**
 * The Slack bridge's frozen render snapshot as a queued delivery row holds it
 * (design "飞书 bridge MVP" 7.2, step 0-C): moved unchanged out of the
 * delivery worker so the Slack row of the outbound provider contract table
 * owns it, and the worker reads every row through the row's own contract.
 */
import type { externalOutboundDeliveries } from "../db/schema";
import type { SlackBridgeRenderSnapshot } from "./externalDeliveryOutboxService";
import { EXTERNAL_AVATAR_ALLOWED_HOSTS } from "./externalAvatarHosts";

type ExternalOutboundDeliveryRow = typeof externalOutboundDeliveries.$inferSelect;

function validBoundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validIsoDate(value: unknown): value is string {
  return typeof value === "string"
    && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

/**
 * A queued Slack delivery's frozen render snapshot (schemas v3, v4 and v5,
 * every version the Slack v1 delivery contract has written), validated; null
 * when it is not one. The Slack row of the outbound provider contract table
 * (externalDeliveryOutboxService) reads rows with it.
 */
export function parseSlackBridgeFrozenSnapshot(delivery: ExternalOutboundDeliveryRow): SlackBridgeRenderSnapshot | null {
  const value = delivery.renderSnapshot;
  if (!isRecord(value) || !isRecord(value.bindingAuthority)) return null;
  const authority = value.bindingAuthority;
  const topLevelKeys = [
    "schema",
    "sourceMessageId",
    "sourceMessageSeq",
    "canonicalConversationId",
    "level",
    "canonicalRootMessageId",
    "sourcePermalink",
    "senderType",
    "senderId",
    "authorName",
    "authorPresentation",
    "sanitizedText",
    "externalMentions",
    "attachments",
    "bindingAuthority",
    "enqueueRuntimeRevision",
  ] as const;
  // raftMentionSubstitutions is optional on every schema version: v5 writers
  // always emit it, earlier rows and hand-built fixtures may omit it.
  const snapshotV5 = value.schema === "slack-bridge-render-snapshot.v5";
  const strippedValue = Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== "raftMentionSubstitutions"),
  );
  const requiredAuthorityStrings = [
    "provider",
    "environment",
    "appRegistrationId",
    "installId",
    "workspaceId",
    "bindingId",
    "privacyClass",
    "raftChannelId",
    "providerAuthorityId",
    "providerConversationId",
  ] as const;
  const requiredAuthorityRevisions = [
    "connectionEpoch",
    "bindingEpoch",
    "memberRevision",
    "contextRevision",
  ] as const;
  const authorPresentation = isRecord(value.authorPresentation) ? value.authorPresentation : null;
  const snapshotV3 = value.schema === "slack-bridge-render-snapshot.v3";
  const snapshotV4 = value.schema === "slack-bridge-render-snapshot.v4"
    || snapshotV5;
  const authorAvatar = snapshotV4 && authorPresentation && isRecord(authorPresentation.avatar)
    ? authorPresentation.avatar
    : null;
  let authorAvatarValid = snapshotV3 || authorPresentation?.avatar === null;
  if (authorAvatar) {
    try {
      const url = new URL(String(authorAvatar.publicUrl));
      const digest = typeof authorAvatar.contentDigest === "string"
        ? authorAvatar.contentDigest
        : "";
      authorAvatarValid = hasExactKeys(authorAvatar, ["publicUrl", "contentDigest"])
        && url.protocol === "https:"
        && !url.username
        && !url.password
        && !url.search
        && !url.hash
        && /^[0-9a-f]{32}$/u.test(digest)
        && (url.pathname.endsWith(`/${digest}.webp`) || EXTERNAL_AVATAR_ALLOWED_HOSTS.has(url.hostname));
    } catch {
      authorAvatarValid = false;
    }
  }
  const mentionsValid = Array.isArray(value.externalMentions)
    && value.externalMentions.every((mention) => {
      if (!isRecord(mention)) return false;
      const requiredStrings = [
        "projectionId",
        "provider",
        "appRegistrationId",
        "installId",
        "workspaceId",
        "externalActorId",
        "bindingId",
        "conversationId",
        "handleSnapshot",
      ] as const;
      const requiredRevisions = [
        "connectionEpoch",
        "bindingEpoch",
        "memberRevision",
        "contextRevision",
      ] as const;
      return hasExactKeys(mention, [
        ...requiredStrings,
        ...requiredRevisions,
        "freshnessObservedAt",
        "freshnessExpiresAt",
        "resolutionReason",
      ])
        && requiredStrings.every((key) => validBoundedString(mention[key], 320))
        && requiredRevisions.every((key) => positiveInteger(mention[key]))
        && validIsoDate(mention.freshnessObservedAt)
        && validIsoDate(mention.freshnessExpiresAt)
        && Date.parse(mention.freshnessExpiresAt) > Date.parse(mention.freshnessObservedAt)
        && (mention.resolutionReason === "explicit_projection"
          || mention.resolutionReason === "unique_dangling_handle")
        && mention.provider === authority.provider
        && mention.appRegistrationId === authority.appRegistrationId
        && mention.installId === authority.installId
        && mention.workspaceId === authority.workspaceId
        && mention.connectionEpoch === authority.connectionEpoch
        && mention.bindingId === authority.bindingId
        && mention.bindingEpoch === authority.bindingEpoch
        && mention.conversationId === authority.providerConversationId
        && mention.memberRevision === authority.memberRevision
        && mention.contextRevision === authority.contextRevision;
    });
  const substitutions = Array.isArray(value.raftMentionSubstitutions)
    ? value.raftMentionSubstitutions
    : [];
  const substitutionsValid = (value.raftMentionSubstitutions === undefined
    || Array.isArray(value.raftMentionSubstitutions))
    && substitutions.every((substitution) => {
      if (!isRecord(substitution)) return false;
      return hasExactKeys(substitution, [
        "kind",
        "handle",
        "token",
        "installId",
        "bindingId",
        "bindingEpoch",
      ])
        && (substitution.kind === "user" || substitution.kind === "usergroup")
        && validBoundedString(substitution.handle, 160)
        && (substitution.kind === "user"
          ? /^<@[UW][A-Z0-9_]{2,}>$/u.test(String(substitution.token))
          : /^<!subteam\^S[A-Z0-9_]{2,}>$/u.test(String(substitution.token)))
        && substitution.installId === authority.installId
        && substitution.bindingId === authority.bindingId
        && substitution.bindingEpoch === authority.bindingEpoch;
    });
  const attachments = value.attachments;
  const attachmentsValid = Array.isArray(attachments)
    && attachments.length <= 10
    && attachments.every((attachment, messagePosition) => (
      isRecord(attachment)
      && hasExactKeys(attachment, [
        "sourceAttachmentId",
        "objectId",
        "originServerId",
        "storageKey",
        "filename",
        "mimeType",
        "sizeBytes",
        "contentDigest",
        "messagePosition",
      ])
      && validBoundedString(attachment.sourceAttachmentId, 320)
      && validBoundedString(attachment.objectId, 320)
      && validBoundedString(attachment.originServerId, 320)
      && validBoundedString(attachment.storageKey, 1_024)
      && validBoundedString(attachment.filename, 1_024)
      && validBoundedString(attachment.mimeType, 255)
      && positiveInteger(attachment.sizeBytes)
      && (attachment.contentDigest === null
        || (typeof attachment.contentDigest === "string" && /^[0-9a-f]{64}$/.test(attachment.contentDigest)))
      && attachment.messagePosition === messagePosition
    ));
  if (
    !hasExactKeys(strippedValue, topLevelKeys)
    || !hasExactKeys(authority, [...requiredAuthorityStrings, ...requiredAuthorityRevisions])
    || (!snapshotV3 && !snapshotV4)
    || delivery.renderSnapshotSchema !== value.schema
    || value.sourceMessageId !== delivery.sourceMessageId
    || !positiveInteger(value.sourceMessageSeq)
    || !validBoundedString(value.canonicalConversationId, 320)
    || (value.level !== "top_level" && value.level !== "thread")
    || (value.level === "top_level" && value.canonicalRootMessageId !== null)
    || (value.level === "thread" && !validBoundedString(value.canonicalRootMessageId, 320))
    || !validBoundedString(value.sourcePermalink, 2_048)
    || !value.sourcePermalink.startsWith("https://app.slock.ai/s/")
    || (value.senderType !== "user" && value.senderType !== "agent")
    || !validBoundedString(value.senderId, 320)
    || !validBoundedString(value.authorName, 320)
    || !(validBoundedString(value.sanitizedText, 40_000)
      || (value.sanitizedText === "" && attachmentsValid && attachments.length > 0))
    || value.enqueueRuntimeRevision !== delivery.enqueueRuntimeRevision
    || authority.bindingId !== delivery.bindingId
    || authority.bindingEpoch !== delivery.bindingEpoch
    || !requiredAuthorityStrings.every((key) => validBoundedString(authority[key], 320))
    || !requiredAuthorityRevisions.every((key) => positiveInteger(authority[key]))
    || !authorPresentation
    || !hasExactKeys(authorPresentation, snapshotV4
      ? ["displayName", "fallbackKind", "avatar"]
      : ["displayName", "fallbackKind"])
    || !validBoundedString(authorPresentation.displayName, 320)
    || authorPresentation.displayName !== value.authorName
    || (authorPresentation.fallbackKind !== "human" && authorPresentation.fallbackKind !== "agent")
    || !authorAvatarValid
    || !mentionsValid
    || !substitutionsValid
    || !attachmentsValid
  ) return null;
  return {
    ...value,
    schema: value.schema,
    authorPresentation: {
      ...authorPresentation,
      avatar: snapshotV4 ? authorPresentation.avatar : null,
    },
    raftMentionSubstitutions: substitutions,
    attachments,
  } as unknown as SlackBridgeRenderSnapshot;
}

