// A message this client may already hold changed in place: apply its new copy
// by id, merge-only (never appended, no unread). One path for both ways it
// arrives: the live `message:updated` (socketBridge.ts) and the sync log's
// `message` entity (GET /api/sync/changes, RFC 082 §4.4), which is how a tab
// that was asleep catches up on a card message's update.

import { extractSameConversationQuoteBlocks, hasSameConversationQuoteRef, LOCAL_MESSAGE_PATCH_SOURCES } from "@botiverse/raft-shared";
import type { LocalMessagePatchSource } from "@botiverse/raft-shared";
import { isRetractedMessage } from "../components/message/delegatedMessage";
import { emitStateViolationTrace } from "../utils/stateViolationTrace";
import { useInboxStore } from "./inboxStore";
import {
  noteLocalMessagePatchMatched,
  popActiveLocalPatchContext,
  pushActiveLocalPatchContext,
} from "./localMessagePatchTracker";
import type { ActiveLocalPatchContext } from "./localMessagePatchTracker";
import { noteOutlineMessageUpdated } from "./messageOutlineStore";
import { useMessageStore } from "./messageStore";
import type { Message, ReceiverPrivateIngressContext } from "./messageStore";
import { consumeThreadReplyUpdateWithSyncCore } from "./threadRepliesSyncDomain";
import { useThreadStore } from "./threadStore";
import { hydrateLiveMessageResolvedQuotes } from "./resolvedQuotesHydrationStore";

export { noteLocalMessagePatchMatched };

/** A thread reply's new copy, into its thread's reply scope (when that scope is held). */
export function applyThreadReplyUpdate(msg: Message, ingressContext: ReceiverPrivateIngressContext): void {
  const parentMessageId = msg.conversationContext?.parentMessageId;
  const replyUpdate = consumeThreadReplyUpdateWithSyncCore(msg, {
    serverId: ingressContext.serverId,
    principalId: ingressContext.principalId,
    ingressContext,
  }, parentMessageId ? useThreadStore.getState().replyScopes[parentMessageId] : undefined);
  if (replyUpdate) useThreadStore.getState().applyReplyScope(replyUpdate.parentMessageId, replyUpdate.scope);
}

export type MessageUpdatePatch = Pick<Message, "id" | "channelId"> & Partial<Message>;

export interface LocalMessagePatchOptions {
  /** Closed caller category for `slock.state.violation` attribution on unexpected miss. */
  source?: LocalMessagePatchSource;
  /**
   * Whether the patch is expected to match at least one cached timeline or
   * mounted thread surface (`true` by default; `false` when a caller unmounted
   * while an async mutation was in flight).
   */
  expectHit?: boolean;
  /** Optional clock override for deterministic unit tests. */
  nowMs?: number;
}

const messageUpdatedListeners = new Set<(msg: MessageUpdatePatch) => boolean | void>();

function normalizePatchSource(source: unknown): LocalMessagePatchSource {
  return typeof source === "string" && (LOCAL_MESSAGE_PATCH_SOURCES as readonly string[]).includes(source)
    ? (source as LocalMessagePatchSource)
    : "other";
}

/** Hear every message's new copy or local mutation patch, live or from the sync log (open thread parent and reply surfaces). */
export function subscribeMessageUpdated(listener: (msg: MessageUpdatePatch) => boolean | void): () => void {
  messageUpdatedListeners.add(listener);
  return () => { messageUpdatedListeners.delete(listener); };
}

/**
 * Apply an authoritative local mutation patch (such as an action-card execute
 * response) to cached buckets and open thread surfaces. Returns `true` when at
 * least one timeline cache or mounted thread subscription matched `patch.id`.
 * When `expectHit` is true (default) and no surface matched, emits a coalesced
 * `slock.state.violation` (`local_message_patch_miss`) with zero message content
 * or entity IDs.
 */
