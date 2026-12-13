import { createApiTest } from "../test/integration/apiTest";
// "To answer" (#triage:#654; services/toAnswerList.ts, services/toAnswerRealtime.ts,
// docs/contracts/to-answer.md): GET /api/actions/to-answer lists the open question
// and request cards waiting on the caller, only where to_answer_list is on.
// Each card passes canView on the caller's conversation (a private channel's
// and a private thread's cards never reach a non-member) and the card's own
// authority (a card asked of someone else, a public channel the caller can't
// operate cards in). An answered or withdrawn card leaves; no answer is ever
// returned. `to-answer:changed` goes to the people who may list the card.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import {
  TO_ANSWER_CHANGED_SOCKET_EVENT,
  TO_ANSWER_LIST_FEATURE_FLAG_KEY,
  type ActionCardMetadata,
  type QuestionAskAction,
  type ToAnswerChangedEvent,
  type ToAnswerListResponse,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, channelHumans, channels, featureFlagRules, featureFlags, jointChannelServers, messages, servers, tasks } from "../db/schema";
import { createAgent } from "../services/agentService";
import { tokenForHuman } from "../test/integration/credentials";
import { seedBoundGuest } from "../test/guestFixture";
import { connected } from "../test/jointHumanMembershipScenarios";
import { jointHumanReadFixture } from "../test/jointHumanReadFixture";
import { readToAnswerCandidates } from "../services/toAnswerList";
import { prepareArchive, reset as resetPreparedRequest, stored, world } from "../test/preparedRequestFixture";
import * as channelService from "../services/channelService";
import { getOrCreateThread } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { socketUserServerRoom } from "../socket/platformScope";
import { cardRow, headers, post, seed, type Fixture, type Who } from "../test/actionCardFormFixture";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const QUESTIONS = [
  { id: "window", kind: "single", text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] },
  { id: "notes", kind: "text", text: "Anything else?", required: false },
];
/** A one-option card: prepare refuses these since #17262, but cards posted before it are still open and still listed. */
const CONFIRM = [{ id: "ship", kind: "single", text: "OK to ship 1.4.2?", options: [{ value: "yes", label: "Ship it" }] }];
const ask = (to: string, questions: unknown[] = QUESTIONS) => ({ type: "question:ask", to, ref: "t654", questions });
/** Typed into an answer: must never come back in the list. */
const ANSWER_SENTINEL = "answer-sentinel-654";

async function flagOn(serverId: string) {
  const db = getDb();
  await db.insert(featureFlags).values({ key: TO_ANSWER_LIST_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: TO_ANSWER_LIST_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [serverId] });
}

