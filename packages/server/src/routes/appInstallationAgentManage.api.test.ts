import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { seedBoundGuest } from "../test/guestFixture";
import type { Database } from "../db/index";
import { agents, featureFlags, oauthAccessTokens, oauthAppPermissionRevisions, oauthClientInstalls, oauthClients, oauthUserConsents, serverMembers, users } from "../db/schema";
import { OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { createOAuthClient } from "../services/oauthService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";

const test = createApiTest({ skipAuthRateLimit: true });

test("installation checks current Agent edit authority without revealing hidden Agents", async ({ app, db, seed }) => {
  const owner = await seed.human(), creator = await seed.human(), other = await seed.human();
  const server = await seed.server({ owner, members: [creator, other] });
  const foreign = await seed.server({ owner });
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Manage fixture", clientId: `manage-${suffix}` });
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: ["server", "agent"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["server", "agent"], outboundCurrentEvents: [] }).where(eq(oauthClients.id, client.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["server", "agent"], grantRevision: 1 }).returning();
  const mint = async (groups: string[]) => { const result = await mintAppInstallationCredential({ clientId: client.client.id, installationId: install!.id, requestedGroups: groups }); assert.ok(result); return result.token; };
  const token = await mint(["server", "agent"]), serverOnly = await mint(["server"]), agentOnly = await mint(["agent"]);
  for (const human of [owner, creator, other]) {
    await db.insert(oauthAccessTokens).values({ clientId: client.client.id, userId: human.id, principalType: "human", serverId: server.id, tokenHash: randomUUID(), scopes: ["openid"], expiresAt: new Date("2020-01-01T00:00:00Z") });
    await db.insert(oauthUserConsents).values({ clientId: client.client.id, userId: human.id, serverId: server.id, scopes: ["openid"], source: "login" });
  }
  const [ordinary] = await db.insert(agents).values({ serverId: server.id, name: `ordinary-${suffix}`, creatorType: "user", creatorId: creator.id }).returning();
  const [foreignAgent] = await db.insert(agents).values({ serverId: foreign.id, name: `foreign-${suffix}`, creatorType: "user", creatorId: owner.id }).returning();
  const [assistant] = await db.insert(agents).values({ serverId: server.id, name: `assistant-${suffix}`, creatorType: "user", creatorId: creator.id, assistantOwnerUserId: creator.id }).returning();
  const [hiddenBot] = await db.insert(agents).values({ serverId: server.id, name: `hidden-${suffix}`, creatorType: "user", creatorId: owner.id, managedByAppInstallId: install!.id }).returning();
  const read = (sub: string, agentId: string, credential = token) => fetch(`${app.baseUrl}/api/app-installation/members/${sub}/agents/${agentId}/manage`, { headers: { Authorization: `Bearer ${credential}` } });
  const result = async (sub: string, id: string) => { const res = await read(sub, id); return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") }; };
  const no = { status: 200, body: { allowed: false }, cache: "private, no-store" };
  const yes = { status: 200, body: { allowed: true }, cache: "private, no-store" };
  assert.deepEqual(await result(owner.id, ordinary!.id), yes, "Server owner may edit");
  assert.deepEqual(await result(creator.id, ordinary!.id), yes, "human creator may edit while a member");
  assert.deepEqual(await result(creator.id.toUpperCase(), ordinary!.id), yes, "UUID casing does not change creator authority");
  assert.deepEqual(await result(other.id, ordinary!.id), no);
  assert.deepEqual(await result(creator.id, assistant!.id), no, "even its owner cannot reveal a personal assistant to an App");
  assert.deepEqual(await result(owner.id, assistant!.id), no);
  assert.deepEqual(await result(owner.id, foreignAgent!.id), no);
  assert.deepEqual(await result(owner.id, hiddenBot!.id), no, "an inactive App Bot is not in the directory");
  assert.deepEqual(await result(owner.id, randomUUID()), no);
  assert.deepEqual(await result(owner.id, "not-a-uuid"), no);
  assert.deepEqual(await result(randomUUID(), ordinary!.id), no);
  assert.equal((await read(owner.id, ordinary!.id, serverOnly)).status, 403);
  assert.equal((await read(owner.id, ordinary!.id, agentOnly)).status, 403);
  assert.equal((await read(owner.id, ordinary!.id, "invalid")).status, 401);
  await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, other.id)));
  assert.deepEqual(await result(other.id, ordinary!.id), yes);
  await db.update(serverMembers).set({ role: "member" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, other.id)));
  assert.deepEqual(await result(other.id, ordinary!.id), no);
  await seedBoundGuest({ serverId: server.id, userId: creator.id });
  assert.deepEqual(await result(creator.id, ordinary!.id), no, "the Agent router refuses guests even when they created it");
  await db.update(serverMembers).set({ role: "member", guestChannelId: null }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, creator.id)));
  await db.update(oauthUserConsents).set({ revokedAt: new Date() }).where(and(eq(oauthUserConsents.clientId, client.client.id), eq(oauthUserConsents.userId, creator.id)));
  assert.deepEqual(await result(creator.id, ordinary!.id), no);
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, owner.id));
  assert.deepEqual(await result(owner.id, ordinary!.id), no);
  await db.update(users).set({ retiredAt: null }).where(eq(users.id, owner.id));
  await db.update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, ordinary!.id));
  assert.deepEqual(await result(owner.id, ordinary!.id), no);
});

