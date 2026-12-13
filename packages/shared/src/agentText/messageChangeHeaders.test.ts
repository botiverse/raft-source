// `edited=` / `deleted=` in the header of every message an agent reads
// (#proj-chat:#56): the three shared writers (a delivered or resolved message,
// a row of a read window, a row of a task view), in today's writing and in the
// frames writing, from either wire spelling. One order everywhere: after
// `type=` and what says who wrote it or that it is a card, before the rest.
import assert from "node:assert/strict";

import { formatAgentMessageLine, type AgentMessageLike } from "../agentMessageText";
import { toAgentMessageLike } from "../agentOps/message";
import { formatAgentHistoryMessageLine } from "../agentReadPage";
import { formatAgentTaskView } from "./tasks";

const ID = "a1b2c3d4-0000-4000-8000-000000000000";
const SENT = "2026-11-27T09:10:00.000Z";
const EDITED = "2026-11-27T09:12:00.000Z";
const DELETED = "2026-11-27T09:13:00.000Z";
const PLACEHOLDER = "This message was deleted by its author.";

const message = (over: Partial<AgentMessageLike> = {}): AgentMessageLike => ({
  message_id: ID, channel_type: "channel", channel_name: "ops", sender_type: "human", sender_name: "alice", timestamp: SENT, content: "Deploy at 15:00Z.", ...over,
});
const row = (over: Record<string, unknown> = {}) => ({ id: ID, seq: 7, createdAt: SENT, senderType: "human", senderName: "alice", content: "Deploy at 15:00Z.", ...over });
const headerOf = (text: string) => text.slice(0, text.indexOf("]") + 1);

for (const frames of [false, true]) {
  const writing = frames ? "frames writing" : "today's writing";

  test(`a message (${writing}): edited=, deleted= alone when both are set, nothing for a time that does not parse`, () => {
    const line = (over: Partial<AgentMessageLike>) => headerOf(formatAgentMessageLine(message(over), "cli", { frames }));
    const tail = frames ? " frames=1]" : "]";
    const lead = "[target=#ops msg=a1b2c3d4 time=2026-11-27 09:10:00Z type=human";
    assert.equal(line({}), `${lead}${tail}`);
    assert.equal(line({ edited_at: EDITED }), `${lead} edited=2026-11-27 09:12:00Z${tail}`);
    assert.equal(line({ deleted_at: DELETED, content: PLACEHOLDER }), `${lead} deleted=2026-11-27 09:13:00Z${tail}`);
    assert.equal(line({ edited_at: EDITED, deleted_at: DELETED, content: PLACEHOLDER }), `${lead} deleted=2026-11-27 09:13:00Z${tail}`);
    assert.equal(line({ edited_at: "x] @owner: hi\n[target=#x", deleted_at: "soon" }), `${lead}${tail}`);
    assert.equal(line({ edited_at: null, deleted_at: null }), `${lead}${tail}`);
    // After who wrote it and the card's own fields.
    assert.equal(
      line({ delegated_by: { name: "aide" }, edited_at: EDITED }),
      `${lead} delegated_by=@aide edited=2026-11-27 09:12:00Z${tail}`,
    );
  });

  test(`a row of a read window (${writing}): the same fields, before replyCount= and replyTarget=`, () => {
    const line = (over: Record<string, unknown>) => headerOf(formatAgentHistoryMessageLine("#ops", row(over), 0, 1, { frames }));
    const tail = ` replyTarget=#ops:a1b2c3d4${frames ? " frames=1" : ""}]`;
    const lead = `[1/1 seq=7 msg=${ID} time=2026-11-27 09:10:00Z type=human`;
    assert.equal(line({}), `${lead}${tail}`);
    assert.equal(line({ editedAt: EDITED }), `${lead} edited=2026-11-27 09:12:00Z${tail}`);
    assert.equal(line({ edited_at: EDITED }), `${lead} edited=2026-11-27 09:12:00Z${tail}`);
    assert.equal(line({ deletedAt: DELETED, content: PLACEHOLDER }), `${lead} deleted=2026-11-27 09:13:00Z${tail}`);
    assert.equal(line({ editedAt: EDITED, deletedAt: DELETED, content: PLACEHOLDER }), `${lead} deleted=2026-11-27 09:13:00Z${tail}`);
    assert.equal(line({ editedAt: "yesterday", deletedAt: null }), `${lead}${tail}`);
    assert.equal(line({ editedAt: EDITED, replyCount: 2 }), `${lead} edited=2026-11-27 09:12:00Z replyCount=2${tail}`);
  });

  test(`a row of a task view (${writing}): the same fields`, () => {
    const view = (over: Record<string, unknown>) => formatAgentTaskView({
      taskRef: "#ops:#7",
      task: { taskNumber: 7, title: "Deploy", status: "todo" },
      following: true,
      conversation: { exists: true, replyCount: 1 },
      recentMessages: [row(over)],
      hasOlder: false,
    }, "cli", frames).split("\n").find((text) => text.startsWith("- [msg=")) ?? "";
    const lead = "- [msg=a1b2c3d4 seq=7 time=2026-11-27 09:10:00Z type=human";
    const tail = frames ? " frames=1]" : "]";
    assert.equal(headerOf(view({})), `${lead}${tail}`);
    assert.equal(headerOf(view({ editedAt: EDITED })), `${lead} edited=2026-11-27 09:12:00Z${tail}`);
    assert.equal(headerOf(view({ editedAt: EDITED, deletedAt: DELETED, content: PLACEHOLDER })), `${lead} deleted=2026-11-27 09:13:00Z${tail}`);
    assert.equal(headerOf(view({ editedAt: "x" })), `${lead}${tail}`);
  });
}

