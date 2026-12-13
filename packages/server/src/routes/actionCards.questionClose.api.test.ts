import { createApiTest } from "../test/integration/apiTest";
// Closing a question card without answering (POST /api/actions/:messageId/close):
// exactly the people who may answer a card may close it; the card ends
// `closed` with who and when, a state of its own beside answered, expired and
// withdrawn; its agent is told in the card's thread; a card that already ended
// says how; and a late answer or withdraw is told it was closed, and by whom.
// `closed` is what is stored and what an agent reads; a person's client is
// served `expired` with `closedAt` and `closedBy` (the released mobile apps
// draw a state they do not know as still open).
import assert from "node:assert/strict";

import { and, eq } from "drizzle-orm";
import type { ActionCardMetadata, QuestionAskAction } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, agents, channels, inboxNotificationFacts, messageMentions, messages, productEvents, serverMembers, threadFollows } from "../db/schema";
import { afterEach } from "vitest";
import { emitActionCardMessageUpdated, setBeforeActionCardExecutionLockForTest, sweepExpiredQuestionCards } from "../services/actionCardsService";
import * as channelService from "../services/channelService";
import { cardRow, headers, post, prepareCreate, seed, type Fixture, type Who } from "../test/actionCardFormFixture";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

afterEach(() => {
  setBeforeActionCardExecutionLockForTest(null);
});

const QUESTIONS = [
  { id: "window", kind: "single", text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] },
];
const NEXT_STEP = "Carry on with your own judgment and say what you chose; don't ask the same thing again with a new card.";

async function agentApi(baseUrl: string, key: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Record<string, unknown> & { metadata: ActionCardMetadata; messageId: string } };
}

/** A question card asked of `to` (alice by default) in the fixture's channel. */
async function ask(f: Fixture, baseUrl: string, to = `@${f.alice.name}`) {
  const res = await agentApi(baseUrl, f.agentKey, "/prepare-action", { target: `#${f.channel.name}`, action: { type: "question:ask", to, ref: "deploy-1", questions: QUESTIONS } });
  assert.equal(res.status, 201, res.text);
  return res.body.messageId;
}

const close = (baseUrl: string, f: Fixture, who: Who, messageId: string) => post(baseUrl, f, who, `${messageId}/close`, {});
const answer = (baseUrl: string, f: Fixture, who: Who, messageId: string) =>
  post(baseUrl, f, who, `${messageId}/execute`, { expectedState: "prepared", form: { id: "answers", values: { window: { selected: ["tue"] } } } });

async function storedMetadata(messageId: string): Promise<ActionCardMetadata> {
  const [row] = await getDb().select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, messageId));
  return row!.actionMetadata as ActionCardMetadata;
}

/** The card's replies to its agent, in its thread. */
async function repliesTo(f: Fixture, messageId: string): Promise<string[]> {
  const [thread] = await getDb().select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, messageId)));
  if (!thread) return [];
  const rows = await getDb().select().from(messages).where(and(eq(messages.channelId, thread.id), eq(messages.systemSubtype, "action_card.result_reply")));
  return rows.map((row) => row.content).filter((content) => content.startsWith(`@${f.agent.name} `));
}

/** Moves a card's expiresAt into the past, on its row and its carrier alike. */
async function backdate(messageId: string) {
  const row = await cardRow(messageId);
  const action = { ...(row.payload as QuestionAskAction), expiresAt: "2001-01-01T00:00:00.000Z" };
  await getDb().update(actionCards).set({ payload: action }).where(eq(actionCards.messageId, messageId));
  await getDb().update(messages).set({ actionMetadata: { ...await storedMetadata(messageId), action } }).where(eq(messages.id, messageId));
}

