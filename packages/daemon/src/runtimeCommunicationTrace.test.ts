import assert from "node:assert/strict";
import { test } from "vitest";
import {
  TURN_SPAN_EVENT_BYTES_BUDGET,
  TURN_SPAN_EVENT_MAX_BYTES,
  admitTurnSpanEvent,
  createRuntimeTraceCounters,
  deliveredConversationsOf,
  noteDeliveredConversations,
  noteRaftMessageSendOutcome,
  rootConversationTarget,
  runtimeTraceCounterAttrs,
} from "./runtimeCommunicationTrace";
import { exampleMessage, exampleThirdPartyEvent } from "./axExampleFixtures";
import type { AgentMessage } from "@botiverse/raft-shared";

// #botiverse-raft-deployment:#208: TeleScope drops a trace row over 8 MiB, and
// long turns carried ~12 MB of events on their span.
test("turn span events stop at the byte budget and the span end says what was left off", () => {
  const counters = createRuntimeTraceCounters();
  const attrs = { detail: "x".repeat(1000) };
  let kept = 0;
  while (admitTurnSpanEvent(counters, "runtime.tool_call", attrs)) kept++;
  assert.ok(kept > 0);
  assert.ok(counters.spanEventBytes <= TURN_SPAN_EVENT_BYTES_BUDGET, "kept events fit the budget");
  assert.ok(counters.spanEventBytes > TURN_SPAN_EVENT_BYTES_BUDGET - 2000, "the budget is used, not refused early");
  assert.equal(counters.spanEventsDropped, 1);

  // Every later event is dropped and counted, small ones too.
  assert.equal(admitTurnSpanEvent(counters, "runtime.text", { a: 1 }), false);
  assert.equal(counters.spanEventsDropped, 2);

  const end = runtimeTraceCounterAttrs({ runtimeTraceCounters: counters });
  assert.equal(end.runtime_span_events_dropped_count, 2);
  assert.ok(Number(end.runtime_span_event_bytes_dropped) > 1000);
});

test("one oversized turn span event is dropped alone; the next small one is kept", () => {
  const counters = createRuntimeTraceCounters();
  assert.equal(admitTurnSpanEvent(counters, "runtime.telemetry.big", { blob: "y".repeat(TURN_SPAN_EVENT_MAX_BYTES) }), false);
  assert.equal(counters.spanEventsDropped, 1);
  assert.equal(counters.spanEventBytes, 0);
  assert.equal(admitTurnSpanEvent(counters, "runtime.text", { a: 1 }), true);
});

test("the size counts UTF-8 bytes, not characters", () => {
  const counters = createRuntimeTraceCounters();
  // 100k three-byte characters: ~300 KiB in UTF-8, over the one-event cap.
  assert.equal(admitTurnSpanEvent(counters, "runtime.text", { s: "字".repeat(100_000) }), false);
});

test("a turn that drops nothing reports zero and no dropped-bytes attribute", () => {
  const counters = createRuntimeTraceCounters();
  assert.equal(admitTurnSpanEvent(counters, "runtime.text", { a: 1 }), true);
  const end = runtimeTraceCounterAttrs({ runtimeTraceCounters: counters });
  assert.equal(end.runtime_span_events_dropped_count, 0);
  assert.equal("runtime_span_event_bytes_dropped" in end, false);
});

test("attributes that cannot be serialized still get a size and never throw", () => {
  const counters = createRuntimeTraceCounters();
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(admitTurnSpanEvent(counters, "runtime.text", circular), true);
  assert.equal(admitTurnSpanEvent(counters, "runtime.text", { n: 10n }), true);
});

// runtime_raft_messages_sent_to_delivered_count (flag review of agent_focus_v0,
// #raft-feature-flag:#19): of the turn's sends, those into a conversation the
// turn was delivered for; a thread counts as its parent conversation.
const SENT_TO_DELIVERED = "runtime_raft_messages_sent_to_delivered_count";
const inChannel = (channelId: string, name: string): AgentMessage => ({ ...exampleMessage, channel_id: channelId, channel_name: name, channel_type: "channel" });

test("a send's root conversation target: a thread or task names its parent", () => {
  assert.equal(rootConversationTarget("#general"), "#general");
  assert.equal(rootConversationTarget("#General:abcd1234"), "#general");
  assert.equal(rootConversationTarget("#raft-feature-flag:#19"), "#raft-feature-flag");
  assert.equal(rootConversationTarget("dm:@andylok"), "dm:@andylok");
  assert.equal(rootConversationTarget("dm:@andylok:68f4ce60"), "dm:@andylok");
  assert.equal(rootConversationTarget("lounge:@sage:abcd1234"), "lounge:@sage");
});

