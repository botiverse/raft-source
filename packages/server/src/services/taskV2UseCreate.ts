import {
  formatTaskV2ClaimByMessageRefusal,
  formatTaskV2ClaimByMessageRefusalParts,
  formatTaskV2ConvertRefusal,
  formatTaskV2ConvertRefusalParts,
  TASK_V2_USE_CREATE_ERROR_CODE,
  type TaskV2ClaimByMessageRefusalItem,
  type TaskV2UseCreateRefusalParts,
} from "@botiverse/raft-shared";

import * as taskService from "./taskService";
import { getServerHistoryWindowForRead, isBehindHistoryWindow } from "./historyWindow";

/**
 * Task v2 (spec §5, §7): a message is never converted into a task.
 * `raft task convert` and `raft task claim --message-id` are kept but do not
 * execute: they answer 409 `task_v2_use_create` (the status the same routes
 * use for their other business refusals) with the new way in `error`, so CLIs
 * that predate this print it verbatim.
 *
 * A caller whose CLI declares `column-zero@1` (requestColumnZero) prints a
 * refusal's next step, so it is answered in the two parts of a refusal
 * instead (`parts`): a one-line sentence in `error`, the commands in
 * `suggestedNextAction`. The route sends that through refuse(). Every other
 * caller gets the whole text in `error`, as before.
 */
export type TaskV2UseCreateRefusal = {
  status: 409;
  body: { error: string; code: typeof TASK_V2_USE_CREATE_ERROR_CODE };
  /** Set only for a caller that declared `column-zero@1`: answer these through refuse() in place of `body`. */
  parts?: { code: typeof TASK_V2_USE_CREATE_ERROR_CODE; error: string; suggestedNextAction?: string };
};

function refusal(error: string, parts?: TaskV2UseCreateRefusalParts): TaskV2UseCreateRefusal {
  return {
    status: 409,
    body: { error, code: TASK_V2_USE_CREATE_ERROR_CODE },
    // A call that names no message has no next step.
    ...(parts ? { parts: { code: TASK_V2_USE_CREATE_ERROR_CODE, error: parts.sentence, ...(parts.nextStep ? { suggestedNextAction: parts.nextStep } : {}) } } : {}),
  };
}

/**
 * The text a suggested `--title` may quote: none from a message behind the
 * plan's history window of the server the request came through
 * (services/historyWindow.ts); the hint then shows its placeholder.
 */
async function quotableText(message: { content: string; createdAt: Date }, serverId: string | null | undefined): Promise<string | null> {
  if (!serverId) return message.content;
  return isBehindHistoryWindow(message.createdAt, await getServerHistoryWindowForRead(serverId)) ? null : message.content;
}

/** `raft task convert` (agent API `POST /tasks/convert`). */
export async function taskV2ConvertRefusal(input: {
  storageChannelId: string;
  /** The server the request came through (its history window; joint storage is shared). */
  initiatingServerId?: string | null;
  /** The channel as the agent named it (`#general`). */
  channel: string;
  messageId: string;
  /** The calling agent's handle (for the `--assignee` variant). */
  selfHandle?: string | null;
  /** The writing the request's reader declared (requestMessageFrames). */
  messageFrames: boolean;
  /** The request's CLI declared `column-zero@1` (requestColumnZero): answered in two parts. */
  columnZero?: boolean;
}): Promise<TaskV2UseCreateRefusal> {
  const message = await taskService.resolveMessageInChannel(input.storageChannelId, input.messageId);
  const text = {
    channel: input.channel,
    messageShortId: message ? message.id.slice(0, 8) : input.messageId,
    messageText: message ? await quotableText(message, input.initiatingServerId) : null,
    selfHandle: input.selfHandle ?? null,
  };
  const frames = input.messageFrames;
  return refusal(formatTaskV2ConvertRefusal({ ...text, frames }), input.columnZero ? formatTaskV2ConvertRefusalParts({ ...text, frames }) : undefined);
}

/** `raft task claim --message-id` (agent API + legacy daemon `tasks/claim`). */
export async function taskV2ClaimByMessageRefusal(input: {
  storageChannelId: string;
  initiatingServerId?: string | null;
  channel: string;
  messageIds: readonly string[];
  selfHandle?: string | null;
  alsoHadTaskNumbers?: boolean;
  /** The writing the request's reader declared (requestMessageFrames). */
  messageFrames: boolean;
  /** The request's CLI declared `column-zero@1` (requestColumnZero): answered in two parts. The legacy daemon route never passes it. */
  columnZero?: boolean;
}): Promise<TaskV2UseCreateRefusal> {
  const items: TaskV2ClaimByMessageRefusalItem[] = [];
  for (const raw of input.messageIds) {
    const requested = String(raw);
    const message = await taskService.resolveMessageInChannel(input.storageChannelId, requested);
    if (!message) {
      items.push({ requested, messageShortId: null, taskNumbers: [] });
      continue;
    }
    const target = await taskService.resolveClaimTargetByMessageId(message.id);
    items.push({
      requested,
      messageShortId: message.id.slice(0, 8),
      taskNumbers: target.kind === "task"
        ? [target.owner.row.taskNumber]
        : target.kind === "ambiguous" ? target.taskNumbers : [],
      messageText: await quotableText(message, input.initiatingServerId),
    });
  }
  const text = {
    channel: input.channel,
    items,
    selfHandle: input.selfHandle ?? null,
    alsoHadTaskNumbers: input.alsoHadTaskNumbers ?? false,
  };
  const frames = input.messageFrames;
  return refusal(formatTaskV2ClaimByMessageRefusal({ ...text, frames }), input.columnZero ? formatTaskV2ClaimByMessageRefusalParts({ ...text, frames }) : undefined);
}

/** The web message-menu convert route (`POST /api/tasks/convert-message`). */
export function taskV2WebConvertRefusal(): TaskV2UseCreateRefusal {
  return refusal(
    "Converting a message into a task is not available on this server. "
      + "Use \"Create Task from Message\" instead: it creates a new task linked to the message.",
  );
}