/** The card as a person's client reads it in the channel history. */
async function humanRead(baseUrl: string, f: Fixture, who: Who, messageId: string): Promise<ActionCardMetadata> {
  const res = await fetch(`${baseUrl}/api/messages/channel/${f.channel.id}?limit=50`, { headers: headers(f, who) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { messages: Array<{ id: string; actionMetadata?: ActionCardMetadata }> };
  const message = body.messages.find((candidate) => candidate.id === messageId);
  assert.ok(message?.actionMetadata, "the card is in the history");
  return message.actionMetadata;
}

/** Nothing about the card changed: its row and carrier are open, and its agent heard nothing. */
async function assertStillOpen(f: Fixture, messageId: string) {
  assert.equal((await cardRow(messageId)).state, "prepared");
  const stored = await storedMetadata(messageId);
  assert.equal(stored.state, "prepared");
  assert.equal("closedAt" in stored || "closedBy" in stored, false);
  assert.deepEqual(await repliesTo(f, messageId), []);
}

test("the person asked closes the card: it ends closed with who and when, its agent is told in the card's thread, and a late answer is refused QUESTION_CLOSED", async ({ app }) => {
  const f = await seed(app);
  const messageId = await ask(f, app.baseUrl);
  const before = Date.now();
  const closed = await close(app.baseUrl, f, "alice", messageId);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.messageId, messageId);
  // The closer's own client is answered as every client is served: `expired`, with who closed it.
  assert.equal(closed.body.metadata.state, "expired");
  assert.deepEqual(closed.body.metadata.closedBy, { userId: f.alice.id, handle: f.alice.name });
  assert.ok(closed.body.metadata.closedAt);

  // Recorded as closed, a state of its own (not answered, expired or withdrawn), on the row and the carrier alike.
  const row = await cardRow(messageId);
  assert.equal(row.state, "closed");
  assert.equal(row.executedAt, null, "not an answer");
  assert.equal(row.executedByUserId, null);
  assert.equal(row.result, null);
  const stored = await storedMetadata(messageId);
  assert.equal(stored.state, "closed");
  assert.deepEqual(stored.closedBy, { userId: f.alice.id, handle: f.alice.name });
  const closedAt = Date.parse(stored.closedAt!);
  assert.ok(closedAt >= before - 1000 && closedAt <= Date.now() + 1000, stored.closedAt!);
  assert.equal(stored.withdrawnAt ?? null, null);
  assert.equal(stored.executedAt ?? null, null);
  assert.equal("answererCanClose" in stored, false, "served only, never stored");
  assert.ok(stored.presentation?.card?.forms?.answers, "not drawn again: the card is as it was asked");
  // No answer was recorded in the funnel: a close is not a success.
  const events = await getDb().select({ eventType: productEvents.eventType }).from(productEvents).where(eq(productEvents.subjectId, row.id));
  assert.equal(events.some((event) => event.eventType === "action_card.execute_success"), false);

  // The agent's reply, word for word: who closed it, what to do now, and the command that reads the card.
  const short = messageId.slice(0, 8);
  assert.deepEqual(await repliesTo(f, messageId), [[
    `@${f.agent.name} @${f.alice.name} closed your question card ${short} without answering. ${NEXT_STEP}`,
    `Read the card: raft message read --target "#${f.channel.name}" --around ${short}`,
  ].join("\n")]);
  // It reaches the agent as a mention, as an answer's reply does.
  assert.ok(f.deliveries.some((delivery) => delivery.agentId === f.agent.id && JSON.stringify(delivery.payload).includes("closed your question card")), "delivered to the agent");
  // Open clients redraw the card: the live broadcast serves it as a read does.
  const update = f.emitted.filter((entry) => entry.event === "message:updated" && (entry.payload as { id?: string }).id === messageId).at(-1);
  const broadcast = (update?.payload as { actionMetadata: ActionCardMetadata } | undefined)?.actionMetadata;
  assert.equal(broadcast?.state, "expired");
  assert.deepEqual(broadcast?.closedBy, { userId: f.alice.id, handle: f.alice.name });

  // An answer after it: told the card was closed; nothing is written and the agent hears nothing more.
  const late = await answer(app.baseUrl, f, "alice", messageId);
  assert.equal(late.status, 409, late.text);
  assert.equal(late.body.errorCode, "QUESTION_CLOSED");
  assert.equal(late.body.error, "This question was closed without an answer; your answers were not sent");
  assert.equal((await cardRow(messageId)).state, "closed");
  assert.equal((await repliesTo(f, messageId)).length, 1);
});

// The reply names the closer as `@handle` in its text, as the answered reply names who answered. Naming
// is not mentioning: a system reply's mentions are the list its poster passes (postActionCardResultReply's
// personalAttentionTargets: whoever asked for the card), never parsed from its text.
test("the closed reply mentions only the agent: the closer, named in its text, gets no mention, nothing unread and no follow from it", async ({ app }) => {
  const f = await seed(app);
  const db = getDb();
  // In a channel, and in the person's DM with the agent (whose people follow its threads).
  for (const target of [`#${f.channel.name}`, `dm:@${f.alice.name}`]) {
    const inDm = target.startsWith("dm:");
    const prepared = await agentApi(app.baseUrl, f.agentKey, "/prepare-action", {
      target, action: { type: "question:ask", ...(inDm ? {} : { to: `@${f.alice.name}` }), questions: QUESTIONS },
    });
    assert.equal(prepared.status, 201, prepared.text);
    const messageId = prepared.body.messageId;
    assert.equal((await close(app.baseUrl, f, "alice", messageId)).status, 200);
    const [thread] = await db.select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, messageId)));
    assert.ok(thread, target);
    const [reply] = await db.select().from(messages).where(and(eq(messages.channelId, thread.id), eq(messages.systemSubtype, "action_card.result_reply")));
    assert.ok(reply?.content.startsWith(`@${f.agent.name} @${f.alice.name} closed your question card `), reply?.content);

    // The one mention is the agent's.
    const mentions = await db.select({ targetType: messageMentions.targetType, targetId: messageMentions.targetId })
      .from(messageMentions).where(eq(messageMentions.messageId, reply.id));
    assert.deepEqual(mentions, [{ targetType: "agent", targetId: f.agent.id }], target);
    const facts = await db.select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, reply.id));
    assert.deepEqual(facts.filter((fact) => fact.personalMention).map((fact) => `${fact.receiverType}:${fact.receiverId}`), [`agent:${f.agent.id}`], target);
    const agentFact = facts.find((fact) => fact.receiverType === "agent" && fact.receiverId === f.agent.id);
    assert.equal(agentFact?.unreadEligible, true, "unread for the agent: it must wake it");
    // The closer: at most the thread's ordinary activity, born read (they caused it); never a mention.
    const closerFacts = facts.filter((fact) => fact.receiverType === "user" && fact.receiverId === f.alice.id);
    assert.equal(closerFacts.length, inDm ? 1 : 0, target);
    assert.ok(closerFacts.every((fact) => fact.personalMention === false && fact.unreadEligible === false), target);
    // The reply starts the agent's follow of the thread, not the closer's.
    const follows = await db.select({ followerType: threadFollows.followerType, followerId: threadFollows.followerId, reason: threadFollows.reason })
      .from(threadFollows).where(eq(threadFollows.threadChannelId, thread.id));
    assert.ok(follows.some((follow) => follow.followerType === "agent" && follow.followerId === f.agent.id), target);
    assert.equal(follows.some((follow) => follow.followerType === "user" && follow.followerId === f.alice.id && follow.reason === "mentioned"), false, target);
    if (!inDm) assert.equal(follows.some((follow) => follow.followerType === "user" && follow.followerId === f.alice.id), false, "no follow at all in a channel");
  }
});

