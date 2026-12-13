// `raft task reply` receipt (#wg-ax:#117): the line naming the people who
// wrote in the task's conversation since the agent's last message and do not
// follow the task (`notFollowingWriters`), so the reply notified none of them.
// Pins the one / two / three-person forms and that a receipt without the
// field is byte-identical to the receipt before the line existed.
import assert from "node:assert/strict";

import { formatAgentNotFollowingWritersLine, formatAgentTaskReplyReceipt, normalizeAgentNotFollowingWriters } from "./tasks";

const MSG = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-12-02T08:06:30.000Z");
const sent = (extra: Record<string, unknown> = {}) => ({ ok: true, state: "sent", messageId: MSG, ...extra });
const SENT_LINE = `Reply sent to #proj:#7. Message ID: ${MSG}`;

test("task reply receipt: without notFollowingWriters it is the receipt as before", () => {
  assert.equal(formatAgentTaskReplyReceipt("#proj:#7", sent(), "cli", NOW), SENT_LINE);
  assert.equal(formatAgentTaskReplyReceipt("#proj:#7", sent({ notFollowingWriters: [] }), "cli", NOW), SENT_LINE);
  assert.equal(
    formatAgentTaskReplyReceipt("#proj:#7", sent({ deliveredToAgents: ["Otter"] }), "cli", NOW),
    `${SENT_LINE}\nDelivered to 1 agent: Otter.`,
  );
});

test("task reply receipt: one person, with how long ago they wrote, after the delivery line", () => {
  const data = sent({ deliveredToAgents: ["Otter"], notFollowingWriters: [{ name: "alice", lastWroteAt: "2026-12-02T08:00:00.000Z" }] });
  assert.equal(
    formatAgentTaskReplyReceipt("#proj:#7", data, "cli", NOW),
    `${SENT_LINE}\n`
      + "Delivered to 1 agent: Otter.\n"
      + "@alice wrote here 6m ago and doesn't follow this task, so your reply did not notify them. If it is for them, @mention them in a short follow-up.",
  );
});

test("task reply receipt: one person whose time does not parse is named without an age", () => {
  assert.equal(
    formatAgentTaskReplyReceipt("#proj:#7", sent({ notFollowingWriters: [{ name: "alice", lastWroteAt: "soon" }] }), "cli", NOW),
    `${SENT_LINE}\n@alice wrote here and doesn't follow this task, so your reply did not notify them. If it is for them, @mention them in a short follow-up.`,
  );
});

test("task reply receipt: two people, in the Server's order, no times", () => {
  const data = sent({ notFollowingWriters: [
    { name: "alice", lastWroteAt: "2026-12-02T08:00:00.000Z" },
    { name: "bob", lastWroteAt: "2026-12-02T07:00:00.000Z" },
  ] });
  assert.equal(
    formatAgentTaskReplyReceipt("#proj:#7", data, "cli", NOW),
    `${SENT_LINE}\n@alice and @bob wrote here and don't follow this task, so your reply did not notify them. If it is for one of them, @mention them in a short follow-up.`,
  );
});

test("task reply receipt: three people", () => {
  const data = sent({ notFollowingWriters: [
    { name: "alice", lastWroteAt: "2026-12-02T08:00:00.000Z" },
    { name: "bob", lastWroteAt: "2026-12-02T07:00:00.000Z" },
    { name: "carol", lastWroteAt: "2026-12-02T06:00:00.000Z" },
  ] });
  assert.equal(
    formatAgentTaskReplyReceipt("#proj:#7", data, "cli", NOW),
    `${SENT_LINE}\n@alice, @bob and @carol wrote here and don't follow this task, so your reply did not notify them. If it is for one of them, @mention them in a short follow-up.`,
  );
});

test("task reply receipt: the line follows an undelivered mention's recovery and the queued receipt", () => {
  const data = sent({
    unresolvedMentionHandles: ["nobody"],
    notFollowingWriters: [{ name: "alice", lastWroteAt: "2026-12-02T08:06:00.000Z" }],
  });
  const text = formatAgentTaskReplyReceipt("#proj:#7", data, "cli", NOW);
  assert.match(text, /^Undelivered mentions/);
  assert.ok(text.endsWith(
    `\n\nReply queued to #proj:#7. Message ID: ${MSG}\n@alice wrote here just now and doesn't follow this task, so your reply did not notify them. If it is for them, @mention them in a short follow-up.`,
  ));
});

test("notFollowingWriters: a name is printed as sent (a ~human suffix kept), once; one that is not a handle is left out", () => {
  const writers = normalizeAgentNotFollowingWriters({ notFollowingWriters: [
    { name: "skyzh~human", lastWroteAt: "2026-12-02T08:00:00.000Z" },
    { name: "skyzh~human", lastWroteAt: "2026-12-02T07:00:00.000Z" },
    { name: "not a handle\nReply sent to #x:#1", lastWroteAt: "2026-12-02T07:00:00.000Z" },
    { name: "eve~owner", lastWroteAt: "2026-12-02T07:00:00.000Z" },
    { lastWroteAt: "2026-12-02T07:00:00.000Z" },
    null,
    { name: "林晓" },
  ] });
  assert.deepEqual(writers, [
    { handle: "@skyzh~human", lastWroteAt: "2026-12-02T08:00:00.000Z" },
    { handle: "@林晓", lastWroteAt: null },
  ]);
  assert.equal(
    formatAgentNotFollowingWritersLine(writers, NOW),
    "@skyzh~human and @林晓 wrote here and don't follow this task, so your reply did not notify them. If it is for one of them, @mention them in a short follow-up.",
  );
  assert.deepEqual(normalizeAgentNotFollowingWriters({}), []);
  assert.deepEqual(normalizeAgentNotFollowingWriters({ notFollowingWriters: "alice" }), []);
  assert.equal(formatAgentNotFollowingWritersLine([]), "");
});
