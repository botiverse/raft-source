import type { Dispatch, SetStateAction } from "react";
import { compareMessagesForDisplay, isMatchingOptimisticMessage, mergeIncomingMessage } from "../../store/messageStore";
import type { Message } from "../../store/messageStore";
import { noteLocalMessagePatchMatched } from "../../store/localMessagePatchTracker";
import { isCanonicalMessageReaction } from "../../store/normalizedMessageReactions";
import { coerceWireMessageSeq } from "../../store/wireMessageSeq";

export const EMPTY_MESSAGES: Message[] = [];
export const THREAD_LATEST_WINDOW_LIMIT = 50;
/** The 8-character id agents see in message headers (`msg=c1d2e3f4`). */
export const SHORT_MESSAGE_ID = /^[0-9a-f]{8}$/i;

// Share the messageStore's canonical ordering so a thread reply stream sorts
// IDENTICALLY to the main list. The old local comparator sank every not-yet-`seq`
// optimistic row below all persisted rows, so an optimistic reply jumped position
// the moment the server echo arrived with a `seq`; `compareMessagesForDisplay`
// instead orders it by `createdAt` where its future `seq` will land (task #480).
export function sortThreadMessages(msgs: Message[]): Message[] {
  return [...msgs].sort(compareMessagesForDisplay);
}

function sameReactions(
  a: Message["reactions"],
  b: Message["reactions"],
): boolean {
  if (a === b) return true;
  const la = a?.length ?? 0;
  const lb = b?.length ?? 0;
  if (la !== lb) return false;
  if (la === 0) return true;
  for (let i = 0; i < la; i += 1) {
    const left = a![i];
    const right = b![i];
    if (left.emoji !== right.emoji || left.count !== right.count) return false;
    if ("reactorIds" in left && "reactorIds" in right) {
      if (left.reactorIds.length !== right.reactorIds.length) return false;
      continue;
    }
    if (isCanonicalMessageReaction(left) && isCanonicalMessageReaction(right)) {
      if (JSON.stringify(left.previewK) !== JSON.stringify(right.previewK)) return false;
      continue;
    }
    return false;
  }
  return true;
}

export function sameMessageList(a: Message[], b: Message[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.id !== right.id ||
      left.seq !== right.seq ||
      left.content !== right.content ||
      left.createdAt !== right.createdAt ||
      left.deletedAt !== right.deletedAt ||
      left.actionMetadata !== right.actionMetadata ||
      left.commentRef !== right.commentRef ||
      left.taskCurrentProjection !== right.taskCurrentProjection ||
      left.sendFailure !== right.sendFailure
    ) {
      return false;
    }
    // Reactions mutate in-place on a stored message when someone toggles an
    // emoji; without this check we'd shallow-equal a reaction-only diff and
    // skip the local `messages` setState, leaving the thread UI stale until
    // refresh. task #290.
    if (!sameReactions(left.reactions, right.reactions)) {
      return false;
    }
  }
  return true;
}

export function mergeThreadMessages(existing: Message[], incoming: Message[]): Message[] {
  if (incoming.length === 0) return existing;

  const byId = new Map(existing.map((msg) => [msg.id, msg]));
  for (const msg of incoming) {
    const known = byId.get(msg.id);
    byId.set(msg.id, known ? keepPanelPlace(keepViewerResolvedQuotes(msg, known), known) : msg);
  }

  const merged = [...byId.values()];
  const realMessages = merged.filter((msg) => !msg.id.startsWith("optimistic-"));
  const optimisticIdsToDrop = new Set<string>();
  for (const real of sortThreadMessages(realMessages)) {
    const matchingOptimistic = merged.find(
      (optimistic) => !optimisticIdsToDrop.has(optimistic.id) && isMatchingOptimisticMessage(optimistic, real)
    );
    if (matchingOptimistic) {
      optimisticIdsToDrop.add(matchingOptimistic.id);
      const withQuotes = keepViewerResolvedQuotes(real, matchingOptimistic);
      if (withQuotes !== real) byId.set(real.id, withQuotes);
    }
  }
  const kept = optimisticIdsToDrop.size > 0 ? [...byId.values()] : merged;
  const next = sortThreadMessages(placeSendingRowsLast(kept.filter((msg) => !optimisticIdsToDrop.has(msg.id))));

  return sameMessageList(existing, next) ? existing : next;
}

