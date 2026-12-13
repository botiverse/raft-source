import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, vi } from "vitest";
import { recordAgentCliInboxItems } from "../services/agentCliInboxItems";
import { AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { INBOX_ITEMS_LAUNCH_AT_ENV } from "../services/inboxItemsLaunch";
import { eq, sql } from "drizzle-orm";
import { insertLinkedAttachmentsWithObjects } from "../test/attachmentObjectFixture";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { featureFlags, inboxNotificationFacts, messageMentions, messages, messageMutationStates } from "../db/schema";
import { addHuman, createChannel, removeHuman } from "../services/channelService";
import { countAgentAttentionMessagesAfterSeq, getLatestAgentAttentionAnchor, getLatestMessageAnchor } from "../services/attestedSendService";
import { MESSAGE_MUTATION_WINDOW_MS } from "../config/messageMutationWindow";
import { createMessage } from "../services/messageService";
import { withLatestMessageFactsOnConversations } from "./channels";
import { headers, seedThreadFixture } from "./channels.api.fixtures";

const test = createApiTest();

afterEach(() => vi.unstubAllEnvs());

async function enableQuietInbox(agentId: string, machineId: string | null = null) {
  vi.stubEnv(INBOX_ITEMS_LAUNCH_AT_ENV, "2025-01-01T00:00:00Z");
  await getDb().insert(featureFlags).values({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server",
    salt: "test", defaultEnabled: true }).onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  await recordAgentCliInboxItems(agentId, machineId, true);
}

async function enableMutations() {
  const db = getDb();
  await db.insert(featureFlags).values({ key: "message_edit_delete_v0", randomizationUnit: "server",
    salt: "test", defaultEnabled: true }).onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
}

test("edit retries, revision conflicts, expiry and erasure through the author routes", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const row = await createMessage(f.parentChannelId, "user", f.ownerId, "initial");
  const url = app.baseUrl + "/api/messages/" + row.id;
  const call = (method: string, token: string, body?: object) => fetch(url, {
    method, headers: headers(token, f.serverId), body: body && JSON.stringify(body),
  });
  const begin = await fetch(url + "/edit", { headers: headers(f.ownerToken, f.serverId) });
  assert.equal(begin.status, 200);
  const snapshot = await begin.json();
  assert.deepEqual([snapshot.content, snapshot.bodyRevision], ["initial", "1"]);
  assert.equal((await fetch(url + "/edit", { headers: headers(f.memberBToken, f.serverId) })).status, 404);
  const a = { requestId: "a", expectedRevision: "1", content: "first" };
  const b = { requestId: "b", expectedRevision: "1", content: "second" };
  const pair = await Promise.all([a, b].map(body => call("PATCH", f.ownerToken, body)));
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 409]);
  const winner = pair[0]!.ok ? a : b;
  const first = await pair.find(r => r.ok)!.json();
  const stale = await pair.find(r => !r.ok)!.json();
  assert.deepEqual([stale.code, stale.bodyRevision, stale.content], ["message_revision_conflict", "2", winner.content]);
  assert.equal((await call("PATCH", f.memberBToken, a)).status, 404);
  assert.equal((await call("PATCH", f.ownerToken, { ...winner, content: "different" })).status, 409);
  const [preview] = await withLatestMessageFactsOnConversations([{
    kind: "channel", channelId: f.parentChannelId, channelName: "parent", channelType: "channel",
    lastMessageId: row.id, lastMessagePreview: "initial", latestActivitySeq: String(row.seq),
    lastMessageAt: row.createdAt.toISOString(), lastMessageSenderType: "user", lastMessageSenderId: f.ownerId,
    lastMessageSenderName: null, firstUnreadMessageId: null, firstMentionMessageId: null, unreadCount: 0, hasMention: false,
  }], { serverId: f.serverId, userId: f.ownerId });
  assert.ok(preview?.kind === "channel");
  assert.deepEqual([preview.lastMessagePreview, preview.lastMessageBodyRevision], [winner.content, stale.bodyRevision]);
  const before = await getDb().execute(sql`SELECT revision,content FROM message_revisions WHERE message_id=${row.id}::uuid`);
  assert.equal(before.rows.length, 1);
  assert.equal(before.rows[0]!.content, "initial");
  await getDb().update(messages).set({ createdAt: new Date(Date.now() - 121_000) }).where(eq(messages.id,row.id));
  const replay = await call("PATCH", f.ownerToken, winner);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), first);
  const expired = await call("PATCH", f.ownerToken, { ...a, requestId: randomUUID(), expectedRevision: "2" });
  for (const response of [expired, await fetch(url + "/edit", { headers: headers(f.ownerToken, f.serverId) }), await call("DELETE", f.ownerToken)]) {
    assert.equal(response.status, 409);
    const error = await response.json();
    assert.deepEqual([error.code, error.mutationWindowMs], ["message_mutation_window_expired", MESSAGE_MUTATION_WINDOW_MS]);
  }
  const invisible = await call("PATCH", f.memberBToken, a);
  assert.equal(invisible.status, 404);
  assert.equal("mutationWindowMs" in await invisible.json(), false);
  await getDb().update(messages).set({ createdAt: new Date(Date.now() - 119_000) }).where(eq(messages.id,row.id));
  const [del, edit] = await Promise.all([call("DELETE", f.ownerToken),
    call("PATCH", f.ownerToken, { ...a, content: "racing edit", requestId: randomUUID(), expectedRevision: "2" })]);
  assert.equal(del.status, 200);
  assert.ok([200, 409].includes(edit.status));
  assert.equal((await getDb().execute(sql`SELECT 1 FROM message_revisions WHERE message_id=${row.id}::uuid`)).rows.length, 0);
  assert.equal((await (await call("PATCH", f.ownerToken, winner)).json()).code, "message_deleted");
});