test("a turn with no delivered message leaves the sent-to-delivered count off, not 0", () => {
  const counters = createRuntimeTraceCounters();
  noteDeliveredConversations(counters, undefined);
  noteDeliveredConversations(counters, []);
  // Only a third-party event: no conversation the agent was delivered for.
  noteDeliveredConversations(counters, [exampleThirdPartyEvent(7)]);
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "ch-1", target: "#general" });
  const attrs = runtimeTraceCounterAttrs({ runtimeTraceCounters: counters });
  assert.equal(attrs.runtime_raft_messages_sent_count, 1);
  assert.equal(Object.hasOwn(attrs, SENT_TO_DELIVERED), false);
});

test("sends into the delivered conversation count, by its id or its target; elsewhere and held do not", () => {
  const counters = createRuntimeTraceCounters();
  noteDeliveredConversations(counters, [inChannel("ch-1", "general")]);
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "ch-1" });
  noteRaftMessageSendOutcome(counters, { state: "sent", target: "#general" });
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "ch-2", target: "#random" });
  noteRaftMessageSendOutcome(counters, { state: "sent" });
  noteRaftMessageSendOutcome(counters, { state: "held" });
  const attrs = runtimeTraceCounterAttrs({ runtimeTraceCounters: counters });
  assert.equal(attrs.runtime_raft_messages_sent_count, 4);
  assert.equal(attrs[SENT_TO_DELIVERED], 2);
  assert.equal(attrs.runtime_raft_message_sends_held_count, 1);
});

test("a turn with nothing sent to its delivered conversation says 0", () => {
  const counters = createRuntimeTraceCounters();
  noteDeliveredConversations(counters, [inChannel("ch-1", "general")]);
  assert.equal(runtimeTraceCounterAttrs({ runtimeTraceCounters: counters })[SENT_TO_DELIVERED], 0);
});

test("a send into a thread of the delivered conversation counts: matched on the parent, not the thread id", () => {
  const counters = createRuntimeTraceCounters();
  noteDeliveredConversations(counters, [inChannel("ch-1", "general")]);
  // The Server answers with the thread's own id, which the turn never saw.
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "thread-9", target: "#general:abcd1234" });
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "thread-8", target: "#random:abcd1234" });
  assert.equal(runtimeTraceCounterAttrs({ runtimeTraceCounters: counters })[SENT_TO_DELIVERED], 1);
});

test("delivered in a thread: sends into its parent conversation, or the thread, count", () => {
  const counters = createRuntimeTraceCounters();
  noteDeliveredConversations(counters, [{
    ...exampleMessage,
    channel_id: "thread-9",
    channel_name: "thread-abcd1234",
    channel_type: "thread",
    parent_channel_id: "ch-1",
    parent_channel_name: "general",
    parent_channel_type: "channel",
  }]);
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "ch-1", target: "#general" });
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "thread-9", target: "#general:abcd1234" });
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "thread-7", target: "#general:ffff0000" });
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "ch-2", target: "#random" });
  assert.equal(runtimeTraceCounterAttrs({ runtimeTraceCounters: counters })[SENT_TO_DELIVERED], 3);
});

test("a turn delivered for several conversations counts sends to any of them", () => {
  const counters = createRuntimeTraceCounters();
  noteDeliveredConversations(counters, [
    inChannel("ch-1", "general"),
    { ...exampleMessage, channel_id: "dm-1", channel_name: "andylok", channel_type: "dm" },
  ]);
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "ch-1", target: "#general" });
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "dm-thread-3", target: "dm:@andylok:68f4ce60" });
  noteRaftMessageSendOutcome(counters, { state: "sent", conversationId: "ch-2", target: "#random" });
  assert.equal(runtimeTraceCounterAttrs({ runtimeTraceCounters: counters })[SENT_TO_DELIVERED], 2);
});

test("a retry into the open turn adds its messages' conversations", () => {
  const counters = createRuntimeTraceCounters();
  noteDeliveredConversations(counters, [inChannel("ch-1", "general")]);
  noteDeliveredConversations(counters, [inChannel("ch-2", "random")]);
  assert.deepEqual([...(counters.deliveredConversations?.conversationIds ?? [])], ["ch-1", "ch-2"]);
  assert.deepEqual(deliveredConversationsOf([inChannel("ch-3", "ops")])?.rootTargets, new Set(["#ops"]));
});
