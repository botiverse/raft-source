// Open-card hint (flag open_card_hint_v0) through the real send pipeline
// (broadcastAndDeliver) with a recording orchestrator, cards prepared and
// withdrawn through the real Agent API routes: which deliveries carry the
// hint, the exact line, once per card, and that the printed command works.
import { createApiTest } from "../test/integration/apiTest";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  BasicTracer,
  formatOpenCardHintLines,
  MemoryTraceSink,
  OPEN_CARD_HINT_CAPABILITY,
  OPEN_CARD_HINT_FEATURE_FLAG_KEY,
  type ActionCardMetadata,
  type AgentMessage,
  type QuestionAskAction,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, agents, featureFlagRules, messages } from "../db/schema";
import { withTraceRoot } from "../tracing/semanticTrace";
import { withChannelDelivery } from "../test/orchestratorStub";
import { createSeed } from "../test/integration/seed";
import { cardRow, post, seed, type Fixture } from "../test/actionCardFormFixture";
import { mintAgentCredential } from "./agentCredentialService";
import { updateAgentScopes } from "./agentScopesService";
import { createAgent } from "./agentService";
import { acceptJointChannelInvite, addAgent, addHuman, createChannel, createJointChannel, getOrCreateThread, removeAgent } from "./channelService";
import { __setFlagReadCacheTtlForTests } from "./featureFlagReadCache";
import { registerMachine } from "./machineService";
import { broadcastAndDeliver, createMessage } from "./messageService";
import { OPEN_CARD_HINT_ATTACHED_EVENT, OPEN_CARD_HINT_CHECK_OUTCOMES, OPEN_CARD_HINT_CHECKED_EVENT, planOpenCardHints } from "./openCardHint";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const QUESTIONS = [
  { id: "window", kind: "single", text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] },
];

function noopIo() {
  const chain = { in: () => chain, to: () => chain, socketsJoin() {}, emit() {} };
  return chain as any;
}

async function agentApi(baseUrl: string, key: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as { messageId: string; metadata: ActionCardMetadata; errorCode?: string } };
}

/**
 * A recording orchestrator whose Computers declare what `declared` holds for
 * them (machine id → `ready.capabilities`), read as production reads it: a
 * Computer not in `declared` is one no replica holds a connection of (null).
 */
function recordingOrchestrator() {
  const delivered: Array<{ agentId: string; message: AgentMessage }> = [];
  const declared = new Map<string, readonly string[]>();
  const orchestrator = withChannelDelivery({
    deliverMessage: async (agentId: string, message: AgentMessage) => { delivered.push({ agentId, message }); },
    machineCapabilityIfKnown: async (machineId: string, capability: string) => declared.get(machineId)?.includes(capability) ?? null,
  }) as any;
  return { delivered, declared, orchestrator };
}

/** Puts an agent on a new Computer of its server that declared `capabilities`. */
async function placeOnComputer(
  declared: Map<string, readonly string[]>,
  agent: { id: string; serverId: string },
  ownerId: string,
  capabilities: readonly string[],
) {
  const { machine } = await registerMachine(agent.serverId, ownerId, `hint-computer-${randomUUID().slice(0, 6)}`);
  await getDb().update(agents).set({ machineId: machine.id }).where(eq(agents.id, agent.id));
  declared.set(machine.id, capabilities);
  return machine;
}

/** `computer`: what the asking agent's Computer declared on its connection (default: it prints the hint); "none": the agent is on no Computer. */
async function fixture(
  app: Parameters<typeof seed>[0] & { baseUrl: string },
  options: { flag?: boolean; computer?: readonly string[] | "none" } = {},
) {
  const f = await seed(app);
  const { delivered, declared, orchestrator } = recordingOrchestrator();
  const computer = options.computer === "none"
    ? null
    : await placeOnComputer(declared, f.agent, f.owner.id, options.computer ?? [OPEN_CARD_HINT_CAPABILITY]);
  if (options.flag ?? true) {
    await getDb().insert(featureFlagRules).values({ flagKey: OPEN_CARD_HINT_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [f.server.id] });
  }
  /** A message through the real send; what each agent was delivered for it. */
  const send = async (input: { channelId?: string; senderType?: "user" | "agent"; senderId?: string; senderName?: string; content?: string; voiceCallId?: string } = {}) => {
    const start = delivered.length;
    const message = await broadcastAndDeliver(noopIo(), orchestrator, {
      channelId: input.channelId ?? f.channel.id,
      senderType: input.senderType ?? "user",
      senderId: input.senderId ?? f.alice.id,
      senderName: input.senderName ?? f.alice.name,
      content: input.content ?? "Tue works.",
      ...(input.voiceCallId ? { voiceCallId: input.voiceCallId } : {}),
    });
    return { message, deliveries: delivered.slice(start) };
  };
  /** A question card asked of `to` (default alice) through the Agent API. */
  const ask = async (to = `@${f.alice.name}`, target = `#${f.channel.name}`, key = f.agentKey) => {
    const res = await agentApi(app.baseUrl, key, "/prepare-action", {
      target,
      action: { type: "question:ask", to, ref: `r-${randomUUID().slice(0, 6)}`, reason: "Before I deploy.", questions: QUESTIONS },
    });
    assert.equal(res.status, 201, res.text);
    return res.body.messageId;
  };
  return { ...f, delivered, declared, computer, send, ask };
}

