import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { actionCards, agents, channelHumans, channels, messages, serverMembers, users } from "../db/schema";
import { createServer, removeMember } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { findHumanAgentDm, findOrCreateDM, getOrCreateThread } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { registerMachine } from "../services/machineService";
import { placeAgentOnMachine } from "../test/agentMachineFixture";
import { ACCOUNT_DELETED_RETIRED_REASON, deletedUserHandle } from "../services/accountDeletion/cleanup";

const test = createApiTest();

/**
 * An agent's write to a DM whose person's account no longer exists (deleted,
 * or retired on staging) is refused: the account keeps its memberships for
 * history, so the DM still resolves, and before the check the send succeeded
 * and reached no one. What this proves: nothing is stored and no DM is
 * opened, the sentence is the same bytes for both kinds of account and names
 * nobody, reading the history still works, and a live person (also one
 * removed from the server) is answered as before.
 */

const GONE_SENTENCE = "This person's account no longer exists, so no one would receive anything sent here. Nothing was sent.";

function agentHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function seedFixture() {
  const db = getDb();
  const suffix = randomUUID().slice(0, 8);
  const passwordHash = await fixturePasswordHash("password123");
  const person = (name: string) => ({
    email: `${name}-${suffix}@slock.test`,
    name: `${name}${suffix}`,
    passwordHash,
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  });
  const [owner, peer, stranger] = await db.insert(users)
    .values([person("gone-owner"), person("gone-peer"), person("gone-stranger")])
    .returning();
  const server = await createServer("Departed DM", `gone-${suffix}`, owner.id);
  await db.insert(serverMembers).values([
    { serverId: server.id, userId: peer.id, role: "member" },
    { serverId: server.id, userId: stranger.id, role: "member" },
  ]);
  const agent = await createAgent(server.id, `Grace${suffix}`, { runtime: "claude", model: "sonnet" });
  const dm = await findOrCreateDM(server.id, peer.id, agent.id);
  assert.ok(dm);
  const peerMsg = await createMessage(dm.id, "user", peer.id, "from the person, before they left", "chat");
  const credential = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read", "tasks"],
    name: "dm-departed-person",
    issuedVia: "computer",
    createdByUserId: null,
  });
  return { apiKey: credential.apiKey, serverId: server.id, agentId: agent.id, owner, peer, stranger, dmId: dm.id, peerMsg };
}

/** The account as deletion leaves it: retired, renamed to the tombstone handle, memberships kept. */
async function deleteAccount(userId: string): Promise<string> {
  const name = deletedUserHandle(userId);
  await getDb().update(users)
    .set({ retiredAt: new Date(), retiredReason: ACCOUNT_DELETED_RETIRED_REASON, name, email: `${name}@deleted.invalid` })
    .where(eq(users.id, userId));
  return name;
}

/** The account as staging self-serve retirement leaves it: retired, name kept. */
async function retireAccount(userId: string): Promise<void> {
  await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, userId));
}

