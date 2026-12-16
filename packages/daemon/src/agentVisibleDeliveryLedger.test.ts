import assert from "node:assert/strict";
import type { AgentMessage } from "@botiverse/raft-shared";
import { AgentVisibleDeliveryLedger, formatProxyVisibleMessageTarget, isThreadVisibleTarget } from "./agentVisibleDeliveryLedger";
import { normalizeInboxVisibleMessages } from "./agentInboxStateMachine";
import { classifySendAttachmentTargetKind } from "./sendAttachmentObservability";
import { parseDelegationObject } from "./worker/delegationTable";

function pendingMessage(overrides: Partial<AgentMessage> = {}): AgentMessage {
  return {
    channel_id: "channel-1",
    channel_name: "general",
    channel_type: "channel",
    sender_id: "user-1",
    sender_name: "User",
    sender_type: "human",
    content: "pending",
    timestamp: "2026-01-01T00:00:00.000Z",
    message_id: "m-1",
    seq: 1,
    ...overrides,
  };
}

test("AgentVisibleDeliveryLedger attention delivery records exact ids but does not advance boundary", () => {
  const ledger = new AgentVisibleDeliveryLedger();

  const consumed = ledger.recordConsumed("agent-1", {
    messages: [{ seq: 42, message_id: "m-42", channel_type: "channel", channel_name: "general" }],
    source: "spawn_wake_message",
  });

  assert.ok(consumed);
  assert.equal(
    ledger.getBoundary("agent-1", "#general"),
    undefined,
    "wake delivery is an attention signal and must not advance the model-seen high-water boundary",
  );
  assert.equal(ledger.getMessageIdSet("agent-1", "#general")?.has("m-42"), true);
  assert.equal(ledger.isModelSeen("agent-1", "#general", { seq: 41, message_id: "m-41" }), false);
  assert.equal(ledger.isModelSeen("agent-1", "#general", { seq: 42 }), false);
  assert.equal(ledger.isModelSeen("agent-1", "#general", { message_id: "m-42" }), true);
  assert.equal(consumed.shouldSuppress(pendingMessage({ message_id: "m-42", seq: 42 })), true);
});

test("AgentVisibleDeliveryLedger local events and stdin wake hints cannot advance boundary", () => {
  for (const source of ["agent_api_events_local", "stdin_idle_delivery", "stdin_thread_context_delivery"] as const) {
    const ledger = new AgentVisibleDeliveryLedger();

    ledger.recordConsumed("agent-1", {
      messages: [{ seq: 50, message_id: `m-${source}`, channel_type: "channel", channel_name: "general" }],
      source,
    });

    assert.equal(
      ledger.getBoundary("agent-1", "#general"),
      undefined,
      `${source} is an attention/delivery signal and must not advance model-seen high-water`,
    );
    assert.equal(ledger.isModelSeen("agent-1", "#general", { seq: 49, message_id: `gap-${source}` }), false);
    assert.equal(ledger.isModelSeen("agent-1", "#general", { message_id: `m-${source}` }), true);
  }
});

test("AgentVisibleDeliveryLedger proof-of-catch: set-only sources cannot advance boundary", () => {
  const ledger = new AgentVisibleDeliveryLedger();

  ledger.recordConsumed("agent-1", {
    messages: [{ seq: 50, message_id: "m-50", channel_type: "channel", channel_name: "general" }],
    source: "agent_api_history",
  });

  assert.equal(
    ledger.getBoundary("agent-1", "#general"),
    undefined,
    "regression catch: server/history visibility must not advance model-seen high-water boundary",
  );
  assert.equal(ledger.getMessageIdSet("agent-1", "#general")?.has("m-50"), true);
  assert.equal(ledger.isModelSeen("agent-1", "#general", { seq: 49, message_id: "m-49" }), false);
  assert.equal(ledger.isModelSeen("agent-1", "#general", { message_id: "m-50" }), true);
});