test("only who may answer may close: someone else, the asking agent's own owner, a Guest, a member outside the channel and an agent are refused, and the card stays open", async ({ app }) => {
  const f = await seed(app);
  const messageId = await ask(f, app.baseUrl);
  // The server owner, also made the asking agent's creator: no right of their own to a card asked of alice.
  await getDb().update(agents).set({ creatorType: "user", creatorId: f.owner.id }).where(eq(agents.id, f.agent.id));
  const owner = await close(app.baseUrl, f, "owner", messageId);
  assert.equal(owner.status, 403, owner.text);
  assert.equal(owner.body.errorCode, "NOT_ADDRESSEE");
  // The same refusal the answer check gives them: one rule, not two.
  const ownerAnswer = await answer(app.baseUrl, f, "owner", messageId);
  assert.deepEqual([owner.status, owner.body.errorCode, owner.body.error], [ownerAnswer.status, ownerAnswer.body.errorCode, ownerAnswer.body.error]);
  // A member who is not in the channel.
  const outside = await close(app.baseUrl, f, "bob", messageId);
  assert.equal(outside.status, 403, outside.text);
  assert.equal(outside.body.errorCode, "FORBIDDEN");
  const outsideAnswer = await answer(app.baseUrl, f, "bob", messageId);
  assert.deepEqual([outside.status, outside.body.errorCode, outside.body.error], [outsideAnswer.status, outsideAnswer.body.errorCode, outsideAnswer.body.error]);
  // An agent's key reaches no person's route, the asking agent's included; and the Agent API has no close.
  const asAgent = await fetch(`${app.baseUrl}/api/actions/${messageId}/close`, {
    method: "POST", headers: { Authorization: `Bearer ${f.agentKey}`, "Content-Type": "application/json", "X-Server-Id": f.server.id }, body: "{}",
  });
  assert.equal(asAgent.status, 401, await asAgent.text());
  const agentRoute = await fetch(`${app.baseUrl}/internal/agent-api/actions/${messageId}/close`, { method: "POST", headers: { Authorization: `Bearer ${f.agentKey}` } });
  assert.ok(agentRoute.status === 401 || agentRoute.status === 404, `the Agent API has no close route (${agentRoute.status})`);
  await assertStillOpen(f, messageId);

  // A Guest bound to the channel operates other cards there, but answers no question card: nor closes one, `anyone` or named.
  await getDb().update(serverMembers).set({ role: "guest", guestChannelId: f.channel.id })
    .where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.bob.id)));
  await channelService.addHuman(f.channel.id, f.bob.id);
  const anyone = await ask(f, app.baseUrl, "anyone");
  for (const id of [messageId, anyone]) {
    const guest = await close(app.baseUrl, f, "bob", id);
    assert.equal(guest.status, 403, guest.text);
    assert.equal(guest.body.errorCode, "NOT_ADDRESSEE");
    await assertStillOpen(f, id);
  }
  // Only a question card is closed this way (a plain card by its own path, actionCards.plainWithdrawClose.api.test.ts;
  // a type outside that list not at all).
  const create = await prepareCreate(f);
  await getDb().update(actionCards).set({ actionType: "integration:approve_agent_login" }).where(eq(actionCards.messageId, create.messageId));
  const notQuestion = await close(app.baseUrl, f, "owner", create.messageId);
  assert.equal(notQuestion.status, 409, notQuestion.text);
  assert.equal(notQuestion.body.errorCode, "NOT_CLOSABLE");
  assert.equal((await cardRow(create.messageId)).state, "prepared");
});