async function send(baseUrl: string, apiKey: string, path: "send" | "v2/send", target: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/${path}`, {
    method: "POST",
    headers: agentHeaders(apiKey),
    body: JSON.stringify({ target, content: `hello ${target}`, idempotencyKey: randomUUID() }),
  });
  return { status: res.status, text: await res.text() };
}

async function agentMessageCount(agentId: string): Promise<number> {
  const rows = await getDb().select({ id: messages.id }).from(messages)
    .where(and(eq(messages.senderType, "agent"), eq(messages.senderId, agentId)));
  return rows.length;
}

async function dmCountWith(userId: string): Promise<number> {
  const rows = await getDb().select({ id: channels.id }).from(channels)
    .innerJoin(channelHumans, eq(channelHumans.channelId, channels.id))
    .where(and(eq(channels.type, "dm"), eq(channelHumans.userId, userId)));
  return rows.length;
}

function assertGone(answer: { status: number; text: string }, formerNames: string[], label: string) {
  assert.equal(answer.status, 403, `${label}: ${answer.text}`);
  const body = JSON.parse(answer.text) as Record<string, unknown>;
  assert.equal(body.error, GONE_SENTENCE, label);
  assert.equal(body.code, "target_forbidden", label);
  // No next step, no wait (not retryable), and nothing of the person: not the old handle, not the tombstone.
  assert.equal(body.next, undefined, label);
  assert.equal(body.suggestedNextAction, undefined, label);
  assert.equal(body.retryAfterSeconds, undefined, label);
  for (const name of formerNames) assert.ok(!answer.text.includes(name), `${label}: the answer names ${name}`);
}

test("a send to an existing DM with a deleted person is refused, nothing is stored, and its history still reads", async ({ app }) => {
  const fx = await seedFixture();
  const formerName = fx.peer.name;
  const tombstone = await deleteAccount(fx.peer.id);
  const before = await agentMessageCount(fx.agentId);

  for (const path of ["send", "v2/send"] as const) {
    assertGone(await send(app.baseUrl, fx.apiKey, path, `dm:@${tombstone}`), [formerName, tombstone], `${path} dm:@${tombstone}`);
    assertGone(await send(app.baseUrl, fx.apiKey, path, `dm:@${tombstone}~human`), [formerName, tombstone], `${path} ~human`);
    // A thread in that DM: an existing message of the person's, by its short id.
    assertGone(await send(app.baseUrl, fx.apiKey, path, `dm:@${tombstone}:${fx.peerMsg.id.slice(0, 8)}`), [formerName, tombstone], `${path} thread`);
  }
  assert.equal(await agentMessageCount(fx.agentId), before, "a refused send stores nothing");
  const threads = await getDb().select({ id: channels.id }).from(channels).where(eq(channels.parentMessageId, fx.peerMsg.id));
  assert.equal(threads.length, 0, "a refused thread send creates no thread");

  const history = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`dm:@${tombstone}`)}`, { headers: agentHeaders(fx.apiKey) });
  assert.equal(history.status, 200);
  const read = await history.json() as { messages: Array<{ content: string }> };
  assert.ok(read.messages.some((message) => message.content === "from the person, before they left"));
});

test("a retired person's DM answers the deleted person's sentence, byte for byte", async ({ app }) => {
  const deleted = await seedFixture();
  const tombstone = await deleteAccount(deleted.peer.id);
  const retired = await seedFixture();
  await retireAccount(retired.peer.id);

  const deletedAnswer = await send(app.baseUrl, deleted.apiKey, "v2/send", `dm:@${tombstone}`);
  const retiredAnswer = await send(app.baseUrl, retired.apiKey, "v2/send", `dm:@${retired.peer.name}`);
  assertGone(deletedAnswer, [deleted.peer.name, tombstone], "deleted");
  assertGone(retiredAnswer, [retired.peer.name], "retired");
  assert.equal(retiredAnswer.text, deletedAnswer.text);
  const retiredThread = await send(app.baseUrl, retired.apiKey, "v2/send", `dm:@${retired.peer.name}:${retired.peerMsg.id.slice(0, 8)}`);
  assertGone(retiredThread, [retired.peer.name], "retired thread");
  assert.equal(retiredThread.text, deletedAnswer.text);
  assert.equal(await agentMessageCount(retired.agentId), 0);
});

test("a first DM to a person whose account is gone is refused and opens no DM", async ({ app }) => {
  const fx = await seedFixture();
  const tombstone = await deleteAccount(fx.stranger.id);
  assert.equal(await findHumanAgentDm(fx.serverId, fx.agentId, fx.stranger.id), null, "control: no DM yet");

  assertGone(await send(app.baseUrl, fx.apiKey, "v2/send", `dm:@${tombstone}`), [fx.stranger.name, tombstone], "new DM");
  assert.equal(await dmCountWith(fx.stranger.id), 0, "no DM row was created");
  assert.equal(await agentMessageCount(fx.agentId), 0);
});

test("the upload target and a forward into the DM answer the same refusal", async ({ app }) => {
  const fx = await seedFixture();
  const sourceDm = await findOrCreateDM(fx.serverId, fx.stranger.id, fx.agentId);
  assert.ok(sourceDm);
  const source = await createMessage(sourceDm.id, "user", fx.stranger.id, "a message to forward", "chat");
  const tombstone = await deleteAccount(fx.peer.id);

  const resolve = await fetch(`${app.baseUrl}/internal/agent-api/resolve-channel`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ target: `dm:@${tombstone}` }),
  });
  assertGone({ status: resolve.status, text: await resolve.text() }, [fx.peer.name, tombstone], "resolve-channel");

  const forward = await fetch(`${app.baseUrl}/internal/agent-api/messages/forward`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ messages: [source.id], targets: [`dm:@${tombstone}`], requestId: randomUUID() }),
  });
  const forwardText = await forward.text();
  assert.equal(forward.status, 403, forwardText);
  assert.equal((JSON.parse(forwardText) as { error: string }).error, GONE_SENTENCE);
  assert.equal(await agentMessageCount(fx.agentId), 0);
});

