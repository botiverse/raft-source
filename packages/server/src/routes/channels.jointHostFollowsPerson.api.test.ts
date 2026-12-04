import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { asServerId, CHANNEL_MANAGEMENT_CAPABILITIES } from "@botiverse/raft-shared";
import type { Database } from "../db/index";
import { agents, channelHumans, channels, featureFlags, serverMembers, servers, serverSsoConnections, serverSsoDomains, sessionFamilies, integrationAuditEvents, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { createHttpClient } from "../test/integration/http";
import { signInForTest } from "../test/integration/credentials";
import type { createSeed } from "../test/integration/seed";
import { setJointFlags } from "../test/jointSourceExitScenario";
import { installFakeIo } from "./channels.api.fixtures";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import {
  acceptJointChannelInvite,
  addAgent,
  addHuman,
  canUserAccessChannel,
  changeChannelMembershipRole,
  createJointChannel,
  isChannelAgent,
} from "../services/channelService";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { removeMember } from "../services/serverService";
import { createSession } from "../services/sessionService";
import { proofForDeviceLogin } from "../services/sessionIssueGate";
import { signAccessToken } from "../middleware/auth";
import { channelActorHasCapability, jointAuthorityManagesChannel, resolveChannelActorContext } from "../lib/channelActorPermissions";
import { NOT_A_PERSONS_OWN_SESSION, runWithPersonSession } from "../lib/personSessionContext";
import { runInOwnerDispatch } from "../services/ownerDispatchContext";
import { STEP_UP_ACTIONS } from "../services/secondFactor/stepUpGate";
import { seedBoundGuest } from "../test/guestFixture";
import { prepareJointHumanMembershipMirror } from "../services/jointHumanMembershipMirror";
import { PERSONAL_ASSISTANT_FEATURE_FLAG_KEY, SERVER_SSO_FEATURE_FLAG_KEY, SERVER_SSO_REQUIRED_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { forgetSsoRequirementCache } from "../services/sso/ssoEnforcement";

/**
 * #wg-rbac:#133 (Tenny 8433be9d): in a joint channel the host's authority
 * follows the PERSON. P in the channel through another server's copy E gets,
 * from E's copy, what the host's copy gives them, from their own current
 * standing on the host H: H owner/admin (edit, archive, remove anyone, roles,
 * external invites) or H's appointed channel admin while still an H member
 * (edit, archive, remove). Only on their own full session. Disconnect stays
 * per copy. Rule 2: E's own owner/admin removes E's own people (as its
 * Agents), E's side only.
 */
const test = createApiTest();

type Seed = ReturnType<typeof createSeed>;
type Capabilities = Record<string, boolean>;
type Roster = {
  agents: Array<{ id: string; canRemoveFromChannel?: boolean }>;
  humans: Array<{ id: string; canRemoveFromChannel?: boolean; isManager?: boolean }>;
};

async function setRole(db: Database, serverId: string, userId: string, role: "admin" | "member") {
  await db.update(serverMembers).set({ role }).where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
}

/**
 * H hosts, B is connected. People: hOwner (H owner); hAdmin (H admin, B
 * member, in through B); appointed (H member and B member, H's appointed
 * channel admin, in through B); leftH (was H's appointed admin and an H admin,
 * left H, in through B); bAdmin, bMember (B only). Targets: bPerson (B only),
 * hPerson (H only), dual (H and B member, came in through B), hAgent, bAgent.
 */
async function hostFollowsFixture(db: Database, seed: Seed) {
  await setJointFlags(db, false);
  const [hOwner, hAdmin, appointed, leftH, bOwner, bAdmin, bMember, bPerson, hPerson, dual] =
    await Promise.all(Array.from({ length: 10 }, () => seed.human()));
  const h = await seed.server({ owner: hOwner!, name: "Harbor", members: [hAdmin!, appointed!, leftH!, hPerson!, dual!] });
  const b = await seed.server({ owner: bOwner!, name: "Beacon", members: [hAdmin!, appointed!, leftH!, bAdmin!, bMember!, bPerson!, dual!] });
  await db.update(servers).set({ plan: "founder" }).where(inArray(servers.id, [h.id, b.id]));
  await setRole(db, h.id, hAdmin!.id, "admin");
  await setRole(db, b.id, bAdmin!.id, "admin");
  const made = await createJointChannel({
    hostServerId: h.id, createdByUserId: hOwner!.id, name: `hf-${randomUUID().slice(0, 8)}`,
    targetServerSlug: b.slug, invitedPeople: [`@${bOwner!.name}`], userIds: [hPerson!.id, appointed!.id],
  });
  const hCopy = made.channel.id;
  const bCopy = (await acceptJointChannelInvite({ inviteId: made.invites[0]!.id, targetServerId: b.id, acceptedByUserId: bOwner!.id })).id;
  for (const person of [hAdmin!, leftH!, bAdmin!, bMember!, bPerson!, dual!]) await addHuman(bCopy, person.id);
  for (const person of [appointed!, leftH!]) {
    await changeChannelMembershipRole({ serverId: h.id, channelId: hCopy, requester: { type: "user", id: hOwner!.id },
      targetType: "user", targetId: person.id, nextRole: "admin" });
  }
  await setRole(db, h.id, leftH!.id, "admin");
  // leftH leaves H: their H role and their appointment go with it.
  await removeMember(h.id, leftH!.id);
  const hAgent = await createAgent(h.id, `harbor-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const bAgent = await createAgent(b.id, `beacon-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  await addAgent(hCopy, hAgent.id);
  await addAgent(bCopy, bAgent.id);
  return { h, b, hCopy, bCopy, hOwner: hOwner!, hAdmin: hAdmin!, appointed: appointed!, leftH: leftH!, bOwner: bOwner!, bAdmin: bAdmin!,
    bMember: bMember!, bPerson: bPerson!, hPerson: hPerson!, dual: dual!, hAgent, bAgent, jointId: made.jointChannel.id };
}

const MANAGEMENT = ["editChannelMetadata", "archiveChannels", "removeChannelMembers", "changeChannelMemberRoles", "federateChannels", "deleteChannels", "addChannelMembers"] as const;
const caps = (row: Partial<Record<(typeof MANAGEMENT)[number], boolean>>) =>
  Object.fromEntries(MANAGEMENT.map((capability) => [capability, row[capability] ?? false]));

test("matrix: both copies x role x target kind, for edit, archive, remove, roles, invites and disconnect", async ({ app, db, seed }) => {
  installFakeIo(app.app);
  const orchestrator = app.app.get("agentOrchestrator") as Pick<AgentOrchestrator, "purgeAgentInboxForChannelTree">;
  orchestrator.purgeAgentInboxForChannelTree = async () => ({ localRemovedCount: 0, machineSent: false });
  const f = await hostFollowsFixture(db, seed);
  const http = createHttpClient(app.baseUrl);
  const capabilities = async (who: { id: string }, server: { id: string }, channelId: string) => {
    const response = await http.as(who, server).get(`/api/channels/${channelId}`);
    const body = await response.json() as { channelCapabilities?: Capabilities };
    assert.equal(response.status, 200, JSON.stringify(body));
    return Object.fromEntries(MANAGEMENT.map((capability) => [capability, body.channelCapabilities?.[capability] ?? false]));
  };

  // From E's copy (B), each role. Remove from B for bAdmin: its own people and Agents only (the roster below).
  const fromB: Array<[string, { id: string }, ReturnType<typeof caps>]> = [
    ["H owner/admin (inherited), in through B", f.hAdmin, caps({ editChannelMetadata: true, archiveChannels: true, removeChannelMembers: true, changeChannelMemberRoles: true, federateChannels: true, addChannelMembers: true })],
    ["H's appointed channel admin, in through B", f.appointed, caps({ editChannelMetadata: true, archiveChannels: true, removeChannelMembers: true, addChannelMembers: true })],
    ["left H (appointment and admin role gone)", f.leftH, caps({ addChannelMembers: true })],
    ["B's own admin", f.bAdmin, caps({ removeChannelMembers: true, deleteChannels: true, addChannelMembers: true })],
    ["B's own owner", f.bOwner, caps({ removeChannelMembers: true, deleteChannels: true, addChannelMembers: true })],
    ["B member", f.bMember, caps({ addChannelMembers: true })],
  ];
  for (const [label, who, expected] of fromB) assert.deepEqual(await capabilities(who, f.b, f.bCopy), expected, `B's copy: ${label}`);
  // From the host's copy (H), the same people: E's copy is exactly as wide, never wider (disconnect is per copy).
  const fromH: Array<[string, { id: string }, ReturnType<typeof caps>]> = [
    ["H owner", f.hOwner, caps({ editChannelMetadata: true, archiveChannels: true, removeChannelMembers: true, changeChannelMemberRoles: true, federateChannels: true, addChannelMembers: true })],
    ["H admin", f.hAdmin, caps({ editChannelMetadata: true, archiveChannels: true, removeChannelMembers: true, changeChannelMemberRoles: true, federateChannels: true, addChannelMembers: true })],
    ["appointed", f.appointed, caps({ editChannelMetadata: true, archiveChannels: true, removeChannelMembers: true, addChannelMembers: true })],
    ["H member", f.hPerson, caps({ addChannelMembers: true })],
  ];
  for (const [label, who, expected] of fromH) assert.deepEqual(await capabilities(who, f.h, f.hCopy), expected, `H's copy: ${label}`);

  // Per target (the roster's canRemoveFromChannel on B's copy).
  const roster = async (who: { id: string }) => {
    const response = await http.as(who, f.b).get(`/api/channels/${f.bCopy}/members`);
    assert.equal(response.status, 200);
    return await response.json() as Roster;
  };
  const removable = (r: Roster) => ({
    bPerson: r.humans.find((x) => x.id === f.bPerson.id)?.canRemoveFromChannel,
    hPerson: r.humans.find((x) => x.id === f.hPerson.id)?.canRemoveFromChannel,
    hOwner: r.humans.find((x) => x.id === f.hOwner.id)?.canRemoveFromChannel,
    bAgent: r.agents.find((x) => x.id === f.bAgent.id)?.canRemoveFromChannel,
    hAgent: r.agents.find((x) => x.id === f.hAgent.id)?.canRemoveFromChannel,
  });
  assert.deepEqual(removable(await roster(f.hAdmin)), { bPerson: true, hPerson: true, hOwner: true, bAgent: true, hAgent: true });
  assert.deepEqual(removable(await roster(f.appointed)), { bPerson: true, hPerson: true, hOwner: true, bAgent: true, hAgent: true });
  assert.deepEqual(removable(await roster(f.bAdmin)), { bPerson: true, hPerson: false, hOwner: false, bAgent: true, hAgent: false });
  assert.deepEqual(removable(await roster(f.leftH)), { bPerson: false, hPerson: false, hOwner: false, bAgent: false, hAgent: false });
  assert.deepEqual(removable(await roster(f.bMember)), { bPerson: false, hPerson: false, hOwner: false, bAgent: false, hAgent: false });

  // SQL mirror: a roster's isManager (getComputedJointHumanPublicRowsForScopes)
  // is the same rule as the context's, on both copies.
  for (const [server, channelId] of [[f.b, f.bCopy], [f.h, f.hCopy]] as const) {
    const response = await http.as(server.id === f.h.id ? f.hOwner : f.bOwner, server).get(`/api/channels/${channelId}/members`);
    const body = await response.json() as Roster;
    const isManager = (id: string) => body.humans.find((x) => x.id === id)?.isManager;
    assert.deepEqual(
      { hOwner: isManager(f.hOwner.id), hAdmin: isManager(f.hAdmin.id), appointed: isManager(f.appointed.id), leftH: isManager(f.leftH.id), bAdmin: isManager(f.bAdmin.id), bOwner: isManager(f.bOwner.id) },
      { hOwner: true, hAdmin: true, appointed: true, leftH: false, bAdmin: false, bOwner: false },
      `isManager on ${server.name}`,
    );
  }
  for (const person of [f.hAdmin, f.appointed, f.leftH, f.bAdmin]) {
    const context = await runWithPersonSession({ userId: person.id, full: true }, () => resolveChannelActorContext(f.b.id, f.bCopy, "user", person.id));
    const sql = (await (await http.as(f.bOwner, f.b).get(`/api/channels/${f.bCopy}/members`)).json() as Roster).humans.find((x) => x.id === person.id)?.isManager;
    assert.equal(jointAuthorityManagesChannel(context!.jointAuthority!), sql, `context and SQL agree for ${person.id}`);
  }

  // The writes, from B's copy.
  const call = (who: { id: string }, path: string, method: string, body?: object) => http.as(who, f.b).request(path, {
    method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const status = async (p: Promise<Response>, expected: number, label: string) => {
    const response = await p;
    const text = await response.text();
    assert.equal(response.status, expected, `${label}: ${text}`);
    return text ? JSON.parse(text) as Record<string, any> : {};
  };
  // Edit: every copy follows.
  await status(call(f.hAdmin, `/api/channels/${f.bCopy}`, "PATCH", { description: "from Beacon, as Harbor's admin" }), 200, "H admin edits from B");
  const [hostRow] = await db.select({ description: channels.description }).from(channels).where(eq(channels.id, f.hCopy));
  assert.equal(hostRow!.description, "from Beacon, as Harbor's admin");
  await status(call(f.appointed, `/api/channels/${f.bCopy}`, "PATCH", { description: "appointed" }), 200, "appointed edits from B");
  for (const who of [f.leftH, f.bAdmin, f.bMember]) {
    await status(call(who, `/api/channels/${f.bCopy}`, "PATCH", { description: "nope" }), 403, "no host authority: no edit");
    await status(call(who, `/api/channels/${f.bCopy}/archive`, "POST", {}), 403, "no host authority: no archive");
  }
  // Roles: H owner/admin only, and they land on the host's copy.
  const promoted = await status(call(f.hAdmin, `/api/channels/${f.bCopy}/members/user/${f.dual.id}/role`, "PATCH", { role: "admin" }), 200, "H admin appoints from B");
  assert.equal(promoted.channelId, f.bCopy, "answered for the copy it named");
  const [appointment] = await db.select({ role: channelHumans.role }).from(channelHumans)
    .where(and(eq(channelHumans.channelId, f.hCopy), eq(channelHumans.userId, f.dual.id)));
  assert.equal(appointment?.role, "admin", "the appointment is on the host's copy");
  await status(call(f.hAdmin, `/api/channels/${f.bCopy}/members/user/${f.dual.id}/role`, "PATCH", { role: "member" }), 200, "and back");
  for (const who of [f.appointed, f.bAdmin, f.leftH]) {
    await status(call(who, `/api/channels/${f.bCopy}/members/user/${f.dual.id}/role`, "PATCH", { role: "admin" }), 403, "no roles without H owner/admin");
  }
  // External invites (federateChannels): the host's, from B as from H.
  const fromHost = await status(http.as(f.hAdmin, f.h).get(`/api/channels/${f.hCopy}/external-invites`), 200, "H admin lists from H");
  const fromEntry = await status(http.as(f.hAdmin, f.b).get(`/api/channels/${f.bCopy}/external-invites`), 200, "H admin lists from B");
  assert.deepEqual(fromEntry, fromHost);
  // Disconnect stays per copy: H's admin is only a member of B.
  await status(call(f.hAdmin, `/api/channels/${f.bCopy}/disconnect`, "POST", {}), 403, "host authority never disconnects B");
  // Archive and unarchive, from B, for every copy.
  await status(call(f.hAdmin, `/api/channels/${f.bCopy}/archive`, "POST", {}), 200, "H admin archives from B");
  const archived = await db.select({ id: channels.id, archivedAt: channels.archivedAt }).from(channels).where(inArray(channels.id, [f.hCopy, f.bCopy]));
  assert.ok(archived.every((row) => row.archivedAt !== null), "both copies archived");
  await status(call(f.appointed, `/api/channels/${f.bCopy}/unarchive`, "POST", {}), 200, "appointed unarchives from B");

  // Removal. Host authority from B removes anyone, the whole membership.
  await status(call(f.hAdmin, `/api/channels/${f.bCopy}/members/agent/${f.hAgent.id}`, "DELETE"), 200, "H admin removes H's agent from B");
  assert.equal(await isChannelAgent(f.hCopy, f.hAgent.id), false);
  await status(call(f.hAdmin, `/api/channels/${f.bCopy}/members/user/${f.hPerson.id}`, "DELETE"), 200, "H admin removes an H person from B");
  assert.equal(await canUserAccessChannel(f.hCopy, f.hPerson.id, asServerId(f.h.id)), false);
  // Rule 2: B's admin, B's own people only.
  await status(call(f.bAdmin, `/api/channels/${f.bCopy}/members/user/${f.hOwner.id}`, "DELETE"), 403, "B admin cannot remove H's owner");
  await status(call(f.bAdmin, `/api/channels/${f.bCopy}/members/agent/${f.bAgent.id}`, "DELETE"), 200, "B admin removes B's agent");
  const gone = await status(call(f.bAdmin, `/api/channels/${f.bCopy}/members/user/${f.bPerson.id}`, "DELETE"), 200, "B admin removes a B-only person");
  assert.equal(gone.stillInChannel, undefined);
  assert.equal(await canUserAccessChannel(f.bCopy, f.bPerson.id, asServerId(f.b.id)), false);
  const kept = await status(call(f.bAdmin, `/api/channels/${f.bCopy}/members/user/${f.dual.id}`, "DELETE"), 200, "B admin removes B's side of a person also in through H");
  assert.deepEqual(kept.stillInChannel?.through, [{ id: f.h.id, name: "Harbor" }]);
  assert.match(kept.stillInChannel?.text, /is still in the channel through Harbor\./u);
  assert.equal(await canUserAccessChannel(f.hCopy, f.dual.id, asServerId(f.h.id)), true, "still in through H");
  // In the channel through B's copy too: J membership is one; only B's source ended.
  assert.equal(await canUserAccessChannel(f.bCopy, f.dual.id, asServerId(f.b.id)), true, "and still sees it from B's copy");
  // A second removal of B's side ends nothing more: same answer, no second audit row.
  const auditCount = async () => (await db.select({ metadata: integrationAuditEvents.metadata }).from(integrationAuditEvents)
    .where(eq(integrationAuditEvents.eventType, "channel.member_removed")))
    .filter((row) => JSON.stringify((row.metadata as Record<string, unknown>).keptThroughServerIds) === JSON.stringify([f.h.id])).length;
  const before = await auditCount();
  const again = await status(call(f.bAdmin, `/api/channels/${f.bCopy}/members/user/${f.dual.id}`, "DELETE"), 200, "B's side again");
  assert.deepEqual(again.stillInChannel?.through, [{ id: f.h.id, name: "Harbor" }]);
  assert.equal(await auditCount(), before, "nothing ended, nothing audited");
  // Audit: where host-copy removals are recorded, with the entry and the basis.
  const audits = await db.select({ metadata: integrationAuditEvents.metadata }).from(integrationAuditEvents)
    .where(eq(integrationAuditEvents.eventType, "channel.member_removed"));
  const metadata = audits.map((row) => row.metadata as Record<string, unknown>).filter((row) => row.jointChannelId === f.jointId);
  assert.ok(metadata.some((row) => row.initiatingServerId === f.b.id && row.jointAuthority === "host_owner_admin" && row.reason === "removed_by_admin"),
    `H admin's removal from B is audited as the host's owner/admin: ${JSON.stringify(metadata)}`);
  assert.ok(metadata.some((row) => row.initiatingServerId === f.b.id && row.jointAuthority === "entry_owner_admin" && !row.keptThroughServerIds));
  assert.ok(metadata.some((row) => row.jointAuthority === "entry_owner_admin" && JSON.stringify(row.keptThroughServerIds) === JSON.stringify([f.h.id])));
});

test("only the person's own full session carries host authority: device session, assistant, owner dispatch, agent and App credentials get nothing new", async ({ app, db, seed }) => {
  installFakeIo(app.app);
  const f = await hostFollowsFixture(db, seed);
  const context = (session: Parameters<typeof runWithPersonSession>[0] | null, fn?: <T>(inner: () => T) => T) => {
    const resolve = () => resolveChannelActorContext(f.b.id, f.bCopy, "user", f.hAdmin.id);
    const inner = fn ? () => fn(resolve) : resolve;
    return session ? runWithPersonSession(session, inner) : inner();
  };
  const hostCaps = (c: Awaited<ReturnType<typeof resolveChannelActorContext>>) =>
    ["editChannelMetadata", "archiveChannels", "changeChannelMemberRoles", "federateChannels"].map((capability) => channelActorHasCapability(c!, capability as never));
  assert.deepEqual(hostCaps(await context({ userId: f.hAdmin.id, full: true })), [true, true, true, true], "their own full session");
  // No request context (a service called directly, a background job, a socket handler).
  assert.deepEqual(hostCaps(await context(null)), [false, false, false, false], "no session");
  // Their personal assistant acting as them (requireAuth runs it as NOT_A_PERSONS_OWN_SESSION).
  assert.deepEqual(hostCaps(await context(NOT_A_PERSONS_OWN_SESSION)), [false, false, false, false], "assistant as owner");
  // A device login's session.
  assert.deepEqual(hostCaps(await context({ userId: f.hAdmin.id, full: false })), [false, false, false, false], "device session");
  // A confirmed card's dispatch inside their own session.
  assert.deepEqual(hostCaps(await context({ userId: f.hAdmin.id, full: true }, (inner) => runInOwnerDispatch(randomUUID(), inner))), [false, false, false, false], "owner dispatch");
  // Someone else's session.
  assert.deepEqual(hostCaps(await context({ userId: f.bAdmin.id, full: true })), [false, false, false, false], "another person's session");

  const patch = (token: string, server: string, path: string, body: object) => fetch(`${app.baseUrl}${path}`, {
    method: "PATCH", headers: { Authorization: `Bearer ${token}`, "X-Server-Id": server, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  // HTTP: a device session is refused on channel routes outright.
  process.env.JWT_SECRET ||= "test-jwt-secret";
  const device = await createSession(await proofForDeviceLogin(f.hAdmin.id, null), undefined, { scope: "device" });
  const deviceToken = signAccessToken(f.hAdmin.id, device.familyId);
  const deviceAnswer = await patch(deviceToken, f.b.id, `/api/channels/${f.bCopy}`, { description: "device" });
  assert.equal(deviceAnswer.status, 403);
  assert.equal(((await deviceAnswer.json()) as { code: string }).code, "device_session_not_allowed");
  // Their own full session on the same route: allowed.
  const own = await signInForTest(f.hAdmin.id);
  assert.equal((await patch(own.token, f.b.id, `/api/channels/${f.bCopy}`, { description: "own" })).status, 200);
  // Their personal assistant's key, as them: refused before any handler (not an owner action).
  await db.insert(featureFlags).values({ key: PERSONAL_ASSISTANT_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  const assistant = await createAgent(f.b.id, `assistant-${randomUUID().slice(0, 6)}`, { runtime: "external", model: "external", kind: "personal_assistant" });
  await db.update(agents).set({ assistantOwnerUserId: f.hAdmin.id }).where(eq(agents.id, assistant.id));
  const assistantKey = (await mintAgentCredential({ agentId: assistant.id, scopes: ["read", "send"], issuedVia: "human", createdByUserId: f.hAdmin.id, name: "hf" })).apiKey;
  const asAssistant = await patch(assistantKey, f.b.id, `/api/channels/${f.bCopy}`, { description: "assistant" });
  assert.notEqual(asAssistant.status, 200, "an assistant gets nothing new");
  const [row] = await db.select({ description: channels.description }).from(channels).where(eq(channels.id, f.hCopy));
  assert.equal(row!.description, "own");
  // An agent of theirs on B (an agent key, an agent actor): an agent belongs to one server; host standing never follows it.
  const theirAgent = await createAgent(f.b.id, `theirs-${randomUUID().slice(0, 6)}`, { runtime: "codex", creatorType: "user", creatorId: f.hAdmin.id });
  await addAgent(f.bCopy, theirAgent.id);
  const agentKey = (await mintAgentCredential({ agentId: theirAgent.id, scopes: ["channels"], issuedVia: "computer", createdByUserId: null, name: "hf-agent" })).apiKey;
  const agentRemove = await fetch(`${app.baseUrl}/internal/agent-api/channels/${f.bCopy}/members`, {
    method: "DELETE", headers: { Authorization: `Bearer ${agentKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ userId: f.hPerson.id }),
  });
  assert.equal(agentRemove.status, 403, await agentRemove.text());
  assert.equal(await canUserAccessChannel(f.hCopy, f.hPerson.id, asServerId(f.h.id)), true);
});

test("SSO: a host-SSO-managed person acting from another server's copy needs a session the host's SSO accepts", async ({ app, db, seed }) => {
  installFakeIo(app.app);
  const f = await hostFollowsFixture(db, seed);
  for (const key of [SERVER_SSO_FEATURE_FLAG_KEY, SERVER_SSO_REQUIRED_FEATURE_FLAG_KEY]) {
    await db.insert(featureFlags).values({ key, randomizationUnit: "server", salt: "test", defaultEnabled: true })
      .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  }
  const domain = `harbor-${randomUUID().slice(0, 8)}.test`;
  await db.update(users).set({ email: `hadmin@${domain}` }).where(eq(users.id, f.hAdmin.id));
  const [connection] = await db.insert(serverSsoConnections).values({
    serverId: f.h.id, protocol: "oidc", status: "active", displayName: "Harbor", required: true,
    config: { protocol: "oidc", issuer: "https://harbor.example", clientId: "raft" },
  }).returning();
  await db.insert(serverSsoDomains).values({ serverId: f.h.id, domain, verificationToken: randomUUID(), verifiedAt: new Date() });
  forgetSsoRequirementCache();
  const session = await signInForTest(f.hAdmin.id);
  const patch = () => fetch(`${app.baseUrl}/api/channels/${f.bCopy}`, {
    method: "PATCH", headers: { Authorization: `Bearer ${session.token}`, "X-Server-Id": f.b.id, "Content-Type": "application/json" },
    body: JSON.stringify({ description: "sso" }),
  });
  const refused = await patch();
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { code: string }).code, "SSO_REQUIRED", "from B's copy, without an H-satisfying session");
  await db.update(sessionFamilies).set({ ssoConnectionId: connection!.id, ssoAuthenticatedAt: new Date() }).where(eq(sessionFamilies.id, session.familyId));
  forgetSsoRequirementCache();
  assert.equal((await patch()).status, 200, "with one");
});

test("private joint channel: host authority from another copy only for a channel the person can see; no wider than the host's copy", async ({ app, db, seed }) => {
  installFakeIo(app.app);
  const f = await hostFollowsFixture(db, seed);
  // outsider: H admin and B member, not in the channel.
  const outsider = await seed.human();
  const { addMember } = await import("../services/serverService");
  await addMember(f.h.id, outsider.id);
  await addMember(f.b.id, outsider.id);
  await setRole(db, f.h.id, outsider.id, "admin");
  const http = createHttpClient(app.baseUrl);
  for (const [server, channelId] of [[f.h, f.hCopy], [f.b, f.bCopy]] as const) {
    const client = http.as(outsider, server);
    assert.equal((await client.get(`/api/channels/${channelId}`)).status, 404, `cannot see it from ${server.name}`);
    for (const [path, method, body] of [[``, "PATCH", { description: "x" }], [`/archive`, "POST", {}], [`/members/user/${f.bPerson.id}`, "DELETE", undefined],
      [`/members/user/${f.bPerson.id}/role`, "PATCH", { role: "admin" }], [`/external-invites`, "GET", undefined]] as const) {
      const response = await client.request(`/api/channels/${channelId}${path}`, { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
      assert.equal(response.status, 404, `${method} ${path} from ${server.name}: ${await response.text()}`);
    }
  }
  // The one thing H's copy allows an H owner/admin outside it (an archived
  // copy with nobody from H left: unarchive, rejoining them) has no E-copy
  // counterpart: from B's copy, nothing, even while the host side is empty.
  await db.update(channels).set({ archivedAt: new Date() }).where(inArray(channels.id, [f.hCopy, f.bCopy]));
  const onB = await runWithPersonSession({ userId: outsider.id, full: true }, () => resolveChannelActorContext(f.b.id, f.bCopy, "user", outsider.id));
  assert.equal(onB!.canAccessChannel, false);
  assert.deepEqual(CHANNEL_MANAGEMENT_CAPABILITIES.filter((capability) => channelActorHasCapability(onB!, capability)), []);
  assert.equal(onB!.jointAuthority!.personHost, undefined);
});

test("guests and a left host member get nothing from either copy", async ({ app, db, seed }) => {
  installFakeIo(app.app);
  const f = await hostFollowsFixture(db, seed);
  const leftOnB = await runWithPersonSession({ userId: f.leftH.id, full: true }, () => resolveChannelActorContext(f.b.id, f.bCopy, "user", f.leftH.id));
  assert.equal(leftOnB!.jointAuthority!.personHost, undefined, "an appointment held by someone who left H gives nothing");
  assert.equal(await resolveChannelActorContext(f.h.id, f.hCopy, "user", f.leftH.id), null, "and they have no H context at all");
  // A guest context (a Guest of H bound to H's copy) manages nothing, whatever its other standing.
  const guest = await runWithPersonSession({ userId: f.hAdmin.id, full: true }, () => resolveChannelActorContext(f.b.id, f.bCopy, "user", f.hAdmin.id));
  assert.deepEqual(MANAGEMENT.filter((capability) => channelActorHasCapability({ ...guest!, serverRole: "guest" }, capability)), []);
});

test("step-up: no host-copy channel action demands a second factor today, so E's copy demands none either (revisit both together)", () => {
  // stepUpGate.ts STEP_UP_ACTIONS is the list of sensitive actions; if a
  // joint channel action joins it, the demand must apply from every copy
  // (#wg-rbac:#133): extend this test with the E-copy case.
  assert.deepEqual(Object.keys(STEP_UP_ACTIONS).filter((action) => /channel|joint|member|invite|archive/u.test(action)), []);
});

test("a Guest of the host: host authority from B removes it through the host's copy, ending its seat; B's admin cannot", async ({ app, db, seed }) => {
  installFakeIo(app.app);
  const f = await hostFollowsFixture(db, seed);
  const guest = await seed.human();
  await seedBoundGuest({ serverId: f.h.id, userId: guest.id, channelId: f.hCopy });
  await db.transaction(async (tx) => {
    const mirror = await prepareJointHumanMembershipMirror(tx, { channelIds: [f.hCopy] }, "join");
    await mirror.apply([guest.id], { actorUserId: f.hOwner.id });
  });
  assert.equal(await canUserAccessChannel(f.hCopy, guest.id, asServerId(f.h.id)), true);
  const http = createHttpClient(app.baseUrl);
  const remove = (who: { id: string }) => http.as(who, f.b).request(`/api/channels/${f.bCopy}/members/user/${guest.id}`, { method: "DELETE" });
  assert.equal((await remove(f.bAdmin)).status, 403, "not B's person");
  const removed = await remove(f.hAdmin);
  assert.equal(removed.status, 200, await removed.text());
  const seat = await db.select().from(serverMembers).where(and(eq(serverMembers.serverId, f.h.id), eq(serverMembers.userId, guest.id)));
  assert.deepEqual(seat, [], "the Guest's host seat ended with it, as from the host's copy");
});
