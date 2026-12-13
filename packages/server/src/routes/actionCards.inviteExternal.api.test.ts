// channel:invite_external (#wg-rbac:#123, RFC 085 §5's exception; Warden's list 69483463): an agent in a joint
// channel its server hosts proposes inviting people outside the server. Behind external_invite_card_v0.
//
// Pins:
//   prepare: the type is refused as unknown with the flag off; a member agent on the host side of an active joint
//   only (a channel that is not, NOT_EXTERNAL_HOST, says to send the first invite from the channel's settings); a
//   channel the agent can't see or is not in reads byte for byte as one that doesn't exist; addresses are checked
//   for shape and count only and nothing per address is told back; the server never executes it (DIALOG_REQUIRED).
//   acting: only the host's owner or admin, a Decline included; a member's press is refused and the card stays open.
//   mark-executed: only once the person who marks it invited one of its addresses since the card, one is in the
//   channel, or a server they connected joined it since; an invite by someone else or from before the card does
//   not count; a card with no addresses only by a connected server. The record and the agent's reply say the same
//   whatever was done: who, and how many addresses were on the card.
//   who sees the addresses (Warden ca4a0ab4, cindyz f9bdbd5b): only the host's owner or admin, through GET
//   /api/actions/:id/external-invite-addresses while the card is open; the card's message (every REST read, the socket
//   push, every server of the joint channel, the agent's reads, the stored row) carries their count; everyone and
//   everything else gets the missing card's 404; a card stored before with `emails` on its message is served without
//   them and written back without them when marked.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import { EXTERNAL_INVITE_CARD_FEATURE_FLAG_KEY, asServerId, type ActionCardMetadata } from "@botiverse/raft-shared";
import type { Database } from "../db";
import { actionCards, featureFlags, jointChannelServers, messages, productEvents, serverMembers, servers } from "../db/schema";
import { acceptJointChannelInvite, addAgent, addHuman, createChannel, createJointChannel } from "../services/channelService";
import { createAgent } from "../services/agentService";
import { addMember } from "../services/serverService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { emitActionCardMessageUpdated, NOT_EXTERNAL_HOST_NEXT_STEP, prepareActionCard, preparableActionCardTypes } from "../services/actionCardsService";
import { listMessagesByIds } from "../services/messageService";
import { createApiTest } from "../test/integration/apiTest";
import { createHttpClient } from "../test/integration/http";
import type { createSeed } from "../test/integration/seed";
import { captureEmails } from "../test/externalInviteFixture";
import { setJointFlags } from "../test/jointSourceExitScenario";

const test = createApiTest();

type Seed = ReturnType<typeof createSeed>;
type Body = Record<string, any>;

async function setInviteCardFlag(db: Database, on: boolean) {
  await db.insert(featureFlags).values({ key: EXTERNAL_INVITE_CARD_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: on, randomizationUnit: "server", salt: "invite-card" })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on } });
}

/**
 * Host H (owner, admin, member) hosts joint J with participant P; the admin and the member are in J. Agent A is
 * in H's copy of J, in #ops (where its cards are posted, with the three people), in a private channel that is not
 * joint, and in H's copy of joint K that P hosts. H also has a public channel A is not in and a private one A
 * can't see. Outside: two addresses nobody here has.
 */
