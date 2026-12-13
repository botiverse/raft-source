// A message's sender, and the assistant that sent it for its owner, as an
// agent reads them (#wg-ax:#113): each read path marks a name that is not a
// live account's own handle. One message per kind of sender in one channel:
// a live person, a live agent, a deleted agent whose handle another agent
// holds now, a deleted person (named by the tombstone), a retired person who
// keeps the name, a person with no name, an agent whose server was closed and
// purged since (its row stays, not deleted, renamed to the purge's
// placeholder), and an agent and a person with no row at all. Every path must
// mark the seven that are not live and neither of the two that are. One test per path; each fails when that path stops going
// through the marking step (services/agentAccountMarks.ts).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { agentApiMessageEnvelopeSchema, agentApiSearchResultSchema } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agents, channelAgents, serverMembers, servers, tasks, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent, deleteAgent } from "../services/agentService";
import { addHuman, createChannel, getOrCreateThread, markAgentLegacyRead } from "../services/channelService";
import { registerMachine } from "../services/machineService";
import { agentAuthorshipFields, agentSenderNameFields, broadcastAndDeliver, createMessage, deliverMessageToAgent, getAgentResumeCatchupMessages, getAgentVisibleTaskAssigneeName, getSenderIdentity, listMessagesByIds, projectAgentVisibleHttpMessageResponse } from "../services/messageService";
import { agentDelegatedByOf, agentSenderMarkField, hasAgentAccountMarks, withAgentAccountMarks } from "../services/agentAccountMarks";
import { getThreadParentMessage } from "../services/attestedSendService";
import { actorKey, isLiveAgentRow, liveActorNames } from "../platform/actors";
import { placeAgentOnMachine } from "../test/agentMachineFixture";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { seedPreV2Tasks } from "../test/integration/preV2Task";
import { withChannelDelivery } from "../test/orchestratorStub";
import { createServer, seedUser } from "./channels.api.fixtures";
import { agentApiMessageSenderName } from "./internalAgentApi";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const CASES = ["livePerson", "liveAgent", "deletedAgent", "deletedPerson", "retiredPerson", "namelessPerson", "purgedServerAgent", "missingAgent", "missingPerson"] as const;
type Case = typeof CASES[number];
/** Which senders an agent may read by handle: only the live ones. */
const MARKED: Record<Case, boolean> = { livePerson: false, liveAgent: false, deletedAgent: true, deletedPerson: true, retiredPerson: true, namelessPerson: true, purgedServerAgent: true, missingAgent: true, missingPerson: true };

/**
 * A server, a reader agent on a Computer, and a conversation (`inChannel`:
 * the channel itself, or a thread under a live person's message) holding one
 * message per case. The senders stop being live after they sent.
 */
