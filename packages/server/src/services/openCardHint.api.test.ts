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
  OPEN_CARD_HINT_FEATURE_FLAG_KEY,
  type ActionCardMetadata,
  type AgentMessage,
  type QuestionAskAction,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, featureFlagRules, messages } from "../db/schema";
import { withTraceRoot } from "../tracing/semanticTrace";
import { withChannelDelivery } from "../test/orchestratorStub";
import { cardRow, post, seed, type Fixture } from "../test/actionCardFormFixture";
import { createAgent } from "./agentService";
import { addAgent, addHuman, createChannel, getOrCreateThread, removeAgent } from "./channelService";
import { __setFlagReadCacheTtlForTests } from "./featureFlagReadCache";
import { broadcastAndDeliver, createMessage } from "./messageService";
import { OPEN_CARD_HINT_ATTACHED_EVENT, planOpenCardHints } from "./openCardHint";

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

async function fixture(app: Parameters<typeof seed>[0] & { baseUrl: string }, options: { flag: boolean } = { flag: true }) {
  const f = await seed(app);
  if (options.flag) {
    await getDb().insert(featureFlagRules).values({ flagKey: OPEN_CARD_HINT_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [f.server.id] });
  }
  const delivered: Array<{ agentId: string; message: AgentMessage }> = [];
  const orchestrator = withChannelDelivery({
    deliverMessage: async (agentId: string, message: AgentMessage) => { delivered.push({ agentId, message }); },
  }) as any;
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
  return { ...f, delivered, send, ask };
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
  });
  assert.deepEqual([...await plan()], []);
  assert.equal(await hintedAt(card), null);
  const refused = await agentApi(app.baseUrl, f.agentKey, `/actions/${card}/withdraw`, { handledBy: typed.id });
  assert.equal(refused.status, 400, refused.text);
  await addAgent(room.id, f.agent.id);
  assert.deepEqual([...await plan()], [[f.agent.id, { cards: [card.slice(0, 8)], asked: f.alice.name, message: typed.id.slice(0, 8) }]]);
});