async function world(app: { baseUrl: string; app: { set: (key: string, value: unknown) => void } }, db: Database, seed: Seed, options: { flag?: boolean } = {}) {
  await setJointFlags(db, false);
  await setInviteCardFlag(db, options.flag ?? true);
  const deliverMessage = async () => ({ status: "queued", reason: "test" });
  app.app.set("agentOrchestrator", {
    deliverMessage,
    deliverMessagesOnChannel: (_channelId: string, batch: ReadonlyArray<unknown>) => batch.map(() => deliverMessage()),
    loadDeliveryGates: async () => null,
    recordAgentRaftAction: async () => {},
  });
  const hostOwner = await seed.human(), hostAdmin = await seed.human(), hostMember = await seed.human(), peerOwner = await seed.human();
  const h = await seed.server({ owner: hostOwner, members: [hostMember] });
  await addMember(h.id, hostAdmin.id, "admin");
  const p = await seed.server({ owner: peerOwner });
  // Servers of the admin's own (they own it) and one they only belong to.
  const adminOwn = await seed.server({ owner: hostAdmin, name: `Admin Studio ${randomUUID().slice(0, 6)}` });
  const adminMemberOnly = await seed.server({ owner: peerOwner, members: [hostAdmin] });
  await db.update(servers).set({ plan: "founder" }).where(inArray(servers.id, [h.id, p.id, adminOwn.id, adminMemberOnly.id]));
  const tag = randomUUID().slice(0, 6);
  const created = await createJointChannel({ hostServerId: h.id, createdByUserId: hostOwner.id, name: `launch-${tag}`,
    targetServerSlug: p.slug, invitedPeople: [`@${peerOwner.name}`], userIds: [hostAdmin.id, hostMember.id] });
  await acceptJointChannelInvite({ inviteId: created.invites[0]!.id, targetServerId: p.id, acceptedByUserId: peerOwner.id });
  const hLocal = created.channel;
  // K: hosted by P, H a participant.
  const k = await createJointChannel({ hostServerId: p.id, createdByUserId: peerOwner.id, name: `theirs-${tag}`,
    targetServerSlug: h.slug, invitedPeople: [`@${hostOwner.name}`] });
  const kLocal = await acceptJointChannelInvite({ inviteId: k.invites[0]!.id, targetServerId: h.id, acceptedByUserId: hostOwner.id });

  const agent = await createAgent(h.id, `scout-${tag}`, { runtime: "claude" });
  const ops = await createChannel(h.id, `ops-${tag}`, undefined, "private", { type: "user", id: hostOwner.id });
  for (const person of [hostAdmin, hostMember]) await addHuman(ops.id, person.id);
  const plain = await createChannel(h.id, `plain-${tag}`, undefined, "private", { type: "user", id: hostOwner.id });
  const open = await createChannel(h.id, `open-${tag}`, undefined, "channel", { type: "user", id: hostOwner.id });
  const hidden = await createChannel(h.id, `hidden-${tag}`, undefined, "private", { type: "user", id: hostOwner.id });
  for (const channel of [hLocal, ops, plain, kLocal]) await addAgent(channel.id, agent.id);
  const { apiKey } = await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read", "tasks"], name: "invite-card", issuedVia: "computer", createdByUserId: null });

  const prepare = async (action: Record<string, unknown>) => {
    const response = await fetch(`${app.baseUrl}/internal/agent-api/prepare-action`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ target: `#${ops.name}`, action }),
    });
    const text = await response.text();
    return { status: response.status, text, body: (text ? JSON.parse(text) : {}) as Body };
  };
  const invite = (emails: string[], channel: string = `#${hLocal.name}`) => prepare({ type: "channel:invite_external", channel, emails, draftHint: "Sam named them as the launch contacts." });
  const press = async (who: { id: string }, path: string, body: unknown = {}) => {
    const response = await createHttpClient(app.baseUrl).as(who, h).request(path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, body: (text ? JSON.parse(text) : {}) as Body };
  };
  const mark = (who: { id: string }, messageId: string, channelId: string = hLocal.id) =>
    press(who, `/api/actions/${messageId}/mark-executed`, { result: { kind: "external-invites", channelId, addresses: 0 } });
  const state = async (messageId: string) => (await db.select({ state: actionCards.state }).from(actionCards).where(eq(actionCards.messageId, messageId)))[0]?.state;
  /** The server's own record of the card (action_cards.payload). */
  const payload = async (messageId: string) => (await db.select({ payload: actionCards.payload }).from(actionCards).where(eq(actionCards.messageId, messageId)))[0]?.payload;
  /** The agent's result replies for a card: system messages naming its short id. */
  const replies = async (messageId: string) => (await db.select({ content: messages.content }).from(messages)
    .where(like(messages.content, `%your action card \`${messageId.slice(0, 8)}\`%`))).map((row) => row.content);
  return {
    hostOwner, hostAdmin, hostMember, peerOwner, h, p, adminOwn, adminMemberOnly, hLocal, kLocal, ops, plain, open, hidden, agent, apiKey,
    J: created.jointChannel.id, prepare, invite, press, mark, state, payload, replies,
  };
}

const outside = () => {
  const tag = randomUUID().slice(0, 8);
  return [`alex-${tag}@northwind.example`, `sam-${tag}@contoso.example`, `priya-${tag}@fabrikam.example`];
};

// ── Prepare ──

test("prepare: a member agent on the host side of an active joint posts the card; addresses trimmed, lowercased, once each, kept on the server's record only; nothing per address told back; never executed by the server", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  const [a, b] = outside();
  const card = await w.invite([` ${a!.toUpperCase()} `, a!, b!]);
  assert.equal(card.status, 201, card.text);
  const metadata = card.body.metadata as ActionCardMetadata;
  // The card (its message, and the agent's answer) carries the count; the addresses are the server's record only.
  assert.deepEqual(metadata.action, { type: "channel:invite_external", channel: w.hLocal.id, addresses: 2, draftHint: "Sam named them as the launch contacts." });
  assert.deepEqual(await w.payload(card.body.messageId), { type: "channel:invite_external", channel: w.hLocal.id, addresses: 2, emails: [a, b], draftHint: "Sam named them as the launch contacts." });
  for (const address of [a!, b!]) assert.equal(card.text.toLowerCase().includes(address), false, address);
  assert.equal(metadata.state, "prepared");
  // The answer holds the card as stored and nothing else about the addresses (no preview, no classification).
  assert.deepEqual(Object.keys(card.body).sort(), ["messageId", "metadata"]);
  for (const word of ["valid", "alreadyMembers", "alreadyPending", "alreadyInChannel", "guestsElsewhere", "willInvite"]) {
    assert.equal(card.text.includes(word), false, word);
  }
  const executed = await w.press(w.hostAdmin, `/api/actions/${card.body.messageId}/execute`);
  assert.equal(executed.status, 409, executed.text);
  assert.equal(executed.body.errorCode ?? executed.body.code, "DIALOG_REQUIRED");
  assert.equal(await w.state(card.body.messageId), "prepared");
});

