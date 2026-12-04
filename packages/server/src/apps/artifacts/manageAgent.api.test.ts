// Moving an Artifact to the whole server (`POST /internal/agent-api/artifacts/:artifact/home`)
// and deleting it (`DELETE /internal/agent-api/artifacts/:artifact`) through
// the agent API, over HTTP with real agent credentials. Proves what the agent
// routes add to manage.ts (whose own rule manage.api.test.ts proves): the
// flag first; the Artifact the agent sees (an id or a name; anything else
// the one 404); only its author among agents (403 FORBIDDEN with the title
// and author); `public` refused to an agent (403); the home only grows (409
// HOME_NOT_WIDER, before the audience / manager rule); when moving to `server`
// keeps the exact same human audience (a public channel of the server that no
// guest can read), the author agent moves it directly without any manager;
// whenever moving to `server` widens or changes who sees it (private channel,
// DM, joint channel, orphan, or a public channel visible to a bound guest), a
// shared agent has no manager (`agentManager` recognizes `assistantOwnerUserId`
// only) and is refused with 403 `no_manager` asking an owner or admin in the
// channel to move it on the web, while a personal assistant moves only while
// its owner sees the Artifact and may move it themselves (`manager_cannot_see`,
// `manager_cannot_move`); a name taken in the server home (409 NAME_TAKEN);
// the move's audit row and its event for the followers; a delete gone from the
// agent's list and read, and the people whose Activity rows went with it told.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { ACTIVITY_CHANGED_EVENT, asServerId, RAFT_HINTS, type ActivityChangedEvent, type ServerId } from "@botiverse/raft-shared";
import { getDb } from "../../db/index";
import { agents, channels, objectEventRecipients, objectEvents, objectInboxStates } from "../../db/schema";
import { setActivityRealtimeIO } from "../../services/activityRealtime";
import { createAgent } from "../../services/agentService";
import { AGENT_API_KEY_HMAC_SECRET_ENV, mintAgentCredential } from "../../services/agentCredentialService";
import { addAgent, addHuman, createChannel, deleteChannel, findOrCreateDM } from "../../services/channelService";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "../../services/featureFlagService";
import { addMember, removeMember } from "../../services/serverService";
import { createApiTest } from "../../test/integration/apiTest";
import { seedJointChannel } from "../../test/integration/jointFixture";
import type { createSeed } from "../../test/integration/seed";
import { refusalBody } from "../../platform/refusals";
import { notVisible } from "./apiCommon";
import { deleteArtifact, widenArtifactHome } from "./manage";
import { artifactAudit, artifactItems, artifactSubscriptions, artifactVersions } from "./schema";
import { indexArtifactSearch } from "./search";
import { seedBoundGuest, seedStrayGuestChannelRow } from "../../test/guestFixture";
import { __answerFlagForTests } from "../../services/deploymentAnsweredFlags";

const test = createApiTest();

beforeEach(() => {
  vi.stubEnv(AGENT_API_KEY_HMAC_SECRET_ENV, "artifact-manage-agent-tests-hmac-secret-0123456789");
});
afterEach(() => {
  vi.unstubAllEnvs();
});
const label = () => randomUUID().slice(0, 8);

type Actor = { type: "user" | "agent"; id: string };

/** A published Artifact (one version, current) with its search row, as a publish leaves it. */
async function artifact(input: { serverId: ServerId; author: Actor; homeChannelId?: string; name?: string; title?: string }) {
  const db = getDb();
  const id = `pt_${randomUUID()}`;
  // An old name, as an Artifact from before titles has: the moves and deletes below address it so.
  const name = input.name ?? `art-${label()}`;
  await db.insert(artifactItems).values({
    id,
    serverId: input.serverId,
    urlKey: id,
    name,
    title: input.title ?? `Quarterly ${label()}`,
    homeKind: input.homeChannelId ? "conversation" : "server",
    homeChannelId: input.homeChannelId ?? null,
    createdByType: input.author.type,
    createdById: input.author.id,
  });
  const versionId = `v_${randomUUID()}`;
  await db.insert(artifactVersions).values({
    id: versionId, itemId: id, number: 1, entry: "index.html", fileCount: 1, sizeBytes: 10, publishDigest: "digest",
    status: "published", publisherType: input.author.type, publisherId: input.author.id, position: 1,
  });
  const [item] = await db.update(artifactItems).set({ currentVersionId: versionId, lastPosition: 1 }).where(eq(artifactItems.id, id)).returning();
  await indexArtifactSearch(db, item!);
  return { ...item!, name };
}