// The credential proxy books a `raft task read` page under the task ref
// (AGENT_API_HISTORY_WINDOW_TARGETS); the same messages wait in the pending
// inbox as deliveries keyed by their task_conversation_number. The two keys
// must agree, or a task message the agent read stays pending and
// `raft message check` delivers it again.
test("a task read booked under the task ref suppresses the same messages pending as task-conversation deliveries", () => {
  for (const [ref, delivery] of [
    ["#board:#7", { channel_type: "thread", channel_name: "task-conv-7", parent_channel_type: "channel", parent_channel_name: "board", task_conversation_number: 7 }],
    ["dm:@tygg:#3", { channel_type: "thread", channel_name: "task-conv-3", parent_channel_type: "dm", parent_channel_name: "tygg", task_conversation_number: 3 }],
  ] as const) {
    const ledger = new AgentVisibleDeliveryLedger();
    // As the Server answers a task read: message envelopes carry no channel fields.
    const consumed = ledger.recordConsumed("agent-1", {
      target: ref,
      messages: normalizeInboxVisibleMessages([{ seq: 21, id: "task-21" }, { seq: 23, id: "task-23" }], ref),
      source: "agent_api_history",
    });
    assert.ok(consumed);
    assert.deepEqual(consumed.targets, [ref]);
    assert.equal(consumed.shouldSuppress(pendingMessage({ ...delivery, message_id: "task-23", seq: 23 })), true, `${ref}: a message the read returned is no longer pending`);
    assert.equal(consumed.shouldSuppress(pendingMessage({ ...delivery, message_id: "task-25", seq: 25 })), false, `${ref}: one it didn't return still is`);
    assert.equal(consumed.shouldSuppress(pendingMessage({ message_id: "board-23", seq: 23 })), false, `${ref}: another conversation's message with the same seq still is`);
  }
});

test("AgentVisibleDeliveryLedger proof-of-catch: explicit target mismatch is rejected", () => {
  const ledger = new AgentVisibleDeliveryLedger();

  assert.throws(
    () =>
      ledger.recordConsumed("agent-1", {
        target: "#private",
        messages: [{ seq: 7, message_id: "m-7", channel_type: "channel", channel_name: "general" }],
        source: "spawn_wake_message",
      }),
    /target mismatch/,
  );
  assert.equal(ledger.hasAgentState("agent-1"), false, "rejected visibility projection must not enter ledger state");
});

test("AgentVisibleDeliveryLedger keeps thread and parent channel targets isolated", () => {
  const ledger = new AgentVisibleDeliveryLedger();

  const consumed = ledger.recordConsumed("agent-1", {
    messages: [{
      seq: 70,
      message_id: "thread-70",
      channel_type: "thread",
      channel_name: "abcdef123456",
      parent_channel_name: "general",
      parent_channel_type: "channel",
    }],
    source: "spawn_wake_message",
  });

  assert.ok(consumed);
  assert.equal(ledger.getBoundary("agent-1", "#general"), undefined);
  assert.equal(ledger.getBoundary("agent-1", "#general:abcdef12"), undefined);
  assert.equal(consumed.shouldSuppress(pendingMessage({
    channel_id: "parent",
    channel_name: "general",
    channel_type: "channel",
    message_id: "thread-70",
    seq: 70,
  })), false);
  assert.equal(consumed.shouldSuppress(pendingMessage({
    channel_id: "thread",
    channel_name: "abcdef123456",
    channel_type: "thread",
    parent_channel_name: "general",
    parent_channel_type: "channel",
    message_id: "thread-70",
    seq: 70,
  })), true);
});

function eventMessage(id = "12345678-0000-4000-8000-000000000000"): AgentMessage {
  return pendingMessage({
    channel_type: "dm", channel_name: "third-party-agent-events:agent-1",
    message_id: id, seq: 42,
    third_party_event: {
      id, kind: "event", client_id: "app", client_name: "App",
      payload_hash: "a".repeat(64), payload: {}, expires_at: "2026-09-24T00:00:00Z",
      source: { client_id: "app", client_name: "App", oauth_client_id: "app-row", resource: "agent-inbound" },
    },
  });
}

for (const explicit of [false, true]) {
  test(`third-party event consumption uses the visible event scope (explicit=${explicit})`, () => {
    const ledger = new AgentVisibleDeliveryLedger();
    const message = eventMessage();
    const target = "agent-event:12345678";
    const consumed = ledger.recordConsumed("agent-1", {
      ...(explicit ? { target } : {}), messages: [message], source: "agent_api_history",
    });
    assert.ok(consumed);
    assert.deepEqual(consumed.targets, [target]);
    assert.equal(ledger.isModelSeen("agent-1", target, message), true);
    assert.equal(ledger.getBoundary("agent-1", target), undefined);
    assert.equal(ledger.isModelSeen("agent-1", target, { message_id: "unseen", seq: 41 }), false);
    assert.equal(ledger.isModelSeen("agent-1", "dm:@third-party-agent-events:agent-1", message), false);
    assert.equal(consumed.shouldSuppress(message), true);
    assert.equal(consumed.shouldSuppress(eventMessage("87654321-0000-4000-8000-000000000000")), false);
    assert.equal(consumed.shouldSuppress({ ...message, third_party_event: undefined }), false);
  });
}

test("third-party event identity rejects another explicit target even without channel metadata, atomically", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const message = { ...eventMessage(), channel_type: undefined, channel_name: undefined };
  assert.throws(() => ledger.recordConsumed("agent-1", {
    target: "agent-event:87654321",
    messages: [{ id: "otherwise-valid" }, message], source: "agent_api_history",
  }), /target mismatch/);
  assert.equal(ledger.hasAgentState("agent-1"), false);
});