test("a card asked of anyone: whoever may answer it may close it, and the reply names them", async ({ app }) => {
  const f = await seed(app);
  const messageId = await ask(f, app.baseUrl, "anyone");
  const closed = await close(app.baseUrl, f, "owner", messageId);
  assert.equal(closed.status, 200, closed.text);
  assert.deepEqual((await storedMetadata(messageId)).closedBy, { userId: f.owner.id, handle: f.owner.name });
  const [reply] = await repliesTo(f, messageId);
  assert.ok(reply?.startsWith(`@${f.agent.name} @${f.owner.name} closed your question card ${messageId.slice(0, 8)} without answering. `), reply);
  // Closed for everyone: another member's answer is refused.
  const late = await answer(app.baseUrl, f, "alice", messageId);
  assert.equal(late.status, 409, late.text);
  assert.equal(late.body.errorCode, "QUESTION_CLOSED");
});

test("a close is idempotent: a card that already ended (answered, withdrawn, stored expired, closed) is answered as it is, alreadyEnded, and nothing changes; one past its time is still closed", async ({ app }) => {
  const f = await seed(app);
  // Answered: 200 with the card as it is, so a second tab draws the answer at once (action-card.v1 schemaVersion 11, the close press).
  const answered = await ask(f, app.baseUrl);
  assert.equal((await answer(app.baseUrl, f, "alice", answered)).status, 200);
  const afterAnswer = await close(app.baseUrl, f, "alice", answered);
  assert.equal(afterAnswer.status, 200, afterAnswer.text);
  assert.equal(afterAnswer.body.alreadyEnded, true);
  assert.equal(afterAnswer.body.metadata.state, "executed");
  assert.equal((await cardRow(answered)).state, "executed");
  assert.equal((await repliesTo(f, answered)).length, 1, "only the answer's reply");

  // Withdrawn by its agent.
  const withdrawn = await ask(f, app.baseUrl);
  assert.equal((await agentApi(app.baseUrl, f.agentKey, `/actions/${withdrawn}/withdraw`)).status, 200);
  const afterWithdraw = await close(app.baseUrl, f, "alice", withdrawn);
  assert.equal(afterWithdraw.status, 200, afterWithdraw.text);
  assert.equal(afterWithdraw.body.alreadyEnded, true);
  assert.equal(afterWithdraw.body.metadata.state, "withdrawn");
  assert.equal((await cardRow(withdrawn)).state, "withdrawn");
  assert.deepEqual(await repliesTo(f, withdrawn), []);

  // Stored expired before question card expiry became soft (#triage:#763): as it is.
  const legacy = await ask(f, app.baseUrl);
  await getDb().update(actionCards).set({ state: "expired" }).where(eq(actionCards.messageId, legacy));
  const afterLegacy = await close(app.baseUrl, f, "alice", legacy);
  assert.equal(afterLegacy.status, 200, afterLegacy.text);
  assert.equal(afterLegacy.body.alreadyEnded, true);
  assert.equal((await cardRow(legacy)).state, "expired");
  assert.deepEqual(await repliesTo(f, legacy), []);

  // Past its time, announced by the sweep or not: the expiry is soft, so it can still be closed, and the agent hears who closed it.
  for (const swept of [true, false]) {
    const late = await ask(f, app.baseUrl);
    await backdate(late);
    if (swept) assert.equal(await sweepExpiredQuestionCards(app.app.get("io") as never, app.app.get("agentOrchestrator") as never), 1);
    const afterTime = await close(app.baseUrl, f, "alice", late);
    assert.equal(afterTime.status, 200, afterTime.text);
    assert.equal((await cardRow(late)).state, "closed");
    const replies = await repliesTo(f, late);
    assert.equal(replies.length, swept ? 2 : 1);
    assert.match(replies.at(-1) ?? "", / closed your question card /);
  }

  // Closed already: the second close answers the card as it is, and the agent is told once.
  const closed = await ask(f, app.baseUrl);
  const first = await close(app.baseUrl, f, "alice", closed);
  assert.equal(first.status, 200);
  assert.equal(first.body.alreadyEnded, undefined, "the press that ended it");
  const again = await close(app.baseUrl, f, "alice", closed);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.alreadyEnded, true);
  assert.equal(again.body.metadata.closedBy?.userId, f.alice.id);
  assert.equal((await repliesTo(f, closed)).length, 1);
  // Nothing else reopens or re-ends a closed card: a result recorded for it, confirming it again, and the
  // expiry sweep once its time has passed all leave it closed, and its agent hears nothing more.
  const answers = { kind: "question-answers", ref: null, answeredBy: { userId: f.alice.id, handle: f.alice.name }, answeredAt: new Date().toISOString(), answers: {} };
  const marked = await post(app.baseUrl, f, "alice", `${closed}/mark-executed`, { result: answers });
  assert.equal(marked.status, 409, marked.text);
  assert.equal(marked.body.errorCode, "BAD_STATE");
  assert.equal(marked.body.code, "BAD_STATE", "an ActionCardError carries its code as `code` too (the install dialog's stale-card 409s read it)");
  const reconfirmed = await post(app.baseUrl, f, "alice", `${closed}/reconfirm`, {});
  assert.ok(reconfirmed.status >= 400, reconfirmed.text);
  await backdate(closed);
  assert.equal(await sweepExpiredQuestionCards(app.app.get("io") as never, app.app.get("agentOrchestrator") as never), 0);
  assert.equal((await cardRow(closed)).state, "closed");
  assert.equal((await storedMetadata(closed)).state, "closed");
  assert.equal((await repliesTo(f, closed)).length, 1);
});