test("prepare: shape and count only: more than 20 addresses or one that is not an address is refused; none is a connect-your-servers card", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  const tooMany = await w.invite(Array.from({ length: 21 }, (_, i) => `p${i}@example.com`));
  assert.equal(tooMany.status, 400, tooMany.text);
  assert.equal(tooMany.body.errorCode, "INVALID_ACTION");
  const notAnAddress = await w.invite(["not-an-address"]);
  assert.equal(notAnAddress.status, 400, notAnAddress.text);
  assert.match(notAnAddress.body.suggestedNextAction, /emails\.0: Not an email address/);
  const none = await w.prepare({ type: "channel:invite_external", channel: `#${w.hLocal.name}` });
  assert.equal(none.status, 201, none.text);
  assert.deepEqual((none.body.metadata as ActionCardMetadata).action, { type: "channel:invite_external", channel: w.hLocal.id, addresses: 0 });
  assert.deepEqual(await w.payload(none.body.messageId), { type: "channel:invite_external", channel: w.hLocal.id, addresses: 0, emails: [] });
  const title = (none.body.metadata as ActionCardMetadata).presentation?.card;
  assert.equal(title, undefined, "the agent never reads presentation.card");
});

test("prepare (Warden 1): a channel the agent is in that is not the host side of an active joint is refused, saying to send the first invite from the channel's settings", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  for (const channel of [w.plain, w.kLocal]) {
    const refused = await w.invite(outside(), `#${channel.name}`);
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.body.errorCode, "NOT_EXTERNAL_HOST");
    assert.equal(refused.body.suggestedNextAction, NOT_EXTERNAL_HOST_NEXT_STEP);
    assert.match(refused.body.suggestedNextAction, /send the first invite from the channel's settings/);
  }
  // A joint that is no longer active: the agent is no longer in it (isChannelAgent), so it reads as a channel it
  // can't use, the uniform refusal.
  await db.update(jointChannelServers).set({ status: "disconnected" }).where(eq(jointChannelServers.localChannelId, w.hLocal.id));
  const ended = await w.invite(outside());
  assert.equal(ended.status, 422, ended.text);
  assert.equal(ended.body.errorCode, "INVALID_HANDLE");
  assert.equal((await db.select().from(actionCards).where(eq(actionCards.requesterAgentId, w.agent.id))).length, 0);
});

test("prepare (Warden 2): a channel the agent is not in, or can't see, reads byte for byte as one that doesn't exist", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  // By id: no name echoed, so the answers are identical.
  const missingById = await w.invite(outside(), randomUUID());
  assert.equal(missingById.status, 422, missingById.text);
  for (const channel of [w.open, w.hidden]) {
    const refused = await w.invite(outside(), channel.id);
    assert.equal(refused.status, missingById.status);
    assert.equal(refused.text, missingById.text, channel.name);
  }
  // By name: the answer echoes the name as written, and is otherwise the same.
  const missingByName = await w.invite(outside(), "#no-such-channel");
  assert.equal(missingByName.status, 422, missingByName.text);
  for (const channel of [w.open, w.hidden]) {
    const refused = await w.invite(outside(), `#${channel.name}`);
    assert.equal(refused.status, missingByName.status);
    assert.equal(refused.text.replace(channel.name, "no-such-channel"), missingByName.text, channel.name);
  }
  // A card type the agent can see works there: the refusal is the invite card's member rule, not visibility.
  assert.equal((await w.prepare({ type: "channel:add_member", channel: `#${w.open.name}`, humans: [`@${w.hostMember.name}`] })).status, 201);
});

test("prepare (Warden 3): with external_invite_card_v0 off the type is refused exactly as one the server doesn't know, and not offered", async ({ app, db, seed }) => {
  const w = await world(app, db, seed, { flag: false });
  const off = await w.invite(outside());
  const unknown = await w.prepare({ type: "channel:nope", channel: `#${w.hLocal.name}`, emails: [] });
  assert.equal(off.status, 400, off.text);
  assert.equal(off.status, unknown.status);
  assert.equal(off.body.errorCode, "INVALID_ACTION");
  assert.equal(off.text, unknown.text.replaceAll("channel:nope", "channel:invite_external"));
  assert.ok(!String(off.body.suggestedNextAction).split("Card types this server accepts:")[1]!.includes("channel:invite_external"));
  assert.equal(preparableActionCardTypes().includes("channel:invite_external"), false, "not offered unless the server's flag is read on");
  assert.equal(preparableActionCardTypes({ externalInviteCards: true }).includes("channel:invite_external"), true);
  assert.equal((await db.select().from(actionCards).where(eq(actionCards.requesterAgentId, w.agent.id))).length, 0);

  // A card posted while it was on can't be marked executed once it is off.
  await setInviteCardFlag(db, true);
  const card = await w.invite([w.hostMember.email]);
  assert.equal(card.status, 201, card.text);
  await setInviteCardFlag(db, false);
  const marked = await w.mark(w.hostAdmin, card.body.messageId);
  assert.equal(marked.status, 409, marked.text);
  assert.equal(marked.body.errorCode ?? marked.body.code, "EXTERNAL_INVITE_CARD_DISABLED");
  assert.equal(await w.state(card.body.messageId), "prepared");
});