test("full event target rejects a different UUID with the same short prefix before writing", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  assert.throws(() => ledger.recordConsumed("agent-1", {
    target: "agent-event:12345678-0000-4000-8000-000000000001",
    messages: [eventMessage()], source: "agent_api_history",
  }), /target mismatch/);
  assert.equal(ledger.hasAgentState("agent-1"), false);
});

test("DM legacy history consumption requires authorized scope and exact returned identity", () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const channelId = "22222222-2222-4222-8222-222222222222";
  const target = "dm:@peer";
  const pending = pendingMessage({
    channel_id: channelId,
    channel_type: "dm",
    channel_name: "self",
    message_id: "old-dm-message",
    seq: 9,
  });
  const input = {
    target,
    source: "agent_api_history",
    messages: [
      {
        id: "old-dm-message",
        seq: 9,
        channel_id: channelId,
        channel_type: "dm",
        channel_name: "peer",
      },
    ],
    historyScope: {
      agent_id: agentId,
      channel_id: channelId,
      channel_type: "dm",
      target,
    },
  };
  const ledger = new AgentVisibleDeliveryLedger();
  const consumed = ledger.recordConsumed(agentId, input as any)!;
  assert.equal(consumed.shouldSuppress(pending), true);
  assert.equal(
    consumed.shouldSuppress({ ...pending, message_id: "unseen", seq: 8 }),
    false,
  );
  assert.equal(
    consumed.shouldSuppress({
      ...pending,
      message_id: "same-seq-different-id",
    }),
    false,
  );
  assert.equal(
    consumed.shouldSuppress({ ...pending, channel_id: "different-channel" }),
    false,
  );
  assert.equal(
    consumed.shouldSuppress({ ...pending, channel_id: undefined } as any),
    false,
  );
  assert.equal(ledger.getBoundary(agentId, target), undefined);
  for (const broken of [
    { ...input, historyScope: undefined },
    { ...input, source: "agent_api_events_server" },
    {
      ...input,
      historyScope: { ...input.historyScope, agent_id: "different-agent" },
    },
    { ...input, historyScope: { ...input.historyScope, target: "dm:@other" } },
    {
      ...input,
      messages: [{ ...input.messages[0], channel_id: "different-channel" }],
    },
  ])
    assert.equal(
      new AgentVisibleDeliveryLedger()
        .recordConsumed(agentId, broken as any)!
        .shouldSuppress(pending),
      false,
    );
  assert.equal(
    consumed.shouldSuppress({
      ...pending,
      channel_name: "peer",
      channel_id: "different-channel",
    }),
    false,
  );
});

test("DM thread legacy correction is channel-bound, exact-ID-only and rejects parent/channel substitutions", () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const channelId = "22222222-2222-4222-8222-222222222222";
  const target = "dm:@peer:abcdef12";
  const ledger = new AgentVisibleDeliveryLedger();
  const consumed = ledger.recordConsumed(agentId, {
    target,
    source: "agent_api_history",
    historyScope: {
      agent_id: agentId,
      channel_id: channelId,
      channel_type: "thread",
      target,
    },
    messages: [
      {
        id: "thread-shown",
        seq: 90,
        channel_id: channelId,
        channel_type: "thread",
        channel_name: "abcdef12",
        parent_channel_type: "dm",
        parent_channel_name: "peer",
      },
    ],
  })!;
  const stale = pendingMessage({
    message_id: "thread-shown",
    seq: 90,
    channel_id: channelId,
    channel_type: "thread",
    channel_name: "abcdef12",
    parent_channel_type: "dm",
    parent_channel_name: "self",
  });
  assert.equal(consumed.shouldSuppress(stale), true);
  assert.equal(
    consumed.shouldSuppress({ ...stale, message_id: "not-returned" }),
    false,
  );
  assert.equal(
    consumed.shouldSuppress({ ...stale, parent_channel_type: "channel" }),
    false,
  );
  assert.equal(
    consumed.shouldSuppress({ ...stale, channel_id: "different-thread" }),
    false,
  );
  assert.equal(
    consumed.shouldSuppress({
      ...stale,
      channel_name: "abcdef12",
      parent_channel_name: "peer",
      channel_id: "different-thread",
    }),
    false,
  );
  assert.equal(ledger.getBoundary(agentId, target), undefined);
});