// One end wins, whichever way they cross: each side ends the card with a write conditional on the row
// still being `prepared` inside its one transaction (the close's UPDATE; the answer's claim, held to its
// commit), so the other finds nothing to write, is told how the card ended, and posts no reply. PGlite
// runs one connection, so the interleavings are made here by order and by execute's own hook; two
// connections racing for the card's locks are actionCardFormSubmit.realPg.test.ts's.
test("a close and an answer that cross: one ends the card, the other is told which, and the agent gets exactly one reply (never both)", async ({ app }) => {
  const f = await seed(app);
  const answeredReply = (messageId: string) => `@${f.agent.name} your question \`${messageId.slice(0, 8)}\` (ref: deploy-1) was answered by @${f.alice.name}.`;
  const closedReply = (messageId: string, by: string) => `@${f.agent.name} @${by} closed your question card ${messageId.slice(0, 8)} without answering. `;
  const assertEndedOnce = async (messageId: string, state: "closed" | "executed", reply: string) => {
    const row = await cardRow(messageId);
    assert.equal(row.state, state);
    assert.equal((await storedMetadata(messageId)).state, state, "the row and the message agree");
    // The loser wrote nothing: an answered card has no closer, a closed card no answer.
    const stored = await storedMetadata(messageId);
    assert.equal(stored.closedBy !== undefined && stored.closedBy !== null, state === "closed");
    assert.equal(row.executedByUserId !== null, state === "executed");
    assert.equal(row.result !== null, state === "executed");
    const replies = await repliesTo(f, messageId);
    assert.equal(replies.length, 1, "one end, one reply");
    assert.ok(replies[0]!.startsWith(reply), replies[0]);
  };

  // The answer passed every check while the card was open; the close commits before the answer's
  // transaction starts. The answer's own transaction finds the card closed and writes nothing.
  const closeFirst = await ask(f, app.baseUrl, "anyone");
  const crossed: { close?: Awaited<ReturnType<typeof close>> } = {};
  setBeforeActionCardExecutionLockForTest(async () => {
    setBeforeActionCardExecutionLockForTest(null);
    crossed.close = await close(app.baseUrl, f, "owner", closeFirst);
  });
  const lateAnswer = await answer(app.baseUrl, f, "alice", closeFirst);
  assert.equal(crossed.close?.status, 200, crossed.close?.text);
  assert.equal(lateAnswer.status, 409, lateAnswer.text);
  assert.equal(lateAnswer.body.errorCode, "QUESTION_CLOSED");
  assert.equal(lateAnswer.body.error, "This question was closed without an answer; your answers were not sent");
  await assertEndedOnce(closeFirst, "closed", closedReply(closeFirst, f.owner.name));

  // The other order: the answer commits first, and the close's conditional write finds nothing to end.
  const answerFirst = await ask(f, app.baseUrl, "anyone");
  assert.equal((await answer(app.baseUrl, f, "alice", answerFirst)).status, 200);
  const lateClose = await close(app.baseUrl, f, "owner", answerFirst);
  assert.equal(lateClose.status, 200, lateClose.text);
  assert.equal(lateClose.body.alreadyEnded, true);
  assert.equal(lateClose.body.metadata.state, "executed", "with the card as it ended");
  await assertEndedOnce(answerFirst, "executed", answeredReply(answerFirst));

  // Sent together: whichever wins, the same holds.
  for (let round = 0; round < 3; round++) {
    const messageId = await ask(f, app.baseUrl, "anyone");
    const [closed, answered] = await Promise.all([close(app.baseUrl, f, "owner", messageId), answer(app.baseUrl, f, "alice", messageId)]);
    assert.equal(closed.status, 200, closed.text);
    if (!closed.body.alreadyEnded) {
      assert.equal(answered.status, 409, answered.text);
      assert.equal(answered.body.errorCode, "QUESTION_CLOSED");
      await assertEndedOnce(messageId, "closed", closedReply(messageId, f.owner.name));
    } else {
      assert.equal(answered.status, 200, answered.text);
      assert.equal(closed.body.metadata.state, "executed");
      await assertEndedOnce(messageId, "executed", answeredReply(messageId));
    }
  }
});