export function applyLocalMessagePatch(
  patch: MessageUpdatePatch,
  options?: LocalMessagePatchOptions,
): boolean {
  const storeState = useMessageStore.getState();
  const bucketMatched = (storeState.channelMessages[patch.channelId] ?? []).some((m) => m.id === patch.id);
  const visibleMatched = storeState.messages.some((m) => m.id === patch.id);
  storeState.updateMessage(patch);

  const listeners = [...messageUpdatedListeners];
  const ctx: ActiveLocalPatchContext = {
    targetMessageId: patch.id,
    matched: bucketMatched || visibleMatched,
  };
  pushActiveLocalPatchContext(ctx);
  try {
    for (const listener of listeners) {
      if (listener(patch) === true) ctx.matched = true;
    }
  } finally {
    popActiveLocalPatchContext();
  }

  if (!ctx.matched && (options?.expectHit ?? true)) {
    const source = normalizePatchSource(options?.source);
    emitStateViolationTrace({
      domain: "messages",
      entityId: "none",
      violationKind: "local_message_patch_miss",
      epoch: source,
      same_activity: false,
      same_detail_kind: false,
      same_detail_presence: false,
      same_detail_bucket: false,
      event: `local_message_patch:${source}`,
      outcomeDetail: `local_message_patch_miss;source=${source};subscribers=${listeners.length}`,
    }, options?.nowMs);
  }
  return ctx.matched;
}

/** Whether a quote block's `msg=<id>` (an 8-character short id or the full id) names this message. */
function quoteRefNames(refId: string, messageId: string): boolean {
  const id = messageId.toLowerCase();
  return refId === id || (refId.length === 8 && id.startsWith(refId));
}

/**
 * A quoted message was deleted or edited (#proj-chat:#64, Lagoon c4c576f2):
 * the loaded replies in its conversation that quote it ask the server again
 * for their quotes (`GET /messages/:id/resolved-quotes`), whose answer
 * (`resolvedQuotes`, and `quoteStatuses` once the server sends them) says
 * what each quote shows now. Same-conversation quotes only, so only the
 * conversation's own loaded rows are looked at.
 */
export function refreshQuotesOfChangedMessage(msg: Pick<Message, "id" | "channelId" | "deletedAt"> & { editedAt?: unknown }): void {
  if (!isRetractedMessage(msg) && msg.editedAt == null) return;
  refreshQuotesNaming(msg.id, msg.channelId);
}

/**
 * The loaded replies that quote this message ask the server again for their
 * quotes: in its conversation, and, for a thread root, in its thread (a reply
 * there may quote the root it hangs under).
 */
export function refreshQuotesNaming(messageId: string, channelId: string): void {
  const { channelMessages } = useMessageStore.getState();
  const root = channelMessages[channelId]?.find((row) => row.id === messageId);
  const thread = root?.threadId || useThreadStore.getState().summaries[messageId]?.threadChannelId || null;
  for (const conversation of thread && thread !== channelId ? [channelId, thread] : [channelId]) {
    for (const row of channelMessages[conversation] ?? []) {
      if (row.id === messageId || !hasSameConversationQuoteRef(row.content ?? "")) continue;
      if (extractSameConversationQuoteBlocks(row.content).some((block) => quoteRefNames(block.refId, messageId))) {
        hydrateLiveMessageResolvedQuotes(row, { force: true });
      }
    }
  }
}

/** A message's new copy: the conversation's rows, its thread's replies, (RFC 077) a retraction's Activity preview, and its listeners. */
export function applyMessageUpdated(msg: Message, ingressContext: ReceiverPrivateIngressContext): void {
  useMessageStore.getState().updateMessage(msg);
  noteOutlineMessageUpdated(msg);
  applyThreadReplyUpdate(msg, ingressContext);
  hydrateLiveMessageResolvedQuotes(msg, { force: true });
  refreshQuotesOfChangedMessage(msg);
  if (isRetractedMessage(msg)) useInboxStore.getState().retractPreview(msg.id, msg.content);
  for (const listener of [...messageUpdatedListeners]) listener(msg);
}
