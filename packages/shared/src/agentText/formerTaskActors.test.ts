// A task's creator, its assignee, a history event's actor, who handed a task
// over and an attachment comment's author, when the Server marks the name as
// not a live account's own: every writer prints the fixed word (`former
// agent` / `former member`) where `@name` would stand, in both writings. An
// unmarked name, and a mark that is not `true`, prints exactly as before (what
// an older Server's answer and an older CLI read).
import assert from "node:assert/strict";

import { formatAgentInboxItemRow, type AgentInboxItemRow } from "../agentInboxItemRow";
import { formatAgentAttachmentComments, type AgentAttachmentCommentRow } from "./attachments";
import { claimConflictFormerHolder, formatAgentClaimResults, formatAgentMyTaskList, formatAgentTaskHistory, formatAgentTaskList, formatAgentTaskView, type AgentClaimConflict, type AgentTaskHistoryData, type AgentTaskLike, type AgentTaskViewData } from "./tasks";

const TASK: AgentTaskLike = {
  taskNumber: 7, status: "in_progress", title: "Fix login", taskRef: "#eng:#7", channelRef: "#eng",
  claimedById: "a-1", claimedByType: "agent", claimedByName: "atlas",
  createdByType: "user", createdByName: "Bob B", createdByHandle: "bob", createdByMembershipStatus: "removed",
  createdAt: "2026-11-27T11:39:29.000Z",
};
const MARKED: AgentTaskLike = { ...TASK, claimedByNoCurrentHandle: true, createdByNoCurrentHandle: true };
const view = (task: AgentTaskLike): AgentTaskViewData => ({ taskRef: "#eng:#7", task, following: false, conversation: { exists: false, replyCount: 0 }, sourceMessage: null, recentMessages: [], hasOlder: false });
const BOTH = [false, true] as const;

test("the board, --mine and the view name a marked assignee and creator by the fixed word, in both writings; no name of theirs is printed", () => {
  for (const frames of BOTH) {
    const board = formatAgentTaskList("#eng", { tasks: [MARKED] }, undefined, frames);
    assert.ok(board.includes("#eng:#7 [in_progress] → former agent (by former member)"), board);
    const mine = formatAgentMyTaskList({ tasks: [MARKED] }, undefined, frames);
    assert.ok(mine.includes("- #eng:#7 [in_progress] by=<former member>"), mine);
    const shown = formatAgentTaskView(view(MARKED), "cli", frames);
    assert.ok(shown.includes("\nAssignee: former agent\nCreated by: former member at 2026-11-27 11:39:29Z\n"), shown);
    for (const text of [board, mine, shown]) {
      for (const name of ["atlas", "bob", "Bob B", "departed"]) assert.equal(text.includes(name), false, `${name}: ${text}`);
    }
  }
  // The word follows the kind of account: a person who held it, an agent that created it.
  const swapped: AgentTaskLike = { ...MARKED, claimedByType: "user", createdByType: "agent" };
  for (const frames of BOTH) assert.ok(formatAgentTaskList("#eng", { tasks: [swapped] }, undefined, frames).includes("→ former member (by former agent)"));
});

test("an unmarked task, and a mark that is not `true`, prints as before in both writings", () => {
  for (const frames of BOTH) {
    for (const task of [TASK, { ...TASK, claimedByNoCurrentHandle: false, createdByNoCurrentHandle: false }, { ...TASK, claimedByNoCurrentHandle: "true", createdByNoCurrentHandle: 1 } as unknown as AgentTaskLike]) {
      assert.ok(formatAgentTaskList("#eng", { tasks: [task] }, undefined, frames).includes("#eng:#7 [in_progress] → @atlas (by @bob [departed])"));
      assert.ok(formatAgentMyTaskList({ tasks: [task] }, undefined, frames).includes("- #eng:#7 [in_progress] by=@bob creator=departed"));
      assert.ok(formatAgentTaskView(view(task), "cli", frames).includes("\nAssignee: @atlas\nCreated by: @bob [departed] at 2026-11-27 11:39:29Z\n"));
    }
  }
});

test("task history names a marked actor by the fixed word alone, in both writings; Raft's own event and an unmarked actor are as before", () => {
  const event = (seq: number, fields: Partial<AgentTaskHistoryData["events"][number]>): AgentTaskHistoryData["events"][number] =>
    ({ seq, eventType: "status_changed", actorType: "agent", actorName: "atlas", payload: {}, createdAt: "2026-11-27T11:39:29.000Z", ...fields });
  const data: AgentTaskHistoryData = {
    task: { taskNumber: 7, title: "Fix login", description: null, revision: 3 },
    events: [
      event(1, { actorNoCurrentHandle: true }),
      event(2, { actorType: "user", actorName: "bob", actorNoCurrentHandle: true }),
      event(3, {}),
      event(4, { actorType: "system", actorName: null, actorNoCurrentHandle: true }),
      event(5, { actorName: null }),
    ],
  };
  for (const frames of BOTH) {
    const actors = formatAgentTaskHistory(data, frames).split("\n").flatMap((line) => /^seq=\d+ .* actor=(.*) type=/.exec(line)?.[1] ?? []);
    // Neither writing prints angle brackets (they read as a placeholder to fill in), and `unknown` for an actor with no name.
    assert.deepEqual(actors, ["former agent", "former member", "@atlas", "@system", "unknown"], String(frames));
  }
});