// ── Who may act ──

test("acting (Warden 4): only the host's owner or admin; a member's execute, mark-executed and Decline are refused and the card stays open", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  // Addresses already in the channel: a mark would pass for someone who may.
  const card = await w.invite([w.hostMember.email, w.hostAdmin.email]);
  assert.equal(card.status, 201, card.text);
  const id = card.body.messageId as string;
  for (const [path, body] of [
    [`/api/actions/${id}/execute`, {}],
    [`/api/actions/${id}/mark-executed`, { result: { kind: "external-invites", channelId: w.hLocal.id, addresses: 0 } }],
    [`/api/actions/${id}/close`, {}],
  ] as const) {
    const refused = await w.press(w.hostMember, path, body);
    assert.equal(refused.status, 403, `${path}: ${refused.text}`);
    assert.equal(refused.body.errorCode ?? refused.body.code, "MISSING_FEDERATE_CHANNELS_CAPABILITY", path);
    assert.equal(await w.state(id), "prepared", path);
  }
  // The admin may decline: closed, nothing sent, the agent told who.
  const declined = await w.press(w.hostAdmin, `/api/actions/${id}/close`);
  assert.equal(declined.status, 200, declined.text);
  assert.equal(await w.state(id), "closed");
  assert.deepEqual((declined.body.metadata as ActionCardMetadata).closedBy, { userId: w.hostAdmin.id, handle: w.hostAdmin.name });
  const [reply] = await w.replies(id);
  assert.match(reply ?? "", new RegExp(`was declined by @${w.hostAdmin.name}`));
  // Declined is the end: neither a second Decline nor a mark reopens it. The second Decline is idempotent
  // (the close press, action-card.v1 schemaVersion 11): the card as it is, and the agent is not told again.
  const again = await w.press(w.hostOwner, `/api/actions/${id}/close`);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.alreadyEnded, true);
  assert.deepEqual((again.body.metadata as ActionCardMetadata).closedBy, { userId: w.hostAdmin.id, handle: w.hostAdmin.name });
  assert.equal((await w.replies(id)).length, 1);
  assert.equal((await w.mark(w.hostOwner, id)).status, 409);
});

// ── Mark-executed ──

test("mark-executed (Warden 5, 6): nothing handled is refused and the card stays open; every address already in the channel passes", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  const nothing = await w.invite(outside());
  const refused = await w.mark(w.hostAdmin, nothing.body.messageId);
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.body.errorCode ?? refused.body.code, "EXTERNAL_INVITES_NOT_HANDLED");
  assert.equal(await w.state(nothing.body.messageId), "prepared");
  // A result for another channel: refused.
  const members = await w.invite([w.hostMember.email, w.hostOwner.email.toUpperCase()]);
  const elsewhere = await w.mark(w.hostAdmin, members.body.messageId, w.plain.id);
  assert.equal(elsewhere.status, 409, elsewhere.text);
  assert.equal(elsewhere.body.errorCode ?? elsewhere.body.code, "CHANNEL_RESULT_MISMATCH");
  const done = await w.mark(w.hostAdmin, members.body.messageId);
  assert.equal(done.status, 200, done.text);
  const metadata = done.body.metadata as ActionCardMetadata;
  assert.equal(metadata.state, "executed");
  assert.deepEqual(metadata.result, { kind: "external-invites", channelId: w.hLocal.id, addresses: 2 });
});

test("mark-executed (Warden 7, 8): one address invited by the person after the card passes; an invite by someone else, or from before the card, does not count", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  const mail = captureEmails();
  try {
    const [early, other, mine, rest] = [...outside(), `rest-${randomUUID().slice(0, 8)}@example.com`];
    // Before the card: the admin invites `early`.
    const before = await w.press(w.hostAdmin, `/api/channels/${w.hLocal.id}/external-invites`, { emails: [early] });
    assert.equal(before.status, 200, before.text);
    const card = await w.invite([early!, other!, mine!, rest!]);
    const id = card.body.messageId as string;
    assert.equal((await w.mark(w.hostAdmin, id)).status, 409, "an invite from before the card does not count");
    // Someone else (the owner) invites `other` after the card: not the admin's.
    const byOwner = await w.press(w.hostOwner, `/api/channels/${w.hLocal.id}/external-invites`, { emails: [other] });
    assert.equal(byOwner.status, 200, byOwner.text);
    const notTheirs = await w.mark(w.hostAdmin, id);
    assert.equal(notTheirs.status, 409, notTheirs.text);
    assert.equal(await w.state(id), "prepared");
    // The admin invites one of them, the rest removed in the dialog: passes.
    const sent = await w.press(w.hostAdmin, `/api/channels/${w.hLocal.id}/external-invites`, { emails: [mine] });
    assert.equal(sent.status, 200, sent.text);
    const done = await w.mark(w.hostAdmin, id);
    assert.equal(done.status, 200, done.text);
    assert.deepEqual((done.body.metadata as ActionCardMetadata).result, { kind: "external-invites", channelId: w.hLocal.id, addresses: 4 });
  } finally {
    mail.stop();
  }
});

