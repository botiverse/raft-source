import assert from "node:assert/strict";
import { test } from "vitest";
import { OarTaskRows } from "./oarTaskActivity";
import { BACKGROUND_TASK_SILENT_MS } from "../backgroundTaskHealth";

test("Codex: a stopped child's aborted turn ends its row, and only a stopped one's; more work reopens it", () => {
  const rows = new OarTaskRows();
  rows.onTaskEvent({ kind: "task_started", taskId: "t1", taskType: "agent", childSessionId: "child-1", toolCallId: "call-1", nativeType: "subAgent" });
  assert.equal(rows.onChildTurnAborted("child-1"), null, "no one asked: the parent may have aborted it, and the thread lives on");
  assert.equal(rows.isRunning("t1"), true);
  rows.noteStopRequested("t1", true);
  assert.equal(rows.onChildTurnAborted("another-child"), null);
  rows.noteStopRequested("t1", false);
  assert.equal(rows.onChildTurnAborted("child-1"), null, "a refused stop leaves nothing behind");
  rows.noteStopRequested("t1", true);
  assert.deepEqual(rows.onChildTurnAborted("child-1"), {
    detail: "Subagent stopped",
    subagent: { taskId: "t1", phase: "notification", parentToolUseId: "call-1", outcome: "stopped" },
  });
  assert.equal(rows.isRunning("t1"), false);
  assert.equal(rows.onTaskEvent({ kind: "task_ended", taskId: "t1", status: "stopped" }), null, "a late end doesn't repeat the row");
  assert.equal(rows.onTaskEvent({ kind: "task_updated", taskId: "t1", status: "completed" }), null);
  assert.equal(rows.onTaskEvent({ kind: "task_updated", taskId: "t1", status: "running" })?.subagent.phase, "progress");
  assert.equal(rows.isRunning("t1"), true);
  assert.equal(rows.onChildTurnAborted("child-1"), null, "the earlier stop doesn't carry over");
});

test("a role is shown only where the runtime names one", () => {
  const rows = new OarTaskRows();
  assert.equal(rows.onTaskEvent({ kind: "task_started", taskId: "q", taskType: "agent", nativeType: "local_agent" })?.subagent.subagentType, undefined);
  assert.deepEqual(rows.onTaskEvent({ kind: "task_started", taskId: "g", taskType: "agent", nativeType: "explorer" }), {
    detail: "Subagent started (explorer)",
    subagent: { taskId: "g", phase: "started", subagentType: "explorer" },
  });
  assert.equal(rows.onTaskEvent({ kind: "task_ended", taskId: "g", status: "failed" })?.detail, "Subagent failed (explorer)");
});

test("updates and ends of tasks it has no row for make none", () => {
  const rows = new OarTaskRows();
  assert.equal(rows.onTaskEvent({ kind: "task_started", taskId: "s", taskType: "shell" }), null);
  assert.equal(rows.onTaskEvent({ kind: "task_updated", taskId: "s" }), null);
  assert.equal(rows.onTaskEvent({ kind: "task_ended", taskId: "s", status: "completed" }), null);
  assert.equal(rows.isRunning("s"), false);
});

test("running tasks (sub-agents and non-agent background tasks) are counted until they end, and one silent past the bound is presumed ended", () => {
  let nowMs = 0;
  const rows = new OarTaskRows(() => nowMs);
  rows.onTaskEvent({ kind: "task_started", taskId: "a", taskType: "agent" });
  rows.onTaskEvent({ kind: "task_started", taskId: "b", taskType: "agent" });
  assert.equal(rows.onTaskEvent({ kind: "task_started", taskId: "s", taskType: "shell" }), null, "non-agent tasks emit no Sub-agents row");
  assert.equal(rows.isRunning("s"), false, "Stop only targets sub-agents");
  assert.equal(rows.runningCount(1000), 3, "both sub-agents and non-agent background tasks hold idle (#proj-runtime:#87)");
  assert.equal(rows.runningSubagentCount(1000), 2, "runningSubagentCount counts only agent tasks");
  rows.onTaskEvent({ kind: "task_ended", taskId: "a", status: "completed" });
  assert.equal(rows.runningCount(1000), 2);
  assert.equal(rows.runningSubagentCount(1000), 1);
  assert.equal(rows.onTaskEvent({ kind: "task_ended", taskId: "s", status: "completed" }), null);
  assert.equal(rows.runningCount(1000), 1);
  assert.equal(rows.runningSubagentCount(1000), 1);
  nowMs = 999;
  rows.onTaskEvent({ kind: "task_updated", taskId: "b", status: "running" });
  nowMs = 1500;
  assert.equal(rows.runningCount(1000), 1, "an event restarts the silence");
  nowMs = 2000;
  assert.equal(rows.runningCount(1000), 0, "silent for the bound: its end was lost");
});

