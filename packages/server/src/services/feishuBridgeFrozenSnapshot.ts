/**
 * The Feishu bridge's frozen render snapshot (design "飞书 bridge MVP" 5.2;
 * F5a, #botiverse-raft-IM-bridge:#73): what a queued Feishu delivery row
 * holds, frozen at enqueue by the Feishu row of the outbound provider contract
 * table (externalDeliveryOutboxService) and read back here, validated.
 *
 * - The fields every provider freezes (source message, conversation, level,
 *   root, permalink, sender, author name, sanitized text, binding authority,
 *   runtime revision), as Slack's v5.
 * - `externalMentions`: the message's external mention facts, as Slack's (the
 *   shared worker checks them against `external_mention_facts`).
 * - `feishuMentions`: where each picked Feishu member's `@label` sits in the
 *   text (open_id, label, [start, end) in UTF-16 units), found at enqueue the
 *   way Slack finds its `@handle`; the renderer turns only these into `<at>`.
 * - `attachments`: the message's files, frozen at enqueue as Slack's are (②,
 *   #botiverse-raft-IM-bridge:#81); the Feishu runtime uploads and sends them
 *   itself after the body (feishuBridgeOutboundAttachments). The shared outbox
 *   builds transfer jobs only for a Slack snapshot, so a Feishu file never has
 *   one. Rows queued before ② carry `[]`. `unsyncedAttachmentCount` is how
 *   many live files the source has; the body's notice line counts those not
 *   sent (5.3).
 * - No Raft-member or Agent mention substitution (they stay `@handle`), no
 *   author avatar (Feishu cannot change a bot's avatar per message).
 */
import { structuredRaftMentionRanges } from "@botiverse/raft-shared";

import type { externalOutboundDeliveries } from "../db/schema";
import type { FeishuBridgeFrozenAttachment } from "./feishuBridgeOutboundAttachments";
import type {
  ProviderNeutralOutboundBindingAuthority,
  SlackBridgeFrozenExternalMention,
} from "./externalDeliveryOutboxService";

export const FEISHU_BRIDGE_DELIVERY_CONTRACT_VERSION = "feishu-bridge-delivery.v1" as const;
export const FEISHU_BRIDGE_RENDER_SNAPSHOT_SCHEMA = "feishu-bridge-render-snapshot.v1" as const;

/** A picked Feishu member's label in the frozen text. */
export interface FeishuBridgeFrozenMentionSpan {
  /** The member's open_id. */
  externalActorId: string;
  /** The text at [start, end): `@` and the label. */
  handle: string;
  start: number;
  end: number;
}

export interface FeishuBridgeRenderSnapshot {
  schema: typeof FEISHU_BRIDGE_RENDER_SNAPSHOT_SCHEMA;
  sourceMessageId: string;
  sourceMessageSeq: number;
  canonicalConversationId: string;
  level: "top_level" | "thread";
  canonicalRootMessageId: string | null;
  sourcePermalink: string;
  senderType: "user" | "agent";
  senderId: string;
  authorName: string;
  sanitizedText: string;
  externalMentions: SlackBridgeFrozenExternalMention[];
  feishuMentions: FeishuBridgeFrozenMentionSpan[];
  /** The files frozen at enqueue, in message order (empty for a delivery queued before ②). */
  attachments: FeishuBridgeFrozenAttachment[];
  /** Live files the source message had at enqueue (frozen or not). */
  unsyncedAttachmentCount: number;
  bindingAuthority: ProviderNeutralOutboundBindingAuthority;
  enqueueRuntimeRevision: string;
}

type ExternalOutboundDeliveryRow = typeof externalOutboundDeliveries.$inferSelect;

/**
 * Where each picked member's `@label` sits in `text`: wherever Raft itself
 * writes that label as a structured mention (structuredRaftMentionRanges: not
 * in code or a link label, non-Latin names included; the web draws the chip
 * there). Each range is the `@label`. Two members picked under one label are
 * both kept here; the renderer leaves such a label literal. Sorted, never
 * overlapping (a range already taken keeps its first member).
 */
