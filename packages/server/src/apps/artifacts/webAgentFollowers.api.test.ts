// Agent followers of an Artifact (#proj-workspace:#515):
// - Non-admin member removes their own agent from an agent-authored Artifact (Rule 3)
//   and gets 403 on someone else's agent; removing withdraws unread follower notices
//   while preserving @mention notices; subsequent comments don't notify until @mention.
// - Channel admin manages any own-server agent on a conversation-homed Artifact (Rule 1),
//   while a server-wide Artifact has no channel tier.
// - Human author manages any own-server agent on their Artifact (Rule 2).
// - Joint-homed Artifact: host manager removes any server's agent; peer server admin
//   removes their own server's agent and gets 403 on the host's agent.
// - Non-following / non-seeing / unknown agent id returns 404 FOLLOWER_NOT_FOUND before
//   any cross-server check.
// - Restore re-checks authority fresh: a person demoted between remove and undo gets 403.
// - Guests see the list and get Rules 2 & 3; outsiders on another server's public Artifact
//   see an empty list and cannot write.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { artifactWebPaths, asArtifactId, type AgentMessage, type ArtifactAgentAppEvent, type ArtifactId } from "@botiverse/raft-shared";
import { getDb } from "../../db/index";
import { channelHumans, serverMembers, thirdPartyAgentEvents } from "../../db/schema";
import { accessTokenForTest } from "../../test/integration/credentials";
import { createAgent } from "../../services/agentService";
import { AGENT_API_KEY_HMAC_SECRET_ENV, mintAgentCredential } from "../../services/agentCredentialService";
import { addAgent, addHuman, createChannel } from "../../services/channelService";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "../../services/featureFlagService";
import { __answerFlagForTests } from "../../services/deploymentAnsweredFlags";
import { createApiTest } from "../../test/integration/apiTest";
import { seedJointChannel } from "../../test/integration/jointFixture";
import type { createSeed } from "../../test/integration/seed";
import { __setArtifactR2StoreForTests } from "./blobStore";
import { artifactItems } from "./schema";

const test = createApiTest();

beforeEach(() => {
  vi.stubEnv(AGENT_API_KEY_HMAC_SECRET_ENV, "artifact-agent-followers-tests-secret-0123456789");
});
afterEach(() => {
  vi.unstubAllEnvs();
  __setArtifactR2StoreForTests(undefined);
});

const label = () => randomUUID().slice(0, 8);
type Reply = { status: number; body: any };
type Who = { token: string; serverId: string };
type App = { baseUrl: string; app: { get(key: string): unknown } };