/** Sets a card's expiresAt on its row and its carrier alike (as the question card tests do). Returns the old value. */
async function setExpiresAt(messageId: string, expiresAt: string): Promise<string> {
  const row = await cardRow(messageId);
  const old = (row.payload as QuestionAskAction).expiresAt!;
  const action = { ...(row.payload as QuestionAskAction), expiresAt };
  await getDb().update(actionCards).set({ payload: action }).where(eq(actionCards.messageId, messageId));
  const [carrier] = await getDb().select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, messageId));
  await getDb().update(messages).set({ actionMetadata: { ...(carrier!.actionMetadata as ActionCardMetadata), action } }).where(eq(messages.id, messageId));
  return old;
}

const hintOf = (deliveries: Array<{ agentId: string; message: AgentMessage }>, agentId: string) =>
  deliveries.find((entry) => entry.agentId === agentId)?.message.open_card_hint;

const hintedAt = async (cardMessageId: string) => (await cardRow(cardMessageId)).openCardHintAt;

/** The ids in the line's command, as an agent would copy them. */
function commandIds(line: string): { card: string; handledBy: string } {
  const match = /raft action withdraw --message ([0-9a-f]+) --handled-by ([0-9a-f]+)$/.exec(line);
  assert.ok(match, line);
  return { card: match[1]!, handledBy: match[2]! };
}

const withdrawAsPrinted = (baseUrl: string, f: Fixture, line: string) => {
  const { card, handledBy } = commandIds(line);
  return agentApi(baseUrl, f.agentKey, `/actions/${card}/withdraw`, { handledBy });
};

test("the asked person's message in the card's conversation carries the exact line, and the printed command withdraws the card as handled by it", async ({ app }) => {
  const f = await fixture(app);
  const card = await f.ask();
  const { message, deliveries } = await f.send();
  const hint = hintOf(deliveries, f.agent.id);
  assert.deepEqual(hint, { cards: [card.slice(0, 8)], asked: f.alice.name, message: message.id.slice(0, 8) });
  const lines = formatOpenCardHintLines(hint);
  assert.deepEqual(lines, [
    `Your question card ${card.slice(0, 8)} to @${f.alice.name} is still open. If this message answers it: raft action withdraw --message ${card.slice(0, 8)} --handled-by ${message.id.slice(0, 8)}`,
  ]);
  // Raft's own field beside the body: the body is the person's text and nothing else.
  assert.equal(deliveries[0]!.message.content, "Tue works.");
  const done = await withdrawAsPrinted(app.baseUrl, f, lines[0]!);
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(done.body.metadata.handledBy, { messageId: message.id, userId: f.alice.id, handle: f.alice.name, inCardThread: false });
  assert.equal((await cardRow(card)).state, "withdrawn");
});

test("in the card's own thread: the line, and its command works; a message in another card's thread names only that thread's card", async ({ app }) => {
  const f = await fixture(app);
  const card = await f.ask();
  const other = await f.ask();
  const thread = await getOrCreateThread(card, f.alice.id, "user");
  const { message, deliveries } = await f.send({ channelId: thread.id, content: "Wed is better." });
  const hint = hintOf(deliveries, f.agent.id);
  assert.ok(hint, "the asking agent is delivered the thread message with the hint");
  // Only the thread's own card: `--handled-by` with a message in this thread is refused for the other card.
  assert.deepEqual(hint.cards, [card.slice(0, 8)]);
  assert.equal(await hintedAt(other), null);
  const done = await withdrawAsPrinted(app.baseUrl, f, formatOpenCardHintLines(hint)[0]!);
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(done.body.metadata.handledBy, { messageId: message.id, userId: f.alice.id, handle: f.alice.name, inCardThread: true });
  const refused = await agentApi(app.baseUrl, f.agentKey, `/actions/${other.slice(0, 8)}/withdraw`, { handledBy: message.id.slice(0, 8) });
  assert.equal(refused.status, 400, refused.text);
});