// task #360: exact model-seen seqs are kept per target (never advancing the
// boundary) so the send preflight can tell the Server exactly which rows
// above the boundary the model has already seen.
test("AgentVisibleDeliveryLedger keeps exact seen seqs per target without advancing the boundary", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  ledger.recordConsumed("agent-1", {
    messages: [
      { seq: 120, message_id: "m-120", channel_type: "channel", channel_name: "general" },
      { seq: 105, message_id: "m-105", channel_type: "channel", channel_name: "general" },
    ],
    source: "stdin_idle_delivery",
  });
  assert.equal(ledger.getBoundary("agent-1", "#general"), undefined);
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#general"), [105, 120]);
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#other"), []);
  ledger.clearAgent("agent-1");
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#general"), []);
});

test("AgentVisibleDeliveryLedger caps exact seen seqs per target, keeping the newest", async () => {
  const { MAX_EXACT_SEEN_SEQS_PER_TARGET } = await import("./agentVisibleDeliveryLedger");
  const ledger = new AgentVisibleDeliveryLedger();
  const total = MAX_EXACT_SEEN_SEQS_PER_TARGET + 10;
  ledger.recordConsumed("agent-1", {
    messages: Array.from({ length: total }, (_, i) => ({ seq: i + 1, message_id: `m-${i + 1}`, channel_type: "channel", channel_name: "general" })),
    source: "agent_api_events_local",
  });
  const seqs = ledger.getExactSeenSeqs("agent-1", "#general");
  assert.equal(seqs.length, MAX_EXACT_SEEN_SEQS_PER_TARGET);
  assert.equal(seqs[0], 11);
  assert.equal(seqs.at(-1), total);
});

// glimpse G0: delivery facts outlive a compaction (they stop re-delivery), but
// as freshness evidence they only count inside the context they were recorded in.
const THREAD = "#general:abcd1234";
function renderThreadPackage(ledger: AgentVisibleDeliveryLedger, contextId: string | null | undefined, seqs: number[]): void {
  ledger.recordConsumed("agent-1", {
    target: THREAD,
    messages: seqs.map((seq) => ({ seq, message_id: `m-${seq}`, channel_type: "thread", channel_name: "abcd1234", parent_channel_name: "general", parent_channel_type: "channel" })),
    source: "thread_join_context_rendered",
    contextId,
  });
  ledger.recordConsumed("agent-1", {
    messages: [{ seq: 50, message_id: "m-50", channel_type: "thread", channel_name: "abcd1234", parent_channel_name: "general", parent_channel_type: "channel" }],
    source: "stdin_idle_delivery",
    contextId,
  });
}

test("freshness view with a context signal counts only facts from the current context", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  renderThreadPackage(ledger, "ctx-1", [40, 41]);

  const before = ledger.freshnessView("agent-1", { contextId: "ctx-1" });
  assert.equal(before.getBoundary(THREAD), 41);
  assert.deepEqual(before.getExactSeenSeqs(THREAD), [40, 41, 50]);
  assert.equal(before.isModelSeen(THREAD, { seq: 50, message_id: "m-50" }), true);

  const afterCompaction = ledger.freshnessView("agent-1", { contextId: "ctx-2" });
  assert.equal(afterCompaction.getBoundary(THREAD), undefined, "the pre-compaction package no longer vouches for a send");
  assert.deepEqual(afterCompaction.getExactSeenSeqs(THREAD), []);
  assert.equal(afterCompaction.isModelSeen(THREAD, { seq: 50, message_id: "m-50" }), false);
  assert.equal(ledger.isModelSeen("agent-1", THREAD, { seq: 50, message_id: "m-50" }), true, "delivery suppression still knows the row was delivered");
  assert.equal(ledger.getBoundary("agent-1", THREAD), 41);

  renderThreadPackage(ledger, "ctx-2", [48, 49]);
  const fresh = ledger.freshnessView("agent-1", { contextId: "ctx-2" });
  assert.equal(fresh.getBoundary(THREAD), 49);
  assert.deepEqual(fresh.getExactSeenSeqs(THREAD), [48, 49, 50], "only what was rendered in this context");
  assert.equal(ledger.freshnessView("agent-1", { contextId: "ctx-1" }).getBoundary(THREAD), undefined, "a context never comes back");
});

test("freshness view without a context signal keeps today's process-wide evidence", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  renderThreadPackage(ledger, "ctx-1", [40, 41]);
  assert.equal(ledger.freshnessView("agent-1", undefined).getBoundary(THREAD), 41);
});

test("freshness view with a signal but an unknown id gives no evidence", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  renderThreadPackage(ledger, "ctx-1", [40, 41]);
  const view = ledger.freshnessView("agent-1", { contextId: null });
  assert.equal(view.getBoundary(THREAD), undefined, "a compaction whose id could not be published must not reuse old evidence");
  assert.deepEqual(view.getExactSeenSeqs(THREAD), []);
});

