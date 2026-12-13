import { messageVisibleToPeopleSql } from "./systemMessageBornReadRegistry";
import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { getDb } from "../db/index";
import { personalMessageHides } from "../db/schema";

export function visibleAfterPersonalHides(userId: string | null | undefined, messageId: SQLWrapper) {
  return userId ? sql`NOT EXISTS (
    SELECT 1 FROM ${personalMessageHides}
    WHERE ${personalMessageHides.userId} = ${userId} AND ${personalMessageHides.messageId} = ${messageId}
  )` : undefined;
}

/** Check on the primary after loading shared or replica-backed rows. */
export async function personallyHiddenIds(userId: string, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await getDb().select({ id: personalMessageHides.messageId }).from(personalMessageHides)
    .where(and(eq(personalMessageHides.userId, userId), inArray(personalMessageHides.messageId, [...new Set(ids)])));
  return new Set(rows.map(row => row.id));
}

export async function hiddenUserRooms(messageId: string) {
  const rows = await getDb().select({ userId: personalMessageHides.userId }).from(personalMessageHides)
    .where(eq(personalMessageHides.messageId, messageId));
  return rows.map(row => `user:${row.userId}`);
}

/** Only a live thread with a human-visible reply gives a hidden row a place in the timeline. */
export function hasThreadReplies(messageId: SQLWrapper) {
  return sql`EXISTS (SELECT 1 FROM channels root_thread
    JOIN messages reply ON reply.channel_id = root_thread.id
    WHERE root_thread.parent_message_id = ${messageId} AND root_thread.type = 'thread'
      AND root_thread.deleted_at IS NULL AND ${messageVisibleToPeopleSql(sql`reply.system_subtype`)})`;
}

export function visibleOnPersonalTimeline(userId: string | null | undefined, id: SQLWrapper) {
  const ordinary = visibleAfterPersonalHides(userId, id);
  return ordinary && sql`(${ordinary} OR ${hasThreadReplies(id)})`;
}

export async function personalTimelineWireRows<T extends {
  id: string; channelId: string; seq: number; createdAt: Date | string; threadId?: string | null;
}>(rows: readonly T[], userId: string) {
  if (!rows.length) return [];
  const hidden = await getDb().select({
    id: personalMessageHides.messageId, keepRoot: hasThreadReplies(personalMessageHides.messageId).mapWith(Boolean),
  }).from(personalMessageHides).where(and(eq(personalMessageHides.userId, userId),
    inArray(personalMessageHides.messageId, rows.map(row => row.id))));
  const roots = new Map(hidden.map(row => [row.id, row.keepRoot]));
  const placeholder = (row: T) => ({
    id: row.id, channelId: row.channelId, seq: row.seq, threadId: row.threadId, createdAt: row.createdAt,
    hiddenForMe: true as const, content: "",
  });
  return rows.flatMap((row): (T | ReturnType<typeof placeholder>)[] =>
    !roots.has(row.id) ? [row] : roots.get(row.id) ? [placeholder(row)] : []);
}
