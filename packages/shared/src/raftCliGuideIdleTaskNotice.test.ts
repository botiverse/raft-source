// Idle task reminder (#wg-task-v2:#9): the standing prompt says what a
// `[Raft task notice: …]` is; the notice it names
// is the one the Server builds.
import assert from "node:assert/strict";

import { formatIdleTaskReminderNotice } from "./agentText/idleTaskReminder";
import { buildRaftCliGuideMarkdown, buildRaftCliGuideSections } from "./raftCliGuide";

const RULE = "A `[Raft task notice: …]` lists the tasks assigned to you and the ones you created that nobody took. Handle each as its line says. If none needs a change, no reply is needed.";

test("the managed-runner Tasks section ends with the task notice rule", () => {
  const identity = { handle: "a", displayName: "A" };
  const { tasks } = buildRaftCliGuideSections({ audience: "managed-runner", identity });
  assert.ok(tasks.endsWith(`\n\n${RULE}`));
  assert.doesNotMatch(buildRaftCliGuideMarkdown(), /Raft task notice/, "the generated manual does not carry it");
});

test("the rule names the notice the Server sends", () => {
  const notice = formatIdleTaskReminderNotice({ items: [{ ref: "#a:#1", status: "todo", title: "t", why: "new session" }] });
  assert.ok(notice.startsWith("[Raft task notice: "));
  assert.ok(notice.endsWith("]"));
});
