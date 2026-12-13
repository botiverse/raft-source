import axios from "axios";
import api from "../../api/client";
import { parseRetryAfterMs } from "../../api/overloadRetry";
import { sendKeepalive } from "../actions/actionCardKeepaliveExecute";
import { bodyRevisionOf } from "./messageMutation";
import { readHiddenForMe } from "./messageHiddenForMe";
import type { HiddenForMe } from "./messageHiddenForMe";

// The edit/delete API (#proj-chat:#55; server slock #17863), parsed here at
// the boundary so the UI reads typed results and one closed set of refusals.
// The paths and codes live only here: a renamed route or code is a one-line change.

const messagePath = (messageId: string) => `/messages/${encodeURIComponent(messageId)}`;
/** Begin an edit: the text and revision to edit from (no-store), refused like a save. */
const editPath = (messageId: string) => `${messagePath(messageId)}/edit`;

/** How many times one message can be edited (the server's v0 rule; it refuses past it with `edit_limit_reached`). */
export const MESSAGE_EDIT_LIMIT = 10;

/** The refusals the UI tells apart; anything else is `unknown` (the generic failure). */
export type MessageMutationRefusal =
  | "message_not_found"
  | "message_mutation_window_expired"
  | "message_deleted"
  // Edit (Delete can get edit_unavailable and assistant_mutation_forbidden too; it words every refusal but the window as a failure):
  | "edit_unavailable"
  | "edit_limit_reached"
  | "message_revision_conflict"
  | "channel_read_only"
  | "assistant_mutation_forbidden"
  | "rate_limited"
  | "unknown";

const KNOWN_REFUSALS: ReadonlySet<unknown> = new Set<MessageMutationRefusal>([
  "message_not_found",
  "message_mutation_window_expired",
  "message_deleted",
  "edit_unavailable",
  "edit_limit_reached",
  "message_revision_conflict",
  "channel_read_only",
  "assistant_mutation_forbidden",
  "rate_limited",
]);

function isKnownRefusal(code: unknown): code is MessageMutationRefusal {
  return KNOWN_REFUSALS.has(code);
}

/** The message as the server holds it now (a revision conflict carries it). */
export interface MessageBodySnapshot {
  content: string;
  bodyRevision: string;
}

export class MessageMutationError extends Error {
  constructor(
    readonly refusal: MessageMutationRefusal,
    readonly status: number | null,
    readonly extra: { current?: MessageBodySnapshot; retryAfterSeconds?: number } = {},
  ) {
    super(refusal);
    this.name = "MessageMutationError";
  }
}

function revisionOf(value: unknown): string | null {
  return bodyRevisionOf({ bodyRevision: value });
}

function refusalOf(error: unknown): MessageMutationError {
  if (!axios.isAxiosError(error)) return new MessageMutationError("unknown", null);
  const data = (error.response?.data ?? {}) as { code?: unknown; bodyRevision?: unknown; content?: unknown };
  const refusal = isKnownRefusal(data.code) ? data.code : "unknown";
  const revision = revisionOf(data.bodyRevision);
  const retryAfterMs = refusal === "rate_limited" ? parseRetryAfterMs(error.response?.headers) : null;
  return new MessageMutationError(refusal, error.response?.status ?? null, {
    ...(revision !== null && typeof data.content === "string" ? { current: { content: data.content, bodyRevision: revision } } : {}),
    ...(retryAfterMs !== null ? { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) } : {}),
  });
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

export interface DeleteMessageResult {
  deletedAt: string;
}

/**
 * How a delete that waited for its Undo goes (messageDeleteUndo.ts).
 * `leaving`: the page is going away (or the session ends), so it goes as a
 * request that outlives it. `serverId`: the server it was made on, named in
 * the request whatever server is current by then (null: the current one).
 */
export interface DeleteSendOptions {
  leaving?: boolean;
  serverId?: string | null;
}

/** The api client's config naming the request's server (none: the current one). */
function onServer(serverId: string | null | undefined) {
  return serverId ? { headers: { "X-Server-Id": serverId } } : undefined;
}

/**
 * Delete your own message for everyone. Throws `MessageMutationError` on any
 * refusal or failure.
 */
