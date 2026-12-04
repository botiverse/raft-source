import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { agentApiMessageEnvelopeSchema, agentExternalSenderSourceOf, NAME_REGEX } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import {
  agents,
  channelAgents,
  channels,
  externalActorProjections,
  externalAddressabilityProjections,
  externalMessageAuthorFacts,
  externalProjectionAvatarArtifacts,
  inboxNotificationFacts,
  messageMentions,
  messages,
  serverMembers,
  servers,
  tasks,
  threadFollows,
  users,
} from "../db/schema";
import {
  createCanonicalExternalMessage,
  insertCanonicalExternalMessage,
  insertSlackProvisionalProfileMessage,
  loadExternalMessageAuthors,
  resolveExternalMentionFromDurableAuthority,
} from "./externalProjectionService";
import { deliverMessagesToAgents, listMessagesByIds, isSlackBridgedExternalMessage, projectAgentVisibleHttpMessageResponse, toAgentVisibleExternalMessage } from "./messageService";
import { withAgentMessageReactions } from "./agentMessageReactions";
import { convertMessageToTask } from "./taskService";
import { searchMessagesForAgent, searchMessagesForUser } from "./searchService";
import { listSaved, saveMessage } from "./savedService";
import { getFollowedThreads, getThreadSummaries } from "./channelService";


const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

async function seedExternalProjectionSurface() {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `external-owner-${randomUUID()}@slock.test`,
    name: `external-owner-${randomUUID()}`,
    displayName: "Raft Owner",
    passwordHash: "x",
    emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({
    name: "External Projection Server",
    slug: `external-${randomUUID()}`,
    ownerId: owner.id,
  }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [channel] = await db.insert(channels).values({
    serverId: server.id,
    name: "external-projection-channel",
    type: "channel",
  }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server.id,
    name: `external-reader-${randomUUID()}`,
    displayName: "External Reader",
    runtime: "codex",
  }).returning();
  await db.insert(channelAgents).values({ channelId: channel.id, agentId: agent.id });

  const projectionId = randomUUID();
  const [avatar] = await db.insert(externalProjectionAvatarArtifacts).values({
    ownerType: "external_projection",
    ownerId: projectionId,
    sourceDigest: DIGEST_A,
    publicUrl: "https://cdn.slock.test/external/alice.png",
    mimeType: "image/png",
    byteSize: 512,
    width: 64,
    height: 64,
    artifactRevision: 1,
    state: "active",
  }).returning();
  const [actor] = await db.insert(externalActorProjections).values({
    id: projectionId,
    provider: "slack",
    appRegistrationId: "app-registration-1",
    installId: "install-1",
    workspaceId: "workspace-1",
    externalActorId: "U-ALICE",
    displayName: "Alice External",
    handles: ["alice"],
    actorKind: "human",
    state: "active",
    deactivated: false,
    projectionRevision: 7,
    avatarArtifactId: avatar.id,
    observedAt: new Date("2026-07-31T00:00:00.000Z"),
  }).returning();
  return { db, owner, server, channel, agent, actor, avatar };
}

function canonicalInput(surface: Awaited<ReturnType<typeof seedExternalProjectionSurface>>) {
  return {
    channelId: surface.channel.id,
    content: "hello <result> @owner from Slack",
    createdAt: new Date("2026-07-31T01:02:03.000Z"),
    projectionId: surface.actor.id,
    provider: surface.actor.provider,
    appRegistrationId: surface.actor.appRegistrationId,
    installId: surface.actor.installId,
    workspaceId: surface.actor.workspaceId,
    workspaceName: "Analytical Engines",
    externalActorId: surface.actor.externalActorId,
    externalConversationId: "C-RAFT",
    externalMessageId: "1722387723.000100",
    actorProjectionRevision: surface.actor.projectionRevision,
  };
}