/**
 * Live `message:new` / `thread:updated` replies are room broadcasts, so they
 * never carry the viewer-scoped `resolvedQuotes`. The row they replace (the
 * sender's own optimistic row, or a copy that came with the sender's HTTP
 * answer) may already have them for the same content: keep them, or a just-sent
 * Quote Reply flashes as a plain blockquote until the async hydration lands.
 */
function keepViewerResolvedQuotes(next: Message, known: Message): Message {
  if (next.resolvedQuotes != null || !known.resolvedQuotes) return next;
  if (next.content !== undefined && next.content !== known.content) return next;
  return { ...next, resolvedQuotes: known.resolvedQuotes };
}

/**
 * The store's copy of a row being sent carries the store's display seq, which
 * can be below the replies this panel read itself: the place the panel gave it
 * (placeSendingRowsLast) stays, so a row marked "Not sent" does not jump up.
 */
function keepPanelPlace(next: Message, known: Message): Message {
  if (typeof next.seq === "number" || (known.optimisticDisplaySeq ?? 0) <= (next.optimisticDisplaySeq ?? 0)) return next;
  return { ...next, optimisticDisplaySeq: known.optimisticDisplaySeq };
}

/**
 * A row being sent sorts by the display seq the store gave it: one past the
 * highest seq the store has seen (`addOptimisticMessage`). The replies this
 * panel shows are read by the panel itself (its first page, catch-up, live
 * `thread:updated` replies), not through the store, so they can all be above
 * that number, and the row sorted above them: at the top of the thread until
 * its echo replaced it at the bottom. Its seq will be above every reply this
 * panel has seen (one that arrives before the echo was numbered first), so
 * on every merge it goes past the highest seq shown. Rows being sent keep
 * their send order (equal display seqs fall to createdAt, then the id).
 * A row marked "Not sent" is no longer on its way: it keeps its place, and
 * replies that come after it show below it.
 */
function placeSendingRowsLast(rows: Message[]): Message[] {
  let maxShownSeq = 0;
  for (const row of rows) {
    if (typeof row.seq === "number" && row.seq > maxShownSeq) maxShownSeq = row.seq;
  }
  return rows.map((row) => {
    if (typeof row.seq === "number" || !row.id.startsWith("optimistic-") || row.sendFailure) return row;
    if ((row.optimisticDisplaySeq ?? 0) > maxShownSeq) return row;
    return { ...row, optimisticDisplaySeq: maxShownSeq + 1 };
  });
}

/**
 * Apply `message:updated` payloads to rows already owned by this thread.
 * Some update producers intentionally send a sparse patch (attachment-comment
 * privacy scrubbing is `{ id, channelId, commentRef }`), so replacing the row
 * would erase required message fields such as `content`. Unknown ids are wake
 * signals for another read model, not permission to append an incomplete row.
 */
export function mergeThreadMessageUpdates(
  existing: Message[],
  updates: Array<Pick<Message, "id" | "channelId"> & Partial<Message>>,
): Message[] {
  if (existing.length === 0 || updates.length === 0) return existing;

  const updatesById = new Map(updates.map((update) => [update.id, update]));
  let changed = false;
  const merged = existing.map((message) => {
    const update = updatesById.get(message.id);
    if (!update) return message;
    noteLocalMessagePatchMatched(update.id);
    const next = mergeIncomingMessage(message, update);
    if (next !== message) changed = true;
    return next;
  });

  return changed ? sortThreadMessages(merged) : existing;
}

/**
 * Optimistic rows reach the panel only from the store bucket. One the bucket
 * no longer has was either replaced by its server row (which the same merge
 * brings) or removed there (a failed send deleted): drop it from the panel.
 */
export function dropOptimisticRowsGoneFromBucket(existing: Message[], bucket: readonly Message[]): Message[] {
  const inBucket = new Set(bucket.map((message) => message.id));
  const next = existing.filter((message) => !message.id.startsWith("optimistic-") || inBucket.has(message.id));
  return next.length === existing.length ? existing : next;
}

