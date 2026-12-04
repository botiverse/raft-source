import { eq } from "drizzle-orm";

import { getDb } from "../../db/index";
import { messages, tasks } from "../../db/schema";
import { recordInboxFactsForPersistedMessages } from "../../services/messageService";
import * as taskService from "../../services/taskService";

/**
 * Pre-v2 tasks, as task creation wrote them before task v2 became the only
 * implementation: a visible chat host message carrying the title, whose
 * thread was the discussion; the task row points at it (`message_id` =
 * `source_message_id`) and owns no conversation (`own_conversation` false).
 * Such rows still exist and get their conversation lazily on the first write.
 * Creation now always makes v2 tasks, so tests seed this shape directly (the
 * host messages' inbox facts too, as that creation recorded them).
 */
export async function seedPreV2Tasks(
  channelId: string,
  createdByType: "user" | "agent",
  createdById: string,
  items: Parameters<typeof taskService.createTasks>[3],
) {
  const { tasks: created } = await taskService.createTasks(channelId, createdByType, createdById, items);
  const hostMessages: (typeof messages.$inferSelect)[] = [];
  for (const task of created) {
    const [host] = await getDb().insert(messages).values({
      channelId,
      senderType: createdByType,
      senderId: createdById,
      messageType: "chat",
      content: task.title,
    }).returning();
    await getDb().update(tasks)
      .set({ messageId: host!.id, sourceMessageId: host!.id, ownConversation: false })
      .where(eq(tasks.id, task.id));
    hostMessages.push(host!);
  }
  await recordInboxFactsForPersistedMessages(hostMessages, {
    inboxFactPolicy: {
      mode: "record",
      producer: "task.body",
      reason: "task body messages are durable shared work items and count as channel activity",
    },
    dedupeLogicalReceiverAcrossJointProjections: true,
  });
  const listed = await taskService.listTasks(channelId, undefined, { taskIds: created.map((task) => task.id) });
  const byId = new Map(listed.map((task) => [task.id, task]));
  return { tasks: created.map((task) => byId.get(task.id)!), hostMessages };
}

/** One pre-v2 task (seedPreV2Tasks). */
export async function seedPreV2Task(
  channelId: string,
  createdByType: "user" | "agent",
  createdById: string,
  title: string,
) {
  const { tasks: [task], hostMessages: [host] } = await seedPreV2Tasks(channelId, createdByType, createdById, [{ title }]);
  return { task: task!, host: host! };
}