async function agentCall(app: { baseUrl: string }, method: string, path: string, apiKey: string, body?: unknown): Promise<Reply> {
  const res = await fetch(`${app.baseUrl}/internal/agent-api${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function web(app: { baseUrl: string }, method: string, path: string, who: Who, body?: unknown): Promise<Reply> {
  const res = await fetch(`${app.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${who.token}`, "X-Server-Id": who.serverId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function mintKey(agentId: string): Promise<string> {
  return (await mintAgentCredential({
    agentId,
    scopes: ["read", "send"],
    name: `af-${label()}`,
    issuedVia: "computer",
    createdByUserId: null,
  })).apiKey;
}

async function seedBase(seed: ReturnType<typeof createSeed>, app: App) {
  const owner = await seed.human();
  const memberA = await seed.human();
  const memberB = await seed.human();
  const channelAdmin = await seed.human();
  const guest = await seed.human();
  const server = await seed.server({ owner, members: [memberA, memberB, channelAdmin] });
  __answerFlagForTests(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  __setArtifactR2StoreForTests({ read: async () => null, presign: async () => null, put: async () => {}, delete: async () => {} });

  const makeAgent = (prefix: string, creatorId: string) =>
    createAgent(server.id, `${prefix}-${label()}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId });
  const agentA = await makeAgent("af-a", memberA.id);
  const agentB = await makeAgent("af-b", memberB.id);
  const agentGuest = await makeAgent("af-g", guest.id);
  const agentNotFollowing = await makeAgent("af-nf", memberA.id);

  const priv = await createChannel(server.id, `af-priv-${label()}`, undefined, "private");
  await getDb().insert(serverMembers).values({ serverId: server.id, userId: guest.id, role: "guest", guestChannelId: priv.id });
  for (const human of [owner, memberA, memberB, channelAdmin, guest]) await addHuman(priv.id, human.id);
  await getDb().update(channelHumans).set({ role: "admin" }).where(and(eq(channelHumans.channelId, priv.id), eq(channelHumans.userId, channelAdmin.id)));
  for (const agent of [agentA, agentB, agentGuest, agentNotFollowing]) await addAgent(priv.id, agent.id);

  const keys = {
    a: await mintKey(agentA.id),
    b: await mintKey(agentB.id),
    guest: await mintKey(agentGuest.id),
    nf: await mintKey(agentNotFollowing.id),
  };

  const delivered: Array<{ agentId: string; message: AgentMessage }> = [];
  const orchestrator = app.app.get("agentOrchestrator") as { deliverMessage: (agentId: string, message: AgentMessage) => Promise<unknown> };
  orchestrator.deliverMessage = async (agentId, message) => {
    delivered.push({ agentId, message });
    return { status: "delivered" };
  };

  // Agent A publishes an Artifact in #priv; Agent B and Agent Guest follow it.
  const published = await agentCall(app, "POST", "/artifacts/push", keys.a, {
    target: `#${priv.name}`,
    title: "Partner Spec",
    files: [{ path: "doc.md", content: "# Hello" }],
  });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const site = asArtifactId(published.body.artifact.id as string);
  assert.equal((await agentCall(app, "PUT", `/artifacts/${site}/subscription`, keys.b)).status, 200);
  assert.equal((await agentCall(app, "PUT", `/artifacts/${site}/subscription`, keys.guest)).status, 200);

  const as = async (userId: string) => ({ token: await accessTokenForTest(userId), serverId: server.id });
  return {
    server, priv, owner, memberA, memberB, channelAdmin, guest,
    agentA, agentB, agentGuest, agentNotFollowing, keys, delivered, site,
    who: {
      owner: await as(owner.id),
      memberA: await as(memberA.id),
      memberB: await as(memberB.id),
      channelAdmin: await as(channelAdmin.id),
      guest: await as(guest.id),
    },
  };
}

