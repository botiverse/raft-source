import type { Server as SocketServer } from "socket.io";

import type { AgentOrchestrator } from "./agentOrchestrator";
import * as agentService from "./agentService";
import * as channelService from "./channelService";
import * as messageService from "./messageService";
import * as taskService from "./taskService";
import * as userService from "./userService";
import { autoFocusOwnTask } from "./agentFocusAuto";
import { ensureTaskConversationAndBroadcast } from "./taskMutationBroadcast";
import { insertTaskConversationFollow, resolveFollowerLocalTaskConversation, type CreatedTaskConversation } from "./taskConversationService";
import { formatRaftChannelTaskRef, joinSystemText, quoted, systemText, taskAmendFoldKey, taskStatusNoticeMetadata, TASK_AMEND_NOTICE_KIND, TASK_ASSIGNMENT_NOTICE_KIND, type SystemText, type TaskAmendNoticeMetadata, type TaskAssignmentNoticeMetadata, type TaskAssignmentNoticeParty, type TaskStatusNoticeMetadata } from "@botiverse/raft-shared";
import { getDb } from "../db/index";

/**
 * Task v2 lifecycle lines ("📌 Cody assigned #12 … to @RC", "✅ … moved to
 * Done") live in the TASK CONVERSATION (channels.type = 'task'). They never go
 * to the parent channel and never to the source message's thread. On a server
 * with task v2 conversations on (read for the initiating server), a task
 * created before task v2 gets its own conversation the first time a line is
 * written (taskConversationService.ensureTaskConversation), so its events
 * never land in its old host message's thread.
 *
 * Without a conversation (none can be created: the task's channel is gone)
 * the line keeps the pre-v2 behaviour: the caller's legacy text in the host
 * message's thread (or nothing, where staging posted nothing).
 *
 * Assignment by someone else (spec §4, decided 2026-10-21): the assignee
 * FOLLOWS the conversation (reason `assigned`) and gets one personal
 * notification — the line carries the assignee as a personal-attention target,
 * which records a `message_mentions` row + a personal-mention inbox fact (a
 * person gets an Activity/Mentions entry) and wakes an agent with
 * `mentioned: true`, piercing its mute. Self-claim / unassign: a line, no
 * notification.
 *
 * Self-claim (decided 2026-10-21): whoever takes a task (claim, assign to
 * self) follows its conversation too (reason `assigned`, no notification).
 *
 * Assignment and claim reactivate an explicit unfollow (decided 2026-10-21),
 * like a direct @mention or one's own reply: being handed a task (which
 * notifies) or taking it is personal attention.
 */

export type TaskNoticeActor = { type: "user" | "agent"; id: string };

/** A task conversation line's structure (`actionMetadata`): who it names and what changed, for clients to word it in their reader's language. */
export type TaskConversationNoticeMetadata = TaskAssignmentNoticeMetadata | TaskAmendNoticeMetadata | TaskStatusNoticeMetadata;

/** Who holds a task (its claimedBy pair) as a notice party; null when nobody does. */
export function taskPreviousAssignee(task: { claimedByType: string | null; claimedById: string | null }): TaskNoticeActor | null {
  if (!task.claimedById || (task.claimedByType !== "user" && task.claimedByType !== "agent")) return null;
  return { type: task.claimedByType, id: task.claimedById };
}

/** Display name of an actor for a lifecycle line. */
export async function describeTaskNoticeActor(actor: TaskNoticeActor): Promise<string> {
  if (actor.type === "agent") {
    const agent = await agentService.getAgent(actor.id);
    return agent?.displayName || agent?.name || "an agent";
  }
  const user = await userService.getUser(actor.id);
  return user?.displayName || user?.name || "someone";
}

/**
 * The assignee as a mention target (`@handle` + id). Null when the handle
 * cannot be resolved (deleted actor) — the notice then names nobody.
 */
export async function resolveTaskAssigneeAttention(
  assignee: TaskNoticeActor,
): Promise<messageService.ResolvedMentionFact | null> {
  if (assignee.type === "agent") {
    const agent = await agentService.getAgent(assignee.id);
    return agent ? { type: "agent", id: agent.id, name: agent.name } : null;
  }
  const user = await userService.getUser(assignee.id);
  return user ? { type: "user", id: user.id, name: user.name } : null;
}