async function seedSenders(options: { thread?: boolean; cases?: readonly Case[] } = {}) {
  const sent = options.cases ?? CASES;
  const db = getDb();
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`live-owner-${suffix}@slock.test`, `live-owner-${suffix}`);
  const server = await createServer("Sender Live", `sender-live-${suffix}`, owner.id);
  const reader = await createAgent(server.id, `reader-${suffix}`, { runtime: "codex" });
  const { machine, apiKey: machineKey } = await registerMachine(server.id, owner.id, `sender-live-machine-${suffix}`);
  await placeAgentOnMachine(reader.id, machine.id);
  const { apiKey: agentKey } = await mintAgentCredential({ agentId: reader.id, scopes: ["read", "send", "reactions"], name: `sl-${suffix}`, issuedVia: "computer", createdByUserId: null });
  const channel = await createChannel(server.id, `senders-${suffix}`);
  await addHuman(channel.id, owner.id);
  await db.insert(channelAgents).values({ channelId: channel.id, agentId: reader.id, addedAt: new Date("2020-01-01") }).onConflictDoNothing();

  const person = async (tag: string) => {
    const made = await seedUser(`${tag}-${suffix}@slock.test`, `${tag}-${suffix}`);
    await db.insert(serverMembers).values({ serverId: server.id, userId: made.id, role: "member" });
    await addHuman(channel.id, made.id);
    return made;
  };
  const liveAgent = await createAgent(server.id, `live-agent-${suffix}`, { runtime: "codex" });
  const deletedAgent = await createAgent(server.id, `gone-agent-${suffix}`, { runtime: "codex" });
  const deletedPerson = await person("deleted");
  const retiredPerson = await person("retired");
  const namelessPerson = await person("nameless");
  // An agent of another server, which is closed and purged after it sent (a kept conversation still names it).
  const purgedServer = await createServer("Purged Since", `purged-since-${suffix}`, owner.id);
  const purgedServerAgent = await createAgent(purgedServer.id, `purged-agent-${suffix}`, { runtime: "codex" });
  const senders: Record<Case, { type: "user" | "agent"; id: string }> = {
    livePerson: { type: "user", id: owner.id },
    liveAgent: { type: "agent", id: liveAgent.id },
    deletedAgent: { type: "agent", id: deletedAgent.id },
    deletedPerson: { type: "user", id: deletedPerson.id },
    retiredPerson: { type: "user", id: retiredPerson.id },
    namelessPerson: { type: "user", id: namelessPerson.id },
    purgedServerAgent: { type: "agent", id: purgedServerAgent.id },
    missingAgent: { type: "agent", id: randomUUID() },
    missingPerson: { type: "user", id: randomUUID() },
  };

  const topic = options.thread ? await createMessage(channel.id, "user", owner.id, "the thread's topic") : null;
  const thread = topic ? await getOrCreateThread(topic.id, owner.id, "user") : null;
  const conversationId = thread?.id ?? channel.id;
  // What the reader has read: everything after it is new to it.
  const baseline = await createMessage(conversationId, "user", owner.id, "what the reader has read");
  const ids = {} as Record<Case, string>;
  for (const each of sent) {
    ids[each] = (await createMessage(conversationId, senders[each].type, senders[each].id, `sendertoken${suffix} from ${each}`)).id;
  }

  // The accounts stop being live.
  await deleteAgent(deletedAgent.id);
  const reused = await createAgent(server.id, deletedAgent.name, { runtime: "codex" });
  assert.equal(reused.name, deletedAgent.name, "fixture: the deleted agent's handle is another agent's now");
  const tombstone = `deleted_${deletedPerson.id.replaceAll("-", "")}`;
  await db.update(users).set({ name: tombstone, retiredAt: new Date(), retiredReason: "account_deleted" }).where(eq(users.id, deletedPerson.id));
  await db.update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, retiredPerson.id));
  // `users.name` is unique, so one account at most has no name: an earlier fixture's gives it up (it was read already).
  await db.update(users).set({ name: `was-nameless-${randomUUID().slice(0, 8)}` }).where(eq(users.name, ""));
  await db.update(users).set({ name: "" }).where(eq(users.id, namelessPerson.id));
  // What closing a server and the closed-server purge leave (closedServerPurgeFinish.ts scrubAgentTombstones): the
  // server closed and purged, the agent's row kept with `deleted_at` NULL and the placeholder name.
  const purgedPlaceholder = `deleted-agent-${purgedServerAgent.id.replaceAll("-", "")}`;
  await db.update(servers).set({ deletedAt: new Date(), purgeState: "done", purgedAt: new Date() }).where(eq(servers.id, purgedServer.id));
  await db.update(agents).set({ name: purgedPlaceholder, displayName: null, description: null }).where(eq(agents.id, purgedServerAgent.id));

  const caseOf = new Map(sent.map((each) => [ids[each], each] as const));
  return { db, suffix, owner, server, reader, machineKey, agentKey, channel, topic, thread, conversationId, baseline, senders, ids, caseOf, reusedHandle: deletedAgent.name, liveAgentName: liveAgent.name, tombstone, retiredName: retiredPerson.name, purgedPlaceholder };
}

type Surface = Awaited<ReturnType<typeof seedSenders>>;

/** Each case's mark as one path sent it: `true`, or `false` for a row with no mark; a case the path did not return is missing. */
function marksOf(surface: Surface, rows: ReadonlyArray<Record<string, unknown>>, idKey: string, markKey: string): Partial<Record<Case, boolean>> {
  const read: Partial<Record<Case, boolean>> = {};
  for (const row of rows) {
    const each = surface.caseOf.get(String(row[idKey]));
    if (!each) continue;
    // Sent only as `true`: never `false`, never null.
    assert.ok(row[markKey] === true || !(markKey in row), `${each}: ${markKey} is ${JSON.stringify(row[markKey])}`);
    read[each] = row[markKey] === true;
  }
  return read;
}

/**
 * For a path that returns only a short window of a conversation: the cases
 * `size` at a time, each group in a conversation of its own, and the marks
 * the path sent for all of them together.
 */
async function marksInGroups(size: number, options: { thread?: boolean }, read: (surface: Surface) => Promise<Partial<Record<Case, boolean>>>): Promise<Partial<Record<Case, boolean>>> {
  const all: Partial<Record<Case, boolean>> = {};
  for (let at = 0; at < CASES.length; at += size) {
    Object.assign(all, await read(await seedSenders({ ...options, cases: CASES.slice(at, at + size) })));
  }
  return all;
}

function machineHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

test("the fixture's cases are the ones liveActorNames tells apart", async ({ db: _db }) => {
  const surface = await seedSenders();
  const live = await liveActorNames(Object.values(surface.senders));
  for (const each of CASES) assert.equal(!live.has(actorKey(surface.senders[each])), MARKED[each], each);
});