/**
 * A server (the flag on unless `enabled: false`): its owner; manager (human
 * creator of shared agents A and B, NOT a personal-assistant owner); member;
 * #pub (public, no guests) and #priv (private: member, manager, agents A and B);
 * agent Out in no private channel; an agent of another server.
 */
async function seedWorld(seed: ReturnType<typeof createSeed>, opts: { enabled?: boolean } = {}) {
  const owner = await seed.human();
  const manager = await seed.human();
  const member = await seed.human();
  const server = await seed.server({ owner, members: [manager, member] });
  const serverId = asServerId(server.id);
  const peerOwner = await seed.human();
  const peer = await seed.server({ owner: peerOwner });
  __answerFlagForTests(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, opts.enabled !== false);
  const make = (sid: string, prefix: string) => createAgent(sid, `${prefix}-${label()}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: sid === server.id ? manager.id : peerOwner.id });
  const agentA = await make(server.id, "ma-a");
  const agentB = await make(server.id, "ma-b");
  const agentOut = await make(server.id, "ma-out");
  const peerAgent = await make(peer.id, "ma-peer");
  const pub = await createChannel(server.id, `ma-pub-${label()}`);
  const priv = await createChannel(server.id, `ma-priv-${label()}`, undefined, "private");
  for (const human of [member, manager]) {
    await addHuman(pub.id, human.id);
    await addHuman(priv.id, human.id);
  }
  for (const agent of [agentA, agentB]) {
    await addAgent(pub.id, agent.id);
    await addAgent(priv.id, agent.id);
  }
  const key = async (agentId: string) => (await mintAgentCredential({ agentId, scopes: ["read", "send"], name: `ma-${label()}`, issuedVia: "computer", createdByUserId: null })).apiKey;
  const byA: Actor = { type: "agent", id: agentA.id };
  return {
    server, serverId, owner, manager, member, agentA, agentB, pub, priv, byA, key, peer, peerOwner, peerAgent,
    keys: { a: await key(agentA.id), b: await key(agentB.id), out: await key(agentOut.id), peer: await key(peerAgent.id) },
    /** A fresh Artifact of the server, by agent A unless `author`; in #priv unless `serverHome` or `homeChannelId`. */
    make: (input: { author?: Actor; serverHome?: boolean; homeChannelId?: string; name?: string; title?: string } = {}) =>
      artifact({ serverId, author: input.author ?? byA, homeChannelId: input.serverHome ? undefined : input.homeChannelId ?? priv.id, name: input.name, title: input.title }),
  };
}

type Reply = { status: number; body: any };

async function call(app: { baseUrl: string }, method: string, path: string, apiKey: string, body?: unknown): Promise<Reply> {
  const res = await fetch(`${app.baseUrl}/internal/agent-api${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const move = (app: { baseUrl: string }, apiKey: string, ref: string, to: unknown) => call(app, "POST", `/artifacts/${encodeURIComponent(ref)}/home`, apiKey, { to });
const remove = (app: { baseUrl: string }, apiKey: string, ref: string) => call(app, "DELETE", `/artifacts/${encodeURIComponent(ref)}`, apiKey);
const rowOf = async (item: { id: string }) => (await getDb().select().from(artifactItems).where(eq(artifactItems.id, item.id)))[0]!;
const auditOf = (item: { id: string }) => getDb().select().from(artifactAudit).where(eq(artifactAudit.itemId, item.id)).orderBy(artifactAudit.id);
const eventsOf = (item: { id: string }) => getDb().select().from(objectEvents).where(eq(objectEvents.objectId, item.id)).orderBy(objectEvents.seq);
const NOT_VISIBLE = notVisible().body;
/** A refused move or delete as the agent API answers it (manage.ts agentRefusal): the envelope, no step. */
const refused = (code: string, error: string, details: Record<string, unknown>) => refusalBody({ code, error, details });
const NO_MANAGER_WIDEN = "Moving this artifact to the whole server would change who can see it: ask a server owner or admin who can see it to move it on the web, or push a new artifact to a public channel.";
const NO_MANAGER_WIDEN_DM = "Moving this artifact from a direct message to the whole server would show it to everyone: push a new artifact to a channel instead, or if the person in this direct message is a server owner or admin, ask them to move it on the web.";
const MANAGER_CANNOT_SEE = "The person who manages this agent can't see the artifact where it is, and moving it would show its pages and comments to the whole server: ask a server owner or admin who can see it to make it visible to the whole server on the web.";

/** Nothing about the item changed: its home and deletion as made, no audit row, no event. */
async function untouched(item: Awaited<ReturnType<typeof artifact>>, message: string) {
  const row = await rowOf(item);
  assert.deepEqual([row.homeKind, row.homeChannelId, row.deletedAt], [item.homeKind, item.homeChannelId, null], message);
  assert.deepEqual(await auditOf(item), [], `${message}: no audit row`);
  assert.deepEqual(await eventsOf(item), [], `${message}: no event`);
}

test("move: from a public channel without guests (audience unchanged), a shared agent moves its Artifact to the whole server; audit row and moved event for followers", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const item = await world.make({ homeChannelId: world.pub.id });
  await getDb().insert(artifactSubscriptions).values([
    { itemId: item.id, actorType: "agent", actorId: world.agentA.id, reason: "published" },
    { itemId: item.id, actorType: "agent", actorId: world.agentB.id, reason: "followed" },
    { itemId: item.id, actorType: "user", actorId: world.member.id, reason: "followed" },
  ]);

  const res = await move(app, world.keys.a, item.name, "server");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.artifact.id, item.id);
  assert.deepEqual(res.body.artifact.home, { kind: "server", serverName: world.server.name }, "named by its server (#84)");
  assert.deepEqual(res.body.from, { kind: "conversation", conversation: { id: world.pub.id, type: "channel", target: `#${world.pub.name}` } });
  assert.deepEqual([(await rowOf(item)).homeKind, (await rowOf(item)).homeChannelId], ["server", null]);

  const audit = await auditOf(item);
  assert.deepEqual(audit.map((row) => [row.action, row.actorType, row.actorId, row.before, row.after]), [
    ["home_changed", "agent", world.agentA.id, { home_kind: "conversation", home_channel_id: world.pub.id }, { home_kind: "server", home_channel_id: null }],
  ]);
  const events = await eventsOf(item);
  assert.deepEqual(events.map((event) => [event.eventKind, event.homeKind, event.actorType, event.actorId, event.data]), [
    ["moved", "server", "agent", world.agentA.id, { from: "conversation", to: "server", fromChannelId: world.pub.id }],
  ]);
  const recipients = (await getDb().select().from(objectEventRecipients).where(eq(objectEventRecipients.eventId, events[0]!.id)))
    .map((row) => `${row.recipientType}:${row.recipientId}:${row.reason}`).sort();
  // Its followers, never the agent that moved it.
  assert.deepEqual(recipients, [`agent:${world.agentB.id}:following`, `user:${world.member.id}:following`].sort());

  // Stray unbound guest row or archived public channel: no guest can read it (canGuestReadChannel is false), so audience still matches server.
  const guest = await seed.human();
  await addMember(world.server.id, guest.id);
  await seedBoundGuest({ serverId: world.server.id, userId: guest.id, channelId: world.priv.id });
  await seedStrayGuestChannelRow({ channelId: world.pub.id, userId: guest.id });
  const inStrayPub = await world.make({ homeChannelId: world.pub.id });
  assert.equal((await move(app, world.keys.a, inStrayPub.id, "server")).status, 200, "stray unbound guest row grants no read access");

  const archivedPub = await createChannel(world.server.id, `ma-arch-${label()}`);
  await addAgent(archivedPub.id, world.agentA.id);
  await getDb().update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, archivedPub.id));
  const inArchived = await world.make({ homeChannelId: archivedPub.id });
  assert.equal((await move(app, world.keys.a, inArchived.id, "server")).status, 200, "archived public channel has the same non-guest server audience");
});

