import { once } from "node:events";
import { asServerId, MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { appEnabled } from "../platform/flags";
import { getBoundedRedis } from "../redis";

const TTL_MS = 5 * 60_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function receiptClient() {
  const client = getBoundedRedis(250);
  if (client && (client.status === "connecting" || client.status === "connect")) {
    await once(client, "ready", { signal: AbortSignal.timeout(250) });
  }
  return client?.status === "ready" ? client : null;
}

function receiptKey(messageId: string) {
  return `message-preview:${messageId.toLowerCase()}`;
}

/** Successful managed-runtime preview writes. Membership expires per agent,
 * even when a later push for another agent extends the Redis key's lifetime. */
export async function recordMessagePreviewReceipts(serverId: string, agentId: string, messageIds: unknown) {
  if (!Array.isArray(messageIds)) return [];
  const ids = [...new Set(messageIds.slice(0, 100).filter((id): id is string => typeof id === "string" && uuid.test(id)))];
  if (!ids.length || !await appEnabled(asServerId(serverId), MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY)) return [];
  const now = Date.now();
  try {
    const client = await receiptClient();
    if (!client) return ids;
    const batch = client.multi();
    for (const id of ids) {
      const key = receiptKey(id);
      batch.zremrangebyscore(key, "-inf", now).zadd(key, now + TTL_MS, agentId).pexpire(key, TTL_MS);
    }
    const replies = await batch.exec();
    for (const [error] of replies ?? []) if (error) throw error;
  } catch (error) {
    console.warn("Could not record message preview receipts", error);
  }
  return ids;
}

export async function messagePreviewReaders(messageId: string): Promise<string[]> {
  try {
    const client = await receiptClient();
    if (!client) return [];
    return await client.zrangebyscore(receiptKey(messageId), `(${Date.now()}`, "+inf");
  } catch (error) {
    console.warn("Could not read message preview receipts", error);
    return [];
  }
}
