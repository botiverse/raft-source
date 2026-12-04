// Platform entry point: messages, for an app that names one (where an object
// came from) and shows where it is to a viewer.
//
// Core's own rule for one message by id (services/messageResourceAccess,
// what the message resource routes use): the viewer can read the message's
// conversation, as the viewer's server shows it (a joint message by the
// viewer's local projection), then the plan's history window of the viewer's
// server (a Free server's 30 days). A retracted message (`deleted_at`) is
// gone. Anything else is null, one answer for "no such message", "not yours
// to see" and "behind the window".
import { and, eq, isNull } from "drizzle-orm";
import { isSubConversationType } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { channelHumans, messageMentions, messages, tasks } from "../db/schema";
import { UUID_RE } from "../lib/messageId";
import { getChannel, resolveThreadParent } from "../services/channelService";
import { resolveMessageResourceAccess } from "../services/messageResourceAccess";
import { assertNeverViewActor, type ViewActor } from "../services/visibilityService";

/** Where a message the viewer can read is, as the viewer's server has it. */
export interface MessageSource {
  messageId: string;
  /** The top-level conversation: the message's own, a thread's (or task conversation's) parent; a joint by the viewer's projection. */
  conversationId: string;
  /** For a reply in a thread: the message the thread hangs off. Null otherwise. */
  threadRootId: string | null;
  /** For a message in a task conversation: the task it belongs to (`conversationChannelId` null on a joint channel). Null otherwise. */
  task: { id: string; number: number; title: string; conversationChannelId: string | null } | null;
}

/**
 * Where a message is, when the viewer can read it now (null otherwise, for a
 * retracted one, or when its top-level conversation can't be resolved: a
 * thread whose root message is gone). An assistant acting for its owner
 * (`delegated`) reads none.
 */
export async function messageSource(viewer: ViewActor, messageId: string): Promise<MessageSource | null> {
  if (!UUID_RE.test(messageId)) return null;
  let actor: { type: "user" | "agent"; id: string };
  switch (viewer.type) {
    case "user":
    case "agent":
      actor = { type: viewer.type, id: viewer.id };
      break;
    case "delegated":
      return null;
    default:
      return assertNeverViewActor(viewer);
  }
  const access = await resolveMessageResourceAccess({ messageId, serverId: viewer.serverId, actor });
  if (access.kind !== "readable" || access.message.deletedAt !== null) return null;
  const channel = await getChannel(access.localChannelId);
  if (!channel) return null;
  if (channel.type === "task") {
    if (!channel.parentChannelId) return null;
    const [task] = await getDb()
      .select({ id: tasks.id, number: tasks.taskNumber, title: tasks.title })
      .from(tasks)
      .where(channel.taskId ? eq(tasks.id, channel.taskId) : eq(tasks.conversationChannelId, channel.id))
      .limit(1);
    if (!task) return null;
    const parent = await getChannel(channel.parentChannelId);
    if (!parent || parent.deletedAt) return null;
    return {
      messageId: access.message.id,
      conversationId: parent.id,
      threadRootId: null,
      task: {
        id: task.id,
        number: task.number,
        title: task.title,
        conversationChannelId: parent.type === "joint" ? null : channel.id,
      },
    };
  }
  if (!isSubConversationType(channel.type)) return { messageId: access.message.id, conversationId: channel.id, threadRootId: null, task: null };
  const parent = await resolveThreadParent(channel);
  return parent ? { messageId: access.message.id, conversationId: parent.parentChannelId, threadRootId: parent.parentMessageId, task: null } : null;
}

/**
 * The people directly involved in a message `viewer` can read now (empty when
 * `viewer` cannot read it or it was retracted):
 * - the message's own human author;
 * - humans @-mentioned in the message (`notifiable_at_send`);
 * - in a 1:1 DM (or DM thread), the DM's human participant(s);
 * - in a thread, the thread root message's human author;
 * - in a task conversation, the task's human creator and its source message's
 *   human author.
 */
export async function messageInvolvedHumans(viewer: ViewActor, messageId: string): Promise<string[]> {
  if (!UUID_RE.test(messageId)) return [];
  let actor: { type: "user" | "agent"; id: string };
  switch (viewer.type) {
    case "user":
    case "agent":
      actor = { type: viewer.type, id: viewer.id };
      break;
    case "delegated":
      return [];
    default:
      return assertNeverViewActor(viewer);
  }
  const access = await resolveMessageResourceAccess({ messageId, serverId: viewer.serverId, actor });
  if (access.kind !== "readable" || access.message.deletedAt !== null) return [];
  const channel = await getChannel(access.localChannelId);
  if (!channel) return [];

  const db = getDb();
  const humans = new Set<string>();
  const addHuman = (id: string | null | undefined) => {
    if (id && UUID_RE.test(id)) humans.add(id);
  };

  if (access.message.senderType === "user") addHuman(access.message.senderId);

  const mentioned = await db
    .select({ targetId: messageMentions.targetId })
    .from(messageMentions)
    .where(and(
      eq(messageMentions.messageId, access.message.id),
      eq(messageMentions.targetType, "user"),
      eq(messageMentions.notifiableAtSend, true),
    ));
  for (const row of mentioned) addHuman(row.targetId);

  if (channel.type === "dm") {
    const dmRows = await db.select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, channel.id));
    for (const row of dmRows) addHuman(row.userId);
    return [...humans];
  }

  if (channel.type === "task") {
    const [task] = await db
      .select({
        createdByType: tasks.createdByType,
        createdById: tasks.createdById,
        sourceMessageId: tasks.sourceMessageId,
        messageId: tasks.messageId,
      })
      .from(tasks)
      .where(eq(tasks.conversationChannelId, channel.id))
      .limit(1);
    if (task) {
      if (task.createdByType === "user") addHuman(task.createdById);
      const srcId = task.sourceMessageId ?? task.messageId;
      if (srcId) {
        const [srcMsg] = await db
          .select({ senderType: messages.senderType, senderId: messages.senderId })
          .from(messages)
          .where(and(eq(messages.id, srcId), isNull(messages.deletedAt)))
          .limit(1);
        if (srcMsg?.senderType === "user") addHuman(srcMsg.senderId);
      }
    }
    return [...humans];
  }

  if (isSubConversationType(channel.type)) {
    const parent = await resolveThreadParent(channel);
    if (parent) {
      if (parent.parentMessageId) {
        const [rootMsg] = await db
          .select({ senderType: messages.senderType, senderId: messages.senderId })
          .from(messages)
          .where(and(eq(messages.id, parent.parentMessageId), isNull(messages.deletedAt)))
          .limit(1);
        if (rootMsg?.senderType === "user") addHuman(rootMsg.senderId);
      }
      const parentChannel = await getChannel(parent.parentChannelId);
      if (parentChannel?.type === "dm") {
        const dmRows = await db.select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, parentChannel.id));
        for (const row of dmRows) addHuman(row.userId);
      }
    }
  }

  return [...humans];
}
