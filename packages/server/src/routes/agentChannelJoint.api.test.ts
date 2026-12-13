import { tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { getDb } from "../db/index";
import { channelNameHistory, jointChannels, jointChannelServers, messages, serverAgentMembers, serverMembers } from "../db/schema";
import { addMember } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { addAgent, addHuman, getChannel, isChannelAgent, isChannelHuman } from "../services/channelService";
import { createServer, headers, installFakeIo, seedUser, fetchWithRetiredJointEntry } from "./channels.api.fixtures";
import { setChannelArchivedForAgent } from "./agentChannelLifecycle";
import { addChannelMemberForAgent, removeChannelMemberForAgent } from "./agentChannelMembers";
import { updateChannelForAgent } from "./agentChannelUpdate";

// Joint channel parity, agent side (#proj-joint-channel:6a2a81a9, t1–t4): an
// agent can leave, manage members of, edit, and archive a joint channel the
// same way a human admin can. Each case also pins that the other server's
// projection and members are untouched, or updated together where the state
// is shared (name, archive).

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function setupJoint(app: { baseUrl: string }, label: string) {
  const suffix = randomUUID().slice(0, 8);
  const hostOwner = await seedUser(`${label}-host-${suffix}@slock.test`, `${label}-host-${suffix}`);
  const targetOwner = await seedUser(`${label}-target-${suffix}@slock.test`, `${label}-target-${suffix}`);
  const hostServer = await createServer(`${label} host`, `${label}-host-${suffix}`, hostOwner.id);
  const targetServer = await createServer(`${label} target`, `${label}-target-${suffix}`, targetOwner.id);
  const hostToken = await tokenForHuman(hostOwner.email);
  const targetToken = await tokenForHuman(targetOwner.email);

  const createRes = await fetchWithRetiredJointEntry(`${app.baseUrl}/api/channels`, {
    method: "POST",
    headers: headers(hostToken, hostServer.id),
    body: JSON.stringify({
      name: `${label}-room-${suffix}`,
      visibility: "joint",
      targetServerSlug: targetServer.slug,
      invitedPeople: [`@${targetOwner.name}`],
    }),
  });
  assert.equal(createRes.status, 200);
  const hostProjection = await createRes.json() as { id: string; jointInvite: { id: string } };
  const acceptRes = await fetch(`${app.baseUrl}/api/channels/joint-invites/${hostProjection.jointInvite.id}/accept`, {
    method: "POST",
    headers: headers(targetToken, targetServer.id),
  });
  assert.equal(acceptRes.status, 200);
  const targetProjection = await acceptRes.json() as { id: string };

  const agent = await createAgent(hostServer.id, `${label}-agent-${suffix}`, { runtime: "codex" });
  await getDb().update(serverAgentMembers).set({ role: "admin" }).where(and(
    eq(serverAgentMembers.serverId, hostServer.id),
    eq(serverAgentMembers.agentId, agent.id),
  ));
  await addAgent(hostProjection.id, agent.id);

  return {
    hostServer,
    targetServer,
    hostOwner,
    targetOwner,
    channelName: `${label}-room-${suffix}`,
    hostProjectionId: hostProjection.id,
    targetProjectionId: targetProjection.id,
    agent,
    actor: { id: agent.id, name: agent.name, serverId: hostServer.id },
  };
}

test("an agent can leave a joint channel without touching the other server's members", async ({ app }) => {
  const f = await setupJoint(app, "joint-leave");
  const credential = await mintAgentCredential({
    agentId: f.agent.id,
    scopes: ["channels"],
    name: "joint-leave-test",
    issuedVia: "computer",
    createdByUserId: null,
  });
  // The test orchestrator has no inbox; record the purge the route requests.
  const purges: Array<{ agentId: string; channelId: string; reason?: string }> = [];
  const orchestrator = app.app.get("agentOrchestrator") as {
    purgeAgentInboxForChannelTree: (agentId: string, channelId: string, reason?: string) => Promise<unknown>;
  };
  orchestrator.purgeAgentInboxForChannelTree = async (agentId, channelId, reason) => {
    purges.push({ agentId, channelId, reason });
  };

  const res = await fetch(`${app.baseUrl}/internal/agent-api/channels/${f.hostProjectionId}/leave`, {
    method: "POST",
    headers: { Authorization: `Bearer ${credential.apiKey}`, "Content-Type": "application/json" },
  });
  assert.equal(res.status, 200);
  assert.equal(await isChannelAgent(f.hostProjectionId, f.agent.id), false);
  assert.deepEqual(purges, [{ agentId: f.agent.id, channelId: f.hostProjectionId, reason: "channel_membership_removed" }]);
  assert.equal(await isChannelHuman(f.targetProjectionId, f.targetOwner.id), true);
});

test("an admin agent of the host adds its own server's members to a joint channel, never the other server's, and removes members", async ({ app }) => {
  const f = await setupJoint(app, "joint-members");
  const suffix = randomUUID().slice(0, 8);
  const hostMember = await seedUser(`joint-members-local-${suffix}@slock.test`, `joint-members-local-${suffix}`);
  await addMember(f.hostServer.id, hostMember.id, "member");

  const added = await addChannelMemberForAgent({
    actor: f.actor,
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    body: { userId: hostMember.id },
  });
  assert.equal(added.status, 200, JSON.stringify(added));
  assert.equal(await isChannelHuman(f.hostProjectionId, hostMember.id), true);

  // Candidates resolve from the acting server only: the other server's owner
  // is not addressable through this server's projection.
  const crossServer = await addChannelMemberForAgent({
    actor: f.actor,
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    body: { userId: f.targetOwner.id },
  });
  assert.notEqual(crossServer.status, 200);
  assert.equal(await isChannelHuman(f.hostProjectionId, f.targetOwner.id), false);


  const removed = await removeChannelMemberForAgent({
    actor: f.actor,
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    body: { userId: hostMember.id },
  });
  assert.equal(removed.status, 200, JSON.stringify(removed));
  assert.equal(await isChannelHuman(f.hostProjectionId, hostMember.id), false);
  assert.equal(await isChannelHuman(f.targetProjectionId, f.targetOwner.id), true);
});

test("an admin agent renames a joint channel for every server and cannot change its visibility", async ({ app }) => {
  const f = await setupJoint(app, "joint-edit");
  const events = installFakeIo(app.app);
  const newName = `joint-renamed-${randomUUID().slice(0, 8)}`;

  const updated = await updateChannelForAgent({
    actor: f.actor,
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    body: { name: newName, description: "shared description" },
    io: app.app.get("io"),
  });
  assert.equal(updated.status, 200, JSON.stringify(updated));
  assert.equal((await getChannel(f.hostProjectionId))?.name, newName);
  assert.equal((await getChannel(f.targetProjectionId))?.name, newName);
  // Each server's projection keeps its earlier name, for a `#old` target there.
  const history = await getDb().select({ serverId: channelNameHistory.serverId, channelId: channelNameHistory.channelId, oldName: channelNameHistory.oldName })
    .from(channelNameHistory).where(inArray(channelNameHistory.channelId, [f.hostProjectionId, f.targetProjectionId]));
  assert.deepEqual(
    history.sort((a, b) => a.serverId.localeCompare(b.serverId)),
    [
      { serverId: f.hostServer.id, channelId: f.hostProjectionId, oldName: f.channelName },
      { serverId: f.targetServer.id, channelId: f.targetProjectionId, oldName: f.channelName },
    ].sort((a, b) => a.serverId.localeCompare(b.serverId)),
  );
  // The other server's open clients get the new metadata without a reload.
  assert.ok(
    events.some((event) => event.room === `channel:${f.targetProjectionId}` && event.event === "channel:updated"),
    "the other server's projection must receive channel:updated",
  );

  const visibility = await updateChannelForAgent({
    actor: f.actor,
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    body: { visibility: "public" },
  });
  assert.notEqual(visibility.status, 200);
  assert.equal((await getChannel(f.hostProjectionId))?.type, "joint");
});

test("after a joint rename, an agent's #old send names the new name", async ({ app }) => {
  const f = await setupJoint(app, "joint-redirect");
  const newName = `joint-redirected-${randomUUID().slice(0, 8)}`;
  const updated = await updateChannelForAgent({
    actor: f.actor,
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    body: { name: newName },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated));
  const credential = await mintAgentCredential({ agentId: f.agent.id, scopes: ["send"], name: "joint-redirect-test", issuedVia: "computer", createdByUserId: null });

  const res = await fetch(`${app.baseUrl}/internal/agent-api/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${credential.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target: `#${f.channelName}`, content: "hello" }),
  });
  assert.equal(res.status, 404);
  const body = await res.json() as { code: string; error: string };
  assert.equal(body.code, "target_not_found");
  assert.equal(body.error, `#${f.channelName} was renamed to #${newName}: send to #${newName} instead.`);
});

