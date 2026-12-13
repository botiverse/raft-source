import { createApiTest } from "../test/integration/apiTest";
// `raft action list` / `raft action view` (GET /internal/agent-api/actions,
// /actions/:messageId): an agent reads its own action cards. Only its own
// cards on its server: another agent's card, by full id or prefix, is the
// same 404 as no card. Listed: cards that have not ended and are not past
// their deadline, newest first, 20 a page. A card whose conversation the
// agent can no longer read is still listed and withdrawable, but view says
// only its state word. A card is read only through the agent projection
// (no invite addresses, no `presentation.card`). `raft message read` carries
// the card's state (`action_card`).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";
import type { ActionCardMetadata, QuestionAskAction } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, messages, servers } from "../db/schema";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { updateAgentScopes } from "../services/agentScopesService";
import * as channelService from "../services/channelService";
import { cardRow, post, prepareCreate, seed, type Fixture } from "../test/actionCardFormFixture";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const DAY = 24 * 60 * 60 * 1000;
const QUESTIONS = [{ id: "window", kind: "single", text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] }];
const ask = (to: string) => ({ type: "question:ask", to, ref: "deploy-1", questions: QUESTIONS });

type Body = Record<string, unknown> & { messageId: string; metadata: ActionCardMetadata; cards: Array<Record<string, unknown>>; nextBefore?: string };

async function agentApi(baseUrl: string, key: string, path: string, method: "GET" | "POST" = "GET", body?: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Body };
}

async function prepared(f: Fixture, baseUrl: string, action: unknown, target = `#${f.channel.name}`): Promise<string> {
  const res = await agentApi(baseUrl, f.agentKey, "/prepare-action", "POST", { target, action });
  assert.equal(res.status, 201, res.text);
  return res.body.messageId;
}

const list = (baseUrl: string, key: string, query = "") => agentApi(baseUrl, key, `/actions${query}`);
const view = (baseUrl: string, key: string, ref: string) => agentApi(baseUrl, key, `/actions/${ref}`);
const listedIds = (body: Body) => body.cards.map((card) => card.messageId);

