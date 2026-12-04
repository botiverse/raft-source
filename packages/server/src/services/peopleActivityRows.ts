/**
 * people_activity_rows_v0 (#proj-raft-ui:#321): where it is on for the
 * reader's server, a person's thread, channel and DM Activity rows follow the
 * whole people predicate, as task rows do (inboxUnreadEligibility
 * peopleRowMovingMessageSql / chatRowPeopleMovingMessageSql `fullRule`;
 * shared peopleRowMessageMoves `fullRule`). Mostly a read-side flag, with
 * one write: where it is on, a line which is not activity for people does not
 * clear people's Done rows (messageService createMessage), except for the
 * people it personally mentions (broadcastSystemMessage). Turning it off
 * again does not undo that: a row such a line left Done stays Done until the
 * next activity for that person.
 *
 * The SQL and the shared rule read no flag; their callers resolve it here,
 * once per read, for the reader's server. A missing flag, no server, or an
 * evaluation failure reads as off: the rule of #17075.
 */
import { messageCountsAsUnreadActivity, PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { channels } from "../db/schema";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { FLAG_READ_CACHE_TTL_MS, cachedServerFlagAnswers } from "./featureFlagReadCache";
import { evaluateFeatureFlag } from "./featureFlagService";

/** During a flag-store outage every read retries: log at most once per cache window. */
let lastFailureLoggedAt = Number.NEGATIVE_INFINITY;

/**
 * The flag for the reader's server. `executor`: a caller inside a
 * transaction passes its own, so a cache miss reads on that connection.
 */
export async function peopleActivityRowsEnabled(serverId: string | null | undefined, executor?: DatabaseExecutor): Promise<boolean> {
  if (!serverId) return false;
  try {
    const [enabled] = await cachedServerFlagAnswers([serverId], PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY, async () => [
      (await evaluateFeatureFlag({ key: PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY, serverId }, executor ?? getDb())).enabled === true,
    ]);
    return enabled === true;
  } catch (err) {
    const now = Date.now();
    if (now - lastFailureLoggedAt >= FLAG_READ_CACHE_TTL_MS) {
      lastFailureLoggedAt = now;
      console.error(`[PeopleActivityRows] ${PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY} evaluation failed; reading it as off (logged once per 30 s)`, serializeErrorForLog(err));
    }
    return false;
  }
}

/** The flag for the server of `channelId` (a conversation's local id: its readers' server). */
export async function peopleActivityRowsEnabledForChannel(channelId: string, executor?: DatabaseExecutor): Promise<boolean> {
  const [row] = await (executor ?? getDb()).select({ serverId: channels.serverId }).from(channels).where(eq(channels.id, channelId));
  return peopleActivityRowsEnabled(row?.serverId, executor);
}

/**
 * Whether a new message's KIND is activity for every person who did not send
 * it and is not mentioned: it counts as unread for people
 * (messageCountsAsUnreadActivity "user": counts_unread, not quiet, not
 * agents-only, not a noise subtype). Only a message that is not needs the
 * flag: with it on, such a line brings back only the Done rows of the people
 * it personally mentions (and agents' rows, as before).
 */
export function messageKindIsPeopleActivity(message: { countsUnread?: boolean | null; quietForPeople?: boolean | null; systemSubtype?: string | null }): boolean {
  return messageCountsAsUnreadActivity(message, "user");
}