test("a card prepared into the DM is refused and no card is stored", async ({ app }) => {
  const fx = await seedFixture();
  const tombstone = await deleteAccount(fx.peer.id);

  const prepare = await fetch(`${app.baseUrl}/internal/agent-api/prepare-action`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ target: `dm:@${tombstone}`, action: { type: "question", question: "Still there?", options: ["Yes", "No"] } }),
  });
  assertGone({ status: prepare.status, text: await prepare.text() }, [fx.peer.name, tombstone], "prepare-action");
  assert.equal((await getDb().select({ id: actionCards.id }).from(actionCards).where(eq(actionCards.requesterAgentId, fx.agentId))).length, 0);
  assert.equal(await agentMessageCount(fx.agentId), 0);
});

test("a task's conversation in the DM takes no reply, by either spelling, and still reads", async ({ app }) => {
  const fx = await seedFixture();
  const create = await fetch(`${app.baseUrl}/internal/agent-api/tasks`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ channel: `dm:@${fx.peer.name}`, tasks: [{ title: "a task in the DM", source_message_id: fx.peerMsg.id }] }),
  });
  assert.equal(create.status, 200, await create.clone().text());
  const reply = (channel: string, content: string) => fetch(`${app.baseUrl}/internal/agent-api/tasks/reply`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ channel, task_number: 1, content }),
  });
  // Control: while the person is live the reply posts, so the conversation exists and has a line to read.
  const live = await reply(`dm:@${fx.peer.name}`, "a reply while the person is here");
  assert.equal(live.status, 200, await live.clone().text());
  const tombstone = await deleteAccount(fx.peer.id);
  const before = await agentMessageCount(fx.agentId);

  const refused = await reply(`dm:@${tombstone}`, "a reply no one would read");
  assertGone({ status: refused.status, text: await refused.text() }, [fx.peer.name, tombstone], "tasks/reply");
  for (const path of ["send", "v2/send"] as const) {
    assertGone(await send(app.baseUrl, fx.apiKey, path, `dm:@${tombstone}:#1`), [fx.peer.name, tombstone], `${path} task ref`);
  }
  const forward = await fetch(`${app.baseUrl}/internal/agent-api/messages/forward`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ messages: [fx.peerMsg.id], targets: [`dm:@${tombstone}:#1`], requestId: randomUUID() }),
  });
  assertGone({ status: forward.status, text: await forward.text() }, [fx.peer.name, tombstone], "forward to the task ref");
  assert.equal(await agentMessageCount(fx.agentId), before, "a refused task reply stores nothing");

  const read = await fetch(`${app.baseUrl}/internal/agent-api/tasks/read?channel=${encodeURIComponent(`dm:@${tombstone}`)}&task_number=1`, { headers: agentHeaders(fx.apiKey) });
  const readText = await read.text();
  assert.equal(read.status, 200, readText);
  assert.ok(readText.includes("a reply while the person is here"));
});

test("a task with no conversation yet in the DM gets none from a refused reply", async ({ app }) => {
  const fx = await seedFixture();
  const create = await fetch(`${app.baseUrl}/internal/agent-api/tasks`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ channel: `dm:@${fx.peer.name}`, tasks: [{ title: "a task nobody replied to", source_message_id: fx.peerMsg.id }] }),
  });
  assert.equal(create.status, 200, await create.clone().text());
  const tombstone = await deleteAccount(fx.peer.id);
  const taskConversations = () => getDb().select({ id: channels.id }).from(channels).where(and(eq(channels.serverId, fx.serverId), eq(channels.type, "task")));
  const before = (await taskConversations()).length;

  const refused = await fetch(`${app.baseUrl}/internal/agent-api/tasks/reply`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ channel: `dm:@${tombstone}`, task_number: 1, content: "a reply no one would read" }),
  });
  assertGone({ status: refused.status, text: await refused.text() }, [fx.peer.name, tombstone], "tasks/reply");
  assertGone(await send(app.baseUrl, fx.apiKey, "v2/send", `dm:@${tombstone}:#1`), [fx.peer.name, tombstone], "task ref");
  assert.equal((await taskConversations()).length, before, "no task conversation was created");
});

