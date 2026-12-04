import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { TASK_ASSIGNMENT_NOTICE_KIND } from "@botiverse/raft-shared";

import { buildSystemMessageRenderStates } from "../src/components/message/systemMessageGrouping";
import { readTaskHandoffNotice, taskHandoffTimeline } from "../src/components/task/taskHandoffNotice";
import { mergedMessages } from "../src/i18n/messages";
import type { Message } from "../src/store/messageStore";

const enIntl = createIntl({ locale: "en", defaultLocale: "en", messages: mergedMessages("en") });

const OTTER = { type: "agent" as const, id: "agent-otter", name: "otter", displayName: "Otter" };
const XX = { type: "user" as const, id: "user-xx", name: "xxchan", displayName: "xxchan" };
const BOB = { type: "user" as const, id: "user-bob", name: "bob", displayName: "Bob" };

let nextId = 0;

function assignment(
  actor: typeof OTTER | typeof XX | typeof BOB,
  assignee: typeof OTTER | typeof XX | typeof BOB | null,
  reason?: string,
  createdAt = "2026-11-10T08:00:00.000Z",
): Message {
  return {
    id: `system-${nextId += 1}`,
    channelId: "task-conversation",
    senderType: "user",
    senderId: "system",
    messageType: "system",
    content: `📌 ${actor.displayName} assigned #51 "Ship it"${assignee ? ` to @${assignee.name}` : ""}${reason ? `: ${reason}` : ""}`,
    createdAt,
    actionMetadata: { kind: TASK_ASSIGNMENT_NOTICE_KIND, taskNumber: 51, actor, assignee, ...(reason ? { reason } : {}) },
  };
}

function statusLine(): Message {
  return {
    id: `system-${nextId += 1}`,
    channelId: "task-conversation",
    senderType: "user",
    senderId: "system",
    messageType: "system",
    content: '🔄 Otter moved #51 "Ship it" to In Progress',
    createdAt: "2026-11-10T08:00:00.000Z",
  };
}

test("a hand-off to someone else, with or without a reason, reads as a hand-off card", () => {
  assert.equal(readTaskHandoffNotice(assignment(OTTER, XX, "Your call: Friday or Monday?"))?.reason, "Your call: Friday or Monday?");
  const withoutReason = readTaskHandoffNotice(assignment(OTTER, XX));
  assert.deepEqual(withoutReason?.assignee, XX, "no reason: still a hand-off");
  assert.equal(withoutReason?.reason, undefined);
  assert.equal(readTaskHandoffNotice(assignment(OTTER, OTTER)), null, "taking it yourself");
  assert.equal(readTaskHandoffNotice(assignment(OTTER, OTTER, "Mine now")), null, "taking it yourself, with a reason");
  assert.equal(readTaskHandoffNotice(assignment(OTTER, null)), null, "clearing the assignee");
  assert.equal(readTaskHandoffNotice(statusLine()), null);
});

test("a hand-off card is never folded into a run of system lines", () => {
  const states = buildSystemMessageRenderStates(
    [statusLine(), assignment(OTTER, XX, "Your call"), statusLine()],
    enIntl.formatMessage,
  );
  assert.deepEqual(states, [null, null, null]);
  const withoutReason = buildSystemMessageRenderStates(
    [statusLine(), assignment(OTTER, XX), statusLine()],
    enIntl.formatMessage,
  );
  assert.deepEqual(withoutReason, [null, null, null], "nor is one without a reason");
});

// Jasper's v3: a hand-off that returns the task to whoever handed it to the actor reads "Assigned back to".
test("a hand-off goes back when the latest line giving the task to its actor was made by its new assignee", () => {
  const first = assignment(XX, OTTER, "Can you draft it?");
  const back = assignment(OTTER, XX, "Draft is up");
  const timeline = taskHandoffTimeline([first, statusLine(), back]);
  assert.equal(timeline.get(first.id)?.back, false, "nobody gave Otter the task before");
  assert.equal(timeline.get(back.id)?.back, true, "back to xxchan, who gave it to Otter");

  const onward = assignment(OTTER, BOB, "Bob reviews");
  assert.equal(taskHandoffTimeline([first, onward]).get(onward.id)?.back, false, "on to someone new");

  // Otter later took it themselves: the latest line giving it to Otter is Otter's own.
  const took = assignment(OTTER, OTTER);
  const afterTake = assignment(OTTER, XX, "Done");
  assert.equal(taskHandoffTimeline([first, took, afterTake]).get(afterTake.id)?.back, false, "Otter took it, nobody handed it over");
});

test("who held the task before a hand-off: the line's previousAssignee, else the latest earlier assignment line", () => {
  const first = assignment(OTTER, XX, "Your call");
  const reassigned = assignment(OTTER, BOB, "Bob instead");
  // Older lines carry no previousAssignee: xxchan held it, from the line before.
  const timeline = taskHandoffTimeline([first, reassigned]);
  assert.equal(timeline.get(first.id)?.previous, null, "nobody held it before the first line here");
  assert.deepEqual(timeline.get(reassigned.id)?.previous, XX);

  // A line that records nobody held it is not read from the line before (a release left no holder).
  const none = assignment(OTTER, BOB, "Bob instead");
  none.actionMetadata = { ...(none.actionMetadata as { kind: string }), previousAssignee: null };
  assert.equal(taskHandoffTimeline([first, none]).get(none.id)?.previous, null);
  const released: Message = { ...assignment(XX, null), actionMetadata: { kind: TASK_ASSIGNMENT_NOTICE_KIND, taskNumber: 51, actor: XX, assignee: null, previousAssignee: XX } };
  const again = assignment(OTTER, XX, "Back to you");
  const afterRelease = taskHandoffTimeline([first, released, again]);
  assert.equal(afterRelease.get(again.id)?.previous, null, "released: nobody held it");

  const recorded = assignment(OTTER, BOB, "Bob instead");
  recorded.actionMetadata = { ...(recorded.actionMetadata as { kind: string }), previousAssignee: XX };
  assert.deepEqual(taskHandoffTimeline([recorded]).get(recorded.id)?.previous, XX, "the line's own record, without an earlier line");
});