test("a task the agent holds: `by former agent` / `by former member` for a marked assigner; the frames writing names no one for it", () => {
  const NOW = Date.parse("2026-11-27T12:00:00.000Z");
  const row = (assignedBy: NonNullable<AgentInboxItemRow["waiting"]>["assignedBy"]): AgentInboxItemRow => ({
    target: "#eng:#7", kind: "conversation", conversationKind: "task", title: "Fix login", unread: 1, mentions: 0, notDelivered: 0,
    latestSender: null, latestAt: null, preview: null, previewTruncated: false, firstUnreadAt: null, preLaunch: false,
    waiting: { since: "2026-11-27T10:00:00.000Z", via: "assign", assignedBy, reason: null },
  });
  const first = (assignedBy: Parameters<typeof row>[0], frames: boolean) => formatAgentInboxItemRow(row(assignedBy), { nowMs: NOW, inboxRead: true, frames })[0]!;
  const agent = { type: "agent" as const, id: "a-1", name: "atlas" };
  const person = { type: "user" as const, id: "u-1", name: "bob" };
  assert.ok(first({ ...agent, no_current_handle: true }, false).includes("assigned to you 2h ago by former agent ·"), first({ ...agent, no_current_handle: true }, false));
  assert.ok(first({ ...person, no_current_handle: true }, false).includes("assigned to you 2h ago by former member ·"));
  assert.ok(first(agent, false).includes("assigned to you 2h ago by @atlas (agent) ·"));
  assert.ok(first(person, false).includes("assigned to you 2h ago by @bob ·"));
  for (const marked of [{ ...agent, no_current_handle: true as const }, { ...person, no_current_handle: true as const }]) {
    const framed = first(marked, true);
    assert.ok(framed.includes("assigned to you 2h ago ·"), framed);
    assert.equal(framed.includes(marked.name), false, framed);
  }
});

test("an attachment comment by a marked author reads the fixed word, never @name; an unmarked one as before", () => {
  const comment = (fields: Partial<AgentAttachmentCommentRow>): AgentAttachmentCommentRow =>
    ({ id: "bbbb2222-0000-0000-0000-000000000000", senderType: "user", senderName: "richard", content: "looks good", createdAt: "2026-08-31T08:00:00.000Z", reactions: [], anchor: null, ...fields });
  const line = (fields: Partial<AgentAttachmentCommentRow>) => formatAgentAttachmentComments("aaaa1111-0000-0000-0000-000000000000", [comment(fields)], null).split("\n")[1];
  assert.equal(line({}), "[msg=bbbb2222 time=2026-08-31T08:00:00.000Z type=user] @richard: looks good");
  assert.equal(line({ senderNoCurrentHandle: false }), "[msg=bbbb2222 time=2026-08-31T08:00:00.000Z type=user] @richard: looks good");
  assert.equal(line({ senderNoCurrentHandle: true }), "[msg=bbbb2222 time=2026-08-31T08:00:00.000Z type=user] former member: looks good");
  assert.equal(line({ senderType: "agent", senderName: "atlas", senderNoCurrentHandle: true }), "[msg=bbbb2222 time=2026-08-31T08:00:00.000Z type=agent] former agent: looks good");
});

test("a refused claim names a marked holder by the fixed word in both writings; an unmarked holder, and a mark that is not `true`, as before", () => {
  const conflict = (currentAssignee: AgentClaimConflict["currentAssignee"]): AgentClaimConflict => ({
    kind: "claim_conflict", conflictScope: "implementation_execution", blockedActions: ["start_conflicting_execution"], unblockedActionExamples: ["review"],
    currentAssignee, taskStatus: "in_progress", claimedAt: null, observedAt: "2026-11-27T11:39:29.000Z",
  });
  const text = (currentAssignee: AgentClaimConflict["currentAssignee"], frames: boolean) =>
    formatAgentClaimResults("#eng", { results: [{ taskNumber: 7, success: false, reason: "already assigned", conflict: conflict(currentAssignee) }] }, "cli", frames);
  for (const frames of BOTH) {
    for (const [type, word] of [["agent", "former agent"], ["user", "former member"]] as const) {
      const marked = text({ type, name: "atlas", no_current_handle: true }, frames);
      assert.ok(marked.includes(`#7: Claim failed — ${word} currently holds the implementation lock`), marked);
      assert.equal(marked.includes("atlas"), false, marked);
    }
    // The two writings print the same line for a marked holder, and for an unmarked one.
    assert.equal(text({ type: "agent", name: "atlas" }, frames), text({ type: "agent", name: "atlas", no_current_handle: "true" }, frames));
    assert.ok(text({ type: "agent", name: "atlas" }, frames).includes("@atlas currently holds"));
  }
  assert.equal(text({ type: "agent", name: "atlas", no_current_handle: true }, true), text({ type: "agent", name: "atlas", no_current_handle: true }, false));
  assert.equal(claimConflictFormerHolder(conflict({ type: "user", name: "bob", no_current_handle: true })), "former member");
  assert.equal(claimConflictFormerHolder(conflict({ type: "user", name: "bob" })), null);
  assert.equal(claimConflictFormerHolder(null), null);
});
