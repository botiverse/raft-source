import assert from "node:assert/strict";
import type { Channel } from "../src/store/channelStore";

const mem = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => mem.get(key) ?? null,
    setItem: (key: string, value: string) => void mem.set(key, value),
    removeItem: (key: string) => void mem.delete(key),
    clear: () => mem.clear(),
    key: () => null,
    length: 0,
  } as Storage,
  configurable: true,
});

const { canForwardToTarget, getForwardTargets } = await import("../src/components/message/ForwardComposerDialog");
const { forwardRequestFailureMessage } = await import("../src/components/message/forwardComposerModel");

function channel(overrides: Partial<Channel> & { id: string; name: string }): Channel {
  return {
    id: overrides.id,
    name: overrides.name,
    description: null,
    type: "channel",
    createdAt: "2026-06-30T00:00:00.000Z",
    archivedAt: null,
    archivedByUserId: null,
    joined: true,
    ...overrides,
  } as Channel;
}

test("forward composer only offers active sendable destinations", () => {
  assert.equal(canForwardToTarget(channel({ id: "active", name: "active", joined: true })), true);
  assert.equal(canForwardToTarget(channel({ id: "private", name: "private", type: "private", joined: true })), true);
  assert.equal(canForwardToTarget(channel({ id: "joint", name: "joint", type: "joint", joined: true })), true);
  assert.equal(canForwardToTarget(channel({ id: "dm", name: "Ada", type: "dm", joined: false })), true);

  assert.equal(
    canForwardToTarget(channel({ id: "archived", name: "archived", archivedAt: "2026-06-30T01:00:00.000Z" })),
    false,
    "archived channels are visible elsewhere for history but are not forward destinations",
  );
  assert.equal(
    canForwardToTarget(channel({ id: "unjoined", name: "unjoined", joined: false })),
    false,
    "unjoined channels are not sendable destinations",
  );
  assert.equal(
    canForwardToTarget(channel({ id: "frozen-joint", name: "frozen-joint", type: "joint", externalFreezeAt: "2026-06-30T00:00:00.000Z" })),
    false,
    "channels this server is frozen out of are read-only destinations",
  );
  assert.equal(
    canForwardToTarget(channel({ id: "thread", name: "thread", type: "thread", joined: true })),
    false,
    "thread forwarding is a separate surface and not a destination in this picker",
  );
});

test("forward composer lists destinations once in recent order", () => {
  const alpha = channel({ id: "alpha", name: "alpha", joined: true, createdAt: "2026-06-30T00:00:00.000Z" });
  const beta = channel({ id: "beta", name: "beta", joined: true, createdAt: "2026-06-30T00:01:00.000Z" });
  const gamma = channel({ id: "gamma", name: "gamma", type: "private", joined: true, createdAt: "2026-06-30T00:02:00.000Z" });
  const delta = channel({ id: "delta", name: "delta", type: "joint", joined: true, createdAt: "2026-06-30T00:03:00.000Z" });
  const erin = channel({
    id: "dm-erin",
    name: "Erin",
    type: "dm",
    peerName: "erin",
    peerDisplayName: "Erin",
    joined: false,
    createdAt: "2026-06-30T00:04:00.000Z",
  });
  const frank = channel({
    id: "dm-frank",
    name: "Frank",
    type: "dm",
    peerName: "frank",
    peerDisplayName: "Frank",
    joined: false,
    createdAt: "2026-06-30T00:05:00.000Z",
  });

  const targets = getForwardTargets([alpha, beta, gamma, delta], [erin, frank], "", {
    alpha: "2026-06-30T00:10:00.000Z",
    beta: "2026-06-30T00:14:00.000Z",
    gamma: "2026-06-30T00:11:00.000Z",
    delta: "2026-06-30T00:13:00.000Z",
    "dm-erin": "2026-06-30T00:15:00.000Z",
    "dm-frank": "2026-06-30T00:12:00.000Z",
  });

  assert.deepEqual(targets.map((target) => target.id), ["dm-erin", "beta", "delta", "dm-frank", "gamma", "alpha"]);
  assert.equal(new Set(targets.map((target) => target.id)).size, targets.length);
});

test("Forward diagnostics do not change the existing user-facing failure mapping", () => {
  const formatMessage = ({ id }: { id: string }) => id;
  assert.equal(
    forwardRequestFailureMessage({ response: { data: { code: "source_not_found" } } }, formatMessage as never),
    "message.forwardComposer.sourceNotFound",
  );
  // A source behind the Free plan's history window says so; retrying would fail the same way.
  assert.equal(
    forwardRequestFailureMessage({ response: { data: { code: "history_limited" } } }, formatMessage as never),
    "message.forwardComposer.historyLimited",
  );
  // More than 20 messages: the Server's too_many_messages reads as the cap, not as an uncertain outcome.
  assert.equal(
    forwardRequestFailureMessage({ response: { status: 400, data: { code: "too_many_messages" } } }, formatMessage as never),
    "message.forwardComposer.tooManyMessages",
  );
  for (const error of [
    new Error("network"),
    { response: { status: 401, data: {} } },
    { response: { status: 409, data: { code: "authority_changed" } } },
    { response: { status: 500, data: {} } },
  ]) {
    assert.equal(
      forwardRequestFailureMessage(error, formatMessage as never),
      "message.forwardComposer.uncertainOutcome",
    );
  }
});