test("not for another person, an agent, another conversation, or a message before the card; none of them uses the card's once", async ({ app }) => {
  const f = await fixture(app);
  const before = await f.send({ content: "Earlier." });
  assert.equal(hintOf(before.deliveries, f.agent.id), undefined, "no card yet");
  const card = await f.ask();
  // Another person in the same channel.
  assert.equal(hintOf((await f.send({ senderId: f.owner.id, senderName: f.owner.name })).deliveries, f.agent.id), undefined);
  // Another agent in the same channel.
  const peer = await createAgent(f.server.id, `peer-${randomUUID().slice(0, 6)}`, { runtime: "codex" });
  await addAgent(f.channel.id, peer.id);
  assert.equal(hintOf((await f.send({ senderType: "agent", senderId: peer.id, senderName: peer.name })).deliveries, f.agent.id), undefined);
  // The asked person, but in another channel the agent is in.
  const elsewhere = await createChannel(f.server.id, `elsewhere-${randomUUID().slice(0, 6)}`);
  await addHuman(elsewhere.id, f.alice.id);
  await addAgent(elsewhere.id, f.agent.id);
  const away = await f.send({ channelId: elsewhere.id });
  assert.ok(away.deliveries.some((entry) => entry.agentId === f.agent.id), "delivered there");
  assert.equal(hintOf(away.deliveries, f.agent.id), undefined);
  assert.equal(await hintedAt(card), null, "the once is not used up");
  // The agent's own card to someone else is not for alice's message either; alice's message then carries hers.
  const { deliveries } = await f.send();
  assert.deepEqual(hintOf(deliveries, f.agent.id)?.cards, [card.slice(0, 8)]);
  // No other agent's delivery carries it.
  assert.equal(hintOf(deliveries, peer.id), undefined);
});

test("only an open question card asked of one person: not an answered or withdrawn one, nor one asked of anyone", async ({ app }) => {
  const f = await fixture(app);
  const answered = await f.ask();
  const answer = await post(app.baseUrl, f, "alice", `${answered}/execute`, { expectedState: "prepared", form: { id: "answers", values: { window: { selected: ["tue"] } } } });
  assert.equal(answer.status, 200, answer.text);
  const withdrawn = await f.ask();
  assert.equal((await agentApi(app.baseUrl, f.agentKey, `/actions/${withdrawn}/withdraw`)).status, 200);
  const anyone = await f.ask("anyone");
  const { deliveries } = await f.send();
  assert.ok(deliveries.some((entry) => entry.agentId === f.agent.id));
  assert.equal(hintOf(deliveries, f.agent.id), undefined);
  for (const id of [answered, withdrawn, anyone]) assert.equal(await hintedAt(id), null);
});

test("a card past its expiresAt is still open and answerable (soft expiry), so it is named, and the printed command withdraws it", async ({ app }) => {
  const f = await fixture(app);
  const card = await f.ask();
  await setExpiresAt(card, "2001-01-01T00:00:00.000Z");
  const sent = await f.send();
  const hint = hintOf(sent.deliveries, f.agent.id)!;
  assert.deepEqual(hint, { cards: [card.slice(0, 8)], asked: f.alice.name, message: sent.message.id.slice(0, 8) });
  assert.ok(await hintedAt(card));
  const [line] = formatOpenCardHintLines(hint);
  assert.equal((await withdrawAsPrinted(app.baseUrl, f, line!)).status, 200);
});

test("a voice call's question, posted as the person (posted_by=voice_call), carries no hint and keeps the card's once (#wg-rbac:#141)", async ({ app }) => {
  const f = await fixture(app);
  const card = await f.ask();
  const voiced = await f.send({ content: "📞 Tue works.", voiceCallId: randomUUID() });
  assert.ok(voiced.deliveries.some((entry) => entry.agentId === f.agent.id), "still delivered");
  assert.equal(hintOf(voiced.deliveries, f.agent.id), undefined);
  assert.equal(await hintedAt(card), null);
  // The person's own next message is hinted as usual.
  assert.deepEqual(hintOf((await f.send()).deliveries, f.agent.id)?.cards, [card.slice(0, 8)]);
});