test("an existing thread in the DM takes no post under any spelling of its short id", async ({ app }) => {
  const fx = await seedFixture();
  // The thread exists before the person leaves, so nothing has to be created to reach it.
  const thread = await getOrCreateThread(fx.peerMsg.id, fx.peer.id, "user");
  await createMessage(thread.id, "user", fx.peer.id, "a reply in the thread", "chat");
  const live = await send(app.baseUrl, fx.apiKey, "v2/send", `#no-such-channel:${fx.peerMsg.id.slice(0, 8)}`);
  assert.equal(live.status, 200, `control: the short id resolves server-wide, whatever name precedes it: ${live.text}`);
  const tombstone = await deleteAccount(fx.peer.id);
  const before = await agentMessageCount(fx.agentId);

  for (const suffix of [fx.peerMsg.id.slice(0, 8), thread.id.slice(0, 8)]) {
    for (const target of [`#no-such-channel:${suffix}`, `dm:@${fx.stranger.name}:${suffix}`, `dm:@${tombstone}:${suffix}`]) {
      assertGone(await send(app.baseUrl, fx.apiKey, "v2/send", target), [fx.peer.name, tombstone], target);
    }
  }
  const resolve = await fetch(`${app.baseUrl}/internal/agent-api/resolve-channel`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ target: `#no-such-channel:${fx.peerMsg.id.slice(0, 8)}` }),
  });
  assertGone({ status: resolve.status, text: await resolve.text() }, [fx.peer.name, tombstone], "resolve-channel, wrong spelling");
  const forward = await fetch(`${app.baseUrl}/internal/agent-api/messages/forward`, {
    method: "POST",
    headers: agentHeaders(fx.apiKey),
    body: JSON.stringify({ messages: [fx.peerMsg.id], targets: [`#no-such-channel:${fx.peerMsg.id.slice(0, 8)}`], requestId: randomUUID() }),
  });
  const forwardText = await forward.text();
  assert.notEqual(forward.status, 200, forwardText);
  assert.equal(await agentMessageCount(fx.agentId), before, "nothing was stored");
});

test("an agent that is not in the DM naming a thread in it is answered as before the person left: forbidden, nothing about the account", async ({ app }) => {
  const fx = await seedFixture();
  const outsider = await createAgent(fx.serverId, `Otto${randomUUID().slice(0, 8)}`, { runtime: "claude", model: "sonnet" });
  const { apiKey } = await mintAgentCredential({ agentId: outsider.id, scopes: ["send", "read"], name: "dm-departed-outsider", issuedVia: "computer", createdByUserId: null });
  // The outsider has its own DM with the person, so `dm:@person` resolves for it; the short id is a thread's in the
  // other agent's DM with the same person (a thread's short id resolves server-wide).
  assert.ok(await findOrCreateDM(fx.serverId, fx.peer.id, outsider.id));
  const thread = await getOrCreateThread(fx.peerMsg.id, fx.peer.id, "user");
  const short = thread.id.slice(0, 8);
  const before = await send(app.baseUrl, apiKey, "v2/send", `dm:@${fx.peer.name}:${short}`);
  assert.equal(before.status, 403, `control, the person is live: ${before.text}`);
  assert.notEqual((JSON.parse(before.text) as { error: string }).error, GONE_SENTENCE);

  await retireAccount(fx.peer.id);
  const after = await send(app.baseUrl, apiKey, "v2/send", `dm:@${fx.peer.name}:${short}`);
  assert.deepEqual(after, before, "first \"may you write here\", then \"no one is here\": the same bytes as before the person left");
  assert.equal(await agentMessageCount(outsider.id), 0);
  // The DM's own agent is still told no one is there.
  assertGone(await send(app.baseUrl, fx.apiKey, "v2/send", `dm:@${fx.peer.name}:${short}`), [fx.peer.name], "the DM's own agent");
});