test("move: already server-wide 409 HOME_NOT_WIDER, public 403, another agent that sees it 403, one that can't 404, a name taken 409; nothing changes", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const title = `Plan ${label()}`;
  const serverWide = await world.make({ serverHome: true, title });
  const wide = await move(app, world.keys.a, serverWide.id, "server");
  assert.deepEqual([wide.status, wide.body], [409, refusalBody({ code: "HOME_NOT_WIDER", error: "Nothing changed: the whole server can already see this artifact.", next: RAFT_HINTS.artifactRead({ artifact: serverWide.id }), details: { title, home: "server", to: "server" } })]);
  await untouched(serverWide, "already server-wide");

  const item = await world.make({ title });
  const author = { type: "agent", name: world.agentA.name };
  const toPublic = await move(app, world.keys.a, item.id, "public");
  assert.deepEqual([toPublic.status, toPublic.body], [403, refused("FORBIDDEN", "Only a person can turn on link sharing for an artifact, since anyone with the link could then open it: ask a person who manages it to choose \"Anyone with the link\" on the web.", { title, author })]);
  const other = await move(app, world.keys.b, item.id, "server");
  assert.equal(other.status, 403, JSON.stringify(other.body));
  assert.deepEqual([other.body.code, other.body.details], ["FORBIDDEN", { title, author }]);
  for (const [who, key] of [["an agent outside #priv", world.keys.out], ["another server's agent", world.keys.peer]] as const) {
    const res = await move(app, key, item.id, "server");
    assert.deepEqual([res.status, res.body], [404, NOT_VISIBLE], who);
  }
  assert.equal((await move(app, world.keys.a, item.id, "everywhere")).status, 400, "only server or public is a move");
  await untouched(item, "refused moves");

  const plan = `plan-${label()}`;
  await world.make({ serverHome: true, name: plan, author: { type: "user", id: world.member.id } });
  const here = await world.make({ homeChannelId: world.pub.id, name: plan });
  const taken = await move(app, world.keys.a, here.id, "server");
  assert.deepEqual([taken.status, taken.body], [409, refusalBody({ code: "NAME_TAKEN", error: "Another artifact visible to the whole server already has this artifact's name, so it can't move there: ask the other one's author or a server admin whether it can be deleted, then move this one again.", next: RAFT_HINTS.artifactMove({ artifact: here.id }), details: { name: plan } })]);
  await untouched(here, "name taken");
});

