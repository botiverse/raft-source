import assert from "node:assert/strict";
import type { AgentMessage } from "./index";
import {
  DELETED_HELD_MESSAGE_PLACEHOLDER,
  UNAVAILABLE_HELD_MESSAGE_PLACEHOLDER,
  agentMessageReferencesMessageId,
  applyInboxMessageMutation,
  collectHeldInboxMessageRefs,
  isNonConversationSystemNotice,
  normalizeAgentInboxPurgeFilter,
} from "./agentInboxMessageMutations";

function sampleMessage(overrides: Partial<AgentMessage> = {}): AgentMessage {
  return {
    channel_id: "ch-1",
    channel_name: "general",
    channel_type: "channel",
    sender_id: "user-1",
    sender_name: "alice",
    sender_type: "human",
    content: "original text",
    timestamp: "2026-12-02T20:00:00.000Z",
    seq: 10,
    message_id: "msg-1",
    ...overrides,
  };
}

test("applyInboxMessageMutation drops matching channelIds and messageIds", () => {
  const msg = sampleMessage();
  assert.deepEqual(
    applyInboxMessageMutation(msg, normalizeAgentInboxPurgeFilter({ channelIds: ["ch-1"] })),
    { kind: "drop" },
  );
  assert.deepEqual(
    applyInboxMessageMutation(msg, normalizeAgentInboxPurgeFilter({ channelIds: [], messageIds: ["msg-1"] })),
    { kind: "drop" },
  );
  assert.deepEqual(
    applyInboxMessageMutation(msg, normalizeAgentInboxPurgeFilter({ channelIds: [], messageIds: ["msg-other"] })),
    { kind: "keep" },
  );
});

test("applyInboxMessageMutation replaces edited content and edited_at in place without mutating input", () => {
  const msg = sampleMessage();
  const filter = normalizeAgentInboxPurgeFilter({
    channelIds: [],
    messageUpdates: [{ messageId: "msg-1", content: "edited text", editedAt: "2026-12-02T20:01:00.000Z" }],
  });
  const outcome = applyInboxMessageMutation(msg, filter);
  assert.equal(outcome.kind, "update");
  if (outcome.kind === "update") {
    assert.equal(outcome.message.content, "edited text");
    assert.equal(outcome.message.edited_at, "2026-12-02T20:01:00.000Z");
    assert.equal(outcome.message.seq, 10);
  }
  assert.equal(msg.content, "original text");
});

test("applyInboxMessageMutation drops take precedence over messageUpdates for the same messageId", () => {
  const msg = sampleMessage();
  const filter = normalizeAgentInboxPurgeFilter({
    channelIds: [],
    messageIds: ["msg-1"],
    messageUpdates: [{ messageId: "msg-1", content: "should not apply" }],
  });
  assert.deepEqual(applyInboxMessageMutation(msg, filter), { kind: "drop" });
});

test("applyInboxMessageMutation scrubs deleted entries and refreshes edited entries inside thread_join_context", () => {
  const msg = sampleMessage({
    message_id: "reply-2",
    thread_join_context: {
      reason: "mentioned",
      parent_target: "#general",
      thread_target: "#general:parent-1",
      suggested_read_history_target: "#general:parent-1",
      parent_message: {
        message_id: "parent-1",
        sender_name: "alice",
        sender_type: "human",
        content: "secret parent",
        timestamp: "2026-12-02T19:59:00.000Z",
        edited_at: "2026-12-02T19:59:30.000Z",
      },
      recent_messages: [
        {
          message_id: "reply-1",
          sender_name: "bob",
          sender_type: "human",
          content: "old reply",
          timestamp: "2026-12-02T19:59:45.000Z",
        },
      ],
      history_truncated: false,
    },
  });

  assert.equal(agentMessageReferencesMessageId(msg, "parent-1"), true);
  assert.equal(agentMessageReferencesMessageId(msg, "reply-1"), true);
  assert.equal(agentMessageReferencesMessageId(msg, "unrelated"), false);

  const deletedOutcome = applyInboxMessageMutation(msg, normalizeAgentInboxPurgeFilter({
    channelIds: [],
    messageIds: ["parent-1"],
    deletedAt: "2026-12-02T20:02:00.000Z",
  }));
  assert.equal(deletedOutcome.kind, "update");
  if (deletedOutcome.kind === "update") {
    assert.equal(deletedOutcome.message.thread_join_context?.parent_message.content, DELETED_HELD_MESSAGE_PLACEHOLDER);
    assert.equal(deletedOutcome.message.thread_join_context?.parent_message.deleted_at, "2026-12-02T20:02:00.000Z");
    assert.equal(deletedOutcome.message.thread_join_context?.parent_message.edited_at, undefined);
    assert.equal(deletedOutcome.message.thread_join_context?.recent_messages[0]?.content, "old reply");
  }

  const editedOutcome = applyInboxMessageMutation(msg, normalizeAgentInboxPurgeFilter({
    channelIds: [],
    messageUpdates: [{ messageId: "reply-1", content: "new reply", editedAt: "2026-12-02T20:03:00.000Z" }],
  }));
  assert.equal(editedOutcome.kind, "update");
  if (editedOutcome.kind === "update") {
    assert.equal(editedOutcome.message.thread_join_context?.recent_messages[0]?.content, "new reply");
    assert.equal(editedOutcome.message.thread_join_context?.recent_messages[0]?.edited_at, "2026-12-02T20:03:00.000Z");
  }
});