test("#oar-raft:#67: remote MCP tasks (taskType tool) stay counted in runningCount past silence until task_ended", () => {
  let nowMs = 0;
  const rows = new OarTaskRows(() => nowMs);
  assert.equal(rows.onTaskEvent({ kind: "task_started", taskId: "mcp-1", taskType: "tool", nativeType: "mcp_task" }), null, "non-agent task emits no Sub-agents row");
  rows.onTaskEvent({ kind: "task_started", taskId: "sh-1", taskType: "shell" });
  assert.equal(rows.runningCount(), 2);
  assert.equal(rows.runningSubagentCount(), 0);

  nowMs = 3 * BACKGROUND_TASK_SILENT_MS;
  assert.equal(rows.runningCount(), 1, "local shell expired after silence, remote MCP task still holds idle/recycle");

  assert.equal(rows.onTaskEvent({ kind: "task_ended", taskId: "mcp-1", status: "completed" }), null);
  assert.equal(rows.runningCount(), 0, "clears once terminal task_ended arrives");
});

test("#oar-raft:#18: a child session's steps belong to the running sub-agent it names, by task id or child session", () => {
  let now = 0;
  const rows = new OarTaskRows(() => now);
  rows.onTaskEvent({ kind: "task_started", taskId: "thread-1", taskType: "agent", toolCallId: "spawn-1" });
  rows.onTaskEvent({ kind: "task_started", taskId: "t2", taskType: "agent", childSessionId: "child-2", nativeType: "explorer" });
  assert.deepEqual(rows.childStepLineage({ sessionId: "thread-1", agentPath: [] }), { taskId: "thread-1", parentToolUseId: "spawn-1" });
  assert.deepEqual(rows.childStepLineage({ sessionId: "child-2", agentPath: [] }), { taskId: "t2", subagentType: "explorer" });
  assert.equal(rows.childStepLineage({ sessionId: "unknown", agentPath: [] }), null);
  // A step is word from it: a sub-agent at work is never read as silent.
  now = BACKGROUND_TASK_SILENT_MS - 1;
  rows.childStepLineage({ sessionId: "thread-1", agentPath: [] });
  now = BACKGROUND_TASK_SILENT_MS + 10;
  assert.equal(rows.runningCount(), 1, "only t2 went silent");
  rows.onTaskEvent({ kind: "task_ended", taskId: "thread-1", status: "completed" });
  assert.equal(rows.childStepLineage({ sessionId: "thread-1", agentPath: [] }), null, "an ended one has no steps");
});

test("#oar-raft:#18: an attributed child's steps belong to the task its agentPath's leaf spawned, from the same caller", () => {
  const rows = new OarTaskRows();
  // Claude: the native task id differs from the spawning Agent call's tool_use id.
  rows.onTaskEvent({ kind: "task_started", taskId: "native-1", taskType: "agent", toolCallId: "toolu_A", nativeType: "Explore", agentPath: [] });
  // A nested sub-agent its child started, with a call id that repeats at another level.
  rows.onTaskEvent({ kind: "task_started", taskId: "native-2", taskType: "agent", toolCallId: "toolu_B", agentPath: ["toolu_A"] });
  rows.onTaskEvent({ kind: "task_started", taskId: "native-3", taskType: "agent", agentPath: [] });
  assert.deepEqual(rows.childStepLineage({ sessionId: "root", agentPath: ["toolu_A"] }), { taskId: "native-1", parentToolUseId: "toolu_A", subagentType: "Explore" });
  assert.deepEqual(rows.childStepLineage({ sessionId: "root", agentPath: ["toolu_A", "toolu_B"] }), { taskId: "native-2", parentToolUseId: "toolu_B" });
  assert.equal(rows.childStepLineage({ sessionId: "root", agentPath: ["toolu_B"] }), null, "toolu_B was started by the child, not the root");
  assert.equal(rows.childStepLineage({ sessionId: "root", agentPath: ["native-3"] }), null, "a task without a call id gets no steps; no guessing by task id");
});