export async function deleteMessageForEveryone(messageId: string, { leaving = false, serverId }: DeleteSendOptions = {}): Promise<DeleteMessageResult> {
  let data: unknown;
  try {
    const send = async () => (await api.delete(messagePath(messageId), onServer(serverId))).data as unknown;
    data = leaving ? await sendKeepalive("DELETE", messagePath(messageId), undefined, send, serverId) : await send();
  } catch (error) {
    throw refusalOf(error);
  }
  const body = (data ?? {}) as { deletedAt?: unknown };
  // Without the server's deletedAt the answer is not one this client knows: a failure, not a guessed time.
  if (!isIso(body.deletedAt)) throw new MessageMutationError("unknown", null);
  return { deletedAt: body.deletedAt };
}

export interface MessageEditStart extends MessageBodySnapshot {
  mutableUntil: string;
}

/** Begin editing your own message: its text and revision now. Throws `MessageMutationError`. */
export async function beginMessageEdit(messageId: string): Promise<MessageEditStart> {
  let data: unknown;
  try {
    ({ data } = await api.get(editPath(messageId)));
  } catch (error) {
    throw refusalOf(error);
  }
  const body = (data ?? {}) as { content?: unknown; bodyRevision?: unknown; mutableUntil?: unknown };
  const bodyRevision = revisionOf(body.bodyRevision);
  if (typeof body.content !== "string" || bodyRevision === null || !isIso(body.mutableUntil)) {
    throw new MessageMutationError("unknown", null);
  }
  return { content: body.content, bodyRevision, mutableUntil: body.mutableUntil };
}

export interface SaveMessageEditResult {
  bodyRevision: string;
  editedAt: string;
}

/**
 * Save an edit made from `expectedRevision`. `requestId` makes a retry of the
 * same save safe (the server answers it again rather than editing twice).
 * Throws `MessageMutationError`; a revision conflict carries the current text.
 */
export async function saveMessageEdit(
  messageId: string,
  edit: { content: string; expectedRevision: string; requestId: string },
): Promise<SaveMessageEditResult> {
  let data: unknown;
  try {
    ({ data } = await api.patch(messagePath(messageId), edit));
  } catch (error) {
    throw refusalOf(error);
  }
  const body = (data ?? {}) as { bodyRevision?: unknown; editedAt?: unknown };
  const bodyRevision = revisionOf(body.bodyRevision);
  if (bodyRevision === null || !isIso(body.editedAt)) throw new MessageMutationError("unknown", null);
  return { bodyRevision, editedAt: body.editedAt };
}

// ---------------------------------------------------------------------------
// Delete for me (hide for me; design 编辑与删除消息 c, decided 20 and 21).
//
// The server's contract (Cody, #proj-chat:#65 d1f7fba4; not deployed yet):
//
//   PUT /api/messages/:messageId/hidden   no body
//     -> 200 { messageId, channelId, hidden: true }, the same for a repeat,
//        plus `hiddenForMe: true` for a thread root that keeps its replies.
//
//   - Afterwards this person's reads leave the message out, except such a
//     thread root: history, context and sync send a placeholder (id,
//     channelId, seq, createdAt, threadId, `hiddenForMe: true`, content "")
//     and keep its thread summary. A re-login or a reconnect reads the
//     personal view again; /api/sync/changes sends a hide as a `message`
//     delete (a kept root: an upsert of its placeholder).
//   - One realtime event to this person's own devices, `message:hidden`, with
//     the same payload: the id leaves the local lists and the replies quoting
//     it read their quotes again (their status for this reader: `hidden`,
//     drawn as deleted: quoteBlockStatus.ts).
//   - Delete for everyone stays `DELETE /api/messages/:messageId`. Both are
//     sent only once the local Undo is over (messageDeleteUndo.ts); `leaving`
//     sends it with fetch keepalive as the page goes away.
//
// No unhide in this version (Cody 362710f3): the only Undo is the toast's,
// before the request is sent.
// ---------------------------------------------------------------------------

const hiddenPath = (messageId: string) => `${messagePath(messageId)}/hidden`;

/** Hide a message for yourself. Throws `MessageMutationError` on any refusal or failure. */
export async function hideMessageForMe(messageId: string, { leaving = false, serverId }: DeleteSendOptions = {}): Promise<HiddenForMe> {
  let data: unknown;
  try {
    const send = async () => (await api.put(hiddenPath(messageId), undefined, onServer(serverId))).data as unknown;
    data = leaving ? await sendKeepalive("PUT", hiddenPath(messageId), undefined, send, serverId) : await send();
  } catch (error) {
    throw refusalOf(error);
  }
  // A keepalive request sent as the page goes may come back without a readable answer: it went.
  const hidden = readHiddenForMe(data);
  if (hidden) return hidden;
  if (leaving) return { messageId, channelId: "" };
  throw new MessageMutationError("unknown", null);
}
