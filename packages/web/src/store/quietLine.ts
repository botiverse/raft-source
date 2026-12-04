import { PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY, peopleRowMessageMoves } from "@botiverse/raft-shared";
import type { ActivityUnreadScope } from "@botiverse/raft-shared";
import { useMessageStore } from "./messageStore";
import type { Message } from "./messageStore";
import { readServerFeatureFlag } from "./serverFeatureFlags";
import { useServerStore } from "./serverStore";

/**
 * people_activity_rows_v0 (#proj-raft-ui:#321, #324) for the current server:
 * the `fullRule` of the shared peopleRowMessageMoves (the
 * `peopleActivityRows` rule of activityLiveUnread), which the server reads
 * per reader's server too. Off, loading or undetermined: off, the rule of
 * #17075 (only quiet lines stay).
 */
export function peopleActivityRowsOn(serverId: string | null = useServerStore.getState().current?.id ?? null): boolean {
  return readServerFeatureFlag(serverId, PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY);
}

/**
 * A live message that does not move this person's row of this kind (the
 * shared peopleRowMessageMoves; step 2c, raft-design #1440, one rule for every
 * row since #proj-raft-ui:#319): a line quiet for people ("task created" /
 * "converted to a task" in the source message's thread, a task's claim or
 * status move) that does not personally mention them; with
 * people_activity_rows_v0 on (peopleActivityRowsOn), on a thread, channel or
 * DM row also any line that is not activity for them (history-only,
 * agents-only, a noise subtype), as on a task row. On that row it changes
 * nothing: not its place, time, preview, reply count or read state, and it
 * does not bring back a Done row; opening the conversation still shows it.
 * Channel and DM rows share one rule. No session: never quiet, as before.
 */
export function quietLineLeavesRow(message: Message, rowKind: ActivityUnreadScope["rowKind"]): boolean {
  const viewerId = useMessageStore.getState().currentUserId;
  return !!viewerId && !peopleRowMessageMoves(message, viewerId, rowKind, peopleActivityRowsOn());
}
