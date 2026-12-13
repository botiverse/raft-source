import { createApiTest } from "../test/integration/apiTest";
// A plain action card (shared PLAIN_ENDABLE_CARD_TYPES: an agent prepares it,
// a person presses it, it runs with their permissions) ends without running in
// two ways besides its 30-day expiry: the agent that prepared it withdraws it
// (POST /internal/agent-api/actions/:id/withdraw, ends `withdrawn`), or a
// person who may press it closes it (POST /api/actions/:id/close, ends
// `closed`: a no). Each ends the card under its source lock, so exactly one of
// a withdraw, a close and a press wins; a press after either is refused with
// its own code (CARD_WITHDRAWN / CARD_CLOSED) and the card; both are audited
// where card executions are (integration_audit_events). Types outside the
// allow-list keep their own lifecycles (NOT_WITHDRAWABLE, NOT_CLOSABLE).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterEach } from "vitest";
import { ACTION_CARD_SPEC_CLOSE_ID, PLAIN_CARD_CLOSE_BUTTON_ENABLED, PLAIN_ENDABLE_CARD_TYPES, WITHDRAWABLE_CARD_TYPES, withPlainCardClose, type ActionCardMetadata } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, channels, integrationAuditEvents, messages } from "../db/schema";
import { createAgent } from "../services/agentService";
import * as channelService from "../services/channelService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { updateAgentScopes } from "../services/agentScopesService";
import { prepareActionCard, setBeforeActionCardExecutionLockForTest } from "../services/actionCardsService";
import { cardRow, channelsNamed, post, prepareCreate, seed, type Fixture, type Who } from "../test/actionCardFormFixture";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

afterEach(() => {
  setBeforeActionCardExecutionLockForTest(null);
});

async function agentApi(baseUrl: string, key: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Record<string, unknown> & { metadata: ActionCardMetadata; messageId: string } };
}