test("a closed card frees its place among the agent's open question cards in the conversation", async ({ app }) => {
  const f = await seed(app);
  const open = [await ask(f, app.baseUrl), await ask(f, app.baseUrl), await ask(f, app.baseUrl)];
  const full = await agentApi(app.baseUrl, f.agentKey, "/prepare-action", { target: `#${f.channel.name}`, action: { type: "question:ask", to: `@${f.alice.name}`, questions: QUESTIONS } });
  assert.equal(full.status, 409, full.text);
  assert.equal(full.body.errorCode, "TOO_MANY_OPEN_QUESTIONS");
  assert.equal((await close(app.baseUrl, f, "alice", open[0]!)).status, 200);
  await ask(f, app.baseUrl);
});

test("withdraw after a close: 409 QUESTION_CLOSED with the card, which names who closed it; nothing changes", async ({ app }) => {
  const f = await seed(app);
  const messageId = await ask(f, app.baseUrl);
  assert.equal((await close(app.baseUrl, f, "alice", messageId)).status, 200);
  const withdraw = await agentApi(app.baseUrl, f.agentKey, `/actions/${messageId.slice(0, 8)}/withdraw`);
  assert.equal(withdraw.status, 409, withdraw.text);
  assert.equal(withdraw.body.errorCode, "QUESTION_CLOSED");
  assert.equal(withdraw.body.error, "This question was closed without an answer before it could be withdrawn");
  assert.equal(withdraw.body.suggestedNextAction, NEXT_STEP);
  assert.equal(withdraw.body.metadata.state, "closed");
  assert.deepEqual(withdraw.body.metadata.closedBy, { userId: f.alice.id, handle: f.alice.name });
  assert.ok(withdraw.body.metadata.closedAt);
  assert.equal("card" in (withdraw.body.metadata.presentation ?? {}), false, "the agent's view");
  assert.equal((await cardRow(messageId)).state, "closed");
  assert.equal((await repliesTo(f, messageId)).length, 1);
});

