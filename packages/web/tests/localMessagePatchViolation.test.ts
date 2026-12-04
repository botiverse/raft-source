import assert from "node:assert/strict";
import {
  applyLocalMessagePatch,
  subscribeMessageUpdated,
} from "../src/store/messageUpdatedApply";
import {
  applyThreadParentMessagePatch,
  mergeThreadMessageUpdates,
} from "../src/features/thread/threadMessages";
import { useMessageStore } from "../src/store/messageStore";
import type { Message } from "../src/store/messageStore";
import {
  __resetStateViolationCoalescerForTest,
  __setStateViolationEmitterForTest,
} from "../src/utils/stateViolationTrace";

if (typeof globalThis.localStorage?.getItem !== "function") {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      clear() {},
      get length() {
        return 0;
      },
      getItem() {
        return null;
      },
      key() {
        return null;
      },
      removeItem() {},
      setItem() {},
    },
  });
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-550e8400-e29b-41d4-a716-446655440000",
    channelId: "ch-secret-uuid",
    senderType: "agent",
    senderId: "agent-1",
    senderName: "Bot",
    messageType: "chat",
    content: "Confidential user prompt text",
    createdAt: "2026-11-23T00:00:00.000Z",
    ...overrides,
  };
}

let captured: Array<{ name: string; attrs: Record<string, unknown> }> = [];

beforeEach(() => {
  captured = [];
  __resetStateViolationCoalescerForTest();
  __setStateViolationEmitterForTest(((name, attrs) => {
    captured.push({ name, attrs: structuredClone(attrs ?? {}) });
  }) as never);
  useMessageStore.setState({ channelMessages: {}, messages: [] });
});

afterEach(() => {
  __setStateViolationEmitterForTest(null);
  __resetStateViolationCoalescerForTest();
  useMessageStore.setState({ channelMessages: {}, messages: [] });
});

test("emits coalesced slock.state.violation on unexpected local_message_patch_miss without IDs or content", () => {
  const matched = applyLocalMessagePatch(
    {
      id: "msg-550e8400-e29b-41d4-a716-446655440000",
      channelId: "ch-secret-uuid",
      content: "Top secret body",
    },
    { source: "action_card", nowMs: 1_000 },
  );

  assert.equal(matched, false);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.name, "slock.state.violation");
  assert.deepEqual(captured[0]!.attrs, {
    key: {
      domain: "messages",
      entityId: "none",
      violationKind: "local_message_patch_miss",
      epoch: "action_card",
      same_activity: false,
      same_detail_kind: false,
      same_detail_presence: false,
      same_detail_bucket: false,
    },
    meta: {
      count: 1,
      event: "local_message_patch:action_card",
      outcomeDetail: "local_message_patch_miss;source=action_card;subscribers=0",
    },
  });

  const serialized = JSON.stringify(captured);
  assert.equal(serialized.includes("550e8400"), false, "must not leak message id");
  assert.equal(serialized.includes("ch-secret-uuid"), false, "must not leak channel id");
  assert.equal(serialized.includes("Top secret body"), false, "must not leak message content");

  // Repeated misses across distinct message IDs within the 60s window coalesce into meta.count.
  applyLocalMessagePatch({ id: "msg-2", channelId: "ch-2" }, { source: "action_card", nowMs: 5_000 });
  applyLocalMessagePatch({ id: "msg-3", channelId: "ch-3" }, { source: "action_card", nowMs: 10_000 });
  assert.equal(captured.length, 1);

  applyLocalMessagePatch({ id: "msg-4", channelId: "ch-4" }, { source: "action_card", nowMs: 62_000 });
  assert.equal(captured.length, 2);
  assert.equal((captured[1]!.attrs.meta as { count: number }).count, 3);
});

test("does not emit slock.state.violation when patch hits channelMessages, visible messages, thread parent, or thread replies", () => {
  // 1. Hit in channelMessages bucket (including idempotent repeat patch where fields did not change)
  const stored = makeMessage({ id: "m-bucket", channelId: "ch-1", content: "same" });
  useMessageStore.setState({ channelMessages: { "ch-1": [stored] }, messages: [] });
  assert.equal(applyLocalMessagePatch({ id: "m-bucket", channelId: "ch-1", content: "same" }, { source: "action_card" }), true);
  assert.equal(captured.length, 0);

  // 2. Hit in active visible messages list
  useMessageStore.setState({ channelMessages: {}, messages: [makeMessage({ id: "m-visible", channelId: "ch-2" })] });
  assert.equal(applyLocalMessagePatch({ id: "m-visible", channelId: "ch-2", content: "updated" }, { source: "action_card" }), true);
  assert.equal(captured.length, 0);

  // 3. Hit in uncached ThreadPanel parent subscription (applyThreadParentMessagePatch)
  useMessageStore.setState({ channelMessages: {}, messages: [] });
  let localParent: Message | null = makeMessage({ id: "m-parent", channelId: "uncached-parent" });
  const unsubParent = subscribeMessageUpdated((patch) => {
    applyThreadParentMessagePatch("m-parent", patch, (next) => {
      localParent = typeof next === "function" ? next(localParent) : next;
    });
  });
  try {
    assert.equal(
      applyLocalMessagePatch({ id: "m-parent", channelId: "uncached-parent", content: "patched" }, { source: "action_card" }),
      true,
    );
    assert.equal(captured.length, 0);
  } finally {
    unsubParent();
  }

  // 4. Hit in uncached ThreadPanel reply timeline subscription (mergeThreadMessageUpdates)
  let localReplies: Message[] = [makeMessage({ id: "m-reply", channelId: "thread-ch-1", seq: 1 })];
  const unsubReplies = subscribeMessageUpdated((patch) => {
    if (patch.channelId !== "thread-ch-1") return;
    localReplies = mergeThreadMessageUpdates(localReplies, [patch]);
  });
  try {
    assert.equal(
      applyLocalMessagePatch({ id: "m-reply", channelId: "thread-ch-1", content: "patched" }, { source: "action_card" }),
      true,
    );
    assert.equal(captured.length, 0);
  } finally {
    unsubReplies();
  }
});

test("suppresses false positives when caller marks expectHit: false (e.g. unmounted action card)", () => {
  const matched = applyLocalMessagePatch(
    { id: "msg-unmounted", channelId: "ch-gone" },
    { source: "action_card", expectHit: false },
  );
  assert.equal(matched, false);
  assert.equal(captured.length, 0);
});