async function secondAgent(f: Fixture) {
  const other = await createAgent(f.server.id, `other-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await channelService.addAgent(f.channel.id, other.id);
  await updateAgentScopes({ agentId: other.id, scopes: ["action:prepare", "message:read"], updatedByUserId: f.owner.id });
  return (await mintAgentCredential({ agentId: other.id, scopes: ["read", "tasks"], name: "other", issuedVia: "computer", createdByUserId: null })).apiKey;
}

/** A channel:create card with a name of its own, so a press creates a channel no other card's press collides with. */
async function plainCard(f: Fixture) {
  const name = `plain-${randomUUID().slice(0, 8)}`;
  const card = await prepareCreate(f, { name });
  return { messageId: card.messageId, name };
}

const withdraw = (baseUrl: string, f: Fixture, messageId: string, key = f.agentKey) => agentApi(baseUrl, key, `/actions/${messageId}/withdraw`);
const close = (baseUrl: string, f: Fixture, who: Who, messageId: string) => post(baseUrl, f, who, `${messageId}/close`, {});
const press = (baseUrl: string, f: Fixture, who: Who, messageId: string) => post(baseUrl, f, who, `${messageId}/execute`, { expectedState: "prepared" });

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

async function auditRows(messageId: string) {
  return getDb().select({ eventType: integrationAuditEvents.eventType, actorType: integrationAuditEvents.actorType, actorId: integrationAuditEvents.actorId, requesterId: integrationAuditEvents.requesterId, createdAt: integrationAuditEvents.createdAt })
    .from(integrationAuditEvents).where(eq(integrationAuditEvents.correlationId, messageId));
}

/** Nothing about the card changed: its row and carrier are open, nothing ran, and its agent heard nothing. */
async function assertStillOpen(f: Fixture, card: { messageId: string; name: string }) {
  assert.equal((await cardRow(card.messageId)).state, "prepared");
  assert.equal((await storedMetadata(card.messageId)).state, "prepared");
  assert.deepEqual(await channelsNamed(f.server.id, card.name), [], "nothing ran");
  assert.deepEqual(await repliesTo(f, card.messageId), []);
}

/** The card ended once, as `state`: the row and the message agree, and only that end wrote anything. */
async function assertEndedAs(f: Fixture, card: { messageId: string; name: string }, state: "withdrawn" | "closed" | "executed") {
  const row = await cardRow(card.messageId);
  const stored = await storedMetadata(card.messageId);
  assert.equal(row.state, state);
  assert.equal(stored.state, state, "the row and the message agree");
  assert.equal(Boolean(stored.withdrawnAt), state === "withdrawn");
  assert.equal(Boolean(stored.closedBy), state === "closed");
  assert.equal(row.executedByUserId !== null, state === "executed");
  assert.equal((await channelsNamed(f.server.id, card.name)).length, state === "executed" ? 1 : 0, "it ran only if pressed");
}

test("the agent that prepared a plain card withdraws it: withdrawn with when, audited, redrawn; again changes nothing; a press after it is 409 CARD_WITHDRAWN with the card", async ({ app }) => {
  const f = await seed(app);
  const card = await plainCard(f);
  const before = Date.now();
  const withdrawn = await withdraw(app.baseUrl, f, card.messageId.slice(0, 8));
  assert.equal(withdrawn.status, 200, withdrawn.text);
  assert.equal(withdrawn.body.messageId, card.messageId);
  assert.equal(withdrawn.body.metadata.state, "withdrawn");
  await assertEndedAs(f, card, "withdrawn");
  const stored = await storedMetadata(card.messageId);
  const at = Date.parse(stored.withdrawnAt!);
  assert.ok(at >= before - 1000 && at <= Date.now() + 1000, stored.withdrawnAt!);
  // Audited where card executions are: who (the agent) and when.
  const audit = await auditRows(card.messageId);
  assert.deepEqual(audit.map((row) => [row.eventType, row.actorType, row.actorId, row.requesterId]), [["action_card.withdrawn", "agent", f.agent.id, f.agent.id]]);
  // Open clients redraw it; no reply is posted for a withdrawal (the answer is the agent's receipt).
  assert.ok(f.emitted.some((entry) => entry.event === "message:updated" && (entry.payload as { id?: string }).id === card.messageId));
  assert.deepEqual(await repliesTo(f, card.messageId), []);

  const again = await withdraw(app.baseUrl, f, card.messageId);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.alreadyWithdrawn, true);
  assert.equal((await auditRows(card.messageId)).length, 1, "nothing new recorded");

  // A press after it: its own code, a sentence a person reads, and the card to redraw. Nothing runs.
  const late = await press(app.baseUrl, f, "owner", card.messageId);
  assert.equal(late.status, 409, late.text);
  assert.equal(late.body.errorCode, "CARD_WITHDRAWN");
  assert.equal(late.body.code, "CARD_WITHDRAWN");
  assert.equal(late.body.error, "The agent withdrew this card");
  assert.equal(late.body.metadata.state, "withdrawn");
  assert.ok(late.body.metadata.presentation?.card, "the card as served, to redraw from");
  // A dialog's mark-executed after it says the same.
  const marked = await post(app.baseUrl, f, "owner", `${card.messageId}/mark-executed`, { result: { kind: "channel", id: randomUUID(), name: card.name } });
  assert.equal(marked.status, 409, marked.text);
  assert.equal(marked.body.errorCode, "CARD_WITHDRAWN");
  assert.equal(marked.body.metadata.state, "withdrawn");
  // A close after it: the card as it is (the close is idempotent on an ended card).
  const lateClose = await close(app.baseUrl, f, "owner", card.messageId);
  assert.equal(lateClose.status, 200, lateClose.text);
  assert.equal(lateClose.body.alreadyEnded, true);
  await assertEndedAs(f, card, "withdrawn");
  assert.deepEqual(await repliesTo(f, card.messageId), [], "the agent is told nothing of the refused presses");
});

test("only the agent that prepared it may withdraw it: another agent is 403 NOT_REQUESTER and the card stays open", async ({ app }) => {
  const f = await seed(app);
  const card = await plainCard(f);
  const otherKey = await secondAgent(f);
  for (const ref of [card.messageId, card.messageId.slice(0, 8)]) {
    const notMine = await withdraw(app.baseUrl, f, ref, otherKey);
    assert.equal(notMine.status, 403, notMine.text);
    assert.equal(notMine.body.errorCode, "NOT_REQUESTER");
  }
  await assertStillOpen(f, card);
  assert.deepEqual(await auditRows(card.messageId), []);
});

test("withdraw and press cross: exactly one wins, in either order", async ({ app }) => {
  const f = await seed(app);
  // The press passed every check while the card was open; the withdraw commits before the press's transaction starts.
  const withdrawFirst = await plainCard(f);
  const crossed: { withdraw?: Awaited<ReturnType<typeof withdraw>> } = {};
  setBeforeActionCardExecutionLockForTest(async () => {
    setBeforeActionCardExecutionLockForTest(null);
    crossed.withdraw = await withdraw(app.baseUrl, f, withdrawFirst.messageId);
  });
  const latePress = await press(app.baseUrl, f, "owner", withdrawFirst.messageId);
  assert.equal(crossed.withdraw?.status, 200, crossed.withdraw?.text);
  assert.equal(latePress.status, 409, latePress.text);
  assert.equal(latePress.body.errorCode, "CARD_WITHDRAWN");
  assert.equal(latePress.body.metadata.state, "withdrawn");
  await assertEndedAs(f, withdrawFirst, "withdrawn");

  // The press commits first: the withdraw finds it ran, 409 ALREADY_EXECUTED with the card; nothing is withdrawn.
  const pressFirst = await plainCard(f);
  assert.equal((await press(app.baseUrl, f, "owner", pressFirst.messageId)).status, 200);
  const lateWithdraw = await withdraw(app.baseUrl, f, pressFirst.messageId);
  assert.equal(lateWithdraw.status, 409, lateWithdraw.text);
  assert.equal(lateWithdraw.body.errorCode, "ALREADY_EXECUTED");
  assert.equal(lateWithdraw.body.metadata.state, "executed");
  await assertEndedAs(f, pressFirst, "executed");
  assert.deepEqual((await auditRows(pressFirst.messageId)).filter((row) => row.eventType === "action_card.withdrawn"), []);

  // Sent together: whichever wins, the other is told which.
  for (let round = 0; round < 3; round++) {
    const card = await plainCard(f);
    const [withdrew, pressed] = await Promise.all([withdraw(app.baseUrl, f, card.messageId), press(app.baseUrl, f, "owner", card.messageId)]);
    if (withdrew.status === 200) {
      assert.equal(pressed.status, 409, pressed.text);
      assert.equal(pressed.body.errorCode, "CARD_WITHDRAWN");
      await assertEndedAs(f, card, "withdrawn");
    } else {
      assert.equal(withdrew.body.errorCode, "ALREADY_EXECUTED", withdrew.text);
      assert.equal(pressed.status, 200, pressed.text);
      await assertEndedAs(f, card, "executed");
    }
  }
});

test("a person who may press it closes it: closed with who and when, audited, the agent is told in the thread it is a no; a press after is 409 CARD_CLOSED; a close again changes nothing", async ({ app }) => {
  const f = await seed(app);
  const card = await plainCard(f);
  const closed = await close(app.baseUrl, f, "alice", card.messageId);
  assert.equal(closed.status, 200, closed.text);
  // People's clients are served a closed card as `expired` with who closed it (ACTION_CARD_STATES_SERVED_AS).
  assert.equal(closed.body.metadata.state, "expired");
  assert.deepEqual(closed.body.metadata.closedBy, { userId: f.alice.id, handle: f.alice.name });
  await assertEndedAs(f, card, "closed");
  const stored = await storedMetadata(card.messageId);
  assert.ok(stored.closedAt);
  assert.deepEqual(stored.closedBy, { userId: f.alice.id, handle: f.alice.name });
  const audit = await auditRows(card.messageId);
  assert.deepEqual(audit.map((row) => [row.eventType, row.actorType, row.actorId, row.requesterId]), [["action_card.closed", "human", f.alice.id, f.agent.id]]);
  // The notice in the card's thread names who closed it, and says it is a no.
  const replies = await repliesTo(f, card.messageId);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!, new RegExp(`^@${f.agent.name} @${f.alice.name} closed your action card \`${card.messageId.slice(0, 8)}\``));
  assert.match(replies[0]!, /Nothing ran\. Treat it as a no for this request/);
  assert.ok(f.emitted.some((entry) => entry.event === "message:updated" && (entry.payload as { id?: string }).id === card.messageId));

  const late = await press(app.baseUrl, f, "owner", card.messageId);
  assert.equal(late.status, 409, late.text);
  assert.equal(late.body.errorCode, "CARD_CLOSED");
  assert.equal(late.body.error, "This card was closed");
  assert.deepEqual(late.body.metadata.closedBy, { userId: f.alice.id, handle: f.alice.name });

  // Idempotent: a second close, by anyone who may, answers the card as it is; nothing changes and nobody is told again.
  for (const who of ["alice", "owner"] as const) {
    const again = await close(app.baseUrl, f, who, card.messageId);
    assert.equal(again.status, 200, again.text);
    assert.equal(again.body.alreadyEnded, true);
    assert.deepEqual(again.body.metadata.closedBy, { userId: f.alice.id, handle: f.alice.name });
  }
  assert.equal((await repliesTo(f, card.messageId)).length, 1);
  assert.equal((await auditRows(card.messageId)).length, 1);

  // Its agent withdrawing it after: 409 CARD_CLOSED with the card (who closed it); nothing changes.
  const lateWithdraw = await withdraw(app.baseUrl, f, card.messageId);
  assert.equal(lateWithdraw.status, 409, lateWithdraw.text);
  assert.equal(lateWithdraw.body.errorCode, "CARD_CLOSED");
  assert.deepEqual(lateWithdraw.body.metadata.closedBy, { userId: f.alice.id, handle: f.alice.name });
  await assertEndedAs(f, card, "closed");
});