test("answererCanClose is served only on a question card that can still be answered (reads and broadcasts), and never stored", async ({ app }) => {
  const f = await seed(app);
  const io = app.app.get("io") as never;
  const broadcast = async (messageId: string) => {
    const before = f.emitted.length;
    await emitActionCardMessageUpdated(io, { id: messageId });
    const update = f.emitted.slice(before).find((entry) => entry.event === "message:updated" && (entry.payload as { id?: string }).id === messageId);
    assert.ok(update, "the update was broadcast");
    return (update.payload as { actionMetadata: ActionCardMetadata }).actionMetadata;
  };
  const open = await ask(f, app.baseUrl);
  // The same for every viewer (a card goes to a whole channel in one payload): the person asked, and someone who only reads it.
  for (const who of ["alice", "owner"] as const) assert.equal((await humanRead(app.baseUrl, f, who, open)).answererCanClose, true);
  assert.equal((await broadcast(open)).answererCanClose, true);
  assert.equal("answererCanClose" in await storedMetadata(open), false);
  // Another type of card never carries it.
  const create = await prepareCreate(f);
  assert.equal("answererCanClose" in await humanRead(app.baseUrl, f, "owner", create.messageId), false);

  // Past its time: its expiry is soft (#triage:#763), so it can still be answered, and closed.
  const pastTime = await ask(f, app.baseUrl);
  await backdate(pastTime);
  assert.equal((await humanRead(app.baseUrl, f, "alice", pastTime)).answererCanClose, true);
  assert.equal((await broadcast(pastTime)).answererCanClose, true);

  // Ended any way: closed, answered, withdrawn.
  const closed = await ask(f, app.baseUrl);
  assert.equal((await close(app.baseUrl, f, "alice", closed)).status, 200);
  const answered = await ask(f, app.baseUrl);
  assert.equal((await answer(app.baseUrl, f, "alice", answered)).status, 200);
  assert.equal((await agentApi(app.baseUrl, f.agentKey, `/actions/${open}/withdraw`)).status, 200);
  // (A closed card is served `expired`: the test below.)
  for (const [messageId, state] of [[closed, "expired"], [answered, "executed"], [open, "withdrawn"]] as const) {
    const read = await humanRead(app.baseUrl, f, "alice", messageId);
    assert.equal(read.state, state);
    assert.equal("answererCanClose" in read, false, state);
    assert.equal("answererCanClose" in await broadcast(messageId), false, state);
  }
});