test("the one rule: an agent of a closed server is not live, whatever its name, and is live again when the server is reopened", async ({ db: _db }) => {
  const now = new Date();
  assert.equal(isLiveAgentRow({ deletedAt: null, serverDeletedAt: null }), true);
  assert.equal(isLiveAgentRow({ deletedAt: null, serverDeletedAt: now }), false);
  assert.equal(isLiveAgentRow({ deletedAt: now, serverDeletedAt: null }), false);
  assert.equal(isLiveAgentRow(null), false);
  assert.equal(isLiveAgentRow(undefined), false);

  // By the row state, not the name: a closed server's agent that still has its own name (closed, not yet purged) is
  // not live either.
  const surface = await seedSenders({ cases: [] });
  const closing = await createServer("Closing", `closing-${surface.suffix}`, surface.owner.id);
  const agent = await createAgent(closing.id, `closing-agent-${surface.suffix}`, { runtime: "codex" });
  const ref = { type: "agent" as const, id: agent.id };
  assert.equal((await liveActorNames([ref])).get(actorKey(ref)), agent.name);
  await surface.db.update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, closing.id));
  assert.equal((await liveActorNames([ref])).has(actorKey(ref)), false);
  assert.equal((await getSenderIdentity("agent", agent.id, "Unknown")).noCurrentHandle, true);
  assert.deepEqual(await agentApiMessageSenderName({ senderType: "agent", senderId: agent.id, messageType: "chat" }), { senderName: null, senderNoCurrentHandle: true });
  assert.deepEqual(await agentAuthorshipFields({ delegatedByAgentId: agent.id }), { delegated_by: { name: agent.name, no_current_handle: true } });
  // Reopened: live again, on every one of them.
  await surface.db.update(servers).set({ deletedAt: null }).where(eq(servers.id, closing.id));
  assert.equal((await liveActorNames([ref])).get(actorKey(ref)), agent.name);
  assert.equal((await getSenderIdentity("agent", agent.id, "Unknown")).noCurrentHandle, false);
  assert.deepEqual(await agentApiMessageSenderName({ senderType: "agent", senderId: agent.id, messageType: "chat" }), { senderName: agent.name });
  assert.deepEqual(await agentAuthorshipFields({ delegatedByAgentId: agent.id }), { delegated_by: { name: agent.name } });
});

test("history (agent API): every sender that is not a live account is marked senderNoCurrentHandle, the name unchanged", async ({ app }) => {
  const surface = await seedSenders();
  const response = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${surface.channel.name}`)}&limit=50&consume=false`, { headers: { Authorization: `Bearer ${surface.agentKey}` } });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { messages: Array<Record<string, unknown>> };
  assert.deepEqual(marksOf(surface, body.messages, "id", "senderNoCurrentHandle"), MARKED);
  const byCase = (each: Case) => body.messages.find((row) => row.id === surface.ids[each])!;
  // The name stays as stored: the mark says what it is.
  assert.equal(byCase("deletedAgent").senderName, surface.reusedHandle);
  assert.equal(byCase("deletedPerson").senderName, surface.tombstone);
  assert.equal(byCase("retiredPerson").senderName, surface.retiredName);
  assert.equal(byCase("liveAgent").senderName, surface.liveAgentName);
  // The purge's placeholder is sent as the name, with the mark: no reader writes it as a handle.
  assert.equal(byCase("purgedServerAgent").senderName, surface.purgedPlaceholder);
  assert.equal(byCase("purgedServerAgent").senderNoCurrentHandle, true);
  for (const row of body.messages) {
    const parsed = agentApiMessageEnvelopeSchema.safeParse(row);
    assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
  }
});