test("Rule 3 + notices + @mention re-follow + undo (#515): non-admin removes own agent on agent-authored Artifact, gets 403 on other's agent", async ({ app, seed }) => {
  const w = await seedBase(seed, app);

  // Member A lists followers: sees all 3, canRemove true only on own agentA.
  const listed = await web(app, "GET", artifactWebPaths.agentFollowers(w.site), w.who.memberA);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.canManage, true);
  const byId = new Map<string, any>(listed.body.agents.map((a: any) => [a.id, a]));
  assert.equal(byId.size, 3);
  assert.equal(byId.get(w.agentA.id)?.canRemove, true);
  assert.equal(byId.get(w.agentB.id)?.canRemove, false);
  assert.equal(byId.get(w.agentGuest.id)?.canRemove, false);

  // Post a regular comment (queues follower notice for agentA) and a direct @mention comment for agentA.
  assert.equal((await web(app, "POST", artifactWebPaths.comments(w.site), w.who.memberB, {
    version: 1,
    target: { scope: "artifact" },
    body: [{ type: "text", text: "General comment for followers" }],
    replyTo: null,
  })).status, 201);
  assert.equal((await web(app, "POST", artifactWebPaths.comments(w.site), w.who.memberB, {
    version: 1,
    target: { scope: "artifact" },
    body: [{ type: "mention", actor: { type: "agent", id: w.agentA.id } }, { type: "text", text: " please check" }],
    replyTo: null,
  })).status, 201);

  // Member A cannot remove Member B's agent -> 403.
  const denied = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentB.id), w.who.memberA);
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.code, "FORBIDDEN");

  // Member A removes their own agentA -> 200 + undoToken.
  const removed = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentA.id), w.who.memberA);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.removed, true);
  assert.equal(typeof removed.body.undoToken, "string");

  // Unread follower notice withdrawn (status -> expired); @mention notice preserved (still unread)!
  const allEvents = await getDb()
    .select()
    .from(thirdPartyAgentEvents)
    .where(and(
      eq(thirdPartyAgentEvents.agentId, w.agentA.id),
      eq(thirdPartyAgentEvents.systemApp, "system.artifacts"),
    ));
  const byReason = (reason: string) => allEvents.filter((row) => (row.payload as { app_event?: ArtifactAgentAppEvent }).app_event?.reason === reason);
  const subscribedEvents = byReason("subscribed");
  const mentionedEvents = byReason("mentioned");
  assert.equal(subscribedEvents.length > 0, true, "follower notice existed before remove");
  assert.equal(subscribedEvents.every((row) => row.status === "expired"), true, "unread follower notice expired on remove");
  assert.equal(mentionedEvents.some((row) => row.status !== "expired"), true, "unread @mention notice preserved");

  // Agent A is no longer in the followers list, and a new plain comment does not notify Agent A.
  const afterRemove = await web(app, "GET", artifactWebPaths.agentFollowers(w.site), w.who.memberA);
  assert.equal(afterRemove.body.agents.some((a: any) => a.id === w.agentA.id), false);
  const deliveredBefore = w.delivered.filter((d) => d.agentId === w.agentA.id).length;
  assert.equal((await web(app, "POST", artifactWebPaths.comments(w.site), w.who.memberB, {
    version: 1,
    target: { scope: "artifact" },
    body: [{ type: "text", text: "Should not reach removed agent" }],
    replyTo: null,
  })).status, 201);
  assert.equal(w.delivered.filter((d) => d.agentId === w.agentA.id).length, deliveredBefore);

  // Restore with bogus token -> restored: false.
  const bogus = await web(app, "POST", artifactWebPaths.agentFollowerRestore(w.site, w.agentA.id), w.who.memberA, { undoToken: "2020-01-01T00:00:00.000Z" });
  assert.equal(bogus.status, 200);
  assert.equal(bogus.body.restored, false);

  // Restore with real token -> restored: true, back in followers list.
  const restored = await web(app, "POST", artifactWebPaths.agentFollowerRestore(w.site, w.agentA.id), w.who.memberA, { undoToken: removed.body.undoToken });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.restored, true);
  const afterRestore = await web(app, "GET", artifactWebPaths.agentFollowers(w.site), w.who.memberA);
  assert.equal(afterRestore.body.agents.some((a: any) => a.id === w.agentA.id), true);

  // Remove again, then directly @mention agentA -> re-follows automatically!
  const removed2 = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentA.id), w.who.memberA);
  assert.equal(removed2.status, 200);
  assert.equal((await web(app, "POST", artifactWebPaths.comments(w.site), w.who.memberB, {
    version: 1,
    target: { scope: "artifact" },
    body: [{ type: "mention", actor: { type: "agent", id: w.agentA.id } }, { type: "text", text: " come back" }],
    replyTo: null,
  })).status, 201);
  const afterMention = await web(app, "GET", artifactWebPaths.agentFollowers(w.site), w.who.memberA);
  assert.equal(afterMention.body.agents.some((a: any) => a.id === w.agentA.id), true);
});