/** The kill switch oauth_account_login on for everyone. */
async function accountLoginOn(db: Database) {
  const values = { enabled: true, killSwitch: false, defaultEnabled: true };
  await db.insert(featureFlags).values({ key: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, randomizationUnit: "user", salt: "agent-manage-test", ...values })
    .onConflictDoUpdate({ target: featureFlags.key, set: values });
}

// #proj-apps:#98 (Tenny 4b40cf36, Warden ff6cf8dd): an account-mode App with
// only `agent` may ask whether the person who signed in to it for every
// Server can manage an Agent it sees; everyone else gets the no-`server` 403.
test("account mode with only agent: the signed-in person's own manage decision; everyone else gets today's refusal", async ({ app, db, seed }) => {
  const owner = await seed.human(), person = await seed.human(), stranger = await seed.human(), bound = await seed.human(), guest = await seed.human();
  const server = await seed.server({ owner, members: [person, stranger, bound, guest] });
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Own manage fixture", clientId: `own-manage-${suffix}` });
  // This Server approved only `agent` (Stamp's 76 installations on 11-24).
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: ["agent"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["agent"], outboundCurrentEvents: [] }).where(eq(oauthClients.id, client.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["agent"], grantRevision: 1 }).returning();
  const credential = await mintAppInstallationCredential({ clientId: client.client.id, installationId: install!.id, requestedGroups: ["agent"] });
  assert.ok(credential);
  await accountLoginOn(db);
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: `own-manage-${suffix}`, creatorType: "user", creatorId: owner.id }).returning();
  const login = async (userId: string, serverId: string | null) => {
    await db.insert(oauthAccessTokens).values({ clientId: client.client.id, userId, principalType: "human", serverId, tokenHash: randomUUID(), scopes: ["openid"], expiresAt: new Date("2020-01-01T01:00:00Z") });
    await db.insert(oauthUserConsents).values({ clientId: client.client.id, userId, serverId, scopes: ["openid"], source: "login" });
  };
  const manage = async (sub: string, agentId = agent!.id) => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/members/${sub}/agents/${agentId}/manage`, { headers: { Authorization: `Bearer ${credential.token}` } });
    return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") };
  };
  const refused = { status: 403, body: { error: "Installation credential lacks server read authority", code: "forbidden", errorCode: "forbidden" }, cache: "private, no-store" };
  const no = { status: 200, body: { allowed: false }, cache: "private, no-store" };
  const yes = { status: 200, body: { allowed: true }, cache: "private, no-store" };

  // Server mode: today's answer, signed in or not.
  await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, bound.id)));
  await login(bound.id, server.id);
  assert.deepEqual(await manage(bound.id), refused, "server mode still needs the group");

  await db.update(oauthClients).set({ loginMode: "account" }).where(eq(oauthClients.id, client.client.id));
  await login(person.id, null);
  await login(guest.id, null);
  await seedBoundGuest({ serverId: server.id, userId: guest.id });

  // The signed-in person: Raft's current editAgents decision, both ways.
  assert.deepEqual(await manage(person.id), no, "a member who did not create it");
  await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  assert.deepEqual(await manage(person.id), yes, "an admin, reread live");
  assert.deepEqual(await manage(person.id, randomUUID()), no, "an Agent the App can't see is still just false");

  // Everyone else: byte for byte the no-`server` refusal.
  assert.deepEqual(await manage(stranger.id), refused, "a member who never signed in");
  assert.deepEqual(await manage(bound.id), refused, "a login bound to this Server only");
  assert.deepEqual(await manage(guest.id), refused, "a guest, even signed in for every Server");
  assert.deepEqual(await manage(randomUUID()), refused, "not a member at all");
  assert.deepEqual(await manage("not-a-uuid"), refused);

  // Revoking consent ends it at once.
  await db.update(oauthUserConsents).set({ revokedAt: new Date() }).where(and(eq(oauthUserConsents.clientId, client.client.id), eq(oauthUserConsents.userId, person.id)));
  assert.deepEqual(await manage(person.id), refused, "consent revoked");
});
