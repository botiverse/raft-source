import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";
import { RAFT_HINTS, type MessageCardInput, type MessageCardMetadata } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { seedBoundGuest } from "../test/guestFixture";
import { refusalBody } from "../lib/refusal";
import { targetNotFoundRefusal } from "./agentRouteRefusals";
import { isThreadTarget } from "./agentWritableTarget";
import type { Database } from "../db";
import { channelHumans, messages, serverMembers, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { __settleAppLinkPreviewRechecksForTests, __setPreviewHttpForTests } from "../services/appLinkPreviewService";
import { __setAppBotHandleDmOpenLimitForTests } from "../services/appBotIdentityService";
import { __setMessageCardActionsSendLimitForTests } from "../services/messageCardActionService";
import { addMember } from "../services/serverService";
import { appBotFixture, type AppBotFixture } from "../test/linkCardActionFixture";

// #proj-apps:#130: an App Bot sends a card to `dm:@<handle>` with
// `for: "@<handle>"` (Vault's new-key form to a first-time key giver, who
// never signed in to Vault, so the App holds no `sub` for them). Raft
// delivers only to a current, non-guest, non-retired person of the Bot's
// Server; every other case answers the 404 `target_not_found` any
// unresolvable target gets (as `dm:sub:` misses do), byte for byte whatever
// the reason. Without `for`, or with `for` as a `sub`, nothing changes.
const test = createApiTest();
const originalKey = process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY;
const originalOfficialServer = process.env.RAFT_OFFICIAL_PUBLISHER_SERVER_ID;
beforeEach(() => {
  process.env.RAFT_OIDC_SIGNING_PRIVATE_KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
});
afterEach(async () => {
  await __settleAppLinkPreviewRechecksForTests();
  __setPreviewHttpForTests(null);
  __setMessageCardActionsSendLimitForTests(null);
  __setAppBotHandleDmOpenLimitForTests(null);
  for (const [name, value] of [["RAFT_OIDC_SIGNING_PRIVATE_KEY", originalKey], ["RAFT_OFFICIAL_PUBLISHER_SERVER_ID", originalOfficialServer]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

const ACTIONS = { save: { kind: "execute", action_id: "save", confirm: "prepare" } } as const;

/** Vault's ask: one acting Save button whose fallback page is on the App's origin. */
function keyCard(fx: { origin: string }): MessageCardInput {
  const page = `${fx.origin}/keys/new/42`;
  return {
    version: 1,
    header: { title: "builder-bot asks for a key" },
    root: "root",
    elements: {
      root: { type: "Stack", props: {}, children: ["what", "save"] },
      what: { type: "Text", props: { text: "builder-bot needs the deploy key for staging." } },
      save: { type: "Button", props: { label: "Save", action: { kind: "navigate", url: page } } },
    },
  };
}

/** What the send routes answer for any target they cannot resolve (none of these is a thread target). */
const notFoundBody = (target: string) => JSON.stringify(refusalBody({
  code: "target_not_found",
  error: `Nothing you can post in matches ${target}: check the target, or find the conversation in the server's directory.`,
  next: RAFT_HINTS.serverInfo(),
}));

async function send(baseUrl: string, key: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/internal/agent-api/v2/send`, {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ idempotencyKey: randomUUID(), ...body }),
  });
  return { status: res.status, text: await res.text() };
}
const cardTo = (fx: AppBotFixture, target: string, forValue?: string) =>
  ({ target, card: keyCard(fx), actions: ACTIONS, ...(forValue !== undefined ? { for: forValue } : {}) });

async function member(db: Database, seed: Parameters<typeof appBotFixture>[1], fx: AppBotFixture) {
  const human = await seed.human();
  await addMember(fx.server.id, human.id);
  return human;
}

/** The DM a successful send landed in, its peers, and the card's stored `for`. */
async function delivered(db: Database, sent: { status: number; text: string }, label: string) {
  assert.equal(sent.status, 200, `${label}: ${sent.text}`);
  const { messageId } = JSON.parse(sent.text) as { messageId: string };
  const [row] = await db.select({ channelId: messages.channelId, senderId: messages.senderId, actionMetadata: messages.actionMetadata })
    .from(messages).where(eq(messages.id, messageId));
  assert.ok(row, label);
  const peers = await db.select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, row.channelId));
  return { messageId, channelId: row.channelId, senderId: row.senderId, for: (row.actionMetadata as MessageCardMetadata | null)?.for, peers };
}

test("an App Bot's card to dm:@<handle> with for \"@<handle>\" reaches a current non-guest person, in the DM dm:@<handle>~human names; the handle is compared ignoring case", async ({ app, db, seed }) => {
  const fx = await appBotFixture(db, seed);
  const alice = await member(db, seed, fx);

  const first = await delivered(db, await send(app.baseUrl, fx.botKey, cardTo(fx, `dm:@${alice.name}`, `@${alice.name}`)), "same handle");
  assert.equal(first.senderId, fx.botId);
  assert.equal(first.for, alice.id, "stored as the person's id, as a sub-form for is");
  assert.deepEqual(first.peers.map((peer) => peer.userId), [alice.id], "the DM between the Bot and her");

  const upper = await delivered(db, await send(app.baseUrl, fx.botKey, cardTo(fx, `dm:@${alice.name}~human`, `@${alice.name.toUpperCase()}`)), "for in another case, ~human target");
  assert.equal(upper.channelId, first.channelId);
  assert.equal(upper.for, alice.id);
  const plain = await send(app.baseUrl, fx.botKey, { target: `dm:@${alice.name}~human`, content: "hello" });
  assert.equal((await delivered(db, plain, "plain text by handle")).channelId, first.channelId, "the same conversation as the handle target");

  // An update may repeat for by handle (any case) for the same person; not another one.
  const bob = await member(db, seed, fx);
  const updateFor = async (forValue: string) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/messages/${first.messageId}/card`, {
      method: "PUT", headers: { Authorization: `Bearer ${fx.botKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ card: keyCard(fx), actions: ACTIONS, for: forValue }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  assert.equal((await updateFor(`@${alice.name.toUpperCase()}`)).status, 200);
  const other = await updateFor(`@${bob.name}`);
  assert.equal(other.status, 400, JSON.stringify(other.body));
  assert.equal(other.body.code, "message_card_actions_not_allowed");
});

test("every miss is the same 404 as any unresolvable target: no such name, an agent, a guest, a retired account, someone who left, for naming someone else, a thread, a key that is not the App's", async ({ app, db, seed }) => {
  const fx = await appBotFixture(db, seed);
  const person = await member(db, seed, fx);
  const target = `dm:@${person.name}`;
  const forPerson = `@${person.name}`;
  const expectMiss = async (label: string, body: Record<string, unknown>, key = fx.botKey) => {
    const res = await send(app.baseUrl, key, body);
    const expected = isThreadTarget(body.target as string) ? JSON.stringify(refusalBody(targetNotFoundRefusal(body.target as string))) : notFoundBody(body.target as string);
    assert.deepEqual(res, { status: 404, text: expected }, label);
  };
  const botMessages = async () => (await db.select({ id: messages.id }).from(messages).where(eq(messages.senderId, fx.botId))).length;

  // Control: the same person, the same target, delivered.
  await delivered(db, await send(app.baseUrl, fx.botKey, cardTo(fx, target, forPerson)), "control");
  const sentBefore = await botMessages();

  const nobody = `nobody-${randomUUID().slice(0, 8)}`;
  await expectMiss("no such name", cardTo(fx, `dm:@${nobody}`, `@${nobody}`));
  const agentName = `keyagent-${randomUUID().slice(0, 8)}`;
  await createAgent(fx.server.id, agentName, { runtime: "claude", model: "sonnet" });
  await expectMiss("an agent", cardTo(fx, `dm:@${agentName}`, `@${agentName}`));
  await expectMiss("an agent, ~agent", cardTo(fx, `dm:@${agentName}~agent`, `@${agentName}`));
  const outsider = await seed.human();
  await expectMiss("not a member of this Server", cardTo(fx, `dm:@${outsider.name}`, `@${outsider.name}`));

  const bob = await member(db, seed, fx);
  await expectMiss("for names someone else", cardTo(fx, target, `@${bob.name}`));
  await expectMiss("for by handle, target by sub", cardTo(fx, `dm:sub:${person.id}`, forPerson));
  await expectMiss("for by handle, a channel target", cardTo(fx, `#${fx.channel.name}`, forPerson));
  const [root] = await db.select({ id: messages.id }).from(messages).where(eq(messages.senderId, fx.botId)).limit(1);
  // A thread target's not-found has its own sentence (any unresolvable thread target gets it).
  await expectMiss("a thread in the DM", cardTo(fx, `${target}:${root!.id.slice(0, 8)}`, forPerson));
  await expectMiss("an empty handle", cardTo(fx, target, "@"));

  // The same target through each state of the person: only the person changes.
  await seedBoundGuest({ serverId: fx.server.id, userId: person.id }, db);
  await expectMiss("a guest, with the DM already open", cardTo(fx, target, forPerson));
  await db.update(serverMembers).set({ role: "member", guestChannelId: null })
    .where(and(eq(serverMembers.serverId, fx.server.id), eq(serverMembers.userId, person.id)));
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, person.id));
  await expectMiss("a retired account", cardTo(fx, target, forPerson));
  await db.update(users).set({ retiredAt: null }).where(eq(users.id, person.id));
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, fx.server.id), eq(serverMembers.userId, person.id)));
  await expectMiss("left the Server", cardTo(fx, target, forPerson));
  await addMember(fx.server.id, person.id);

  // A key a person minted for the Bot's agent is not the App's key: the same 404 (the agent is still an App's bot, so not today's 400).
  const personKey = await mintAgentCredential({ agentId: fx.botId, scopes: ["send", "read"], name: "person-minted", issuedVia: "human", createdByUserId: fx.owner.id });
  await expectMiss("a key that is not the App's", cardTo(fx, target, forPerson), personKey.apiKey);
  assert.equal(await botMessages(), sentBefore, "nothing was posted by any miss");
  await delivered(db, await send(app.baseUrl, fx.botKey, cardTo(fx, target, forPerson)), "control again");
});

test("without for, or with for as a sub, nothing changes; an agent that is not an App's bot is refused for by handle as for any for", async ({ app, db, seed }) => {
  const fx = await appBotFixture(db, seed);
  const alice = await member(db, seed, fx);
  const guest = await member(db, seed, fx);

  // No for: the ordinary DM path (a card with actions anyone in it may press).
  const noFor = await delivered(db, await send(app.baseUrl, fx.botKey, cardTo(fx, `dm:@${alice.name}`)), "no for");
  assert.equal(noFor.for, undefined);
  // for as a sub, to the handle target: as before.
  assert.equal((await delivered(db, await send(app.baseUrl, fx.botKey, cardTo(fx, `dm:@${alice.name}`, alice.id)), "for as sub")).for, alice.id);
  // The ordinary path still answers its own refusals: an unknown name is peer_not_found, not the strict 404.
  const unknown = await send(app.baseUrl, fx.botKey, { target: `dm:@nobody-${randomUUID().slice(0, 8)}`, content: "hello" });
  assert.equal(unknown.status, 404);
  assert.equal((JSON.parse(unknown.text) as { code: string }).code, "peer_not_found");
  // A guest's open DM still takes the Bot's plain text by handle.
  await send(app.baseUrl, fx.botKey, { target: `dm:@${guest.name}`, content: "before" });
  await seedBoundGuest({ serverId: fx.server.id, userId: guest.id }, db);
  assert.equal((await send(app.baseUrl, fx.botKey, { target: `dm:@${guest.name}`, content: "after" })).status, 200, "unchanged without for");

  // An ordinary agent's DM by handle works as before.
  const grace = await createAgent(fx.server.id, `grace-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const graceKey = await mintAgentCredential({ agentId: grace.id, scopes: ["send", "read"], name: "ordinary", issuedVia: "computer", createdByUserId: null });
  await delivered(db, await send(app.baseUrl, graceKey.apiKey, { target: `dm:@${alice.name}`, content: "hi" }), "ordinary agent DM");
  // ... and for by handle from it is refused as any for from an agent that is not an App's bot.
  const refused = await send(app.baseUrl, graceKey.apiKey, cardTo(fx, `dm:@${alice.name}`, `@${alice.name}`));
  assert.equal(refused.status, 400, refused.text);
  assert.equal((JSON.parse(refused.text) as { code: string }).code, "message_card_actions_not_allowed");
  // for without a card is refused as before.
  const bare = await send(app.baseUrl, fx.botKey, { target: `dm:@${alice.name}`, content: "hi", for: `@${alice.name}` });
  assert.equal(bare.status, 400, bare.text);
});

test("new DMs opened this way are limited per installation an hour: past it, 429 with Retry-After for a person and a miss alike; a DM already open is never limited", async ({ app, db, seed }) => {
  const fx = await appBotFixture(db, seed);
  const alice = await member(db, seed, fx), bob = await member(db, seed, fx);
  __setAppBotHandleDmOpenLimitForTests(2);
  await delivered(db, await send(app.baseUrl, fx.botKey, cardTo(fx, `dm:@${alice.name}`, `@${alice.name}`)), "a new DM: one unit");
  const nobody = `nobody-${randomUUID().slice(0, 8)}`;
  assert.equal((await send(app.baseUrl, fx.botKey, cardTo(fx, `dm:@${nobody}`, `@${nobody}`))).status, 404, "a miss: one unit too");

  const limited = async (target: string, forValue: string) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/v2/send`, {
      method: "POST", headers: { Authorization: `Bearer ${fx.botKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ idempotencyKey: randomUUID(), ...cardTo(fx, target, forValue) }),
    });
    const body = await res.json() as { code: string; error: string; details?: { limit: number } };
    // One readable sentence, ending in the step: the limit, the wait, then send again.
    assert.match(body.error, /^This App opened too many new DMs by handle on this Server: at most 2 an hour\. Wait \d+ seconds?, then send again\.$/);
    return { status: res.status, code: body.code, limit: body.details?.limit, retryAfter: res.headers.get("retry-after") !== null };
  };
  const expected = { status: 429, code: "RATE_LIMITED", limit: 2, retryAfter: true };
  assert.deepEqual(await limited(`dm:@${bob.name}`, `@${bob.name}`), expected, "a person, new DM: limited");
  const other = `nobody-${randomUUID().slice(0, 8)}`;
  assert.deepEqual(await limited(`dm:@${other}`, `@${other}`), expected, "a miss: the same 429, so it tells nothing about the person");
  await delivered(db, await send(app.baseUrl, fx.botKey, cardTo(fx, `dm:@${alice.name}`, `@${alice.name}`)), "the DM already open: not limited");
  await delivered(db, await send(app.baseUrl, fx.botKey, { target: `dm:@${bob.name}`, content: "without for: not this limit" }), "no for");
});