test("an admin agent archives and unarchives a joint channel for every server; an ordinary agent cannot", async ({ app }) => {
  const f = await setupJoint(app, "joint-archive");

  const ordinary = await createAgent(f.hostServer.id, `joint-archive-member-${randomUUID().slice(0, 8)}`, { runtime: "codex" });
  await addAgent(f.hostProjectionId, ordinary.id);
  const denied = await setChannelArchivedForAgent({
    actor: { id: ordinary.id, name: ordinary.name, serverId: f.hostServer.id },
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    archived: true,
  });
  assert.equal(denied.status, 403);
  assert.equal((await getChannel(f.targetProjectionId))?.archivedAt, null);

  const events = installFakeIo(app.app);
  const archived = await setChannelArchivedForAgent({
    actor: f.actor,
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    archived: true,
    io: app.app.get("io"),
  });
  assert.equal(archived.status, 200, JSON.stringify(archived));
  assert.ok((await getChannel(f.hostProjectionId))?.archivedAt);
  assert.ok((await getChannel(f.targetProjectionId))?.archivedAt);
  assert.ok(
    events.some((event) => event.room === `channel:${f.targetProjectionId}` && event.event === "channel:updated"),
    "the other server's projection must receive channel:updated",
  );

  const unarchived = await setChannelArchivedForAgent({
    actor: f.actor,
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    archived: false,
  });
  assert.equal(unarchived.status, 200, JSON.stringify(unarchived));
  assert.equal((await getChannel(f.hostProjectionId))?.archivedAt, null);
  assert.equal((await getChannel(f.targetProjectionId))?.archivedAt, null);
});

