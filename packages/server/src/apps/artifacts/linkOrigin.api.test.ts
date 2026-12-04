// An Artifact's original message from a link (`link`, linkOrigin.ts; README
// "Original message"), over HTTP with real user tokens: ordinary messages
// posted through core's send route (`POST /api/messages`, the pipeline that
// tells the app: services/firstPartyAppMessageLinks), then the origin as
// stored and as the web viewer answers it. The first linking message in the
// home conversation (or one of its threads) sets it; a later one, a message
// elsewhere (another channel, a DM that isn't the home), a link in code, and
// an Artifact that already has an attachment's or a share's origin change
// nothing.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { artifactLinkId, artifactWebPaths, asArtifactId, asServerId, type ArtifactId, type ArtifactViewerData, type ServerId } from "@botiverse/raft-shared";
import { getAppUrl } from "../../config/appUrl";
import { getDb } from "../../db/index";
import { accessTokenForTest } from "../../test/integration/credentials";
import { addHuman, createChannel, findOrCreateUserDM, getOrCreateThread } from "../../services/channelService";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "../../services/featureFlagService";
import { __answerFlagForTests } from "../../services/deploymentAnsweredFlags";
import { drainMessageObjectLinksForTests } from "../../services/firstPartyAppMessageLinks";
import { drainMessageReferencesForTests } from "../../services/messageReferences";
import { referencesOfSource } from "../../services/objectReferences";
import { createApiTest } from "../../test/integration/apiTest";
import type { createSeed } from "../../test/integration/seed";
import { __setArtifactR2StoreForTests, r2KeyOf, type ArtifactR2Store } from "./blobStore";
import { artifactBlobs, artifactItems, artifactReadPositions, artifactSubscriptions, artifactVersionFiles, artifactVersions } from "./schema";

const test = createApiTest();

afterEach(() => {
  __setArtifactR2StoreForTests(undefined);
});
const label = () => randomUUID().slice(0, 8);

function memoryR2(objects: Map<string, Buffer>): ArtifactR2Store {
  return {
    async put(key, bytes) { objects.set(key, bytes); },
    async delete(key) { objects.delete(key); },
    async read(blob) {
      const bytes = blob.r2Key ? objects.get(blob.r2Key) : undefined;
      return bytes ? { stream: Readable.from([bytes]), size: bytes.length } : null;
    },
    async presign() { return null; },
  };
}

