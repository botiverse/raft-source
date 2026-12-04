import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { seedBoundGuest } from "../test/guestFixture";
import type { Database } from "../db/index";
import { agents, featureFlagRules, featureFlags, oauthAccessTokens, oauthAppPermissionRevisions, oauthClientInstalls, oauthClients, oauthUserConsents, serverMembers, users } from "../db/schema";
import { OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { createOAuthClient } from "../services/oauthService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { addMember, removeMember } from "../services/serverService";

const test = createApiTest({ skipAuthRateLimit: true });

/** The kill switch oauth_account_login for everyone: on (enabled, default on), or off with its kill switch, the runbook's rollback. */
async function setAccountLogin(db: Database, on: boolean) {
  const values = { enabled: true, killSwitch: !on, defaultEnabled: true };
  await db.insert(featureFlags).values({ key: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, randomizationUnit: "user", salt: "member-role-test", ...values })
    .onConflictDoUpdate({ target: featureFlags.key, set: values });
}

test("installation can read only current roles of its own App's signed-in consenting humans", async ({ app, db, seed }) => {
  const owner = await seed.human(), person = await seed.human(), never = await seed.human();
  const server = await seed.server({ owner, members: [person, never] });
  const other = await seed.server({ owner, members: [person] });
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Role fixture", clientId: `role-${suffix}`, allowedScopes: ["openid", "profile"] });
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: ["server", "agent"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["server", "agent"], outboundCurrentEvents: [] }).where(eq(oauthClients.id, client.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["server", "agent"], approvedScopes: ["openid", "profile"], grantRevision: 1 }).returning();
  const [otherInstall] = await db.insert(oauthClientInstalls).values({ serverId: other.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["server", "agent"], approvedScopes: ["openid", "profile"], grantRevision: 1 }).returning();
  const mint = async (installationId: string, groups: string[]) => {
    const value = await mintAppInstallationCredential({ clientId: client.client.id, installationId, requestedGroups: groups });
    assert.ok(value); return value.token;
  };
  const token = await mint(install!.id, ["server"]), foreignToken = await mint(otherInstall!.id, ["server"]), noServer = await mint(install!.id, ["agent"]);
  const read = (sub: string, credential = token) => fetch(`${app.baseUrl}/api/app-installation/members/${sub}/role`, { headers: { Authorization: `Bearer ${credential}` } });
  const response = async (sub: string, credential = token) => { const result = await read(sub, credential); return { status: result.status, body: await result.json(), cache: result.headers.get("cache-control") }; };
  const none = { status: 200, body: { role: null }, cache: "private, max-age=60" };
  assert.deepEqual(await response(never.id), none);
  const otherClient = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Other fixture", clientId: `other-${suffix}` });
  await db.insert(oauthAccessTokens).values({ clientId: otherClient.client.id, userId: never.id, principalType: "human", serverId: server.id, tokenHash: randomUUID(), scopes: ["openid"], expiresAt: new Date(Date.now() + 1000) });
  await db.insert(oauthUserConsents).values({ clientId: otherClient.client.id, userId: never.id, serverId: server.id, scopes: ["openid"], source: "login" });
  assert.deepEqual(await response(never.id), none, "a login to a different App must not grant this App a lookup");
  assert.deepEqual(await response(randomUUID()), none);
  assert.deepEqual(await response("not-a-uuid"), none);
  assert.equal((await read(person.id, "invalid")).status, 401);
  assert.equal((await read(person.id, noServer)).status, 403);

  // Exercise the actual human code-exchange path; the one-hour login token is
  // not used by the installation reader and need not remain unexpired.
  const bearer = await tokenForHuman(person.email);
  const auth = await fetch(`${app.baseUrl}/api/oauth/authorize/human`, { method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }, body: JSON.stringify({ clientId: client.client.clientId, serverId: server.id, scopes: ["openid"] }) });
  assert.equal(auth.status, 200, await auth.clone().text());
  const { code } = await auth.json() as { code: string };
  const exchange = await fetch(`${app.baseUrl}/api/oauth/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientId: client.client.clientId, clientSecret: client.clientSecret, grantType: "authorization_code", code }) });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  assert.deepEqual(await response(person.id), { status: 200, body: { role: "member" }, cache: "private, max-age=60" });
  assert.deepEqual(await response(person.id, foreignToken), none, "a login on another Server cannot bootstrap a Server-mode identity");
  await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  assert.deepEqual((await response(person.id)).body, { role: "admin" }, "role is reread, not cached at login");
  await db.update(oauthAccessTokens).set({ expiresAt: new Date("2020-01-01T00:00:00Z") }).where(and(eq(oauthAccessTokens.clientId, client.client.id), eq(oauthAccessTokens.userId, person.id)));
  assert.deepEqual((await response(person.id)).body, { role: "admin" }, "expiration is not user revocation");
  await db.update(oauthUserConsents).set({ revokedAt: new Date() }).where(and(eq(oauthUserConsents.clientId, client.client.id), eq(oauthUserConsents.userId, person.id)));
  assert.deepEqual(await response(person.id), none);
  await db.update(oauthAccessTokens).set({ revokedAt: new Date() }).where(and(eq(oauthAccessTokens.clientId, client.client.id), eq(oauthAccessTokens.userId, person.id)));
  // Preview-only re-consent does not turn the revoked historical token into a login.
  await db.update(oauthUserConsents).set({ revokedAt: null, source: "preview_prompt" }).where(and(eq(oauthUserConsents.clientId, client.client.id), eq(oauthUserConsents.userId, person.id)));
  assert.deepEqual(await response(person.id), none);
  await db.update(oauthAccessTokens).set({ revokedAt: null }).where(and(eq(oauthAccessTokens.clientId, client.client.id), eq(oauthAccessTokens.userId, person.id)));
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, person.id));
  assert.deepEqual(await response(person.id), none);
  await db.update(users).set({ retiredAt: null }).where(eq(users.id, person.id));
  await removeMember(server.id, person.id);
  assert.deepEqual(await response(person.id), none);
  await addMember(server.id, person.id);
  assert.deepEqual(await response(person.id), none, "rejoining alone must not revive a revoked login");
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.id, install!.id));
  assert.equal((await read(person.id)).status, 401, "installation failures are not user-level misses");
});

test("account-mode sign-in is scoped to the installation and excludes guests and revoked consent", async ({ app, db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Account role fixture", clientId: `account-role-${suffix}` });
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: ["server"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id }).returning();
  await db.update(oauthClients).set({ loginMode: "account", outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["server"], outboundCurrentEvents: [] }).where(eq(oauthClients.id, client.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["server"], grantRevision: 1 }).returning();
  const credential = await mintAppInstallationCredential({ clientId: client.client.id, installationId: install!.id, requestedGroups: ["server"] });
  assert.ok(credential);
  await setAccountLogin(db, true);
  const read = async () => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/members/${person.id}/role`, { headers: { Authorization: `Bearer ${credential.token}` } });
    assert.equal(res.status, 200); return await res.json();
  };
  const before = new Date("2020-01-01T00:00:00Z"), expires = new Date("2020-01-01T01:00:00Z");
  await db.insert(oauthAccessTokens).values({ clientId: client.client.id, userId: person.id, principalType: "human", serverId: null, tokenHash: randomUUID(), scopes: ["openid"], createdAt: before, expiresAt: expires });
  await db.insert(oauthUserConsents).values({ clientId: client.client.id, userId: person.id, serverId: null, scopes: ["openid"], source: "login", grantedAt: before });
  assert.deepEqual(await read(), { role: "member" });
  await seedBoundGuest({ serverId: server.id, userId: person.id });
  assert.deepEqual(await read(), { role: null }, "account-mode does not grant guests an audience");
  await db.update(serverMembers).set({ role: "admin", guestChannelId: null }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  assert.deepEqual(await read(), { role: "admin" });
  await db.update(oauthUserConsents).set({ revokedAt: new Date() }).where(and(eq(oauthUserConsents.clientId, client.client.id), eq(oauthUserConsents.userId, person.id)));
  assert.deepEqual(await read(), { role: null });
});