/** An actor as the assignment line's structure names it (handle and display name, when known). */
async function describeTaskNoticeParty(party: TaskNoticeActor): Promise<TaskAssignmentNoticeParty> {
  if (party.type === "agent") {
    const agent = await agentService.getAgent(party.id);
    return { type: "agent", id: party.id, name: agent?.name ?? null, displayName: agent?.displayName || agent?.name || null };
  }
  const user = await userService.getUser(party.id);
  return { type: "user", id: party.id, name: user?.name ?? null, displayName: user?.displayName || user?.name || null };
}

/**
 * Lifecycle line + attention target for an assignee change. Assigning to
 * yourself (or unassigning) notifies nobody; assigning to someone else
 * mentions exactly that person or agent. A hand-off's reason (what the task
 * waits on them for) ends the line ("📌 Otter assigned #51 "…" to @xxchan:
 * <reason>"), so the assignee's notification carries it too. `actionMetadata`
 * is the line's structure (`TaskAssignmentNoticeMetadata`): web draws a
 * hand-off with a reason as a card from it.
 *
 * A change involves up to three people (#wg-task-v2:#29, xxchan): who made
 * it, who held the task, who holds it now. When someone else held it, the
 * line names them too ("📌 xxchan reassigned #12 "…" from @tygg to @yezizp:
 * <reason>", "📌 xxchan took #12 "…" from @tygg") and they are notified once
 * (`previousAttention`): the task no longer waits on them, and an agent must
 * stop working on it. Unassigning stays a line that notifies nobody (decided
 * 2026-10-21); its structure still records who held it.
 *
 * The result is the line itself (a `SystemText`: `content`, and `parts`, the
 * spans of the title and the reason in it) with what goes with it; pass it
 * whole as the notice's `content`.
 */
export async function buildTaskAssignmentNotice(input: {
  actor: TaskNoticeActor;
  assignee: TaskNoticeActor | null;
  /** Who held the task before this change; null or omitted when nobody did. */
  previousAssignee?: TaskNoticeActor | null;
  taskNumber: number;
  title: string;
  /** Handing it to someone else: what it waits on them for, already normalized (`checkTaskAssignReason`). */
  reason?: string;
}): Promise<SystemText & {
  attention: messageService.ResolvedMentionFact | null;
  /** The previous assignee, when someone else took the task from them: notified, not made to follow. */
  previousAttention: messageService.ResolvedMentionFact | null;
  /** The new assignee (self or someone else): follows the conversation. Null on unassign. */
  follower: TaskNoticeActor | null;
  actionMetadata: TaskAssignmentNoticeMetadata;
}> {
  const actorParty = await describeTaskNoticeParty(input.actor);
  const actorName = actorParty.type === "agent" ? actorParty.displayName ?? "an agent" : actorParty.displayName ?? "someone";
  const summary = messageService.summarizeForSystemMessage(input.title);
  const label = systemText`#${input.taskNumber} "${quoted("title", summary)}"`;
  const same = (a: TaskNoticeActor | null | undefined, b: TaskNoticeActor | null | undefined) => Boolean(a && b && a.type === b.type && a.id === b.id);
  // Who held it, when the task changed hands (never the new assignee itself).
  const previous = input.previousAssignee && !same(input.previousAssignee, input.assignee) ? input.previousAssignee : null;
  const previousParty = previous ? await describeTaskNoticeParty(previous) : null;
  // Someone else handed or took it from them: named in the line and notified.
  const previousAttention = previous && input.assignee && !same(previous, input.actor) ? await resolveTaskAssigneeAttention(previous) : null;
  const fromTail = previousAttention ? ` from @${previousAttention.name}` : "";
  const metadata = (assignee: TaskAssignmentNoticeParty | null, reason?: string): TaskAssignmentNoticeMetadata => ({
    kind: TASK_ASSIGNMENT_NOTICE_KIND,
    taskNumber: input.taskNumber,
    actor: actorParty,
    assignee,
    previousAssignee: previousParty,
    ...(reason && { reason }),
  });
  if (!input.assignee) {
    return { ...systemText`🔓 ${actorName} unassigned ${label}`, attention: null, previousAttention: null, follower: null, actionMetadata: metadata(null) };
  }
  const follower = { type: input.assignee.type, id: input.assignee.id };
  if (same(input.assignee, input.actor)) {
    return { ...systemText`📌 ${actorName} took ${label}${fromTail}`, attention: null, previousAttention, follower, actionMetadata: metadata(actorParty) };
  }
  const reasonTail = input.reason ? systemText`: ${quoted("reason", input.reason)}` : "";
  const assigneeParty = await describeTaskNoticeParty(input.assignee);
  const attention = await resolveTaskAssigneeAttention(input.assignee);
  if (!attention) {
    return { ...systemText`📌 ${actorName} assigned ${label}${reasonTail}`, attention: null, previousAttention, follower, actionMetadata: metadata(assigneeParty, input.reason) };
  }
  return {
    ...(previousAttention
      ? systemText`📌 ${actorName} reassigned ${label}${fromTail} to @${attention.name}${reasonTail}`
      : systemText`📌 ${actorName} assigned ${label} to @${attention.name}${reasonTail}`),
    attention,
    previousAttention,
    follower,
    actionMetadata: metadata(assigneeParty, input.reason),
  };
}