export function feishuMentionSpans(
  text: string,
  mentions: readonly { externalActorId: string; handleSnapshot: string }[],
  /**
   * IM members' `@` read from the body at send (imMemberMentionService): the place their fact recorded,
   * kept only while the text there is still the label. Never searched for by name.
   */
  placed: readonly FeishuBridgeFrozenMentionSpan[] = [],
): FeishuBridgeFrozenMentionSpan[] {
  const spans: FeishuBridgeFrozenMentionSpan[] = placed.filter((span) => (
    Number.isInteger(span.start) && Number.isInteger(span.end) && span.start >= 0 && span.end > span.start
    && text.slice(span.start, span.end) === span.handle
  ));
  for (const mention of mentions) {
    const label = mention.handleSnapshot.trim();
    // A label written with its `@` is a placed one (above), never looked for in the text.
    if (!label || label.startsWith("@")) continue;
    for (const range of structuredRaftMentionRanges(text, label)) {
      const handle = text.slice(range.start, range.end);
      if (!handle.startsWith("@")) continue; // a link to the member's ref: its label is the author's link text
      spans.push({ externalActorId: mention.externalActorId, handle, start: range.start, end: range.end });
    }
  }
  spans.sort((left, right) => left.start - right.start || (right.end - right.start) - (left.end - left.start)
    || left.externalActorId.localeCompare(right.externalActorId));
  const kept: FeishuBridgeFrozenMentionSpan[] = [];
  for (const span of spans) {
    const last = kept[kept.length - 1];
    if (last && span.start < last.end && !(span.start === last.start && span.end === last.end)) continue;
    kept.push(span);
  }
  return kept;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validBoundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validIsoDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

const AUTHORITY_STRINGS = [
  "provider", "environment", "appRegistrationId", "installId", "workspaceId", "bindingId",
  "raftChannelId", "providerAuthorityId", "providerConversationId",
] as const;
const AUTHORITY_REVISIONS = ["connectionEpoch", "bindingEpoch", "memberRevision", "contextRevision"] as const;
const MENTION_STRINGS = [
  "projectionId", "provider", "appRegistrationId", "installId", "workspaceId", "externalActorId",
  "bindingId", "conversationId", "handleSnapshot",
] as const;

function validAuthority(value: unknown): value is ProviderNeutralOutboundBindingAuthority {
  return isRecord(value)
    && hasExactKeys(value, [...AUTHORITY_STRINGS, ...AUTHORITY_REVISIONS, "privacyClass"])
    && value.provider === "feishu"
    && AUTHORITY_STRINGS.every((key) => validBoundedString(value[key], 320))
    && AUTHORITY_REVISIONS.every((key) => positiveInteger(value[key]))
    && (value.privacyClass === "public" || value.privacyClass === "private");
}

function validMention(value: unknown, authority: ProviderNeutralOutboundBindingAuthority): boolean {
  if (!isRecord(value)) return false;
  return hasExactKeys(value, [...MENTION_STRINGS, ...AUTHORITY_REVISIONS, "freshnessObservedAt", "freshnessExpiresAt", "resolutionReason"])
    && MENTION_STRINGS.every((key) => validBoundedString(value[key], 320))
    && AUTHORITY_REVISIONS.every((key) => positiveInteger(value[key]))
    && validIsoDate(value.freshnessObservedAt)
    && validIsoDate(value.freshnessExpiresAt)
    && Date.parse(value.freshnessExpiresAt) > Date.parse(value.freshnessObservedAt)
    && (value.resolutionReason === "explicit_projection" || value.resolutionReason === "unique_dangling_handle")
    && value.provider === authority.provider
    && value.appRegistrationId === authority.appRegistrationId
    && value.installId === authority.installId
    && value.workspaceId === authority.workspaceId
    && value.connectionEpoch === authority.connectionEpoch
    && value.bindingId === authority.bindingId
    && value.bindingEpoch === authority.bindingEpoch
    && value.conversationId === authority.providerConversationId;
  // Each fact keeps its own member row's revisions (both positive, checked above), not the pair's (peng #73).
}

const ATTACHMENT_KEYS = [
  "sourceAttachmentId", "objectId", "originServerId", "storageKey", "filename", "mimeType", "sizeBytes", "contentDigest",
  "messagePosition",
] as const;

/** One frozen file: exactly the shared fields, bounded, at its place in the list. */
function validFrozenAttachment(value: unknown, index: number): value is FeishuBridgeFrozenAttachment {
  if (!isRecord(value) || !hasExactKeys(value, ATTACHMENT_KEYS)) return false;
  return ["sourceAttachmentId", "objectId", "originServerId"].every((key) => validBoundedString(value[key], 64))
    && validBoundedString(value.storageKey, 1024)
    && validBoundedString(value.filename, 1024)
    && validBoundedString(value.mimeType, 255)
    && nonNegativeInteger(value.sizeBytes)
    && (value.contentDigest === null || (typeof value.contentDigest === "string" && /^[0-9a-f]{64}$/u.test(value.contentDigest)))
    && value.messagePosition === index;
}

/**
 * A queued Feishu delivery's frozen render snapshot, validated; null when it
 * is not one (an unknown schema, a missing or extra field, a mention span
 * outside the text or naming a member the facts do not, an attachment that
 * is not exactly one frozen file, more frozen files than live ones).
 */
export function parseFeishuBridgeFrozenSnapshot(delivery: ExternalOutboundDeliveryRow): FeishuBridgeRenderSnapshot | null {
  const value = delivery.renderSnapshot;
  if (!isRecord(value) || value.schema !== FEISHU_BRIDGE_RENDER_SNAPSHOT_SCHEMA) return null;
  if (!hasExactKeys(value, [
    "schema", "sourceMessageId", "sourceMessageSeq", "canonicalConversationId", "level", "canonicalRootMessageId",
    "sourcePermalink", "senderType", "senderId", "authorName", "sanitizedText", "externalMentions", "feishuMentions",
    "attachments", "unsyncedAttachmentCount", "bindingAuthority", "enqueueRuntimeRevision",
  ])) return null;
  const authority = value.bindingAuthority;
  if (!validAuthority(authority)) return null;
  const text = value.sanitizedText;
  if (typeof text !== "string") return null;
  const level = value.level;
  if (level !== "top_level" && level !== "thread") return null;
  const root = value.canonicalRootMessageId;
  if (level === "top_level" ? root !== null : !validBoundedString(root, 320)) return null;
  if (!validBoundedString(value.sourceMessageId, 320) || !positiveInteger(value.sourceMessageSeq)
    || !validBoundedString(value.canonicalConversationId, 320) || !validBoundedString(value.sourcePermalink, 2048)
    || (value.senderType !== "user" && value.senderType !== "agent") || !validBoundedString(value.senderId, 320)
    || !validBoundedString(value.authorName, 320) || !validBoundedString(value.enqueueRuntimeRevision, 160)
    || !nonNegativeInteger(value.unsyncedAttachmentCount)) return null;
  if (!Array.isArray(value.attachments) || value.attachments.length > value.unsyncedAttachmentCount) return null;
  const attachmentIds = new Set<string>();
  for (const [index, attachment] of value.attachments.entries()) {
    if (!validFrozenAttachment(attachment, index) || attachmentIds.has(attachment.sourceAttachmentId)) return null;
    attachmentIds.add(attachment.sourceAttachmentId);
  }
  const mentions = value.externalMentions;
  if (!Array.isArray(mentions) || !mentions.every((mention) => validMention(mention, authority))) return null;
  const picked = new Set(mentions.map((mention) => (mention as { externalActorId: string }).externalActorId));
  const spans = value.feishuMentions;
  if (!Array.isArray(spans)) return null;
  let last: { start: number; end: number } = { start: 0, end: 0 };
  for (const span of spans) {
    if (!isRecord(span) || !hasExactKeys(span, ["externalActorId", "handle", "start", "end"])) return null;
    if (!validBoundedString(span.externalActorId, 160) || !picked.has(span.externalActorId)) return null;
    if (!nonNegativeInteger(span.start) || !positiveInteger(span.end) || span.end <= span.start || span.end > text.length) return null;
    // In order, never overlapping, except the very same range picked for two members (left literal when rendered).
    const sameRange = span.start === last.start && span.end === last.end;
    if (!sameRange && span.start < last.end) return null;
    if (typeof span.handle !== "string" || text.slice(span.start, span.end) !== span.handle) return null;
    last = { start: span.start, end: span.end };
  }
  return value as unknown as FeishuBridgeRenderSnapshot;
}