test("an agent's joint member listing names every server a person takes part through (RFC 075 phase 1)", async ({ app }) => {
  const f = await setupJoint(app, "joint-badges");
  const dualName = `joint-badges-dual-${randomUUID().slice(0, 8)}`;
  const dual = await seedUser(`${dualName}@slock.test`, dualName);
  await getDb().insert(serverMembers).values([
    { serverId: f.hostServer.id, userId: dual.id, role: "member" },
    { serverId: f.targetServer.id, userId: dual.id, role: "member" },
  ]);
  await addHuman(f.hostProjectionId, dual.id);
  await addHuman(f.targetProjectionId, dual.id);
  // In through the peer first, then also a member of the agent's server: the
  // peer stays listed and the agent's own server shows only as `role`.
  const bothName = `joint-badges-both-${randomUUID().slice(0, 8)}`;
  const both = await seedUser(`${bothName}@slock.test`, bothName);
  await getDb().insert(serverMembers).values([
    { serverId: f.hostServer.id, userId: both.id, role: "member" },
    { serverId: f.targetServer.id, userId: both.id, role: "member" },
  ]);
  await addHuman(f.targetProjectionId, both.id);
  await addHuman(f.hostProjectionId, both.id);
  const credential = await mintAgentCredential({
    agentId: f.agent.id,
    scopes: ["channels"],
    name: "joint-badges-test",
    issuedVia: "computer",
    createdByUserId: null,
  });

  const res = await fetch(`${app.baseUrl}/internal/agent-api/channel-members?channel=${encodeURIComponent(`#${f.channelName}`)}`, {
    headers: { Authorization: `Bearer ${credential.apiKey}` },
  });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { humans: Array<{ name: string; role?: string; servers?: Array<{ id?: string; name: string; slug: string; yours?: true }> }> };
  const byName = new Map(body.humans.map((human) => [human.name, human]));
  // The id lets programs match a person by (server id, handle); no person id is added.
  const target = { id: f.targetServer.id, name: f.targetServer.name, slug: f.targetServer.slug };
  // Already in through the host: adding them through the target records no second source.
  assert.equal(byName.get(dual.name)?.servers, undefined, "the current entry is omitted; no other source");
  assert.deepEqual(byName.get(f.targetOwner.name)?.servers, [target], "a peer-only person names the peer server");
  assert.equal(byName.get(f.hostOwner.name)?.servers, undefined, "a person only on the agent's server is listed as before");
  // `role` is present exactly when the person is a member of the agent's own
  // server (the contract's promise; Stamp matches on it).
  assert.equal(byName.get(dual.name)?.role, "member", "on the agent's server: role present");
  assert.equal(byName.get(f.hostOwner.name)?.role, "member", "the agent's server's owner: role present");
  assert.deepEqual(byName.get(both.name)?.servers, [target], "also in through the peer: the peer is listed");
  assert.equal(byName.get(both.name)?.role, "member", "and the agent's own server shows as role");
  // No server role is public in a joint roster (computed membership): not
  // even the agent's own server's owner shows one.
  assert.equal("role" in (byName.get(f.targetOwner.name) ?? {}), false);
});

