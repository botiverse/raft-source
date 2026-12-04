// A hand-off to a person (#wg-task-v2:#35): the assign receipt adds one
// conditional line and the reply step (the reason is not said back, xxchan
// #wg-task-v2:dbcda87e). Pins the CLI and tool forms and that anything short
// of a usable `handoff` adds nothing.
import assert from "node:assert/strict";

import { formatHint, RAFT_HINTS } from "../agentOps/hint";
import { TASK_HANDOFF_TO_PERSON_NOTE } from "../taskAssignReason";
import { formatAgentTaskHandoff } from "./tasks";

const handoff = { note: TASK_HANDOFF_TO_PERSON_NOTE, next: RAFT_HINTS.taskReply("#proj:#51") };

test("CLI form: the conditional line, then the reply command", () => {
  assert.equal(formatAgentTaskHandoff(handoff, "cli"), `${TASK_HANDOFF_TO_PERSON_NOTE}:\nraft task reply "#proj:#51"`);
});

test("tool form: the conditional line, then the tasks_reply operation", () => {
  assert.equal(formatAgentTaskHandoff(handoff, "tool"), `${TASK_HANDOFF_TO_PERSON_NOTE}:\n${formatHint(RAFT_HINTS.taskReply("#proj:#51"), "tool")}`);
  assert.match(formatAgentTaskHandoff(handoff, "tool") ?? "", /tasks_reply/);
});

test("no usable handoff adds nothing (agent assignee, yourself, a clear, an older Server)", () => {
  assert.equal(formatAgentTaskHandoff(undefined, "cli"), null);
  assert.equal(formatAgentTaskHandoff(null, "cli"), null);
  assert.equal(formatAgentTaskHandoff({ note: " " }, "cli"), null);
  assert.equal(formatAgentTaskHandoff({}, "cli"), null);
});

test("a malformed next still gives the line, without a command", () => {
  assert.equal(formatAgentTaskHandoff({ note: TASK_HANDOFF_TO_PERSON_NOTE, next: { cli: [] } }, "cli"), `${TASK_HANDOFF_TO_PERSON_NOTE}.`);
});