/**
 * The structure of a release line ("🔓 Cody released #7 "…""): nobody holds
 * the task now, so web knows nobody held it before the next hand-off
 * (#wg-task-v2:#29). `previousAssignee` is who held it when the write ran,
 * which is not always the actor: a member may release someone else's task.
 */
export async function buildTaskReleaseNoticeMetadata(input: { actor: TaskNoticeActor; taskNumber: number; previousAssignee: TaskNoticeActor | null }): Promise<TaskAssignmentNoticeMetadata> {
  const actor = await describeTaskNoticeParty(input.actor);
  const same = input.previousAssignee && input.previousAssignee.type === input.actor.type && input.previousAssignee.id === input.actor.id;
  const previousAssignee = !input.previousAssignee ? null : same ? actor : await describeTaskNoticeParty(input.previousAssignee);
  return { kind: TASK_ASSIGNMENT_NOTICE_KIND, taskNumber: input.taskNumber, actor, assignee: null, previousAssignee };
}

/**
 * The status line ("🔄 Cody moved #7 "…" to In Progress"). One wording for
 * every path that changes a status (web, `raft task update`, claim): the actor
 * by display name, as every task lifecycle line names its actor.
 *
 * The result is the line (a `SystemText`; pass it whole as the notice's
 * `content`) and its structure (shared taskStatusNotice.ts), which clients
 * read to word the line in their reader's language; pass it as the notice's
 * `actionMetadata`. No structure (undefined) where a reader would refuse it
 * (a status the contract does not name): the row then shows its English.
 */
export async function buildTaskStatusNotice(input: {
  actor: TaskNoticeActor;
  taskNumber: number;
  title: string;
  status: string;
  /** A move into backlog: what would bring it back. */
  backlogReason?: string;
}): Promise<SystemText & { actionMetadata?: TaskStatusNoticeMetadata }> {
  const actorName = await describeTaskNoticeActor(input.actor);
  const line = messageService.buildTaskStatusChangeNotice(actorName, input.taskNumber, input.title, input.status, input.backlogReason);
  const actionMetadata = taskStatusNoticeMetadata({
    taskNumber: input.taskNumber,
    actor: { kind: input.actor.type, id: input.actor.id, fallback: actorName },
    status: input.status,
    // As the line shows it.
    title: messageService.summarizeForSystemMessage(input.title),
    backlogReason: input.backlogReason,
  });
  return actionMetadata ? { ...line, actionMetadata } : line;
}