/** A published Artifact (v1, current) homed in `homeChannelId`, by `authorId`, with no original message. */
async function insertArtifact(serverId: ServerId, r2: Map<string, Buffer>, homeChannelId: string, authorId: string) {
  const db = getDb();
  const id = `pt_${randomUUID()}`;
  await db.insert(artifactItems).values({
    id, serverId, urlKey: id, name: `art-${label()}`, title: `Artifact ${id.slice(3, 11)}`,
    homeKind: "conversation", homeChannelId, originalHomeChannelId: homeChannelId, createdByType: "user", createdById: authorId,
  });
  const bytes = Buffer.from(`<h1>${id}</h1>`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const blobId = `b_${randomUUID()}`;
  const [blob] = await db.insert(artifactBlobs).values({ id: blobId, serverId, sha256, sizeBytes: bytes.length, r2Key: r2KeyOf(serverId, sha256, blobId) }).returning();
  r2.set(blob!.r2Key, bytes);
  const versionId = `v_${randomUUID()}`;
  await db.insert(artifactVersions).values({
    id: versionId, itemId: id, number: 1, entry: "index.html", fileCount: 1, sizeBytes: bytes.length, publishDigest: "d",
    status: "published", publisherType: "user", publisherId: authorId, position: 1,
  });
  await db.insert(artifactVersionFiles).values({ versionId, path: "index.html", sha256, sizeBytes: bytes.length, blobId });
  const [item] = await db.update(artifactItems).set({ currentVersionId: versionId, lastPosition: 1 }).where(eq(artifactItems.id, id)).returning();
  return item!;
}

/**
 * A server (Artifacts on) with #team (private: owner, reader), #open (public:
 * owner, reader) and the owner's DM with the reader. An Artifact `page`
 * homed in #team, one `note` homed in the DM; neither has an original message.
 */
async function seedWorld(seed: ReturnType<typeof createSeed>) {
  const owner = await seed.human();
  const reader = await seed.human();
  const server = await seed.server({ owner, members: [reader] });
  const serverId = asServerId(server.id);
  __answerFlagForTests(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  const team = await createChannel(server.id, `link-team-${label()}`, undefined, "private");
  const open = await createChannel(server.id, `link-open-${label()}`);
  for (const human of [owner, reader]) {
    await addHuman(team.id, human.id);
    await addHuman(open.id, human.id);
  }
  const dm = await findOrCreateUserDM(server.id, owner.id, reader.id);
  assert.ok(dm);
  const r2 = new Map<string, Buffer>();
  __setArtifactR2StoreForTests(memoryR2(r2));
  const page = await insertArtifact(serverId, r2, team.id, owner.id);
  const note = await insertArtifact(serverId, r2, dm.id, owner.id);
  const as = async (userId: string) => ({ token: await accessTokenForTest(userId), serverId: server.id });
  return { server, owner, reader, team, open, dm, page, note, who: { owner: await as(owner.id), reader: await as(reader.id) } };
}

type Who = { token: string; serverId: string };

async function call(app: { baseUrl: string }, method: string, path: string, who: Who, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${app.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${who.token}`, "X-Server-Id": who.serverId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (res.headers.get("content-type") ?? "").includes("application/json") ? JSON.parse(text) : null };
}

/** An ordinary message through core's send route; returns once the apps were told of its links. */
async function post(app: { baseUrl: string }, who: Who, channelId: string, content: string): Promise<string> {
  const res = await call(app, "POST", "/api/messages", who, { channelId, content });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await drainMessageObjectLinksForTests();
  await drainMessageReferencesForTests();
  return res.body.id as string;
}

const linkOf = (row: { id: string }) => `${getAppUrl()}/artifacts/${artifactLinkId(row.id as ArtifactId)}`;
const storedOrigin = async (item: { id: string }) => {
  const [row] = await getDb().select({ messageId: artifactItems.originMessageId, via: artifactItems.originVia }).from(artifactItems).where(eq(artifactItems.id, item.id));
  return row!;
};
const originAs = async (app: { baseUrl: string }, item: { id: string }, who: Who) => {
  const res = await call(app, "GET", artifactWebPaths.viewer(asArtifactId(item.id)), who);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.body as ArtifactViewerData).origin;
};
const NONE = { messageId: null, via: null };

test("link: the first message in its home conversation that links it is its original message (via link); a later one never changes it", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const first = await post(app, world.who.reader, world.team.id, `Here it is: ${linkOf(world.page)}`);
  assert.deepEqual(await storedOrigin(world.page), { messageId: first, via: "link" });
  assert.deepEqual(await originAs(app, world.page, world.who.owner), { messageId: first, conversationId: world.team.id, via: "link" });

  // Another linking message in the home, by someone else, with words this time: the origin stays.
  await post(app, world.who.owner, world.team.id, `[the page](${linkOf(world.page)})`);
  assert.deepEqual(await storedOrigin(world.page), { messageId: first, via: "link" });
  // A link to its pinned version names the same Artifact: still the first.
  await post(app, world.who.owner, world.team.id, `${linkOf(world.page)}/v/1`);
  assert.deepEqual(await storedOrigin(world.page), { messageId: first, via: "link" });
});

test("link: a reply in one of its home conversation's threads counts, named by the thread's root", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const root = await post(app, world.who.owner, world.team.id, "a root without a link");
  const thread = await getOrCreateThread(root, world.owner.id, "user");
  const reply = await post(app, world.who.reader, thread.id, `${linkOf(world.page)} is ready`);
  assert.deepEqual(await storedOrigin(world.page), { messageId: reply, via: "link" });
  assert.deepEqual(await originAs(app, world.page, world.who.reader), { messageId: reply, conversationId: world.team.id, threadRootId: root, via: "link" });
});

test("link: a message in another conversation (another channel, a DM that isn't its home) never sets it, nor a link in code; a DM home takes a link posted in it", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  await post(app, world.who.owner, world.open.id, `elsewhere: ${linkOf(world.page)}`);
  await post(app, world.who.owner, world.dm.id, `in a DM: ${linkOf(world.page)}`);
  assert.deepEqual(await storedOrigin(world.page), NONE, "never from outside its home");
  await post(app, world.who.owner, world.team.id, `\`${linkOf(world.page)}\`\n\n\`\`\`\n${linkOf(world.page)}\n\`\`\``);
  assert.deepEqual(await storedOrigin(world.page), NONE, "a link in code is no link");
  assert.equal(await originAs(app, world.page, world.who.owner), null);

  // The DM is the note's home: a link posted there is its origin; #team's link to it isn't.
  await post(app, world.who.reader, world.team.id, linkOf(world.note));
  assert.deepEqual(await storedOrigin(world.note), NONE);
  const inDm = await post(app, world.who.reader, world.dm.id, linkOf(world.note));
  assert.deepEqual(await storedOrigin(world.note), { messageId: inDm, via: "link" });
});

test("link: an attachment's or a share's original message is never replaced, and a share's own message stays `share`", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  // Shared into its home: the share's message, `share` (the app's own message is not taken as a link).
  const shared = await call(app, "POST", artifactWebPaths.share(asArtifactId(world.page.id)), world.who.reader, {
    conversationId: world.team.id, threadRootId: null, note: "look", widenTo: null, clientKey: randomUUID(),
  });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  await drainMessageObjectLinksForTests();
  assert.deepEqual(await storedOrigin(world.page), { messageId: shared.body.messageId, via: "share" });
  await post(app, world.who.owner, world.team.id, linkOf(world.page));
  assert.deepEqual(await storedOrigin(world.page), { messageId: shared.body.messageId, via: "share" });

  // Saved from an attachment (its message, `attachment`): a link in its home leaves it.
  const attachmentMessage = await post(app, world.who.owner, world.dm.id, "a file");
  await getDb().update(artifactItems).set({ originMessageId: attachmentMessage, originVia: "attachment" }).where(eq(artifactItems.id, world.note.id));
  await post(app, world.who.reader, world.dm.id, linkOf(world.note));
  assert.deepEqual(await storedOrigin(world.note), { messageId: attachmentMessage, via: "attachment" });
});