test("once per card: the next message carries nothing; two sends at once carry it once", async ({ app }) => {
  const f = await fixture(app);
  const card = await f.ask();
  assert.ok(hintOf((await f.send()).deliveries, f.agent.id));
  assert.ok(await hintedAt(card));
  assert.equal(hintOf((await f.send({ content: "Also, Wed is fine." })).deliveries, f.agent.id), undefined);
  const second = await f.ask();
  // Two sends at once: both read the card as not hinted, one UPDATE wins it.
  const start = f.delivered.length;
  await Promise.all([f.send({ content: "a" }), f.send({ content: "b" })]);
  const toAgent = f.delivered.slice(start).filter((entry) => entry.agentId === f.agent.id);
  assert.equal(toAgent.length, 2);
  assert.deepEqual(toAgent.flatMap((entry) => entry.message.open_card_hint?.cards ?? []), [second.slice(0, 8)]);
});

test("several open cards: three lines with their commands and how many more; the rest ride the person's next message", async ({ app }) => {
  const f = await fixture(app);
  // An agent may hold 3 unanswered question cards in a conversation (TOO_MANY_OPEN_QUESTIONS), so today
  // the count of more is never reached through prepare. To cover it, two cards are out of time while
  // the 4th and 5th are prepared, then in time again.
  const cards: string[] = [];
  for (let index = 0; index < 3; index += 1) cards.push(await f.ask());
  const times = [await setExpiresAt(cards[0]!, "2001-01-01T00:00:00.000Z"), await setExpiresAt(cards[1]!, "2001-01-01T00:00:00.000Z")];
  for (let index = 0; index < 2; index += 1) cards.push(await f.ask());
  await setExpiresAt(cards[0]!, times[0]!);
  await setExpiresAt(cards[1]!, times[1]!);
  const newestFirst = [...cards].reverse().map((id) => id.slice(0, 8));
  const first = await f.send();
  const hint = hintOf(first.deliveries, f.agent.id)!;
  assert.deepEqual(hint, { cards: newestFirst.slice(0, 3), asked: f.alice.name, message: first.message.id.slice(0, 8), more: 2 });
  const m = first.message.id.slice(0, 8);
  assert.deepEqual(formatOpenCardHintLines(hint), [
    ...newestFirst.slice(0, 3).map((card) => `Your question card ${card} to @${f.alice.name} is still open. If this message answers it: raft action withdraw --message ${card} --handled-by ${m}`),
    `2 more of your question cards to @${f.alice.name} are still open here: raft action list`,
  ]);
  // Every command printed is accepted.
  for (const line of formatOpenCardHintLines(hint).slice(0, 3)) assert.equal((await withdrawAsPrinted(app.baseUrl, f, line)).status, 200);
  // The two that were only counted were not used up.
  const next = await f.send({ content: "And the others: Wed." });
  assert.deepEqual(hintOf(next.deliveries, f.agent.id), { cards: newestFirst.slice(3), asked: f.alice.name, message: next.message.id.slice(0, 8) });
  assert.equal(hintOf((await f.send()).deliveries, f.agent.id), undefined);
});

test("the asking agent is not a recipient: nothing is sent, nobody is added, and the card's once is kept for the next delivered message", async ({ app }) => {
  const f = await fixture(app);
  const bystander = await createAgent(f.server.id, `bystander-${randomUUID().slice(0, 6)}`, { runtime: "codex" });
  await addAgent(f.channel.id, bystander.id);
  const card = await f.ask();
  await removeAgent(f.channel.id, f.agent.id);
  const missed = await f.send();
  assert.deepEqual(missed.deliveries.map((entry) => entry.agentId), [bystander.id], "the same recipients as without the hint");
  assert.equal(hintOf(missed.deliveries, bystander.id), undefined);
  assert.equal(await hintedAt(card), null);
  await addAgent(f.channel.id, f.agent.id);
  const { deliveries } = await f.send({ content: "Tue, as I said." });
  assert.deepEqual(hintOf(deliveries, f.agent.id)?.cards, [card.slice(0, 8)]);
});

test("flag off: the delivery is the same object as without a card, and nothing is marked", async ({ app }) => {
  __setFlagReadCacheTtlForTests(60_000);
  try {
    const f = await fixture(app, { flag: false });
    const plain = (await f.send({ content: "same" })).deliveries.find((entry) => entry.agentId === f.agent.id)!.message;
    const card = await f.ask();
    // On in the database now, but within the cache's lifetime the sends do not ask again.
    await getDb().insert(featureFlagRules).values({ flagKey: OPEN_CARD_HINT_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [f.server.id] });
    const withCard = (await f.send({ content: "same" })).deliveries.find((entry) => entry.agentId === f.agent.id)!.message;
    assert.equal("open_card_hint" in withCard, false);
    const { seq: _s1, message_id: _m1, timestamp: _t1, ...a } = plain;
    const { seq: _s2, message_id: _m2, timestamp: _t2, ...b } = withCard;
    assert.deepEqual(b, a);
    assert.equal(await hintedAt(card), null);
  } finally {
    __setFlagReadCacheTtlForTests(0);
  }
});