test("RFC 077 owner can retract after leaving a private channel", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const room = await createChannel(f.serverId, "delegated-private-" + randomUUID(), undefined, "private");
  await addHuman(room.id, f.ownerId);
  await addHuman(room.id, f.memberBId);
  const row = await createMessage(room.id, "user", f.ownerId, "delegated", "chat", undefined, { delegatedByAgentId: f.agentAId });
  await removeHuman(room.id, f.ownerId, { self: true });
  const db = getDb();
  await db.insert(messageMentions).values({ messageId: row.id, messageSeq: row.seq, serverId: f.serverId,
    channelId: room.id, targetType: "user", targetId: f.memberBId, handleAtSendTime: "member" });
  await db.insert(inboxNotificationFacts).values({ receiverType: "user", receiverId: f.memberBId,
    serverId: f.serverId, kind: "channel", sourceChannelId: room.id, messageId: row.id,
    messageSeq: row.seq, activityAt: row.createdAt }).onConflictDoNothing();
  const retract = () => fetch(app.baseUrl + "/api/servers/" + f.serverId + "/assistant/delegated/" + row.id,
    { method: "DELETE", headers: headers(f.ownerToken, f.serverId) });
  const results = await Promise.all([retract(), retract()]);
  for (const response of results) assert.equal(response.status, 200);
  const [first, retry] = await Promise.all(results.map(response => response.json()));
  assert.equal(first.deletedBy, "owner");
  assert.ok(first.deletedAt);
  assert.equal(retry.deletedAt, first.deletedAt);
  assert.deepEqual(await db.select().from(messageMentions).where(eq(messageMentions.messageId, row.id)), []);
  assert.deepEqual(await db.select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, row.id)), []);
  const [stored] = await db.select().from(messages).where(eq(messages.id, row.id));
  assert.equal(stored!.countsUnread, false);
});

test("deleted messages are excluded from send freshness and surviving agent inbox facts", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const db = getDb();
  const channelId = f.parentChannelId;
  const live = await createMessage(channelId, "user", f.ownerId, "live");
  const deleted = await createMessage(channelId, "user", f.ownerId, "to delete");
  for (const row of [live, deleted]) {
    await db.insert(inboxNotificationFacts).values({ receiverType: "agent", receiverId: f.agentAId,
      serverId: f.serverId, kind: "channel", sourceChannelId: channelId, messageId: row.id,
      messageSeq: row.seq, activityAt: row.createdAt }).onConflictDoNothing();
  }
  assert.equal((await getLatestMessageAnchor(channelId)).messageId, deleted.id);
  assert.equal((await getLatestAgentAttentionAnchor(f.agentAId, channelId)).messageId, deleted.id);
  await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, deleted.id));
  assert.equal((await getLatestMessageAnchor(channelId)).messageId, live.id);
  assert.equal((await getLatestAgentAttentionAnchor(f.agentAId, channelId)).messageId, live.id);
  assert.equal(await countAgentAttentionMessagesAfterSeq(f.agentAId, channelId, live.seq), 0);
});

test("encrypted edit admission precedes history writes and delete erases both representations", async ({ app, db }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const row = await createMessage(f.parentChannelId, "user", f.ownerId, "old body");
  const url = app.baseUrl + "/api/messages/" + row.id;
  const auth = headers(f.ownerToken, f.serverId);
  const patch = (content: string, expectedRevision: string) => fetch(url, {
    method: "PATCH", headers: auth, body: JSON.stringify({ content, expectedRevision, requestId: randomUUID() }),
  });
  assert.equal((await patch("current body", "1")).status, 200);
  // Model the optional envelope columns on this case's private database.
  await db.execute(sql`ALTER TABLE messages ADD COLUMN IF NOT EXISTS body_ciphertext bytea`);
  await db.execute(sql`ALTER TABLE messages ADD COLUMN IF NOT EXISTS body_revision bigint NOT NULL DEFAULT 1`);
  await db.execute(sql`UPDATE messages SET body_ciphertext=decode('0102','hex') WHERE id=${row.id}::uuid`);
  const denied = await patch("must never be archived", "2");
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, "edit_unavailable");
  const history = () => db.execute(sql`SELECT content FROM message_revisions WHERE message_id=${row.id}::uuid`);
  assert.deepEqual((await history()).rows, [{ content: "old body" }]);
  assert.equal((await fetch(url, { method: "DELETE", headers: auth })).status, 200);
  assert.deepEqual((await history()).rows, []);
  const body = await db.execute(sql`SELECT content, search_text, body_ciphertext FROM messages WHERE id=${row.id}::uuid`);
  assert.deepEqual(body.rows, [{ content: "This message was deleted by its author.", search_text: "", body_ciphertext: null }]);
});

test("one eligible reader gets one queued change across a retry, an edit and a deletion", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const { markAgentLegacyRead } = await import("../services/channelService");
  const { thirdPartyAgentEvents } = await import("../db/schema");
  await enableQuietInbox(f.agentAId);
  const row = await createMessage(f.parentChannelId, "user", f.ownerId, "original-private-text");
  await markAgentLegacyRead(f.agentAId, f.parentChannelId, row.seq);
  const url = app.baseUrl + "/api/messages/" + row.id;
  const call = (method: string, body?: object) => fetch(url, {
    method, headers: headers(f.ownerToken, f.serverId), body: body && JSON.stringify(body),
  });
  const queued = () => getDb().select().from(thirdPartyAgentEvents)
    .where(eq(thirdPartyAgentEvents.objectRef, `msg/${row.id}`));
  const first = { requestId: "first", expectedRevision: "1", content: "revision-two-private-text" };
  const changed = await call("PATCH", first);
  assert.equal(changed.status, 200);
  assert.deepEqual((await changed.json()).readBefore, { agents: 1 });
  const [notice] = await queued();
  assert.equal(notice?.agentId, f.agentAId);
  assert.match(notice!.summary, /edited msg=/);
  assert.doesNotMatch(JSON.stringify(notice), /original-private-text|revision-two-private-text/);
  assert.equal((await call("PATCH", first)).status, 200);
  assert.deepEqual((await queued()).map(event => event.id), [notice!.id]);
  const next = await call("PATCH", { requestId: "again", expectedRevision: "2", content: "third-private-text" });
  assert.equal(next.status, 200);
  assert.equal((await queued()).length, 1);
  assert.equal((await call("DELETE")).status, 200);
  const deletion = await queued();
  assert.equal(deletion.length, 1);
  assert.match(deletion[0]!.summary, /deleted msg=/);
  assert.doesNotMatch(JSON.stringify(deletion), /original-private-text|revision-two-private-text|third-private-text/);
  assert.equal((await call("DELETE")).status, 200);
  assert.deepEqual((await queued()).map(event => event.id), [deletion[0]!.id]);
});