test("a sent message's links are its object_references (source `message`, #proj-workspace:#336 step 2), wherever it is; a link in code, or none, none", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const targets = async (messageId: string) => (await referencesOfSource(getDb(), "message", messageId)).map((ref) => [ref.kind, ref.id, ref.detail.bare]);
  // Outside the Artifact's home too: a reference isn't an origin, and who may see it is the read's to check.
  const elsewhere = await post(app, world.who.owner, world.open.id, `both: ${linkOf(world.page)} and [the note](${linkOf(world.note)}), the page again ${linkOf(world.page)}/v/1`);
  assert.deepEqual(await targets(elsewhere), [["artifact", world.page.id, true], ["artifact", world.note.id, false]]);
  const inCode = await post(app, world.who.owner, world.team.id, `\`${linkOf(world.page)}\``);
  assert.deepEqual(await targets(inCode), []);
  const plain = await post(app, world.who.owner, world.team.id, "nothing linked");
  assert.deepEqual(await targets(plain), []);
});

test("link auto-follow (#386): linking an Artifact in chat auto-subscribes directly involved humans who can see and take part in it, leaves read positions untouched, and respects prior unfollow", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const { and } = await import("drizzle-orm");
  const { createAgent } = await import("../../services/agentService");
  const { addAgent, findOrCreateDM } = await import("../../services/channelService");
  const { AGENT_API_KEY_HMAC_SECRET_ENV, mintAgentCredential } = await import("../../services/agentCredentialService");
  const { tasks } = await import("../../db/schema");
  const { createTaskConversationsInTransaction } = await import("../../services/taskConversationService");
  vi.stubEnv(AGENT_API_KEY_HMAC_SECRET_ENV, "artifact-link-origin-tests-hmac-secret-0123456789");

  const outsider = await seed.human();
  const { addMember } = await import("../../services/serverService");
  await addMember(world.server.id, outsider.id);
  await addHuman(world.open.id, outsider.id);

  const followersOf = async (itemId: string) =>
    (await getDb().select().from(artifactSubscriptions).where(and(eq(artifactSubscriptions.itemId, itemId), eq(artifactSubscriptions.actorType, "user"))))
      .filter((row) => row.unsubscribedAt === null)
      .map((row) => row.actorId)
      .sort();

  // 1. Human posts link in #open mentioning `@reader` and `@outsider` on an Artifact with existing history (`lastPosition = 5`):
  //    `world.page` lives in private `#team`, so `owner` and `@reader` see it and auto-follow with read_positions set to `lastPosition = 5`
  //    (0 old comments/versions unread!), while `@outsider` cannot see `#team` and is NOT subscribed.
  await getDb().update(artifactItems).set({ lastPosition: 5 }).where(eq(artifactItems.id, world.page.id));
  await post(app, world.who.owner, world.open.id, `Check ${linkOf(world.page)} @${world.reader.name} @${outsider.name}`);
  assert.deepEqual(await followersOf(world.page.id), [world.owner.id, world.reader.id].sort());
  const rpRows = await getDb().select().from(artifactReadPositions).where(eq(artifactReadPositions.itemId, world.page.id));
  assert.deepEqual(
    rpRows.map((r) => [r.actorId, r.position]).sort(([a], [b]) => String(a).localeCompare(String(b))),
    [[world.owner.id, 5], [world.reader.id, 5]].sort(([a], [b]) => String(a).localeCompare(String(b))),
    "newly auto-followed link advances read position to lastPosition so old history stays read",
  );
  const dashAfterLink = await call(app, "GET", artifactWebPaths.dashboardAll({ relevant: true }), world.who.reader);
  assert.equal(dashAfterLink.status, 200);
  const linkedRow = dashAfterLink.body.rows.find((r: { card: { id: string } }) => r.card.id === world.page.id);
  assert.deepEqual(linkedRow.news, { mentions: 0, versions: 0, comments: 0 }, "zero old history unread after link auto-follow");

  // 2. Explicit unfollow sticks: posting the link again mentioning `@reader` does NOT re-subscribe `@reader`.
  const unfollowRes = await call(app, "DELETE", artifactWebPaths.subscription(asArtifactId(world.page.id)), world.who.reader);
  assert.equal(unfollowRes.status, 200);
  await post(app, world.who.owner, world.team.id, `Updated ${linkOf(world.page)} @${world.reader.name}`);
  assert.deepEqual(await followersOf(world.page.id), [world.owner.id]);

  // 3. Agent posting a link in a 1:1 DM, a thread started by a human, and a task conversation auto-follows the involved humans.
  const r2 = new Map<string, Buffer>();
  __setArtifactR2StoreForTests(memoryR2(r2));
  const serverId = asServerId(world.server.id);
  const dmArtifact = await insertArtifact(serverId, r2, world.open.id, world.owner.id);
  const threadArtifact = await insertArtifact(serverId, r2, world.open.id, world.owner.id);
  const taskArtifact = await insertArtifact(serverId, r2, world.open.id, world.owner.id);

  const agent = await createAgent(world.server.id, `lo-agent-${label()}`, { runtime: "claude", model: "sonnet" });
  await addAgent(world.open.id, agent.id);
  const agentDm = (await findOrCreateDM(world.server.id, world.reader.id, agent.id))!;
  assert.ok(agentDm);
  const { apiKey } = await mintAgentCredential({ agentId: agent.id, scopes: ["read", "send"], name: `lo-${label()}`, issuedVia: "computer", createdByUserId: null });
  const agentSend = async (target: string, content: string) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ target, content }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    await drainMessageObjectLinksForTests();
    await drainMessageReferencesForTests();
  };

  await agentSend(`dm:@${world.reader.name}`, `DM link: ${linkOf(dmArtifact)}`);
  assert.deepEqual(await followersOf(dmArtifact.id), [world.reader.id]);

  const threadRootId = await post(app, world.who.reader, world.open.id, "Thread root");
  await agentSend(`#${world.open.name}:${threadRootId.slice(0, 8)}`, `Thread link: ${linkOf(threadArtifact)}`);
  assert.deepEqual(await followersOf(threadArtifact.id), [world.reader.id]);

  const srcMsgId = await post(app, world.who.owner, world.open.id, "Please build task artifact");
  const [taskRow] = await getDb().insert(tasks).values({
    channelId: world.open.id,
    taskNumber: 1,
    title: "Build artifact",
    status: "in_progress",
    createdByType: "user",
    createdById: world.reader.id,
    sourceMessageId: srcMsgId,
    messageId: srcMsgId,
  }).returning();
  const convMap = await createTaskConversationsInTransaction(getDb(), {
    tasks: [taskRow!],
    storageChannel: world.open,
    initiatingServerId: world.server.id,
  });
  const taskConvChannelId = convMap.get(taskRow!.id)?.canonicalChannelId;
  assert.ok(taskConvChannelId);
  const taskMsgId = await post(app, world.who.owner, taskConvChannelId, `Task link: ${linkOf(taskArtifact)}`);
  assert.deepEqual(await followersOf(taskArtifact.id), [world.owner.id, world.reader.id].sort());
  assert.deepEqual(await originAs(app, taskArtifact, world.who.reader), {
    messageId: taskMsgId,
    conversationId: world.open.id,
    task: { taskId: taskRow!.id, taskNumber: 1, conversationChannelId: taskConvChannelId },
    via: "link",
  });
  const agentReadTaskRes = await fetch(`${app.baseUrl}/internal/agent-api/artifacts/${encodeURIComponent(taskArtifact.id)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  assert.equal(agentReadTaskRes.status, 200);
  const agentReadTaskBody = await agentReadTaskRes.json() as { origin?: unknown };
  assert.deepEqual(agentReadTaskBody.origin, {
    target: `#${world.open.name}:#1`,
    messageId: taskMsgId,
    via: "link",
  });

  // 4. Share route (`POST /api/artifacts/:id/share`) posts an ordinary message and auto-follows sender + `@`-mentioned recipient.
  const sharedArtifact = await insertArtifact(serverId, r2, world.open.id, world.owner.id);
  const shareRes = await call(app, "POST", artifactWebPaths.share(asArtifactId(sharedArtifact.id)), world.who.owner, {
    conversationId: world.open.id,
    threadRootId: null,
    note: `FYI @${world.reader.name}`,
    widenTo: null,
    clientKey: `share-${label()}`,
  });
  assert.equal(shareRes.status, 200, JSON.stringify(shareRes.body));
  await drainMessageObjectLinksForTests();
  await drainMessageReferencesForTests();
  assert.deepEqual(await followersOf(sharedArtifact.id), [world.owner.id, world.reader.id].sort());

  // 5. Linking another server's `public` Artifact in chat never subscribes outsiders (`takesPartIn` is false).
  const peerOwner = await seed.human();
  const peer = await seed.server({ owner: peerOwner });
  __answerFlagForTests(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  const peerPublic = await insertArtifact(asServerId(peer.id), r2, world.open.id, peerOwner.id);
  await getDb().update(artifactItems).set({ homeKind: "public", homeChannelId: null }).where(eq(artifactItems.id, peerPublic.id));
  await post(app, world.who.owner, world.open.id, `External public: ${linkOf(peerPublic)} @${world.reader.name}`);
  assert.deepEqual(await followersOf(peerPublic.id), [], "outsiders never auto-follow another server's public Artifact");
});
