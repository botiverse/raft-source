/**
 * Sync Core 1B shadow compare (#raft-architecture:#61): runs mobile's Kotlin/JS
 * merge (`@botiverse/raft-message-sync-core` `mergeMessageLattice`) on the same
 * pair `mergeIncomingMessage` merged, and lists the facts where the two
 * results differ. The TypeScript merge always applies; this only reads.
 *
 * The one module that imports the package. It is loaded only through
 * `loadMessageMergeShadowCompare` in store/messageMergeShadow.ts, after the
 * flag is on, so first paint and public Artifact pages never carry it
 * (scripts/check-entry-chunk-structure.ts).
 *
 * Compared, each with the same meaning on both sides: content, body revision,
 * card revision, action card state, seq, createdAt, updatedAt, editedAt,
 * deletedAt, author (senderId), threadId (the thread a message anchors),
 * delegatedBy (its id), whether an older card revision was refused, whether a
 * terminal action card was kept from regressing, and whether stored
 * reactions, attachments, commentRef, resolvedQuotes and action card survive a
 * copy that lacks them.
 *
 * Not compared (no 1:1 web meaning): isSaved, isThreadFollowed, hiddenForMe,
 * replyCount, unreadReplyCount, firstUnreadReplyMessageId (not on the web
 * Message: thread and saved state live in their own stores);
 * needsFullHydration, deletePreview, stalePreviewThreadIdToDelete (mobile's
 * preview-row store; the web merge holds no preview rows);
 * acceptIncomingAuthorPresentation (the web always takes the incoming
 * sender fields); truncated, versionless (no web field); forward bundle,
 * external mention spans, task metadata (no web field with the same rule);
 * deletedBy, delegatedByAgentId (sticky on the web, not in the lattice);
 * decision.kind (no TypeScript counterpart: reported, not compared).
 */
import { mergeMessageLattice } from "@botiverse/raft-message-sync-core";
import type { MessageLatticeMergeResult, MessageLatticeSnapshotInput } from "@botiverse/raft-message-sync-core";
import type { Message } from "./messageStore";
import { isOlderCardRevision, isRegressingActionCardState, messageCardRevision } from "./messageCardRevision";
import { bodyRevisionOf } from "../components/message/messageMutation";
import { delegatedByOf } from "../components/message/delegatedMessage";

export type IncomingMessage = Pick<Message, "id" | "channelId"> & Partial<Message>;

/** The facts compared, as reported in `diff_fields` (a closed set). */
export const SHADOW_FIELDS = [
  "content",
  "body_revision",
  "card_revision",
  "action_card_state",
  "seq",
  "created_at",
  "updated_at",
  "edited_at",
  "deleted_at",
  "author_id",
  "thread_id",
  "delegated_by",
  "older_card_rejected",
  "action_card_regression_blocked",
  "reactions_preserved",
  "attachments_preserved",
  "comment_ref_preserved",
  "resolved_quotes_preserved",
  "action_card_preserved",
] as const;
export type ShadowField = (typeof SHADOW_FIELDS)[number];

export type ShadowCompareResult =
  | { outcome: "match"; ktDecision: string; incomingShape: IncomingShape }
  | { outcome: "diverged"; ktDecision: string; incomingShape: IncomingShape; diffFields: ShadowField[] }
  | { outcome: "error"; errorName: string; incomingShape: IncomingShape };

export type IncomingShape = "full" | "partial";

type Projection = Partial<Record<ShadowField, string | boolean | null>>;

function raw(source: object, key: string): unknown {
  return (source as Record<string, unknown>)[key];
}

function has(source: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(source, key);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A field's value for the lattice: absent stays absent (undefined), anything else as given or null. */
function field<T>(source: object, key: string, read: (value: unknown) => T | null): T | null | undefined {
  return has(source, key) ? read(raw(source, key)) : undefined;
}

function presence(source: object, key: string): boolean | undefined {
  return has(source, key) ? raw(source, key) != null : undefined;
}

function seqOf(value: unknown): bigint | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
}

function cardRevisionOf(actionMetadata: unknown): string | null {
  const revision = messageCardRevision(actionMetadata);
  return revision === undefined ? null : String(revision);
}