test("history (older route): the same marks in its camelCase rows", async ({ app }) => {
  const surface = await seedSenders();
  const response = await fetch(`${app.baseUrl}/internal/agent/${surface.reader.id}/history?channel=${encodeURIComponent(`#${surface.channel.name}`)}&consume=false`, { headers: machineHeaders(surface.machineKey) });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { messages: Array<Record<string, unknown>> };
  assert.deepEqual(marksOf(surface, body.messages, "id", "senderNoCurrentHandle"), MARKED);
});

test("resolve (older route and agent API): sender_no_current_handle for every sender that is not live", async ({ app }) => {
  const surface = await seedSenders();
  const older: Array<Record<string, unknown>> = [];
  const current: Array<Record<string, unknown>> = [];
  for (const each of CASES) {
    const legacy = await fetch(`${app.baseUrl}/internal/agent/${surface.reader.id}/messages/${surface.ids[each]}/resolve`, { headers: machineHeaders(surface.machineKey) });
    assert.equal(legacy.status, 200, await legacy.clone().text());
    older.push((await legacy.json() as { message: Record<string, unknown> }).message);
    const api = await fetch(`${app.baseUrl}/internal/agent-api/messages/${surface.ids[each]}/resolve`, { headers: { Authorization: `Bearer ${surface.agentKey}` } });
    assert.equal(api.status, 200, await api.clone().text());
    current.push((await api.json() as { message: Record<string, unknown> }).message);
  }
  assert.deepEqual(marksOf(surface, older, "message_id", "sender_no_current_handle"), MARKED);
  assert.deepEqual(marksOf(surface, current, "message_id", "sender_no_current_handle"), MARKED);
});

test("resume catch-up: sender_no_current_handle for every sender that is not live", async ({ db: _db }) => {
  const marks = await marksInGroups(2, {}, async (surface) => {
    const result = await getAgentResumeCatchupMessages(surface.reader.id, undefined, { chain: await referenceAgentInboxChain(surface.reader.id) });
    for (const row of result.messages) {
      const parsed = agentApiMessageEnvelopeSchema.safeParse(JSON.parse(JSON.stringify(row)));
      assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
    }
    return marksOf(surface, result.messages as unknown as Array<Record<string, unknown>>, "message_id", "sender_no_current_handle");
  });
  assert.deepEqual(marks, MARKED);
});

test("resume catch-up: a message's own task assignee is sent with its mark, a live one without", async ({ db: _db }) => {
  const surface = await seedSenders({ cases: [] });
  const { tasks: [liveTask, goneTask], hostMessages: [liveHost, goneHost] } = await seedPreV2Tasks(surface.channel.id, "user", surface.owner.id, [{ title: "Held by a live person" }, { title: "Held by a person retired since" }]);
  await surface.db.update(tasks).set({ claimedByType: "user", claimedById: surface.owner.id }).where(eq(tasks.id, liveTask!.id));
  await surface.db.update(tasks).set({ claimedByType: "user", claimedById: surface.senders.retiredPerson.id }).where(eq(tasks.id, goneTask!.id));
  const result = await getAgentResumeCatchupMessages(surface.reader.id, undefined, { chain: await referenceAgentInboxChain(surface.reader.id) });
  const caught = (id: string) => {
    const row = (result.messages as unknown as Array<Record<string, unknown>>).find((each) => each.message_id === id);
    return { id: row?.task_assignee_id, name: row?.task_assignee_name, mark: row?.task_assignee_no_current_handle };
  };
  assert.deepEqual(caught(liveHost!.id), { id: surface.owner.id, name: surface.owner.name, mark: undefined });
  assert.deepEqual(caught(goneHost!.id), { id: surface.senders.retiredPerson.id, name: surface.retiredName, mark: true });
});

test("a single message delivered again: sender_no_current_handle for every sender that is not live", async ({ db: _db }) => {
  const surface = await seedSenders();
  const payloads: Array<Record<string, unknown>> = [];
  for (const each of CASES) {
    await deliverMessageToAgent({
      async deliverMessage(_agentId: string, payload: Record<string, unknown>) { payloads.push(payload); return { status: "queued" }; },
    } as never, surface.ids[each], surface.reader.id);
  }
  assert.deepEqual(marksOf(surface, payloads, "message_id", "sender_no_current_handle"), MARKED);
});

test("live delivery reads the sender once, name and mark together (getSenderIdentity, agentSenderNameFields)", async ({ db: _db }) => {
  const surface = await seedSenders();
  for (const each of CASES) {
    const identity = await getSenderIdentity(surface.senders[each].type, surface.senders[each].id, "Unknown");
    assert.equal(identity.noCurrentHandle, MARKED[each], each);
    const fields = agentSenderNameFields(identity, { messageType: "chat" });
    assert.equal(fields.sender_no_current_handle, MARKED[each] ? true : undefined, each);
    assert.equal("sender_no_current_handle" in fields, MARKED[each], each);
  }
  // An identity that does not say the account was found live is marked.
  assert.deepEqual(agentSenderNameFields({ uniqueName: "someone" }, { messageType: "chat" }), { sender_name: "someone", sender_no_current_handle: true });
  assert.deepEqual(agentSenderNameFields({ uniqueName: "someone" }, {}), { sender_name: "someone", sender_no_current_handle: true });
  assert.deepEqual(agentSenderNameFields({ uniqueName: "system", noCurrentHandle: false }, { messageType: "system" }), { sender_name: "system" });
  // A system message is Raft's own, whoever it is stored under: a delivery never marks it.
  assert.deepEqual(agentSenderNameFields({ uniqueName: "someone", noCurrentHandle: true }, { messageType: "system" }), { sender_name: "someone" });
  assert.deepEqual(agentSenderNameFields({ uniqueName: "someone" }, { messageType: "system" }), { sender_name: "someone" });
});

test("a system message delivered again is Raft's own: named system, never marked, whoever it is stored under", async ({ db: _db }) => {
  const surface = await seedSenders({ cases: [] });
  const own = await createMessage(surface.channel.id, "user", "system", "a notice of Raft's own", "system");
  const underRetired = await createMessage(surface.channel.id, "user", surface.senders.retiredPerson.id, "a notice stored under a person retired since", "system");
  const underDeleted = await createMessage(surface.channel.id, "agent", surface.senders.deletedAgent.id, "a notice stored under an agent deleted since", "system");
  const payloads: Array<Record<string, unknown>> = [];
  for (const id of [own.id, underRetired.id, underDeleted.id]) {
    await deliverMessageToAgent({
      async deliverMessage(_agentId: string, payload: Record<string, unknown>) { payloads.push(payload); return { status: "queued" }; },
    } as never, id, surface.reader.id);
  }
  assert.deepEqual(payloads.map((payload) => payload.message_id), [own.id, underRetired.id, underDeleted.id]);
  for (const payload of payloads) {
    assert.equal(payload.sender_type, "system", JSON.stringify(payload));
    assert.equal("sender_no_current_handle" in payload, false, JSON.stringify(payload));
  }
  assert.equal(payloads[0]!.sender_name, "system");
});

test("a live send by a live person is delivered with no mark; by a person retired since, with it", async ({ db: _db }) => {
  const surface = await seedSenders();
  const delivered: Array<Record<string, unknown>> = [];
  const orchestrator = withChannelDelivery({
    deliverMessage: async (_agentId: string, payload: Record<string, unknown>) => { delivered.push(payload); },
  }) as never;
  const io: any = { emit() {}, socketsJoin() {}, fetchSockets: async () => [] };
  io.in = () => io; io.to = () => io; io.except = () => io;
  const send = async (senderId: string, name: string) => {
    delivered.length = 0;
    await broadcastAndDeliver(io, orchestrator, {
      channelId: surface.channel.id,
      senderType: "user",
      senderId,
      senderName: name,
      content: `@${surface.reader.name} a live send`,
      mentions: [{ type: "agent", id: surface.reader.id, name: surface.reader.name }] as never,
    });
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
    return delivered.find((payload) => payload.sender_id === senderId);
  };
  const live = await send(surface.owner.id, surface.owner.name);
  assert.ok(live, "the live person's message is delivered");
  assert.equal(live.sender_name, surface.owner.name);
  assert.equal("sender_no_current_handle" in live, false);
  const retired = await send(surface.senders.retiredPerson.id, surface.retiredName);
  assert.ok(retired, "the retired person's message is delivered");
  assert.equal(retired.sender_name, surface.retiredName);
  assert.equal(retired.sender_no_current_handle, true);
});

test("thread context: the parent and each earlier reply carry sender_no_current_handle when their sender is not live", async ({ db: _db }) => {
  const marks = await marksInGroups(2, { thread: true }, async (surface) => {
    const delivered: Array<{ agentId: string; payload: any }> = [];
    const orchestrator = withChannelDelivery({
      deliverMessage: async (agentId: string, payload: any) => { delivered.push({ agentId, payload }); },
    }) as never;
    const io: any = { emit() {}, socketsJoin() {}, fetchSockets: async () => [] };
    io.in = () => io; io.to = () => io; io.except = () => io;
    await broadcastAndDeliver(io, orchestrator, {
      channelId: surface.thread!.id,
      senderType: "user",
      senderId: surface.owner.id,
      senderName: surface.owner.name,
      content: `@${surface.reader.name} what do you think?`,
      mentions: [{ type: "agent", id: surface.reader.id, name: surface.reader.name }] as never,
    });
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const context = delivered.find((entry) => entry.agentId === surface.reader.id)?.payload.thread_join_context;
    assert.ok(context, "the mentioned agent gets the thread's context");
    // The parent is the live owner's.
    assert.equal(context.parent_message.message_id, surface.topic!.id);
    assert.equal("sender_no_current_handle" in context.parent_message, false);
    return marksOf(surface, context.recent_messages, "message_id", "sender_no_current_handle");
  });
  assert.deepEqual(marks, MARKED);
});

test("thread context: a parent whose sender is not live is marked too", async ({ db: _db }) => {
  const surface = await seedSenders({ cases: ["deletedAgent"] });
  const thread = await getOrCreateThread(surface.ids.deletedAgent, surface.owner.id, "user");
  const delivered: Array<{ agentId: string; payload: any }> = [];
  const orchestrator = withChannelDelivery({
    deliverMessage: async (agentId: string, payload: any) => { delivered.push({ agentId, payload }); },
  }) as never;
  const io: any = { emit() {}, socketsJoin() {}, fetchSockets: async () => [] };
  io.in = () => io; io.to = () => io; io.except = () => io;
  await broadcastAndDeliver(io, orchestrator, {
    channelId: thread.id,
    senderType: "user",
    senderId: surface.owner.id,
    senderName: surface.owner.name,
    content: `@${surface.reader.name} what do you think?`,
    mentions: [{ type: "agent", id: surface.reader.id, name: surface.reader.name }] as never,
  });
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const context = delivered.find((entry) => entry.agentId === surface.reader.id)?.payload.thread_join_context;
  assert.ok(context, "the mentioned agent gets the thread's context");
  assert.equal(context.parent_message.message_id, surface.ids.deletedAgent);
  assert.equal(context.parent_message.sender_name, surface.reusedHandle);
  assert.equal(context.parent_message.sender_no_current_handle, true);
});

test("search (agent API and older route): senderNoCurrentHandle for every sender that is not live", async ({ app }) => {
  const surface = await seedSenders();
  const api = await fetch(`${app.baseUrl}/internal/agent-api/search?q=${encodeURIComponent(`sendertoken${surface.suffix}`)}&limit=50`, { headers: { Authorization: `Bearer ${surface.agentKey}` } });
  assert.equal(api.status, 200, await api.clone().text());
  const body = await api.json() as { results: Array<Record<string, unknown>> };
  assert.deepEqual(marksOf(surface, body.results, "id", "senderNoCurrentHandle"), MARKED);
  for (const row of body.results) {
    const parsed = agentApiSearchResultSchema.safeParse(row);
    assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
  }
  const older = await fetch(`${app.baseUrl}/internal/agent/${surface.reader.id}/search?q=${encodeURIComponent(`sendertoken${surface.suffix}`)}&limit=50`, { headers: machineHeaders(surface.machineKey) });
  assert.equal(older.status, 200, await older.clone().text());
  assert.deepEqual(marksOf(surface, (await older.json() as { results: Array<Record<string, unknown>> }).results, "id", "senderNoCurrentHandle"), MARKED);
});

test("a held send (older route and agent API) lists each new message with its sender's mark", async ({ app }) => {
  for (const route of ["older", "agent-api"] as const) {
    const marks = await marksInGroups(2, { thread: true }, async (surface) => {
      await markAgentLegacyRead(surface.reader.id, surface.thread!.id, Number(surface.baseline.seq));
      const target = `#${surface.channel.name}:${surface.topic!.id.slice(0, 8)}`;
      const response = await fetch(route === "older" ? `${app.baseUrl}/internal/agent/${surface.reader.id}/send` : `${app.baseUrl}/internal/agent-api/send`, {
        method: "POST",
        headers: machineHeaders(route === "older" ? surface.machineKey : surface.agentKey),
        body: JSON.stringify({ target, content: "a reply written before them", seenUpToSeq: Number(surface.baseline.seq) }),
      });
      const body = await response.json() as { state?: string; heldMessages?: Array<Record<string, unknown>> };
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.state, "held", JSON.stringify(body));
      return marksOf(surface, body.heldMessages ?? [], "id", "senderNoCurrentHandle");
    });
    assert.deepEqual(marks, MARKED, route);
  }
});