/**
 * The line an edit of a task's wording writes in its conversation, one
 * wording for the web edit and `raft task amend`. It says what the task is
 * now called: a rename reads "✏️ Cody renamed #7 to "…"" (the new title, so
 * a run of renames reads as the titles it went through); an edit of the
 * description alone names the task as every lifecycle line does ("✏️ Cody
 * edited the description of #7 "…""). The old text lives in History (the
 * `amended` event), not in the line. A change of wording notifies nobody:
 * the line is the ordinary lifecycle line, no mention, no follow. The web
 * folds runs of these lines (systemMessageGrouping.ts reads both this
 * wording and the older "changed the title of #7" one).
 */
export async function buildTaskAmendNotice(input: {
  actor: TaskNoticeActor;
  taskNumber: number;
  /** The title after the edit. */
  title: string;
  changed: { title: boolean; description: boolean };
}): Promise<{ content: SystemText; actionMetadata: TaskAmendNoticeMetadata } | null> {
  if (!input.changed.title && !input.changed.description) return null;
  const [actorName, actor] = await Promise.all([describeTaskNoticeActor(input.actor), describeTaskNoticeParty(input.actor)]);
  const title = quoted("title", messageService.summarizeForSystemMessage(input.title));
  const content = !input.changed.title
    ? systemText`✏️ ${actorName} edited the description of #${input.taskNumber} "${title}"`
    : input.changed.description
      ? systemText`✏️ ${actorName} renamed #${input.taskNumber} to "${title}" and edited its description`
      : systemText`✏️ ${actorName} renamed #${input.taskNumber} to "${title}"`;
  return {
    content,
    actionMetadata: {
      kind: TASK_AMEND_NOTICE_KIND,
      taskNumber: input.taskNumber,
      actor,
      changed: { title: input.changed.title, description: input.changed.description },
      title: input.title,
      foldKey: taskAmendFoldKey(input.taskNumber, actor),
    },
  };
}

/**
 * The lines a committed claim writes in the task conversation: one line per
 * change, worded as the other paths word that change — taking the task is the
 * self-assignment line ("📌 Cody took #7 …"), Todo → In Progress the status
 * line ("🔄 Cody moved #7 … to In Progress"). A task the claimer already held
 * gets only the status line; a claim that changed nothing, none.
 */
export async function buildTaskClaimNotices(input: {
  actor: TaskNoticeActor;
  taskNumber: number;
  title: string;
  before: { status: string; claimedByType: string | null; claimedById: string | null };
  afterStatus: string;
}): Promise<SystemText[]> {
  return (await buildTaskClaimNoticeLines(input)).map((line) => line.content);
}

/** buildTaskClaimNotices with each line's structure (the "took" line's `TaskAssignmentNoticeMetadata`, the status line's `TaskStatusNoticeMetadata`). */
async function buildTaskClaimNoticeLines(input: {
  actor: TaskNoticeActor;
  taskNumber: number;
  title: string;
  before: { status: string; claimedByType: string | null; claimedById: string | null };
  afterStatus: string;
}): Promise<{ content: SystemText; actionMetadata?: TaskConversationNoticeMetadata }[]> {
  const lines: { content: SystemText; actionMetadata?: TaskConversationNoticeMetadata }[] = [];
  const alreadyHeld = input.before.claimedByType === input.actor.type && input.before.claimedById === input.actor.id;
  if (!alreadyHeld) {
    const took = await buildTaskAssignmentNotice({
      actor: input.actor,
      assignee: input.actor,
      taskNumber: input.taskNumber,
      title: input.title,
    });
    lines.push({ content: took, actionMetadata: took.actionMetadata });
  }
  if (input.before.status !== input.afterStatus) {
    const moved = await buildTaskStatusNotice({
      actor: input.actor,
      taskNumber: input.taskNumber,
      title: input.title,
      status: input.afterStatus,
    });
    lines.push({ content: moved, actionMetadata: moved.actionMetadata });
  }
  return lines;
}

/**
 * A committed claim, announced: the claimer follows the task conversation
 * (reason `assigned`, an explicit unfollow reactivated) and the conversation
 * gets the claim's lines (buildTaskClaimNotices), in order. Without a
 * conversation (its channel is gone) `legacyContent` goes to the host message's thread
 * as before task v2 (null = staging posted nothing). Never throws: the claim
 * already committed.
 */