test("mark-executed (Warden 9): a card with no addresses passes only once the person connects a server of their own after it; a server they only belong to is refused by the route and the card stays open", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  const card = await w.prepare({ type: "channel:invite_external", channel: `#${w.hLocal.name}` });
  const id = card.body.messageId as string;
  assert.equal((await w.mark(w.hostAdmin, id)).status, 409);
  // The existing route, as the admin: a server they only belong to is refused there.
  const memberOnly = await w.press(w.hostAdmin, `/api/channels/${w.hLocal.id}/connect-my-servers`, { serverIds: [w.adminMemberOnly.id] });
  assert.equal(memberOnly.status, 200, memberOnly.text);
  assert.deepEqual((memberOnly.body.servers as Body[]).map((row) => [row.state, row.code]), [["refused", "server_admin_required"]]);
  const stillOpen = await w.mark(w.hostAdmin, id);
  assert.equal(stillOpen.status, 409, stillOpen.text);
  assert.equal(await w.state(id), "prepared");
  // Their own server: connected, then the card passes.
  const own = await w.press(w.hostAdmin, `/api/channels/${w.hLocal.id}/connect-my-servers`, { serverIds: [w.adminOwn.id] });
  assert.equal(own.status, 200, own.text);
  assert.deepEqual((own.body.servers as Body[]).map((row) => row.state), ["connected"]);
  const [joined] = await db.select().from(jointChannelServers).where(and(eq(jointChannelServers.jointChannelId, w.J), eq(jointChannelServers.serverId, w.adminOwn.id)));
  assert.equal(joined?.joinedByUserId, w.hostAdmin.id);
  // Someone else's connection is not theirs: the owner can't mark it on the admin's connect.
  const otherCard = await w.prepare({ type: "channel:invite_external", channel: `#${w.hLocal.name}` });
  assert.equal((await w.mark(w.hostOwner, otherCard.body.messageId)).status, 409);
  const done = await w.mark(w.hostAdmin, id);
  assert.equal(done.status, 200, done.text);
  assert.deepEqual((done.body.metadata as ActionCardMetadata).result, { kind: "external-invites", channelId: w.hLocal.id, addresses: 0 });
  // The agent hears who handled it, never "0 addresses on the card" (Tenny).
  const [reply] = await w.replies(id);
  assert.ok(reply, "the agent is told");
  assert.match(reply, new RegExp(`was handled by @${w.hostAdmin.name} on [^:]*\\.$`));
  assert.equal(/address/.test(reply), false, reply);
});

test("readback (Warden 10): the card and the agent's reply say who and how many addresses were on the card, in the same words whether invites were sent or a server connected; nothing per address", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  const mail = captureEmails();
  try {
    const [a, b, c, d] = [...outside(), `d-${randomUUID().slice(0, 8)}@example.com`];
    const byEmail = await w.invite([a!, b!]);
    const byServer = await w.invite([c!, d!]);
    assert.equal((await w.press(w.hostAdmin, `/api/channels/${w.hLocal.id}/external-invites`, { emails: [a] })).status, 200);
    const emailDone = await w.mark(w.hostAdmin, byEmail.body.messageId);
    assert.equal(emailDone.status, 200, emailDone.text);
    assert.equal((await w.press(w.hostAdmin, `/api/channels/${w.hLocal.id}/connect-my-servers`, { serverIds: [w.adminOwn.id] })).status, 200);
    const serverDone = await w.mark(w.hostAdmin, byServer.body.messageId);
    assert.equal(serverDone.status, 200, serverDone.text);

    const cards = [emailDone, serverDone].map((done) => done.body.metadata as ActionCardMetadata);
    assert.deepEqual(cards.map((card) => card.result), [
      { kind: "external-invites", channelId: w.hLocal.id, addresses: 2 },
      { kind: "external-invites", channelId: w.hLocal.id, addresses: 2 },
    ]);
    // The done card's result tree: identical, the card's own count only.
    assert.deepEqual(cards[0]!.presentation?.card?.result, cards[1]!.presentation?.card?.result);
    const summary = cards[0]!.presentation?.card?.result?.elements.summary;
    assert.ok(summary?.type === "Text" && typeof summary.props.text === "object");
    assert.equal(summary.props.text.text.en, "Handled · {count} addresses on the card");

    const [emailReply] = await w.replies(byEmail.body.messageId);
    const [serverReply] = await w.replies(byServer.body.messageId);
    assert.ok(emailReply && serverReply, "the agent is told");
    assert.equal(emailReply.replace(byEmail.body.messageId.slice(0, 8), "<id>"), serverReply.replace(byServer.body.messageId.slice(0, 8), "<id>"));
    assert.match(emailReply, new RegExp(`was handled by @${w.hostAdmin.name} on .*: 2 addresses on the card\\.$`));
    for (const text of [emailReply, serverReply, JSON.stringify(cards[0]!.result), JSON.stringify(cards[0]!.presentation?.card?.result)]) {
      for (const leak of [a, b, c, d, "invited", "connected", "sent", w.adminOwn.name, w.adminOwn.id]) {
        assert.equal(text.includes(leak!), false, `${leak} in ${text}`);
      }
    }
  } finally {
    mail.stop();
  }
});