test("applyInboxMessageMutation uses contextDropPlaceholder for non-delete drops and deletedAtByMessageId for deletions", () => {
  const msg = sampleMessage({
    message_id: "reply-2",
    thread_join_context: {
      reason: "mentioned",
      parent_target: "#general",
      thread_target: "#general:parent-1",
      suggested_read_history_target: "#general:parent-1",
      parent_message: {
        message_id: "parent-1",
        sender_name: "alice",
        sender_type: "human",
        content: "deleted parent",
        timestamp: "2026-12-02T19:59:00.000Z",
      },
      recent_messages: [
        {
          message_id: "reply-1",
          sender_name: "bob",
          sender_type: "human",
          content: "revoked reply",
          timestamp: "2026-12-02T19:59:45.000Z",
        },
      ],
      history_truncated: false,
    },
  });

  const outcome = applyInboxMessageMutation(msg, normalizeAgentInboxPurgeFilter({
    channelIds: [],
    messageIds: ["parent-1", "reply-1"],
    deletedAtByMessageId: { "parent-1": "2026-12-02T20:02:00.000Z" },
    contextDropPlaceholder: UNAVAILABLE_HELD_MESSAGE_PLACEHOLDER,
  }));
  assert.equal(outcome.kind, "update");
  if (outcome.kind === "update") {
    assert.equal(outcome.message.thread_join_context?.parent_message.content, DELETED_HELD_MESSAGE_PLACEHOLDER);
    assert.equal(outcome.message.thread_join_context?.parent_message.deleted_at, "2026-12-02T20:02:00.000Z");
    assert.equal(outcome.message.thread_join_context?.recent_messages[0]?.content, UNAVAILABLE_HELD_MESSAGE_PLACEHOLDER);
    assert.equal(outcome.message.thread_join_context?.recent_messages[0]?.deleted_at, undefined);
  }
});

test("applyInboxMessageMutation dropWithoutMessageId drops id-less held messages fail-closed", () => {
  const withoutId = sampleMessage({ message_id: undefined });
  const withId = sampleMessage({ message_id: "msg-keep" });
  const filter = normalizeAgentInboxPurgeFilter({ dropWithoutMessageId: true });
  assert.deepEqual(applyInboxMessageMutation(withoutId, filter), { kind: "drop" });
  assert.deepEqual(applyInboxMessageMutation(withId, filter), { kind: "keep" });
});

test("collectHeldInboxMessageRefs collects unique direct and thread_join_context refs", () => {
  const refs = collectHeldInboxMessageRefs([
    sampleMessage({
      message_id: "reply-2",
      channel_id: "thread-1",
      thread_join_context: {
        reason: "mentioned",
        parent_target: "#general",
        thread_target: "#general:parent-1",
        suggested_read_history_target: "#general:parent-1",
        parent_message: {
          message_id: "parent-1",
          sender_name: "alice",
          sender_type: "human",
          content: "parent",
          timestamp: "2026-12-02T19:59:00.000Z",
        },
        recent_messages: [
          {
            message_id: "reply-1",
            sender_name: "bob",
            sender_type: "human",
            content: "reply 1",
            timestamp: "2026-12-02T19:59:30.000Z",
          },
          {
            message_id: "reply-2",
            sender_name: "alice",
            sender_type: "human",
            content: "reply 2",
            timestamp: "2026-12-02T20:00:00.000Z",
          },
        ],
        history_truncated: false,
      },
    }),
    sampleMessage({ message_id: "reply-1", channel_id: "thread-1" }),
    sampleMessage({ message_id: undefined, channel_id: "ch-2" }),
  ]);
  assert.deepEqual(refs, [
    { messageId: "reply-2", channelId: "thread-1" },
    { messageId: "parent-1" },
    { messageId: "reply-1", channelId: "thread-1" },
  ]);
});