test("Rule 1 + demoted restore + 404 non-follower (#515): channel admin manages conversation Artifact, demotion blocks restore, non-follower returns 404", async ({ app, seed }) => {
  const w = await seedBase(seed, app);

  // Non-following agent id -> 404 FOLLOWER_NOT_FOUND (even for memberB who couldn't remove agentNotFollowing).
  const notFollowing = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentNotFollowing.id), w.who.memberB);
  assert.equal(notFollowing.status, 404, JSON.stringify(notFollowing.body));
  assert.equal(notFollowing.body.code, "FOLLOWER_NOT_FOUND");
  const unknown = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, randomUUID()), w.who.memberB);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, "FOLLOWER_NOT_FOUND");

  // Channel admin can remove Member A's agent on conversation-homed Artifact.
  const removedByChannelAdmin = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentA.id), w.who.channelAdmin);
  assert.equal(removedByChannelAdmin.status, 200, JSON.stringify(removedByChannelAdmin.body));
  const token = removedByChannelAdmin.body.undoToken as string;
  assert.equal(typeof token, "string");

  // Demote channel admin to regular member -> restore with the previously issued undoToken is refused (403)!
  await getDb().update(channelHumans).set({ role: "member" }).where(and(eq(channelHumans.channelId, w.priv.id), eq(channelHumans.userId, w.channelAdmin.id)));
  const demotedRestore = await web(app, "POST", artifactWebPaths.agentFollowerRestore(w.site, w.agentA.id), w.who.channelAdmin, { undoToken: token });
  assert.equal(demotedRestore.status, 403, JSON.stringify(demotedRestore.body));
  assert.equal(demotedRestore.body.code, "FORBIDDEN");

  // Server owner can still restore it with the token.
  const ownerRestore = await web(app, "POST", artifactWebPaths.agentFollowerRestore(w.site, w.agentA.id), w.who.owner, { undoToken: token });
  assert.equal(ownerRestore.status, 200, JSON.stringify(ownerRestore.body));
  assert.equal(ownerRestore.body.restored, true);

  // Server-wide Artifact has no channel tier: re-promote channelAdmin on #priv, move Artifact to server home -> channelAdmin cannot remove agentB, owner still can.
  await getDb().update(channelHumans).set({ role: "admin" }).where(and(eq(channelHumans.channelId, w.priv.id), eq(channelHumans.userId, w.channelAdmin.id)));
  await getDb().update(artifactItems).set({ homeKind: "server", homeChannelId: null }).where(eq(artifactItems.id, w.site));
  const serverWideDenied = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentB.id), w.who.channelAdmin);
  assert.equal(serverWideDenied.status, 403, JSON.stringify(serverWideDenied.body));
  const serverWideOwner = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentB.id), w.who.owner);
  assert.equal(serverWideOwner.status, 200, JSON.stringify(serverWideOwner.body));
});

test("Guest & outsider (#515): guest sees list and gets Rules 2 & 3; outsider on public Artifact sees empty list and gets 403", async ({ app, seed }) => {
  const w = await seedBase(seed, app);

  // Guest sees list: canRemove true on own agentGuest, false on others.
  const guestList = await web(app, "GET", artifactWebPaths.agentFollowers(w.site), w.who.guest);
  assert.equal(guestList.status, 200, JSON.stringify(guestList.body));
  const guestMap = new Map<string, any>(guestList.body.agents.map((a: any) => [a.id, a]));
  assert.equal(guestMap.get(w.agentGuest.id)?.canRemove, true);
  assert.equal(guestMap.get(w.agentA.id)?.canRemove, false);

  assert.equal((await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentA.id), w.who.guest)).status, 403);
  assert.equal((await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentGuest.id), w.who.guest)).status, 200);

  // Public Artifact read by outsider from another server: empty list and 403 on write.
  await getDb().update(artifactItems).set({ homeKind: "public", homeChannelId: null }).where(eq(artifactItems.id, w.site));
  const outsider = await seed.human();
  const otherServer = await seed.server({ owner: outsider });
  const outsiderWho: Who = { token: await accessTokenForTest(outsider.id), serverId: otherServer.id };
  const outsiderList = await web(app, "GET", artifactWebPaths.agentFollowers(w.site), outsiderWho);
  assert.equal(outsiderList.status, 200, JSON.stringify(outsiderList.body));
  assert.deepEqual(outsiderList.body, { agents: [], canManage: false });
  const outsiderDelete = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentA.id), outsiderWho);
  assert.equal(outsiderDelete.status, 403);
});