async function prepared(baseUrl: string, f: Fixture, action: unknown, target = `#${f.channel.name}`): Promise<string> {
  const res = await fetch(`${baseUrl}/internal/agent-api/prepare-action`, {
    method: "POST",
    headers: { Authorization: `Bearer ${f.agentKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target, action }),
  });
  const text = await res.text();
  assert.equal(res.status, 201, text);
  return (JSON.parse(text) as { messageId: string }).messageId;
}

/** Posts a card through prepare, then stores `questions` in place of its own, as a card posted before #17262 would be stored. */
async function legacyCard(baseUrl: string, f: Fixture, to: string, questions: unknown[]): Promise<string> {
  const messageId = await prepared(baseUrl, f, ask(to));
  const db = getDb();
  const [card] = await db.select().from(actionCards).where(eq(actionCards.messageId, messageId));
  const payload = { ...(card!.payload as QuestionAskAction), questions } as QuestionAskAction;
  await db.update(actionCards).set({ payload }).where(eq(actionCards.messageId, messageId));
  const [carrier] = await db.select().from(messages).where(eq(messages.id, messageId));
  const metadata = carrier!.actionMetadata as ActionCardMetadata;
  await db.update(messages).set({ actionMetadata: { ...metadata, action: payload } }).where(eq(messages.id, messageId));
  return messageId;
}

async function toAnswer(baseUrl: string, f: Fixture, who: Who) {
  const res = await fetch(`${baseUrl}/api/actions/to-answer`, { headers: headers(f, who) });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as ToAnswerListResponse };
}

async function listed(baseUrl: string, f: Fixture, who: Who): Promise<string[]> {
  const res = await toAnswer(baseUrl, f, who);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.count, res.body.items.length);
  return res.body.items.map((item) => item.messageId);
}

function changes(f: Fixture, messageId: string): Array<{ room: string; payload: ToAnswerChangedEvent }> {
  return f.emitted
    .filter((emit) => emit.event === TO_ANSWER_CHANGED_SOCKET_EVENT && (emit.payload as ToAnswerChangedEvent).messageId === messageId)
    .map((emit) => ({ room: emit.room, payload: emit.payload as ToAnswerChangedEvent }));
}

test("flag off: the route is not there, and no to-answer:changed is sent", async ({ app }) => {
  const f = await seed(app);
  const card = await prepared(app.baseUrl, f, ask(`@${f.alice.name}`));
  const res = await toAnswer(app.baseUrl, f, "alice");
  assert.equal(res.status, 404, res.text);
  assert.equal(res.body.items, undefined);
  assert.deepEqual(changes(f, card), []);
});

test("lists cards asked of the caller and of anyone, newest first; a card asked of someone else, or in a channel the caller can't operate cards in, is not theirs", async ({ app }) => {
  const f = await seed(app);
  await flagOn(f.server.id);
  const forAlice = await prepared(app.baseUrl, f, ask(`@${f.alice.name}`));
  const forOwner = await prepared(app.baseUrl, f, ask(`@${f.owner.name}`));
  const forAnyone = await legacyCard(app.baseUrl, f, "anyone", CONFIRM);

  assert.deepEqual(await listed(app.baseUrl, f, "alice"), [forAnyone, forAlice]);
  assert.deepEqual(await listed(app.baseUrl, f, "owner"), [forAnyone, forOwner]);
  // Bob reads the public channel but is not in it: he can't answer its cards, so none waits on him.
  assert.deepEqual(await listed(app.baseUrl, f, "bob"), []);

  const { body } = await toAnswer(app.baseUrl, f, "alice");
  const [anyone, mine] = body.items;
  assert.equal(anyone!.kind, "confirm");
  assert.equal(anyone!.addressee, "anyone");
  assert.equal(anyone!.text, "OK to ship 1.4.2?");
  assert.equal(anyone!.moreQuestions, 0);
  assert.equal(mine!.kind, "question");
  assert.equal(mine!.addressee, "you");
  assert.equal(mine!.text, "Which window?");
  assert.equal(mine!.moreQuestions, 1);
  assert.deepEqual(mine!.conversation, { id: f.channel.id, type: "channel", name: f.channel.name });
  assert.deepEqual(mine!.requester, { type: "agent", id: f.agent.id, name: f.agent.displayName?.trim() || f.agent.name });
  assert.ok(mine!.expiresAt && Date.parse(mine!.expiresAt) > Date.now());
});

test("a private channel's card and a private thread's card reach only the private channel's members", async ({ app }) => {
  const f = await seed(app);
  await flagOn(f.server.id);
  await channelService.addAgent(f.hidden.id, f.agent.id);
  const inPrivate = await prepared(app.baseUrl, f, ask("anyone"), `#${f.hidden.name}`);
  const parent = await createMessage(f.hidden.id, "user", f.bob.id, "private parent");
  const thread = await getOrCreateThread(parent.id, f.bob.id, "user");
  const inThread = await prepared(app.baseUrl, f, ask("anyone"), `#${f.hidden.name}:${parent.id.slice(0, 8)}`);

  assert.deepEqual(await listed(app.baseUrl, f, "bob"), [inThread, inPrivate]);
  const { body } = await toAnswer(app.baseUrl, f, "bob");
  assert.equal(body.items[0]!.conversation.id, thread.id);
  assert.deepEqual(body.items[0]!.conversation.parent, { id: f.hidden.id, type: "private", name: f.hidden.name });
  assert.equal(body.items[0]!.conversation.parentMessageId, parent.id);
  // Alice and the owner are not in the private channel: neither card, nor any word of them.
  for (const who of ["alice", "owner"] as const) {
    const res = await toAnswer(app.baseUrl, f, who);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body, { items: [], count: 0 });
    // The live event never goes to them either.
    const rooms = [...changes(f, inPrivate), ...changes(f, inThread)].map((change) => change.room);
    assert.ok(!rooms.includes(socketUserServerRoom(f[who].id, f.server.id)), `${who} got a private card's event`);
  }
  assert.ok(changes(f, inThread).some((change) => change.room === socketUserServerRoom(f.bob.id, f.server.id) && change.payload.change === "opened"));

  // Losing access drops the card at the next read.
  await getDb().delete(channelHumans).where(and(eq(channelHumans.channelId, f.hidden.id), eq(channelHumans.userId, f.bob.id)));
  assert.deepEqual(await listed(app.baseUrl, f, "bob"), []);
});

test("answered or withdrawn: the card leaves, the people who listed it are told who ended it, and no answer is returned", async ({ app }) => {
  const f = await seed(app);
  await flagOn(f.server.id);
  const forAnyone = await prepared(app.baseUrl, f, ask("anyone"));
  const forAlice = await prepared(app.baseUrl, f, ask(`@${f.alice.name}`));
  const aliceRoom = socketUserServerRoom(f.alice.id, f.server.id);
  const ownerRoom = socketUserServerRoom(f.owner.id, f.server.id);
  // "anyone": the people who may answer there (its members, the owner); not Bob, who reads the channel but is not in it.
  assert.deepEqual(changes(f, forAnyone).map((change) => [change.room, change.payload.change]).sort(), [[aliceRoom, "opened"], [ownerRoom, "opened"]].sort());
  assert.deepEqual(changes(f, forAlice).map((change) => [change.room, change.payload.change]), [[aliceRoom, "opened"]]);

  const answered = await post(app.baseUrl, f, "owner", `${forAnyone}/execute`, { expectedState: "prepared", form: { id: "answers", values: { window: { selected: ["tue"] }, notes: ANSWER_SENTINEL } } });
  assert.equal(answered.status, 200, answered.text);
  const ended = changes(f, forAnyone).filter((change) => change.payload.change === "ended");
  assert.deepEqual(ended.map((change) => change.room).sort(), [aliceRoom, ownerRoom].sort());
  assert.ok(!JSON.stringify(ended).includes(ANSWER_SENTINEL), "the event carries no answer");
  assert.deepEqual(ended[0]!.payload, { serverId: f.server.id, messageId: forAnyone, change: "ended", state: "executed", byUserId: f.owner.id, byName: f.owner.displayName });

  const withdrawn = await fetch(`${app.baseUrl}/internal/agent-api/actions/${forAlice}/withdraw`, { method: "POST", headers: { Authorization: `Bearer ${f.agentKey}`, "Content-Type": "application/json" } });
  assert.equal(withdrawn.status, 200, await withdrawn.text());
  assert.ok(changes(f, forAlice).some((change) => change.room === aliceRoom && change.payload.change === "ended" && change.payload.state === "withdrawn"));

  const res = await toAnswer(app.baseUrl, f, "alice");
  assert.deepEqual(res.body, { items: [], count: 0 });
});

test("an item carries exactly its contract's fields: no answer, form value or submitted input can ride along", async ({ app }) => {
  const f = await seed(app);
  await flagOn(f.server.id);
  await prepared(app.baseUrl, f, ask(`@${f.alice.name}`));
  const { body } = await toAnswer(app.baseUrl, f, "alice");
  assert.deepEqual(Object.keys(body).sort(), ["count", "items"]);
  assert.deepEqual(Object.keys(body.items[0]!).sort(), ["addressee", "conversation", "createdAt", "expiresAt", "kind", "messageId", "moreQuestions", "requester", "text"]);
});

test("a card in someone else's DM, a card for a Guest, and a card behind the history window are not listed", async ({ app }) => {
  const f = await seed(app);
  await flagOn(f.server.id);
  // Alice's DM with the agent: the owner, an owner of the Server, does not read it.
  const inDm = await prepared(app.baseUrl, f, { type: "question:ask", ref: "dm", questions: QUESTIONS }, `dm:@${f.alice.name}`);
  assert.deepEqual(await listed(app.baseUrl, f, "alice"), [inDm]);
  assert.deepEqual(await listed(app.baseUrl, f, "owner"), []);
  assert.ok(!changes(f, inDm).some((change) => change.room === socketUserServerRoom(f.owner.id, f.server.id)));

  // A Guest answers no question card, "anyone" included.
  const forAnyone = await prepared(app.baseUrl, f, ask("anyone"));
  assert.deepEqual(await listed(app.baseUrl, f, "alice"), [forAnyone, inDm]);
  await seedBoundGuest({ serverId: f.server.id, userId: f.alice.id, channelId: f.channel.id });
  assert.deepEqual(await listed(app.baseUrl, f, "alice"), []);
});

test("the history window: a Free server does not list a card older than its window, Pro does", async ({ app }) => {
  const f = await seed(app);
  await flagOn(f.server.id);
  const card = await prepared(app.baseUrl, f, ask(`@${f.alice.name}`));
  // 31 days old, its own deadline still ahead.
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
  await getDb().update(messages).set({ createdAt: old }).where(eq(messages.id, card));
  await getDb().update(servers).set({ plan: "free" }).where(eq(servers.id, f.server.id));
  assert.deepEqual(await listed(app.baseUrl, f, "alice"), []);
  await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, f.server.id));
  assert.deepEqual(await listed(app.baseUrl, f, "alice"), [card]);
});