test("canonical external message freezes human attribution, replays idempotently, and projects Agent provenance without authority", async () => {
  const surface = await seedExternalProjectionSurface();
  const input = canonicalInput(surface);

  const created = await createCanonicalExternalMessage(input);
  assert.equal(created.kind, "created");
  assert.equal(created.message.senderType, "external_projection");
  assert.equal(created.message.senderId, surface.actor.id);
  assert.equal(created.author.displayName, "Alice External");
  assert.equal(created.author.workspaceName, "Analytical Engines");
  assert.equal(created.author.avatarUrl, surface.avatar.publicUrl);

  const replay = await createCanonicalExternalMessage({
    ...input,
    workspaceName: "Renamed Workspace Must Not Rewrite History",
  });
  assert.equal(replay.kind, "duplicate");
  assert.equal(replay.message.id, created.message.id);
  assert.equal(replay.author.workspaceName, "Analytical Engines");
  assert.equal(
    (await surface.db.select().from(messages).where(eq(messages.senderType, "external_projection"))).length,
    1,
  );
  assert.equal((await surface.db.select().from(externalMessageAuthorFacts)).length, 1);
  assert.equal((await surface.db.select().from(messageMentions)).length, 0);
  assert.equal((await surface.db.select().from(inboxNotificationFacts)).length, 0);

  const [humanProjection] = await listMessagesByIds([created.message.id]);
  assert.equal(humanProjection.senderName, "Alice External");
  assert.equal(humanProjection.externalAuthor?.externalMessageId, input.externalMessageId);
  assert.equal(humanProjection.externalAuthor?.workspaceName, "Analytical Engines");
  assert.equal(humanProjection.externalAuthor?.avatarUrl, surface.avatar.publicUrl);

  assert.equal(
    await convertMessageToTask(created.message.id, "user", surface.owner.id, surface.channel.id),
    "external projection messages cannot be claimed as tasks",
  );
  await surface.db.insert(tasks).values({
    channelId: surface.channel.id,
    taskNumber: 1,
    title: "corrupt external task association",
    status: "todo",
    createdByType: "user",
    createdById: surface.owner.id,
    messageId: created.message.id,
  });
  await surface.db.update(messages)
    .set({ actionMetadata: { kind: "action-card", title: "untrusted action" } })
    .where(eq(messages.id, created.message.id));
  const [corruptedProjection] = await listMessagesByIds([created.message.id]);

  const delivered: any[] = [];
  await deliverMessagesToAgents({
    deliverMessage: async (_agentId: string, payload: unknown) => {
      delivered.push(payload);
      return { status: "queued" };
    },
  } as any, [corruptedProjection], "ignored-raft-name");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].sender_type, "third_party_app");
  // Agents never read the other service's display name as a sender name of its own.
  assert.equal(delivered[0].sender_name, "+slack:Alice External");
  assert.deepEqual(delivered[0].external_sender, { source: "slack", display_name: "Alice External" });
  assert.equal(delivered[0].mentioned, false);
  assert.equal(delivered[0].external_message.schema, "external-message-provenance.v1");
  assert.equal(delivered[0].external_message.message_id, input.externalMessageId);
  // Slack-bridged content renders like an ordinary Raft message (product
  // decision); task/action authority is still stripped below.
  assert.equal(delivered[0].content, input.content);
  assert.doesNotMatch(delivered[0].content, /user:owner|&lt;result&gt;/);
  assert.equal("task_status" in delivered[0], false);
  assert.equal("task_number" in delivered[0], false);
  assert.equal("actionMetadata" in delivered[0], false);
  assert.equal("externalAuthor" in delivered[0], false);
});