test("only who may press it may close it: someone who can see it but could not act is refused as a press is, and the card stays open", async ({ app }) => {
  const f = await seed(app);
  // bob is on the server but not in the public channel: he can see the card, not act on it.
  const card = await plainCard(f);
  const outside = await close(app.baseUrl, f, "bob", card.messageId);
  const outsidePress = await press(app.baseUrl, f, "bob", card.messageId);
  assert.equal(outside.status, 403, outside.text);
  assert.deepEqual([outside.status, outside.body.errorCode, outside.body.error], [outsidePress.status, outsidePress.body.errorCode, outsidePress.body.error]);
  await assertStillOpen(f, card);

  // alice is in the channel but, a member, lacks createAgents: an agent:create card is not hers to press, nor to close.
  const create = await prepareActionCard({ serverId: f.server.id, requesterAgentId: f.agent.id, targetChannelId: f.channel.id, action: { type: "agent:create", name: `helper-${randomUUID().slice(0, 6)}` } });
  const member = await close(app.baseUrl, f, "alice", create.messageId);
  const memberPress = await press(app.baseUrl, f, "alice", create.messageId);
  assert.equal(member.status, 403, member.text);
  assert.equal(member.body.errorCode, "MISSING_CREATE_AGENTS_CAPABILITY");
  assert.deepEqual([member.status, member.body.errorCode], [memberPress.status, memberPress.body.errorCode]);
  assert.equal((await cardRow(create.messageId)).state, "prepared");
  // The owner may: closed.
  const owner = await close(app.baseUrl, f, "owner", create.messageId);
  assert.equal(owner.status, 200, owner.text);
  assert.equal((await cardRow(create.messageId)).state, "closed");
});