test("a held send's thread start: the message a thread hangs under is named with its sender's mark", async ({ db: _db }) => {
  const surface = await seedSenders();
  const marks: Partial<Record<Case, boolean>> = {};
  for (const each of CASES) {
    const thread = await getOrCreateThread(surface.ids[each], surface.owner.id, "user");
    const start = await getThreadParentMessage(thread.id);
    assert.equal(start?.messageId, surface.ids[each]);
    assert.equal(start!.senderType, surface.senders[each].type === "user" ? "human" : "agent", each);
    // Sent only as `true`. An account with no row has no name, so the start names no one and there is nothing to mark.
    assert.ok(start!.senderNoCurrentHandle === true || !("senderNoCurrentHandle" in start!), each);
    marks[each] = start!.senderName === null ? null as never : start!.senderNoCurrentHandle === true;
  }
  assert.deepEqual(marks, { ...MARKED, missingAgent: null, missingPerson: null });
  assert.equal((await getThreadParentMessage((await getOrCreateThread(surface.ids.deletedAgent, surface.owner.id, "user")).id))!.senderName, surface.reusedHandle, "the stored name is unchanged");
});

test("the task view's source message is named with its sender's mark", async ({ db: _db }) => {
  const surface = await seedSenders();
  const read = (each: Case) => agentApiMessageSenderName({ senderType: surface.senders[each].type, senderId: surface.senders[each].id, messageType: "chat" });
  assert.deepEqual(await read("livePerson"), { senderName: surface.owner.name });
  assert.deepEqual(await read("liveAgent"), { senderName: surface.liveAgentName });
  // A deleted agent is sent with no name, as before the mark existed: a client from before the mark then reads
  // `<unknown>`, never the old handle, which another agent holds now. So is an agent with no row.
  assert.deepEqual(await read("deletedAgent"), { senderName: null, senderNoCurrentHandle: true });
  assert.deepEqual(await read("missingAgent"), { senderName: null, senderNoCurrentHandle: true });
  // So is an agent of a closed server: its placeholder name is never sent here.
  assert.deepEqual(await read("purgedServerAgent"), { senderName: null, senderNoCurrentHandle: true });
  // A person is named from `users.name` as before (a tombstone, a kept name, an empty one), with the mark.
  assert.deepEqual(await read("deletedPerson"), { senderName: surface.tombstone, senderNoCurrentHandle: true });
  assert.deepEqual(await read("retiredPerson"), { senderName: surface.retiredName, senderNoCurrentHandle: true });
  assert.deepEqual(await read("namelessPerson"), { senderName: "", senderNoCurrentHandle: true });
  assert.deepEqual(await read("missingPerson"), { senderName: null, senderNoCurrentHandle: true });
  assert.deepEqual(await agentApiMessageSenderName({ senderType: "user", senderId: surface.owner.id, messageType: "system" }), { senderName: "system" });
});

