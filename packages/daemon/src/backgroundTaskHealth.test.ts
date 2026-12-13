import assert from "node:assert/strict";
import {
  BACKGROUND_TASK_KEPT_RETRACE_MS,
  BACKGROUND_TASK_SILENT_MS,
  BACKGROUND_TASK_START_SLACK_MS,
  backgroundTaskForSubagentRow,
  openCallsAreEndedSubagents,
  presumedEndedSubagentCallId,
  readDescendantEvidence,
  shouldTraceKeptCandidate,
  silentBackgroundTasks,
  silentTaskVerdict,
} from "./backgroundTaskHealth";

const MIN = 60_000;

test("a task is silent once no event has named it for the threshold, the longest silence first", () => {
  const tasks = new Map([
    ["fresh", { startedAtMs: 0, lastEventAtMs: 50 * MIN }],
    ["quiet", { startedAtMs: 0, lastEventAtMs: 0 }],
    ["edge", { startedAtMs: 5 * MIN, lastEventAtMs: 10 * MIN }],
  ]);
  const now = 10 * MIN + BACKGROUND_TASK_SILENT_MS;
  assert.deepEqual(silentBackgroundTasks(tasks, now).map((entry) => [entry.taskId, entry.silentMs]), [
    ["quiet", now],
    ["edge", BACKGROUND_TASK_SILENT_MS],
  ]);
  assert.deepEqual(silentBackgroundTasks(tasks, now - 1).map((entry) => entry.taskId), ["quiet"], "an event at minute 10 keeps it alive until minute 70");
});

test("a silent task is removed only from a readable tree with no live process started since it did", () => {
  const task = { startedAtMs: 100 * MIN };
  const before = { pid: 2, pgid: 2, startedAtMs: 10 * MIN }; // an MCP server from the session's start
  const during = { pid: 3, pgid: 3, startedAtMs: 101 * MIN }; // the task's own build
  const justBefore = { pid: 4, pgid: 4, startedAtMs: task.startedAtMs - BACKGROUND_TASK_START_SLACK_MS }; // spawned just before `started` was read
  const unknownStart = { pid: 5, pgid: 5 }; // no /proc start time (ps)

  assert.deepEqual(silentTaskVerdict(task, { treeUnreadable: false, descendants: [] }), { remove: true, descendantsAlive: 0, treeUnreadable: false });
  assert.deepEqual(silentTaskVerdict(task, { treeUnreadable: false, descendants: [before] }), { remove: true, descendantsAlive: 0, treeUnreadable: false }, "only pre-start descendants");
  assert.deepEqual(silentTaskVerdict(task, { treeUnreadable: false, descendants: [before, during] }), { remove: false, descendantsAlive: 1, treeUnreadable: false });
  assert.equal(silentTaskVerdict(task, { treeUnreadable: false, descendants: [justBefore] }).remove, false, "within the start slack");
  assert.equal(silentTaskVerdict(task, { treeUnreadable: false, descendants: [unknownStart] }).remove, false, "an unknown start may be the task's");
  assert.deepEqual(silentTaskVerdict(task, { treeUnreadable: true }), { remove: false, descendantsAlive: null, treeUnreadable: true });
});

test("the tree read: no pid, a null answer, or a throw is unreadable", async () => {
  assert.deepEqual(await readDescendantEvidence(undefined, async () => []), { treeUnreadable: true });
  assert.deepEqual(await readDescendantEvidence(42, async () => null), { treeUnreadable: true });
  assert.deepEqual(await readDescendantEvidence(42, async () => { throw new Error("ps failed"); }), { treeUnreadable: true });
  assert.deepEqual(await readDescendantEvidence(42, async (pid) => [{ pid: pid + 1, pgid: 1 }]), { treeUnreadable: false, descendants: [{ pid: 43, pgid: 1 }] });
});

test("a kept candidate is traced at once, then at most once per hour", () => {
  assert.equal(shouldTraceKeptCandidate({}, 0), true);
  assert.equal(shouldTraceKeptCandidate({ presumedEndedTracedAtMs: 0 }, BACKGROUND_TASK_KEPT_RETRACE_MS - 1), false);
  assert.equal(shouldTraceKeptCandidate({ presumedEndedTracedAtMs: 0 }, BACKGROUND_TASK_KEPT_RETRACE_MS), true);
});