/**
 * Project the shared message-store bucket into the thread panel's explicit
 * local history window. `sync:resume` is an event-replay stream, not a history
 * loader: on a fresh session it can contain every reply created after the
 * parent channel's last seen seq. Merging that bucket wholesale silently
 * bypasses the thread's latest-50 / prepend pagination contract.
 *
 * Existing rows may always receive canonical updates. New rows may only land
 * inside the window's loaded lower bound; a latest-aligned window also accepts
 * genuinely newer/optimistic rows, while a focused historical window keeps its
 * upper gap intact. An empty latest window may use a bounded cache tail to
 * avoid a blank flash, but never hydrates unbounded history from replay.
 */
export function mergeThreadBucketWithinWindow(
  existing: Message[],
  incoming: Message[],
  hasNewer: boolean,
  latestLimit = THREAD_LATEST_WINDOW_LIMIT,
): Message[] {
  if (incoming.length === 0) return existing;

  if (existing.length === 0) {
    if (hasNewer) return existing;
    const latest = sortThreadMessages(incoming).slice(-latestLimit);
    return mergeThreadMessages(existing, latest);
  }

  const existingIds = new Set(existing.map((message) => message.id));
  const persistedSeqs = existing
    .map((message) => message.seq)
    .filter((seq): seq is number => typeof seq === "number");
  if (persistedSeqs.length === 0) {
    const existingUpdates = incoming.filter((message) => existingIds.has(message.id));
    if (hasNewer) return mergeThreadMessages(existing, existingUpdates);

    const latestPersisted = sortThreadMessages(
      incoming.filter((message) => typeof message.seq === "number"),
    ).slice(-latestLimit);
    const optimistic = incoming.filter((message) => message.id.startsWith("optimistic-"));
    return mergeThreadMessages(existing, [...latestPersisted, ...optimistic, ...existingUpdates]);
  }

  const minSeq = Math.min(...persistedSeqs);
  const maxSeq = Math.max(...persistedSeqs);
  const withinWindow = incoming.filter((message) => {
    if (existingIds.has(message.id)) return true;
    if (message.id.startsWith("optimistic-")) return !hasNewer;
    if (typeof message.seq !== "number" || message.seq < minSeq) return false;
    return !hasNewer || message.seq <= maxSeq + 1;
  });
  return mergeThreadMessages(existing, withinWindow);
}

export function onlyThreadMessages(threadChannelId: string, messages: Message[]): Message[] {
  // ThreadPanel can be opened from permalinks whose `msg=` points at a parent
  // channel message. `/messages/context/:id` follows that id's own channel, so
  // defensively keep the reply timeline scoped to the concrete thread channel.
  return messages.filter((msg) => msg.channelId === threadChannelId);
}

export function findThreadParentMessage(
  parentChannelBucket: Message[],
  parentMessageId: string | null,
  parentChannelId: string | null,
): Message | null {
  if (!parentMessageId || !parentChannelId) return null;
  return parentChannelBucket.find((msg) => msg.id === parentMessageId) ?? null;
}

export function findCachedThreadParentMessage(
  channelMessages: Record<string, Message[]> | undefined,
  parentChannelId: string,
  parentMessageId: string,
): Message | null {
  return findThreadParentMessage(channelMessages?.[parentChannelId] ?? EMPTY_MESSAGES, parentMessageId, parentChannelId);
}

export function pickFreshThreadParentMessage(
  contextParent: Message | null,
  cachedParent: Message | null,
): Message | null {
  return cachedParent ?? contextParent;
}

export function syncThreadParentMessageFromStore(
  storeParentMessage: Message | null,
  setParentMessage: Dispatch<SetStateAction<Message | null>>,
): void {
  if (storeParentMessage) setParentMessage(storeParentMessage);
}

export function applyThreadParentMessagePatch(
  parentMessageId: string | null,
  update: Pick<Message, "id" | "channelId"> & Partial<Message>,
  setParentMessage: Dispatch<SetStateAction<Message | null>>,
): boolean {
  if (!parentMessageId || update.id !== parentMessageId) return false;
  const coerced = coerceWireMessageSeq(update);
  let matched = false;
  setParentMessage((current) => {
    if (!current) return current;
    matched = true;
    noteLocalMessagePatchMatched(update.id);
    return mergeIncomingMessage(current, coerced);
  });
  return matched;
}