test("a reaction's answer (older route and agent API) carries the reacted message's sender mark", async ({ app }) => {
  const surface = await seedSenders();
  const older: Array<Record<string, unknown>> = [];
  const current: Array<Record<string, unknown>> = [];
  for (const each of CASES) {
    const legacy = await fetch(`${app.baseUrl}/internal/agent/${surface.reader.id}/messages/${surface.ids[each]}/reactions`, { method: "POST", headers: machineHeaders(surface.machineKey), body: JSON.stringify({ emoji: "👍" }) });
    assert.equal(legacy.status, 200, await legacy.clone().text());
    older.push(await legacy.json() as Record<string, unknown>);
    const removed = await fetch(`${app.baseUrl}/internal/agent/${surface.reader.id}/messages/${surface.ids[each]}/reactions`, { method: "DELETE", headers: machineHeaders(surface.machineKey), body: JSON.stringify({ emoji: "👍" }) });
    assert.equal(removed.status, 200, await removed.clone().text());
    older.push(await removed.json() as Record<string, unknown>);
    const api = await fetch(`${app.baseUrl}/internal/agent-api/messages/${surface.ids[each]}/reactions`, { method: "POST", headers: machineHeaders(surface.agentKey), body: JSON.stringify({ emoji: "🎉" }) });
    assert.equal(api.status, 200, await api.clone().text());
    current.push(await api.json() as Record<string, unknown>);
  }
  assert.deepEqual(marksOf(surface, older, "id", "senderNoCurrentHandle"), MARKED);
  assert.deepEqual(marksOf(surface, current, "id", "senderNoCurrentHandle"), MARKED);
});