// ── Who sees the addresses (Warden ca4a0ab4, cindyz f9bdbd5b) ──
//
// Only a person who may send them. The card's message, which every member, every server of the joint channel and
// agents read, carries their count; GET /api/actions/:id/external-invite-addresses serves them to the host's owner or
// admin while the card is open, and answers everyone and everything else as a card that doesn't exist.

/** A socket server that keeps every emit, whatever the room. */
function recordingIo() {
  const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
  const io = {
    to: (room: string) => ({ emit: (event: string, payload: unknown) => { emitted.push({ room, event, payload }); return true; } }),
    in: () => ({ socketsJoin: () => undefined }),
  };
  return { emitted, io: io as unknown as NonNullable<Parameters<typeof prepareActionCard>[0]["io"]> };
}

function assertNoAddress(text: string, addresses: readonly string[], where: string) {
  for (const address of addresses) assert.equal(text.toLowerCase().includes(address.toLowerCase()), false, `${where} has ${address}`);
}

/** A Guest of H bound to #ops, where the agent's cards are posted. */
async function opsGuest(db: Database, seed: Seed, w: Awaited<ReturnType<typeof world>>) {
  const guest = await seed.human();
  await db.insert(serverMembers).values({ serverId: w.h.id, userId: guest.id, role: "guest", guestChannelId: w.ops.id });
  await addHuman(w.ops.id, guest.id);
  return guest;
}

async function read(app: { baseUrl: string }, who: { id: string }, server: { id: string }, path: string): Promise<string> {
  const response = await createHttpClient(app.baseUrl).as(who, server).get(path);
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return text;
}

test("the card's message carries the count, never the addresses: every read, by a member, a Guest, the admin, another server and the agent, the socket push and the stored row", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  const guest = await opsGuest(db, seed, w);
  const addresses = outside();
  const { emitted, io } = recordingIo();
  // One in #ops (as the agent prepares it), one in the joint channel itself (every server of it reads that one).
  const opsCard = await w.invite(addresses);
  assert.equal(opsCard.status, 201, opsCard.text);
  const jointCard = await prepareActionCard({
    serverId: asServerId(w.h.id), requesterAgentId: w.agent.id, targetChannelId: w.hLocal.id, agentAuthored: true, io,
    action: { type: "channel:invite_external", channel: `#${w.hLocal.name}`, emails: addresses, draftHint: "Sam named them." },
  });
  const ids = [opsCard.body.messageId as string, jointCard.messageId];
  const [pLocal] = await db.select({ id: jointChannelServers.localChannelId }).from(jointChannelServers)
    .where(and(eq(jointChannelServers.jointChannelId, w.J), eq(jointChannelServers.serverId, w.p.id)));

  const reads: Array<[string, string]> = [];
  for (const [who, label] of [[w.hostMember, "member"], [guest, "guest"], [w.hostAdmin, "admin"]] as const) {
    reads.push([`${label}: #ops`, await read(app, who, w.h, `/api/messages/channel/${w.ops.id}?limit=50`)]);
    reads.push([`${label}: around the card`, await read(app, who, w.h, `/api/messages/context/${ids[0]}?channelId=${w.ops.id}`)]);
    reads.push([`${label}: sync`, await read(app, who, w.h, `/api/messages/sync?since_seq=0&channel_id=${w.ops.id}`)]);
  }
  for (const [who, label] of [[w.hostMember, "member"], [w.hostAdmin, "admin"]] as const) {
    reads.push([`${label}: the joint channel`, await read(app, who, w.h, `/api/messages/channel/${w.hLocal.id}?limit=50`)]);
  }
  reads.push(["another server: the joint channel", await read(app, w.peerOwner, w.p, `/api/messages/channel/${pLocal!.id}?limit=50`)]);
  // The agent that prepared them: its history and the message read.
  for (const [channel, id] of [[w.ops, ids[0]!], [w.hLocal, ids[1]!]] as const) {
    const history = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${channel.name}`)}&limit=50&consume=false`, { headers: { Authorization: `Bearer ${w.apiKey}` } });
    reads.push([`agent: history of #${channel.name}`, await history.text()]);
    assert.equal(history.status, 200);
    // The message read names the message, not its card.
    const resolved = await fetch(`${app.baseUrl}/internal/agent-api/messages/${id}/resolve`, { headers: { Authorization: `Bearer ${w.apiKey}` } });
    const resolvedText = await resolved.text();
    assert.equal(resolved.status, 200, resolvedText);
    assertNoAddress(resolvedText, addresses, `agent: message ${id}`);
  }
  // The socket push: the new card to every server of the joint channel, and the update a state change sends.
  await emitActionCardMessageUpdated(io, { id: ids[0]! });
  assert.ok(emitted.some((emit) => emit.room === `channel:${pLocal!.id}`), "the card is pushed to the other server");
  assert.ok(emitted.some((emit) => emit.room === `channel:${w.ops.id}`), "the update is pushed");
  reads.push(["socket", JSON.stringify(emitted)]);
  reads.push(["by id (socket payloads)", JSON.stringify(await listMessagesByIds(ids))]);

  for (const [where, text] of reads) {
    assert.ok(ids.some((id) => text.includes(id)), `${where} has a card`);
    assertNoAddress(text, addresses, where);
    assert.ok(text.includes(`"addresses":${addresses.length}`), `${where} has the count`);
  }
  // Written so: the message row never holds them; the server's record does.
  for (const id of ids) {
    const [row] = await db.select({ actionMetadata: messages.actionMetadata, content: messages.content }).from(messages).where(eq(messages.id, id));
    assertNoAddress(JSON.stringify(row), addresses, `the stored message ${id}`);
    assert.deepEqual((await w.payload(id) as { emails?: string[] }).emails, addresses.map((address) => address.toLowerCase()));
  }
  // Product events name the card's type, never what it holds.
  const [card] = await db.select({ id: actionCards.id }).from(actionCards).where(eq(actionCards.messageId, ids[0]!));
  assert.equal((await w.press(w.hostAdmin, `/api/actions/${ids[0]}/event`, { eventType: "action_card.open" })).status, 204);
  const events = await db.select().from(productEvents).where(eq(productEvents.subjectId, card!.id));
  assert.ok(events.length > 0, "the open is recorded");
  assertNoAddress(JSON.stringify(events), addresses, "product events");
});