test("facts recorded without a context id are no evidence once one is published", () => {
  const unstamped = new AgentVisibleDeliveryLedger();
  renderThreadPackage(unstamped, undefined, [40, 41]);
  assert.equal(unstamped.freshnessView("agent-1", { contextId: "ctx-1" }).getBoundary(THREAD), undefined);
  assert.equal(unstamped.getBoundary("agent-1", THREAD), 41);
});

test("clearAgent drops the context scope too", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  renderThreadPackage(ledger, "ctx-1", [40, 41]);
  ledger.clearAgent("agent-1");
  assert.equal(ledger.freshnessView("agent-1", { contextId: "ctx-1" }).getBoundary(THREAD), undefined);
});

// #wg-ax:#6: a notice that showed a message whole is freshness evidence only.
test("a whole notice preview counts for freshness but never for delivery dedup or as a boundary", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const previewed = pendingMessage({ message_id: "m-50", seq: 50, content: "Please hold the rollout." });
  ledger.recordWholePreviewSeen("agent-1", { messages: [previewed] });

  const view = ledger.freshnessView("agent-1", undefined);
  assert.deepEqual(view.getExactSeenSeqs("#general"), [50], "a reply to #general is not held for it");
  assert.equal(view.isModelSeen("#general", previewed), true);
  assert.equal(view.getBoundary("#general"), undefined, "never a boundary");
  assert.equal(ledger.isModelSeen("agent-1", "#general", previewed), false, "a redelivery is not dropped as consumed");
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#general"), []);
  assert.equal(ledger.getMessageIdSet("agent-1", "#general"), undefined);

  ledger.recordConsumed("agent-1", { messages: [pendingMessage({ message_id: "m-40", seq: 40 })], source: "agent_api_history" });
  assert.deepEqual(ledger.freshnessView("agent-1", undefined).getExactSeenSeqs("#general"), [40, 50], "merged with consumed seqs");

  ledger.clearAgent("agent-1");
  assert.deepEqual(ledger.freshnessView("agent-1", undefined).getExactSeenSeqs("#general"), []);
});

// A hold's cut preview (held_cut_preview_unseen_v0) is not the message: it
// vouches for the held call's rerun, never for delivery, and a preflight must
// not consume it. A whole preview of the same message later outranks it.
test("a cut hold preview counts for freshness only and stays cut-only until shown whole or consumed", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const cut = pendingMessage({ message_id: "m-70", seq: 70, content: "x".repeat(500) });
  ledger.recordCutPreviewShown("agent-1", { target: "#general", messages: [cut], contextId: "ctx-1" });

  const view = ledger.freshnessView("agent-1", { contextId: "ctx-1" });
  assert.equal(view.isModelSeen("#general", cut), true, "the rerun is not held for it");
  assert.deepEqual(view.getExactSeenSeqs("#general"), [70]);
  assert.equal(view.getBoundary("#general"), undefined, "never a boundary");
  assert.equal(ledger.isModelSeen("agent-1", "#general", cut), false, "not consumed: delivery still hands it over");
  assert.equal(ledger.isCutPreviewOnly("agent-1", "#general", cut), true);

  ledger.recordWholePreviewSeen("agent-1", { messages: [cut] });
  assert.equal(ledger.isCutPreviewOnly("agent-1", "#general", cut), false, "a whole preview showed all of it");

  const other = pendingMessage({ message_id: "m-71", seq: 71 });
  ledger.recordCutPreviewShown("agent-1", { messages: [other] });
  assert.equal(ledger.isCutPreviewOnly("agent-1", "#general", other), true);
  ledger.recordConsumed("agent-1", { target: "#general", messages: [other], source: "spawn_wake_message" });
  assert.equal(ledger.isCutPreviewOnly("agent-1", "#general", other), false, "delivered in full");
});

test("a whole notice preview recorded under a context stops counting after the context changes", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const previewed = pendingMessage({ message_id: "m-60", seq: 60 });
  ledger.recordWholePreviewSeen("agent-1", { messages: [previewed], contextId: "ctx-1" });
  assert.deepEqual(ledger.freshnessView("agent-1", { contextId: "ctx-1" }).getExactSeenSeqs("#general"), [60]);
  assert.equal(ledger.freshnessView("agent-1", { contextId: "ctx-1" }).isModelSeen("#general", previewed), true);

  ledger.recordConsumed("agent-1", { messages: [pendingMessage({ message_id: "m-61", seq: 61 })], source: "agent_api_history", contextId: "ctx-2" });
  const afterCompaction = ledger.freshnessView("agent-1", { contextId: "ctx-2" });
  assert.deepEqual(afterCompaction.getExactSeenSeqs("#general"), [61], "the preview left the model's context");
  assert.equal(afterCompaction.isModelSeen("#general", previewed), false);
});