async function secondAgentKey(f: Fixture): Promise<string> {
  const other = await createAgent(f.server.id, `other-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await channelService.addAgent(f.channel.id, other.id);
  await updateAgentScopes({ agentId: other.id, scopes: ["action:prepare", "message:read"], updatedByUserId: f.owner.id });
  return (await mintAgentCredential({ agentId: other.id, scopes: ["read", "tasks"], name: "other", issuedVia: "computer", createdByUserId: null })).apiKey;
}

async function storedMetadata(messageId: string): Promise<ActionCardMetadata> {
  const [row] = await getDb().select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, messageId));
  return row!.actionMetadata as ActionCardMetadata;
}

test("list: the agent's open cards, newest first, with where, state, whom they wait on and whether they can be withdrawn; ended ones are not listed", async ({ app }) => {
  const f = await seed(app);
  const question = await prepared(f, app.baseUrl, ask(`@${f.alice.name}`));
  const create = await prepared(f, app.baseUrl, { type: "channel:create", name: `room-${randomUUID().slice(0, 6)}`, visibility: "public" });
  const answeredLater = await prepared(f, app.baseUrl, ask(`@${f.alice.name}`));

  const first = await list(app.baseUrl, f.agentKey);
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(listedIds(first.body), [answeredLater, create, question]);
  assert.equal(first.body.nextBefore, undefined);
  assert.deepEqual(first.body.cards[2], {
    messageId: question,
    shortId: question.slice(0, 8),
    type: "question:ask",
    conversation: `#${f.channel.name}`,
    state: "open",
    waitsOn: `@${f.alice.name}`,
    createdAt: first.body.cards[2]!.createdAt,
    withdrawable: true,
  });
  assert.equal(first.body.cards[1]!.withdrawable, true, "an open channel:create card can be withdrawn (a plain card)");
  assert.equal(first.body.cards[1]!.waitsOn, "a person");

  // Withdrawn and answered cards have ended: not listed.
  assert.equal((await agentApi(app.baseUrl, f.agentKey, `/actions/${question.slice(0, 8)}/withdraw`, "POST")).status, 200);
  const answered = await post(app.baseUrl, f, "alice", `${answeredLater}/execute`, { expectedState: "prepared", form: { id: "answers", values: { window: { selected: ["wed"] } } } });
  assert.equal(answered.status, 200, answered.text);
  assert.deepEqual(listedIds((await list(app.baseUrl, f.agentKey)).body), [create]);

  // One conversation's only: the same target syntax as other commands.
  const elsewhere = await channelService.createChannel(f.server.id, `elsewhere-${randomUUID().slice(0, 6)}`);
  await channelService.addAgent(elsewhere.id, f.agent.id);
  const there = await prepared(f, app.baseUrl, { type: "channel:create", name: `there-${randomUUID().slice(0, 6)}`, visibility: "public" }, `#${elsewhere.name}`);
  assert.deepEqual(listedIds((await list(app.baseUrl, f.agentKey, `?target=${encodeURIComponent(`#${elsewhere.name}`)}`)).body), [there]);
  assert.deepEqual(listedIds((await list(app.baseUrl, f.agentKey, `?target=${encodeURIComponent(`#${f.channel.name}`)}`)).body), [create]);
  const unknown = await list(app.baseUrl, f.agentKey, `?target=${encodeURIComponent("#no-such-channel")}`);
  assert.equal(unknown.status, 404, unknown.text);
  assert.match(String(unknown.body.suggestedNextAction), /^raft action list$/);
});

test("list: a card past its 30 days is not listed; a question card past its own deadline still is (soft expiry, #triage:#763); view says expired", async ({ app }) => {
  const f = await seed(app);
  await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, f.server.id));
  const old = await prepareCreate(f, { name: `old-${randomUUID().slice(0, 6)}`, initialHumans: [] });
  await getDb().update(actionCards).set({ createdAt: new Date(Date.now() - 31 * DAY) }).where(eq(actionCards.messageId, old.messageId));
  const question = await prepared(f, app.baseUrl, ask(`@${f.alice.name}`));
  const action = { ...((await cardRow(question)).payload as QuestionAskAction), expiresAt: "2001-01-01T00:00:00.000Z" };
  await getDb().update(actionCards).set({ payload: action }).where(eq(actionCards.messageId, question));
  await getDb().update(messages).set({ actionMetadata: { ...(await storedMetadata(question)), action } }).where(eq(messages.id, question));
  const fresh = await prepareCreate(f, { name: `fresh-${randomUUID().slice(0, 6)}`, initialHumans: [] });

  assert.deepEqual(listedIds((await list(app.baseUrl, f.agentKey)).body), [fresh.messageId, question]);
  const viewed = await view(app.baseUrl, f.agentKey, old.messageId.slice(0, 8));
  assert.equal(viewed.status, 200, viewed.text);
  assert.equal(viewed.body.state, "expired");
  assert.equal(viewed.body.open, false);
  const questionView = (await view(app.baseUrl, f.agentKey, question)).body;
  assert.deepEqual([questionView.state, questionView.open], ["expired", true], "still open: it can still be answered");
});

test("list pages by 20 with nextBefore, newest first", async ({ app }) => {
  const f = await seed(app);
  const ids: string[] = [];
  for (let i = 0; i < 22; i++) {
    const card = await prepareCreate(f, { name: `page-${i}-${randomUUID().slice(0, 6)}`, initialHumans: [] });
    // Distinct times, oldest first.
    await getDb().update(actionCards).set({ createdAt: new Date(Date.now() - (100 - i) * 60_000) }).where(eq(actionCards.messageId, card.messageId));
    ids.push(card.messageId);
  }
  const newestFirst = [...ids].reverse();
  const page1 = await list(app.baseUrl, f.agentKey);
  assert.equal(page1.status, 200, page1.text);
  assert.deepEqual(listedIds(page1.body), newestFirst.slice(0, 20));
  assert.equal(page1.body.nextBefore, newestFirst[19]);
  const page2 = await list(app.baseUrl, f.agentKey, `?before=${page1.body.nextBefore}`);
  assert.deepEqual(listedIds(page2.body), newestFirst.slice(20));
  assert.equal(page2.body.nextBefore, undefined);
});

test("another agent's card, by full id or prefix, is the same 404 as no card; it is never listed", async ({ app }) => {
  const f = await seed(app);
  const card = await prepared(f, app.baseUrl, ask(`@${f.alice.name}`));
  const otherKey = await secondAgentKey(f);
  const missing = await view(app.baseUrl, f.agentKey, "ffffffff-ffff-4fff-8fff-ffffffffffff");
  assert.equal(missing.status, 404, missing.text);
  assert.equal(missing.body.code, "NOT_FOUND");
  const missingPrefix = await view(app.baseUrl, f.agentKey, "ffffffff");
  for (const res of [await view(app.baseUrl, otherKey, card), await view(app.baseUrl, otherKey, card.slice(0, 8)), await view(app.baseUrl, otherKey, card.replace(/-/g, "").slice(0, 12))]) {
    assert.equal(res.status, 404, res.text);
    assert.deepEqual(res.body, missing.body, "no oracle: the same answer as a card that does not exist");
    assert.deepEqual(res.body, missingPrefix.body);
  }
  assert.deepEqual((await list(app.baseUrl, otherKey)).body.cards, []);
  // A page cursor is matched among the caller's own cards too.
  assert.equal((await list(app.baseUrl, otherKey, `?before=${card}`)).status, 404);
  // Its own agent sees it.
  assert.equal((await view(app.baseUrl, f.agentKey, card.slice(0, 8))).status, 200);
});

test("a card in a conversation the agent can no longer read: listed and withdrawable, but view says only its state", async ({ app }) => {
  const f = await seed(app);
  const room = await channelService.createChannel(f.server.id, `private-${randomUUID().slice(0, 6)}`, undefined, "private");
  await channelService.addHuman(room.id, f.alice.id);
  await channelService.addAgent(room.id, f.agent.id);
  const card = await prepared(f, app.baseUrl, ask(`@${f.alice.name}`), `#${room.name}`);
  const before = await view(app.baseUrl, f.agentKey, card);
  assert.equal(before.body.readable, true);
  assert.equal(before.body.conversation, `#${room.name}`);
  await channelService.removeAgent(room.id, f.agent.id);

  const listed = await list(app.baseUrl, f.agentKey);
  assert.deepEqual(listed.body.cards, [{
    messageId: card, shortId: card.slice(0, 8), type: "question:ask", conversation: null, state: "open", createdAt: listed.body.cards[0]!.createdAt, withdrawable: true,
  }]);
  const viewed = await view(app.baseUrl, f.agentKey, card.slice(0, 8));
  assert.equal(viewed.status, 200, viewed.text);
  assert.deepEqual(viewed.body, { messageId: card, shortId: card.slice(0, 8), state: "open", open: true, withdrawable: true, readable: false });

  // Answered meanwhile: still only the state word, never the answers.
  assert.equal((await post(app.baseUrl, f, "alice", `${card}/execute`, { expectedState: "prepared", form: { id: "answers", values: { window: { selected: ["tue"] } } } })).status, 200);
  const answered = await view(app.baseUrl, f.agentKey, card);
  assert.deepEqual(answered.body, { messageId: card, shortId: card.slice(0, 8), state: "answered", open: false, withdrawable: true, readable: false });
  assert.doesNotMatch(answered.text, /Tue 10:00|tue/);

  // Withdrawable while open, though unreadable.
  const second = await channelService.createChannel(f.server.id, `private-${randomUUID().slice(0, 6)}`, undefined, "private");
  await channelService.addHuman(second.id, f.alice.id);
  await channelService.addAgent(second.id, f.agent.id);
  const open = await prepared(f, app.baseUrl, ask(`@${f.alice.name}`), `#${second.name}`);
  await channelService.removeAgent(second.id, f.agent.id);
  assert.equal((await agentApi(app.baseUrl, f.agentKey, `/actions/${open.slice(0, 8)}/withdraw`, "POST")).status, 200);
  assert.equal((await view(app.baseUrl, f.agentKey, open)).body.state, "withdrawn");
});

test("view: type, where, state and how it ended, the answers; only through the agent projection (no invite addresses, no presentation.card)", async ({ app }) => {
  const f = await seed(app);
  const card = await prepared(f, app.baseUrl, ask(`@${f.alice.name}`));
  const open = await view(app.baseUrl, f.agentKey, card.slice(0, 8));
  assert.equal(open.status, 200, open.text);
  assert.equal(open.body.type, "question:ask");
  assert.equal(open.body.conversation, `#${f.channel.name}`);
  assert.equal(open.body.state, "open");
  assert.equal(open.body.sentence, `It waits for @${f.alice.name} to answer it.`);
  assert.equal(open.body.waitsOn, `@${f.alice.name}`);
  assert.equal("card" in (open.body.metadata.presentation ?? {}), false, "the agent's view");

  assert.equal((await post(app.baseUrl, f, "alice", `${card}/execute`, { expectedState: "prepared", form: { id: "answers", values: { window: { selected: ["wed"] } } } })).status, 200);
  const answered = await view(app.baseUrl, f.agentKey, card);
  assert.equal(answered.body.state, "answered");
  assert.equal(answered.body.sentence, `@${f.alice.name} answered it.`);
  assert.equal(answered.body.endedBy, `@${f.alice.name}`);
  assert.ok(answered.body.endedAt);
  assert.equal(answered.body.open, false);
  assert.equal((answered.body.metadata.result as { kind?: string }).kind, "question-answers");

  // A card whose stored action still lists invite addresses (as one stored before they moved off the message):
  // the addresses never reach the agent, only their count.
  const secret = `hidden-${randomUUID().slice(0, 8)}@northwind.example`;
  const invite = await prepareCreate(f, { name: `invite-${randomUUID().slice(0, 6)}`, initialHumans: [] });
  const stored = await storedMetadata(invite.messageId);
  const inviteAction = { type: "channel:invite_external", channel: f.channel.id, addresses: 1, emails: [secret] };
  await getDb().update(messages).set({ actionMetadata: { ...stored, action: inviteAction } }).where(eq(messages.id, invite.messageId));
  await getDb().update(actionCards).set({ actionType: "channel:invite_external", payload: inviteAction }).where(eq(actionCards.messageId, invite.messageId));
  const viewed = await view(app.baseUrl, f.agentKey, invite.messageId);
  assert.equal(viewed.status, 200, viewed.text);
  assert.equal(viewed.body.type, "channel:invite_external");
  assert.ok(!viewed.text.includes(secret), "an invite address never reaches the agent");
  assert.ok(!viewed.text.includes("northwind"), viewed.text);
  assert.equal((viewed.body.metadata.action as { addresses?: number }).addresses, 1);
  const listed = await list(app.baseUrl, f.agentKey);
  assert.ok(!listed.text.includes(secret));
});

test("message read: an action card carries its state in words, and `own` only for the agent that prepared it", async ({ app }) => {
  const f = await seed(app);
  const card = await prepared(f, app.baseUrl, ask(`@${f.alice.name}`));
  const otherKey = await secondAgentKey(f);
  const read = async (key: string) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${f.channel.name}`)}&limit=50&consume=false`, {
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as { messages: Array<{ id: string; action_card?: unknown }> };
    return body.messages.find((message) => message.id === card)?.action_card;
  };
  assert.deepEqual(await read(f.agentKey), { state: "open", detail: `waits on @${f.alice.name}`, own: true });
  assert.equal((await post(app.baseUrl, f, "alice", `${card}/execute`, { expectedState: "prepared", form: { id: "answers", values: { window: { selected: ["tue"] } } } })).status, 200);
  assert.deepEqual(await read(f.agentKey), { state: "answered", detail: `@${f.alice.name}`, own: true });
  assert.deepEqual(await read(otherKey), { state: "answered", detail: `@${f.alice.name}`, own: false });
});

test("message read: a card past its 30 days, or a question card past its own deadline the sweep has not reached, reads as expired there too", async ({ app }) => {
  const f = await seed(app);
  const question = await prepared(f, app.baseUrl, ask(`@${f.alice.name}`));
  const action = { ...((await cardRow(question)).payload as QuestionAskAction), expiresAt: "2001-01-01T00:00:00.000Z" };
  await getDb().update(actionCards).set({ payload: action }).where(eq(actionCards.messageId, question));
  await getDb().update(messages).set({ actionMetadata: { ...(await storedMetadata(question)), action } }).where(eq(messages.id, question));
  await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, f.server.id));
  const old = await prepareCreate(f, { name: `old-${randomUUID().slice(0, 6)}`, initialHumans: [] });
  const at = new Date(Date.now() - 31 * DAY);
  await getDb().update(actionCards).set({ createdAt: at }).where(eq(actionCards.messageId, old.messageId));
  await getDb().update(messages).set({ createdAt: at }).where(eq(messages.id, old.messageId));
  const res = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${f.channel.name}`)}&limit=50&consume=false`, {
    headers: { Authorization: `Bearer ${f.agentKey}`, "Content-Type": "application/json" },
  });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { messages: Array<{ id: string; action_card?: { state: string } }> };
  assert.equal(body.messages.find((message) => message.id === old.messageId)?.action_card?.state, "expired");
  assert.equal(body.messages.find((message) => message.id === question)?.action_card?.state, "expired");
  assert.equal((await view(app.baseUrl, f.agentKey, old.messageId)).body.state, "expired");
});

test("list pages cards that share one created_at (to the microsecond) without skipping or repeating one", async ({ app }) => {
  const f = await seed(app);
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await prepareCreate(f, { name: `same-${i}-${randomUUID().slice(0, 6)}`, initialHumans: [] })).messageId);
  // One microsecond value, finer than a JS Date holds.
  await getDb().update(actionCards).set({ createdAt: sql`'2026-11-20 10:00:00.123456+00'::timestamptz` }).where(inArray(actionCards.messageId, ids));
  const { listAgentActionCards } = await import("../services/agentActionCardsRead");
  const seen: string[] = [];
  let before: string | undefined;
  for (let page = 0; page < 5; page++) {
    const out = await listAgentActionCards({ serverId: f.server.id, agentId: f.agent.id, limit: 2, ...(before ? { before } : {}), now: Date.parse("2026-11-25T00:00:00Z") });
    seen.push(...out.cards.map((card) => card.messageId));
    before = out.nextBefore;
    if (!before) break;
  }
  assert.deepEqual([...seen].sort(), [...ids].sort(), "every card once");
  assert.equal(new Set(seen).size, seen.length, "none repeated");
});
