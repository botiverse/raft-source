import { isMessageCardMetadata } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";
import type { Message } from "../../store/messageStore";
import { delegatedByOf, isRetractedMessage } from "./delegatedMessage";

// Editing and deleting your own message (#proj-chat:#55, behind
// message_edit_delete_v0; server: PATCH / DELETE /api/messages/:messageId).
//
// The server (slock #17863) puts `mutableUntil` (ISO: the message's createdAt
// plus the server's one edit/delete window), `editedAt` and, on a deleted
// message, `deletedBy` ("author" | "owner") on every message row; an author's
// edit or delete also sends `bodyRevision` on its `message:updated`. The
// canonical message manifest lists all four as `emittedUnconsumed`, so they
// are not part of the web `Message` surface: this module is their one
// projection-layer reader, as delegatedMessage.ts is for RFC 077's fields.
// `deletedAt` itself is canonical and read through `isRetractedMessage`.

export type MessageDeletedBy = "author" | "owner";

function rawField(source: object, key: string): unknown {
  return (source as Record<string, unknown>)[key];
}

function isoField(source: object, key: string): string | null {
  const value = rawField(source, key);
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value)) ? value : null;
}

/** When the edit/delete window of this message closes (server time), or null when the server sent none. */
export function mutableUntilOf(message: object): string | null {
  return isoField(message, "mutableUntil");
}

/** The body revision a `message:updated` carries (1 = never edited); lists don't carry it. Null when absent. */
export function bodyRevisionOf(message: object): string | null {
  const value = rawField(message, "bodyRevision");
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) ? value : null;
}

/**
 * Whether `incoming` is an older copy of the message than `held`: an author's
 * edit or delete puts its `bodyRevision` on the copies it sends (the save's
 * answer, `message:updated`); lists and other producers don't. Compared only
 * when both carry one (absent is not revision 1), so a slow save answer that
 * arrives after a newer edit's echo changes nothing (mergeIncomingMessage).
 */
export function isOlderBodyRevision(held: object, incoming: object): boolean {
  const known = bodyRevisionOf(held);
  const next = bodyRevisionOf(incoming);
  return known !== null && next !== null && BigInt(next) < BigInt(known);
}

/** When this message was last edited, or null. */
export function editedAtOf(message: object): string | null {
  return isoField(message, "editedAt");
}

/**
 * Who deleted this message, or null when it is not deleted. The server sends
 * `deletedBy` on every deleted row and update; a copy without it (this
 * client's own delete patch, an older server) still has `deletedAt`: then a
 * message an assistant sent for its owner was retracted by that owner (RFC
 * 077; the server routes every delete of such a message there), and any other
 * was deleted by its author, the only other person who can delete one.
 */
export function deletedByOf(message: Pick<Message, "deletedAt">): MessageDeletedBy | null {
  if (!isRetractedMessage(message)) return null;
  const raw = rawField(message, "deletedBy");
  if (raw === "author" || raw === "owner") return raw;
  return delegatedByOf(message) ? "owner" : "author";
}

/**
 * A deleted message's one line (design 2c; the quote card's too, 2h), worded
 * by who deleted it: its author ("You deleted this message" to them, "{name}
 * deleted a message" to everyone else), or (RFC 077) the owner who retracted
 * what their assistant sent, whose line stays as it was. With the feature off
 * every deleted message keeps RFC 077's line. Null when it isn't deleted.
 */
export function formatDeletedNotice(
  formatMessage: IntlShape["formatMessage"],
  message: Pick<Message, "deletedAt" | "senderType" | "senderId">,
  { viewerId, senderName, mutationsOn }: { viewerId: string | null | undefined; senderName: string; mutationsOn: boolean },
): string | null {
  if (!isRetractedMessage(message)) return null;
  if (!mutationsOn || deletedByOf(message) === "owner") return formatMessage({ id: "message.delegated.retracted" });
  return viewerId && message.senderType === "user" && message.senderId === viewerId
    ? formatMessage({ id: "message.deleted.byYou" })
    : formatMessage({ id: "message.deleted.byAuthor" }, { name: senderName });
}

/**
 * Whether this message opens its own group in the list once edit/delete is on:
 * an edited one, so "(edited)" follows a visible time, and a deleted one, whose
 * notice keeps the avatar, name and time (design 2b, 2c). Only applied with the
 * flag on, so a list without the feature groups as before.
 */
export function opensOwnGroupAfterMutation(message: { deletedAt?: string | null }): boolean {
  return editedAtOf(message) !== null || isRetractedMessage(message);
}

/** The server's window in whole minutes, read off the message itself (never a client constant). */
export function mutationWindowMinutes(message: Pick<Message, "createdAt">): number | null {
  const until = mutableUntilOf(message);
  const created = Date.parse(message.createdAt);
  if (!until || Number.isNaN(created)) return null;
  const minutes = Math.round((Date.parse(until) - created) / 60_000);
  return minutes > 0 ? minutes : null;
}

/**
 * Whether the menu offers Delete (for everyone) on this message right now:
 * the viewer's own chat message (not a card, not a system line, not one their
 * assistant sent for them, which keeps RFC 077's own retract), not deleted,
 * and `nowMs` before its `mutableUntil`. Judged once, when the menu opens; the
 * server's answer at the moment it receives the request is the truth
 * (`message_mutation_window_expired`). The web has no server-clock offset yet,
 * so `nowMs` is the client's clock: a clock running ahead hides Delete early,
 * one running behind offers it late (the server then refuses).
 */
export function canDeleteForEveryone(message: Message, viewerId: string | null | undefined, nowMs: number): boolean {
  if (!viewerId || message.senderType !== "user" || message.senderId !== viewerId) return false;
  if (message.messageType === "system" || isRetractedMessage(message) || delegatedByOf(message)
    || rawField(message, "delegatedByAgentId") != null) return false;
  if (isMessageCardMetadata(message.actionMetadata) || message.actionMetadata?.kind === "action-card") return false;
  const until = mutableUntilOf(message);
  return until !== null && Date.parse(until) > nowMs;
}

/**
 * Whether the menu offers Delete for me on this message (#proj-chat:#65,
 * design c; decided 21): any message one can see and act on, any time; not a
 * system line, and not one already deleted (its notice has no menu).
 */
export function canHideForMe(message: Message): boolean {
  return message.messageType !== "system" && !isRetractedMessage(message);
}

/**
 * Whether the menu offers Edit on this message now: the same messages as
 * Delete (your own chat message, not a card or a system line, not one your
 * assistant sent, within its window), unless this client already knows it has
 * been edited `editLimit` times (a `message:updated` carried its revision; the
 * list doesn't, and the server refuses the eleventh edit anyway).
 */
export function canEditMessage(message: Message, viewerId: string | null | undefined, nowMs: number, editLimit: number): boolean {
  const revision = bodyRevisionOf(message);
  if (revision !== null && BigInt(revision) > BigInt(editLimit)) return false;
  return canDeleteForEveryone(message, viewerId, nowMs);
}

/**
 * Room for the "(edited)" marker's focus ring (EditedMarker) on the header
 * that holds it. raft-ui's header clips to its box (overflow + the toolbar
 * mask), which cut the ring's top and bottom off (and its end, when the
 * header fills the width); 4px of padding (the ring's width) gives it room and
 * the negative margins keep the line where it was (the header's own mb-px
 * stays).
 */
export const EDITED_MARKER_HEADER_ROOM = "py-1 -mt-1 mb-[calc(1px-0.25rem)] pe-1 -me-1";