test("the forward toast names a Lounge and an agent's private chat as the picker rows do", async () => {
  const { forwardDeliveryLabel } = await import("../src/components/message/forwardViewInChat");
  const lounge = channel({ id: "lounge-1", name: "_lounge-agent-1", loungeAgentId: "agent-1" });
  const agentDm = channel({ id: "dm-1", name: "dm-1", type: "dm", peerType: "agent", peerId: "agent-1", peerName: "nova" });
  const humanDm = channel({ id: "dm-2", name: "dm-2", type: "dm", peerType: "user", peerId: "user-2", peerName: "mei" });
  const general = channel({ id: "c-general", name: "general" });
  const { channelDisplayName } = await import("../src/components/agent/channelDisplayName");
  const { createIntl } = await import("react-intl");
  const { mergedMessages } = await import("../src/i18n/messages");
  const { formatMessage } = createIntl({ locale: "en", defaultLocale: "en", messages: mergedMessages("en") });
  const nova = { id: "agent-1", name: "nova", displayName: "Nova" };
  const nameChannel = (c: Pick<Channel, "id" | "name" | "loungeAgentId">) => channelDisplayName(c, { formatMessage, agents: [nova] });
  const named = (c: Channel) => (c.id === "dm-1" ? "Nova (private chat)" : null);
  assert.equal(forwardDeliveryLabel({ destination: lounge, messageId: "m1" }, nameChannel, named), "Nova's Lounge");
  assert.equal(forwardDeliveryLabel({ destination: general, messageId: "m1" }, nameChannel, named), "#general");
  assert.equal(forwardDeliveryLabel({ destination: agentDm, messageId: "m1" }, nameChannel, named), "Nova (private chat)");
  assert.equal(forwardDeliveryLabel({ destination: humanDm, messageId: "m1" }, nameChannel, named), "DM");
  // Without names (Lounges off): a DM is "DM", as before; a Lounge is still its title.
  assert.equal(forwardDeliveryLabel({ destination: agentDm, messageId: "m1" }, nameChannel), "DM");
  assert.equal(forwardDeliveryLabel({ destination: lounge, messageId: "m1" }, nameChannel), "Nova's Lounge");
});

test("the Forward kind filter sorts each destination into private chat, channel, thread or task, and Lounge", async () => {
  const { channelForwardKind, forwardKindShown, searchTargetForwardKind } = await import("../src/components/message/forwardKinds");
  assert.equal(channelForwardKind(channel({ id: "c", name: "general" })), "channel");
  assert.equal(channelForwardKind(channel({ id: "p", name: "secret", type: "private" })), "channel");
  assert.equal(channelForwardKind(channel({ id: "d", name: "d", type: "dm", peerType: "user" })), "private");
  assert.equal(channelForwardKind(channel({ id: "a", name: "a", type: "dm", peerType: "agent" })), "private");
  assert.equal(channelForwardKind(channel({ id: "l", name: "_lounge-x", loungeAgentId: "agent-1" })), "lounge");
  const target = (type: "channel" | "dm" | "human" | "agent" | "thread" | "task") => ({ type }) as never;
  assert.equal(searchTargetForwardKind(target("agent")), "private");
  assert.equal(searchTargetForwardKind(target("human")), "private");
  assert.equal(searchTargetForwardKind(target("task")), "conversation");
  assert.equal(searchTargetForwardKind(target("channel")), "channel");
  // No kind chosen shows every kind; chosen kinds show only themselves.
  assert.equal(forwardKindShown([], "lounge"), true);
  assert.equal(forwardKindShown(["private", "lounge"], "lounge"), true);
  assert.equal(forwardKindShown(["private", "lounge"], "channel"), false);
});

test("two named kinds are listed with each locale's list mark, never joined with \"and\"", async () => {
  const { zhCn } = await import("../src/i18n/messages/zh-cn");
  const { zhTw } = await import("../src/i18n/messages/zh-tw");
  const { en } = await import("../src/i18n/messages/en");
  assert.equal(zhCn["message.forwardComposer.kindFilterList"], "{first}、{second}");
  assert.equal(zhTw["message.forwardComposer.kindFilterList"], "{first}、{second}");
  assert.equal(en["message.forwardComposer.kindFilterList"], "{first}, {second}");
});
