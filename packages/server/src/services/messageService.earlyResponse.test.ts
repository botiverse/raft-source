// #proj-deploy:#67: a send answered once committed (BroadcastAndDeliverOptions.earlyResponse).
// Each case is self-contained and drives the real atomic send transaction on PGlite; the
// post-commit chain is held at its first step (the sender identity read) to look at the state
// between the answer and the chain.
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { dbTest as test } from "../test/integration/dbTest";
import { withChannelDelivery } from "../test/orchestratorStub";
import { agents, channelAgents, channelHumans, channels, mentionDeliveryOccurrences, messages, serverMembers, servers, users } from "../db/schema";
import type { Database } from "../db/index";
import { sendDetachedChainsTotal } from "../metrics";
import {
  broadcastAndDeliver,
  getSenderDeliveredAgentNames,
  getSenderNotStartedAgents,
  __resetMessageServiceDepsForTests,
  __setMessageServiceDepsForTests,
} from "./messageService";
import { recordInboxNotificationFacts } from "./inboxNotificationService";
import {
  ensureMentionDeliveryOccurrences,
  listRecoverableMentionDeliveriesForAgent,
  recordMentionDeliveryServerDecision,
} from "./mentionDeliveryOccurrenceService";
import * as attestedSendService from "./attestedSendService";
import { drainDetachedSendChains, getConversationLaneCountForTests, holdsEarlyAnswer } from "./sendEarlyResponse";

const MACHINE_ID = "00000000-0000-4000-8000-00000000feed";

