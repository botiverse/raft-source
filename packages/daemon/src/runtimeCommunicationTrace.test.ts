import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { BasicTracer } from "@botiverse/raft-shared";
import { LocalRotatingTraceSink } from "@botiverse/raft-trace-client";
import {
  TURN_SPAN_EVENT_BYTES_BUDGET,
  TURN_SPAN_EVENT_MAX_BYTES,
  TURN_TARGETS_MAX,
  admitTurnSpanEvent,
  createRuntimeTraceCounters,
  deliveredConversationsOf,
  noteDeliveredConversations,
  noteRaftMessageSendOutcome,
  noteTurnInputs,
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

// #wg-worker-agent:#3: a turn's span says which conversations and tasks it
// handled, as ids only, so turns join to tasks for work-time analysis.
test("a turn records the conversations and task refs delivered into it, ids only, capped", () => {
  const threadMessage: AgentMessage = {
    ...exampleMessage,
    message_id: "aaaa0000-0000-4000-8000-000000000001",
    channel_id: "22222222-2222-4222-8222-222222222222",
    channel_name: "thread-aaaa0000",
    channel_type: "thread",
    parent_channel_id: "11111111-1111-4111-8111-111111111111",
    parent_channel_name: "eng-secret-name",
    parent_channel_type: "channel",
    content: "secret thread body",
  };
  const taskMessage: AgentMessage = {
    ...exampleMessage,
    message_id: "aaaa0000-0000-4000-8000-000000000002",
    channel_id: "33333333-3333-4333-8333-333333333333",
    channel_name: "task-7",
    channel_type: "thread",
    parent_channel_id: "11111111-1111-4111-8111-111111111111",
    parent_channel_name: "eng-secret-name",
    parent_channel_type: "channel",
    task_conversation_number: 7,
    content: "secret task body",
  };
  const dmMessage: AgentMessage = {
    ...exampleMessage,
    message_id: "aaaa0000-0000-4000-8000-000000000003",
    channel_id: "44444444-4444-4444-8444-444444444444",
    channel_name: "peer-secret-name",
    channel_type: "dm",
    content: "secret dm body",
  };
  const taskHost: AgentMessage = { ...exampleMessage, channel_id: "55555555-5555-4555-8555-555555555555", message_id: "aaaa0000-0000-4000-8000-000000000004", task_number: 9, source_tasks: [{ number: 9, status: "todo", assignee_type: null, assignee_id: null, assignee_name: null }, { number: 11, status: "todo", assignee_type: null, assignee_id: null, assignee_name: null }] };

  const counters = createRuntimeTraceCounters();
  assert.deepEqual(runtimeTraceCounterAttrs({ runtimeTraceCounters: counters }).turn_input_count, undefined, "no delivered message, no attributes");
  noteDeliveredConversations(counters, [threadMessage, taskMessage]);
  // A retry into the open turn names its messages again; a steer adds more.
  noteDeliveredConversations(counters, [threadMessage]);
  const madeUp: AgentMessage = { ...exampleMessage, message_id: undefined, channel_id: "worker-item", channel_type: "dm", sender_type: "system", content: "secret worker item" };
  noteTurnInputs(counters.turnInputs, [dmMessage, taskHost, exampleThirdPartyEvent(5), madeUp]);

  const attrs = runtimeTraceCounterAttrs({ runtimeTraceCounters: counters });
  assert.equal(attrs.turn_input_count, 6, "made-up inputs and app events count, and name no target");
  assert.equal(attrs.turn_targets, "thread:22222222-2222-4222-8222-222222222222,task:11111111-1111-4111-8111-111111111111#7,dm:44444444-4444-4444-8444-444444444444,channel:55555555-5555-4555-8555-555555555555");
  assert.equal(attrs.turn_targets_count, 4);
  assert.equal(attrs.turn_task_refs, "11111111-1111-4111-8111-111111111111#7,55555555-5555-4555-8555-555555555555#9,55555555-5555-4555-8555-555555555555#11");
  assert.equal(attrs.turn_task_refs_count, 3);
  assert.equal(attrs.turn_targets_capped, false);
  const text = JSON.stringify(attrs);
  for (const secret of ["secret", "eng-secret-name", "peer-secret-name", "richard", "general"]) assert.equal(text.includes(secret), false, secret);

  const many = createRuntimeTraceCounters();
  noteTurnInputs(many.turnInputs, Array.from({ length: TURN_TARGETS_MAX + 5 }, (_, i) => ({ ...taskMessage, message_id: `m-${i}`, task_conversation_number: i + 1 })));
  const capped = runtimeTraceCounterAttrs({ runtimeTraceCounters: many });
  assert.equal(String(capped.turn_targets).split(",").length, TURN_TARGETS_MAX);
  assert.equal(String(capped.turn_task_refs).split(",").length, TURN_TARGETS_MAX);
  assert.equal(capped.turn_targets_count, TURN_TARGETS_MAX + 5);
  assert.equal(capped.turn_targets_capped, true);
  assert.equal(capped.turn_input_count, TURN_TARGETS_MAX + 5);
});

test("the turn's target attributes pass the daemon trace sink as written", () => {
  const machineDir = mkdtempSync(path.join(os.tmpdir(), "raft-turn-targets-sink-"));
  try {
    const sink = new LocalRotatingTraceSink({ machineDir });
    const tracer = new BasicTracer({ sink });
    const counters = createRuntimeTraceCounters();
    noteTurnInputs(counters.turnInputs, [{ ...exampleMessage, channel_type: "thread", channel_id: "66666666-6666-4666-8666-666666666666", parent_channel_id: "11111111-1111-4111-8111-111111111111", task_conversation_number: 3 }]);
    tracer.startSpan("daemon.runtime.turn", { surface: "daemon" }).end("ok", { attrs: runtimeTraceCounterAttrs({ runtimeTraceCounters: counters }) });
    assert.deepEqual(sink.getWriteFailureStats().droppedAttrNames, {});
    const traceDir = path.join(machineDir, "traces");
    const file = readdirSync(traceDir).find((f) => f.endsWith(".jsonl"))!;
    const record = JSON.parse(readFileSync(path.join(traceDir, file), "utf8").trim());
    assert.equal(record.attrs.turn_targets, "task:11111111-1111-4111-8111-111111111111#3");
    assert.equal(record.attrs.turn_task_refs, "11111111-1111-4111-8111-111111111111#3");
    assert.equal(record.attrs.turn_input_count, 1);
    assert.equal(record.attrs.turn_targets_capped, false);
  } finally {
    rmSync(machineDir, { recursive: true, force: true });
  }
});