test("AgentVisibleDeliveryLedger counts messages the model had already seen before the batch", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const thread = { channel_type: "thread", channel_name: "thread-aaaabbbb", parent_channel_name: "general", parent_channel_type: "channel" };

  const delivered = ledger.recordConsumed("agent-1", {
    messages: [{ ...thread, seq: 10, message_id: "m-10" }, { ...thread, seq: 11, message_id: "m-11" }],
    source: "thread_join_context_rendered",
    contextId: "ctx-1",
  });
  assert.equal(delivered?.alreadySeenCount, 0, "a batch never counts itself");

  const reread = ledger.recordConsumed("agent-1", {
    target: "#general:aaaabbbb",
    messages: [{ ...thread, seq: 9, message_id: "m-9" }, { ...thread, seq: 10, message_id: "m-10" }, { ...thread, seq: 11, message_id: "m-11" }],
    source: "agent_api_history",
    contextId: "ctx-1",
  });
  assert.equal(reread?.alreadySeenCount, 2, "the re-read repeats the two delivered messages and adds one");

  const afterCompaction = ledger.recordConsumed("agent-1", {
    target: "#general:aaaabbbb",
    messages: [{ ...thread, seq: 10, message_id: "m-10" }],
    source: "agent_api_history",
    contextId: "ctx-2",
  });
  assert.equal(afterCompaction?.alreadySeenCount, 0, "a new context no longer holds what the old one saw");
});

test("isThreadVisibleTarget recognises channel and DM threads but not task refs", () => {
  assert.equal(isThreadVisibleTarget("#general:aaaabbbb"), true);
  assert.equal(isThreadVisibleTarget("dm:@richard:aaaabbbb"), true);
  assert.equal(isThreadVisibleTarget("#general"), false);
  assert.equal(isThreadVisibleTarget("dm:@richard"), false);
  assert.equal(isThreadVisibleTarget("#general:#7"), false);
  assert.equal(isThreadVisibleTarget("agent-event:aaaabbbb"), false);
});

test("learnConversationId files every spelling's facts under the conversation, moving what was filed before", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const conversationId = "11111111-2222-4333-8444-555555555555";
  const thread = { channel_type: "thread", channel_name: "aaaabbbb", parent_channel_type: "channel", parent_channel_name: "general" };
  // Booked before the id was known, under two spellings, in a context and process-wide.
  ledger.recordConsumed("agent-1", { messages: [{ ...thread, seq: 5, message_id: "m-5" }], source: "agent_api_inbox_read", contextId: "ctx-1" });
  ledger.recordConsumed("agent-1", {
    target: "#General:aaaabbbb",
    messages: [{ seq: 6, message_id: "m-6" }],
    source: "agent_api_history",
    contextId: "ctx-1",
  });
  ledger.learnConversationId("agent-1", conversationId, ["#general:aaaabbbb", "#General:aaaabbbb", "#general:aaaabbbb-cccc-dddd-eeee-ffffffffffff"]);
  ledger.recordConsumed("agent-1", { messages: [{ ...thread, seq: 7, message_id: "msg00007" }], source: "agent_api_inbox_read", contextId: "ctx-1" });

  const full = "#general:aaaabbbb-cccc-dddd-eeee-ffffffffffff";
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", full), [5, 6, 7]);
  assert.deepEqual(ledger.freshnessView("agent-1", { contextId: "ctx-1" }).getExactSeenSeqs(full), [5, 6, 7]);
  assert.deepEqual(ledger.freshnessView("agent-1", undefined).getExactSeenSeqs("#General:aaaabbbb"), [5, 6, 7]);
  assert.equal(ledger.isModelSeen("agent-1", full, { message_id: "m-6" }), true);
  // An unknown spelling stays on its own key.
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#GENERAL:aaaabbbb"), []);
  // A reply seen in the thread is still found by the thread's name.
  assert.equal(ledger.threadTargetOfMessage("agent-1", "#general", "msg00007"), "#general:aaaabbbb");

  ledger.clearAgent("agent-1");
  ledger.recordConsumed("agent-1", { messages: [{ ...thread, seq: 8, message_id: "m-8" }], source: "agent_api_inbox_read" });
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", full), [], "clearAgent forgets the spellings too");
});

test("recordConsumed with requestedTarget also books the page under the typed spelling", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const consumed = ledger.recordConsumed("agent-1", {
    requestedTarget: "dm:@alice",
    messages: [{ channel_type: "dm", channel_name: "alice~human", seq: 3, message_id: "m-3" }],
    source: "agent_api_inbox_read",
  });
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "dm:@alice"), [3]);
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "dm:@alice~human"), [3]);
  assert.equal(ledger.getBoundary("agent-1", "dm:@alice"), undefined, "exact facts only");
  assert.equal(consumed?.shouldSuppress(pendingMessage({ channel_type: "dm", channel_name: "alice~human", seq: 3, message_id: "m-3" })), true);
});