test("a Joint Channel's card is listed on each Server through that Server's own projection, never by its storage channel", async ({ app, db, seed: seedFixture }) => {
  const x = await connected({ db, seed: seedFixture });
  await flagOn(x.a.id);
  await flagOn(x.b.id);
  const agent = await createAgent(x.a.id, `joint-asker-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const action = { type: "question:ask", to: "anyone", ref: "joint", questions: QUESTIONS, expiresInMinutes: 1440, addressee: { kind: "anyone" }, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
  const [carrier] = await db.insert(messages).values({
    channelId: x.joint.jointChannel.canonicalChannelId, senderType: "agent", senderId: agent.id, content: "joint question", seq: 50,
    actionMetadata: { kind: "action-card", sourceServerId: x.a.id, action, state: "prepared", executedAt: null, executedByUserId: null, executedByUserName: null, result: null },
  }).returning();
  // Its root, as posting sets it: the joint's canonical channel (the read finds Joint cards by it).
  await db.insert(actionCards).values({ serverId: x.a.id, messageId: carrier!.id, requesterAgentId: agent.id, actionType: "question:ask", payload: action, state: "prepared", rootChannelId: x.joint.jointChannel.canonicalChannelId });
  const read = async (serverId: string) => {
    const res = await fetch(`${app.baseUrl}/api/actions/to-answer`, { headers: { Authorization: `Bearer ${await tokenForHuman(x.owner.email)}`, "X-Server-Id": serverId } });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json() as ToAnswerListResponse).items;
  };
  // The owner is in the joint on both Servers (and so may answer it from either: the card's authority).
  const onHost = await read(x.a.id);
  assert.deepEqual(onHost.map((item) => item.messageId), [carrier!.id]);
  assert.notEqual(onHost[0]!.conversation.id, x.joint.jointChannel.canonicalChannelId);
  const onParticipant = await read(x.b.id);
  assert.deepEqual(onParticipant.map((item) => item.messageId), [carrier!.id]);
  assert.equal(onParticipant[0]!.conversation.id, x.target.id);
  // A root hint a conversion cleared (NULL): still listed on the participant Server.
  await db.update(actionCards).set({ rootChannelId: null }).where(eq(actionCards.messageId, carrier!.id));
  assert.deepEqual((await read(x.b.id)).map((item) => item.messageId), [carrier!.id]);
});

test("a question card past its deadline is still listed: its expiry is soft (#triage:#763)", async ({ app }) => {
  const f = await seed(app);
  await flagOn(f.server.id);
  const card = await prepared(app.baseUrl, f, ask(`@${f.alice.name}`));
  assert.deepEqual(await listed(app.baseUrl, f, "alice"), [card]);
  // Its expiresAt in the past, on its row and its carrier alike.
  const row = await cardRow(card);
  const action = { ...(row.payload as QuestionAskAction), expiresAt: "2001-01-01T00:00:00.000Z" };
  await getDb().update(actionCards).set({ payload: action }).where(eq(actionCards.messageId, card));
  const [carrier] = await getDb().select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, card));
  await getDb().update(messages).set({ actionMetadata: { ...(carrier!.actionMetadata as ActionCardMetadata), action } }).where(eq(messages.id, card));
  assert.deepEqual(await listed(app.baseUrl, f, "alice"), [card]);
});

test("a request card asked of the caller is listed with its note and its card's title", async ({ app }) => {
  const w = await world(app);
  try {
    await flagOn(w.server.id);
    const card = await prepareArchive(app.baseUrl, w, "owner", "Archiving the old ops room.");
    const { body } = await toAnswer(app.baseUrl, w, "owner");
    assert.deepEqual(body.items.map((item) => item.messageId), [card.messageId]);
    const [item] = body.items;
    assert.equal(item!.kind, "request");
    assert.equal(item!.addressee, "you");
    assert.equal(item!.text, "Archiving the old ops room.");
    assert.equal(item!.request!.title.key, (await stored(card.messageId)).action.display.title);
    assert.deepEqual(await listed(app.baseUrl, w, "alice"), []);
  } finally {
    resetPreparedRequest();
  }
});

test("the candidate bound is a superset: a Joint thread's card stays a candidate when the root projection is disconnected (the checks decide)", async ({ app, db, seed: seedFixture }) => {
  const x = await jointHumanReadFixture({ db, seed: seedFixture });
  await flagOn(x.b.id);
  const thread = x.children[0]!;
  const agent = await createAgent(x.a.id, `joint-thread-asker-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const action = { type: "question:ask", to: "anyone", ref: "joint-thread", questions: QUESTIONS, expiresInMinutes: 1440, addressee: { kind: "anyone" }, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
  const [carrier] = await db.insert(messages).values({
    channelId: thread.storage.id, senderType: "agent", senderId: agent.id, content: "joint thread question", seq: 60,
    actionMetadata: { kind: "action-card", sourceServerId: x.a.id, action, state: "prepared", executedAt: null, executedByUserId: null, executedByUserName: null, result: null },
  }).returning();
  // Its root is the parent joint's canonical channel, as posting sets it.
  await db.insert(actionCards).values({ serverId: x.a.id, messageId: carrier!.id, requesterAgentId: agent.id, actionType: "question:ask", payload: action, state: "prepared", rootChannelId: x.joint.jointChannel.canonicalChannelId });
  // B's projection of the root joint is disconnected; its projection of the thread stays active.
  await db.update(jointChannelServers).set({ status: "disconnected" })
    .where(and(eq(jointChannelServers.jointChannelId, x.joint.jointChannel.id), eq(jointChannelServers.serverId, x.b.id)));
  const ids = (await readToAnswerCandidates(x.b.id, x.peer.id, undefined, null)).map((row) => row.messageId);
  assert.ok(ids.includes(carrier!.id), "the bound keeps it a candidate; the carrier condition and per-card checks decide");
  // And the read stays safe: whatever the checks decide, it is never shown by the joint's storage channel.
  const res = await fetch(`${app.baseUrl}/api/actions/to-answer`, { headers: { Authorization: `Bearer ${await tokenForHuman(x.peer.email)}`, "X-Server-Id": x.b.id } });
  assert.equal(res.status, 200, await res.clone().text());
  for (const item of (await res.json() as ToAnswerListResponse).items) assert.notEqual(item.conversation.id, thread.storage.id);
});

test("a Joint thread's and task's card on a participant Server names the local parent channel, the thread's parent message, and the canonical id (#triage:#800)", async ({ app, db, seed: seedFixture }) => {
  const x = await jointHumanReadFixture({ db, seed: seedFixture });
  await flagOn(x.b.id);
  const [thread, task] = x.children as [typeof x.children[number], typeof x.children[number]];
  // As production links them: the parent message names its canonical thread, the task its canonical conversation,
  // and a thread's local face is created with no parent of its own (channelService.ensureJointThreadProjectionForLocalParent).
  await db.update(messages).set({ threadId: thread.storage.id }).where(eq(messages.id, thread.storage.parentMessageId!));
  await db.update(tasks).set({ conversationChannelId: task.storage.id }).where(eq(tasks.id, task.storage.taskId!));
  await db.update(channels).set({ parentChannelId: null }).where(eq(channels.id, thread.local.id));
  const agent = await createAgent(x.a.id, `joint-800-asker-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const action = { type: "question:ask", to: "anyone", ref: "joint-800", questions: QUESTIONS, expiresInMinutes: 1440, addressee: { kind: "anyone" }, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
  const carriers: string[] = [];
  for (const [index, { storage }] of [thread, task].entries()) {
    const [carrier] = await db.insert(messages).values({
      channelId: storage.id, senderType: "agent", senderId: agent.id, content: `joint 800 question ${index}`, seq: 70 + index,
      actionMetadata: { kind: "action-card", sourceServerId: x.a.id, action, state: "prepared", executedAt: null, executedByUserId: null, executedByUserName: null, result: null },
    }).returning();
    // Asked from the participant Server (its agent's card), so the card's authority is B's own local face.
    await db.insert(actionCards).values({ serverId: x.b.id, messageId: carrier!.id, requesterAgentId: agent.id, actionType: "question:ask", payload: action, state: "prepared", rootChannelId: x.joint.jointChannel.canonicalChannelId });
    carriers.push(carrier!.id);
  }
  const res = await fetch(`${app.baseUrl}/api/actions/to-answer`, { headers: { Authorization: `Bearer ${await tokenForHuman(x.peer.email)}`, "X-Server-Id": x.b.id } });
  assert.equal(res.status, 200, await res.clone().text());
  const byMessage = new Map((await res.json() as ToAnswerListResponse).items.map((item) => [item.messageId, item.conversation]));
  assert.deepEqual(byMessage.get(carriers[0]!), {
    id: thread.local.id, type: "thread", name: thread.local.name,
    parent: { id: x.target.id, type: x.target.type, name: x.target.name },
    parentMessageId: thread.storage.parentMessageId,
    canonicalId: thread.storage.id,
  });
  assert.deepEqual(byMessage.get(carriers[1]!), {
    id: task.local.id, type: "task", name: task.local.name,
    parent: { id: x.target.id, type: x.target.type, name: x.target.name },
    canonicalId: task.storage.id,
  });
});