export async function announceTaskClaim(
  io: SocketServer,
  agentOrchestrator: AgentOrchestrator,
  input: {
    taskId: string;
    taskNumber: number;
    title: string;
    localChannel: { id: string; serverId?: string; deletedAt: Date | null };
    actor: TaskNoticeActor;
    before: { status: string; claimedByType: string | null; claimedById: string | null };
    afterStatus: string;
    legacyContent: SystemText | null;
  },
): Promise<void> {
  try {
    const lines = await buildTaskClaimNoticeLines(input);
    const [first = null, ...rest] = lines;
    await postTaskConversationNotice(io, agentOrchestrator, {
      taskId: input.taskId,
      localChannel: input.localChannel,
      actor: input.actor,
      content: first?.content ?? null,
      actionMetadata: first?.actionMetadata,
      follower: input.actor,
      legacyContent: input.legacyContent,
    });
    for (const line of rest) {
      await postTaskConversationNotice(io, agentOrchestrator, {
        taskId: input.taskId,
        localChannel: input.localChannel,
        actor: input.actor,
        content: line.content,
        actionMetadata: line.actionMetadata,
        legacyContent: null,
      });
    }
  } catch (err) {
    console.error(`[taskConversationNotice] task ${input.taskId}: failed to announce its claim:`, err);
  }
}

/**
 * The new assignee follows the task conversation (reason `assigned`) on their
 * own local conversation (returned; null when they have none); an explicit unfollow is reactivated (assignment and
 * claim are personal attention, like a direct @mention).
 */
async function followTaskConversationAsAssignee(
  conversation: CreatedTaskConversation,
  follower: TaskNoticeActor,
  preferredServerId: string | undefined,
): Promise<string | null> {
  const local = await resolveFollowerLocalTaskConversation(conversation, follower, { preferredServerId });
  if (!local) return null;
  await insertTaskConversationFollow(getDb(), {
    conversationChannelId: local,
    taskId: conversation.taskId,
    follower,
    reason: "assigned",
    reactivateUnfollowed: true,
  });
  return local;
}

/** The local conversation a surface (local channel) sees; canonical as a fallback. */
function localConversationFor(conversation: CreatedTaskConversation, localChannelId: string): string {
  for (const local of conversation.localByServer.values()) {
    if (local.localParentChannelId === localChannelId) return local.localChannelId;
  }
  return conversation.canonicalChannelId;
}

/**
 * Post a lifecycle line into the task's conversation, creating it first for a
 * pre-v2 task. `attention` (assignment by someone else)
 * makes the assignee follow and notifies them once; `previousAttention` (the
 * task taken from them by someone else) notifies them once, no follow change. Without a conversation
 * (the task's channel is gone): `legacyContent` goes to the host message's thread as before task
 * v2 (`null` = staging posted nothing here). Returns the persisted notice, or
 * null when nothing was posted. Throws on failure — route callers that must
 * not fail the already-committed mutation catch and log.
 */
