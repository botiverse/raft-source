/**
 * "To answer" (待回答, #triage:#654): the open action cards waiting on one
 * person in one Server, as Activity's "To answer" filter lists them
 * (docs/contracts/to-answer.md). Behind `to_answer_list`
 * (TO_ANSWER_LIST_FEATURE_FLAG_KEY): off, GET /api/actions/to-answer answers
 * 404 and no `to-answer:changed` is sent.
 *
 * A card is listed when it is a question card (`question:ask`, a one-option
 * "confirm" included) or a request card (`request:prepare`), still open (not
 * answered, withdrawn, closed, declined or past its deadline), asked of the
 * reader or of "anyone" in its conversation, not sent by the reader, in a
 * conversation the reader reads now (canView on the reader's projection,
 * inside the Server's history window), and one the reader may answer (the
 * card's own authority: a Guest answers no question card, and so on). Never
 * an answer or a value submitted through a card's form.
 */
import type { ActionCardSpecMsg } from "./actionCardSpec";

/** What kind of card waits: a question, a question of one option (a confirm), or a request card. */
export type ToAnswerCardKind = "question" | "confirm" | "request";

/** The conversation a listed card is in, as the reader's Server holds it. */
export interface ToAnswerConversation {
  /** The reader's own conversation id (a Joint Channel's local projection). */
  id: string;
  type: string;
  name: string;
  /** A thread or task conversation's parent conversation (the reader's). */
  parent?: { id: string; type: string; name: string };
  /** A thread's parent message, to open it at. */
  parentMessageId?: string;
  /**
   * A Joint Channel's conversation: its canonical id, when it differs from
   * the reader's local `id` (a task carries its canonical conversation id).
   * Absent otherwise. Additive: older clients ignore it.
   */
  canonicalId?: string;
}

export interface ToAnswerItem {
  /** The card's carrier message (one card, one message, whichever projection holds it). */
  messageId: string;
  kind: ToAnswerCardKind;
  /** `you`: asked of the reader by name; `anyone`: of anyone who may answer in its conversation. */
  addressee: "you" | "anyone";
  conversation: ToAnswerConversation;
  /** Who asked: the agent that prepared it, or the person whose card it is. Null when they are gone. */
  requester: { type: "agent" | "user"; id: string; name: string } | null;
  /** A question card's first question, cut to TO_ANSWER_TEXT_MAX characters; a request card's note, if any. */
  text: string | null;
  /** How many more questions the card asks after the first. */
  moreQuestions: number;
  /** A request card's title, as its card draws it (a message with its params; a client renders it in its locale). */
  request?: { title: ActionCardSpecMsg };
  createdAt: string;
  /** When it stops waiting, if it has a deadline. */
  expiresAt: string | null;
}

export interface ToAnswerListResponse {
  items: ToAnswerItem[];
  /** How many cards wait in all (items holds at most TO_ANSWER_LIST_LIMIT of them, newest first). */
  count: number;
  /** The read stopped at its bound (1000 candidates): older cards may wait too, and `count` leaves them out. */
  capped?: true;
}

export const TO_ANSWER_LIST_LIMIT = 100;
export const TO_ANSWER_TEXT_MAX = 280;

/**
 * Server → web socket event, to the `user:<id>:server:<id>` room of each
 * person who may hold the card in their list. Additive: an older client
 * ignores it. A refetch signal with no card content:
 * - `opened`: a card that may wait on them was posted: refetch the list.
 * - `ended`: the card stopped waiting (`state`: answered as `executed`,
 *   `withdrawn`, `closed`, `expired`, ...), by `byName` when a person ended
 *   it: the row says so, then leaves.
 * Not replayed: refetch after a reconnect.
 */
export const TO_ANSWER_CHANGED_SOCKET_EVENT = "to-answer:changed";

export type ToAnswerChangedEvent =
  | { serverId: string; messageId: string; change: "opened" }
  | { serverId: string; messageId: string; change: "ended"; state: string; byUserId?: string; byName?: string };
