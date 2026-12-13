/**
 * Whether a reply in a task conversation follows its sender to it
 * (#proj-notification:#5 step 2b, docs/contracts/notifications.md §1.1).
 * An agent's reply always does: `raft task reply` keeps the agent in the loop
 * that way. A person's reply does not where task_reply_human_no_follow_v0 is
 * on for the replier's local server: the person keeps the task's Activity row
 * through being its creator, its assignee, @mentioned there or following it
 * by hand, not by having said something in it.
 *
 * One rule for every route a person's reply takes (the web send, delegated
 * sends, the joint projection): both reply-follow writes in messageService go
 * through it.
 */
import { TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { cachedServerFlagAnswers } from "./featureFlagReadCache";
import { evaluateFeatureFlag } from "./featureFlagService";

/**
 * Whether task_reply_human_no_follow_v0 is on for `serverId`. Outside any
 * transaction (the flag read uses its own connection when the cache misses).
 * Also read by the agent task reply's `notFollowingWriters`
 * (taskReplyNotFollowingWriters.ts).
 */
export async function taskReplyHumanNoFollowEnabled(serverId: string): Promise<boolean> {
  try {
    const [enabled] = await cachedServerFlagAnswers([serverId], TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY, async () => [
      (await evaluateFeatureFlag({ key: TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY, serverId })).enabled === true,
    ]);
    return enabled === true;
  } catch (err) {
    console.error("[TaskReplyFollow] flag evaluation failed; reading it as off", serializeErrorForLog(err));
    return false;
  }
}

/**
 * Whether this reply writes the sender's 'replied' follow. Threads and agents:
 * always. A person in a task conversation: only while the flag is off for
 * `localServerId` (the conversation's server, or the sender's projection's on
 * a joint task).
 */
export async function replyFollowsSender(input: {
  senderType: "user" | "agent";
  isTaskConversation: boolean;
  localServerId: string;
}): Promise<boolean> {
  if (input.senderType !== "user" || !input.isTaskConversation) return true;
  return !(await taskReplyHumanNoFollowEnabled(input.localServerId));
}