test("isNonConversationSystemNotice allows only audited non-conversation system notices and rejects conversation/unknown items", () => {
  const allowedCases: AgentMessage[] = [
    sampleMessage({ sender_type: "system", message_id: undefined, non_conversation_notice: true, channel_id: "ch-1", content: "You were removed" }),
    sampleMessage({ sender_type: "system", message_id: undefined, channel_id: "action-cards", content: "one-time secret" }),
    sampleMessage({ sender_type: "system", message_id: "delivery-hold-owed-a1-123", channel_id: "delivery-hold", content: "check inbox" }),
    sampleMessage({ sender_type: "system", message_id: "onboarding-owner-facts-s1", channel_id: "onboarding-context", content: "owner facts" }),
    sampleMessage({ sender_type: "system", message_id: "runtime-profile-daemon-release-v1", channel_id: "system", content: "daemon upgraded" }),
    sampleMessage({ sender_type: "system", message_id: "opener-v2-ledger-s1", channel_id: "ch-1", content: "opener" }),
    sampleMessage({ sender_type: "system", message_id: "all-greeting-s1-a1", channel_id: "ch-1", content: "greet #all" }),
  ];
  for (const msg of allowedCases) {
    assert.equal(isNonConversationSystemNotice(msg), true, `expected allowed: ${msg.message_id ?? msg.channel_id}`);
  }

  const rejectedCases: AgentMessage[] = [
    // Human or agent messages never qualify even if id-less or tagged.
    sampleMessage({ sender_type: "human", message_id: undefined, non_conversation_notice: true }),
    sampleMessage({ sender_type: "agent", message_id: undefined, channel_id: "action-cards" }),
    // Unknown id-less system message without explicit non_conversation_notice fails closed.
    sampleMessage({ sender_type: "system", message_id: undefined, channel_id: "ch-private-1" }),
    // Persisted UUID system message must still revalidate against `messages`.
    sampleMessage({ sender_type: "system", message_id: "11111111-2222-4333-8444-555555555555", non_conversation_notice: true }),
    // System message carrying quoted thread_join_context must never bypass revalidation.
    sampleMessage({
      sender_type: "system",
      message_id: undefined,
      non_conversation_notice: true,
      thread_join_context: {
        reason: "mentioned",
        parent_target: "#general",
        thread_target: "#general:parent-1",
        suggested_read_history_target: "#general:parent-1",
        parent_message: {
          message_id: "parent-1",
          sender_name: "alice",
          sender_type: "human",
          content: "quoted",
          timestamp: "2026-12-02T19:59:00.000Z",
        },
        recent_messages: [],
        history_truncated: false,
      },
    }),
    // Third-party / system app events must always revalidate via `third_party_event`.
    sampleMessage({
      sender_type: "system",
      message_id: "22222222-3333-4444-8555-666666666666",
      non_conversation_notice: true,
      third_party_event: {
        id: "22222222-3333-4444-8555-666666666666",
        kind: "notification",
        client_id: "system.reaction-notices",
        client_name: "system.reaction-notices",
        payload_hash: "0".repeat(64),
        payload: {},
        expires_at: "2026-12-03T00:00:00.000Z",
        source: { client_id: "system.reaction-notices", client_name: "system.reaction-notices", oauth_client_id: "system.reaction-notices", resource: "urn:raft:test" },
      },
    }),
  ];
  for (const msg of rejectedCases) {
    assert.equal(isNonConversationSystemNotice(msg), false);
  }
});

test("collectHeldInboxMessageRefs tags third_party_event items and skips non-conversation system notices", () => {
  const eventId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const refs = collectHeldInboxMessageRefs([
    sampleMessage({ sender_type: "system", message_id: undefined, non_conversation_notice: true, channel_id: "ch-1" }),
    sampleMessage({ sender_type: "system", message_id: "delivery-hold-owed-a1-1", channel_id: "delivery-hold" }),
    sampleMessage({
      sender_type: "third_party_app",
      channel_id: "third-party-agent-events:agent-1",
      message_id: eventId,
      third_party_event: {
        id: eventId,
        kind: "notification",
        client_id: "stamp",
        client_name: "Stamp",
        payload_hash: "0".repeat(64),
        payload: {},
        expires_at: "2026-12-03T00:00:00.000Z",
        source: { client_id: "stamp", client_name: "Stamp", oauth_client_id: "oauth-1", resource: "urn:raft:test" },
      },
    }),
    sampleMessage({ message_id: "msg-chat-1", channel_id: "ch-1" }),
  ]);
  assert.deepEqual(refs, [
    { messageId: eventId, kind: "third_party_event" },
    { messageId: "msg-chat-1", channelId: "ch-1" },
  ]);

  // dropWithoutMessageId keeps non-conversation system notices while dropping unverifiable id-less chat messages.
  const filter = normalizeAgentInboxPurgeFilter({ dropWithoutMessageId: true });
  assert.deepEqual(
    applyInboxMessageMutation(sampleMessage({ sender_type: "system", message_id: undefined, non_conversation_notice: true }), filter),
    { kind: "keep" },
  );
  assert.deepEqual(
    applyInboxMessageMutation(sampleMessage({ sender_type: "human", message_id: undefined }), filter),
    { kind: "drop" },
  );
});