test("a sub-agent's row belongs to a task by its own id, else by its call when exactly one task has that call", () => {
  const tasks = new Map<string, { parentToolUseId?: string }>([
    ["task_a", { parentToolUseId: "toolu_a" }],
    ["thread_b", { parentToolUseId: "call_swarm" }],
    ["thread_c", { parentToolUseId: "call_swarm" }],
    ["task_d", {}],
  ]);
  assert.equal(backgroundTaskForSubagentRow(tasks, { parentToolUseId: "toolu_a" }), "task_a", "Claude's inner row: the call only");
  assert.equal(backgroundTaskForSubagentRow(tasks, { taskId: "thread_b", parentToolUseId: "call_swarm" }), "thread_b");
  assert.equal(backgroundTaskForSubagentRow(tasks, { parentToolUseId: "call_swarm" }), null, "two tasks share the call: no guess");
  assert.equal(backgroundTaskForSubagentRow(tasks, { taskId: "gone", parentToolUseId: "toolu_a" }), null, "a named task that is not here is not another one");
  assert.equal(backgroundTaskForSubagentRow(tasks, { parentToolUseId: "toolu_unknown" }), null);
  assert.equal(backgroundTaskForSubagentRow(tasks, {}), null);
});

test("#oar-raft:#67: remote mcp_task is excluded from silent-task candidates and never removed by local process-tree checks", () => {
  const tasks = new Map([
    ["local_silent", { startedAtMs: 0, lastEventAtMs: 0, taskKind: "command" }],
    ["remote_mcp", { startedAtMs: 0, lastEventAtMs: 0, taskKind: "mcp_task" }],
  ]);
  const now = 2 * BACKGROUND_TASK_SILENT_MS;
  assert.deepEqual(silentBackgroundTasks(tasks, now).map((entry) => entry.taskId), ["local_silent"]);
  assert.deepEqual(
    silentTaskVerdict({ startedAtMs: 0, taskKind: "mcp_task" }, { treeUnreadable: false, descendants: [] }),
    { remove: false, descendantsAlive: 0, treeUnreadable: false },
  );
  assert.deepEqual(
    silentTaskVerdict({ startedAtMs: 0, taskKind: "mcp_task" }, { treeUnreadable: true }),
    { remove: false, descendantsAlive: null, treeUnreadable: true },
  );
});

test("#183: only an agent task removed with no live descendant names its open call as ended", () => {
  const removed = { remove: true, descendantsAlive: 0, treeUnreadable: false };
  assert.equal(presumedEndedSubagentCallId({ taskKind: "agent", parentToolUseId: "toolu_1" }, removed), "toolu_1");
  assert.equal(presumedEndedSubagentCallId({ taskKind: "command", parentToolUseId: "toolu_1" }, removed), null, "a command task");
  assert.equal(presumedEndedSubagentCallId({ parentToolUseId: "toolu_1" }, removed), null, "an unknown kind");
  assert.equal(presumedEndedSubagentCallId({ taskKind: "agent" }, removed), null, "no call id");
  assert.equal(presumedEndedSubagentCallId({ taskKind: "agent", parentToolUseId: "toolu_1" }, { remove: false, descendantsAlive: 1, treeUnreadable: false }), null, "kept");
  assert.equal(presumedEndedSubagentCallId({ taskKind: "agent", parentToolUseId: "toolu_1" }, { remove: false, descendantsAlive: null, treeUnreadable: true }), null, "unreadable");
});

test("#183: the open calls hold no live work only when every one is an ended sub-agent call, one to one", () => {
  const ended = new Set(["toolu_1", "toolu_2"]);
  assert.equal(openCallsAreEndedSubagents({ outstandingToolUses: 1, openToolCallIds: ["toolu_1"] }, ended), true);
  assert.equal(openCallsAreEndedSubagents({ outstandingToolUses: 2, openToolCallIds: ["toolu_1", "toolu_2"] }, ended), true);
  assert.equal(openCallsAreEndedSubagents({ outstandingToolUses: 2, openToolCallIds: ["toolu_1", "call-bash"] }, ended), false, "a Bash call beside it");
  assert.equal(openCallsAreEndedSubagents({ outstandingToolUses: 2, openToolCallIds: ["toolu_1"] }, ended), false, "a call with no id");
  assert.equal(openCallsAreEndedSubagents({ outstandingToolUses: 0, openToolCallIds: [] }, ended), false, "no open call");
});