test("the assistant that sent a message for its owner is marked once it is deleted, on stored rows and on deliveries; no row, no delegated_by", async ({ app }) => {
  const surface = await seedSenders();
  const liveHelper = await createAgent(surface.server.id, `helper-live-${surface.suffix}`, { runtime: "codex" });
  const goneHelper = await createAgent(surface.server.id, `helper-gone-${surface.suffix}`, { runtime: "codex" });
  const byLive = await createMessage(surface.channel.id, "user", surface.owner.id, "sent for me by a live assistant", "chat", undefined, { delegatedByAgentId: liveHelper.id });
  const byGone = await createMessage(surface.channel.id, "user", surface.owner.id, "sent for me by an assistant deleted since", "chat", undefined, { delegatedByAgentId: goneHelper.id });
  const byNoRow = await createMessage(surface.channel.id, "user", surface.owner.id, "sent for me by an assistant with no row", "chat", undefined, { delegatedByAgentId: randomUUID() });
  await deleteAgent(goneHelper.id);

  // Deliveries, resolve and catch-up: `delegated_by`, built by agentAuthorshipFields.
  assert.deepEqual(await agentAuthorshipFields({ delegatedByAgentId: liveHelper.id }), { delegated_by: { name: liveHelper.name } });
  assert.deepEqual(await agentAuthorshipFields({ delegatedByAgentId: goneHelper.id }), { delegated_by: { name: goneHelper.name, no_current_handle: true } });
  assert.deepEqual(await agentAuthorshipFields({ delegatedByAgentId: byNoRow.delegatedByAgentId }), {});

  // Stored rows (history): the `delegatedBy` label, marked in the agent-only step.
  const response = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${surface.channel.name}`)}&limit=50&consume=false`, { headers: { Authorization: `Bearer ${surface.agentKey}` } });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { messages: Array<{ id: string; delegatedBy?: { name?: string; no_current_handle?: boolean } | null }> };
  const label = (id: string) => body.messages.find((row) => row.id === id)!.delegatedBy;
  assert.equal(label(byLive.id)?.name, liveHelper.name);
  assert.equal("no_current_handle" in label(byLive.id)!, false);
  assert.equal(label(byGone.id)?.name, goneHelper.name);
  assert.equal(label(byGone.id)?.no_current_handle, true);
  assert.equal(label(byNoRow.id) ?? null, null);

  // The agent-only step decides the label's mark by the assistant's id: from the column, else from the label, whatever the label says of itself.
  const stepped = await withAgentAccountMarks([
    { senderType: "user", senderId: surface.owner.id, messageType: "chat", delegatedBy: { id: goneHelper.id, name: goneHelper.name } },
    { senderType: "user", senderId: surface.owner.id, messageType: "chat", delegatedBy: { id: liveHelper.id, name: liveHelper.name } },
    { senderType: "user", senderId: surface.owner.id, messageType: "chat", delegatedByAgentId: goneHelper.id, delegatedBy: { name: goneHelper.name } },
    { senderType: "user", senderId: surface.owner.id, messageType: "chat", delegatedBy: { name: "no-id-helper" } },
    { senderType: "user", senderId: surface.owner.id, messageType: "chat", delegatedBy: null },
  ]);
  assert.deepEqual(stepped.map((row) => row.delegatedBy), [
    { id: goneHelper.id, name: goneHelper.name, no_current_handle: true },
    { id: liveHelper.id, name: liveHelper.name },
    { name: goneHelper.name, no_current_handle: true },
    { name: "no-id-helper", no_current_handle: true },
    null,
  ]);
  assert.deepEqual(stepped.map((row) => agentDelegatedByOf(row).delegated_by ?? null), [
    { name: goneHelper.name, no_current_handle: true },
    { name: liveHelper.name },
    { name: goneHelper.name, no_current_handle: true },
    { name: "no-id-helper", no_current_handle: true },
    null,
  ]);

  // The row people's clients are served from does not carry the mark.
  const [stored] = await listMessagesByIds([byGone.id]);
  assert.equal("no_current_handle" in (stored!.delegatedBy as object), false);
  assert.equal("senderNoCurrentHandle" in stored!, false);
});