test("close and press cross, close and withdraw cross: exactly one terminal state wins", async ({ app }) => {
  const f = await seed(app);
  // The press passed its checks; the close commits first.
  const closeFirst = await plainCard(f);
  const crossed: { close?: Awaited<ReturnType<typeof close>> } = {};
  setBeforeActionCardExecutionLockForTest(async () => {
    setBeforeActionCardExecutionLockForTest(null);
    crossed.close = await close(app.baseUrl, f, "alice", closeFirst.messageId);
  });
  const latePress = await press(app.baseUrl, f, "owner", closeFirst.messageId);
  assert.equal(crossed.close?.status, 200, crossed.close?.text);
  assert.equal(crossed.close?.body.alreadyEnded, undefined);
  assert.equal(latePress.status, 409, latePress.text);
  assert.equal(latePress.body.errorCode, "CARD_CLOSED");
  await assertEndedAs(f, closeFirst, "closed");
  assert.equal((await repliesTo(f, closeFirst.messageId)).length, 1, "only the close's reply");

  // The press commits first: the close answers the executed card, alreadyEnded; nothing more.
  const pressFirst = await plainCard(f);
  assert.equal((await press(app.baseUrl, f, "owner", pressFirst.messageId)).status, 200);
  const lateClose = await close(app.baseUrl, f, "alice", pressFirst.messageId);
  assert.equal(lateClose.status, 200, lateClose.text);
  assert.equal(lateClose.body.alreadyEnded, true);
  assert.equal(lateClose.body.metadata.state, "executed");
  await assertEndedAs(f, pressFirst, "executed");

  // Together, close against press and close against withdraw: one end.
  for (let round = 0; round < 3; round++) {
    const card = await plainCard(f);
    const [closed, pressed] = await Promise.all([close(app.baseUrl, f, "alice", card.messageId), press(app.baseUrl, f, "owner", card.messageId)]);
    assert.equal(closed.status, 200, closed.text);
    if (closed.body.alreadyEnded) {
      assert.equal(pressed.status, 200, pressed.text);
      await assertEndedAs(f, card, "executed");
    } else {
      assert.equal(pressed.body.errorCode, "CARD_CLOSED", pressed.text);
      await assertEndedAs(f, card, "closed");
    }

    const other = await plainCard(f);
    const [closedToo, withdrew] = await Promise.all([close(app.baseUrl, f, "alice", other.messageId), withdraw(app.baseUrl, f, other.messageId)]);
    assert.equal(closedToo.status, 200, closedToo.text);
    if (closedToo.body.alreadyEnded) {
      assert.equal(withdrew.status, 200, withdrew.text);
      assert.equal(closedToo.body.metadata.state, "withdrawn");
      await assertEndedAs(f, other, "withdrawn");
      assert.deepEqual((await auditRows(other.messageId)).map((row) => row.eventType), ["action_card.withdrawn"]);
    } else {
      assert.equal(withdrew.status, 409, withdrew.text);
      assert.equal(withdrew.body.errorCode, "CARD_CLOSED");
      await assertEndedAs(f, other, "closed");
      assert.deepEqual((await auditRows(other.messageId)).map((row) => row.eventType), ["action_card.closed"]);
    }
  }
});

