import { T, UUID_A, UUID_B, sampleTask } from "../_axExampleFixtures";
import { axSurface } from "../../core/renderer";
import type {
  AgentApiTaskFollowingResponse,
  AgentApiTaskResultTo,
  AgentClaimTasksData,
  AgentCreatedTask,
  AgentCreateTasksData,
  AgentTaskAmendData,
  AgentTaskHistoryData,
  AgentTaskListData,
} from "@botiverse/raft-shared";
import {
  formatAgentClaimResults,
  formatAgentFollowedTasks,
  formatAgentMyTaskList,
  formatAgentTaskAmended,
  formatAgentTaskAssigned,
  formatAgentTaskConverted,
  formatAgentTaskDeleted,
  formatAgentTaskHandoff,
  formatAgentTaskHistory,
  formatAgentNotStartedTaskAssigneeLines,
  normalizeAgentNotStartedAgents,
  formatAgentTaskList,
  formatAgentTaskStatusUpdated,
  formatAgentTaskUnclaimed,
  formatAgentTasksCreated,
} from "@botiverse/raft-shared/src/agentCliSurface";

// Canonical task formatting for agent-facing output. The text lives in
// `@botiverse/raft-shared` (`agentText/tasks.ts`) so the SDK renders the same
// bytes; this file keeps the axSurface registrations and their examples.
// The line format is an AX contract, not an implementation detail.

type TaskListData = AgentTaskListData;
type CreateTasksData = AgentCreateTasksData;
type CreatedTask = AgentCreatedTask;
type ClaimTasksData = AgentClaimTasksData;
type TaskAmendData = AgentTaskAmendData;
type TaskHistoryData = AgentTaskHistoryData;

export const formatTaskList = axSurface(
  "Channel task board listing.",
  (channel: string, data: TaskListData, statusFilter?: string): string => formatAgentTaskList(channel, data, statusFilter),
  {
    examples: [{ title: "channel board", args: ["#general", { tasks: [sampleTask, { ...sampleTask, number: 43, title: "review the other thing", status: "todo", claimedById: null, claimedByName: null, createdByName: "bob", createdByHandle: "bob" }] }] }],
  },
);

export const formatMyTaskList = axSurface(
  "Cross-channel --mine task listing with coverage notes.",
  (data: TaskListData, statusFilter?: string): string => formatAgentMyTaskList(data, statusFilter),
  {
    examples: [{ title: "cross-channel, in_progress filter", args: [{ tasks: [{ ...sampleTask, channelRef: "#general" }, { ...sampleTask, number: 7, title: "review spec", channelRef: "#proj-x", claimedByName: null, claimedById: null }], coverage: { status: "complete", visibleChannelTypes: ["channel", "dm"] } }, "in_progress"] }],
  },
);

export const formatFollowedTasks = axSurface(
  "Task conversations the bound agent follows (raft task list --following), with unread counts and the exact raft task read / unfollow commands.",
  (tasks: AgentApiTaskFollowingResponse["tasks"]): string => formatAgentFollowedTasks(tasks),
  {
    examples: [
      {
        title: "followed task conversations",
        args: [[
          { taskRef: "#proj:#7", taskNumber: 7, title: "hero copy", status: "in_progress", unread: 2, followedAt: T, reason: "assigned" },
          { taskRef: "dm:@alice:#3", taskNumber: 3, title: "pricing table", status: "todo", unread: 0, followedAt: T, reason: "manual" },
        ]],
      },
      { title: "none", args: [[]] },
    ],
  },
);

export const formatTasksCreated = axSurface(
  "Receipt for task create.",
  (channel: string, data: CreateTasksData): string => formatAgentTasksCreated(channel, data),
  {
    examples: [{ args: ["#general", { tasks: [{ taskNumber: 42, messageId: UUID_A, title: "do the thing", status: "todo", claimedByType: null, claimedById: null, claimedAt: null }] }] }],
  },
);

export const formatClaimResults = axSurface(
  "Claim results incl. concurrency-lock guidance on failed claims.",
  (channel: string, data: ClaimTasksData): string => formatAgentClaimResults(channel, data),
  {
    examples: [{ title: "mixed claimed/failed", args: ["#general", { results: [{ taskNumber: 42, success: true, messageId: UUID_A }, { taskNumber: 43, success: false, reason: "already claimed", messageId: UUID_B }] }] }],
  },
);

export const formatTaskUnclaimed = axSurface(
  "Unclaim confirmation.",
  (taskNumber: number, taskRef?: string | null): string => formatAgentTaskUnclaimed(taskNumber, taskRef),
  {
    examples: [{ args: [42] }, { title: "task v2 server (task ref)", args: [42, "#general:#42"] }],
  },
);