test("an active reader receives the edit in its turn, an idle reader wakes only for a linked action, and a deletion wakes it again", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const { agents, thirdPartyAgentEvents } = await import("../db/schema");
  const { markAgentLegacyRead } = await import("../services/channelService");
  const db = getDb();
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "old-body-marker");
  const { getOrCreateThread } = await import("../services/channelService");
  const thread = await getOrCreateThread(source.id, f.agentAId, "agent");
  const reply = await createMessage(thread.id, "agent", f.agentAId, "reply to source");
  for (const id of [f.agentAId, f.agentBId]) {
    await markAgentLegacyRead(id, f.parentChannelId, source.seq);
    await db.update(agents).set({ status: "active" }).where(eq(agents.id, id));
  }
  const runtime = app.app.get("agentOrchestrator");
  runtime.readLiveActivities = async () => new Map([[f.agentBId, "busy"], [f.agentAId, "idle"]]);
  const pushed: string[] = [];
  const related: (string | undefined)[] = [];
  const { renderPushedMessages } = await import("../services/agentFacingContent");
  runtime.deliverMessage = async (agentId: string, message: import("@botiverse/raft-shared").AgentMessage) => {
    pushed.push(agentId);
    const [frame] = await renderPushedMessages([message], agentId, f.serverId);
    related.push(frame?.third_party_event?.related_target);
    return { status: "queued", reason: "direct_dispatch" };
  };
  const url = app.baseUrl + "/api/messages/" + source.id;
  const edit = (revision: number) => fetch(url, {
    method: "PATCH", headers: headers(f.ownerToken, f.serverId),
    body: JSON.stringify({ requestId: String(revision), expectedRevision: String(revision), content: "revision-" + revision }),
  });
  assert.equal((await edit(1)).status, 200);
  assert.deepEqual([...pushed].sort(), [f.agentAId, f.agentBId].sort());
  assert.deepEqual(related, ["#parent-room", "#parent-room"], "a holding Worker can route either push without app inbox listing");
  runtime.readLiveActivities = async () => new Map([[f.agentBId, "idle"], [f.agentAId, "idle"]]);
  assert.equal((await edit(2)).status, 200);
  assert.equal(pushed.length, 2, "a second edit replaces the unread notice without another wake");
  const { rebuildPendingThirdPartyAgentEventMessages } = await import("../services/oauthService");
  assert.deepEqual(await rebuildPendingThirdPartyAgentEventMessages({ agentId: f.agentAId }), [], "wake hints cannot claim the quiet replacement");
  const pulled = await rebuildPendingThirdPartyAgentEventMessages({ agentId: f.agentAId, includeLegacyPullNotices: true });
  assert.equal(pulled.length, 1, "the reader who acted can still retrieve its replacement on an explicit old-CLI pull");
  assert.equal((await fetch(url, { method: "DELETE", headers: headers(f.ownerToken, f.serverId) })).status, 200);
  assert.ok(pushed.slice(2).includes(f.agentAId), "the deletion wakes the reader who acted");
  const events = await db.select().from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.objectRef, `msg/${source.id}`));
  assert.equal(events.length, 1, "the idle reader who did nothing and lacks an app inbox is neither counted nor told");
  assert.match(events.find(event => event.agentId === f.agentAId)!.summary, /your reply/);
  assert.ok(events[0]!.summary.includes(`#parent-room:${source.id.slice(0, 8)}`));
  assert.ok(events[0]!.summary.includes(reply.id.slice(0, 8)));
  assert.doesNotMatch(JSON.stringify(events), /old-body-marker|reply to source|revision-[12]/);
});

test("expired message change notices cannot be claimed, replayed from a buffer, retried or reread", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const { markAgentLegacyRead } = await import("../services/channelService");
  const { thirdPartyAgentEvents } = await import("../db/schema");
  const { MESSAGE_CHANGE_NOTICE_TTL_MS } = await import("../services/messageChangeNotices");
  const { buildSystemAppAgentMessage } = await import("../services/systemAppAgentEvents");
  const { partitionDeliverableSystemAppEventMessages } = await import("../services/systemAppDeliveryGuards");
  const { claimQueuedThirdPartyAgentEventForDelivery, rebuildPendingThirdPartyAgentEventMessages, readThirdPartyAgentEventForAgent } = await import("../services/oauthService");
  await enableQuietInbox(f.agentAId);
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "expired source text");
  await markAgentLegacyRead(f.agentAId, f.parentChannelId, source.seq);
  const res = await fetch(app.baseUrl + "/api/messages/" + source.id, { method: "DELETE", headers: headers(f.ownerToken, f.serverId) });
  assert.equal(res.status, 200);
  const db = getDb();
  const [event] = await db.select().from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.objectRef, `msg/${source.id}`));
  assert.equal(event!.expiresAt.getTime() - event!.createdAt.getTime(), MESSAGE_CHANGE_NOTICE_TTL_MS);
  const buffered = buildSystemAppAgentMessage(event!);
  await db.update(thirdPartyAgentEvents).set({ expiresAt: new Date(0), wakeCoalescedAt: null }).where(eq(thirdPartyAgentEvents.id, event!.id));
  assert.equal(await claimQueuedThirdPartyAgentEventForDelivery(event!.id), null);
  assert.deepEqual((await partitionDeliverableSystemAppEventMessages([buffered], f.agentAId)).deliverable, []);
  assert.deepEqual(await rebuildPendingThirdPartyAgentEventMessages({ agentId: f.agentAId }), []);
  assert.equal((await readThirdPartyAgentEventForAgent({ agentId: f.agentAId, ref: event!.id })).kind, "expired");
});