test("telemetry: one event per card whose line was attached, with hashes and the asking agent's runtime, no ids or text", async ({ app }) => {
  const f = await fixture(app);
  const card = await f.ask();
  const sink = new MemoryTraceSink();
  let nextSpan = 1;
  const tracer = new BasicTracer({ sink, traceIdGenerator: () => "c".repeat(32), spanIdGenerator: () => String(nextSpan++).padStart(16, "0") });
  let messageId = "";
  await withTraceRoot(tracer, "test.open_card_hint", { surface: "server", kind: "server" }, async () => {
    await f.send({ senderId: f.owner.id, senderName: f.owner.name });
    messageId = (await f.send({ content: "Tue works for me." })).message.id;
    await f.send();
  });
  const events = sink.getAllSpans().flatMap((span) => span.events).filter((event) => event.name === OPEN_CARD_HINT_ATTACHED_EVENT);
  assert.equal(events.length, 1);
  const attrs = events[0]!.attrs ?? {};
  assert.deepEqual(Object.keys(attrs).sort(), ["agent_id_hash", "card_message_id_hash", "in_card_thread", "message_id_hash", "runtime", "server_id_hash"]);
  assert.equal(attrs.runtime, "claude");
  assert.equal(attrs.in_card_thread, false);
  const values = Object.values(attrs).map(String);
  for (const raw of [card, messageId, f.server.id, f.agent.id, f.alice.id, f.alice.name, "Tue works for me."]) assert.equal(values.some((value) => value.includes(raw)), false);
});

// The send path only delivers to agents that can read the conversation, so this is asked of the
// plan directly: the cards named are decided by the withdraw's own rule (questionCardHandledBy.ts),
// not by the candidate query, so the printed command is never one the withdraw refuses.
test("a card whose withdraw would refuse this message is not named, whatever the recipients: an agent that can no longer read the card's conversation", async ({ app }) => {
  const f = await fixture(app);
  const room = await createChannel(f.server.id, `private-${randomUUID().slice(0, 6)}`, undefined, "private");
  await addHuman(room.id, f.alice.id);
  await addAgent(room.id, f.agent.id);
  const card = await f.ask(`@${f.alice.name}`, `#${room.name}`);
  await removeAgent(room.id, f.agent.id);
  const typed = await createMessage(room.id, "user", f.alice.id, "Tue.");
  const plan = () => planOpenCardHints({
    serverId: f.server.id, channelId: room.id, threadParentMessageId: null, messageId: typed.id, messageSeq: typed.seq,
    senderUserId: f.alice.id, senderHandle: f.alice.name, recipientAgentIds: [f.agent.id],
    computerPrintsHint: async () => true,
  });
  assert.deepEqual([...await plan()], []);
  assert.equal(await hintedAt(card), null);
  const refused = await agentApi(app.baseUrl, f.agentKey, `/actions/${card}/withdraw`, { handledBy: typed.id });
  assert.equal(refused.status, 400, refused.text);
  await addAgent(room.id, f.agent.id);
  assert.deepEqual([...await plan()], [[f.agent.id, { cards: [card.slice(0, 8)], asked: f.alice.name, message: typed.id.slice(0, 8) }]]);
});

// Measured: 8 of 36 hints in a week went to an asking agent on a Computer before 1.53.0, which
// drops the field unprinted, and each used up its card's once.
test("capability gate: a Computer that did not declare open-card-hint@1 gets no hint and the card is not marked; once it declares it, the next message is hinted", async ({ app }) => {
  assert.equal(OPEN_CARD_HINT_CAPABILITY, "open-card-hint@1", "the wire value the daemon declares");
  // An older Computer: connected, declaring other things.
  const f = await fixture(app, { computer: ["message-resolve-forwarded@1"] });
  const card = await f.ask();
  const plain = (await f.send({ content: "same" })).deliveries.find((entry) => entry.agentId === f.agent.id)!.message;
  assert.equal("open_card_hint" in plain, false, "delivered as before, with no hint");
  assert.equal(await hintedAt(card), null, "the card's once is kept");
  // The Computer is upgraded and declares it on its next connection.
  f.declared.set(f.computer!.id, ["message-resolve-forwarded@1", OPEN_CARD_HINT_CAPABILITY]);
  const sent = await f.send({ content: "Tue works." });
  assert.deepEqual(hintOf(sent.deliveries, f.agent.id), { cards: [card.slice(0, 8)], asked: f.alice.name, message: sent.message.id.slice(0, 8) });
  assert.ok(await hintedAt(card));
});

