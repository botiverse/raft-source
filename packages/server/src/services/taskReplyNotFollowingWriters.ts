/**
 * The people an agent's task reply will not reach (`notFollowingWriters` on
 * `raft task reply`'s receipt). Where task_reply_human_no_follow_v0 is on, a
 * person's reply in a task conversation no longer follows them to it
 * (taskReplyFollow.ts), so a person who wrote there may never see the agent's
 * answer. The receipt names them so the agent can @mention them.
 *
 * Listed: people (never agents) who wrote a non-system, non-deleted message
 * in this task conversation after the agent's previous message there (all of
 * it when it had none), before the reply; who are not @mentioned in the reply;
 * who will not get the reply as a follower (the same set the send delivers to:
 * messageService.getHumanThreadFollowerIds, which already holds creators,
 * assignees, the @mentioned and a 1:1 DM's participants through their follow
 * rows); and who can still see the conversation (canUserAccessChannel: a
 * member of the server who may read its parent channel). Someone who lost
 * access is left out: naming them would say they were removed.
 * Most recent writer first, at most NOT_FOLLOWING_WRITERS_LIMIT.
 */
import { asServerId } from "@botiverse/raft-shared";
import { and, desc, eq, gt, inArray, isNull, lt, max } from "drizzle-orm";

import { getDb } from "../db/index";
import { messageMentions, messages, users } from "../db/schema";
import * as channelService from "./channelService";
import * as messageService from "./messageService";
import { taskReplyHumanNoFollowEnabled } from "./taskReplyFollow";

export const NOT_FOLLOWING_WRITERS_LIMIT = 5;
/** How many recent writers are checked at most (each costs an access check). */
const CANDIDATE_LIMIT = 50;

export type NotFollowingWriter = { name: string; lastWroteAt: string };

/**
 * The writers, or null when not computed: the flag is off for `serverId` (the
 * conversation's local server; nothing but the cached flag read happens) or
 * the conversation is a Joint face (its messages and followers span servers:
 * not handled). Call after the reply committed, outside its transaction.
 */
export async function listNotFollowingTaskWriters(input: {
  serverId: string;
  conversationId: string;
  agentId: string;
  replyMessageId: string;
  replySeq: number;
}): Promise<NotFollowingWriter[] | null> {
  if (!await taskReplyHumanNoFollowEnabled(input.serverId)) return null;
  if (await channelService.isJointConversationFace(input.conversationId)) return null;
  const db = getDb();

  const [previous] = await db
    .select({ seq: max(messages.seq) })
    .from(messages)
    .where(and(
      eq(messages.channelId, input.conversationId),
      eq(messages.senderType, "agent"),
      eq(messages.senderId, input.agentId),
      lt(messages.seq, input.replySeq),
    ));
  const afterSeq = previous?.seq ?? null;

  const lastSeq = max(messages.seq);
  const writers = await db
    .select({ userId: messages.senderId, lastWroteAt: max(messages.createdAt), lastSeq })
    .from(messages)
    .where(and(
      eq(messages.channelId, input.conversationId),
      eq(messages.senderType, "user"),
      eq(messages.messageType, "chat"),
      isNull(messages.deletedAt),
      lt(messages.seq, input.replySeq),
      ...(afterSeq != null ? [gt(messages.seq, Number(afterSeq))] : []),
    ))
    .groupBy(messages.senderId)
    .orderBy(desc(lastSeq))
    .limit(CANDIDATE_LIMIT);
  if (writers.length === 0) return [];

  const mentioned = new Set((await db
    .select({ id: messageMentions.targetId })
    .from(messageMentions)
    .where(and(eq(messageMentions.messageId, input.replyMessageId), eq(messageMentions.targetType, "user"))))
    .map((row) => row.id));
  const followers = new Set(await messageService.getHumanThreadFollowerIds(input.conversationId));

  const listed: { userId: string; lastWroteAt: Date }[] = [];
  for (const writer of writers) {
    if (listed.length >= NOT_FOLLOWING_WRITERS_LIMIT) break;
    if (!writer.lastWroteAt || mentioned.has(writer.userId) || followers.has(writer.userId)) continue;
    if (!await channelService.canUserAccessChannel(input.conversationId, writer.userId, asServerId(input.serverId))) continue;
    listed.push({ userId: writer.userId, lastWroteAt: writer.lastWroteAt });
  }
  if (listed.length === 0) return [];

  const names = new Map((await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, listed.map((row) => row.userId))))
    .map((row) => [row.id, row.name]));
  return listed.flatMap((row) => {
    const name = names.get(row.userId);
    return name ? [{ name, lastWroteAt: row.lastWroteAt.toISOString() }] : [];
  });
}