test("the marks are put on a copy, for agents only; a row the step never saw is marked by every mapper; a failed lookup marks every account", async ({ db: _db }) => {
  const surface = await seedSenders();
  const stored = await listMessagesByIds([surface.ids.livePerson, surface.ids.deletedAgent]);
  const live = stored.find((row) => row.id === surface.ids.livePerson)!;
  const gone = stored.find((row) => row.id === surface.ids.deletedAgent)!;
  const marked = await withAgentAccountMarks([live, gone]);
  assert.deepEqual(marked.map((row) => row.senderNoCurrentHandle), [undefined, true]);
  // The rows handed in (the ones people's clients are served from) are not touched, and nothing of the step is serialised.
  assert.equal("senderNoCurrentHandle" in gone, false);
  assert.equal(hasAgentAccountMarks(gone), false);
  assert.equal(hasAgentAccountMarks(marked[0]!), true);
  assert.equal(hasAgentAccountMarks({ ...marked[0]! }), true, "a copy of a marked row is still a marked row");
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(marked[0]))).sort(), Object.keys(JSON.parse(JSON.stringify(live))).sort());

  // A read path that skips the step prints no handle: each mapper marks the unread row, the live sender's too.
  assert.deepEqual(agentSenderMarkField(live, "snake"), { sender_no_current_handle: true });
  assert.deepEqual(agentSenderMarkField(live, "camel"), { senderNoCurrentHandle: true });
  assert.deepEqual(agentSenderMarkField(marked[0]!, "snake"), {});
  assert.equal(projectAgentVisibleHttpMessageResponse(live, live.content, surface.reader.id).senderNoCurrentHandle, true);
  assert.equal("senderNoCurrentHandle" in projectAgentVisibleHttpMessageResponse(marked[0]!, live.content, surface.reader.id), false);
  assert.deepEqual(agentDelegatedByOf({ delegatedBy: { id: surface.senders.liveAgent.id, name: "helper" } }), { delegated_by: { name: "helper", no_current_handle: true } });
  assert.deepEqual(getAgentVisibleTaskAssigneeName({ taskAssigneeType: "user", taskAssigneeId: surface.owner.id, taskAssigneeName: surface.owner.name }), { task_assignee_name: surface.owner.name, task_assignee_no_current_handle: true });
  assert.deepEqual(getAgentVisibleTaskAssigneeName({ taskAssigneeType: "user", taskAssigneeId: surface.owner.id, taskAssigneeName: null }), { task_assignee_name: null });

  // A system message and a message from outside Raft have no account to mark.
  assert.deepEqual(agentSenderMarkField({ messageType: "system", senderType: "user", senderId: "system" }, "snake"), {});
  assert.deepEqual(agentSenderMarkField({ messageType: "chat", senderType: "external_projection", senderId: "x" }, "snake"), {});

  // A sender of a kind the step does not know, and an id that is not an id, are marked.
  const odd = await withAgentAccountMarks([
    { senderType: "robot", senderId: surface.owner.id, messageType: "chat" },
    { senderType: "user", senderId: "not-an-id", messageType: "chat" },
    { senderType: "user", senderId: surface.owner.id, messageType: "chat", taskAssigneeType: "team", taskAssigneeId: surface.owner.id },
  ]);
  assert.deepEqual(odd.map((row) => [row.senderNoCurrentHandle, row.taskAssigneeNoCurrentHandle]), [[true, undefined], [true, undefined], [undefined, true]]);

  // A name that could not be checked is not written as a handle.
  const failing = { select: () => { throw new Error("no database"); } } as never;
  const unchecked = await withAgentAccountMarks([live, gone], failing);
  assert.deepEqual(unchecked.map((row) => row.senderNoCurrentHandle), [true, true]);
});
