import { parseSlackEditTimestamp } from "./slackMessageEditTimestamp";
import { extractSlackUsergroupMentions } from "./slackMentionTokens";

/** Intermediate shapes only. Unrecognized input must remain in durable custody. */
export type VerifiedSlackMessage = {
  kind: "message";
  author: Record<string, unknown>;
  providerMessageId: string;
  providerThreadId: string | null;
  providerEditedTs: string | null;
  providerFileIds: string[];
  providerAgentMentions: ReturnType<typeof extractSlackUsergroupMentions>;
  content: string;
  createdAt: string;
};

export type VerifiedSlackReaction = {
  kind: "reaction";
  operation: "add" | "remove";
  providerMessageId: string;
  externalActorId: string;
  providerReactionKey: string;
  eventOccurredAt: string;
  eventSequence: number;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function nonEmpty(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max ? value : null;
}
const TIMESTAMP = /^[0-9]{1,20}\.[0-9]{1,20}$/u;

/** Parse a reaction without deciding whether its actor or binding is authorized. */
export function parseVerifiedSlackReaction(value: unknown): VerifiedSlackReaction | null {
  const envelope = record(value);
  const event = record(envelope?.event);
  if (envelope?.type !== "event_callback"
    || (event?.type !== "reaction_added" && event?.type !== "reaction_removed")) return null;
  const item = record(event.item);
  const providerMessageId = nonEmpty(item?.ts, 160);
  const externalActorId = nonEmpty(event.user, 160);
  const providerReactionKey = nonEmpty(event.reaction, 160);
  const clock = typeof event.event_ts === "string" ? /^(\d{1,10})\.(\d{1,6})$/u.exec(event.event_ts) : null;
  if (item?.type !== "message" || !nonEmpty(item.channel, 160)
    || !providerMessageId || !TIMESTAMP.test(providerMessageId) || !externalActorId
    || !providerReactionKey || !/^[a-z0-9_+:-]+$/u.test(providerReactionKey) || !clock) return null;
  const seconds = Number(clock[1]);
  const micros = Number(clock[2]!.padEnd(6, "0"));
  const sequence = seconds * 1_000_000 + micros;
  const date = new Date(seconds * 1_000 + Math.floor(micros / 1_000));
  if (!Number.isSafeInteger(sequence) || sequence <= 0 || !Number.isFinite(date.getTime())) return null;
  return { kind: "reaction", operation: event.type === "reaction_added" ? "add" : "remove",
    providerMessageId, externalActorId, providerReactionKey,
    eventOccurredAt: date.toISOString(), eventSequence: sequence };
}

/** Message subtypes that carry a person's or bot's own new content. */
export const SLACK_CONTENT_MESSAGE_SUBTYPES: readonly string[] = ["file_share", "bot_message", "thread_broadcast"];

/** Why a verified message event could not be normalized; recorded on its receipt, never its content. */
export type SlackMessageShapeFailure = "not_message_event" | "changed_message_missing" | "message_subtype_unsupported"
  | "message_ts_invalid" | "thread_ts_invalid" | "edit_ts_invalid" | "files_invalid" | "file_share_without_files"
  | "edit_with_files" | "text_invalid" | "body_empty" | "created_at_invalid";

function fileIdsOf(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10) return null;
  const ids = value.map(item => nonEmpty(record(item)?.id, 320));
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) return null;
  return ids as string[];
}

/**
 * A `message_changed` that Slack sends without a person changing anything:
 * no `edited` marker, and the same subtype, text, thread and files as
 * `previous_message`. Slack sends one for every "Also send to channel" reply
 * (the reply itself, alongside its `thread_broadcast`, in either order), when
 * a thread's reply metadata changes, and for link unfurls. Nothing in it is
 * new, so it is safe to discard whatever its author or order.
 */