test("GET external-invite-addresses: the host's owner and admin read an open card's addresses; everyone and everything else gets what a missing card gets", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  const guest = await opsGuest(db, seed, w);
  // A member of H who is not in #ops.
  const outsider = await seed.human();
  await addMember(w.h.id, outsider.id);
  const addresses = outside();
  const card = await w.invite(addresses);
  assert.equal(card.status, 201, card.text);
  const id = card.body.messageId as string;
  const get = async (who: { id: string }, messageId: string, server: { id: string } = w.h) => {
    const response = await createHttpClient(app.baseUrl).as(who, server).get(`/api/actions/${messageId}/external-invite-addresses`);
    return { status: response.status, text: await response.text(), cacheControl: response.headers.get("cache-control") };
  };

  for (const who of [w.hostOwner, w.hostAdmin]) {
    const read = await get(who, id);
    assert.equal(read.status, 200, read.text);
    assert.deepEqual(JSON.parse(read.text), { emails: addresses.map((address) => address.toLowerCase()) });
    assert.equal(read.cacheControl, "private, no-store");
  }

  const missing = await get(w.hostOwner, randomUUID());
  assert.equal(missing.status, 404, missing.text);
  assert.equal(JSON.parse(missing.text).code, "NOT_FOUND");
  assert.equal(missing.cacheControl, "private, no-store");
  const refusedLikeMissing = (answer: { status: number; text: string; cacheControl: string | null }, why: string) => {
    assert.equal(answer.status, missing.status, `${why}: ${answer.text}`);
    assert.equal(answer.text, missing.text, why);
    assert.equal(answer.cacheControl, "private, no-store", why);
    assertNoAddress(answer.text, addresses, why);
  };
  refusedLikeMissing(await get(w.hostOwner, "not-a-card"), "not an id");
  refusedLikeMissing(await get(w.hostMember, id), "a member without federateChannels");
  refusedLikeMissing(await get(guest, id), "a Guest in the channel");
  refusedLikeMissing(await get(outsider, id), "a member of the server not in the channel");
  refusedLikeMissing(await get(w.peerOwner, id, w.p), "another server's owner");
  const addMembers = await w.prepare({ type: "channel:add_member", channel: `#${w.ops.name}`, humans: [`@${outsider.name}`] });
  assert.equal(addMembers.status, 201, addMembers.text);
  refusedLikeMissing(await get(w.hostOwner, addMembers.body.messageId), "another card type");
  // The flag off: no one reads them.
  await setInviteCardFlag(db, false);
  refusedLikeMissing(await get(w.hostOwner, id), "the flag off");
  await setInviteCardFlag(db, true);
  // An agent's key: refused before the route, alike for this card and none.
  const asAgent = async (messageId: string) => {
    const response = await fetch(`${app.baseUrl}/api/actions/${messageId}/external-invite-addresses`, { headers: { Authorization: `Bearer ${w.apiKey}`, "X-Server-Id": w.h.id } });
    return { status: response.status, text: await response.text() };
  };
  const agentReal = await asAgent(id);
  const agentMissing = await asAgent(randomUUID());
  assert.equal(agentReal.status, 401, agentReal.text);
  assert.deepEqual(agentReal, agentMissing);
  assertNoAddress(agentReal.text, addresses, "an agent's key");

  // Once the card is no longer open its addresses are read by no one: handled, declined, expired.
  const handled = await w.invite([w.hostMember.email]);
  assert.equal((await get(w.hostAdmin, handled.body.messageId)).status, 200);
  assert.equal((await w.mark(w.hostAdmin, handled.body.messageId)).status, 200);
  refusedLikeMissing(await get(w.hostAdmin, handled.body.messageId), "a handled card");
  const declined = await w.invite(outside());
  assert.equal((await w.press(w.hostAdmin, `/api/actions/${declined.body.messageId}/close`)).status, 200);
  refusedLikeMissing(await get(w.hostAdmin, declined.body.messageId), "a declined card");
  const expired = await w.invite(outside());
  await db.update(actionCards).set({ createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) }).where(eq(actionCards.messageId, expired.body.messageId));
  refusedLikeMissing(await get(w.hostAdmin, expired.body.messageId), "an expired card");
  // Still the owner's and the admin's while open.
  assert.equal((await get(w.hostAdmin, id)).status, 200);
});

