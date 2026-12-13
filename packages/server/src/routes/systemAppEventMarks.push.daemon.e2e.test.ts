// A Raft system app's event from its stored row to what the agent is shown,
// on the push path (#wg-ax:#81, step 3): a message-change notice is queued by
// the real writer (queueMessageChangeNotices), claimed and built by the real
// delivery (deliverSystemAppAgentEvent, its delivery guard included), rendered
// as the orchestrator renders an app event before it writes `agent:deliver`
// (renderPushedMessages, called from sendAgentDeliveryWithAckRetry), sent
// through JSON as the socket frame is, and printed by the Computer's own
// writer of a delivery (the daemon's formatConcreteMessagesRuntimeInput).
//
// Not driven here: the orchestrator's queue and socket write between
// deliverMessage and the frame (it spreads the message, `{ ...msg, message }`),
// and the Computer's own path from the frame to that writer. A step in either
// that rebuilt the message field by field, leaving out `system_parts` or
// `third_party_event.system_app`, would silently print the event as before
// the marks (never wrongly: a reader frames an event only with both).
//
// The test lives in the server package because the daemon package does not
// import the server; server tests already import daemon sources directly.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, vi } from "vitest";
import { formatUtcTimestamp, type AgentMessage, type ServerToMachineMessage } from "@botiverse/raft-shared";
import { formatConcreteMessagesRuntimeInput } from "../../../daemon/src/agentRuntimeInput";
import { exampleStdinDriver } from "../../../daemon/src/axExampleFixtures";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agentChannelReadCursors, featureFlags } from "../db/schema";
import { renderPushedMessages } from "../services/agentFacingContent";
import { AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { INBOX_ITEMS_LAUNCH_AT_ENV } from "../services/inboxItemsLaunch";
import { queueMessageChangeNotices } from "../services/messageChangeNotices";
import { createMessage } from "../services/messageService";
import { deliverSystemAppAgentEvent } from "../services/systemAppAgentEvents";
import { seedThreadFixture } from "./channels.api.fixtures";

const test = createApiTest();

afterEach(() => vi.unstubAllEnvs());

test("a queued message-change notice, pushed: the frame carries the marker and the marks, and the Computer prints it framed", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  vi.stubEnv(INBOX_ITEMS_LAUNCH_AT_ENV, "2025-01-01T00:00:00Z");
  for (const key of [AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, "message_edit_delete_v0"]) {
    await getDb().insert(featureFlags).values({ key, randomizationUnit: "server", salt: "test", defaultEnabled: true })
      .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  }
  const db = getDb();
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "deploy at 14:00Z");
  const reply = await createMessage(f.parentChannelId, "agent", f.agentAId, "on it");
  await db.insert(agentChannelReadCursors).values({ agentId: f.agentAId, channelId: f.parentChannelId, lastReadSeq: source.seq })
    .onConflictDoUpdate({ target: [agentChannelReadCursors.agentId, agentChannelReadCursors.channelId], set: { lastReadSeq: source.seq } });
  const changedAt = new Date(Math.ceil(Date.now() / 1000) * 1000);
  const [event] = await db.transaction(tx => queueMessageChangeNotices(tx, {
    serverId: f.serverId, localChannelId: f.parentChannelId, storageChannelId: f.parentChannelId, messageId: source.id,
    seq: source.seq, actor: { type: "user", id: f.ownerId }, createdAt: source.createdAt, changedAt, change: "edited",
  }));
  assert.ok(event);
  // The agent replied to the message: the notice wakes it, so it is pushed.
  assert.equal(event.delivery, "wake");

  // The real delivery: claim, guard, build. Its deliverer is the orchestrator's deliverMessage; here, what that does to an app event's
  // message before the frame is written.
  let pushed: AgentMessage | undefined;
  const delivered = await deliverSystemAppAgentEvent({
    event,
    deliverer: {
      deliverMessage: async (agentId, message) => {
        [pushed] = await renderPushedMessages([message], agentId, f.serverId);
        return undefined as never;
      },
    },
  });
  assert.equal(delivered, true);
  assert.ok(pushed);
  // The socket frame, as JSON carries it.
  const frame = JSON.parse(JSON.stringify({ type: "agent:deliver", agentId: f.agentAId, message: pushed, seq: 1 } satisfies ServerToMachineMessage)) as Extract<ServerToMachineMessage, { type: "agent:deliver" }>;
  const message = frame.message;

  const id8 = source.id.slice(0, 8);
  const event8 = event.id.slice(0, 8);
  const at = formatUtcTimestamp(changedAt.toISOString());
  const lines = [
    `@owner edited msg=${id8} in #parent-room at ${at}. You may have read the earlier text, or may still be shown it.`,
    `To read it as it is now: raft message read --target "#parent-room" --around ${id8}`,
    "You acted on it:",
    `- your reply msg=${reply.id.slice(0, 8)} in #parent-room`,
    'Next: check whether these still hold. To correct the reply, say so in a new message: raft message send --target "#parent-room"',
  ];
  assert.equal(event.summary, lines.join("\n"));
  assert.equal(message.third_party_event?.system_app, "system.message-change-notices");
  assert.deepEqual(message.system_parts, [
    { kind: "raft", text: `System notification: ${lines[0]}` },
    ...lines.slice(1).map((line) => ({ kind: "raft", line: true, text: `\n${line}` })),
  ]);
  // What only the Server reads is in the row and not in the frame; the row's hash is the hash of the payload the frame carries.
  assert.equal(typeof (event.payload.app_event as { summaryFields?: { target?: unknown } }).summaryFields?.target, "string");
  assert.equal(JSON.stringify(frame).includes("summaryFields"), false);
  // The row's hash is of the payload as sent (without those fields), in the key order the writer built it in. The row gives the
  // payload back in the database's own key order (jsonb), as it does for every system app's event, so the hash is rebuilt here from
  // the writer's order.
  const sent = message.third_party_event!.payload as { readOnLegacyPull: boolean; currentTurnOnly: boolean; editWakeSpent: boolean; wakeForAction: boolean; app_event: Record<string, unknown> };
  const inWriterOrder = (appEvent: Record<string, unknown>) => ({
    readOnLegacyPull: sent.readOnLegacyPull, currentTurnOnly: sent.currentTurnOnly, editWakeSpent: sent.editWakeSpent, wakeForAction: sent.wakeForAction,
    app_event: { app: appEvent.app, kind: appEvent.kind, channelId: appEvent.channelId, messageId: appEvent.messageId, change: appEvent.change, actionChannelIds: appEvent.actionChannelIds, ...("summaryFields" in appEvent ? { summaryFields: appEvent.summaryFields } : {}) },
  });
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  assert.equal(event.payloadHash, sha(inWriterOrder(sent.app_event)));
  assert.notEqual(event.payloadHash, sha(inWriterOrder(event.payload.app_event as Record<string, unknown>)));

  // The Computer's writer of a delivery, in the frames writing: the event from its marks.
  const printed = (frames: boolean) => formatConcreteMessagesRuntimeInput([message], exampleStdinDriver, undefined, { frames }).split("\n\n")[1]!;
  assert.equal(printed(true), [
    `[target=agent-event:${event8} msg=${event8} time=${formatUtcTimestamp(event.createdAt.toISOString())} type=third_party_app frames=1] @system.message-change-notices: System notification: ${lines[0]}`,
    ...lines.slice(1).map((line) => `  ↳ ${line}`),
    `  ↳ Full data of this event: raft message read --target "agent-event:${event8}"`,
  ].join("\n"));
  // And in the writing from before the frames: one body, the bookkeeping lines (the row's hash among them), the payload as sent.
  const old = printed(false);
  assert.equal(old.startsWith(`[target=agent-event:${event8} msg=${event8} time=${formatUtcTimestamp(event.createdAt.toISOString())} type=third_party_app] @system.message-change-notices — system.message-change-notices: System notification: ${lines[0]}\n  │ ${lines[1]}\n`), true, old);
  assert.equal(old.includes(`\n  │ payload_hash: ${event.payloadHash}\n`), true);
  assert.deepEqual(JSON.parse(old.slice(old.indexOf("\npayload:\n") + "\npayload:\n".length)), sent);
});