export async function postTaskConversationNotice(
  io: SocketServer,
  agentOrchestrator: AgentOrchestrator,
  input: {
    taskId: string;
    localChannel: { id: string; serverId?: string; deletedAt: Date | null };
    actor: TaskNoticeActor;
    /**
     * The line; null = post no line in the conversation (the follow still happens). A `SystemText`
     * only (shared systemText.ts): every task line names a title, so each is built with its quoted
     * spans, and a plain string does not compile here.
     */
    content: SystemText | null;
    /** The new assignee, when someone else handed them the task. */
    attention?: messageService.ResolvedMentionFact | null;
    /** The previous assignee, when someone else took the task from them. */
    previousAttention?: messageService.ResolvedMentionFact | null;
    /**
     * The new assignee who follows without being notified (self-claim / took
     * it). `attention` implies its own follow.
     */
    follower?: TaskNoticeActor | null;
    /** Text for the host message's thread when there is no conversation; null = post nothing; undefined = `content`. */
    legacyContent?: SystemText | null;
    /** The line's structure (an assignment, task-wording or status line's); conversation line only. */
    actionMetadata?: TaskConversationNoticeMetadata;
  },
) {
  const conversation = await ensureTaskConversationAndBroadcast(io, input.taskId, {
    initiatingServerId: input.localChannel.serverId ?? null,
    createdByUserId: input.actor.type === "user" ? input.actor.id : null,
  });
  const attention = input.attention && input.attention.type !== "external" ? input.attention : null;
  const previousAttention = input.previousAttention && input.previousAttention.type !== "external" ? input.previousAttention : null;
  const attentionTargets = [attention, previousAttention].filter((target): target is messageService.ResolvedMentionFact => target !== null);
  const follower: TaskNoticeActor | null = attention
    ? { type: attention.type as "user" | "agent", id: attention.id }
    : input.follower ?? null;
  // Focus (auto): an agent that gets no line mentioning it for this task (it took the task itself,
  // or it was assigned but cannot be mentioned) has no delivery to focus by, so its task's
  // conversation and source thread are focused from here (agentFocusAuto.ts). The task write has
  // committed. Not awaited: the line below does not depend on it, and it never throws. An agent
  // handed the task by someone else is focused by the delivery of the line that mentions it.
  const focusOwnTask = (conversationChannelId: string | null) => {
    if (!attention && follower?.type === "agent") void autoFocusOwnTask({ taskId: input.taskId, agentId: follower.id, conversationChannelId });
  };
  if (!conversation) {
    focusOwnTask(null);
    return postLegacyHostThreadNotice(io, agentOrchestrator, input);
  }

  if (follower) {
    focusOwnTask(await followTaskConversationAsAssignee(conversation, follower, input.localChannel.serverId));
  }
  if (input.content === null) return null;
  const localConversationId = localConversationFor(conversation, input.localChannel.id);
  return messageService.broadcastSystemMessageToLocalSurfaces(io, agentOrchestrator, localConversationId, input.content, {
    // The producer follows the new assignee: a reassignment is an assignment
    // (`task_assigned`, which also reaches the assignee it was taken from); a
    // "took … from @prev" stays a lifecycle line for the conversation's
    // audience, with the previous assignee a personal target on it.
    inboxFactPolicy: attention
      ? {
        mode: "record",
        // Its own subtype: the notification pipeline treats an assignment as
        // `task_assigned` (reaches the assignee), not a `task_status` change.
        producer: "task.assignment_receipt",
        reason: "a task assignment is durable directed attention for its assignee (and for the assignee it was taken from)",
        causalActor: input.actor,
      }
      : {
        mode: "record",
        producer: "task.lifecycle_thread",
        reason: "task status transitions are a collaboration signal for the task conversation audience",
        causalActor: input.actor,
      },
    ...(attentionTargets.length > 0 && { personalAttentionTargets: attentionTargets }),
    ...(input.actionMetadata && { actionMetadata: input.actionMetadata }),
  });
}

/** No conversation (the task's channel is gone): the lifecycle line in the host message's thread, as before task v2. */
async function postLegacyHostThreadNotice(
  io: SocketServer,
  agentOrchestrator: AgentOrchestrator,
  input: {
    taskId: string;
    localChannel: { id: string; deletedAt: Date | null };
    actor: TaskNoticeActor;
    content: SystemText | null;
    legacyContent?: SystemText | null;
  },
) {
  const content = input.legacyContent === undefined ? input.content : input.legacyContent;
  if (content === null) return null;
  const task = await taskService.getLegacyTask(input.taskId);
  if (!task?.messageId) return null;
  // Soft-deleted ordinary channels cannot act as a live projection surface;
  // keep the pre-joint orphan path for those historical tasks. A host
  // message is always top-level (a task is never made in a thread or task
  // conversation: convertMessageToTask, createTasks); should one sit in a
  // sub-conversation anyway, the line is skipped, as threads never nest.
  const thread = await (input.localChannel.deletedAt
    ? channelService.getOrCreateThread(task.messageId, input.actor.id, input.actor.type)
    : channelService.getOrCreateThreadForChannel(input.localChannel.id, task.messageId, input.actor.id, input.actor.type)
  ).catch((err: unknown) => {
    if (err instanceof channelService.NestedThreadUnsupportedError) {
      console.warn(`[taskConversationNotice] task ${input.taskId}: host message is in a sub-conversation; lifecycle line skipped`);
      return null;
    }
    throw err;
  });
  if (!thread) return null;
  return messageService.broadcastSystemMessageToLocalSurfaces(io, agentOrchestrator, thread.id, content, {
    inboxFactPolicy: {
      mode: "record",
      producer: "task.lifecycle_thread",
      reason: "task status transitions are a collaboration signal for the thread audience",
      causalActor: input.actor,
    },
  });
}