// #wg-ax:#115: what an agent's credential reads of a joint roster. A server
// role is a fact about the reader's server only; another server's agent is
// named with its server, as another server's person already is.
test("an agent's joint member listing gives another server's admin agent and admin person no server role and names their server; its own server's rows are unchanged", async ({ app }) => {
  const f = await setupJoint(app, "jsr");
  const suffix = randomUUID().slice(0, 8);
  const targetAgent = await createAgent(f.targetServer.id, `jsr-peer-agent-${suffix}`, { runtime: "codex" });
  await getDb().update(serverAgentMembers).set({ role: "admin" }).where(and(
    eq(serverAgentMembers.serverId, f.targetServer.id),
    eq(serverAgentMembers.agentId, targetAgent.id),
  ));
  await addAgent(f.targetProjectionId, targetAgent.id);
  const targetAdmin = await seedUser(`jsr-peer-admin-${suffix}@slock.test`, `jsr-peer-admin-${suffix}`);
  await getDb().insert(serverMembers).values({ serverId: f.targetServer.id, userId: targetAdmin.id, role: "admin" });
  await addHuman(f.targetProjectionId, targetAdmin.id);

  type Servers = Array<{ id?: string; name: string; slug: string; yours?: true }>;
  type Row = { name: string; role?: string | null; servers?: Servers } & Record<string, unknown>;
  const rosterFor = async (agentId: string) => {
    const credential = await mintAgentCredential({ agentId, scopes: ["channels"], name: "joint-server-roles-test", issuedVia: "computer", createdByUserId: null });
    const res = await fetch(`${app.baseUrl}/internal/agent-api/channel-members?channel=${encodeURIComponent(`#${f.channelName}`)}`, {
      headers: { Authorization: `Bearer ${credential.apiKey}` },
    });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as { agents: Row[]; humans: Row[] };
    return { agents: new Map(body.agents.map((row) => [row.name, row])), humans: new Map(body.humans.map((row) => [row.name, row])) };
  };
  const host = { id: f.hostServer.id, name: f.hostServer.name, slug: f.hostServer.slug };
  const target = { id: f.targetServer.id, name: f.targetServer.name, slug: f.targetServer.slug };
  // No field of a row says a server role: not `role`, not `serverRole`, not a basis derived from one.
  const assertNoServerRole = (row: Row | undefined, what: string) => {
    assert.ok(row, `${what}: listed`);
    assert.equal(row.role ?? null, null, `${what}: no role`);
    for (const key of ["serverRole", "effectiveChannelRole", "channelAdminBasis"]) assert.equal(key in row, false, `${what}: no ${key}`);
  };

  // Read by the host's agent: the target's admin agent and admin person.
  const fromHost = await rosterFor(f.agent.id);
  assertNoServerRole(fromHost.agents.get(targetAgent.name), "the other server's admin agent");
  assert.deepEqual(fromHost.agents.get(targetAgent.name), { name: targetAgent.name, status: targetAgent.status, role: null, servers: [target] });
  assertNoServerRole(fromHost.humans.get(targetAdmin.name), "the other server's admin person");
  assert.equal("role" in fromHost.humans.get(targetAdmin.name)!, false, "a person only on another server has no role key");
  assert.deepEqual(fromHost.humans.get(targetAdmin.name)?.servers, [target]);
  assert.equal(fromHost.humans.get(targetAdmin.name)?.channelRole, "member", "another server's admin manages nothing here");
  // Its own server's rows, as before: the role on this server, no `servers`.
  assert.deepEqual(fromHost.agents.get(f.agent.name), { name: f.agent.name, status: f.agent.status, role: "admin", channelRole: "admin" });
  assert.equal(fromHost.humans.get(f.hostOwner.name)?.role, "member");
  assert.equal("servers" in fromHost.humans.get(f.hostOwner.name)!, false);

  // Read by the target's agent: the host's admin agent and owner. Both manage
  // the channel from the host, a fact about this channel, so `channelRole` stays.
  const fromTarget = await rosterFor(targetAgent.id);
  assertNoServerRole(fromTarget.agents.get(f.agent.name), "the host's admin agent");
  assert.deepEqual(fromTarget.agents.get(f.agent.name), { name: f.agent.name, status: f.agent.status, role: null, channelRole: "admin", servers: [host] });
  assertNoServerRole(fromTarget.humans.get(f.hostOwner.name), "the host's owner");
  assert.equal("role" in fromTarget.humans.get(f.hostOwner.name)!, false);
  assert.deepEqual(fromTarget.humans.get(f.hostOwner.name)?.servers, [host]);
  assert.equal(fromTarget.humans.get(f.hostOwner.name)?.channelRole, "admin");
  // Its own server's rows, as before.
  assert.deepEqual(fromTarget.agents.get(targetAgent.name), { name: targetAgent.name, status: targetAgent.status, role: "admin", channelRole: "member" });
  assert.equal(fromTarget.humans.get(targetAdmin.name)?.role, "member");
  assert.equal("servers" in fromTarget.humans.get(targetAdmin.name)!, false);
});