test("move: when moving to server widens or changes the audience — private channel, DM, joint channel, orphan, or public channel visible to a guest — a shared agent is refused (403 no_manager), even if its human creator sees the home", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const title = `Scoped ${label()}`;
  const expectedRefusal = refused("FORBIDDEN", NO_MANAGER_WIDEN, {
    title,
    author: { type: "agent", name: world.agentA.name },
    reason: "no_manager",
  });

  // 1. Private channel (manager created agentA and is in #priv, yet agentManager recognizes assistantOwnerUserId only).
  const inPriv = await world.make({ homeChannelId: world.priv.id, title });
  const fromPriv = await move(app, world.keys.a, inPriv.id, "server");
  assert.deepEqual([fromPriv.status, fromPriv.body], [403, expectedRefusal], "private channel");
  await untouched(inPriv, "private channel");

  // 2. DM with its human creator (DM-specific refusal sentence).
  const dm = await findOrCreateDM(world.server.id, world.manager.id, world.agentA.id);
  assert.ok(dm, "the creator's DM with agent A");
  const inDm = await world.make({ homeChannelId: dm.id, title });
  const fromDm = await move(app, world.keys.a, inDm.id, "server");
  assert.deepEqual([fromDm.status, fromDm.body], [403, refused("FORBIDDEN", NO_MANAGER_WIDEN_DM, {
    title,
    author: { type: "agent", name: world.agentA.name },
    reason: "no_manager",
  })], "DM");
  await untouched(inDm, "DM");

  // 3. Joint channel (canonical home and local projection alike: other servers' people are in it, and non-joined local members aren't).
  const joint = await seedJointChannel({ name: `ma-joint-aud-${label()}`, serverIds: [world.server.id, world.peer.id], createdByUserId: world.owner.id });
  const hostProjection = joint.projections[0]!;
  await addHuman(hostProjection.id, world.manager.id);
  await addAgent(hostProjection.id, world.agentA.id);
  for (const [where, channelId] of [["joint canonical", joint.canonical.id], ["joint projection", hostProjection.id]] as const) {
    const inJoint = await world.make({ homeChannelId: channelId, title });
    const fromJoint = await move(app, world.keys.a, inJoint.id, "server");
    assert.deepEqual([fromJoint.status, fromJoint.body], [403, expectedRefusal], where);
    await untouched(inJoint, where);
  }

  // 4. Orphan (soft-deleted channel and hard-deleted NULL channel alike: widening to server shows it to all members).
  const doomed = await createChannel(world.server.id, `ma-doomed-${label()}`, undefined, "private");
  await addAgent(doomed.id, world.agentA.id);
  const softOrphan = await world.make({ homeChannelId: doomed.id, title });
  await deleteChannel(doomed.id);
  const fromSoftOrphan = await move(app, world.keys.a, softOrphan.id, "server");
  assert.deepEqual([fromSoftOrphan.status, fromSoftOrphan.body], [403, expectedRefusal], "soft-deleted orphan");

  const hardOrphan = await world.make({ homeChannelId: world.priv.id, title });
  await getDb().update(artifactItems).set({ homeChannelId: null }).where(eq(artifactItems.id, hardOrphan.id));
  const fromHardOrphan = await move(app, world.keys.a, hardOrphan.id, "server");
  assert.deepEqual([fromHardOrphan.status, fromHardOrphan.body], [403, expectedRefusal], "hard-deleted orphan");

  // 5. Public channel visible to a bound guest (canGuestReadChannel is true: moving to server changes who can see it).
  const pubWithGuest = await createChannel(world.server.id, `ma-pub-guest-${label()}`);
  await addAgent(pubWithGuest.id, world.agentA.id);
  const guest = await seed.human();
  await addMember(world.server.id, guest.id);
  await seedBoundGuest({ serverId: world.server.id, userId: guest.id, channelId: pubWithGuest.id });
  const inGuestPub = await world.make({ homeChannelId: pubWithGuest.id, title });
  const fromGuestPub = await move(app, world.keys.a, inGuestPub.id, "server");
  assert.deepEqual([fromGuestPub.status, fromGuestPub.body], [403, expectedRefusal], "public channel visible to bound guest");
  await untouched(inGuestPub, "public channel visible to bound guest");
});