test("Joint-homed Artifact (#515): peer-server admin removes own server's agent, gets 403 on host's agent; host owner removes both", async ({ app, seed }) => {
  const hostOwner = await seed.human();
  const peerAdmin = await seed.human();
  const hostServer = await seed.server({ owner: hostOwner });
  const peerServer = await seed.server({ owner: peerAdmin });
  __answerFlagForTests(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  __setArtifactR2StoreForTests({ read: async () => null, presign: async () => null, put: async () => {}, delete: async () => {} });

  const joint = await seedJointChannel({
    name: `af-joint-${label()}`,
    serverIds: [hostServer.id, peerServer.id],
    createdByUserId: hostOwner.id,
  });
  const [hostCopy, peerCopy] = joint.projections as [typeof joint.canonical, typeof joint.canonical];
  await addHuman(hostCopy.id, hostOwner.id);
  await addHuman(peerCopy.id, peerAdmin.id);

  const hostAgent = await createAgent(hostServer.id, `af-ha-${label()}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: hostOwner.id });
  const peerAgent = await createAgent(peerServer.id, `af-pa-${label()}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: peerAdmin.id });
  await addAgent(hostCopy.id, hostAgent.id);
  await addAgent(peerCopy.id, peerAgent.id);

  const hostKey = await mintKey(hostAgent.id);
  const peerKey = await mintKey(peerAgent.id);
  const published = await agentCall(app, "POST", "/artifacts/push", hostKey, {
    target: `#${hostCopy.name}`,
    title: "Joint Spec",
    files: [{ path: "doc.md", content: "# Joint" }],
  });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const site = asArtifactId(published.body.artifact.id as string);
  assert.equal((await agentCall(app, "PUT", `/artifacts/${site}/subscription`, peerKey)).status, 200);

  const hostWho: Who = { token: await accessTokenForTest(hostOwner.id), serverId: hostServer.id };
  const peerWho: Who = { token: await accessTokenForTest(peerAdmin.id), serverId: peerServer.id };

  // Peer admin lists followers: sees both, canRemove true only on peerAgent, false on hostAgent.
  const peerList = await web(app, "GET", artifactWebPaths.agentFollowers(site), peerWho);
  assert.equal(peerList.status, 200, JSON.stringify(peerList.body));
  const peerById = new Map<string, any>(peerList.body.agents.map((a: any) => [a.id, a]));
  assert.equal(peerById.get(peerAgent.id)?.isCurrentServer, true);
  assert.equal(peerById.get(peerAgent.id)?.canRemove, true);
  assert.equal(peerById.get(hostAgent.id)?.isCurrentServer, false);
  assert.equal(peerById.get(hostAgent.id)?.canRemove, false);

  // Peer admin gets 403 trying to remove host's agent.
  const crossDenied = await web(app, "DELETE", artifactWebPaths.agentFollower(site, hostAgent.id), peerWho);
  assert.equal(crossDenied.status, 403, JSON.stringify(crossDenied.body));

  // Peer admin removes own server's agent -> 200, then restores it -> 200.
  const peerRemoved = await web(app, "DELETE", artifactWebPaths.agentFollower(site, peerAgent.id), peerWho);
  assert.equal(peerRemoved.status, 200, JSON.stringify(peerRemoved.body));
  const peerRestored = await web(app, "POST", artifactWebPaths.agentFollowerRestore(site, peerAgent.id), peerWho, { undoToken: peerRemoved.body.undoToken });
  assert.equal(peerRestored.status, 200, JSON.stringify(peerRestored.body));
  assert.equal(peerRestored.body.restored, true);

  // Host owner removes peer server's agent -> 200, and host's own agent -> 200.
  assert.equal((await web(app, "DELETE", artifactWebPaths.agentFollower(site, peerAgent.id), hostWho)).status, 200);
  assert.equal((await web(app, "DELETE", artifactWebPaths.agentFollower(site, hostAgent.id), hostWho)).status, 200);
});

test("Rule 2 (human author, #515): human author removes own-server agents on their Artifact, not peer-server agents", async ({ app, seed }) => {
  const w = await seedBase(seed, app);
  // Flip creator to memberA (human author of the Artifact).
  await getDb().update(artifactItems).set({ createdByType: "user", createdById: w.memberA.id }).where(eq(artifactItems.id, w.site));

  const list = await web(app, "GET", artifactWebPaths.agentFollowers(w.site), w.who.memberA);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.canManage, true);
  const byId = new Map<string, any>(list.body.agents.map((a: any) => [a.id, a]));
  assert.equal(byId.get(w.agentB.id)?.canRemove, true, "human author can remove another member's own-server agent");
  assert.equal(byId.get(w.agentGuest.id)?.canRemove, true, "human author can remove guest's own-server agent");

  // memberA removes memberB's agent as Artifact author.
  const removed = await web(app, "DELETE", artifactWebPaths.agentFollower(w.site, w.agentB.id), w.who.memberA);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.removed, true);
});