test("capability gate: an asking agent on no Computer, or on one whose declaration can't be read, gets no hint and keeps the card's once", async ({ app }) => {
  const f = await fixture(app, { computer: "none" });
  const card = await f.ask();
  const sent = await f.send();
  assert.ok(sent.deliveries.some((entry) => entry.agentId === f.agent.id), "still delivered");
  assert.equal(hintOf(sent.deliveries, f.agent.id), undefined);
  assert.equal(await hintedAt(card), null);
  // On a Computer now, but the read of what it declared fails: as not declared, and the send is not failed.
  const machine = await placeOnComputer(f.declared, f.agent, f.owner.id, [OPEN_CARD_HINT_CAPABILITY]);
  const typed = await createMessage(f.channel.id, "user", f.alice.id, "Tue.");
  const plan = (computerPrintsHint: (machineId: string) => Promise<boolean | null>) => planOpenCardHints({
    serverId: f.server.id, channelId: f.channel.id, threadParentMessageId: null, messageId: typed.id, messageSeq: typed.seq,
    senderUserId: f.alice.id, senderHandle: f.alice.name, recipientAgentIds: [f.agent.id], computerPrintsHint,
  });
  assert.deepEqual([...await plan(async () => { throw new Error("shared store down"); })], []);
  assert.equal(await hintedAt(card), null);
  // The Computer asked about is the asking agent's own.
  const asked: string[] = [];
  assert.equal((await plan(async (machineId) => { asked.push(machineId); return true; })).size, 1);
  assert.deepEqual(asked, [machine.id]);
});

test("capability gate: each asking agent by its own Computer, in one message", async ({ app }) => {
  const f = await fixture(app);
  const older = await createAgent(f.server.id, `older-${randomUUID().slice(0, 6)}`, { runtime: "codex" });
  await addAgent(f.channel.id, older.id);
  await updateAgentScopes({ agentId: older.id, scopes: ["action:prepare", "message:read"], updatedByUserId: f.owner.id });
  const olderKey = (await mintAgentCredential({ agentId: older.id, scopes: ["read", "tasks"], name: "older", issuedVia: "computer", createdByUserId: null })).apiKey;
  await placeOnComputer(f.declared, older, f.owner.id, []);
  const card = await f.ask();
  const olderCard = await f.ask(undefined, undefined, olderKey);
  const { deliveries } = await f.send();
  assert.deepEqual(hintOf(deliveries, f.agent.id)?.cards, [card.slice(0, 8)]);
  assert.ok(deliveries.some((entry) => entry.agentId === older.id), "still delivered");
  assert.equal(hintOf(deliveries, older.id), undefined);
  assert.equal(await hintedAt(olderCard), null);
});

/** The open-card hint events recorded while `run` runs, in order. */
async function hintEvents(run: () => Promise<unknown>) {
  const sink = new MemoryTraceSink();
  let nextSpan = 1;
  const tracer = new BasicTracer({ sink, traceIdGenerator: () => "d".repeat(32), spanIdGenerator: () => String(nextSpan++).padStart(16, "0") });
  await withTraceRoot(tracer, "test.open_card_hint", { surface: "server", kind: "server" }, run);
  return sink.getAllSpans().flatMap((span) => span.events).filter((event) => event.name.startsWith("open_card_hint."));
}