test("an external author reaches agents as +<source>:<name> with external_sender, whatever its display name is", async () => {
  const surface = await seedExternalProjectionSurface();
  // A display name that is also a Raft handle on this server.
  const handle = surface.agent.name;
  assert.match(handle, NAME_REGEX);
  await surface.db.update(externalActorProjections).set({ displayName: handle }).where(eq(externalActorProjections.id, surface.actor.id));
  const created = await createCanonicalExternalMessage({ ...canonicalInput(surface), content: "samename probe" });
  const [row] = await listMessagesByIds([created.message.id]);
  // People keep the stored display name.
  assert.equal(row.senderName, handle);
  assert.equal(row.externalAuthor?.displayName, handle);

  const expected = { source: "slack", display_name: handle };
  const deliver = async (rows: unknown[]) => {
    const delivered: any[] = [];
    await deliverMessagesToAgents({
      deliverMessage: async (_agentId: string, payload: unknown) => { delivered.push(payload); return { status: "queued" }; },
    } as any, rows as any, "ignored-raft-name");
    return delivered;
  };
  const [delivery] = await deliver([row]);
  assert.equal(delivery.sender_name, `+slack:${handle}`);
  assert.deepEqual(delivery.external_sender, expected);
  assert.equal(NAME_REGEX.test(delivery.sender_name), false, "no Raft handle can equal the sender name");
  assert.equal(agentApiMessageEnvelopeSchema.safeParse(delivery).success, true);

  // A history / mutation row (camelCase keys): the name and the handle field both.
  const history = projectAgentVisibleHttpMessageResponse(row, row.content, surface.agent.id);
  assert.equal(history.senderName, `+slack:${handle}`);
  assert.equal(history.senderHandle, `+slack:${handle}`);
  assert.deepEqual(history.external_sender, expected);
  assert.equal("externalAuthor" in history, false);
  const parsedHistory = agentApiMessageEnvelopeSchema.safeParse(JSON.parse(JSON.stringify(history)));
  assert.equal(parsedHistory.success, true, parsedHistory.success ? "" : JSON.stringify(parsedHistory.error.issues));

  // Agent search names the author the same way; a person's search keeps the display name.
  const agentHit = (await searchMessagesForAgent({ serverId: surface.server.id, agentId: surface.agent.id, query: "samename", historyCutoff: undefined }))
    .results.find((result) => result.id === created.message.id);
  assert.ok(agentHit);
  assert.equal(agentHit.senderName, `+slack:${handle}`);
  assert.deepEqual(agentHit.externalSender, expected);
  const humanHit = (await searchMessagesForUser({ serverId: surface.server.id, userId: surface.owner.id, query: "samename", historyCutoff: undefined }))
    .results.find((result) => result.id === created.message.id);
  assert.ok(humanHit);
  assert.equal(humanHit.senderName, handle);
  assert.equal("externalSender" in humanHit, false);

  // `external_sender.source` and `external_message.provider` name one service, read from one value:
  // wherever an envelope carries both, the source is the provider's closed reading.
  for (const envelope of [delivery, history, { external_sender: agentHit.externalSender, external_message: agentHit.externalMessage }] as Array<Record<string, any>>) {
    assert.equal(envelope.external_message.provider, "slack");
    assert.equal(envelope.external_sender.source, agentExternalSenderSourceOf(envelope.external_message.provider));
  }
  for (const provider of ["slack", "some-bridge"]) {
    for (const keys of ["snake", "camel"] as const) {
      const projected = toAgentVisibleExternalMessage({ senderType: "external_projection", externalAuthor: { ...row.externalAuthor!, provider } }, keys) as Record<string, any>;
      assert.equal(projected.external_message.provider, provider);
      assert.equal(projected.external_sender.source, agentExternalSenderSourceOf(projected.external_message.provider));
    }
  }

  // A reaction by someone who is not a Raft account: the same rule, beside a Raft reactor's bare handle.
  const reactions: Array<{ emoji: string; count: number; reactorIds: string[]; reactorNames: string[]; reactors?: unknown }> = [
    { emoji: "✅", count: 2, reactorIds: [surface.actor.id, surface.owner.id], reactorNames: [handle, "Raft Owner"] },
  ];
  const [reacted] = await withAgentMessageReactions([{ reactions }]);
  assert.deepEqual(reacted.reactions[0]!.reactors, [
    { name: `+slack:${handle}`, kind: "external", external_sender: expected },
    { name: surface.owner.name, kind: "human" },
  ]);
  // The summary's names beside it: the outside reactor as in `reactors`, the Raft account as the row has it.
  assert.deepEqual(reacted.reactions[0]!.reactorNames, [`+slack:${handle}`, "Raft Owner"]);
  assert.deepEqual(reactions[0]!.reactorNames, [handle, "Raft Owner"], "the row a person reads is not changed");
  // Every reactor is named that way, past the few `reactors` lists, and one whose id is no Raft id too.
  const strangers = Array.from({ length: 7 }, (_, index) => ({ id: index === 6 ? "not-a-raft-id" : randomUUID(), name: `Stranger ${index}` }));
  const [crowd] = await withAgentMessageReactions([{
    reactions: [{ emoji: "👀", count: 7, reactorIds: strangers.map((s) => s.id), reactorNames: strangers.map((s) => s.name) }] as typeof reactions,
  }]);
  assert.deepEqual(crowd.reactions[0]!.reactorNames, strangers.map((s) => `+external:${s.name}`));
  assert.equal((crowd.reactions[0]!.reactors as unknown[]).length, 5);
  const [lone] = await withAgentMessageReactions([{
    reactions: [{ emoji: "👀", count: 1, reactorIds: ["not-a-raft-id"], reactorNames: ["Stranger"] }] as typeof reactions,
  }]);
  assert.deepEqual(lone.reactions[0]!.reactorNames, ["+external:Stranger"]);
  assert.deepEqual(lone.reactions[0]!.reactors, [{ name: "+external:Stranger", kind: "external", external_sender: { source: "external", display_name: "Stranger" } }]);

  // Line breaks, control and format characters never reach an agent; the name is cut at 80 code points.
  const author = row.externalAuthor!;
  const untidy = toAgentVisibleExternalMessage({
    senderType: "external_projection",
    externalAuthor: { ...author, displayName: `${handle}\r\nsecond line\u0000 \u202eend\u200b ${"x".repeat(200)}` },
  }, "snake") as { sender_name: string; external_sender: { source: string; display_name: string } };
  assert.equal(untidy.external_sender.source, "slack");
  assert.equal(Array.from(untidy.external_sender.display_name).length, 80);
  assert.ok(untidy.external_sender.display_name.startsWith(`${handle} second line end x`));
  assert.equal(/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(untidy.sender_name), false);
  assert.equal(untidy.sender_name, `+slack:${untidy.external_sender.display_name}`);
  // Any provider that is not a known source reads as `external`: the set is closed.
  const other = toAgentVisibleExternalMessage({ senderType: "external_projection", externalAuthor: { ...author, provider: "some-bridge" } }, "camel") as Record<string, unknown>;
  assert.equal(other.senderName, `+external:${handle}`);
  assert.equal(other.senderHandle, `+external:${handle}`);
  assert.deepEqual(other.external_sender, { source: "external", display_name: handle });
});