test("types outside the allow-list keep their own lifecycles: 409 NOT_WITHDRAWABLE and NOT_CLOSABLE, the card unchanged", async ({ app }) => {
  const f = await seed(app);
  // The list is named one by one in shared and is the one both ends read.
  assert.deepEqual([...PLAIN_ENDABLE_CARD_TYPES].sort(), [
    "agent:create", "agent:create_external", "agent:migrate", "channel:add_member", "channel:create", "feedback:submit",
    "integration:install_marketplace_app", "integration:recover_app_owner", "integration:register_app",
  ]);
  assert.deepEqual(WITHDRAWABLE_CARD_TYPES.slice(0, 3), ["question:ask", "request:prepare", "agent:migrate_batch"]);
  for (const excluded of ["integration:approve_agent_login", "integration:connect_mcp", "integration:update_app_registration", "plan:upgrade", "seats:add", "agent:approve_call"]) {
    const card = await plainCard(f);
    await getDb().update(actionCards).set({ actionType: excluded }).where(eq(actionCards.messageId, card.messageId));
    const withdrew = await withdraw(app.baseUrl, f, card.messageId);
    assert.equal(withdrew.status, 409, `${excluded}: ${withdrew.text}`);
    assert.equal(withdrew.body.errorCode, "NOT_WITHDRAWABLE", excluded);
    const closed = await close(app.baseUrl, f, "owner", card.messageId);
    assert.equal(closed.status, 409, `${excluded}: ${closed.text}`);
    assert.equal(closed.body.errorCode, "NOT_CLOSABLE", excluded);
    await assertStillOpen(f, card);
  }
});

test("a plain card's stored spec has no Close while PLAIN_CARD_CLOSE_BUTTON_ENABLED is off (its close route stands); withPlainCardClose adds it; a question card's has none", async ({ app }) => {
  assert.equal(PLAIN_CARD_CLOSE_BUTTON_ENABLED, false);
  const f = await seed(app);
  const card = await plainCard(f);
  const stored = (await storedMetadata(card.messageId)).presentation?.card;
  assert.ok(stored);
  const spec = stored.spec;
  const actionsRow = spec.elements.actions;
  assert.equal(actionsRow?.type, "Stack");
  assert.deepEqual(actionsRow?.type === "Stack" ? actionsRow.children : null, ["createChannel"], "no Close while it is off");
  assert.equal(Object.hasOwn(spec.elements, ACTION_CARD_SPEC_CLOSE_ID), false);

  // Turned on, the same card ends its actions row with Close (close.v1).
  const withClose = withPlainCardClose(stored).spec;
  const closedRow = withClose.elements.actions;
  assert.deepEqual(closedRow?.type === "Stack" ? closedRow.children : null, ["createChannel", ACTION_CARD_SPEC_CLOSE_ID]);
  const closeButton = withClose.elements[ACTION_CARD_SPEC_CLOSE_ID];
  assert.equal(closeButton?.type, "Button");
  assert.deepEqual(closeButton?.type === "Button" ? closeButton.props.action : null, { kind: "close" });

  const question = await agentApi(app.baseUrl, f.agentKey, "/prepare-action", {
    target: `#${f.channel.name}`,
    action: { type: "question:ask", to: `@${f.alice.name}`, questions: [{ id: "q", kind: "single", text: "Which?", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }] },
  });
  assert.equal(question.status, 201, question.text);
  const questionSpec = (await storedMetadata(question.body.messageId)).presentation?.card?.spec;
  assert.ok(questionSpec);
  assert.equal(Object.values(questionSpec.elements).some((node) => node.type === "Button" && node.props.action.kind === "close"), false);
});