test("telemetry: one checked event per candidate card at the capability check, with its outcome; only a declaring Computer goes on to attached", async ({ app }) => {
  assert.deepEqual([...OPEN_CARD_HINT_CHECK_OUTCOMES].sort(), ["capability_not_declared", "capability_unknown", "capability_unreadable", "declared", "no_computer"]);
  const f = await fixture(app, { computer: "none" });
  const card = await f.ask();
  const attachedKeys = ["agent_id_hash", "card_message_id_hash", "in_card_thread", "message_id_hash", "runtime", "server_id_hash"];
  const outcomes = (events: Awaited<ReturnType<typeof hintEvents>>) => events.map((event) => [event.name, event.attrs?.outcome]);

  // The asking agent is on no Computer. Another person's message has no candidate card: nothing is recorded for it.
  let messageId = "";
  const none = await hintEvents(async () => {
    await f.send({ senderId: f.owner.id, senderName: f.owner.name });
    messageId = (await f.send({ content: "Tue works for me." })).message.id;
  });
  assert.deepEqual(outcomes(none), [[OPEN_CARD_HINT_CHECKED_EVENT, "no_computer"]]);
  const attrs = none[0]!.attrs ?? {};
  assert.deepEqual(Object.keys(attrs).sort(), [...attachedKeys, "outcome"].sort());
  assert.equal(attrs.runtime, "claude");
  assert.equal(attrs.in_card_thread, false);
  const values = Object.values(attrs).map(String);
  for (const raw of [card, messageId, f.server.id, f.agent.id, f.alice.id, f.alice.name, "Tue works for me."]) assert.equal(values.some((value) => value.includes(raw)), false);

  // On a Computer that did not declare it: one event per card, each send (the cards are not marked).
  const machine = await placeOnComputer(f.declared, f.agent, f.owner.id, []);
  const second = await f.ask();
  const undeclared = await hintEvents(() => f.send());
  // No replica holds that Computer's connection now (mid-reconnect): told apart, and gated the same way.
  f.declared.delete(machine.id);
  const unknownSend = await f.send();
  assert.equal(hintOf(unknownSend.deliveries, f.agent.id), undefined);
  const unknown = await hintEvents(() => f.send());
  assert.deepEqual(outcomes(unknown), [[OPEN_CARD_HINT_CHECKED_EVENT, "capability_unknown"], [OPEN_CARD_HINT_CHECKED_EVENT, "capability_unknown"]]);
  for (const id of [card, second]) assert.equal(await hintedAt(id), null, "an unknown Computer keeps the card's once");
  assert.deepEqual(outcomes(undeclared), [[OPEN_CARD_HINT_CHECKED_EVENT, "capability_not_declared"], [OPEN_CARD_HINT_CHECKED_EVENT, "capability_not_declared"]]);
  assert.equal(new Set(undeclared.map((event) => event.attrs?.card_message_id_hash)).size, 2);

  // The read of what the Computer declared fails: recorded as that, and the plan answers with no hint.
  const typed = await createMessage(f.channel.id, "user", f.alice.id, "Tue.");
  const unreadable = await hintEvents(async () => {
    assert.deepEqual([...await planOpenCardHints({
      serverId: f.server.id, channelId: f.channel.id, threadParentMessageId: null, messageId: typed.id, messageSeq: typed.seq,
      senderUserId: f.alice.id, senderHandle: f.alice.name, recipientAgentIds: [f.agent.id],
      computerPrintsHint: async () => { throw new Error("shared store down"); },
    })], []);
  });
  assert.deepEqual(outcomes(unreadable), [[OPEN_CARD_HINT_CHECKED_EVENT, "capability_unreadable"], [OPEN_CARD_HINT_CHECKED_EVENT, "capability_unreadable"]]);
  for (const id of [card, second]) assert.equal(await hintedAt(id), null);

  // It declares it: each card is checked as declared, then attached; the attached event is as it was.
  f.declared.set(machine.id, [OPEN_CARD_HINT_CAPABILITY]);
  const declared = await hintEvents(() => f.send());
  assert.deepEqual(outcomes(declared), [
    [OPEN_CARD_HINT_CHECKED_EVENT, "declared"], [OPEN_CARD_HINT_CHECKED_EVENT, "declared"],
    [OPEN_CARD_HINT_ATTACHED_EVENT, undefined], [OPEN_CARD_HINT_ATTACHED_EVENT, undefined],
  ]);
  assert.deepEqual(Object.keys(declared[2]!.attrs ?? {}).sort(), attachedKeys);
  assert.deepEqual(
    declared.slice(0, 2).map((event) => event.attrs?.card_message_id_hash).sort(),
    declared.slice(2).map((event) => event.attrs?.card_message_id_hash).sort(),
  );
  // Checked without attached: a declaring Computer's card whose withdraw would refuse this message
  // (one posted before the card) is counted at the check and not named.
  for (const id of [card, second]) assert.equal((await agentApi(app.baseUrl, f.agentKey, `/actions/${id}/withdraw`)).status, 200);
  const third = await f.ask();
  const refused = await hintEvents(async () => {
    assert.deepEqual([...await planOpenCardHints({
      serverId: f.server.id, channelId: f.channel.id, threadParentMessageId: null, messageId: typed.id, messageSeq: typed.seq,
      senderUserId: f.alice.id, senderHandle: f.alice.name, recipientAgentIds: [f.agent.id],
      computerPrintsHint: async () => true,
    })], []);
  });
  assert.deepEqual(outcomes(refused), [[OPEN_CARD_HINT_CHECKED_EVENT, "declared"]]);
  assert.equal(await hintedAt(third), null);
});