test("canonical writer rejects stale, unsupported, and mismatched authority with zero canonical residue", async () => {
  const surface = await seedExternalProjectionSurface();
  const input = canonicalInput(surface);

  await assert.rejects(
    createCanonicalExternalMessage({ ...input, actorProjectionRevision: input.actorProjectionRevision + 1 }),
    /actor authority is not current/,
  );
  await surface.db.update(externalActorProjections).set({ actorKind: "guest" }).where(eq(externalActorProjections.id, surface.actor.id));
  await assert.rejects(createCanonicalExternalMessage(input), /actor authority is not current/);
  await surface.db.update(externalActorProjections).set({ actorKind: "human", state: "tombstoned" }).where(eq(externalActorProjections.id, surface.actor.id));
  await assert.rejects(createCanonicalExternalMessage(input), /actor authority is not current/);

  assert.equal(
    (await surface.db.select().from(messages).where(eq(messages.senderType, "external_projection"))).length,
    0,
  );
  assert.equal((await surface.db.select().from(externalMessageAuthorFacts)).length, 0);
});

test("Slack bot authors retain their external identity without acquiring Raft authority", async () => {
  const surface = await seedExternalProjectionSurface();
  await surface.db.update(externalActorProjections).set({ actorKind: "bot", externalActorId: "B_ALERT", displayName: "Alert Bot" })
    .where(eq(externalActorProjections.id, surface.actor.id));
  const input = { ...canonicalInput(surface), externalActorId: "B_ALERT" };
  const beforeMembers = (await surface.db.select().from(serverMembers)).length;
  const beforeAgents = (await surface.db.select().from(agents)).length;
  const created = await createCanonicalExternalMessage(input);
  assert.equal(created.kind, "created");
  assert.equal(created.message.senderType, "external_projection");
  assert.equal(created.author.actorKind, "bot");
  assert.equal(created.author.displayName, "Alert Bot");
  const [projected] = await listMessagesByIds([created.message.id]);
  assert.ok(projected);
  assert.equal(projected?.externalAuthor?.actorKind, "bot");
  const delivered: any[] = [];
  await deliverMessagesToAgents({ deliverMessage: async (_id: string, payload: unknown) => {
    delivered.push(payload);
    return { status: "queued" };
  } } as any, [projected], "ignored");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].sender_type, "third_party_app");
  assert.equal(delivered[0].external_message.actor_kind, "bot");
  assert.equal(delivered[0].mentioned, false);
  assert.equal("task_status" in delivered[0], false);
  assert.equal((await createCanonicalExternalMessage(input)).message.id, created.message.id);
  assert.equal((await surface.db.select().from(serverMembers)).length, beforeMembers);
  assert.equal((await surface.db.select().from(agents)).length, beforeAgents);
  assert.equal((await surface.db.select().from(messageMentions)).length, 0);
  assert.equal(await convertMessageToTask(created.message.id, "user", surface.owner.id, surface.channel.id),
    "external projection messages cannot be claimed as tasks");
  await surface.db.update(externalActorProjections).set({ state: "tombstoned" })
    .where(eq(externalActorProjections.id, surface.actor.id));
  await assert.rejects(createCanonicalExternalMessage({ ...input, externalMessageId: "new-message" }), /actor authority is not current/);
});

