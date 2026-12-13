// Where a message must be for a question card to be withdrawn as handled by
// it (`raft action withdraw --handled-by`, #triage:#672): the one rule, read
// by the withdraw (actionCardsService.resolveHandledByMessage) and by the
// open-card hint (openCardHint.ts), which prints that command only for a
// message the withdraw accepts. Its own module (the schema and the channel
// service only), so the send path reads it without the card service.

import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/index";
import { channels, messages } from "../db/schema";
import { canAgentAccessChannel } from "./channelService";

export type QuestionCardHandledByPlace = {
  /** The card's conversation. */
  cardChannelId: string;
  /** The card's own seq: only a message after it counts. */
  afterSeq: number;
  /** The card's conversation, and the card's own thread when it has one. */
  channelIds: string[];
};

/**
 * The place for one card and the agent that asked: the card's conversation
 * and the card's own thread, after the card. `card_gone`: the card's message
 * no longer exists. `not_readable`: the agent can no longer read the card's
 * conversation, so it learns nothing about messages there.
 */
export async function questionCardHandledByPlace(
  cardMessageId: string,
  requesterAgentId: string,
): Promise<QuestionCardHandledByPlace | "card_gone" | "not_readable"> {
  const db = getDb();
  const [cardMessage] = await db.select({ channelId: messages.channelId, seq: messages.seq }).from(messages).where(eq(messages.id, cardMessageId)).limit(1);
  if (!cardMessage) return "card_gone";
  if (!(await canAgentAccessChannel(cardMessage.channelId, requesterAgentId))) return "not_readable";
  const [thread] = await db.select({ id: channels.id }).from(channels)
    .where(and(eq(channels.parentMessageId, cardMessageId), eq(channels.type, "thread"), isNull(channels.deletedAt))).limit(1);
  return {
    cardChannelId: cardMessage.channelId,
    afterSeq: cardMessage.seq,
    channelIds: thread ? [cardMessage.channelId, thread.id] : [cardMessage.channelId],
  };
}

/** Whether a message at (`channelId`, `seq`) is in the place: there, and after the card. */
export function isInQuestionCardHandledByPlace(place: QuestionCardHandledByPlace, message: { channelId: string; seq: number }): boolean {
  return place.channelIds.includes(message.channelId) && message.seq > place.afterSeq;
}