test("a Worker delivery receipt qualifies before a cursor moves; rolling back supersession preserves the prior notice", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const { agentWorkerEvents, thirdPartyAgentEvents } = await import("../db/schema");
  const { queueMessageChangeNotices } = await import("../services/messageChangeNotices");
  const db = getDb();
  await enableQuietInbox(f.agentAId);
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "first");
  const input = {
    serverId: f.serverId, localChannelId: f.parentChannelId, storageChannelId: f.parentChannelId,
    messageId: source.id, seq: source.seq, actor: { type: "user" as const, id: f.ownerId },
    createdAt: source.createdAt, changedAt: new Date(),
  };
  await db.insert(agentWorkerEvents).values({
    serverId: f.serverId, agentId: f.agentAId, launchId: "worker-w1-" + randomUUID(), worker: "w1", seq: 1,
    channelId: f.parentChannelId, kind: "delivered",
    data: { messageId: source.id, sender: "human", via: "queued" }, occurredAt: new Date(),
  });
  const first = await db.transaction(tx => queueMessageChangeNotices(tx, { ...input, change: "edited" }));
  assert.deepEqual(first.map(event => event.agentId), [f.agentAId]);
  await assert.rejects(db.transaction(async tx => {
    await queueMessageChangeNotices(tx, { ...input, change: "deleted" });
    throw new Error("simulate mutation rollback");
  }), /simulate mutation rollback/);
  const stored = await db.select().from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.objectRef, `msg/${source.id}`));
  assert.deepEqual(stored.map(event => event.id), [first[0]!.id]);
});

test("Joint notices use the local face for the receipt, delivery guard and holding Worker's related conversation", async ({ db, seed }) => {
  await enableMutations();
  const { connected } = await import("../test/jointHumanMembershipScenarios");
  const x = await connected({ db, seed });
  const { createAgent } = await import("../services/agentService");
  const { channelAgents, agentChannelReadCursors } = await import("../db/schema");
  const { queueMessageChangeNotices } = await import("../services/messageChangeNotices");
  const hostAgent = await createAgent(x.a.id, "host-reader", { runtime: "codex" });
  const localAgent = await createAgent(x.b.id, "local-reader", { runtime: "codex" });
  await enableQuietInbox(localAgent.id);
  const source = await createMessage(x.joint.jointChannel.canonicalChannelId, "user", x.peer.id, "joint source");
  await db.insert(channelAgents).values({ channelId: x.target.id, agentId: localAgent.id });
  // Even a stale read cursor under the local face is no local authority for
  // a reader whose server is the host.
  await db.insert(agentChannelReadCursors).values([hostAgent, localAgent].map(agent => ({
    agentId: agent.id, channelId: x.target.id, lastReadSeq: source.seq,
  })));
  const notices = await db.transaction(tx => queueMessageChangeNotices(tx, {
    serverId: x.b.id, localChannelId: x.target.id, storageChannelId: source.channelId,
    messageId: source.id, seq: source.seq, createdAt: source.createdAt, actor: { type: "user", id: x.peer.id },
    changedAt: new Date(), change: "edited",
  }));
  assert.deepEqual(notices.map(e => [e.agentId, e.serverId, e.relatedChannelId]), [[localAgent.id, x.b.id, x.target.id]]);
  assert.equal((notices[0]!.payload.app_event as { channelId: string }).channelId, x.target.id);
  // #wg-ax:#81 step 3: the event keeps what its summary was written from, and its message is built with the marks of that text,
  // recomputed from the stored row. What only the Server reads is not sent.
  const { buildSystemAppAgentMessage } = await import("../services/systemAppAgentEvents");
  const stored = notices[0]!.payload.app_event as { summaryFields?: { target: string; at: string; author: string | null; actedOn: unknown[] } };
  assert.equal(typeof stored.summaryFields?.target, "string");
  assert.deepEqual(stored.summaryFields?.actedOn, []);
  const message = buildSystemAppAgentMessage(notices[0]!);
  assert.ok(Array.isArray(message.system_parts) && message.system_parts.length > 0);
  assert.equal(message.system_parts.map(part => part.text).join(""), `System notification: ${notices[0]!.summary}`);
  assert.equal(message.system_parts.slice(1).every(part => part.kind === "raft" && part.line === true), true);
  assert.equal(JSON.stringify(message).includes("summaryFields"), false);
});