/** The card as its agent reads it (`raft message read`). */
async function agentRead(baseUrl: string, f: Fixture, messageId: string): Promise<ActionCardMetadata> {
  const res = await fetch(`${baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${f.channel.name}`)}&limit=50&consume=false`, {
    headers: { Authorization: `Bearer ${f.agentKey}`, "Content-Type": "application/json" },
  });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { messages: Array<{ id: string; actionMetadata?: ActionCardMetadata }> };
  const message = body.messages.find((candidate) => candidate.id === messageId);
  assert.ok(message?.actionMetadata, "the card is in the agent history");
  return message.actionMetadata;
}

test("a closed card is stored closed; people's clients are served expired with who closed it (reads and the live broadcast); its agent reads closed", async ({ app }) => {
  const f = await seed(app);
  const messageId = await ask(f, app.baseUrl);
  assert.equal((await close(app.baseUrl, f, "alice", messageId)).status, 200);
  const closedBy = { userId: f.alice.id, handle: f.alice.name };
  // Stored as what it is, on the row and the carrier.
  assert.equal((await cardRow(messageId)).state, "closed");
  const stored = await storedMetadata(messageId);
  assert.equal(stored.state, "closed");

  // A person's client, whoever reads: `expired`, a state every released client draws ended, with
  // `closedAt` and `closedBy` (what a client that knows tells it from an expiry by), and nothing to close.
  for (const who of ["alice", "owner"] as const) {
    const read = await humanRead(app.baseUrl, f, who, messageId);
    assert.equal(read.state, "expired", who);
    assert.deepEqual(read.closedBy, closedBy, who);
    assert.equal(read.closedAt, stored.closedAt, who);
    assert.equal("answererCanClose" in read, false, who);
  }
  const before = f.emitted.length;
  await emitActionCardMessageUpdated(app.app.get("io") as never, { id: messageId });
  const update = f.emitted.slice(before).find((entry) => entry.event === "message:updated" && (entry.payload as { id?: string }).id === messageId);
  const broadcast = (update?.payload as { actionMetadata: ActionCardMetadata } | undefined)?.actionMetadata;
  assert.equal(broadcast?.state, "expired");
  assert.deepEqual(broadcast?.closedBy, closedBy);
  assert.equal(broadcast?.closedAt, stored.closedAt);

  // Its agent reads the stored state: told `expired` it would take it that nobody answered, and ask again.
  const asAgent = await agentRead(app.baseUrl, f, messageId);
  assert.equal(asAgent.state, "closed");
  assert.deepEqual(asAgent.closedBy, closedBy);
  assert.equal(asAgent.closedAt, stored.closedAt);
  assert.equal(asAgent.presentation?.card, undefined);

  // A card past its time stays open for both (soft expiry), with no one who closed it.
  const expired = await ask(f, app.baseUrl);
  await backdate(expired);
  assert.equal(await sweepExpiredQuestionCards(app.app.get("io") as never, app.app.get("agentOrchestrator") as never), 1);
  const expiredRead = await humanRead(app.baseUrl, f, "alice", expired);
  assert.equal(expiredRead.state, "prepared");
  assert.equal(expiredRead.closedBy ?? null, null);
  assert.equal((await agentRead(app.baseUrl, f, expired)).state, "prepared");
  // One stored expired before #triage:#763 is `expired` for both.
  await getDb().update(actionCards).set({ state: "expired" }).where(eq(actionCards.messageId, expired));
  await getDb().update(messages).set({ actionMetadata: { ...(await storedMetadata(expired)), state: "expired" } }).where(eq(messages.id, expired));
  assert.equal((await humanRead(app.baseUrl, f, "alice", expired)).state, "expired");
  assert.equal((await agentRead(app.baseUrl, f, expired)).state, "expired");
});