// A joint channel is one conversation with a face on each of its servers. Two things keep the
// hint inside one server there. A question card can only be asked of a person of the asking
// agent's own server (prepare refuses anyone else), so the asked person and the asking agent
// are never on different servers. And a joint send delivers per server (messageService: the
// joint projections) and returns before the open-card hint is planned, so today no joint
// delivery carries a hint, whichever server has the flag: a flag of a server the asking agent
// is not on never decides it, and nothing of one server's cards rides a delivery to the other's.
test("joint channel: a card can't be asked across servers, and no delivery carries a hint or marks a card, whichever server has the flag", async ({ app }) => {
  const db = getDb();
  const s = createSeed(db);
  const hostOwner = await s.human();
  const hostMember = await s.human();
  const peerAdmin = await s.human();
  const host = await s.server({ owner: hostOwner, members: [hostMember] });
  const peer = await s.server({ owner: peerAdmin });
  const made = await createJointChannel({
    hostServerId: host.id,
    createdByUserId: hostOwner.id,
    name: `hint-${host.slug}`.slice(0, 40),
    targetServerSlug: peer.slug,
    invitedPeople: [`@${peerAdmin.name}`],
    userIds: [hostMember.id],
  });
  const peerChannel = await acceptJointChannelInvite({ inviteId: made.invites[0]!.id, targetServerId: peer.id, acceptedByUserId: peerAdmin.id });
  const { delivered, declared, orchestrator } = recordingOrchestrator();
  const asker = async (server: { id: string }, ownerId: string, channelId: string) => {
    const agent = await createAgent(server.id, `hintjoint${randomUUID().slice(0, 6)}`, { runtime: "claude" });
    await addAgent(channelId, agent.id);
    await updateAgentScopes({ agentId: agent.id, scopes: ["action:prepare", "message:read"], updatedByUserId: ownerId });
    const key = (await mintAgentCredential({ agentId: agent.id, scopes: ["read", "tasks"], name: "hint-joint", issuedVia: "computer", createdByUserId: null })).apiKey;
    await placeOnComputer(declared, agent, ownerId, [OPEN_CARD_HINT_CAPABILITY]);
    return { agent, key };
  };
  const hostAgent = await asker(host, hostOwner.id, made.channel.id);
  const peerAgent = await asker(peer, peerAdmin.id, peerChannel.id);
  const ask = (key: string, channelName: string, to: { name: string }) => agentApi(app.baseUrl, key, "/prepare-action", {
    target: `#${channelName}`,
    action: { type: "question:ask", to: `@${to.name}`, ref: `r-${randomUUID().slice(0, 6)}`, reason: "Before I deploy.", questions: QUESTIONS },
  });
  // The other server's agent can't ask the host's member with a card at all.
  const across = await ask(peerAgent.key, peerChannel.name, hostMember);
  assert.equal(across.status, 400, across.text);
  assert.equal(across.body.errorCode, "INVALID_ACTION");
  // Each agent asks a person of its own server, in its own face of the joint channel.
  const asked = [await ask(hostAgent.key, made.channel.name, hostMember), await ask(peerAgent.key, peerChannel.name, peerAdmin)];
  for (const res of asked) assert.equal(res.status, 201, res.text);
  const cards = asked.map((res) => res.body.messageId);
  const reply = async (channelId: string, sender: { id: string; name: string }, content: string) => {
    const start = delivered.length;
    await broadcastAndDeliver(noopIo(), orchestrator, { channelId, senderType: "user", senderId: sender.id, senderName: sender.name, content });
    // Joint fan-out runs after the send returns.
    const reached = () => [hostAgent, peerAgent].every(({ agent }) => delivered.slice(start).some((entry) => entry.agentId === agent.id));
    for (let i = 0; i < 100 && !reached(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(reached(), "delivered to the agents of both servers");
    return delivered.slice(start);
  };
  const flagOn = (serverId: string) =>
    db.insert(featureFlagRules).values({ flagKey: OPEN_CARD_HINT_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [serverId] });
  const assertNoHint = async (why: string) => {
    // Each asked person answers in a message, from their own server's face.
    const deliveries = [...await reply(made.channel.id, hostMember, "Tue works."), ...await reply(peerChannel.id, peerAdmin, "Wed works.")];
    for (const entry of deliveries) {
      assert.equal("open_card_hint" in entry.message, false, why);
      // Nothing of the cards rides the delivery another way.
      const wire = JSON.stringify(entry.message);
      for (const id of cards) assert.equal(wire.includes(id.slice(0, 8)), false, why);
    }
    for (const id of cards) assert.equal(await hintedAt(id), null, why);
  };
  // On for the host only: the peer's agent (flag off on its own server) is not hinted because the host's flag is on.
  await flagOn(host.id);
  await assertNoHint("flag on for the host server only");
  // On for both: still none in a joint channel, and each card's once is kept.
  await flagOn(peer.id);
  await assertNoHint("flag on for both servers");
});
