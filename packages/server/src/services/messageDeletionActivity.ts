import { eq } from "drizzle-orm";
import type { DatabaseTransaction } from "../db/ambientTransaction";
import { inboxNotificationFacts, messageMentions, messages } from "../db/schema";
import { announceActivityChanged } from "./activityRealtime";

export async function removeDeletedMessageActivity(tx: DatabaseTransaction, messageId: string) {
  await tx.update(messages).set({ countsUnread: false }).where(eq(messages.id, messageId));
  await tx.delete(messageMentions).where(eq(messageMentions.messageId, messageId));
  return tx.delete(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, messageId))
    .returning({
      serverId: inboxNotificationFacts.serverId,
      type: inboxNotificationFacts.receiverType,
      id: inboxNotificationFacts.receiverId,
    });
}

export function refreshDeletedMessageActivity(receivers: Awaited<ReturnType<typeof removeDeletedMessageActivity>>) {
  const peopleByServer = new Map<string, Set<string>>();
  for (const receiver of receivers) {
    if (receiver.type !== "user") continue;
    const people = peopleByServer.get(receiver.serverId) ?? new Set<string>();
    people.add(receiver.id);
    peopleByServer.set(receiver.serverId, people);
  }
  for (const [serverId, people] of peopleByServer) announceActivityChanged(serverId, people);
}