test("a dialog that finished before the card was withdrawn or closed: mark-executed is still refused, and the agent is told who made what, in the server's names", async ({ app }) => {
  const f = await seed(app);
  // Withdrawn: the owner's create-channel dialog made the channel, then the agent withdrew the card.
  const withdrawn = await plainCard(f);
  const made = await channelService.createChannel(f.server.id, withdrawn.name);
  await channelService.addHuman(made.id, f.owner.id);
  assert.equal((await withdraw(app.baseUrl, f, withdrawn.messageId)).status, 200);
  // The client's name is not what is told: the server's row is.
  const marked = await post(app.baseUrl, f, "owner", `${withdrawn.messageId}/mark-executed`, { result: { kind: "channel", id: made.id, name: "something-else" } });
  assert.equal(marked.status, 409, marked.text);
  assert.equal(marked.body.errorCode, "CARD_WITHDRAWN");
  assert.equal((await cardRow(withdrawn.messageId)).state, "withdrawn", "the card stays withdrawn");
  const told = await repliesTo(f, withdrawn.messageId);
  assert.equal(told.length, 1);
  assert.match(told[0]!, new RegExp(`^@${f.agent.name} @${f.owner.name} finished the dialog from your action card \`${withdrawn.messageId.slice(0, 8)}\` .* after you withdrew it, so it ran anyway`));
  assert.match(told[0]!, new RegExp(`Result: created channel #${withdrawn.name} \\(id ${made.id.slice(0, 8)}\\)`));
  assert.match(told[0]!, /The card stays withdrawn\./);
  assert.match(told[0]!, /Don't prepare it again\./);
  assert.doesNotMatch(told[0]!, /something-else/);

  // Closed: alice closed it while the owner's dialog was open; the reply names both.
  const closed = await plainCard(f);
  const madeToo = await channelService.createChannel(f.server.id, closed.name);
  await channelService.addHuman(madeToo.id, f.owner.id);
  assert.equal((await close(app.baseUrl, f, "alice", closed.messageId)).status, 200);
  const markedToo = await post(app.baseUrl, f, "owner", `${closed.messageId}/mark-executed`, { result: { kind: "channel", id: madeToo.id, name: closed.name } });
  assert.equal(markedToo.status, 409, markedToo.text);
  assert.equal(markedToo.body.errorCode, "CARD_CLOSED");
  const replies = await repliesTo(f, closed.messageId);
  assert.equal(replies.length, 2, "the close's no, then what was made anyway");
  assert.match(replies[1]!, new RegExp(`^@${f.agent.name} @${f.owner.name} finished the dialog .* after @${f.alice.name} closed it, so it ran anyway`));
  assert.match(replies[1]!, new RegExp(`created channel #${closed.name}`));

  // An agent:create card: the agent the dialog made, by its own name.
  const create = await prepareActionCard({ serverId: f.server.id, requesterAgentId: f.agent.id, targetChannelId: f.channel.id, action: { type: "agent:create", name: `helper-${randomUUID().slice(0, 6)}` } });
  const helper = await createAgent(f.server.id, `helper-made-${randomUUID().slice(0, 6)}`, { runtime: "claude", creatorType: "user", creatorId: f.owner.id });
  assert.equal((await withdraw(app.baseUrl, f, create.messageId)).status, 200);
  const markedAgent = await post(app.baseUrl, f, "owner", `${create.messageId}/mark-executed`, { result: { kind: "agent", id: helper.id, name: "not-its-name" } });
  assert.equal(markedAgent.body.errorCode, "CARD_WITHDRAWN", markedAgent.text);
  const agentReplies = await repliesTo(f, create.messageId);
  assert.equal(agentReplies.length, 1);
  assert.match(agentReplies[0]!, new RegExp(`Result: created agent @${helper.name} \\(id ${helper.id.slice(0, 8)}\\)`));
});

test("a result the server can't see made from the card after it ended tells the agent nothing", async ({ app }) => {
  const f = await seed(app);
  const card = await plainCard(f);
  // Made before the card was posted: not this card's dialog's.
  const older = await channelService.createChannel(f.server.id, `older-${randomUUID().slice(0, 8)}`);
  await getDb().update(channels).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(channels.id, older.id));
  await getDb().update(messages).set({ createdAt: new Date() }).where(eq(messages.id, card.messageId));
  assert.equal((await withdraw(app.baseUrl, f, card.messageId)).status, 200);
  for (const result of [
    { kind: "channel", id: randomUUID(), name: card.name }, // no such channel
    { kind: "channel", id: older.id, name: older.name }, // older than the card
    { kind: "channel", id: "not-a-uuid", name: card.name },
    { kind: "agent", id: f.agent.id, name: f.agent.name }, // the wrong kind for the card
  ]) {
    const marked = await post(app.baseUrl, f, "owner", `${card.messageId}/mark-executed`, { result });
    assert.equal(marked.status, 409, marked.text);
    assert.equal(marked.body.errorCode, "CARD_WITHDRAWN");
  }
  assert.deepEqual(await repliesTo(f, card.messageId), []);

  // Someone who may not press it is refused before anything is read or told.
  const made = await channelService.createChannel(f.server.id, `made-${randomUUID().slice(0, 8)}`);
  const outside = await post(app.baseUrl, f, "bob", `${card.messageId}/mark-executed`, { result: { kind: "channel", id: made.id, name: made.name } });
  assert.equal(outside.status, 403, outside.text);
  assert.deepEqual(await repliesTo(f, card.messageId), []);
});