test("#proj-runtime:#58: an ended sub-agent whose child calls a tool again is found to reopen; a running one is not", () => {
  const rows = new OarTaskRows();
  rows.onTaskEvent({ kind: "task_started", taskId: "thread-1", taskType: "agent", toolCallId: "spawn-1" });
  assert.equal(rows.endedTaskAtWork({ sessionId: "thread-1", agentPath: [] }), null, "still running: nothing to reopen");
  rows.onTaskEvent({ kind: "task_ended", taskId: "thread-1", status: "completed" });
  assert.equal(rows.endedTaskAtWork({ sessionId: "thread-1", agentPath: [] }), "thread-1");
  assert.equal(rows.onTaskEvent({ kind: "task_updated", taskId: "thread-1", status: "running" })?.subagent.phase, "progress");
  assert.equal(rows.isRunning("thread-1"), true);
  // A stopped one stays stopped: a late call of its child doesn't revive it.
  rows.onTaskEvent({ kind: "task_ended", taskId: "thread-1", status: "stopped" });
  assert.equal(rows.endedTaskAtWork({ sessionId: "thread-1", agentPath: [] }), null);
});

test("#oar-raft:#61: child model events attach to nested child-session and agentPath subagents, dedup, buffer pre-start, and never reopen ended tasks", () => {
  const rows = new OarTaskRows();

  // 1. Pre-start child-session model (e.g. DSH seq=0 descriptor arriving before subagent/start) is applied on task_started.
  assert.equal(rows.onChildModel({ sessionId: "dsh-child-1", agentPath: [], model: " deepseek-official/deepseek-flash " }), null);
  assert.deepEqual(
    rows.onTaskEvent({ kind: "task_started", taskId: "run-1", taskType: "agent", childSessionId: "dsh-child-1", nativeType: "spawn" }),
    {
      detail: "Subagent started (spawn)",
      subagent: { taskId: "run-1", phase: "started", subagentType: "spawn", model: "deepseek-official/deepseek-flash" },
    },
  );
  // Duplicate model report emits no extra row.
  assert.equal(rows.onChildModel({ sessionId: "dsh-child-1", agentPath: [], model: "deepseek-official/deepseek-flash" }), null);
  // Model switch on a running subagent emits one progress row with the new model.
  assert.deepEqual(
    rows.onChildModel({ sessionId: "dsh-child-1", agentPath: [], model: "deepseek-official/deepseek-reasoner" }),
    {
      detail: "Subagent working (spawn)",
      subagent: { taskId: "run-1", phase: "progress", subagentType: "spawn", model: "deepseek-official/deepseek-reasoner" },
    },
  );
  // Child step lineage carries the latest model.
  assert.deepEqual(rows.childStepLineage({ sessionId: "dsh-child-1", agentPath: [] }), {
    taskId: "run-1",
    subagentType: "spawn",
    model: "deepseek-official/deepseek-reasoner",
  });

  // 2. Same-session agentPath subagent matching toolCallId (Claude / Kimi KAP).
  rows.onTaskEvent({ kind: "task_started", taskId: "claude-t1", taskType: "agent", toolCallId: "toolu_sub_1", nativeType: "Explore", agentPath: [] });
  assert.deepEqual(
    rows.onChildModel({ sessionId: "root", agentPath: ["toolu_sub_1"], model: "claude-haiku-4-5-20251001" }),
    {
      detail: "Subagent working (Explore)",
      subagent: { taskId: "claude-t1", phase: "progress", parentToolUseId: "toolu_sub_1", subagentType: "Explore", model: "claude-haiku-4-5-20251001" },
    },
  );

  // 3. Same-session agentPath fallback to taskId when toolCallId is absent.
  rows.onTaskEvent({ kind: "task_started", taskId: "kimi-sub-1", taskType: "agent", agentPath: [] });
  assert.deepEqual(
    rows.onChildModel({ sessionId: "root", agentPath: ["kimi-sub-1"], model: "kimi-k2" }),
    {
      detail: "Subagent working",
      subagent: { taskId: "kimi-sub-1", phase: "progress", model: "kimi-k2" },
    },
  );

  // 4. Late model event after task_ended does NOT reopen the ended task.
  rows.onTaskEvent({ kind: "task_ended", taskId: "run-1", status: "completed" });
  assert.equal(rows.onChildModel({ sessionId: "dsh-child-1", agentPath: [], model: "deepseek-official/deepseek-v4" }), null);
  assert.equal(rows.isRunning("run-1"), false);

  // 5. task_started.model (Grok subagent_spawned / Codex subAgentActivity): shown immediately, deduped on matching child model, updated on change.
  assert.deepEqual(
    rows.onTaskEvent({ kind: "task_started", taskId: "grok-sub-1", taskType: "agent", childSessionId: "grok-child-1", nativeType: "explorer", model: "grok-4-fast" }),
    {
      detail: "Subagent started (explorer)",
      subagent: { taskId: "grok-sub-1", phase: "started", subagentType: "explorer", model: "grok-4-fast" },
    },
  );
  assert.equal(rows.onChildModel({ sessionId: "grok-child-1", agentPath: [], model: "grok-4-fast" }), null, "dedupes against task_started.model");
  assert.deepEqual(
    rows.onChildModel({ sessionId: "grok-child-1", agentPath: [], model: "grok-4" }),
    {
      detail: "Subagent working (explorer)",
      subagent: { taskId: "grok-sub-1", phase: "progress", subagentType: "explorer", model: "grok-4" },
    },
  );
});

