import type { SubagentLineage } from "@botiverse/raft-shared";
import { BACKGROUND_TASK_SILENT_MS } from "../backgroundTaskHealth";

/**
 * #proj-runtime:#42: an OAR session's task events as the Sub-agents view's rows,
 * saying what the legacy host's `subagent_progress` rows say. Only subagents get a
 * row, as there: a shell command or a tool the runtime moved off the turn isn't
 * one a person would look for. A task's id is what a Stop sends back.
 */
type TaskEvent =
  | { kind: "task_started"; taskId: string; taskType: string; nativeType?: string; toolCallId?: string; childSessionId?: string; agentPath?: readonly string[]; model?: string }
  | { kind: "task_updated"; taskId: string; status?: string }
  | { kind: "task_ended"; taskId: string; status: "completed" | "failed" | "stopped" };

const OUTCOME = { completed: "done", failed: "failed", stopped: "stopped" } as const;

/** `nativeType` is a role on Grok and Qwen, and only the kind of task on these. */
const NOT_A_ROLE: ReadonlySet<string> = new Set(["local_agent", "remote_agent", "in_process_teammate", "subAgent"]);

/** Whose a child's event is: its session (nested runtimes) or its `agentPath` (attributed ones). */
type ChildEvent = { sessionId: string; agentPath: readonly string[] };
type ChildModelEvent = ChildEvent & { model: string };

const SUBAGENT_MODEL_LIMIT = 120;
const MAX_PENDING_CHILD_MODELS = 64;

function normalizeSubagentModel(value: string): string | undefined {
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, SUBAGENT_MODEL_LIMIT) : undefined;
}

export interface OarTaskRow {
  detail: string;
  subagent: NonNullable<SubagentLineage["subagent"]>;
}

interface TrackedTask {
  /** Only `taskType === "agent"` tasks show in the Sub-agents view and accept Stop; all tasks count in `runningCount()` so background commands and MCP tasks hold idle/recycle (#proj-runtime:#87, #oar-raft:#67). */
  isAgent: boolean;
  /**
   * #oar-raft:#67: remote MCP tasks (`taskType === "tool"`, Claude `mcp_task`)
   * run on an external server and stay active until `task_ended`, never expiring
   * after `BACKGROUND_TASK_SILENT_MS` of silence.
   */
  isRemote: boolean;
  toolCallId?: string;
  role?: string;
  model?: string;
  childSessionId?: string;
  /** The agent that started it (its `task_started`'s `agentPath`): a call id is unique only within its agent. */
  startedAt: string;
  stopRequested: boolean;
  ended: boolean;
  /** Ended `stopped`: a person's Stop (or the runtime's); a late call of its child never reopens it. */
  stopped?: boolean;
  /** The last event that named it, on the host's clock. */
  lastEventAtMs: number;
}

export interface OarTaskRowsOptions {
  /**
   * Whether a `task_updated` event with `status: "running" | "pending"` may
   * reopen an already-ended task. Default `true` (e.g. OpenCode child status
   * updates). Disabled for Codex (`false`), where MultiAgentV2 `send_message`
   * (`MessageDeliveryMode::QueueOnly`) emits `subAgentActivity(interacted)` →
   * `task_updated(running)` without starting a child turn; an ended Codex
   * child reopens only on its own `turn_active` (`turn/started`, #proj-runtime:#156).
   */
  reopenOnTaskUpdated?: boolean;
}

export class OarTaskRows {
  private readonly tasks = new Map<string, TrackedTask>();
  /** Model events observed on a child session before `task_started` arrives (e.g. DSH seq=0 descriptor). */
  private readonly pendingSessionModels = new Map<string, string>();
  /** Model events observed on an `agentPath` before `task_started` arrives. */
  private readonly pendingPathModels = new Map<string, string>();
  private readonly reopenOnTaskUpdated: boolean;

  constructor(private readonly now: () => number = Date.now, options: OarTaskRowsOptions = {}) {
    this.reopenOnTaskUpdated = options.reopenOnTaskUpdated ?? true;
  }

  /**
   * Every OAR task still running (sub-agents, shell commands, and remote MCP
   * tasks), for idle's `backgroundTasks` (agentIdle.ts): a runtime can resume
   * work on its own when one ends, so an agent with one isn't idle. Local tasks
   * with no event for BACKGROUND_TASK_SILENT_MS are presumed to have lost their
   * end, so a lost `task_ended` can't keep an agent busy for good; remote MCP
   * tasks (`taskType === "tool"`, #oar-raft:#67) stay counted until `task_ended`.
   */
  runningCount(silentMs: number = BACKGROUND_TASK_SILENT_MS): number {
    const nowMs = this.now();
    let count = 0;
    for (const task of this.tasks.values()) {
      if (!task.ended && (task.isRemote || nowMs - task.lastEventAtMs < silentMs)) count += 1;
    }
    return count;
  }