export const formatTaskAssigned = axSurface(
  "Assign confirmation.",
  (taskNumber: number, assignee: string | null, taskRef?: string | null): string => formatAgentTaskAssigned(taskNumber, assignee, taskRef),
  {
    examples: [{ title: "assigned", args: [42, "Alice"] }, { title: "unassigned", args: [42, null] }, { title: "task v2 server (task ref)", args: [42, "Alice", "#general:#42"] }],
  },
);

/**
 * After the assign confirmation, when the task went to a person with a reason
 * (the Server's `handoff`): the Server's note and the reply step. Null without a usable `handoff`.
 */
export const formatTaskHandoff = axSurface(
  "Hand-off to a person: a nudge to add what the reason lacks, with the reply command.",
  (handoff: unknown): string | null => formatAgentTaskHandoff(handoff, "cli"),
  {
    examples: [{
      title: "handed to a person with a reason",
      args: [{
        note: "Make sure your reason has enough context and is easy for a person to read; if not, add what is missing with a reply in the task's conversation",
        next: { cli: ["task", "reply", '"#general:#42"'] },
      }],
    }],
  },
);

/**
 * After the assign confirmation, when the assignee is an agent that can't
 * start (the Server's `notStartedAgents`): one line saying so. Null otherwise.
 */
export const formatTaskAssigneeNotStarted = axSurface(
  "Assignee can't start (a retired runtime): the line saying it will not pick the task up until its owner switches its runtime.",
  (data: unknown): string | null => {
    const taskRef = typeof (data as { taskRef?: unknown } | null)?.taskRef === "string" ? (data as { taskRef: string }).taskRef : null;
    return formatAgentNotStartedTaskAssigneeLines(normalizeAgentNotStartedAgents(data), taskRef) || null;
  },
  {
    examples: [{
      title: "assigned to an agent on a retired runtime",
      args: [{ taskRef: "#proj-runtime:#51", notStartedAgents: [{ name: "Kimmy", reason: "runtime_retired", runtime: "Kimi CLI" }] }],
    }],
  },
);

/**
 * Worker v1: the Computer's line when a Worker marks its own task done (its
 * proxy's `workerNotice`, reviewed text from the daemon's worker/workerText.ts),
 * printed in place of the status confirmation.
 */
export const formatWorkerTaskNotice = axSurface(
  "Worker v1: a Worker marked its own task done; the task stays with it until it ends (the Computer's line).",
  (notice: string): string => notice,
  {
    examples: [{ args: ["Marked #eng:#7 done. Now run raft worker end --done; until then, #eng:#7 stays with you."] }],
  },
);

export const formatTaskStatusUpdated = axSurface(
  "Status-change confirmation.",
  (taskNumber: number, status: string, taskRef?: string | null, requestedStatus?: string, resultTo?: AgentApiTaskResultTo | null): string =>
    formatAgentTaskStatusUpdated(taskNumber, status, taskRef, "cli", requestedStatus, resultTo),
  {
    examples: [
      { args: [42, "in_review"] },
      { title: "task v2 server (task ref)", args: [42, "in_review", "#general:#42"] },
      { title: "task v2 task asked for in_review (stored in_progress)", args: [42, "in_progress", "#general:#42", "in_review"] },
      { title: "task v2 done, server names where the result goes", args: [42, "done", "#general:#42", "done", { target: "#general:abcd1234", requester: "alice" }] },
      { title: "task v2 done, older server (no resultTo)", args: [42, "done", "#general:#42", "done"] },
    ],
  },
);

export const formatTaskDeleted = axSurface(
  "Delete confirmation.",
  (taskNumber: number, taskRef?: string | null): string => formatAgentTaskDeleted(taskNumber, taskRef),
  {
    examples: [{ args: [42] }, { title: "task v2 server (task ref)", args: [42, "#general:#42"] }],
  },
);

export const formatTaskConverted = axSurface(
  "Message→task conversion receipt.",
  (channel: string, task: CreatedTask): string => formatAgentTaskConverted(channel, task),
  {
    examples: [{ args: ["#general", { taskNumber: 42, messageId: UUID_A, title: "do the thing", status: "todo", claimedByType: null, claimedById: null, claimedAt: null }] }],
  },
);

export const formatTaskAmended = axSurface(
  "Amend receipt with revision.",
  (data: TaskAmendData): string => formatAgentTaskAmended(data),
  {
    examples: [{ args: [{ task: { taskNumber: 42, title: "do the thing (amended)", description: "narrowed scope", revision: 3 }, event: { seq: 7 } }] }],
  },
);

export const formatTaskHistory = axSurface(
  "Task audit history listing.",
  (data: TaskHistoryData): string => formatAgentTaskHistory(data),
  {
    examples: [{ args: [{ task: { taskNumber: 42, title: "do the thing", description: null, revision: 3 }, events: [{ seq: 1, eventType: "created", actorType: "user", actorName: "richard", payload: {}, createdAt: T }, { seq: 2, eventType: "amended", actorType: "agent", actorName: "Alice", payload: { revision: 2 }, createdAt: T }] }] }],
  },
);