test("move: a personal assistant is managed by its assistantOwnerUserId (not creatorId): moves from its owner's DM or orphan, refuses when owner cannot see or is a guest or left; delegated actor refused", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const title = `Guarded ${label()}`;
  const assistant = await createAgent(world.server.id, `ma-pa-${label()}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: world.manager.id });
  await getDb().update(agents).set({ assistantOwnerUserId: world.member.id }).where(eq(agents.id, assistant.id));
  const assistantActor = { type: "agent" as const, id: assistant.id, serverId: world.serverId };
  const byAssistant: Actor = { type: "agent", id: assistant.id };

  // Personal assistant's own HTTP token reaches no Artifacts route (RFC 075 allowlist); widenArtifactHome enforces the rule.
  const dm = await findOrCreateDM(world.server.id, world.member.id, assistant.id);
  assert.ok(dm, "the assistant's DM with its owner");
  const inDm = await world.make({ author: byAssistant, homeChannelId: dm.id, title });
  assert.equal((await move(app, await world.key(assistant.id), inDm.id, "server")).body.code, "assistant_route_not_allowed");
  const movedFromDm = await widenArtifactHome(assistantActor, inDm.id, "server");
  assert.equal(movedFromDm.kind, "moved", JSON.stringify(movedFromDm));
  assert.equal((await rowOf(inDm)).homeKind, "server");

  // Private channel the owner is NOT in (even though creator `manager` IS in it): manager_cannot_see.
  // Note: personal assistants only join their owner's DM in channel_agents; here an item homed in #secret (e.g. before or via fixture) is invisible to both, so test on a public channel vs DM:
  // First, orphan by personal assistant: its owner sees orphans (visibilityService agentManager), so the move goes through.
  const orphan = await world.make({ author: byAssistant, homeChannelId: dm.id, title });
  await getDb().update(artifactItems).set({ homeChannelId: null }).where(eq(artifactItems.id, orphan.id));
  assert.equal((await widenArtifactHome(assistantActor, orphan.id, "server")).kind, "moved", "assistant orphan");

  // Public channel with the owner bound to it as a guest:
  // - live agents of the server see public channels without channel_agents;
  // - homeMatchesServerAudience is false because a bound guest (`member`) can read `pubGuest`;
  // - `member` sees `pubGuest`, yet as a guest may not widen -> manager_cannot_move!
  // - Meanwhile in `dm`, a guest cannot read DMs -> manager_cannot_see!
  const pubGuest = await createChannel(world.server.id, `ma-pa-pub-${label()}`);
  const inPubGuest = await world.make({ author: byAssistant, homeChannelId: pubGuest.id, title });
  const stillInDm = await world.make({ author: byAssistant, homeChannelId: dm.id, title });
  const serverWide = await world.make({ author: byAssistant, serverHome: true, title });
  await seedBoundGuest({ serverId: world.server.id, userId: world.member.id, channelId: pubGuest.id });
  const asGuest = await widenArtifactHome(assistantActor, inPubGuest.id, "server");
  assert.deepEqual(asGuest, {
    kind: "forbidden",
    reason: "The person who manages this agent may not move the artifact to the whole server either: ask a server owner or admin to make it visible to the whole server on the web.",
    agentMove: { code: "manager_cannot_move", managerId: world.member.id },
  });
  const unseenDmAsGuest = await widenArtifactHome(assistantActor, stillInDm.id, "server");
  assert.deepEqual(unseenDmAsGuest, { kind: "forbidden", reason: MANAGER_CANNOT_SEE, agentMove: { code: "manager_cannot_see", managerId: world.member.id } });
  assert.deepEqual(await widenArtifactHome(assistantActor, serverWide.id, "server"), { kind: "not_wider", home: "server", to: "server" });

  // Same-audience shortcut applies to personal assistants too (#16338): in `world.pub` (no guest can read it),
  // moving to `server` keeps the same audience, so `assistantActor` moves it even while its owner is a guest bound only to `pubGuest`.
  const inGuestFreePub = await world.make({ author: byAssistant, homeChannelId: world.pub.id, title });
  assert.equal((await widenArtifactHome(assistantActor, inGuestFreePub.id, "server")).kind, "moved", "guest-free public channel bypasses manager check");
  assert.equal((await rowOf(inGuestFreePub)).homeKind, "server");

  // Owner leaves the server -> their personal assistant is revoked too, so it no longer sees anything.
  await removeMember(world.server.id, world.member.id);
  const left = await widenArtifactHome(assistantActor, inPubGuest.id, "server");
  assert.deepEqual(left, { kind: "not_visible" });
  await untouched(inPubGuest, "assistant owner guest, then gone");
  await untouched(stillInDm, "assistant DM while owner cannot see");

  // Delegated actor (RFC 080) manages no Artifact.
  const another = await world.make({ author: byAssistant, homeChannelId: dm.id });
  const delegated = { type: "delegated" as const, id: world.member.id, agentId: assistant.id, serverId: world.serverId };
  assert.equal((await widenArtifactHome(delegated, another.id, "server")).kind, "forbidden");
  assert.equal((await deleteArtifact(delegated, another.id)).kind, "forbidden");
  await untouched(another, "an assistant acting for its owner");
});

test("a joint channel: an agent of the other server, in the joint and seeing the Artifact, neither moves nor deletes it (403 FORBIDDEN)", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const joint = await seedJointChannel({ name: `ma-joint-${label()}`, serverIds: [world.server.id, world.peer.id], createdByUserId: world.owner.id });
  const [hostProjection, peerProjection] = joint.projections as [typeof joint.canonical, typeof joint.canonical];
  await addAgent(hostProjection.id, world.agentA.id);
  await addAgent(peerProjection.id, world.peerAgent.id);
  const title = `Joint ${label()}`;
  // Homed on the joint's canonical channel, the publishing server's (as a publish leaves it).
  const item = await world.make({ homeChannelId: joint.canonical.id, title });
  assert.equal((await call(app, "GET", `/artifacts/${item.id}`, world.keys.peer)).status, 200, "witness: the other side's agent reads it");
  const details = { title, author: { type: "agent", name: world.agentA.name } };
  for (const res of [await move(app, world.keys.peer, item.id, "server"), await remove(app, world.keys.peer, item.id)]) {
    assert.deepEqual([res.status, res.body.code, res.body.details], [403, "FORBIDDEN", details]);
  }
  await untouched(item, "the other side of the joint");
});

test("delete: another agent that sees it 403, one that can't 404; the author's delete answers what went (in private or server-wide alike), leaves the agent's list and read, and tells those whose Activity rows went", async ({ app, seed }) => {
  const world = await seedWorld(seed);
  const inPriv = await world.make({ homeChannelId: world.priv.id, title: `Priv ${label()}` });
  const other = await remove(app, world.keys.b, inPriv.id);
  assert.deepEqual([other.status, other.body.code, other.body.details], [403, "FORBIDDEN", { title: inPriv.title, author: { type: "agent", name: world.agentA.name } }]);
  for (const key of [world.keys.out, world.keys.peer]) assert.deepEqual(await remove(app, key, inPriv.id), { status: 404, body: NOT_VISIBLE });
  assert.equal((await rowOf(inPriv)).deletedAt, null);
  // Shared agent deletes its own private-channel Artifact without needing any manager.
  assert.equal((await remove(app, world.keys.a, inPriv.id)).status, 200);
  assert.notEqual((await rowOf(inPriv)).deletedAt, null);

  const title = `Zephyr ${label()}`;
  const item = await world.make({ homeChannelId: world.pub.id, title });
  await getDb().insert(artifactSubscriptions).values({ itemId: item.id, actorType: "user", actorId: world.member.id, reason: "followed" });

  // The member follows it: moving it from #pub to server gives them an Activity row, which the delete takes away.
  assert.equal((await move(app, world.keys.a, item.id, "server")).status, 200);
  assert.equal((await getDb().select().from(objectInboxStates).where(eq(objectInboxStates.objectId, item.id))).length, 1, "witness: the member's Activity row");
  const listed = async () => (await call(app, "GET", `/artifacts?${new URLSearchParams({ query: title })}`, world.keys.a)).body.artifacts.map((row: { id: string }) => row.id);
  assert.deepEqual(await listed(), [item.id], "witness: listed before");

  const frames: Array<{ room: string; event: string; payload: ActivityChangedEvent }> = [];
  setActivityRealtimeIO({ to: (room: string) => ({ emit: (event: string, payload: ActivityChangedEvent) => { frames.push({ room, event, payload }); return true; } }) } as never);
  let res: Reply;
  try {
    res = await remove(app, world.keys.a, item.name);
  } finally {
    setActivityRealtimeIO((app as unknown as { app: { get(key: string): never } }).app.get("io"));
  }
  assert.deepEqual([res.status, res.body], [200, { artifact: { id: item.id, name: item.name, title, currentVersion: 1 }, deleted: true }]);
  assert.deepEqual(frames, [{ room: `user:${world.member.id}`, event: ACTIVITY_CHANGED_EVENT, payload: { serverId: world.server.id, source: "object", cause: "forgotten" } }]);
  assert.equal((await getDb().select().from(objectInboxStates).where(eq(objectInboxStates.objectId, item.id))).length, 0, "the row went with the delete");
  assert.notEqual((await rowOf(item)).deletedAt, null);
  assert.deepEqual((await auditOf(item)).map((row) => [row.action, row.actorType, row.actorId]), [["home_changed", "agent", world.agentA.id], ["deleted", "agent", world.agentA.id]]);

  assert.deepEqual(await listed(), []);
  assert.deepEqual(await call(app, "GET", `/artifacts/${item.id}`, world.keys.a), { status: 404, body: NOT_VISIBLE });
  assert.deepEqual(await remove(app, world.keys.a, item.id), { status: 404, body: NOT_VISIBLE }, "deleted once");
  assert.deepEqual(await move(app, world.keys.a, item.id, "server"), { status: 404, body: NOT_VISIBLE });
});

test("flag off: move and delete answer 403 ARTIFACTS_NOT_ENABLED and change nothing", async ({ app, seed }) => {
  const world = await seedWorld(seed, { enabled: false });
  const item = await world.make();
  for (const res of [await move(app, world.keys.a, item.id, "server"), await remove(app, world.keys.a, item.id)]) {
    assert.deepEqual([res.status, res.body.code], [403, "ARTIFACTS_NOT_ENABLED"]);
  }
  await untouched(item, "flag off");
});
