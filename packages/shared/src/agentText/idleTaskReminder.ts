// Idle task reminder (#wg-task-v2:#9): the notice an agent is given when it
// goes idle with tasks assigned to it (waiting on it) or tasks it created
// that nobody took (not waiting on it: nobody is on them). The Server decides what to list and builds the text
// (POST /internal/agent-api/tasks/idle-nudge,
// services/idleTaskReminderService.ts); a Computer delivers it as it is. The
// wording is an AX contract: each line says why the task is listed, and the
// rules say what to do with it.

import { foldAgentOneLineText } from "../agentMessageText";
import { formatHint, RAFT_HINTS } from "../agentOps/hint";
import { isRaftFrameTaskRef, RAFT_FRAME_TASK_STATUS_RE, RAFT_FRAME_WORKER_ID_RE, RAFT_MESSAGE_FRAMES_WRITING } from "./attachedFrames";
import { raftOneLineValue } from "./attachedFramesWrite";
import { AGENT_ROW_UNPRINTABLE, agentRowHandle, formatAgentRowTexts, isAgentRowTarget } from "./rowText";

/**
 * Why a task is listed: `new_session` (the first reminder of a new session
 * lists every open task once), `newly_assigned` (someone else assigned it to
 * the agent after its last action on it), `others_acted` (someone else changed
 * its status, assignee or card, or wrote in its conversation, after the
 * agent's last action), `stale` (the agent has not acted on it for a while). A closed set:
 * Computers parse it, so a new kind of line is a new `why`, not a new reason
 * (a task with no assignee, chased with its creator, is `why.noAssignee` on
 * `stale`).
 */
export const IDLE_TASK_REMINDER_ITEM_REASONS = ["new_session", "newly_assigned", "others_acted", "stale"] as const;
export type IdleTaskReminderItemReason = (typeof IDLE_TASK_REMINDER_ITEM_REASONS)[number];

/**
 * Why nothing is sent: `disabled` (no longer sent: it meant the server's task
 * v2 flag was off, and task v2 is now the only implementation; kept because
 * older Computers parse this closed set), `no_open_tasks` (nothing open is assigned to the agent, and no task
 * it created with no assignee has waited past its threshold),
 * `no_change` (open tasks, none with news since the last reminder),
 * `hourly_cap` (the agent was already reminded the most times an hour allows;
 * nothing is recorded, so the next idle after the hour computes again).
 */
export const IDLE_TASK_REMINDER_SKIP_REASONS = ["disabled", "no_open_tasks", "no_change", "hourly_cap"] as const;
export type IdleTaskReminderSkipReason = (typeof IDLE_TASK_REMINDER_SKIP_REASONS)[number];

/** What someone else last did on a task: a status, assignee or card change, or a message in its conversation. */
export type IdleTaskReminderOthersActionKind = "status" | "assignee" | "amend" | "message";

/** The facts one line's "why" is written from. */
export interface IdleTaskReminderWhy {
  reason: IdleTaskReminderItemReason;
  /** The handle (without `@`) of whoever assigned it / acted last, when known. */
  actorHandle?: string | null;
  /** `others_acted`: what they did. */
  othersAction?: IdleTaskReminderOthersActionKind | null;
  /** `stale`: how long the agent has not acted on it. */
  untouchedMs?: number | null;
  /** `stale`: the task has no assignee and this agent created it. */
  noAssignee?: boolean | null;
}