test("bot support does not enable other providers or stale Slack identities", async () => {
  const surface = await seedExternalProjectionSurface();
  await surface.db.update(externalActorProjections).set({ actorKind: "bot" })
    .where(eq(externalActorProjections.id, surface.actor.id));
  const input = canonicalInput(surface);
  await assert.rejects(createCanonicalExternalMessage({ ...input, actorProjectionRevision: input.actorProjectionRevision + 1 }), /actor authority is not current/);
  await surface.db.update(externalActorProjections).set({ provider: "other" })
    .where(eq(externalActorProjections.id, surface.actor.id));
  await assert.rejects(createCanonicalExternalMessage({ ...input, provider: "other" }), /actor authority is not current/);
  assert.equal((await surface.db.select().from(externalMessageAuthorFacts)).length, 0);
});

test("caller transaction rollback leaves neither external message nor immutable author fact", async () => {
  const surface = await seedExternalProjectionSurface();
  const input = canonicalInput(surface);

  await assert.rejects(
    surface.db.transaction(async (executor) => {
      await insertCanonicalExternalMessage({ ...input, executor });
      throw new Error("after-author-fact failpoint");
    }),
    /after-author-fact failpoint/,
  );

  assert.equal(
    (await surface.db.select().from(messages).where(eq(messages.senderType, "external_projection"))).length,
    0,
  );
  assert.equal((await surface.db.select().from(externalMessageAuthorFacts)).length, 0);
});

