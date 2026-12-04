/**
 * Notifications noise cut, step 1a: what `messages.counts_unread` a new system
 * row of a producer gets on a server. `skip` producers never count;
 * `history-only` ones do not where system_messages_history_only is on for the
 * server (systemMessageBornReadRegistry). The flag is read only for a
 * history-only producer, so every other system message costs nothing.
 *
 * The flag is read through the per-process flag cache (featureFlagReadCache:
 * one query per server per TTL, none per notice; a change reaches this
 * replica through its change notifier, the TTL bounds a missed one) and never
 * inside a caller's transaction: a writer that already holds one reads it
 * first and passes the boolean down (addHuman/AddAgentWithMembershipSystemMessage,
 * the joint host-side archive). An evaluation failure reads as off and is not
 * cached.
 *
 * Everything downstream reads the column, not the flag: the inbox facts keep
 * only the row's personal-attention receivers, live agent delivery and the
 * Postgres unread reads apply isMessageUnreadEligibleForReceiver /
 * messageCountsAsUnreadActivitySql, and the thread send-hold skips the row.
 */
import { SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY, TASK_LINES_QUIET_FOR_PEOPLE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { cachedServerFlagAnswers, FLAG_READ_CACHE_TTL_MS } from "./featureFlagReadCache";
import { evaluateFeatureFlag } from "./featureFlagService";
import { isHistoryOnlyProducer, isPeopleQuietProducer, systemMessageCountsUnread, systemMessageQuietForPeople } from "./systemMessageBornReadRegistry";

/**
 * A failed read is not cached, so during a flag-store outage every notice
 * retries it: log the failure at most once per cache window, not per notice.
 */
let lastFailureLoggedAt = Number.NEGATIVE_INFINITY;

/** One server flag through the read cache; a failure reads as off. Outside any transaction. */
async function serverFlagEnabled(key: string, serverId: string | null | undefined): Promise<boolean> {
  if (!serverId) return false;
  try {
    const [enabled] = await cachedServerFlagAnswers([serverId], key, async () => [
      (await evaluateFeatureFlag({ key, serverId })).enabled === true,
    ]);
    return enabled === true;
  } catch (err) {
    const now = Date.now();
    if (now - lastFailureLoggedAt >= FLAG_READ_CACHE_TTL_MS) {
      lastFailureLoggedAt = now;
      console.error(`[SystemMessagesHistoryOnly] ${key} evaluation failed; reading it as off (logged once per 30 s)`, serializeErrorForLog(err));
    }
    return false;
  }
}

/** Outside any transaction (the read uses its own connection when the cache misses). */
export async function systemMessagesHistoryOnlyEnabled(serverId: string | null | undefined): Promise<boolean> {
  return serverFlagEnabled(SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY, serverId);
}

/** `counts_unread` for a new system row of `producer` on `serverId` (null: no server known, reads as flag off). Outside any transaction. */
export async function resolveSystemMessageCountsUnread(producer: string, serverId: string | null | undefined): Promise<boolean> {
  const historyOnlyEnabled = isHistoryOnlyProducer(producer)
    ? await systemMessagesHistoryOnlyEnabled(serverId)
    : false;
  return systemMessageCountsUnread(producer, historyOnlyEnabled);
}

/**
 * `quiet_for_people` for a new system row of `producer` on `serverId` (step
 * 2c): a `people-quiet` kind where task_lines_quiet_for_people_v0 is on. That
 * flag alone is the write gate, not system_messages_history_only (already on
 * for some servers): it stays off until the RisingWave people views read the
 * column, so the order migration → writer → rebuild → gate holds (Tenny
 * a06719d2, Ray ca37f748). Both writers resolve it here (broadcastSystemMessage
 * and the resource receipt line). The flag is read only for such a kind.
 * Outside any transaction.
 */
export async function resolveSystemMessageQuietForPeople(producer: string, serverId: string | null | undefined): Promise<boolean> {
  if (!isPeopleQuietProducer(producer)) return false;
  return systemMessageQuietForPeople("system", producer, await serverFlagEnabled(TASK_LINES_QUIET_FOR_PEOPLE_FEATURE_FLAG_KEY, serverId));
}