  /** Running sub-agents only (`taskType === "agent"`), for Codex's post-subagent wake (`onSubagentEnded`). */
  runningSubagentCount(silentMs: number = BACKGROUND_TASK_SILENT_MS): number {
    const nowMs = this.now();
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.isAgent && !task.ended && nowMs - task.lastEventAtMs < silentMs) count += 1;
    }
    return count;
  }

  /** Whether a running sub-agent task exists for Stop (`interruptSubagent`). */
  isRunning(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    return task !== undefined && task.isAgent && !task.ended;
  }

  /** A person asked to stop it and the runtime hasn't refused: its `stopped` end is that stop. */
  isStopRequested(taskId: string): boolean {
    return this.tasks.get(taskId)?.stopRequested === true;
  }

  /** Set before the request: a child's turn can end before the runtime's answer. */
  noteStopRequested(taskId: string, requested: boolean): void {
    const task = this.tasks.get(taskId);
    if (task && task.isAgent) task.stopRequested = requested;
  }

  private row(taskId: string, task: TrackedTask, phase: "started" | "progress" | "notification", detail: string, outcome?: keyof typeof OUTCOME): OarTaskRow {
    return {
      detail: `${detail}${task.role ? ` (${task.role})` : ""}`,
      subagent: {
        taskId,
        phase,
        ...(task.toolCallId ? { parentToolUseId: task.toolCallId } : {}),
        ...(task.role ? { subagentType: task.role } : {}),
        ...(task.model ? { model: task.model } : {}),
        ...(outcome ? { outcome: OUTCOME[outcome] } : {}),
      },
    };
  }

  private end(taskId: string, task: TrackedTask, status: keyof typeof OUTCOME): OarTaskRow | null {
    task.ended = true;
    task.stopped = status === "stopped";
    task.stopRequested = false;
    return task.isAgent ? this.row(taskId, task, "notification", `Subagent ${status}`, status) : null;
  }

  private recordPendingModel(map: Map<string, string>, key: string, model: string): void {
    if (map.has(key)) map.delete(key);
    else if (map.size >= MAX_PENDING_CHILD_MODELS) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, model);
  }

  private consumePendingModel(taskId: string, task: TrackedTask): string | undefined {
    const sessionKey = task.childSessionId ?? taskId;
    const fromSession = this.pendingSessionModels.get(sessionKey);
    if (fromSession !== undefined) {
      this.pendingSessionModels.delete(sessionKey);
      return fromSession;
    }
    const callKey = `${task.startedAt}\u0000${task.toolCallId ?? taskId}`;
    const fromPath = this.pendingPathModels.get(callKey);
    if (fromPath !== undefined) {
      this.pendingPathModels.delete(callKey);
      return fromPath;
    }
    return undefined;
  }

  onTaskEvent(event: TaskEvent, options?: { forceReopen?: boolean }): OarTaskRow | null {
    if (event.kind === "task_started") {
      const isAgent = event.taskType === "agent";
      const isRemote = event.taskType === "tool";
      const task: TrackedTask = {
        isAgent,
        isRemote,
        startedAt: JSON.stringify(event.agentPath ?? []),
        stopRequested: false,
        ended: false,
        lastEventAtMs: this.now(),
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        ...(isAgent && event.nativeType && !NOT_A_ROLE.has(event.nativeType) ? { role: event.nativeType } : {}),
        ...(event.childSessionId ? { childSessionId: event.childSessionId } : {}),
      };
      if (isAgent) {
        const startModel = typeof event.model === "string" ? normalizeSubagentModel(event.model) : undefined;
        const pendingModel = this.consumePendingModel(event.taskId, task);
        const initialModel = pendingModel ?? startModel;
        if (initialModel) task.model = initialModel;
      }
      this.tasks.set(event.taskId, task);
      return isAgent ? this.row(event.taskId, task, "started", "Subagent started") : null;
    }
    const task = this.tasks.get(event.taskId);
    if (!task) return null;
    if (event.kind === "task_updated") {
      if (task.ended) {
        const canReopen = (options?.forceReopen === true || this.reopenOnTaskUpdated)
          && (event.status === "running" || event.status === "pending");
        if (!canReopen) return null;
      }
      task.lastEventAtMs = this.now();
      task.ended = false;
      task.stopped = false;
      return task.isAgent ? this.row(event.taskId, task, "progress", "Subagent working") : null;
    }
    task.lastEventAtMs = this.now();
    return task.ended ? null : this.end(event.taskId, task, event.status);
  }

  /**
   * #oar-raft:#61: record a subagent's `{ kind: "model" }` event attributed by
   * child session (`agentPath.length === 0`) or by `agentPath` (matching
   * `toolCallId`, or `taskId` when `toolCallId` is absent). Returns a progress
   * row only for a running subagent whose model changed (so ended tasks are
   * never reopened and duplicate model reports emit no extra row).
   */
  onChildModel(event: ChildModelEvent): OarTaskRow | null {
    const model = normalizeSubagentModel(event.model);
    if (!model) return null;
    const found = this.owner(event, false, true);
    if (!found) {
      // Only buffer if not already tracked as an ended task (late/post-end model report).
      const ended = this.owner(event, true, true);
      if (ended) {
        ended[1].model = model;
        return null;
      }
      if (event.agentPath.length > 0) {
        const spawningCall = event.agentPath.at(-1)!;
        const caller = JSON.stringify(event.agentPath.slice(0, -1));
        this.recordPendingModel(this.pendingPathModels, `${caller}\u0000${spawningCall}`, model);
      } else {
        this.recordPendingModel(this.pendingSessionModels, event.sessionId, model);
      }
      return null;
    }
    const [taskId, task] = found;
    task.lastEventAtMs = this.now();
    if (task.model === model) return null;
    task.model = model;
    return this.row(taskId, task, "progress", "Subagent working");
  }

  /**
   * The running subagent a child's event belongs to, with the lineage its
   * steps carry, as the legacy Codex driver's (`taskId`, `parentToolUseId` the
   * spawning call, the role). OAR's two ways to say whose event it is (Cindy,
   * #oar-raft:#18):
   * - nested (Codex, Grok): the child's own session, the task's id or the
   *   session its start named;
   * - attributed (Claude, Qwen, Qoder, Cursor): `agentPath`, whose leaf is the
   *   spawning call's id (the task's `toolCallId`) and whose prefix is the agent
   *   that started it. A task started without a call id has no steps.
   * An event from it also counts as hearing from it, so a subagent at work
   * never reads as silent.
   */
  childStepLineage(event: ChildEvent): NonNullable<SubagentLineage["subagent"]> | null {
    const found = this.owner(event, false);
    if (!found) return null;
    const [taskId, task] = found;
    task.lastEventAtMs = this.now();
    return {
      taskId,
      ...(task.toolCallId ? { parentToolUseId: task.toolCallId } : {}),
      ...(task.role ? { subagentType: task.role } : {}),
      ...(task.model ? { model: task.model } : {}),
    };
  }

  /**
   * An ended subagent whose child is at work again (a tool call of its own):
   * the runtime gave it more work and its `task_updated` hasn't come (late or
   * lost, #proj-runtime:#58). Its id, for the host to reopen it as that update would.
   */
  endedTaskAtWork(event: ChildEvent): string | null {
    const found = this.owner(event, true);
    return found && !found[1].stopped ? found[0] : null;
  }

  private owner(event: ChildEvent, ended: boolean, allowTaskIdPathFallback = false): [string, TrackedTask] | null {
    const spawningCall = event.agentPath.at(-1);
    const caller = JSON.stringify(event.agentPath.slice(0, -1));
    for (const entry of this.tasks) {
      const [taskId, task] = entry;
      if (!task.isAgent || task.ended !== ended) continue;
      const owns = spawningCall !== undefined
        ? (task.toolCallId ? task.toolCallId === spawningCall : allowTaskIdPathFallback && taskId === spawningCall)
          && task.startedAt === caller
        : taskId === event.sessionId || task.childSessionId === event.sessionId;
      if (owns) return entry;
    }
    return null;
  }

  /**
   * #proj-runtime:#156: Codex child thread `turn/started` (`turn_active`).
   * An already-running task only refreshes its liveness timestamp; an ended
   * child task (completed, failed, or stopped) reopens because the child
   * thread genuinely started a new turn (e.g. `followup_task`).
   */
  onChildTurnActive(childSessionId: string): OarTaskRow | null {
    for (const [taskId, task] of this.tasks) {
      if (!task.isAgent || (task.childSessionId !== childSessionId && taskId !== childSessionId)) continue;
      task.lastEventAtMs = this.now();
      if (!task.ended) return null;
      task.ended = false;
      task.stopped = false;
      task.stopRequested = false;
      return this.row(taskId, task, "progress", "Subagent working");
    }
    return null;
  }

  /**
   * Codex may report no `task_ended` for a stopped child: the parent can give the
   * same thread more work, so its aborted turn is the end of what a person asked
   * to stop. Only one a person asked to stop: a child's turn ending on its own
   * says nothing about the task.
   */
  onChildTurnAborted(childSessionId: string): OarTaskRow | null {
    for (const [taskId, task] of this.tasks) {
      if (task.isAgent && task.childSessionId === childSessionId && task.stopRequested && !task.ended) return this.end(taskId, task, "stopped");
    }
    return null;
  }
}
