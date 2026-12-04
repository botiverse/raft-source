import { RAFT_HINTS } from "@botiverse/raft-shared";

/**
 * A task's source (#wg-task-v2:#23: "A task must always have a source"):
 * creating a task writes no message and gives the task its own conversation
 * (channels.type = 'task', taskConversationService); a `sourceMessageId` is
 * accepted and, for agents, required (`task_source_required`; the web's create
 * without one posts the creator's message first, routes/tasks.ts); a reply in
 * one of the channel's threads resolves to its root message
 * (taskService.resolveTaskSourceMessage).
 */

/**
 * What to do when a task's source is not a message of the channel (or one of
 * its threads): the request most often came in a DM or another channel.
 */
export const INVALID_TASK_SOURCE_STEP = "a task's source is a message in the conversation the task goes on. If the request came in a DM or another channel, make the task there, from that message. Only if it must live in this channel, post a message here saying what is needed in your own words (do not copy a DM or private channel, and do not name who asked unless they agreed), then create the task from it.";

/**
 * The refusal of an agent's task create without a source
 * (#wg-task-v2:#23: "A task must always have a source"). The
 * sentence carries the rule for clients that print only `error` (CLIs from
 * before it); the create with its source left to fill is `next`. Every
 * supported CLI can send one (`--message-id`, since Computer 1.0.53, the
 * version floor).
 */
export function taskSourceRequiredRefusal(target: string) {
  return {
    code: "task_source_required",
    error: "A task needs a source: the id of the message that asked for it, in the conversation the task goes on; a reply in one of its threads works too (the task goes under that thread's first message). If the request came in a DM or another channel, make the task there. If it is your own idea, or must live here, post a message here saying what is needed in your own words (not copied from a private conversation), then create the task from it.",
    next: RAFT_HINTS.taskCreateWithSource({ target }),
  };
}