export function isSlackMetadataOnlyChange(value: unknown): boolean {
  const outer = record(record(value)?.event);
  if (outer?.type !== "message" || outer.subtype !== "message_changed") return false;
  const next = record(outer.message);
  const previous = record(outer.previous_message);
  if (!next || !previous || next.edited !== undefined) return false;
  const nextFiles = fileIdsOf(next.files);
  const previousFiles = fileIdsOf(previous.files);
  return typeof next.text === "string" && next.text === previous.text && next.subtype === previous.subtype
    && next.ts === previous.ts && next.thread_ts === previous.thread_ts
    && nextFiles !== null && previousFiles !== null
    && JSON.stringify([...nextFiles].sort()) === JSON.stringify([...previousFiles].sort());
}

/**
 * Parse an already verified event without consulting mutable provider state.
 * A failure means the caller must retain the encrypted receipt; it is not
 * proof that dropping the event is safe. Never classify an author's authority here.
 */
export function readVerifiedSlackMessage(value: unknown): VerifiedSlackMessage | { failure: SlackMessageShapeFailure } {
  const fail = (failure: SlackMessageShapeFailure) => ({ failure });
  const envelope = record(value);
  const outer = record(envelope?.event);
  if (envelope?.type !== "event_callback" || outer?.type !== "message") return fail("not_message_event");
  const edit = outer.subtype === "message_changed";
  const body = edit ? record(outer.message) : outer;
  if (!body) return fail("changed_message_missing");
  const subtype = body.subtype;
  if (subtype !== undefined && (typeof subtype !== "string" || !SLACK_CONTENT_MESSAGE_SUBTYPES.includes(subtype))) {
    return fail("message_subtype_unsupported");
  }
  const messageId = nonEmpty(body.ts, 160);
  if (!messageId || !TIMESTAMP.test(messageId)) return fail("message_ts_invalid");
  const threadId = body.thread_ts === undefined || body.thread_ts === messageId
    ? null : nonEmpty(body.thread_ts, 160);
  if (body.thread_ts !== undefined && !threadId && body.thread_ts !== messageId) return fail("thread_ts_invalid");
  if (threadId && !TIMESTAMP.test(threadId)) return fail("thread_ts_invalid");
  // A broadcast reply is a thread reply that Slack also shows in the channel.
  if (!edit && subtype === "thread_broadcast" && !threadId) return fail("thread_ts_invalid");
  const edited = record(body.edited);
  const editedTs = edit ? parseSlackEditTimestamp(edited?.ts ?? outer.event_ts ?? outer.ts) : null;
  if (edit && !editedTs) return fail("edit_ts_invalid");
  const fileIds = fileIdsOf(body.files);
  if (!fileIds) return fail("files_invalid");
  if (!edit && subtype === "file_share" && fileIds.length === 0) return fail("file_share_without_files");
  // The current edit pipeline cannot reconcile a changed file set. Keep the
  // signed receipt for operator-visible replay rather than silently dropping
  // file information while applying the text portion.
  if (edit && fileIds.length > 0) return fail("edit_with_files");
  // Other-App bot messages can carry files even when their subtype is
  // bot_message; preserve those files instead of rejecting the whole body.
  const rawContent = nonEmpty(body.text, 40_000);
  if ((body.text !== undefined && typeof body.text !== "string")
    || (typeof body.text === "string" && body.text.trim() && !rawContent)) return fail("text_invalid");
  if (!rawContent && !fileIds.length) return fail("body_empty");
  const content = rawContent ?? "[Attachment]";
  // PostgreSQL/JS dates retain milliseconds; preserve those from Slack's
  // fractional timestamp instead of moving every message to the second start.
  // The complete Slack timestamp remains the provider message identity.
  const [seconds, fraction = ""] = messageId.split(".");
  const date = new Date(Number(seconds) * 1_000 + Number(fraction.padEnd(3, "0").slice(0, 3)));
  if (!Number.isFinite(date.getTime())) return fail("created_at_invalid");
  return { kind: "message", author: body, providerMessageId: messageId, providerThreadId: threadId,
    providerEditedTs: editedTs, providerFileIds: edit ? [] : fileIds,
    providerAgentMentions: extractSlackUsergroupMentions(content), content, createdAt: date.toISOString() };
}

/** The normalized message, or null when the receipt must stay in custody. */
export function parseVerifiedSlackMessage(value: unknown): VerifiedSlackMessage | null {
  const parsed = readVerifiedSlackMessage(value);
  return "failure" in parsed ? null : parsed;
}