test("#proj-runtime:#156: with reopenOnTaskUpdated=false (Codex), late task_updated never reopens ended tasks; child turn_active does", () => {
  let nowMs = 0;
  const rows = new OarTaskRows(() => nowMs, { reopenOnTaskUpdated: false });
  rows.onTaskEvent({ kind: "task_started", taskId: "child-1", taskType: "agent", childSessionId: "child-1", toolCallId: "call-1", nativeType: "subAgent" });
  // Initial turn_active on an already-running child only refreshes liveness; no duplicate progress row.
  nowMs = 500;
  assert.equal(rows.onChildTurnActive("child-1"), null);
  nowMs = 1_200;
  assert.equal(rows.runningCount(1_000), 1, "turn_active refreshed liveness past the initial 1000ms window");
  assert.equal(rows.onTaskEvent({ kind: "task_updated", taskId: "child-1", status: "running" })?.subagent.phase, "progress");
  assert.equal(rows.runningCount(1_000), 1);

  // cs96: task ends stopped, then two queue-only send_message interacted events arrive as task_updated(running).
  rows.onTaskEvent({ kind: "task_ended", taskId: "child-1", status: "stopped" });
  assert.equal(rows.runningCount(), 0);
  assert.equal(rows.onTaskEvent({ kind: "task_updated", taskId: "child-1", status: "running" }), null);
  assert.equal(rows.onTaskEvent({ kind: "task_updated", taskId: "child-1", status: "running" }), null);
  assert.equal(rows.isRunning("child-1"), false);
  assert.equal(rows.runningCount(), 0);
  assert.equal(rows.endedTaskAtWork({ sessionId: "child-1", agentPath: [] }), null, "stopped child does not reopen on tool call");

  // Genuine followup_task: child thread starts a new turn -> turn_active reopens even after stopped.
  assert.deepEqual(rows.onChildTurnActive("child-1"), {
    detail: "Subagent working",
    subagent: { taskId: "child-1", phase: "progress", parentToolUseId: "call-1" },
  });
  assert.equal(rows.isRunning("child-1"), true);
  assert.equal(rows.runningCount(), 1);

  // After completing, queue-only task_updated(running) also does not reopen it; forceReopen still can.
  rows.onTaskEvent({ kind: "task_ended", taskId: "child-1", status: "completed" });
  assert.equal(rows.onTaskEvent({ kind: "task_updated", taskId: "child-1", status: "running" }), null);
  assert.equal(rows.runningCount(), 0);
  assert.equal(rows.endedTaskAtWork({ sessionId: "child-1", agentPath: [] }), "child-1", "stopped flag was cleared on reopen");
  assert.equal(rows.onTaskEvent({ kind: "task_updated", taskId: "child-1", status: "running" }, { forceReopen: true })?.subagent.phase, "progress");
  assert.equal(rows.runningCount(), 1);
});