test("an admin agent that is not in a joint channel cannot add members to it, same as a human admin (#wg-rbac B6)", async ({ app }) => {
  const f = await setupJoint(app, "jua");
  const suffix = randomUUID().slice(0, 8);
  const outsider = await createAgent(f.hostServer.id, `jua-admin-${suffix}`, { runtime: "codex" });
  await getDb().update(serverAgentMembers).set({ role: "admin" }).where(and(
    eq(serverAgentMembers.serverId, f.hostServer.id),
    eq(serverAgentMembers.agentId, outsider.id),
  ));
  const hostMember = await seedUser(`joint-unjoined-local-${suffix}@slock.test`, `joint-unjoined-local-${suffix}`);
  await addMember(f.hostServer.id, hostMember.id, "member");

  const refused = await addChannelMemberForAgent({
    actor: { id: outsider.id, name: outsider.name, serverId: f.hostServer.id },
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    body: { userId: hostMember.id },
  });
  assert.equal(refused.status, 404, JSON.stringify(refused));
  assert.equal(await isChannelHuman(f.hostProjectionId, hostMember.id), false);
});

test("in a joint channel an agent with the member role adds members: the server-role 403 has no joint case to name", async ({ app }) => {
  // channelActorHasCapability: in a joint channel adding needs no manager
  // role (only an unarchived channel the agent is in; archived is the 409,
  // not in it the 404). Agents are never guests, so no agent in a joint
  // channel reaches agentServerRoleRequiredBody here.
  const f = await setupJoint(app, "jma");
  const suffix = randomUUID().slice(0, 8);
  const hostMember = await seedUser(`joint-member-add-local-${suffix}@slock.test`, `joint-member-add-local-${suffix}`);
  await addMember(f.hostServer.id, hostMember.id, "member");
  await getDb().update(serverAgentMembers).set({ role: "member" }).where(and(
    eq(serverAgentMembers.serverId, f.hostServer.id),
    eq(serverAgentMembers.agentId, f.agent.id),
  ));

  const added = await addChannelMemberForAgent({
    actor: f.actor,
    serverId: f.hostServer.id,
    channelId: f.hostProjectionId,
    body: { userId: hostMember.id },
  });
  assert.equal(added.status, 200, JSON.stringify(added));
  assert.equal(await isChannelHuman(f.hostProjectionId, hostMember.id), true);
});