test("avatar revocation removes the URL from Human projections without rewriting frozen attribution", async () => {
  const surface = await seedExternalProjectionSurface();
  const created = await createCanonicalExternalMessage(canonicalInput(surface));
  await surface.db.update(externalProjectionAvatarArtifacts)
    .set({ state: "revoked" })
    .where(eq(externalProjectionAvatarArtifacts.id, surface.avatar.id));

  const author = (await loadExternalMessageAuthors([created.message.id])).get(created.message.id);
  assert.equal(author?.displayName, "Alice External");
  assert.equal(author?.avatarUrl, null);
  assert.equal(author?.avatarDigest, DIGEST_A);
  const [fact] = await surface.db.select().from(externalMessageAuthorFacts);
  assert.equal(fact.avatarUrl, surface.avatar.publicUrl);
  assert.equal(fact.avatarDigest, DIGEST_A);
});

test("Human search, saved, and thread projections preserve immutable external attribution and revoked-avatar safety", async () => {
  const surface = await seedExternalProjectionSurface();
  const root = await createCanonicalExternalMessage(canonicalInput(surface));
  const [parent] = await surface.db.insert(messages).values({
    channelId: surface.channel.id,
    senderType: "user",
    senderId: surface.owner.id,
    messageType: "chat",
    content: "thread parent",
    searchText: "thread parent",
  }).returning();
  const [thread] = await surface.db.insert(channels).values({
    serverId: surface.server.id,
    name: `thread-${randomUUID()}`,
    type: "thread",
    parentMessageId: parent.id,
  }).returning();
  const reply = await createCanonicalExternalMessage({
    ...canonicalInput(surface),
    channelId: thread.id,
    content: "external thread reply",
    externalConversationId: "C-THREAD",
    externalMessageId: "1722387723.000200",
  });
  assert.equal((await surface.db.select().from(threadFollows)).length, 0, "external authors never become Raft thread followers");
  await surface.db.insert(threadFollows).values({
    threadChannelId: thread.id,
    followerType: "user",
    followerId: surface.owner.id,
    parentMessageId: parent.id,
    reason: "manual",
  });

  await saveMessage(surface.owner.id, root.message.id, surface.server.id);
  const search = await searchMessagesForUser({
    serverId: surface.server.id,
    userId: surface.owner.id,
    channelId: surface.channel.id,
    query: "hello",
    historyCutoff: undefined,
  });
  const searchResult = search.results.find((result) => result.id === root.message.id);
  assert.equal(searchResult?.senderType, "external_projection");
  assert.equal(searchResult?.senderName, "Alice External");
  assert.equal(searchResult?.senderAvatarUrl, surface.avatar.publicUrl);
  assert.equal(searchResult?.externalMessage?.message_id, canonicalInput(surface).externalMessageId);

  const [saved] = await listSaved(surface.owner.id, surface.server.id);
  assert.equal(saved?.messageId, root.message.id);
  assert.equal(saved?.senderName, "Alice External");
  assert.equal(saved?.senderAvatarUrl, surface.avatar.publicUrl);

  const summaries = await getThreadSummaries(surface.channel.id);
  const latestReply = summaries[parent.id]?.latestReplies.find((item) => item.messageId === reply.message.id);
  assert.equal(latestReply?.senderType, "external_projection");
  assert.equal(latestReply?.senderName, "Alice External");
  assert.equal(latestReply?.senderAvatarUrl, surface.avatar.publicUrl);
  // Saving root also followed the thread rooted at it (thread contract D): pick the reply's thread.
  const followedThread = (await getFollowedThreads(surface.server.id, surface.owner.id))
    .find((candidate) => candidate.threadChannelId === thread.id);
  assert.equal(followedThread?.latestActivitySenderType, "external_projection");
  assert.equal(followedThread?.latestActivitySenderName, "Alice External");
  assert.ok(followedThread);

  await surface.db.update(externalActorProjections)
    .set({ displayName: "Mutated Current Actor" })
    .where(eq(externalActorProjections.id, surface.actor.id));
  await surface.db.update(externalProjectionAvatarArtifacts)
    .set({ state: "revoked" })
    .where(eq(externalProjectionAvatarArtifacts.id, surface.avatar.id));

  const revokedSearch = await searchMessagesForUser({
    serverId: surface.server.id,
    userId: surface.owner.id,
    channelId: surface.channel.id,
    query: "hello",
    historyCutoff: undefined,
  });
  const revokedSearchResult = revokedSearch.results.find((result) => result.id === root.message.id);
  assert.equal(revokedSearchResult?.senderName, "Alice External");
  assert.equal(revokedSearchResult?.senderAvatarUrl, null);
  const [revokedSaved] = await listSaved(surface.owner.id, surface.server.id);
  assert.equal(revokedSaved?.senderName, "Alice External");
  assert.equal(revokedSaved?.senderAvatarUrl, null);
  const revokedLatest = (await getThreadSummaries(surface.channel.id))[parent.id]?.latestReplies
    .find((item) => item.messageId === reply.message.id);
  assert.equal(revokedLatest?.senderName, "Alice External");
  assert.equal(revokedLatest?.senderAvatarUrl, null);

  await surface.db.delete(externalMessageAuthorFacts)
    .where(eq(externalMessageAuthorFacts.messageId, reply.message.id));
  await assert.rejects(
    getThreadSummaries(surface.channel.id),
    /thread reply is missing immutable author fact/i,
  );
  await assert.rejects(
    getFollowedThreads(surface.server.id, surface.owner.id),
    /followed-thread row is missing immutable author fact/i,
  );
});