/** `35m`, `2h`, `3d`: a coarse duration (floor), for "untouched for …". */
export function formatIdleTaskReminderDuration(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * The "why" of one listed task: `newly yours (assigned by @stdrc)`, `@tenny
 * replied`, `untouched for 2h`, `new session`, `you created it, nobody took it
 * (untouched for 8h)`.
 *
 * `frames` (default: the writers' switch, RAFT_MESSAGE_FRAMES_WRITING): the
 * actor is named only as a handle (agentRowHandle); any other name reads as
 * no actor does (`someone replied`, `newly yours`).
 */
export function formatIdleTaskReminderWhy(why: IdleTaskReminderWhy, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  // Not "waiting on you": nobody is on it (cindyz, notification step 2).
  if (why.noAssignee) return `you created it, nobody took it (${formatIdleTaskReminderWhy({ ...why, noAssignee: false }, frames)})`;
  // The writing from before names whatever handle came, folded to one line: it stands mid-line on Raft's line and must not start one.
  const actor = frames ? agentRowHandle(why.actorHandle) : why.actorHandle ? `@${foldAgentOneLineText(String(why.actorHandle))}` : null;
  switch (why.reason) {
    case "new_session":
      return "new session";
    case "newly_assigned":
      return actor ? `newly yours (assigned by ${actor})` : "newly yours";
    case "others_acted": {
      const who = actor ?? "someone";
      switch (why.othersAction) {
        case "message": return `${who} replied`;
        case "status": return `${who} changed its status`;
        case "assignee": return `${who} changed its assignee`;
        case "amend": return `${who} edited it`;
        default: return `${who} acted on it`;
      }
    }
    case "stale":
      return typeof why.untouchedMs === "number" && why.untouchedMs > 0
        ? `untouched for ${formatIdleTaskReminderDuration(why.untouchedMs)}`
        : "untouched";
  }
}

export interface IdleTaskReminderNoticeItem {
  /** `#channel:#7` / `dm:@peer:#7`. */
  ref: string;
  status: string;
  title: string;
  /** {@link formatIdleTaskReminderWhy}. */
  why: string;
  /** It has no assignee and this agent created it: it gets the exits for such a task, not the rules for held ones. */
  noAssignee?: boolean;
}

export interface IdleTaskReminderNoticeBacklogItem {
  ref: string;
  title: string;
}

export interface IdleTaskReminderNoticeInput {
  items: readonly IdleTaskReminderNoticeItem[];
  /** Open tasks assigned to the agent past those listed. */
  moreAssigned?: number;
  /** Tasks with no assignee past the limit of one notice: how many, and their boards (`#channel` / `dm:@peer`). */
  moreNoAssignee?: { count: number; boards: readonly string[] };
  /** Parked tasks (status `backlog`), listed compactly at the end; never a reason to send. */
  backlog?: readonly IdleTaskReminderNoticeBacklogItem[];
  /** Background tasks the runtime reports running (Claude Code); 0 or absent: no line. */
  backgroundTasks?: number;
  /** The agent's running Workers (Worker v1) and what each holds; none or absent: no line. */
  runningWorkers?: ReadonlyArray<{ name: string; object: string }>;
  /** The server has the `backlog` status: the rules say how to park a task. */
  backlogActive?: boolean;
  /**
   * The rules for held tasks ("For each task: …"); default true. False when
   * the agent's Computer says this model context already got them in an
   * earlier notice (agentApiTaskIdleNudgeBodySchema `rulesShown`, #wg-ax:#32).
   * The block for tasks with no assignee is kept either way: it is rarer and
   * a context may never have had it.
   */
  rules?: boolean;
}

/** The notice carries the rules for held tasks: a held task is listed and `rules` is not false. */
export function idleTaskReminderNoticeHasRules(input: IdleTaskReminderNoticeInput): boolean {
  return input.rules !== false && input.items.some((item) => !item.noAssignee);
}

/**
 * The notice's opening count: `2 tasks are waiting on you` (assigned to the
 * agent), `1 task you created has no assignee`, or both joined by `; `.
 * raftDeliveryParse.ts reads each form.
 */
export function idleTaskReminderNoticeHeader(items: readonly Pick<IdleTaskReminderNoticeItem, "noAssignee">[]): string {
  const unowned = items.filter((item) => item.noAssignee).length;
  const held = items.length - unowned;
  const parts: string[] = [];
  if (held > 0 || unowned === 0) parts.push(`${held} ${held === 1 ? "task is" : "tasks are"} waiting on you`);
  if (unowned > 0) {
    const noun = unowned === 1 ? "task you created has" : "tasks you created have";
    parts.push(held > 0 ? `${unowned} you created ${unowned === 1 ? "has" : "have"} no assignee` : `${unowned} ${noun} no assignee`);
  }
  return parts.join("; ");
}

/** `w1 on #eng:#7, w2 on #ops:5be3e1aa`: each folded to one line (the Computer says them), at most 5, then `and N more`. */
function formatWorkersOnObjects(workers: ReadonlyArray<{ name: string; object: string }>): string {
  const shown = workers.slice(0, 5).map((worker) => `${foldAgentOneLineText(worker.name)} on ${foldAgentOneLineText(worker.object)}`);
  return workers.length > 5 ? `${shown.join(", ")}, and ${workers.length - 5} more` : shown.join(", ");
}

/**
 * One listed task: `#ch:#9 [in_progress] Title — untouched for 2h`. A ref
 * that holds a line break (it names a board) prints `?` (raftOneLineValue),
 * and so does a status; the title and the `why` are folded to one line. No
 * value of the line can start a line of its own.
 */
export function formatIdleTaskReminderLine(item: IdleTaskReminderNoticeItem): string {
  return `${raftOneLineValue(item.ref)} [${raftOneLineValue(String(item.status))}] ${foldAgentOneLineText(item.title)} — ${foldAgentOneLineText(String(item.why))}`;
}

/** A task's ref as a row's line prints it, and the ref as a text under the row when the line cannot print it. */
function framedTaskRef(ref: string): { ref: string; texts: Array<{ label: string; text: string }> } {
  return isAgentRowTarget(ref) && isRaftFrameTaskRef(ref) ? { ref, texts: [] } : { ref: AGENT_ROW_UNPRINTABLE, texts: [{ label: "task", text: String(ref) }] };
}

/**
 * One listed task in the frames writing: its line holds the ref, the status
 * and why it is listed, and its title stands under it, unchanged:
 *
 *   #ch:#9 [in_progress] — untouched for 2h
 *     │ Title
 *
 * A status that is not one (RAFT_FRAME_TASK_STATUS_RE) and a ref the line
 * cannot print (a task ref written the canonical way: isRaftFrameTaskRef) are `?`; the ref is then a text under the
 * line, and both texts have their label lines (`  task:`, `  title:`).
 */
export function formatIdleTaskReminderFramedLines(item: IdleTaskReminderNoticeItem): string[] {
  const { ref, texts } = framedTaskRef(item.ref);
  const status = RAFT_FRAME_TASK_STATUS_RE.test(String(item.status)) ? item.status : AGENT_ROW_UNPRINTABLE;
  return [
    `${ref} [${status}] — ${foldAgentOneLineText(String(item.why))}`,
    ...formatAgentRowTexts([...texts, { label: "title", text: String(item.title) }], "several"),
  ];
}

/** A parked task in the frames writing: its ref on the line, its title under it. */
function formatFramedBacklogLines(item: IdleTaskReminderNoticeBacklogItem): string[] {
  const { ref, texts } = framedTaskRef(item.ref);
  return [ref, ...formatAgentRowTexts([...texts, { label: "title", text: String(item.title) }], "several")];
}

/** formatWorkersOnObjects for the frames writing: a Worker is listed only by an id and an object the line can print; any other is counted in `and N more`. */
function formatFramedWorkersOnObjects(workers: ReadonlyArray<{ name: string; object: string }>): string {
  const printable = workers.filter((worker) => RAFT_FRAME_WORKER_ID_RE.test(String(worker.name)) && isAgentRowTarget(worker.object));
  const shown = printable.slice(0, 5).map((worker) => `${worker.name} on ${worker.object}`);
  const more = workers.length - shown.length;
  if (shown.length === 0) return "";
  return more > 0 ? `${shown.join(", ")}, and ${more} more` : shown.join(", ");
}

/**
 * The notice a Computer delivers when the agent goes idle:
 *
 *   [Raft task notice: 2 tasks are waiting on you.
 *   #wg-task-v2:#9 [in_progress] Idle nudge — untouched for 2h
 *   #proj:#4 [todo] Rollout checklist — newly yours (assigned by @stdrc)
 *   You have 2 background tasks running; a task they are moving forward needs nothing now.
 *   For each task:
 *   - A todo you can work on now: start it.
 *   - …
 *   No change → no reply needed.]
 *
 * With a task that has no assignee (`#proj:#7 [todo] Split-off work — you
 * created it, nobody took it (untouched for 8h)`), the header counts it apart
 * (`1 task you created has no assignee`: it is not waiting on the agent,
 * nobody is on it), and a block of its exits comes
 * first and the rules above apply to "each other task"; without a held task
 * they are left out, since they speak to whoever holds the task. With
 * `rules: false` the rules for held tasks are left out: the context has them.
 *
 * `frames` (default: the writers' switch, RAFT_MESSAGE_FRAMES_WRITING): no
 * title stands on a line of Raft's. Each task's line is followed by its
 * title behind `  │ ` (formatIdleTaskReminderFramedLines), a parked task's
 * too; the boards of the tasks nobody took and the Workers are printed only
 * when the line can print them.
 */
export function formatIdleTaskReminderNotice(input: IdleTaskReminderNoticeInput, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  const lines: string[] = [
    `[Raft task notice: ${idleTaskReminderNoticeHeader(input.items)}.`,
    ...(frames ? input.items.flatMap(formatIdleTaskReminderFramedLines) : input.items.map(formatIdleTaskReminderLine)),
  ];
  const moreAssigned = input.moreAssigned ?? 0;
  if (moreAssigned > 0) {
    lines.push(`…and ${moreAssigned} more assigned to you. To see them: ${formatHint(RAFT_HINTS.taskListMine())}.`);
  }
  const where = "its conversation";
  if (input.moreNoAssignee) {
    const { count, boards } = input.moreNoAssignee;
    // The writing from before names every board; one whose name holds a line break is `?` (raftOneLineValue).
    const named = frames ? boards.filter(isAgentRowTarget) : boards.map((board) => raftOneLineValue(String(board)));
    lines.push(frames && named.length === 0
      ? `…and ${count} more you created that nobody took, in later notices. To see them now: ${formatHint(RAFT_HINTS.taskListName())}.`
      : `…and ${count} more you created that nobody took, in later notices. To see them now: ${formatHint(RAFT_HINTS.taskListName())} (${named.join(", ")}).`);
  }
  const backlog = input.backlog ?? [];
  if (backlog.length > 0) {
    lines.push("Parked (backlog): optional. Pick one up if it can be done now and is worth doing:");
    for (const item of backlog) lines.push(...(frames ? formatFramedBacklogLines(item) : [`${raftOneLineValue(item.ref)} ${foldAgentOneLineText(item.title)}`]));
  }
  const background = input.backgroundTasks ?? 0;
  const workers = input.runningWorkers ?? [];
  if (background > 0 || workers.length > 0) {
    const onObjects = frames ? formatFramedWorkersOnObjects(workers) : formatWorkersOnObjects(workers);
    const parts = [
      ...(workers.length > 0 ? [`${workers.length} ${workers.length === 1 ? "Worker" : "Workers"} running${onObjects ? ` (${onObjects})` : ""}`] : []),
      ...(background > 0 ? [`${background} background ${background === 1 ? "task" : "tasks"} running`] : []),
    ];
    // Background tasks alone keep their reviewed line ("they"); one Worker alone is "it".
    const they = workers.length === 1 && background === 0 ? "it is" : "they are";
    lines.push(`You have ${parts.join(" and ")}; a task ${they} moving forward needs nothing now.`);
  }
  // Every reminder has an exit (tygg, #wg-task-v2:4804a9c2).
  const backlogRule = input.backlogActive
    ? [`- Not now: set it to backlog and say in ${where} what would bring it back.`]
    : [];
  const hasNoAssignee = input.items.some((item) => item.noAssignee);
  if (hasNoAssignee) {
    lines.push(
      "For a task you created that nobody took, do one of these:",
      `- Yours to do: claim it (${formatHint(RAFT_HINTS.taskClaimName())}).`,
      `- For someone else: assign it to them with why as the reason (${formatHint(RAFT_HINTS.taskHandoff())}); they see it in their notification, so no separate message.`,
      ...backlogRule,
      `- Won't be done: set it closed (${formatHint(RAFT_HINTS.taskUpdateName())}) and say why in ${where}.`,
    );
  }
  if (idleTaskReminderNoticeHasRules(input)) {
    lines.push(
      hasNoAssignee ? "For each other task:" : "For each task:",
      `- A todo you can work on now: start it (set it in_progress with ${formatHint(RAFT_HINTS.taskUpdateName())}).`,
      "- In progress and still yours to do: continue it.",
      `- Waiting on someone (a decision, their input, another task): assign it to them with what you need as the reason (${formatHint(RAFT_HINTS.taskHandoff())}); they see it in their notification and in the task, so no separate message.`,
      "- Better done by someone else: assign it to them with why as the reason.",
      "- Finished: set it done and send the result to whoever asked.",
      `- Won't be done: set it closed and say why in ${where}.`,
      ...backlogRule,
    );
  }
  lines.push("No change → no reply needed.]");
  return lines.join("\n");
}