test("the DM's history page carries the peer card only while the person's account is live", async ({ app }) => {
  const fx = await seedFixture();
  await getDb().update(users).set({ description: "Prefers short updates." }).where(eq(users.id, fx.peer.id));
  const page = async () => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`dm:@${fx.peer.name}`)}&consume=false`, { headers: agentHeaders(fx.apiKey) });
    assert.equal(res.status, 200, await res.clone().text());
    return await res.json() as { peer_card?: { kind: string; name: string }; messages: unknown[] };
  };
  const live = await page();
  assert.deepEqual([live.peer_card?.kind, live.peer_card?.name], ["human", fx.peer.name]);
  // Retired (the name is kept, so the DM still reads by it): the history reads, with no card naming the person as a handle.
  await retireAccount(fx.peer.id);
  const gone = await page();
  assert.equal(gone.messages.length, live.messages.length, "the history still reads");
  assert.equal("peer_card" in gone, false);
});

test("an assistant naming someone who is not its owner learns nothing about a gone account", async ({ app }) => {
  const fx = await seedFixture();
  const assistant = await createAgent(fx.serverId, `Helper${randomUUID().slice(0, 8)}`, { runtime: "external", creatorType: "user", creatorId: fx.owner.id });
  await getDb().update(agents).set({ assistantOwnerUserId: fx.owner.id }).where(eq(agents.id, assistant.id));
  const key = (await mintAgentCredential({ agentId: assistant.id, scopes: ["send", "read"], name: "dm-departed-assistant", issuedVia: "computer", createdByUserId: null })).apiKey;
  const tombstone = await deleteAccount(fx.peer.id);
  await retireAccount(fx.stranger.id);

  const unknown = await send(app.baseUrl, key, "v2/send", "dm:@NobodyByThisName");
  assert.equal(unknown.status, 403, unknown.text);
  for (const name of [tombstone, fx.stranger.name]) {
    const gone = await send(app.baseUrl, key, "v2/send", `dm:@${name}`);
    assert.equal(gone.status, unknown.status, name);
    assert.equal(gone.text, unknown.text, `an assistant's answer for ${name} is the unknown name's, byte for byte`);
  }
  assert.equal(await dmCountWith(fx.stranger.id), 0);
});

test("a DM between two agents is not judged: it has no person in it", async ({ app }) => {
  const fx = await seedFixture();
  const other = await createAgent(fx.serverId, `Peer${randomUUID().slice(0, 8)}`, { runtime: "claude", model: "sonnet" });
  // A gone person elsewhere on the server changes nothing for it.
  await deleteAccount(fx.peer.id);

  const first = await send(app.baseUrl, fx.apiKey, "v2/send", `dm:@${other.name}`);
  assert.equal(first.status, 200, first.text);
  const again = await send(app.baseUrl, fx.apiKey, "v2/send", `dm:@${other.name}~agent`);
  assert.equal(again.status, 200, again.text);
});

test("the legacy send route answers the same refusal", async ({ app }) => {
  const fx = await seedFixture();
  const { machine, apiKey } = await registerMachine(fx.serverId, fx.owner.id, "dm-departed-daemon");
  await placeAgentOnMachine(fx.agentId, machine.id);
  const tombstone = await deleteAccount(fx.peer.id);

  const res = await fetch(`${app.baseUrl}/internal/agent/${fx.agentId}/send`, {
    method: "POST",
    headers: agentHeaders(apiKey),
    body: JSON.stringify({ target: `dm:@${tombstone}`, content: "hello from the legacy route" }),
  });
  assertGone({ status: res.status, text: await res.text() }, [fx.peer.name, tombstone], "legacy send");
  assert.equal(await agentMessageCount(fx.agentId), 0);
});

test("a live person is answered as before: an existing DM, a thread in it, and a first DM all send", async ({ app }) => {
  const fx = await seedFixture();

  const existing = await send(app.baseUrl, fx.apiKey, "v2/send", `dm:@${fx.peer.name}`);
  assert.equal(existing.status, 200, existing.text);
  const thread = await send(app.baseUrl, fx.apiKey, "v2/send", `dm:@${fx.peer.name}:${fx.peerMsg.id.slice(0, 8)}`);
  assert.equal(thread.status, 200, thread.text);
  const first = await send(app.baseUrl, fx.apiKey, "v2/send", `dm:@${fx.stranger.name}`);
  assert.equal(first.status, 200, first.text);
  assert.equal(await dmCountWith(fx.stranger.id), 1);
  assert.equal(await agentMessageCount(fx.agentId), 3);
});

test("a person removed from the server whose account is live is not this refusal", async ({ app }) => {
  const fx = await seedFixture();
  await removeMember(fx.serverId, fx.peer.id);

  // Membership is another rule, unchanged here: today the name no longer resolves on this server.
  const answer = await send(app.baseUrl, fx.apiKey, "v2/send", `dm:@${fx.peer.name}`);
  assert.equal(answer.status, 404, answer.text);
  const body = JSON.parse(answer.text) as Record<string, unknown>;
  assert.equal(body.code, "peer_not_found");
  assert.notEqual(body.error, GONE_SENTENCE);
});