test("a card prepared while the message carried the addresses is served without them by every read, still read by the admin from the server's record, and written back without them when it is marked", async ({ app, db, seed }) => {
  const w = await world(app, db, seed);
  const legacy = [w.hostMember.email.toLowerCase(), outside()[0]!.toLowerCase()];
  const card = await w.invite(legacy);
  const id = card.body.messageId as string;
  // As such a card was stored: `emails` on the message's action, listed in its presentation (the legacy fields and
  // the card's Emails field), and the same action, with no count, on the server's record.
  const [row] = await db.select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, id));
  const stored = row!.actionMetadata as ActionCardMetadata & { presentation: { displayItems: unknown[]; card: { elements: Record<string, unknown> } } };
  const action = { type: "channel:invite_external", channel: w.hLocal.id, emails: legacy, draftHint: "Sam named them as the launch contacts." };
  const legacyMetadata = {
    ...stored,
    action,
    presentation: {
      ...stored.presentation,
      displayItems: [{ key: "channel", value: w.hLocal.id }, { key: "emails", value: legacy.join(", ") }],
      card: { ...stored.presentation.card, elements: { ...stored.presentation.card.elements, emails: { type: "Field", props: { label: { key: "actionCard.field.emails", text: { en: "Emails" } }, value: legacy.join(", ") } } } },
    },
  };
  await db.update(messages).set({ actionMetadata: legacyMetadata }).where(eq(messages.id, id));
  await db.update(actionCards).set({ payload: action }).where(eq(actionCards.messageId, id));
  assert.ok(JSON.stringify((await db.select({ m: messages.actionMetadata }).from(messages).where(eq(messages.id, id)))[0]).includes(legacy[1]!), "fixture: the row holds them");

  const { emitted, io } = recordingIo();
  await emitActionCardMessageUpdated(io, { id });
  const history = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${w.ops.name}`)}&limit=50&consume=false`, { headers: { Authorization: `Bearer ${w.apiKey}` } });
  for (const [where, text] of [
    ["member: #ops", await read(app, w.hostMember, w.h, `/api/messages/channel/${w.ops.id}?limit=50`)],
    ["admin: around the card", await read(app, w.hostAdmin, w.h, `/api/messages/context/${id}?channelId=${w.ops.id}`)],
    ["agent: history", await history.text()],
    ["socket", JSON.stringify(emitted)],
  ] as const) {
    assert.ok(text.includes(id), `${where} has the card`);
    assertNoAddress(text, legacy, where);
    assert.ok(text.includes(`"addresses":2`), `${where} has the count`);
  }
  // The card a person's client draws: "Invite 2 people", built again from the count.
  const [served] = await listMessagesByIds([id]);
  const servedCard = (served!.actionMetadata as ActionCardMetadata).presentation?.card;
  const title = servedCard?.title as { key?: string; params?: { count?: unknown } } | undefined;
  assert.equal(title?.key, "actionCard.title.inviteExternal.other");
  assert.equal(title?.params?.count, 2);

  // The admin still reads them, from the server's record.
  const read2 = await createHttpClient(app.baseUrl).as(w.hostAdmin, w.h).get(`/api/actions/${id}/external-invite-addresses`);
  assert.deepEqual(await read2.json(), { emails: legacy });
  // Marked with the server's record's addresses (one is in the channel): the card is written back without them.
  const done = await w.mark(w.hostAdmin, id);
  assert.equal(done.status, 200, done.text);
  assert.deepEqual((done.body.metadata as ActionCardMetadata).result, { kind: "external-invites", channelId: w.hLocal.id, addresses: 2 });
  const [after] = await db.select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, id));
  assertNoAddress(JSON.stringify(after), legacy, "the row marked");
  assert.deepEqual((after!.actionMetadata as ActionCardMetadata).action, { type: "channel:invite_external", channel: w.hLocal.id, addresses: 2, draftHint: "Sam named them as the launch contacts." });
});