test("a result that exists and is newer than the card but is someone else's tells the agent nothing (Tenny, #triage:#790 msg=9e9f9ffd)", async ({ app }) => {
  const f = await seed(app);
  // channel: one the caller is not in. A private one stays unnamed in the card's thread.
  const channelCard = await plainCard(f);
  const theirs = await channelService.createChannel(f.server.id, `theirs-${randomUUID().slice(0, 8)}`, undefined, "private");
  await channelService.addHuman(theirs.id, f.alice.id);
  assert.equal((await withdraw(app.baseUrl, f, channelCard.messageId)).status, 200);
  const marked = await post(app.baseUrl, f, "owner", `${channelCard.messageId}/mark-executed`, { result: { kind: "channel", id: theirs.id, name: theirs.name } });
  assert.equal(marked.body.errorCode, "CARD_WITHDRAWN", marked.text);
  // A row the create dialog never makes (a thread), even with the caller in it: not named either.
  const thread = await channelService.getOrCreateThreadForChannel(f.channel.id, channelCard.messageId, f.owner.id, "user");
  const threadMarked = await post(app.baseUrl, f, "owner", `${channelCard.messageId}/mark-executed`, { result: { kind: "channel", id: thread.id, name: "thread" } });
  assert.equal(threadMarked.body.errorCode, "CARD_WITHDRAWN", threadMarked.text);
  assert.deepEqual(await repliesTo(f, channelCard.messageId), []);

  // agent: one another person created after the card was posted.
  const agentCard = await prepareActionCard({ serverId: f.server.id, requesterAgentId: f.agent.id, targetChannelId: f.channel.id, action: { type: "agent:create", name: `helper-${randomUUID().slice(0, 6)}` } });
  const alices = await createAgent(f.server.id, `alices-${randomUUID().slice(0, 6)}`, { runtime: "claude", creatorType: "user", creatorId: f.alice.id });
  assert.equal((await withdraw(app.baseUrl, f, agentCard.messageId)).status, 200);
  const markedAgent = await post(app.baseUrl, f, "owner", `${agentCard.messageId}/mark-executed`, { result: { kind: "agent", id: alices.id, name: alices.name } });
  assert.equal(markedAgent.body.errorCode, "CARD_WITHDRAWN", markedAgent.text);
  assert.deepEqual(await repliesTo(f, agentCard.messageId), []);
});