test("the typed requestedTarget gets exact facts only, even from a source that advances a boundary", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  ledger.recordConsumed("agent-1", {
    requestedTarget: "dm:@alice",
    messages: [{ channel_type: "dm", channel_name: "alice~human", seq: 9, message_id: "m-9" }],
    source: "verified_contiguous_content_consumption",
  });
  assert.equal(ledger.getBoundary("agent-1", "dm:@alice~human"), 9, "the conversation the message names moves its boundary");
  assert.equal(ledger.getBoundary("agent-1", "dm:@alice"), undefined, "the typed spelling never gets a boundary");
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "dm:@alice"), [9]);
});

test("a conversation is named by the Server's spelling even when the typed alias was learned first", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const full = "#general:aaaabbbb-cccc-4ddd-8eee-ffffffffffff";
  // The proxy's order: typed spelling first, then the Server's, then its name.
  ledger.learnConversationId("agent-1", "11111111-2222-4333-8444-555555555555", [full, "#general:aaaabbbb"], "#general:aaaabbbb");
  const thread = { channel_type: "thread", channel_name: "aaaabbbb", parent_channel_type: "channel", parent_channel_name: "general" };
  ledger.recordConsumed("agent-1", { messages: [{ ...thread, seq: 7, message_id: "msg00007" }], source: "agent_api_inbox_read" });

  const landing = ledger.threadTargetOfMessage("agent-1", "#general", "msg00007");
  assert.equal(landing, "#general:aaaabbbb");
  // A task write's attached context is booked under that landing: its rows' own metadata must match it.
  assert.doesNotThrow(() => ledger.recordConsumed("agent-1", {
    target: landing,
    messages: [{ ...thread, seq: 8, message_id: "msg00008" }],
    source: "server_held_context",
  }));
});

test("a spelling remapped to another conversation leaves the first one's facts behind", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const first = "11111111-2222-4333-8444-555555555555";
  const second = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  ledger.learnConversationId("agent-1", first, ["#general", "#General"]);
  ledger.recordConsumed("agent-1", {
    target: "#general",
    messages: [{ seq: 4, message_id: "m-4" }, { seq: 5, message_id: "m-5" }],
    source: "verified_contiguous_content_consumption",
  });
  assert.equal(ledger.getBoundary("agent-1", "#General"), 5);

  ledger.learnConversationId("agent-1", second, ["#general"]);
  assert.equal(ledger.getBoundary("agent-1", "#general"), undefined);
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#general"), []);
  assert.equal(ledger.getBoundary("agent-1", "#General"), 5, "a spelling still naming the first conversation keeps its facts");
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#General"), [4, 5]);

  // The last spelling leaves: the first conversation is forgotten, and learning it again starts empty.
  ledger.learnConversationId("agent-1", second, ["#General"]);
  ledger.learnConversationId("agent-1", first, ["#GENERAL"]);
  assert.equal(ledger.getBoundary("agent-1", "#GENERAL"), undefined);
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#GENERAL"), []);
});

test("moving preview facts to the conversation keeps a message shown whole under either spelling whole", () => {
  const ledger = new AgentVisibleDeliveryLedger();
  const message = pendingMessage({ channel_name: "general", seq: 9, message_id: "m-9" });
  ledger.recordCutPreviewShown("agent-1", { target: "#General", messages: [{ seq: 9, message_id: "m-9" }, { seq: 10, message_id: "m-10" }] });
  ledger.recordWholePreviewSeen("agent-1", { messages: [message] });
  assert.equal(ledger.isCutPreviewOnly("agent-1", "#General", message), true);

  ledger.learnConversationId("agent-1", "11111111-2222-4333-8444-555555555555", ["#General", "#general"]);
  assert.equal(ledger.isCutPreviewOnly("agent-1", "#General", message), false, "seen whole wins over cut");
  assert.equal(ledger.isCutPreviewOnly("agent-1", "#general", { seq: 10, message_id: "m-10" }), true, "only ever cut stays cut");
  assert.deepEqual(ledger.freshnessView("agent-1", undefined).getExactSeenSeqs("#general"), [9, 10]);
});