function actionCardOf(actionMetadata: unknown): { state: string; confirmationVersion: number | null } | null {
  if (!actionMetadata || typeof actionMetadata !== "object") return null;
  const card = actionMetadata as { kind?: unknown; state?: unknown; confirmationVersion?: unknown };
  if (card.kind !== "action-card" || typeof card.state !== "string") return null;
  const confirmationVersion = typeof card.confirmationVersion === "number" && Number.isSafeInteger(card.confirmationVersion)
    ? card.confirmationVersion
    : null;
  return { state: card.state, confirmationVersion };
}

/** A card message's or action card's identity by value (kind, revision, state), or null for any other metadata. */
function cardValueOf(actionMetadata: unknown): string | null {
  const revision = messageCardRevision(actionMetadata);
  if (revision !== undefined) return `card|${revision}`;
  const actionCard = actionCardOf(actionMetadata);
  return actionCard ? `action|${actionCard.state}|${actionCard.confirmationVersion ?? ""}` : null;
}

/**
 * The web copy as the lattice reads it. A key the copy does not carry stays
 * absent (a partial update says nothing about it); a key it carries as null
 * is null. Revisions are canonical decimal strings, seq a bigint.
 */
export function toLatticeSnapshot(message: object, completeness: "canonical_full" | "partial_realtime"): MessageLatticeSnapshotInput {
  const actionMetadata = raw(message, "actionMetadata");
  const actionCard = actionCardOf(actionMetadata);
  const carriesMetadata = has(message, "actionMetadata");
  return {
    seq: field(message, "seq", seqOf),
    content: field(message, "content", stringOrNull),
    bodyRevision: has(message, "bodyRevision") ? bodyRevisionOf(message) : undefined,
    cardRevision: carriesMetadata ? cardRevisionOf(actionMetadata) : undefined,
    editedAt: field(message, "editedAt", stringOrNull),
    updatedAt: field(message, "updatedAt", stringOrNull),
    deletedAt: field(message, "deletedAt", stringOrNull),
    createdAt: field(message, "createdAt", stringOrNull),
    authorId: field(message, "senderId", stringOrNull),
    threadId: field(message, "threadId", stringOrNull),
    completeness,
    actionCardState: carriesMetadata ? actionCard?.state ?? null : undefined,
    actionCardConfirmationVersion: carriesMetadata ? actionCard?.confirmationVersion ?? null : undefined,
    delegatedBy: has(message, "delegatedBy") ? delegatedByOf(message)?.id ?? null : undefined,
    hasActionCard: carriesMetadata ? cardValueOf(actionMetadata) !== null : undefined,
    hasReactions: presence(message, "reactions"),
    hasAttachments: presence(message, "attachments"),
    hasResolvedQuotes: presence(message, "resolvedQuotes"),
    hasCommentRef: presence(message, "commentRef"),
  };
}

/** A copy with a body, a time and an author is a whole row; anything else is a partial update. */
export function incomingShapeOf(incoming: object): IncomingShape {
  return typeof raw(incoming, "content") === "string"
    && typeof raw(incoming, "createdAt") === "string"
    && typeof raw(incoming, "senderId") === "string"
    ? "full"
    : "partial";
}

/** Stored kept a fact the incoming copy lacked (absent or null). Undefined when the comparison doesn't apply. */
function keptMissing(existing: Message, incoming: IncomingMessage, merged: Message, key: keyof Message): boolean | undefined {
  if (existing[key] == null || incoming[key] != null) return undefined;
  return merged[key] === existing[key];
}