/** Pre-v2 assignment line wording (no mention), for the host thread of a task without a conversation. */
export async function buildLegacyTaskAssignmentLine(input: {
  actor: TaskNoticeActor;
  assignee: TaskNoticeActor | null;
  taskNumber: number;
  title: string;
  /** A hand-off's reason: ends the line, as in the conversation line. */
  reason?: string;
}): Promise<SystemText> {
  const actorName = await describeTaskNoticeActor(input.actor);
  const summary = quoted("title", messageService.summarizeForSystemMessage(input.title));
  if (!input.assignee) return systemText`🔓 ${actorName} unassigned #${input.taskNumber} "${summary}"`;
  const assigneeName = input.assignee.type === "agent"
    ? (await agentService.getAgent(input.assignee.id))?.displayName || (await agentService.getAgent(input.assignee.id))?.name || "an agent"
    : (await userService.getUser(input.assignee.id))?.displayName || (await userService.getUser(input.assignee.id))?.name || "someone";
  return systemText`📌 ${actorName} assigned #${input.taskNumber} "${summary}" to ${assigneeName}${input.reason ? systemText`: ${quoted("reason", input.reason)}` : ""}`;
}

/**
 * Task v2 assigned creation: creating a task posts nothing in the
 * channel, so instead of the channel assignment receipt each new task's
 * conversation gets the same assignment line a later assign writes — it
 * mentions the assignee (inbox entry / agent wake, once) when someone else was
 * handed the task, and notifies nobody when the creator took it. Best-effort
 * per task: the creation already committed.
 */
export async function announceTaskCreationAssignment(
  io: SocketServer,
  agentOrchestrator: AgentOrchestrator,
  input: {
    tasks: readonly { id: string; taskNumber: number; title: string }[];
    localChannel: { id: string; serverId?: string; deletedAt: Date | null };
    actor: TaskNoticeActor;
    assignee: TaskNoticeActor;
  },
): Promise<void> {
  for (const task of input.tasks) {
    try {
      const notice = await buildTaskAssignmentNotice({
        actor: input.actor,
        assignee: input.assignee,
        taskNumber: task.taskNumber,
        title: task.title,
      });
      await postTaskConversationNotice(io, agentOrchestrator, {
        taskId: task.id,
        localChannel: input.localChannel,
        actor: input.actor,
        content: notice,
        attention: notice.attention,
        actionMetadata: notice.actionMetadata,
      });
    } catch (err) {
      console.error(`[taskConversationNotice] task ${task.id}: failed to announce its assignment:`, err);
    }
  }
}

/**
 * Task v2: fan out the "resource receipt recorded" line that
 * taskService.recordTaskResourceReceipt committed in the task conversation as
 * the expiry follow-up's anchor (a v2 task without a source message). Realtime
 * only: the line is an audit/anchor line, so it records no inbox facts and
 * wakes nobody (the follow-up itself is the owner's later wake). Never
 * throws: the receipt is already committed.
 */