test("Agent Lounge: a message with lounge_agent_name is keyed by its lounge address", () => {
  const top = { channel_type: "channel", channel_name: "ops-lounge", lounge_agent_name: "ops" };
  assert.equal(formatProxyVisibleMessageTarget(top), "lounge:@ops");
  const thread = { channel_type: "thread", channel_name: "thread-abcd1234", parent_channel_type: "channel", parent_channel_name: "ops-lounge", lounge_agent_name: "ops" };
  assert.equal(formatProxyVisibleMessageTarget(thread), "lounge:@ops:abcd1234");
  const task = { ...thread, task_conversation_number: 7 };
  assert.equal(formatProxyVisibleMessageTarget(task), "lounge:@ops:#7");
  // No lounge name: the channel's own name, as before (an older Server).
  assert.equal(formatProxyVisibleMessageTarget({ channel_type: "channel", channel_name: "ops-lounge" }), "#ops-lounge");
  // A DM never becomes a lounge.
  assert.equal(formatProxyVisibleMessageTarget({ channel_type: "dm", channel_name: "ops", lounge_agent_name: "ops" }), "dm:@ops");
});

test("Agent Lounge: thread keys, parsed targets, attachment kinds and delegations", () => {
  assert.equal(isThreadVisibleTarget("lounge:@ops:abcd1234"), true);
  assert.equal(isThreadVisibleTarget("lounge:@ops"), false);
  assert.equal(isThreadVisibleTarget("lounge:@ops:#7"), false);

  // A read page of `lounge:@ops[:short]` whose rows carry no channel fields keys back to that address.
  const [top] = normalizeInboxVisibleMessages([{ id: "m1" }], "lounge:@ops");
  assert.equal(formatProxyVisibleMessageTarget(top!), "lounge:@ops");
  const [thread] = normalizeInboxVisibleMessages([{ id: "m2" }], "lounge:@ops:abcd1234");
  assert.equal(formatProxyVisibleMessageTarget(thread!), "lounge:@ops:abcd1234");

  assert.equal(classifySendAttachmentTargetKind("lounge:@ops"), "channel");
  assert.equal(classifySendAttachmentTargetKind("lounge:@ops:abcd1234"), "thread");
  assert.equal(classifySendAttachmentTargetKind("lounge:@ops:#7"), "task");

  assert.deepEqual(parseDelegationObject({ target: "lounge:@Ops:ABCD1234" }), { ok: true, object: { kind: "thread", target: "lounge:@ops:abcd1234", name: "lounge:@Ops:abcd1234" } });
  assert.deepEqual(parseDelegationObject({ target: "lounge:@ops" }), { ok: false, reason: "top_level" });
  assert.deepEqual(parseDelegationObject({ target: "lounge:@ops:#7", taskSourceMessageId: "deadbeef-0000" }), {
    ok: true,
    object: { kind: "task", target: "lounge:@ops:#7", sourceThread: "lounge:@ops:deadbeef" },
  });
});

// A held task write's span is kept like a held send's draft: for that write's
// own rerun, whatever the model context, for ten minutes.
test("AgentVisibleDeliveryLedger keeps a held write span for its own rerun for ten minutes", () => {
  let nowMs = 5_000;
  const ledger = new AgentVisibleDeliveryLedger({ now: () => nowMs });
  ledger.recordHeldWriteSpan("agent-1", { target: "#proj:#35", writeKey: "assign:35:@grace", seenUpToSeq: 140 });

  assert.equal(ledger.getHeldWriteSpan("agent-1", "#proj:#35", "assign:35:@grace"), 140);
  assert.equal(ledger.getHeldWriteSpan("agent-1", "#proj:#35", "claim:35"), undefined, "another write does not read it");
  assert.equal(ledger.getHeldWriteSpan("agent-1", "#proj:#36", "assign:35:@grace"), undefined, "another landing does not read it");
  assert.equal(ledger.getHeldWriteSpan("agent-2", "#proj:#35", "assign:35:@grace"), undefined);
  assert.equal(ledger.freshnessView("agent-1", undefined).getBoundary("#proj:#35"), undefined, "never freshness evidence for a send");

  nowMs += 10 * 60 * 1000;
  assert.equal(ledger.getHeldWriteSpan("agent-1", "#proj:#35", "assign:35:@grace"), 140);
  nowMs += 1;
  assert.equal(ledger.getHeldWriteSpan("agent-1", "#proj:#35", "assign:35:@grace"), undefined, "expired");

  // A later hold of the same write books it again; clearing the agent drops it.
  ledger.recordHeldWriteSpan("agent-1", { target: "#proj:#35", writeKey: "assign:35:@grace", seenUpToSeq: 150 });
  assert.equal(ledger.getHeldWriteSpan("agent-1", "#proj:#35", "assign:35:@grace"), 150);
  ledger.clearAgent("agent-1");
  assert.equal(ledger.getHeldWriteSpan("agent-1", "#proj:#35", "assign:35:@grace"), undefined);
});