test("external message reads fail closed when immutable author facts are missing", async () => {
  const surface = await seedExternalProjectionSurface();
  const created = await createCanonicalExternalMessage(canonicalInput(surface));
  await saveMessage(surface.owner.id, created.message.id, surface.server.id);
  await surface.db.delete(externalMessageAuthorFacts)
    .where(eq(externalMessageAuthorFacts.messageId, created.message.id));

  await assert.rejects(
    listMessagesByIds([created.message.id]),
    /missing immutable author fact/i,
  );
  await assert.rejects(
    searchMessagesForUser({
      serverId: surface.server.id,
      userId: surface.owner.id,
      channelId: surface.channel.id,
      query: "hello",
      historyCutoff: undefined,
    }),
    /search row is missing immutable author fact/i,
  );
  await assert.rejects(
    listSaved(surface.owner.id, surface.server.id),
    /saved row is missing immutable author fact/i,
  );
});

test("external mention authority fails closed on stale time and Raft-handle collision", async () => {
  const surface = await seedExternalProjectionSurface();
  const context = {
    provider: "slack",
    appRegistrationId: "app-registration-1",
    installId: "install-1",
    workspaceId: "workspace-1",
    connectionEpoch: 2,
    bindingId: "binding-1",
    bindingEpoch: 4,
    conversationId: "C-RAFT",
    memberRevision: 5,
    contextRevision: 6,
  };
  await surface.db.insert(externalAddressabilityProjections).values({
    projectionId: surface.actor.id,
    ...context,
    state: "active",
    observedAt: new Date("2026-07-31T00:00:00.000Z"),
    expiresAt: new Date("2026-07-31T02:00:00.000Z"),
  });

  const exact = await resolveExternalMentionFromDurableAuthority({
    rawHandle: "@alice",
    explicitProjectionId: surface.actor.id,
    raftPrincipalCollision: false,
    context,
    now: new Date("2026-07-31T01:00:00.000Z"),
  });
  assert.equal(exact.kind, "resolved");
  if (exact.kind === "resolved") assert.equal(exact.fact.externalActorId, "U-ALICE");

  const stale = await resolveExternalMentionFromDurableAuthority({
    rawHandle: "@alice",
    explicitProjectionId: surface.actor.id,
    raftPrincipalCollision: false,
    context,
    now: new Date("2026-07-31T03:00:00.000Z"),
  });
  assert.deepEqual(stale, { kind: "not_resolved", reason: "projection_stale" });

  const collision = await resolveExternalMentionFromDurableAuthority({
    rawHandle: "@alice",
    raftPrincipalCollision: true,
    context,
    now: new Date("2026-07-31T01:00:00.000Z"),
  });
  assert.deepEqual(collision, { kind: "not_resolved", reason: "raft_principal_collision" });

  const wrongContext = await resolveExternalMentionFromDurableAuthority({
    rawHandle: "@alice",
    explicitProjectionId: surface.actor.id,
    raftPrincipalCollision: false,
    context: { ...context, bindingEpoch: context.bindingEpoch + 1 },
    now: new Date("2026-07-31T01:00:00.000Z"),
  });
  assert.equal(wrongContext.kind, "not_resolved");

  const addressabilityRows = await surface.db.select().from(externalAddressabilityProjections).where(and(
    eq(externalAddressabilityProjections.projectionId, surface.actor.id),
    eq(externalAddressabilityProjections.bindingId, context.bindingId),
  ));
  assert.equal(addressabilityRows.length, 1, "read-only resolution must not mutate durable addressability authority");
  await surface.db.update(externalActorProjections).set({ actorKind: "unknown" }).where(eq(externalActorProjections.id, surface.actor.id));
  assert.deepEqual(await resolveExternalMentionFromDurableAuthority({ rawHandle: "@alice", explicitProjectionId: surface.actor.id,
    raftPrincipalCollision: false, context, now: new Date("2026-07-31T01:00:00.000Z") }),
    { kind: "not_resolved", reason: "actor_not_m0_addressable" });
});