export async function publishTaskResourceReceiptLine(
  io: SocketServer,
  agentOrchestrator: AgentOrchestrator,
  line: NonNullable<taskService.TaskResourceReceiptResult["receiptLine"]>,
  actor: TaskNoticeActor,
): Promise<void> {
  try {
    await messageService.broadcastSystemMessageToLocalSurfaces(io, agentOrchestrator, line.localConversationId, line.content, {
      inboxFactPolicy: {
        mode: "skip",
        producer: "task.lifecycle_thread",
        reason: "a resource receipt line anchors the expiry follow-up; the follow-up is the attention signal",
        causalActor: actor,
      },
      persistedMessage: line.message,
    });
  } catch (err) {
    console.error("[taskConversationNotice] resource receipt line fan-out failed:", err);
  }
}

/**
 * Task v2: tasks created from a message leave one line in that message's
 * thread ("📌 @bob created #proj:#7 "…" from this message"), so its sender
 * sees the request was taken where they asked, and an agent about to answer
 * the same request sees it first (#wg-task-v2:98488173). The same whoever
 * creates it and whoever wrote the message, the creator's own included
 * (stdrc: a person's create and an agent's do not differ).
 *
 * The line only labels the message: it does not make the sender follow the
 * thread and records no inbox facts, so on its own it leaves no unread "new"
 * on the thread, no Activity row and no push (#wg-task-v2:885317c5, a sender
 * had to open thread after thread to clear it). Without facts the sender (a
 * thread parent's author is a same-send receiver of a system line) gets
 * nothing; agents already following still receive it through their follow.
 * The signal that the request was taken is the taker's own reply under the
 * message, which makes the sender follow from that reply on (an "authored"
 * follow joined just before it), the line before it read. The line carries
 * the creator as its causal actor, so it is never unread for the creator,
 * like their own send. Anyone else who already follows the thread sees the
 * line live and as new, but gets no push.
 * Never throws: the creation already committed.
 */
export async function announceTasksCreatedFromSourceMessages(
  io: SocketServer,
  agentOrchestrator: AgentOrchestrator,
  input: {
    tasks: readonly { taskNumber: number; title: string; sourceMessageId?: string | null }[];
    localChannel: { id: string; name: string; type: string; deletedAt: Date | null };
    actor: TaskNoticeActor;
  },
): Promise<void> {
  const bySource = new Map<string, { taskNumber: number; title: string }[]>();
  for (const task of input.tasks) {
    if (!task.sourceMessageId) continue;
    bySource.set(task.sourceMessageId, [...(bySource.get(task.sourceMessageId) ?? []), task]);
  }
  if (bySource.size === 0) return;
  const actorName = await describeTaskNoticeActor(input.actor).catch(() => "Someone");
  const ref = (taskNumber: number) => (input.localChannel.type === "dm"
    ? `#${taskNumber}`
    : formatRaftChannelTaskRef(input.localChannel.name, taskNumber));
  for (const [sourceMessageId, created] of bySource) {
    try {
      const source = await messageService.getMessage(sourceMessageId);
      if (!source || (source.senderType !== "user" && source.senderType !== "agent")) continue;
      const list = joinSystemText(
        created.map((task) => systemText`${ref(task.taskNumber)} "${quoted("title", messageService.summarizeForSystemMessage(task.title))}"`),
        ", ",
      );
      const content = systemText`📌 ${actorName} created ${list} from this message`;
      // A source message is always top-level (assertTaskSourceMessages); one
      // in a sub-conversation anyway gets no line: threads never nest.
      const thread = await (input.localChannel.deletedAt
        ? channelService.getOrCreateThread(sourceMessageId, input.actor.id, input.actor.type)
        : channelService.getOrCreateThreadForChannel(input.localChannel.id, sourceMessageId, input.actor.id, input.actor.type)
      ).catch((err: unknown) => {
        if (err instanceof channelService.NestedThreadUnsupportedError) return null;
        throw err;
      });
      if (!thread) continue;
      await messageService.broadcastSystemMessageToLocalSurfaces(io, agentOrchestrator, thread.id, content, {
        inboxFactPolicy: {
          mode: "skip",
          producer: "task.lifecycle_thread",
          reason: "the line only labels the message; the taker's own reply under it is the signal",
          causalActor: input.actor,
        },
      });
    } catch (err) {
      console.error(`[taskConversationNotice] source ${sourceMessageId}: failed to announce its tasks:`, err);
    }
  }
}