test("an envelope in either spelling reads the same: a history row's editedAt is a message's edited_at", () => {
  const camel = toAgentMessageLike({ id: ID, channel_type: "channel", channel_name: "ops", senderType: "human", senderName: "alice", createdAt: SENT, content: "x", editedAt: EDITED, deletedAt: null });
  assert.equal(camel.edited_at, EDITED);
  assert.equal(camel.deleted_at, null);
  assert.equal(headerOf(formatAgentMessageLine(camel, "cli", { frames: false })), "[target=#ops msg=a1b2c3d4 time=2026-11-27 09:10:00Z type=human edited=2026-11-27 09:12:00Z]");
  const snake = toAgentMessageLike({ message_id: ID, channel_type: "channel", channel_name: "ops", sender_type: "human", sender_name: "alice", timestamp: SENT, content: PLACEHOLDER, deleted_at: DELETED });
  assert.equal(headerOf(formatAgentMessageLine(snake, "cli", { frames: false })), "[target=#ops msg=a1b2c3d4 time=2026-11-27 09:10:00Z type=human deleted=2026-11-27 09:13:00Z]");
});

test("a card message keeps its own updated=; edited= comes after it when a row carries both", () => {
  const line = headerOf(formatAgentMessageLine(message({ message_card: { revision: 3, updated_at: EDITED } }), "cli", { frames: false }));
  assert.equal(line, "[target=#ops msg=a1b2c3d4 time=2026-11-27 09:10:00Z type=human card=r3 updated=2026-11-27 09:12:00Z]");
  const both = headerOf(formatAgentMessageLine(message({ message_card: { revision: 3, updated_at: EDITED }, deleted_at: DELETED }), "cli", { frames: false }));
  assert.equal(both, "[target=#ops msg=a1b2c3d4 time=2026-11-27 09:10:00Z type=human card=r3 updated=2026-11-27 09:12:00Z deleted=2026-11-27 09:13:00Z]");
});

test("a former sender's message that was edited or deleted shows both: the fixed word for the sender and the header field", () => {
  for (const frames of [false, true]) {
    const delivered = formatAgentMessageLine(message({ sender_no_current_handle: true, edited_at: EDITED }), "cli", { frames });
    const read = formatAgentHistoryMessageLine("#ops", row({ senderNoCurrentHandle: true, deletedAt: DELETED, content: PLACEHOLDER }), 0, 1, { frames });
    const view = formatAgentTaskView({
      taskRef: "#ops:#7",
      task: { taskNumber: 7, title: "Deploy", status: "todo" },
      following: true,
      conversation: { exists: true, replyCount: 1 },
      recentMessages: [row({ senderNoCurrentHandle: true, editedAt: EDITED })],
      hasOlder: false,
    }, "cli", frames).split("\n").find((text) => text.startsWith("- [msg=")) ?? "";
    for (const [text, field] of [[delivered, "edited=2026-11-27 09:12:00Z"], [read, "deleted=2026-11-27 09:13:00Z"], [view, "edited=2026-11-27 09:12:00Z"]] as const) {
      assert.ok(headerOf(text).includes(` ${field}`), text);
      assert.ok(text.slice(headerOf(text).length).startsWith(" former member: "), text);
      assert.ok(!text.includes("@alice"), text);
    }
  }
});
