import type { AgentMessage, AgentThreadContextMessage, AgentThreadJoinContext } from "./index";

/** Placeholder matching messageMutationService.ts for deleted messages inside held thread context. */
export const DELETED_HELD_MESSAGE_PLACEHOLDER = "This message was deleted by its author.";

/** Neutral placeholder when a message inside held thread context is dropped for access/revalidation reasons rather than author deletion. */
export const UNAVAILABLE_HELD_MESSAGE_PLACEHOLDER = "[Message unavailable]";

/** Maximum number of held message references accepted by one `POST /internal/agent-api/inbox/revalidate` request. */
export const AGENT_INBOX_REVALIDATE_MAX_ITEMS = 200;

/** In-place replacement for a held/pending message whose body was edited before release. */
export interface AgentInboxMessageUpdate {
  messageId: string;
  content: string;
  editedAt?: string;
}

/** Kind of server-backed record referenced by one reconnect revalidation item. */
export type AgentInboxRevalidateItemKind = "message" | "third_party_event";

/** One held message reference sent by a Computer on reconnect for agent-scoped revalidation. */
export interface AgentInboxRevalidateItem {
  messageId: string;
  channelId?: string;
  /** Defaults to `"message"`; `"third_party_event"` checks `third_party_agent_events` and system-app delivery guards. */
  kind?: AgentInboxRevalidateItemKind;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Closed allowlist of intrinsic system notices that quote no conversation text
 * and have no `messages` or `third_party_agent_events` row. Anything outside
 * this set — including all human/agent messages, all `third_party_event` items,
 * anything carrying `thread_join_context`, any UUID message row, and any
 * unknown id-less or non-UUID message — must be revalidated or dropped
 * fail-closed on reconnect.
 */
export function isNonConversationSystemNotice(message: Readonly<AgentMessage>): boolean {
  if (message.sender_type !== "system") return false;
  if (message.third_party_event) return false;
  if (message.thread_join_context) return false;
  const id = typeof message.message_id === "string" && message.message_id.length > 0
    ? message.message_id
    : undefined;
  if (id && UUID_PATTERN.test(id)) return false;
  if (message.non_conversation_notice === true) return true;
  if (message.channel_id === "action-cards") return true;
  if (message.channel_id === "delivery-hold" && id?.startsWith("delivery-hold-owed-")) return true;
  if (message.channel_id === "onboarding-context" && id?.startsWith("onboarding-owner-facts-")) return true;
  if (message.channel_id === "system" && id?.startsWith("runtime-profile-daemon-release-")) return true;
  if (id?.startsWith("opener-v2-ledger-")) return true;
  if (id?.startsWith("all-greeting-")) return true;
  return false;
}

export interface AgentInboxRevalidateRequest {
  items: AgentInboxRevalidateItem[];
}

export interface AgentInboxRevalidateResponse {
  dropMessageIds: string[];
  messageUpdates: AgentInboxMessageUpdate[];
  /** ISO deletion timestamps for dropped messages that were deleted (used to scrub `thread_join_context`). */
  deletedAtByMessageId?: Record<string, string>;
}

export interface AgentInboxPurgeFilter {
  channelIds?: readonly string[];
  messageIds?: readonly string[];
  messageUpdates?: readonly AgentInboxMessageUpdate[];
  deletedAt?: string;
  /** Per-message ISO deletion timestamps when dropping a batch of mixed deleted / access-revoked ids. */
  deletedAtByMessageId?: Readonly<Record<string, string>>;
  /** Replacement text for scrubbed `thread_join_context` entries when not a deletion (defaults to DELETED_HELD_MESSAGE_PLACEHOLDER). */
  contextDropPlaceholder?: string;
  /** When true, also drop held messages that carry no `message_id` (fail-closed reconnect check failure). */
  dropWithoutMessageId?: boolean;
}

export interface NormalizedAgentInboxPurgeFilter {
  channelIds: ReadonlySet<string>;
  messageIds: ReadonlySet<string>;
  messageUpdates: ReadonlyMap<string, AgentInboxMessageUpdate>;
  deletedAt?: string;
  deletedAtByMessageId?: ReadonlyMap<string, string>;
  contextDropPlaceholder?: string;
  dropWithoutMessageId: boolean;
  isEmpty: boolean;
}

export type InboxMessageMutationOutcome =
  | { kind: "drop" }
  | { kind: "update"; message: AgentMessage }
  | { kind: "keep" };

export function normalizeAgentInboxPurgeFilter(filter: AgentInboxPurgeFilter): NormalizedAgentInboxPurgeFilter {
  const channelIds = new Set<string>();
  for (const id of filter.channelIds ?? []) {
    if (typeof id === "string" && id.length > 0) channelIds.add(id);
  }
  const messageIds = new Set<string>();
  for (const id of filter.messageIds ?? []) {
    if (typeof id === "string" && id.length > 0) messageIds.add(id);
  }
  const messageUpdates = new Map<string, AgentInboxMessageUpdate>();
  for (const update of filter.messageUpdates ?? []) {
    if (
      update
      && typeof update.messageId === "string"
      && update.messageId.length > 0
      && typeof update.content === "string"
      && !messageIds.has(update.messageId)
    ) {
      messageUpdates.set(update.messageId, {
        messageId: update.messageId,
        content: update.content,
        ...(typeof update.editedAt === "string" && update.editedAt.length > 0 ? { editedAt: update.editedAt } : {}),
      });
    }
  }
  const deletedAt = typeof filter.deletedAt === "string" && filter.deletedAt.length > 0 ? filter.deletedAt : undefined;
  let deletedAtByMessageId: Map<string, string> | undefined;
  if (filter.deletedAtByMessageId) {
    for (const [id, iso] of Object.entries(filter.deletedAtByMessageId)) {
      if (typeof id === "string" && id.length > 0 && typeof iso === "string" && iso.length > 0) {
        deletedAtByMessageId ??= new Map();
        deletedAtByMessageId.set(id, iso);
      }
    }
  }
  const contextDropPlaceholder = typeof filter.contextDropPlaceholder === "string" && filter.contextDropPlaceholder.length > 0
    ? filter.contextDropPlaceholder
    : undefined;
  const dropWithoutMessageId = filter.dropWithoutMessageId === true;
  return {
    channelIds,
    messageIds,
    messageUpdates,
    ...(deletedAt ? { deletedAt } : {}),
    ...(deletedAtByMessageId ? { deletedAtByMessageId } : {}),
    ...(contextDropPlaceholder ? { contextDropPlaceholder } : {}),
    dropWithoutMessageId,
    isEmpty: channelIds.size === 0 && messageIds.size === 0 && messageUpdates.size === 0 && !dropWithoutMessageId,
  };
}

function mutateThreadContextMessage(
  entry: AgentThreadContextMessage,
  filter: NormalizedAgentInboxPurgeFilter,
): { changed: boolean; entry: AgentThreadContextMessage } {
  const id = entry.message_id;
  if (!id) return { changed: false, entry };
  if (filter.messageIds.has(id)) {
    const entryDeletedAt = filter.deletedAtByMessageId?.get(id) ?? filter.deletedAt;
    const content = entryDeletedAt
      ? DELETED_HELD_MESSAGE_PLACEHOLDER
      : (filter.contextDropPlaceholder ?? DELETED_HELD_MESSAGE_PLACEHOLDER);
    const next: AgentThreadContextMessage = {
      ...entry,
      content,
      ...(entryDeletedAt ? { deleted_at: entryDeletedAt } : {}),
    };
    delete next.edited_at;
    return { changed: true, entry: next };
  }
  const update = filter.messageUpdates.get(id);
  if (update) {
    return {
      changed: true,
      entry: {
        ...entry,
        content: update.content,
        ...(update.editedAt ? { edited_at: update.editedAt } : {}),
      },
    };
  }
  return { changed: false, entry };
}

function mutateThreadJoinContext(
  context: AgentThreadJoinContext | undefined,
  filter: NormalizedAgentInboxPurgeFilter,
): { changed: boolean; context: AgentThreadJoinContext | undefined } {
  if (!context || (filter.messageIds.size === 0 && filter.messageUpdates.size === 0)) {
    return { changed: false, context };
  }
  const parentResult = mutateThreadContextMessage(context.parent_message, filter);
  let recentChanged = false;
  const nextRecent = context.recent_messages.map((item) => {
    const result = mutateThreadContextMessage(item, filter);
    if (result.changed) recentChanged = true;
    return result.entry;
  });
  if (!parentResult.changed && !recentChanged) return { changed: false, context };
  return {
    changed: true,
    context: {
      ...context,
      parent_message: parentResult.entry,
      recent_messages: nextRecent,
    },
  };
}

/**
 * Applies a server-issued `agent:inbox:purge` filter to one held/pending
 * `AgentMessage`.
 *
 * - Channel purge (`channelIds`) or deleted message (`messageIds`) drops the
 *   message so old/unauthorized text never reaches the model.
 * - Edited message (`messageUpdates`) replaces the held message's content (and
 *   `edited_at`) in place so the agent still receives the message in its
 *   current text without ever seeing the pre-edit text.
 * - Any `thread_join_context` carried by another held reply also scrubs
 *   deleted entries and refreshes edited entries.
 */
export function applyInboxMessageMutation(
  message: AgentMessage,
  filter: NormalizedAgentInboxPurgeFilter,
): InboxMessageMutationOutcome {
  if (filter.isEmpty) return { kind: "keep" };
  if (filter.channelIds.has(message.channel_id)) return { kind: "drop" };
  const thirdPartyEventId = typeof message.third_party_event?.id === "string" && message.third_party_event.id.length > 0
    ? message.third_party_event.id
    : undefined;
  const effectiveMessageId = (typeof message.message_id === "string" && message.message_id.length > 0)
    ? message.message_id
    : thirdPartyEventId;
  if (!effectiveMessageId && filter.dropWithoutMessageId && !isNonConversationSystemNotice(message)) {
    return { kind: "drop" };
  }
  if (effectiveMessageId && filter.messageIds.has(effectiveMessageId)) return { kind: "drop" };
  if (thirdPartyEventId && filter.messageIds.has(thirdPartyEventId)) return { kind: "drop" };

  const directUpdate = message.message_id ? filter.messageUpdates.get(message.message_id) : undefined;
  const contextResult = mutateThreadJoinContext(message.thread_join_context, filter);
  if (!directUpdate && !contextResult.changed) return { kind: "keep" };

  return {
    kind: "update",
    message: {
      ...message,
      ...(directUpdate ? { content: directUpdate.content } : {}),
      ...(directUpdate?.editedAt ? { edited_at: directUpdate.editedAt } : {}),
      ...(contextResult.changed ? { thread_join_context: contextResult.context } : {}),
    },
  };
}

/** True when a held message references `messageId` either directly or inside `thread_join_context`. */
export function agentMessageReferencesMessageId(message: Readonly<AgentMessage>, messageId: string): boolean {
  if (message.message_id === messageId) return true;
  if (message.third_party_event?.id === messageId) return true;
  const ctx = message.thread_join_context;
  if (!ctx) return false;
  if (ctx.parent_message.message_id === messageId) return true;
  return ctx.recent_messages.some((item) => item.message_id === messageId);
}

/**
 * Collects unique message and third-party event references held in `messages`
 * (including messages quoted inside `thread_join_context`) for reconnect
 * revalidation. Intrinsic non-conversation system notices are skipped because
 * they quote no conversation text and have no server message/event row.
 */
export function collectHeldInboxMessageRefs(messages: readonly Readonly<AgentMessage>[]): AgentInboxRevalidateItem[] {
  const byKey = new Map<string, AgentInboxRevalidateItem>();
  for (const message of messages) {
    if (isNonConversationSystemNotice(message)) continue;
    if (message.third_party_event) {
      const eventId = (typeof message.third_party_event.id === "string" && message.third_party_event.id.length > 0)
        ? message.third_party_event.id
        : (typeof message.message_id === "string" ? message.message_id : "");
      if (eventId.length > 0) {
        byKey.set(`third_party_event:${eventId}`, {
          messageId: eventId,
          kind: "third_party_event",
        });
      }
    } else if (typeof message.message_id === "string" && message.message_id.length > 0) {
      const channelId = typeof message.channel_id === "string" && message.channel_id.length > 0
        ? message.channel_id
        : undefined;
      byKey.set(`message:${message.message_id}`, {
        messageId: message.message_id,
        ...(channelId ? { channelId } : {}),
      });
    }
    const ctx = message.thread_join_context;
    if (!ctx) continue;
    const contextIds = [
      ctx.parent_message.message_id,
      ...ctx.recent_messages.map((item) => item.message_id),
    ];
    for (const id of contextIds) {
      const key = `message:${id}`;
      if (typeof id === "string" && id.length > 0 && !byKey.has(key)) {
        byKey.set(key, { messageId: id });
      }
    }
  }
  return [...byKey.values()];
}