afterEach(async () => {
  await drainDetachedSendChains(Date.now() + 10_000);
  __resetMessageServiceDepsForTests();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

function ioRecorder() {
  const events: { room: string; event: string; payload: any }[] = [];
  const io = {
    to(room: string) {
      return { emit(event: string, payload: any) { events.push({ room, event, payload }); } };
    },
    in() {
      return { in() { return { socketsJoin() {} }; }, socketsJoin() {} };
    },
  };
  return { io: io as any, events };
}

type MetricValues = { values: Array<{ value: number; labels: Record<string, unknown> }> };

async function metricValue(metric: { get(): Promise<MetricValues> | MetricValues }, labels: Record<string, string>): Promise<number> {
  const { values } = await metric.get();
  return values
    .filter((v) => Object.entries(labels).every(([key, value]) => v.labels[key] === value))
    .reduce((sum, v) => sum + v.value, 0);
}

async function seedChannelWithAgent(db: Database, slug: string) {
  const [owner] = await db.insert(users).values({
    email: `${slug}-owner@test.com`,
    name: `${slug}-owner`,
    passwordHash: "x",
    emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({ name: slug, slug, ownerId: owner.id }).returning();
  await db.insert(serverMembers).values([{ serverId: server.id, userId: owner.id, role: "owner" }]);
  const [channel] = await db.insert(channels).values({ serverId: server.id, name: "general", type: "channel" }).returning();
  await db.insert(channelHumans).values([{ channelId: channel.id, userId: owner.id }]);
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: `${slug}-agent`, runtime: "codex" }).returning();
  await db.insert(channelAgents).values({ channelId: channel.id, agentId: agent.id });
  return { owner, server, channel, agent };
}

/**
 * Pipeline seams for these cases. `senderIdentity` is the chain's first awaited step after the
 * commit: a test holds it to keep the chain from going on.
 */
function installDeps(
  seed: Awaited<ReturnType<typeof seedChannelWithAgent>>,
  senderIdentity: () => Promise<void>,
  extraAgents: Array<typeof agents.$inferSelect> = [],
) {
  const { owner, agent } = seed;
  __setMessageServiceDepsForTests({
    persistMentionDeliveryOccurrences: ensureMentionDeliveryOccurrences,
    getChannelMembers: async () => ({
      humans: [{ id: owner.id, name: owner.name }],
      agents: [agent, ...extraAgents].map(({ id, name }) => ({ id, name })),
    }) as any,
    getServerMembers: async () => [{ userId: owner.id, name: owner.name }] as any,
    listAgents: async () => [agent, ...extraAgents] as any,
    markRead: async () => undefined,
    markAgentLegacyRead: async () => undefined,
    renderAgentReadablePermalinks: async (content: string) => content,
    recordInboxNotificationFacts,
    getSenderIdentity: async (_senderType, _senderId, fallbackName) => {
      await senderIdentity();
      return { uniqueName: fallbackName, noCurrentHandle: false, description: null };
    },
  });
}

function recordingOrchestrator() {
  const delivered: { agentId: string; seq: number; options?: any }[] = [];
  const orchestrator = withChannelDelivery({
    deliverMessage: async (agentId: string, message: { seq?: number }, options?: unknown) => {
      delivered.push({ agentId, seq: message.seq ?? -1, options });
    },
  }) as any;
  return { orchestrator, delivered };
}

test("condition 1: two sends back to back with a slow first chain are delivered in seq order", async ({ db }) => {
  const seed = await seedChannelWithAgent(db, "early-order");
  const holdFirst = deferred();
  let identityReads = 0;
  installDeps(seed, async () => {
    identityReads += 1;
    if (identityReads === 1) await holdFirst.promise;
  });
  const { io, events } = ioRecorder();
  const { orchestrator, delivered } = recordingOrchestrator();
  const send = (content: string) => broadcastAndDeliver(io, orchestrator, {
    channelId: seed.channel.id,
    senderType: "user",
    senderId: seed.owner.id,
    senderName: seed.owner.name,
    content,
    earlyResponse: true,
  });

  // Both are answered once committed, while the first chain is still held.
  const first = await send("first");
  const second = await send("second");
  assert.ok(first.seq < second.seq);
  assert.equal(first.content, "first");
  assert.equal(first.senderName, seed.owner.name);
  // Neither chain broadcast nor delivered yet: the second waits for the first's lane.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(delivered.length, 0);
  assert.equal(events.filter((event) => event.event === "message:new").length, 0);

  holdFirst.resolve();
  await drainDetachedSendChains(Date.now() + 10_000);
  assert.deepEqual(delivered.map((delivery) => delivery.seq), [first.seq, second.seq]);
  const emitted = events.filter((event) => event.event === "message:new").map((event) => event.payload.seq ?? event.payload.message?.seq);
  assert.deepEqual([...new Set(emitted)], [first.seq, second.seq]);
  assert.equal(getConversationLaneCountForTests(), 0);
});

test("switch off: the pipeline still runs before the answer (unchanged path)", async ({ db }) => {
  const seed = await seedChannelWithAgent(db, "early-off");
  const hold = deferred();
  installDeps(seed, () => hold.promise);
  const { io } = ioRecorder();
  const { orchestrator, delivered } = recordingOrchestrator();
  let answered = false;
  const pending = broadcastAndDeliver(io, orchestrator, {
    channelId: seed.channel.id,
    senderType: "user",
    senderId: seed.owner.id,
    senderName: seed.owner.name,
    content: "unchanged",
  }).then((answer) => { answered = true; return answer; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(answered, false, "with the switch off the answer waits for the post-commit work");
  hold.resolve();
  const answer = await pending;
  assert.deepEqual(delivered.map((delivery) => delivery.seq), [answer.seq], "delivered before the answer, as before");
});

test("condition 2: the mention occurrence row is committed with the message, before the chain runs", async ({ db }) => {
  const seed = await seedChannelWithAgent(db, "early-occurrence");
  const hold = deferred();
  installDeps(seed, () => hold.promise);
  const { io } = ioRecorder();
  const { orchestrator, delivered } = recordingOrchestrator();
  const answer = await broadcastAndDeliver(io, orchestrator, {
    channelId: seed.channel.id,
    senderType: "user",
    senderId: seed.owner.id,
    senderName: seed.owner.name,
    content: `hello @${seed.agent.name}`,
    mentions: [{ type: "agent", id: seed.agent.id, name: seed.agent.name }] as any,
    earlyResponse: true,
  });

  // Answered, chain held: the occurrence row is already there (written in the send's own
  // transaction, one batched insert with the mention facts), without its payload, so neither
  // recovery listing can pick it up before the chain's own delivery.
  const [occurrence] = await db.select().from(mentionDeliveryOccurrences).where(eq(mentionDeliveryOccurrences.messageId, answer.id));
  assert.ok(occurrence, "the occurrence row must be committed with the message");
  assert.equal(occurrence.agentId, seed.agent.id);
  assert.equal(occurrence.state, "recorded");
  assert.equal(occurrence.deliveryPayload, null);
  assert.deepEqual(await listRecoverableMentionDeliveriesForAgent(MACHINE_ID, seed.agent.id), []);
  assert.equal(delivered.length, 0);

  hold.resolve();
  await drainDetachedSendChains(Date.now() + 10_000);
  // The chain attached the payload before handing the delivery off, and passed the occurrence id.
  const [after] = await db.select().from(mentionDeliveryOccurrences).where(eq(mentionDeliveryOccurrences.messageId, answer.id));
  assert.ok(after?.deliveryPayload, "the chain attaches the payload before delivery, as before");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]?.options?.mentionDeliveryOccurrenceId, occurrence.occurrenceId);
});

test("condition 2: the chain and recovery deciding the same occurrence make one decision", async ({ db }) => {
  const seed = await seedChannelWithAgent(db, "early-decision");
  installDeps(seed, async () => {});
  const { io } = ioRecorder();
  const answer = await broadcastAndDeliver(io, recordingOrchestrator().orchestrator, {
    channelId: seed.channel.id,
    senderType: "user",
    senderId: seed.owner.id,
    senderName: seed.owner.name,
    content: `hello @${seed.agent.name}`,
    mentions: [{ type: "agent", id: seed.agent.id, name: seed.agent.name }] as any,
    earlyResponse: true,
  });
  await drainDetachedSendChains(Date.now() + 10_000);
  const [occurrence] = await db.select().from(mentionDeliveryOccurrences).where(eq(mentionDeliveryOccurrences.messageId, answer.id));
  assert.ok(occurrence?.deliveryPayload);
  // What recovery lists now (payload attached, not yet decided): the per-agent listing.
  const listed = await listRecoverableMentionDeliveriesForAgent(MACHINE_ID, seed.agent.id);
  assert.equal(listed.length, 1);

  // The chain's delivery (applyDirectDelivery) and recovery's claim both decide it at once,
  // as the same running agent. The decision is a compare-and-set on `recorded`: one write wins,
  // the other gets null or that same decision back (and re-sends under the same delivery id, the
  // occurrence id, which the ack cycle and the daemon treat as one delivery). Never a second one.
  const identity = { machineId: MACHINE_ID, launchId: "launch-1", sessionId: "session-1" };
  const payload = occurrence.deliveryPayload!;
  const decisions = await Promise.all([
    recordMentionDeliveryServerDecision({ occurrenceId: occurrence.occurrenceId, payload, identity }),
    recordMentionDeliveryServerDecision({ occurrenceId: listed[0]!.occurrenceId, payload, identity }),
  ]);
  const made = decisions.filter((decision) => decision !== null);
  assert.ok(made.length >= 1);
  for (const decision of made) {
    assert.equal(decision!.occurrenceId, occurrence.occurrenceId);
    assert.equal(decision!.version, occurrence.version + 1, "both see the one decision");
  }
  const [row] = await db.select().from(mentionDeliveryOccurrences).where(eq(mentionDeliveryOccurrences.occurrenceId, occurrence.occurrenceId));
  assert.equal(row?.state, "server_decided");
  assert.equal(row?.version, occurrence.version + 1, "exactly one decision was written");
  // Another identity (a later launch) never takes over a decided occurrence.
  assert.equal(await recordMentionDeliveryServerDecision({
    occurrenceId: occurrence.occurrenceId,
    payload,
    identity: { ...identity, launchId: "launch-2" },
  }), null);
});

test("condition 3: a chain failing after the commit leaves the send answered and committed", async ({ db }) => {
  const seed = await seedChannelWithAgent(db, "early-failure");
  installDeps(seed, async () => { throw new Error("sender identity unavailable"); });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const failedBefore = await metricValue(sendDetachedChainsTotal, { outcome: "failed" });
    const { io } = ioRecorder();
    const answer = await broadcastAndDeliver(io, recordingOrchestrator().orchestrator, {
      channelId: seed.channel.id,
      senderType: "user",
      senderId: seed.owner.id,
      senderName: seed.owner.name,
      content: "committed anyway",
      earlyResponse: true,
    });
    const [row] = await db.select({ id: messages.id }).from(messages).where(eq(messages.id, answer.id));
    assert.equal(row?.id, answer.id);
    await drainDetachedSendChains(Date.now() + 10_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await metricValue(sendDetachedChainsTotal, { outcome: "failed" }), failedBefore + 1);
    assert.deepEqual(unhandled, []);
    assert.equal(getConversationLaneCountForTests(), 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    consoleError.mockRestore();
  }
});

test("freshness gate: released at the answer, the next evaluation reads only what the send committed", async ({ db }) => {
  // The legacy agent send route holds attestedSendService.withTargetFreshnessGate through its
  // answer. With an early answer the gate is released while the chain still runs, so the next
  // sender's freshness evaluation must not depend on anything the chain writes. It reads
  // messages, inbox_notification_facts and message_mentions, all written in the send's
  // transaction: what it reads mid-chain is what it reads once the chain is done.
  const seed = await seedChannelWithAgent(db, "early-gate");
  const hold = deferred();
  installDeps(seed, () => hold.promise);
  const { io } = ioRecorder();
  const { orchestrator } = recordingOrchestrator();
  const answer = await attestedSendService.withTargetFreshnessGate(seed.channel.id, () => broadcastAndDeliver(io, orchestrator, {
    channelId: seed.channel.id,
    senderType: "user",
    senderId: seed.owner.id,
    senderName: seed.owner.name,
    content: `look @${seed.agent.name}`,
    mentions: [{ type: "agent", id: seed.agent.id, name: seed.agent.name }] as any,
    earlyResponse: true,
  }));

  const evaluate = () => attestedSendService.withTargetFreshnessGate(seed.channel.id, async () => {
    const self = { senderType: "agent" as const, senderId: seed.agent.id };
    const latest = await attestedSendService.getLatestMessageAnchor(seed.channel.id, { excludeSender: self });
    const attention = await attestedSendService.getLatestAgentAttentionAnchor(seed.agent.id, seed.channel.id, { excludeSender: self });
    return {
      latest,
      attention,
      attentionCount: await attestedSendService.countAgentAttentionMessagesAfterSeq(seed.agent.id, seed.channel.id, 0, { excludeSender: self }),
      messageCount: await attestedSendService.countMessagesAfterSeq(seed.channel.id, 0, { excludeSender: self, latestSeq: answer.seq }),
      mentions: await attestedSendService.getFormalMentionFacts(seed.agent.id, seed.channel.id, 0, answer.seq),
      ownPost: await attestedSendService.getLatestOwnPostSeq(seed.channel.id, seed.agent.id, { afterSeq: 0, latestSeq: Number.MAX_SAFE_INTEGER }),
    };
  });

  // The gate is free (this evaluation got it) while the chain is still held.
  const midChain = await evaluate();
  assert.equal(midChain.latest.seq, answer.seq, "the committed message is what the next evaluation sees");
  assert.equal(midChain.messageCount, 1);
  assert.equal(midChain.mentions.count, 1, "the mention fact is committed with the message");

  hold.resolve();
  await drainDetachedSendChains(Date.now() + 10_000);
  assert.deepEqual(await evaluate(), midChain, "the chain writes nothing the evaluation reads");
});

// Tenny's review of #18534, item 1: an agent's receipt ("Delivered to N agents", "could not
// start") is attached only while the sender still waits, so every agent sender is held up to
// 1 s from the commit, wherever it sends; a person is held only on a DM (delivery warnings).
test("holdsEarlyAnswer: every agent sender, and a person only on a DM", () => {
  for (const channelType of ["channel", "thread", "task", "dm"]) {
    assert.equal(holdsEarlyAnswer("agent", channelType), true, `agent sender in a ${channelType}`);
  }
  assert.equal(holdsEarlyAnswer("user", "dm"), true);
  for (const channelType of ["channel", "thread", "task", undefined]) {
    assert.equal(holdsEarlyAnswer("user", channelType), false, `person in a ${channelType}`);
  }
});

async function seedAgentSender(db: Database, seed: Awaited<ReturnType<typeof seedChannelWithAgent>>) {
  const [sender] = await db.insert(agents).values({ serverId: seed.server.id, name: `${seed.server.slug}-sender`, runtime: "codex" }).returning();
  await db.insert(channelAgents).values({ channelId: seed.channel.id, agentId: sender.id });
  return sender;
}

test("receipt: an agent sender in a channel is answered within the hold with the agents it reached", async ({ db }) => {
  const seed = await seedChannelWithAgent(db, "early-receipt");
  const sender = await seedAgentSender(db, seed);
  installDeps(seed, async () => {}, [sender]);
  const { io } = ioRecorder();
  const { orchestrator, delivered } = recordingOrchestrator();
  const answer = await broadcastAndDeliver(io, orchestrator, {
    channelId: seed.channel.id,
    senderType: "agent",
    senderId: sender.id,
    senderName: sender.name,
    content: `hello @${seed.agent.name}`,
    mentions: [{ type: "agent", id: seed.agent.id, name: seed.agent.name }] as any,
    earlyResponse: true,
  });
  // Answered with the receipt, as with the switch off: the chain reached delivery within 1 s.
  assert.deepEqual(getSenderDeliveredAgentNames(answer), [seed.agent.name]);
  assert.deepEqual(getSenderNotStartedAgents(answer), []);
  await drainDetachedSendChains(Date.now() + 10_000);
  assert.deepEqual(delivered.map((delivery) => delivery.agentId), [seed.agent.id]);
});

test("receipt: past the 1 s hold an agent sender is answered with no receipt at all, never a wrong one", async ({ db }) => {
  const seed = await seedChannelWithAgent(db, "early-no-receipt");
  const sender = await seedAgentSender(db, seed);
  const hold = deferred();
  installDeps(seed, () => hold.promise, [sender]);
  const { io } = ioRecorder();
  const { orchestrator, delivered } = recordingOrchestrator();
  const startedAt = Date.now();
  const answer = await broadcastAndDeliver(io, orchestrator, {
    channelId: seed.channel.id,
    senderType: "agent",
    senderId: sender.id,
    senderName: sender.name,
    content: `hello @${seed.agent.name}`,
    mentions: [{ type: "agent", id: seed.agent.id, name: seed.agent.name }] as any,
    earlyResponse: true,
  });
  // The chain is held before delivery: the answer waited for the hold, then went without it.
  assert.ok(Date.now() - startedAt >= 900, "held up to 1 s from the commit");
  assert.equal(delivered.length, 0);
  // Not counted (null), so the agent API route leaves `deliveredToAgents` out of the response and
  // the CLI prints no "Delivered to" line (message/send.test.ts); an empty list would mean "none".
  assert.equal(getSenderDeliveredAgentNames(answer), null);
  assert.deepEqual(getSenderNotStartedAgents(answer), []);

  hold.resolve();
  await drainDetachedSendChains(Date.now() + 10_000);
  // Delivery still happens after the answer; the receipt computed late is never attached to it.
  assert.deepEqual(delivered.map((delivery) => delivery.agentId), [seed.agent.id]);
  assert.equal(getSenderDeliveredAgentNames(answer), null);
});