test("deleting before model read notifies a daemon-received agent through its inbox; an idle old CLI costs no row or wake", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const { mentionDeliveryOccurrences, thirdPartyAgentEvents } = await import("../db/schema");
  const { mintAgentCredential } = await import("../services/agentCredentialService");
  const { getAgentLegacyReadCursor } = await import("../services/channelService");
  await enableQuietInbox(f.agentAId);
  await recordAgentCliInboxItems(f.agentBId, null, false);
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "old body only the daemon received");
  const db = getDb();
  for (const id of [f.agentAId, f.agentBId]) {
    const [mention] = await db.insert(messageMentions).values({ messageId: source.id, messageSeq: source.seq,
      serverId: f.serverId, channelId: f.parentChannelId, targetType: "agent", targetId: id, handleAtSendTime: "reader" }).returning();
    await db.insert(mentionDeliveryOccurrences).values({ occurrenceId: mention!.id, agentId: id, serverId: f.serverId,
      messageId: source.id, state: "daemon_received", daemonReceivedAt: new Date() });
    assert.ok(await getAgentLegacyReadCursor(id, f.parentChannelId) < source.seq);
  }
  const pushes: string[] = [];
  app.app.get("agentOrchestrator").deliverMessage = async (id: string) => { pushes.push(id); };
  const redis = await import("../redis");
  const unavailable = vi.spyOn(redis, "getBoundedRedis").mockImplementation(() => { throw new Error("Redis unavailable"); });
  const mutation = await fetch(app.baseUrl + "/api/messages/" + source.id, { method: "DELETE", headers: headers(f.ownerToken, f.serverId) }).finally(() => unavailable.mockRestore());
  assert.equal(mutation.status, 200);
  assert.deepEqual((await mutation.json()).readBefore, { agents: 1 });
  const queued = await db.select().from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.objectRef, `msg/${source.id}`));
  assert.deepEqual(queued.map(event => [event.agentId, event.delivery]), [[f.agentAId, "inbox"]]);
  assert.deepEqual(pushes, []);
  const credential = await mintAgentCredential({ agentId: f.agentAId, name: "change-reader", scopes: ["read"], issuedVia: "computer", createdByUserId: null });
  const read = await fetch(app.baseUrl + "/internal/agent-api/inbox/read", {
    method: "POST", headers: { Authorization: `Bearer ${credential.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target: `app:system.message-change-notices/msg/${source.id}` }),
  });
  assert.equal(read.status, 200, await read.clone().text());
  const page = await read.json();
  assert.match(page.entries[0].content, /deleted msg=/);
  assert.doesNotMatch(JSON.stringify(page), /old body only the daemon received/);
});

test("action references include the last three consecutive replies, assigned source task, own reminder and accessible forward", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const { tasks, reminders } = await import("../db/schema");
  const { asServerId } = await import("@botiverse/raft-shared");
  const { messageChangeActions } = await import("../services/messageChangeActions");
  const db = getDb();
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "source");
  const replies: string[] = [];
  for (let i = 0; i < 4; i++) replies.push((await createMessage(f.parentChannelId, "agent", f.agentAId, "reply")).id);
  await createMessage(f.parentChannelId, "user", f.ownerId, "next message");
  await createMessage(f.parentChannelId, "agent", f.agentAId, "after the cutoff");
  await db.insert(tasks).values({ channelId: f.parentChannelId, taskNumber: 40, title: "task", createdByType: "user",
    createdById: f.ownerId, claimedByType: "agent", claimedById: f.agentAId, sourceMessageId: source.id });
  const [reminder] = await db.insert(reminders).values({ serverId: f.serverId, ownerAgentId: f.agentAId, msgId: source.id,
    title: "reminder", fireAt: new Date(), createdByType: "agent", createdById: f.agentAId }).returning();
  const hidden = await createChannel(f.serverId, "unreadable-destination", undefined, "private");
  const forwardIds: string[] = [];
  for (const destination of [f.parentChannelId, hidden.id]) {
    const [forward] = await db.insert(messages).values({ channelId: destination, senderType: "agent", senderId: f.agentAId,
      content: "forward", actionMetadata: { kind: "forwarded-bundle", forwardedItems: [{ sourceMessageId: source.id }] } }).returning();
    forwardIds.push(forward!.id);
  }
  const { actions, actionChannelIds } = await messageChangeActions(db, { agentId: f.agentAId, serverId: asServerId(f.serverId),
    messageId: source.id, storageChannelId: f.parentChannelId, sourceSeq: source.seq, sourceTarget: "#parent-room",
    createdAt: source.createdAt, changedAt: new Date(Date.now() + 1000) });
  assert.deepEqual(actions, [
    ...replies.slice(1).map(messageId => ({ kind: "reply", messageId, target: "#parent-room" })),
    { kind: "task", ref: "#parent-room:#40" }, { kind: "reminder", id: reminder!.id },
    { kind: "forward", messageId: forwardIds[0], target: "#parent-room" },
  ]);
  assert.deepEqual(actionChannelIds, [f.parentChannelId]);
});

test("a successful preview report reaches an unread reader on deletion, independently of other readers' receipts", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const { AgentOrchestrator } = await import("../services/agentOrchestrator");
  const { machines, agents, thirdPartyAgentEvents } = await import("../db/schema");
  const redis = await import("../redis");
  const { messagePreviewReaders } = await import("../services/messagePreviewReceipts");
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "preview only");
  const [machine] = await getDb().insert(machines).values({ serverId: f.serverId, userId: f.ownerId,
    name: "preview computer", daemonVersion: "1.51.0", apiKeyHash: randomUUID() }).returning();
  for (const id of [f.agentAId, f.agentBId]) await getDb().update(agents).set({ machineId: machine!.id }).where(eq(agents.id, id));
  await enableQuietInbox(f.agentBId, machine!.id);
  const runtime = new AgentOrchestrator();
  runtime["machineConnections"].set(machine!.id, { serverId: f.serverId, principalKind: "computer", readyCapabilitiesKnown: true,
    capabilities: new Set(), ws: { readyState: 1 } } as never);
  const key = `message-preview:${source.id}`;
  const scores = new Map<string, number>();
  const batch = {
    zremrangebyscore: () => batch,
    zadd(k: string, score: number, member: string) { assert.equal(k, key); scores.set(member, score); return batch; },
    pexpire(k: string, ttl: number) { assert.equal(k, key); assert.equal(ttl, 300_000); return batch; },
    exec: async () => [],
  };
  const client = { status: "ready", multi: () => batch,
    zrangebyscore: async (k: string, after: string) => k === key
      ? [...scores].filter(([, score]) => score > Number(after.slice(1))).map(([member]) => member) : [],
  };
  const bounded = vi.spyOn(redis, "getBoundedRedis").mockReturnValue(client as unknown as ReturnType<typeof redis.getBoundedRedis>);
  const clock = vi.spyOn(Date, "now");
  try {
    const report = (agentId: string) => runtime.handleMachineMessage(machine!.id, {
      type: "agent:inbox:previews_shown", agentId, messageIds: [source.id, source.id],
    });
    const now = new Date().getTime();
    clock.mockReturnValue(now - 300_000);
    await report(f.agentAId);
    await vi.waitFor(() => assert.ok(scores.has(f.agentAId)));
    clock.mockReturnValue(now);
    await report(f.agentBId);
    await vi.waitFor(() => assert.ok(scores.has(f.agentBId)));
    assert.deepEqual(await messagePreviewReaders(source.id), [f.agentBId]);
    const deletion = await fetch(app.baseUrl + "/api/messages/" + source.id, { method: "DELETE", headers: headers(f.ownerToken, f.serverId) });
    assert.equal(deletion.status, 200);
    assert.deepEqual((await deletion.json()).readBefore, { agents: 1 });
    const queued = await getDb().select().from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.objectRef, `msg/${source.id}`));
    assert.deepEqual(queued.map(event => [event.agentId, event.delivery]), [[f.agentBId, "inbox"]]);
  } finally {
    bounded.mockRestore();
    clock.mockRestore();
  }
});

test("late preview reports fill only the missing reader for the latest mutation", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const { AgentOrchestrator } = await import("../services/agentOrchestrator");
  const { notifyLatePreviewReader } = await import("../services/messageChangeNotices");
  const { thirdPartyAgentEvents } = await import("../db/schema");
  await enableQuietInbox(f.agentAId);
  await enableQuietInbox(f.agentBId);
  const runtime = new AgentOrchestrator();
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "original");
  const report = (agentId: string) => notifyLatePreviewReader(f.serverId, agentId, [source.id], runtime);
  const events = () => getDb().select().from(thirdPartyAgentEvents)
    .where(eq(thirdPartyAgentEvents.objectRef, `msg/${source.id}`));
  await report(f.agentAId);
  assert.equal((await events()).length, 0);
  const url = app.baseUrl + "/api/messages/" + source.id;
  const edited = await fetch(url, { method: "PATCH", headers: headers(f.ownerToken, f.serverId),
    body: JSON.stringify({ requestId: "late", expectedRevision: "1", content: "updated" }) });
  assert.equal(edited.status, 200);
  assert.deepEqual((await edited.json()).readBefore, { agents: 0 });
  await Promise.all([report(f.agentAId), report(f.agentAId)]);
  const [first] = await events();
  assert.ok(first);
  await report(f.agentBId);
  const both = await events();
  assert.equal(both.length, 2);
  assert.ok(both.some(event => event.id === first.id));
  const deleted = await fetch(url, { method: "DELETE", headers: headers(f.ownerToken, f.serverId) });
  assert.equal(deleted.status, 200);
  await report(f.agentAId);
  await report(f.agentAId);
  const after = await events();
  assert.equal(after.filter(event => event.agentId === f.agentAId).length, 1);
  assert.equal((after.find(event => event.agentId === f.agentAId)?.payload.app_event as { change?: string })?.change, "deleted");
});

test("a held preview released seven minutes after creation gets a fresh deletion notice", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const { AgentOrchestrator } = await import("../services/agentOrchestrator");
  const { notifyLatePreviewReader, MESSAGE_CHANGE_NOTICE_TTL_MS } = await import("../services/messageChangeNotices");
  const { thirdPartyAgentEvents } = await import("../db/schema");
  await enableQuietInbox(f.agentBId);
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "held preview");
  const deletion = await fetch(app.baseUrl + "/api/messages/" + source.id, {
    method: "DELETE", headers: headers(f.ownerToken, f.serverId),
  });
  assert.equal(deletion.status, 200);
  assert.deepEqual((await deletion.json()).readBefore, { agents: 0 });
  const releasedAt = source.createdAt.getTime() + 7 * 60_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(releasedAt);
  try {
    await notifyLatePreviewReader(f.serverId, f.agentBId, [source.id], new AgentOrchestrator());
    const events = await getDb().select().from(thirdPartyAgentEvents)
      .where(eq(thirdPartyAgentEvents.objectRef, `msg/${source.id}`));
    assert.deepEqual(events.map(event => [event.agentId, event.createdAt.getTime(), event.expiresAt?.getTime()]),
      [[f.agentBId, releasedAt, releasedAt + MESSAGE_CHANGE_NOTICE_TTL_MS]]);
  } finally {
    clock.mockRestore();
  }
});

test("editing and deleting a message push server-side agent:inbox:purge updates/drops to connected machines without leaking edited text to non-members", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const { AgentOrchestrator } = await import("../services/agentOrchestrator");
  const { machines, agents } = await import("../db/schema");
  const { createChannel, addAgent, addHuman } = await import("../services/channelService");
  const privateChannel = await createChannel(f.serverId, "private-edit-purge", undefined, "private");
  await addHuman(privateChannel.id, f.ownerId);
  await addAgent(privateChannel.id, f.agentAId);
  // agentB is NOT a member of privateChannel.
  const source = await createMessage(privateChannel.id, "user", f.ownerId, "initial private text");
  const [machine] = await getDb().insert(machines).values({
    serverId: f.serverId, userId: f.ownerId, name: "purge-computer", daemonVersion: "1.51.0", apiKeyHash: randomUUID(),
  }).returning();
  for (const id of [f.agentAId, f.agentBId]) {
    await getDb().update(agents).set({ machineId: machine!.id }).where(eq(agents.id, id));
  }
  const previousOrchestrator = app.app.get("agentOrchestrator");
  const runtime = new AgentOrchestrator();
  app.app.set("agentOrchestrator", runtime);
  // Plant a stale copy in agentB's volatile inbox to confirm unauthorized edit never leaks text and purges it.
  runtime.deliverToLocalInbox(f.agentBId, {
    channel_id: privateChannel.id, channel_name: "private-edit-purge", channel_type: "private",
    sender_id: f.ownerId, sender_name: "owner", sender_type: "human",
    content: "initial private text", timestamp: new Date().toISOString(), seq: source.seq, message_id: source.id,
  });
  const sent: Array<{ machineId: string; msg: Record<string, unknown> }> = [];
  const sendSpy = vi.spyOn(runtime as unknown as { sendToMachine: (machineId: string, msg: Record<string, unknown>) => Promise<boolean> }, "sendToMachine").mockImplementation(async (machineId, msg) => {
    sent.push({ machineId, msg });
    return true;
  });
  try {
    const editRes = await fetch(`${app.baseUrl}/api/messages/${source.id}`, {
      method: "PATCH",
      headers: headers(f.ownerToken, f.serverId),
      body: JSON.stringify({ content: "updated private text", expectedRevision: "1", requestId: "req-edit-purge-1" }),
    });
    assert.equal(editRes.status, 200, await editRes.clone().text());
    const editPurges = sent.filter((entry) => entry.msg.type === "agent:inbox:purge");
    const forMember = editPurges.find((entry) => entry.msg.agentId === f.agentAId);
    assert.ok(forMember, "authorized member receives edited message update");
    assert.deepEqual(forMember.msg.channelIds, []);
    assert.equal((forMember.msg.messageUpdates as Array<{ messageId: string; content: string }>)[0]?.messageId, source.id);
    assert.equal((forMember.msg.messageUpdates as Array<{ messageId: string; content: string }>)[0]?.content, "updated private text");

    const forOutsider = editPurges.find((entry) => entry.msg.agentId === f.agentBId);
    assert.ok(forOutsider, "unauthorized agent with stale copy receives content-free purge");
    assert.deepEqual(forOutsider.msg.messageIds, [source.id]);
    assert.equal(forOutsider.msg.messageUpdates, undefined, "outsider must never receive edited content");

    sent.length = 0;
    const delRes = await fetch(`${app.baseUrl}/api/messages/${source.id}`, {
      method: "DELETE",
      headers: headers(f.ownerToken, f.serverId),
    });
    assert.equal(delRes.status, 200, await delRes.clone().text());
    const deletePurges = sent.filter((entry) => entry.msg.type === "agent:inbox:purge");
    const delForMember = deletePurges.find((entry) => entry.msg.agentId === f.agentAId);
    assert.ok(delForMember, "member receives delete purge by messageIds");
    assert.deepEqual(delForMember.msg.channelIds, []);
    assert.deepEqual(delForMember.msg.messageIds, [source.id]);
    assert.equal(delForMember.msg.reason, "message_deleted");
  } finally {
    sendSpy.mockRestore();
    runtime.shutdown();
    app.app.set("agentOrchestrator", previousOrchestrator);
  }
});

test("listCandidateAgentIdsForMessageMutationSurface keyset-pages past pageSize for both channel members and #all", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const { listCandidateAgentIdsForMessageMutationSurface } = await import("../services/agentInboxMessageMutationTargets");
  const { createChannel, addAgent } = await import("../services/channelService");
  const ch = await createChannel(f.serverId, "paged-purge-chan", undefined, "private");
  await addAgent(ch.id, f.agentAId);
  await addAgent(ch.id, f.agentBId);
  const msg = await createMessage(ch.id, "user", f.ownerId, "paged msg");

  const paged = await listCandidateAgentIdsForMessageMutationSurface(
    { serverId: f.serverId, localChannelId: ch.id },
    msg.id,
    getDb(),
    1,
  );
  assert.deepEqual([...paged].sort(), [f.agentAId, f.agentBId].sort());

  const { and } = await import("drizzle-orm");
  const { channels } = await import("../db/schema");
  const [existingAll] = await getDb().select().from(channels).where(and(eq(channels.serverId, f.serverId), eq(channels.name, "all"))).limit(1);
  const allCh = existingAll ?? (await getDb().insert(channels).values({ serverId: f.serverId, name: "all", type: "channel" }).returning())[0]!;
  const allMsg = await createMessage(allCh.id, "user", f.ownerId, "paged all msg");
  const allPaged = await listCandidateAgentIdsForMessageMutationSurface(
    { serverId: f.serverId, localChannelId: allCh.id },
    allMsg.id,
    getDb(),
    1,
  );
  assert.ok(allPaged.includes(f.agentAId) && allPaged.includes(f.agentBId), "both server agents returned across #all pages");
});

test("personal hide applies to the reader across history and lookup and retries without changing the source", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const source = await createMessage(f.parentChannelId, "user", f.ownerId, "private view fixture");
  const url = app.baseUrl + "/api/messages/" + source.id;
  const hide = (token: string) => fetch(url + "/hidden", { method: "PUT", headers: headers(token, f.serverId) });
  await enableMutations();
  await getDb().update(messages).set({ createdAt: new Date(Date.now() - 180_000) }).where(eq(messages.id, source.id));
  const results = await Promise.all([hide(f.memberBToken), hide(f.memberBToken)]);
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { messageId: source.id, channelId: f.parentChannelId, hidden: true });
  }
  const page = async (token: string) => {
    const result = await fetch(app.baseUrl + "/api/messages/channel/" + f.parentChannelId, { headers: headers(token, f.serverId) });
    assert.equal(result.status, 200);
    const body = await result.json();
    return (Array.isArray(body) ? body : body.messages).some((row: { id: string }) => row.id === source.id);
  };
  assert.equal(await page(f.memberBToken), false);
  assert.equal(await page(f.ownerToken), true);
  const rows = await getDb().execute(sql`SELECT count(*)::int AS count FROM personal_message_hides WHERE message_id=${source.id}::uuid`);
  assert.equal(rows.rows[0]?.count, 1);
  const hiddenChange = await getDb().execute(sql`SELECT scope_kind, scope_id, op FROM change_log WHERE entity='message' AND entity_id=${source.id} AND op='delete'`);
  assert.deepEqual(hiddenChange.rows, [{ scope_kind: "user", scope_id: f.memberBId, op: "delete" }]);
  const privateRoom = await createChannel(f.serverId, "personal-hide-private-" + randomUUID(), undefined, "private");
  await addHuman(privateRoom.id, f.ownerId);
  const privateRow = await createMessage(privateRoom.id, "user", f.ownerId, "restricted");
  const refusal = await Promise.all([privateRow.id, randomUUID()].map(id =>
    fetch(app.baseUrl + "/api/messages/" + id + "/hidden", { method: "PUT", headers: headers(f.memberBToken, f.serverId) })));
  assert.deepEqual(refusal.map(r => r.status), [404, 404]);
  assert.deepEqual(await refusal[0]!.json(), await refusal[1]!.json());
});

test("an attachment-only thread reply shows the visible parent preview with the reply revision", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const reply = await createMessage(f.threadId, "user", f.memberBId, "");
  await insertLinkedAttachmentsWithObjects({
    channelId: f.threadId, messageId: reply.id, uploaderId: f.memberBId, uploaderType: "user",
    filename: "screen.png", mimeType: "image/png", sizeBytes: 120, storageKey: "test/screen.png",
  });
  await getDb().insert(messageMutationStates).values({ messageId: reply.id, bodyRevision: 2n });
  const item = {
    kind: "thread" as const, threadChannelId: f.threadId, parentChannelId: f.parentChannelId,
    parentChannelName: "parent-room", parentChannelType: "channel", parentMessageId: f.parentMessageId,
    parentMessagePreview: "parent message", parentMessageSenderType: "user", parentMessageSenderId: f.ownerId,
    latestActivityPreview: "parent message", latestActivityMessageId: reply.id, latestActivitySeq: String(reply.seq),
    latestActivitySenderType: "user", latestActivitySenderId: f.memberBId, latestActivitySenderName: null,
    firstUnreadMessageId: reply.id, firstMentionMessageId: null, lastActivityAt: reply.createdAt.toISOString(),
    lastReplyAt: reply.createdAt.toISOString(), replyCount: 1, unreadCount: 1, hasMention: false,
    taskNumber: null, taskStatus: null, taskClaimedByName: null,
  };
  const read = async (historyCutoff?: Date) => {
    const [row] = await withLatestMessageFactsOnConversations([item], { serverId: f.serverId, userId: f.ownerId, historyCutoff });
    assert.ok(row?.kind === "thread");
    return row;
  };
  const row = await read();
  assert.deepEqual([row.latestActivityPreview, row.latestActivityBodyRevision, row.parentMessageBodyRevision],
    ["parent message", "2", "1"]);
  assert.equal((await read(reply.createdAt)).latestActivityPreview, "");
  await getDb().execute(sql`INSERT INTO personal_message_hides VALUES (${f.ownerId}, ${f.parentMessageId})`);
  assert.equal((await read()).latestActivityPreview, "");
});

test("a personally hidden thread root keeps only its timeline position and thread entry", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const reply = await createMessage(f.threadId, "user", f.ownerId, "visible reply");
  const auth = headers(f.ownerToken, f.serverId);
  const hide = await fetch(app.baseUrl + "/api/messages/" + f.parentMessageId + "/hidden", { method: "PUT", headers: auth });
  assert.equal(hide.status, 200);
  assert.equal((await hide.json()).hiddenForMe, true);
  const response = await fetch(app.baseUrl + "/api/messages/channel/" + f.parentChannelId, { headers: auth });
  assert.equal(response.status, 200);
  const page = await response.json();
  const root = page.messages.find((row: { id: string }) => row.id === f.parentMessageId);
  assert.deepEqual(Object.keys(root).sort(), ["channelId", "content", "createdAt", "hiddenForMe", "id", "seq", "threadId"]);
  assert.equal(root.hiddenForMe, true);
  assert.equal(root.content, "");
  assert.equal(root.threadId, f.threadId);
  assert.ok(page.threadSummariesByParentMessageId[f.parentMessageId].replyCount >= 1);
  const thread = await fetch(app.baseUrl + "/api/messages/channel/" + f.threadId, { headers: auth });
  assert.ok((await thread.json()).messages.some((row: { id: string }) => row.id === reply.id));
});

test("Activity keeps the row and uses only eligible previews from its own conversation", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const channel = await createChannel(f.serverId, "hide-preview");
  await addHuman(channel.id, f.memberBId);
  const older = await createMessage(channel.id, "user", f.ownerId, "visible earlier");
  const latest = await createMessage(channel.id, "user", f.ownerId, "hidden body");
  await createMessage(f.parentChannelId, "user", f.ownerId, "different scope");
  await getDb().execute(sql`INSERT INTO personal_message_hides VALUES (${f.memberBId}, ${latest.id})`);
  const item = { kind: "channel" as const, channelType: "channel" as const, channelId: channel.id, channelName: "hide-preview",
    lastMessageId: latest.id, latestActivitySeq: String(latest.seq), firstUnreadMessageId: older.id, firstMentionMessageId: null,
    lastMessageAt: latest.createdAt.toISOString(), lastMessagePreview: latest.content, lastMessageSenderType: "user",
    lastMessageSenderId: f.ownerId, lastMessageSenderName: "Owner", unreadCount: 2, hasMention: false };
  const read = async (historyCutoff?: Date) => {
    const rows = await withLatestMessageFactsOnConversations([item], { serverId: f.serverId, userId: f.memberBId, historyCutoff });
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.ok(row.kind === "channel");
    assert.equal(row.unreadCount, 2);
    return row;
  };
  await getDb().insert(messageMutationStates).values({ messageId: older.id, bodyRevision: 9007199254740993n });
  const visible = await read();
  assert.deepEqual([visible.lastMessageId, visible.lastMessagePreview, visible.lastMessageBodyRevision],
    [older.id, older.content, "9007199254740993"]);
  assert.equal((await read(older.createdAt)).lastMessagePreview, "");
  await getDb().execute(sql`INSERT INTO personal_message_hides VALUES (${f.memberBId}, ${older.id})`);
  const empty = await read();
  assert.equal(empty.lastMessagePreview, "");
  assert.equal(empty.lastMessageBodyRevision, undefined);
  assert.equal("latestHiddenForMe" in empty && empty.latestHiddenForMe, true);
});