test("a joint roster shows another server's people and agents without their server roles, as admin only when they manage the channel", async ({ app }) => {
  const f = await setupJoint(app, "joint-roles");
  type RosterRow = { id: string; serverRole?: string | null; channelRole?: string | null; role?: string | null; effectiveChannelRole?: string; channelAdminBasis?: string | null };
  const roster = async (owner: { email: string }, serverId: string, channelId: string) => {
    const res = await fetch(`${app.baseUrl}/api/channels/${channelId}/members`, { headers: headers(await tokenForHuman(owner.email), serverId) });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as { agents: RosterRow[]; humans: RosterRow[] };
    return { agents: new Map(body.agents.map((row) => [row.id, row])), humans: new Map(body.humans.map((row) => [row.id, row])) };
  };

  // The target server's owner reads: the host's admin agent and owner are
  // another organization's, so no server role; both manage the channel from
  // the host, so both read as its admins.
  const fromTarget = await roster(f.targetOwner, f.targetServer.id, f.targetProjectionId);
  const peerAgent = fromTarget.agents.get(f.agent.id);
  assert.deepEqual(
    [peerAgent?.serverRole, peerAgent?.channelRole, peerAgent?.effectiveChannelRole, peerAgent?.channelAdminBasis],
    [null, "admin", "admin", null],
  );
  const peerOwner = fromTarget.humans.get(f.hostOwner.id);
  // No foreign role; the host's owner manages the channel, which every copy shows.
  assert.deepEqual([peerOwner?.role, peerOwner?.serverRole, peerOwner?.effectiveChannelRole], [null, null, "admin"]);

  // The host reads its own agent and owner with their roles.
  const fromHost = await roster(f.hostOwner, f.hostServer.id, f.hostProjectionId);
  assert.equal(fromHost.agents.get(f.agent.id)?.effectiveChannelRole, "admin");
  // The host's owner manages the channel: shown as its admin.
  assert.equal(fromHost.humans.get(f.hostOwner.id)?.effectiveChannelRole, "admin");
});

// slock issue 15637 step 2: membership and rename notices in a joint channel
// were stored in this server's copy (which owns no storage) and reached no
// other server. They are stored in canonical storage and fan out to every copy.
test("a joint channel's rename and agent membership notices are stored in canonical storage, not the host's copy", async ({ app }) => {
  const f = await setupJoint(app, "joint-notices");
  const hostToken = await tokenForHuman(f.hostOwner.email);
  const [projection] = await getDb().select({ canonicalChannelId: jointChannels.canonicalChannelId })
    .from(jointChannelServers).innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .where(eq(jointChannelServers.localChannelId, f.hostProjectionId));
  const canonicalId = projection!.canonicalChannelId;
  const noticesIn = async (channelId: string) => (await getDb().select({ subtype: messages.systemSubtype, content: messages.content })
    .from(messages).where(eq(messages.channelId, channelId))).filter((row) => /renamed this channel|was (added to|removed from) this channel/.test(row.content));

  const renamed = await fetch(`${app.baseUrl}/api/channels/${f.hostProjectionId}`, {
    method: "PATCH", headers: headers(hostToken, f.hostServer.id), body: JSON.stringify({ name: `joint-notices-renamed-${randomUUID().slice(0, 8)}` }),
  });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  const second = await createAgent(f.hostServer.id, `joint-notices-agent2-${randomUUID().slice(0, 8)}`, { runtime: "codex" });
  const added = await fetch(`${app.baseUrl}/api/channels/${f.hostProjectionId}/members`, {
    method: "POST", headers: headers(hostToken, f.hostServer.id), body: JSON.stringify({ agentId: second.id }),
  });
  assert.equal(added.status, 200, await added.clone().text());

  // Notices are written after the response; wait briefly for both.
  for (let i = 0; i < 50 && (await noticesIn(canonicalId)).length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await noticesIn(f.hostProjectionId), [], "nothing stored in the host's copy");
  const inCanonical = await noticesIn(canonicalId);
  assert.ok(inCanonical.some((row) => /renamed this channel/.test(row.content)), JSON.stringify(inCanonical));
  assert.ok(inCanonical.some((row) => /was added to this channel/.test(row.content)), JSON.stringify(inCanonical));
});