test("kill switch off for the person: their account-mode login answers role and Agent checks as no login; a login bound to this Server does not read it", async ({ app, db, seed }) => {
  const owner = await seed.human(), person = await seed.human(), stranger = await seed.human(), bound = await seed.human(), both = await seed.human();
  const server = await seed.server({ owner, members: [person, stranger, bound, both] });
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Kill switch fixture", clientId: `kill-role-${suffix}` });
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: ["server", "agent"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["server", "agent"], outboundCurrentEvents: [] }).where(eq(oauthClients.id, client.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["server", "agent"], grantRevision: 1 }).returning();
  const credential = await mintAppInstallationCredential({ clientId: client.client.id, installationId: install!.id, requestedGroups: ["server", "agent"] });
  assert.ok(credential);
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: `kill-agent-${suffix}`, creatorType: "user", creatorId: owner.id }).returning();
  // Admins, so the Agent check can say yes.
  for (const human of [person, bound, both]) {
    await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, human.id)));
  }
  const login = async (userId: string, serverId: string | null) => {
    await db.insert(oauthAccessTokens).values({ clientId: client.client.id, userId, principalType: "human", serverId, tokenHash: randomUUID(), scopes: ["openid"], expiresAt: new Date(Date.now() + 3_600_000) });
    await db.insert(oauthUserConsents).values({ clientId: client.client.id, userId, serverId, scopes: ["openid"], source: "login" });
  };
  // Before the switch, `bound` and `both` sign in on this Server; after it,
  // `person` and `both` sign in for every Server. `stranger` never signs in.
  await login(bound.id, server.id);
  await login(both.id, server.id);
  await db.update(oauthClients).set({ loginMode: "account" }).where(eq(oauthClients.id, client.client.id));
  await login(person.id, null);
  await login(both.id, null);
  const response = async (path: string) => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/members/${path}`, { headers: { Authorization: `Bearer ${credential.token}` } });
    return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") };
  };
  const role = (sub: string) => response(`${sub}/role`);
  const manage = (sub: string) => response(`${sub}/agents/${agent!.id}/manage`);
  const noRole = { status: 200, body: { role: null }, cache: "private, max-age=60" };
  const notAllowed = { status: 200, body: { allowed: false }, cache: "private, no-store" };
  const admin = { status: 200, body: { role: "admin" }, cache: "private, max-age=60" };
  const allowed = { status: 200, body: { allowed: true }, cache: "private, no-store" };
  assert.deepEqual(await role(stranger.id), noRole, "witness: no login");
  assert.deepEqual(await manage(stranger.id), notAllowed, "witness: no login");

  await setAccountLogin(db, false);
  assert.deepEqual(await role(person.id), await role(stranger.id), "off: the same answer as no login");
  assert.deepEqual(await role(person.id), noRole);
  assert.deepEqual(await manage(person.id), notAllowed);
  for (const human of [bound, both]) {
    assert.deepEqual(await role(human.id), admin, "a login bound to this Server does not read the switch");
    assert.deepEqual(await manage(human.id), allowed);
  }

  await setAccountLogin(db, true);
  assert.deepEqual(await role(person.id), admin, "on: the login for every Server answers");
  assert.deepEqual(await manage(person.id), allowed);

  // Off for these people only (a user deny rule), on for everyone else.
  const [rule] = await db.insert(featureFlagRules).values({ flagKey: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, stage: "user", decision: "deny", values: [person.id, both.id] }).returning();
  assert.deepEqual(await role(person.id), noRole, "the switch is read for the person");
  assert.deepEqual(await manage(person.id), notAllowed);
  assert.deepEqual(await role(both.id), admin, "with both logins, the one bound to this Server applies");
  assert.deepEqual(await manage(both.id), allowed);
  await db.delete(featureFlagRules).where(eq(featureFlagRules.id, rule!.id));
  assert.deepEqual(await role(person.id), admin, "turning it back on restores the answer");
});

// #proj-apps:#98 (Tenny, #proj-stamp:#127 3b7ae5b7): an account-mode App reads
// the role of a person who signed in to it for every Server without the
// `server` group; for everyone else the answer is today's no-`server` refusal.
test("account mode without the server group: only a signed-in person's own role; everyone else gets today's refusal", async ({ app, db, seed }) => {
  const owner = await seed.human(), person = await seed.human(), stranger = await seed.human(), bound = await seed.human(), guest = await seed.human();
  const server = await seed.server({ owner, members: [person, stranger, bound, guest] });
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Own role fixture", clientId: `own-role-${suffix}` });
  // The App asks for both groups; this Server approved only `agent` (Stamp's 76 installations on 11-24).
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: ["agent"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["agent"], outboundCurrentEvents: [] }).where(eq(oauthClients.id, client.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["agent"], grantRevision: 1 }).returning();
  const credential = await mintAppInstallationCredential({ clientId: client.client.id, installationId: install!.id, requestedGroups: ["agent"] });
  assert.ok(credential);
  await setAccountLogin(db, true);
  const login = async (userId: string, serverId: string | null) => {
    await db.insert(oauthAccessTokens).values({ clientId: client.client.id, userId, principalType: "human", serverId, tokenHash: randomUUID(), scopes: ["openid"], expiresAt: new Date("2020-01-01T01:00:00Z") });
    await db.insert(oauthUserConsents).values({ clientId: client.client.id, userId, serverId, scopes: ["openid"], source: "login" });
  };
  const response = async (sub: string) => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/members/${sub}/role`, { headers: { Authorization: `Bearer ${credential.token}` } });
    return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") };
  };
  const refused = { status: 403, body: { error: "Installation credential lacks server read authority", code: "forbidden", errorCode: "forbidden" }, cache: "private, no-store" };

  // Server mode: today's answer for everyone, signed in or not.
  await login(bound.id, server.id);
  assert.deepEqual(await response(bound.id), refused, "server mode still needs the group");

  await db.update(oauthClients).set({ loginMode: "account" }).where(eq(oauthClients.id, client.client.id));
  await login(person.id, null);
  await login(guest.id, null);
  await seedBoundGuest({ serverId: server.id, userId: guest.id });

  // The signed-in person: their own live role, even long after the one-hour token expired.
  assert.deepEqual(await response(person.id), { status: 200, body: { role: "member" }, cache: "private, max-age=60" });
  await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  assert.deepEqual((await response(person.id)).body, { role: "admin" }, "reread, not the role at login");

  // Everyone else: byte for byte the no-`server` refusal, so it tells nothing about membership.
  assert.deepEqual(await response(stranger.id), refused, "a member who never signed in");
  assert.deepEqual(await response(randomUUID()), refused, "not a member at all");
  assert.deepEqual(await response("not-a-uuid"), refused);
  assert.deepEqual(await response(guest.id), refused, "a guest, even signed in for every Server");
  assert.deepEqual(await response(bound.id), refused, "a login bound to this Server is not the account-mode consent");

  // The person's own revocation ends it at once; so do leaving the Server and the kill switch.
  await removeMember(server.id, person.id);
  assert.deepEqual(await response(person.id), refused, "left the Server");
  await addMember(server.id, person.id);
  assert.deepEqual((await response(person.id)).body, { role: "member" }, "rejoined with the login still standing");
  await setAccountLogin(db, false);
  assert.deepEqual(await response(person.id), refused, "kill switch off: the same as no login");
  await setAccountLogin(db, true);
  await db.update(oauthUserConsents).set({ revokedAt: new Date() }).where(and(eq(oauthUserConsents.clientId, client.client.id), eq(oauthUserConsents.userId, person.id)));
  assert.deepEqual(await response(person.id), refused, "consent revoked");

  // Disabling the App or suspending the installation ends every read (the credential check, before any role).
  await db.update(oauthUserConsents).set({ revokedAt: null }).where(and(eq(oauthUserConsents.clientId, client.client.id), eq(oauthUserConsents.userId, person.id)));
  assert.equal((await response(person.id)).status, 200);
  await db.update(oauthClients).set({ enabled: false }).where(eq(oauthClients.id, client.client.id));
  assert.equal((await response(person.id)).status, 401, "App disabled");
  await db.update(oauthClients).set({ enabled: true }).where(eq(oauthClients.id, client.client.id));
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.id, install!.id));
  assert.equal((await response(person.id)).status, 401, "installation suspended");
});