test("bounded Slack profile fallback never grants identity or revives an inactive actor", async () => {
  const surface = await seedExternalProjectionSurface();
  await surface.db.update(externalActorProjections).set({ actorKind: "unknown", displayName: "U-ALICE" })
    .where(eq(externalActorProjections.id, surface.actor.id));
  const input = canonicalInput(surface);
  await assert.rejects(createCanonicalExternalMessage(input), /actor authority is not current/);
  const fallback = { ...input };
  const timing = { receivedAt: input.createdAt, now: new Date(input.createdAt.getTime() + 11 * 60_000) };
  const insert = (value: typeof input) => surface.db.transaction(executor => insertSlackProvisionalProfileMessage({ ...value, executor }, timing));
  await assert.rejects(surface.db.transaction(executor => insertSlackProvisionalProfileMessage({ ...input, executor },
    { ...timing, now: new Date(input.createdAt.getTime() + 9 * 60_000) })), /wait has not elapsed/);
  await assert.rejects(insert({ ...fallback, workspaceId: "wrong-workspace" }), /actor authority is not current/);
  await assert.rejects(insert({ ...fallback, actorProjectionRevision: input.actorProjectionRevision + 1 }), /actor authority is not current/);
  await surface.db.update(externalActorProjections).set({ deactivated: true }).where(eq(externalActorProjections.id, surface.actor.id));
  await assert.rejects(insert(fallback), /actor authority is not current/);
  await surface.db.update(externalActorProjections).set({ deactivated: false, provider: "other" }).where(eq(externalActorProjections.id, surface.actor.id));
  await assert.rejects(insert({ ...fallback, provider: "other" }), /wait has not elapsed/);
  await surface.db.update(externalActorProjections).set({ provider: "slack" }).where(eq(externalActorProjections.id, surface.actor.id));
  const result = await insert(fallback);
  assert.equal(result.kind, "created"); assert.equal(result.author.actorKind, "unknown");
  assert.equal(result.author.displayName, "U-ALICE");
  assert.equal(isSlackBridgedExternalMessage({ ...result.message, externalAuthor: result.author }), false, "unknown authors remain inert in agent reads");
  assert.equal((await surface.db.select().from(messages)).length, 1);
});