function tsProjection(existing: Message, incoming: IncomingMessage, merged: Message): Projection {
  const olderCard = isOlderCardRevision(messageCardRevision(existing.actionMetadata), messageCardRevision(incoming.actionMetadata));
  const storedCard = cardValueOf(existing.actionMetadata);
  // Compared by value: a refetch carries a new object with the same card.
  const cardCompared = storedCard !== null && incoming.actionMetadata != null;
  return {
    content: merged.content,
    body_revision: bodyRevisionOf(merged),
    card_revision: cardRevisionOf(merged.actionMetadata),
    action_card_state: actionCardOf(merged.actionMetadata)?.state ?? null,
    seq: seqOf(merged.seq)?.toString() ?? null,
    created_at: stringOrNull(merged.createdAt),
    updated_at: stringOrNull(merged.updatedAt),
    edited_at: stringOrNull(raw(merged, "editedAt")),
    deleted_at: stringOrNull(merged.deletedAt),
    author_id: stringOrNull(merged.senderId),
    thread_id: stringOrNull(merged.threadId),
    delegated_by: delegatedByOf(merged)?.id ?? null,
    older_card_rejected: olderCard,
    // A refused copy keeps the card too, so a regressing one counts as blocked either way (as in the lattice).
    action_card_regression_blocked: isRegressingActionCardState(existing.actionMetadata, incoming.actionMetadata),
    reactions_preserved: keptMissing(existing, incoming, merged, "reactions"),
    attachments_preserved: keptMissing(existing, incoming, merged, "attachments"),
    comment_ref_preserved: keptMissing(existing, incoming, merged, "commentRef"),
    resolved_quotes_preserved: keptMissing(existing, incoming, merged, "resolvedQuotes"),
    action_card_preserved: cardCompared ? cardValueOf(merged.actionMetadata) === storedCard : undefined,
  };
}

function ktProjection(result: MessageLatticeMergeResult, ts: Projection, existing: Message, incoming: IncomingMessage): Projection {
  // A preservation fact is compared only where the TS side says it applies.
  const preserved = (key: ShadowField, value: boolean): boolean | undefined => (ts[key] === undefined ? undefined : value);
  return {
    content: result.content,
    body_revision: result.bodyRevision ?? null,
    card_revision: result.cardRevision ?? null,
    action_card_state: result.actionCardState ?? null,
    seq: result.seq == null ? null : result.seq.toString(),
    created_at: result.createdAt ?? null,
    updated_at: result.updatedAt ?? null,
    edited_at: result.editedAt ?? null,
    deleted_at: result.deletedAt ?? null,
    author_id: result.authorId ?? null,
    thread_id: result.threadId ?? null,
    delegated_by: result.delegatedBy ?? null,
    older_card_rejected: result.rejectedByOlderCardRevision,
    action_card_regression_blocked: result.blockedActionCardRegression,
    reactions_preserved: preserved("reactions_preserved", result.preserveStoredReactions),
    attachments_preserved: preserved("attachments_preserved", result.preserveStoredAttachments),
    comment_ref_preserved: preserved("comment_ref_preserved", result.preserveStoredCommentRef),
    resolved_quotes_preserved: preserved("resolved_quotes_preserved", result.preserveStoredResolvedQuotes),
    // The lattice's flag means "kept the stored card over the incoming one": taking an incoming card of the same value keeps it too.
    action_card_preserved: preserved(
      "action_card_preserved",
      result.preserveStoredActionCard || cardValueOf(incoming.actionMetadata) === cardValueOf(existing.actionMetadata),
    ),
  };
}

const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function errorNameOf(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  return ERROR_NAME.test(name) ? name : "other";
}

/** Compare one merge. Never throws: a lattice failure is an `error` outcome. */
export function compareMessageMerge(existing: Message, incoming: IncomingMessage, merged: Message): ShadowCompareResult {
  const incomingShape = incomingShapeOf(incoming);
  try {
    const result = mergeMessageLattice(
      toLatticeSnapshot(existing, "canonical_full"),
      toLatticeSnapshot(incoming, incomingShape === "full" ? "canonical_full" : "partial_realtime"),
    );
    const ts = tsProjection(existing, incoming, merged);
    const kt = ktProjection(result, ts, existing, incoming);
    const diffFields = SHADOW_FIELDS.filter((key) => ts[key] !== kt[key]);
    const ktDecision = ERROR_NAME.test(result.decision.kind) ? result.decision.kind : "other";
    return diffFields.length === 0
      ? { outcome: "match", ktDecision, incomingShape }
      : { outcome: "diverged", ktDecision, incomingShape, diffFields };
  } catch (error) {
    return { outcome: "error", errorName: errorNameOf(error), incomingShape };
  }
}
