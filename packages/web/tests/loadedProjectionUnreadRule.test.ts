import assert from "node:assert/strict";
import { projectReadStateFromMessages } from "../src/store/loadedReadStateProjection";
import type { Message } from "../src/store/messageStore";

// #raft-architecture:#67 (AndyLok's 20 web unread conflicts, Tenny's replica
// diff): a loaded conversation's projection set the Activity row's unread to
// every message after the read that was not the viewer's own. The server
// counts a task conversation's chat messages only and never a system line the
// viewer caused. Each case below is one of the sampled rows, reduced.

const complete = { hasNewer: false, hasGap: false, loadingGap: false };
const VIEWER = "me";

type Line = Partial<Message> & { systemSubtype?: string | null; causalActorType?: string | null; causalActorId?: string | null; countsUnread?: boolean; quietForPeople?: boolean; delegatedByAgentId?: string | null };

function msg(seq: number, line: Line, channelType: "thread" | "task" = "thread"): Message {
  return {
    id: `m${seq}`, channelId: "c", seq, senderType: "agent", senderId: "agent-1", messageType: "chat",
    conversationContext: { channelType }, ...line,
  } as unknown as Message;
}

const agentChat = (seq: number, kind: "thread" | "task" = "thread") => msg(seq, {}, kind);
const systemLine = (seq: number, subtype: string, causedBy: string, kind: "thread" | "task" = "thread") =>
  msg(seq, { messageType: "system", senderType: "system", senderId: "system", systemSubtype: subtype, causalActorType: causedBy === VIEWER ? "user" : "agent", causalActorId: causedBy }, kind);

function unread(messages: Message[], readSeq: number) {
  return projectReadStateFromMessages(messages, complete, VIEWER, readSeq);
}

test("a task conversation counts its chat messages only, not lifecycle lines or assignment receipts (#20: 44/39)", () => {
  const messages = [
    agentChat(10, "task"),
    systemLine(11, "task.lifecycle_thread", "agent-1", "task"),
    agentChat(12, "task"),
    systemLine(13, "task.assignment_receipt", "agent-1", "task"),
    agentChat(14, "task"),
  ];
  const projection = unread(messages, 9);
  assert.equal(projection.unreadCount, 3);
  assert.equal(projection.firstUnreadMessageId, "m10");
});

test("a task conversation's first unread is its first chat message", () => {
  const projection = unread([systemLine(10, "task.lifecycle_thread", "agent-1", "task"), agentChat(11, "task")], 9);
  assert.equal(projection.unreadCount, 1);
  assert.equal(projection.firstUnreadMessageId, "m11");
});

// The thread cases read a system line's provenance (causal actor, subtype),
// which history reads (messageReadColumns) and message:new carry.
test("a thread does not count a system line the viewer caused (#7, #10: result_reply), but counts one someone else caused", () => {
  const messages = [
    systemLine(10, "action_card.result_reply", VIEWER),
    agentChat(11),
    systemLine(12, "task.lifecycle_thread", "agent-1"),
    agentChat(13),
  ];
  assert.equal(unread(messages, 9).unreadCount, 3);
});

test("a thread does not count a noise subtype, a history-only line or a quiet line", () => {
  const messages = [
    systemLine(10, "channel.self_unfollow_thread", "agent-1"),
    msg(11, { countsUnread: false }),
    msg(12, { messageType: "system", senderType: "system", senderId: "system", systemSubtype: "task.status", quietForPeople: true }),
    agentChat(13),
  ];
  assert.equal(unread(messages, 9).unreadCount, 1);
});

test("a system line without its provenance still counts, as before (an older payload)", () => {
  assert.equal(unread([msg(10, { messageType: "system", senderType: "system", senderId: "system" })], 9).unreadCount, 1);
});

// #12 (AndyLok's trace): the viewer's own send read the thread on the server
// and the row in place, but the loaded projection recounted from the older
// accepted read when the next agent message arrived (0 -> 2, server 1).
const ownChat = (seq: number) => msg(seq, { senderType: "user", senderId: VIEWER });

test("an own send between two agent messages reads the first (#12: 2/1)", () => {
  const messages = [systemLine(10, "task.lifecycle_thread", "agent-1"), agentChat(11), ownChat(12), agentChat(13)];
  const projection = unread(messages, 9);
  assert.equal(projection.unreadCount, 1);
  assert.equal(projection.firstUnreadMessageId, "m13");
  assert.equal(projection.readSeq, 9, "it still reports the accepted read it was made from");
});

test("a Mark as Unread below the viewer's own message holds: the own send does not read past it", () => {
  const messages = [agentChat(10), ownChat(11), agentChat(12)];
  assert.equal(projectReadStateFromMessages(messages, complete, VIEWER, 9, { markedUnread: true }).unreadCount, 2);
});

test("a send an agent made for the viewer (delegated) reads nothing", () => {
  const messages = [agentChat(10), msg(11, { senderType: "user", senderId: VIEWER, delegatedByAgentId: "agent-1" }), agentChat(12)];
  assert.equal(unread(messages, 9).unreadCount, 2);
});

test("a mention before the viewer's own send is read", () => {
  const projection = unread([msg(10, { mentions: [{ type: "user", id: VIEWER }] } as Line), ownChat(11)], 9);
  assert.equal(projection.hasMention, false);
  assert.equal(projection.unreadCount, 0);
});
