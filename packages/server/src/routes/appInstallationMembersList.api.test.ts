import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { seedBoundGuest } from "../test/guestFixture";
import type { Database } from "../db/index";
import { agents, appCardExecutors, featureFlags, integrationAuditEvents, oauthAccessTokens, oauthClientInstalls, oauthClients, oauthUserConsents, serverAgentMembers, serverMembers, users } from "../db/schema";
import { OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { createOAuthClient } from "../services/oauthService";
import { AppInstallationGroupNotGrantedError, mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { createAppOutboundPermissionRevision, updateAppInstallationGrant } from "../services/appOutboundPermissionService";
import { currentAppPermissionSet } from "../services/appPermissionExpectation";
import { appPermissionUpdateInstallRows } from "../services/appNotificationManagementService";
import { __setAppMemberRefKeyForTests, deriveAppMemberRef } from "../services/appOutboundProjectionService";

// #proj-apps:#137 (Tenny 5b15d531, 51edd2d5): GET /api/app-installation/members?role=
// lists who holds owner or admin on the installation's one Server, signed in
// to the App or not, people only, behind the installer-approved
// `server_admins` group. Each entry is `role` and one id: `sub` for someone
// who signed in to the App (as the per-person read counts it), the pairwise
// `member_ref` for everyone else, so the list never hands out a `sub` the App
// was not given. An installation that predates the App's declaration answers
// 403 until an admin approves the update.
const test = createApiTest({ skipAuthRateLimit: true });

test.beforeEach(() => { __setAppMemberRefKeyForTests(Buffer.alloc(32, 7)); });
test.afterEach(() => { __setAppMemberRefKeyForTests(null); });

const NOT_GRANTED = "server_admins_not_granted";

/** The kill switch oauth_account_login for everyone: on, or off with its kill switch. */
async function setAccountLogin(db: Database, on: boolean) {
  const values = { enabled: true, killSwitch: !on, defaultEnabled: true };
  await db.insert(featureFlags).values({ key: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, randomizationUnit: "user", salt: "server-admins-test", ...values })
    .onConflictDoUpdate({ target: featureFlags.key, set: values });
}

async function setRole(db: Database, serverId: string, userId: string, role: "owner" | "admin" | "member") {
  await db.update(serverMembers).set({ role }).where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
}

/** A sign-in to the App: bound to `serverId`, or for every Server (null). The token may long have expired. */
async function signIn(db: Database, clientId: string, userId: string, serverId: string | null) {
  await db.insert(oauthAccessTokens).values({ clientId, userId, principalType: "human", serverId, tokenHash: randomUUID(), scopes: ["openid"], expiresAt: new Date("2020-01-01T01:00:00Z") });
  await db.insert(oauthUserConsents).values({ clientId, userId, serverId, scopes: ["openid"], source: "login" });
}

async function grantAudits(db: Database, installationId: string) {
  return db.select({ actorId: integrationAuditEvents.actorId, metadata: integrationAuditEvents.metadata })
    .from(integrationAuditEvents)
    .where(and(
      eq(integrationAuditEvents.eventType, "installation.server_admins_granted"),
      eq(integrationAuditEvents.targetId, installationId),
    ));
}

test("owners and admins of the installation's Server, after an admin approves server_admins; sub only for who signed in", async ({ app, db, seed }) => {
  const developer = await seed.human();
  const home = await seed.server({ owner: developer });
  const owner = await seed.human(), never = await seed.human(), account = await seed.human(), executor = await seed.human();
  const elsewhere = await seed.human(), revoked = await seed.human(), member = await seed.human(), retired = await seed.human(), guest = await seed.human();
  const admins = [never, account, executor, elsewhere, revoked];
  const server = await seed.server({ owner, members: [...admins, member, retired] });
  await seedBoundGuest({ serverId: server.id, userId: guest.id });
  for (const person of [...admins, retired]) await setRole(db, server.id, person.id, "admin");
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, retired.id));
  // An Agent holding admin is never listed.
  const [adminAgent] = await db.insert(agents).values({ serverId: server.id, name: `admin-agent-${randomUUID().slice(0, 8)}`, creatorType: "user", creatorId: owner.id }).returning();
  await db.insert(serverAgentMembers).values({ serverId: server.id, agentId: adminAgent!.id, role: "admin" })
    .onConflictDoUpdate({ target: [serverAgentMembers.serverId, serverAgentMembers.agentId], set: { role: "admin" } });
  // Another Server, where `never` is only a member, with its own owner and admin.
  const otherOwner = await seed.human(), otherAdmin = await seed.human();
  const other = await seed.server({ owner: otherOwner, members: [otherAdmin, never, elsewhere] });
  await setRole(db, other.id, otherAdmin.id, "admin");

  // An existing App with an existing installation on each Server, granted `server`.
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: home.id, createdByUserId: developer.id, appType: "third_party_global", name: "Admins fixture", clientId: `admins-${suffix}`, allowedScopes: ["openid"] });
  const clientId = client.client.id;
  const declared = await createAppOutboundPermissionRevision({ clientId, actor: { type: "human", id: developer.id }, groups: ["server"], events: [] });
  assert.equal(declared?.requiresReview, false, "fixture: an unpublished App's declaration applies at once");
  const install = async (serverId: string) => {
    const [row] = await db.insert(oauthClientInstalls).values({ serverId, clientId, installedByUserId: owner.id, approvedRequestRevisionId: declared!.revision.id, approvedGroups: ["server"], approvedScopes: ["openid"], grantRevision: 1 }).returning();
    return row!;
  };
  const installation = await install(server.id);
  const otherInstallation = await install(other.id);

  // Who signed in, and how: each the way the per-person read counts it.
  await setAccountLogin(db, true);
  await signIn(db, clientId, owner.id, server.id);
  await signIn(db, clientId, elsewhere.id, other.id);
  await signIn(db, clientId, revoked.id, server.id);
  // A login for every Server needs the App in account mode; logins bound to a Server made before still count.
  await db.update(oauthClients).set({ loginMode: "account" }).where(eq(oauthClients.id, clientId));
  await signIn(db, clientId, account.id, null);
  await db.insert(appCardExecutors).values({ installationId: installation.id, clientId, serverId: server.id, userId: executor.id, firstExecutedAt: new Date(), lastExecutedAt: new Date() });
  await db.update(oauthUserConsents).set({ revokedAt: new Date() }).where(and(eq(oauthUserConsents.clientId, clientId), eq(oauthUserConsents.userId, revoked.id)));
  const otherApp = await createOAuthClient({ serverId: home.id, createdByUserId: developer.id, appType: "third_party_global", name: "Other fixture", clientId: `other-${suffix}` });
  await signIn(db, otherApp.client.id, never.id, server.id);

  const mint = async (installationId: string, groups?: string[]) => {
    const value = await mintAppInstallationCredential({ clientId, installationId, ...(groups ? { requestedGroups: groups } : {}) });
    assert.ok(value); return value.token;
  };
  const list = async (query: string, token: string) => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/members${query}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() as Record<string, unknown>, cache: res.headers.get("cache-control") };
  };
  const refusal = (code: string) => ({ status: 403, code, cache: "private, no-store" });
  const shape = (r: Awaited<ReturnType<typeof list>>) => ({ status: r.status, code: r.body.code, cache: r.cache });
  const ref = (userId: string, installationId = installation.id) => deriveAppMemberRef({ clientId, installationId, principalId: userId }).member_ref;

  // Without the permission: 403 with its own code, whatever else is granted.
  const serverOnly = await mint(installation.id);
  assert.deepEqual(shape(await list("?role=owner,admin", serverOnly)), refusal(NOT_GRANTED));

  // The App declares it: the existing installation does not get it silently.
  const redeclared = await createAppOutboundPermissionRevision({ clientId, actor: { type: "human", id: developer.id }, groups: ["server", "server_admins"], events: [] });
  assert.deepEqual(redeclared?.currentGroups, ["server", "server_admins"]);
  await assert.rejects(mint(installation.id, ["server_admins"]), AppInstallationGroupNotGrantedError);
  assert.deepEqual(shape(await list("?role=owner,admin", await mint(installation.id))), refusal(NOT_GRANTED));
  assert.deepEqual(shape(await list("?role=owner,admin", serverOnly)), refusal(NOT_GRANTED), "a token from before the declaration still lacks it");
  const [pending] = await appPermissionUpdateInstallRows(server.id, { clientId });
  assert.equal(pending?.approvalRequired, true, "it is an update for this Server's admins to approve");
  assert.deepEqual(await grantAudits(db, installation.id), []);

  // An admin of this Server approves the update: audited once, and old tokens stop.
  const [current] = await db.select({ allowedScopes: oauthClients.allowedScopes, outboundCurrentGroups: oauthClients.outboundCurrentGroups })
    .from(oauthClients).where(eq(oauthClients.id, clientId));
  const approved = await updateAppInstallationGrant({ installationId: installation.id, actorUserId: never.id, expected: currentAppPermissionSet(current!) });
  assert.deepEqual(approved?.approvedGroups, ["server", "server_admins"]);
  const audits = await grantAudits(db, installation.id);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.actorId, never.id);
  assert.deepEqual(audits[0]!.metadata, { clientKey: client.client.clientId, installationId: installation.id, grantRevision: approved!.grantRevision, via: "approve_update" });
  assert.equal((await list("?role=owner,admin", serverOnly)).status, 401, "the grant change revokes earlier tokens");

  const token = await mint(installation.id);
  const signedIn = new Set([owner.id, account.id, executor.id]);
  const entry = (userId: string, role: "owner" | "admin") => (signedIn.has(userId) ? { sub: userId, role } : { member_ref: ref(userId), role });
  const adminEntries = () => admins.map((person) => person.id).sort().map((id) => entry(id, "admin"));
  const both = await list("?role=owner,admin", token);
  assert.deepEqual(both, {
    status: 200,
    body: { installation_id: installation.id, members: [entry(owner.id, "owner"), ...adminEntries()] },
    cache: "private, max-age=60",
  }, "owner first, then admins, signed in or not; no member, guest, retired account or Agent; no other field");
  assert.deepEqual((await list("?role=admin,owner", token)).body, both.body);
  assert.deepEqual((await list("?role=owner&role=admin", token)).body, both.body);
  assert.deepEqual((await list("?role=%20owner%20,admin", token)).body, both.body);
  assert.deepEqual((await list("?role=owner", token)).body, { installation_id: installation.id, members: [{ sub: owner.id, role: "owner" }] });
  assert.deepEqual((await list("?role=admin", token)).body, { installation_id: installation.id, members: adminEntries() });
  const ids = JSON.stringify(both.body);
  for (const outsider of [otherOwner.id, otherAdmin.id, member.id, guest.id, retired.id, adminAgent!.id]) {
    assert.equal(ids.includes(outsider), false, `${outsider} is not listed`);
  }
  for (const unsigned of [never, elsewhere, revoked]) {
    assert.equal(ids.includes(unsigned.id), false, "no sub for anyone who has not signed in to this App on this Server");
  }

  // Every sub on the list is one the per-person read answers for.
  for (const sub of signedIn) {
    const role = await fetch(`${app.baseUrl}/api/app-installation/members/${sub}/role`, { headers: { Authorization: `Bearer ${token}` } });
    assert.notDeepEqual(await role.json(), { role: null }, sub);
  }

  // The account-login switch off: that sign-in counts no more, here as in the per-person read.
  await setAccountLogin(db, false);
  signedIn.delete(account.id);
  assert.deepEqual((await list("?role=admin", token)).body, { installation_id: installation.id, members: adminEntries() });
  assert.equal(JSON.stringify(adminEntries()).includes(account.id), false);
  await setAccountLogin(db, true);
  signedIn.add(account.id);
  // An ended card execute no longer counts either.
  await db.update(appCardExecutors).set({ endedAt: new Date() }).where(eq(appCardExecutors.userId, executor.id));
  signedIn.delete(executor.id);
  assert.deepEqual((await list("?role=admin", token)).body, { installation_id: installation.id, members: adminEntries() });

  // Only owner and admin, one or both: anything else is 400.
  for (const query of ["", "?role=", "?role=member", "?role=guest", "?role=owner,member", "?role=OWNER", "?role=owner,", "?role[x]=owner", "?other=owner"]) {
    const refused = await list(query, token);
    assert.deepEqual({ status: refused.status, code: refused.body.code, cache: refused.cache }, { status: 400, code: "invalid_role", cache: "private, no-store" }, `query ${JSON.stringify(query)}`);
  }

  // Live: a role change shows on the next read.
  await setRole(db, server.id, revoked.id, "member");
  await setRole(db, server.id, member.id, "admin");
  admins.splice(admins.indexOf(revoked), 1, member);
  assert.deepEqual((await list("?role=admin", token)).body, { installation_id: installation.id, members: adminEntries() });

  // Approving again keeps it, and writes no second grant event.
  await updateAppInstallationGrant({ installationId: installation.id, actorUserId: owner.id, expected: currentAppPermissionSet(current!) });
  assert.equal((await grantAudits(db, installation.id)).length, 1);

  // The other Server's installation was not approved there: still 403.
  assert.deepEqual(shape(await list("?role=owner,admin", await mint(otherInstallation.id))), refusal(NOT_GRANTED));
  // Once approved there, it lists that Server's people, never this one's, with
  // refs that differ from this installation's.
  await updateAppInstallationGrant({ installationId: otherInstallation.id, actorUserId: otherOwner.id, expected: currentAppPermissionSet(current!) });
  assert.deepEqual((await list("?role=owner,admin", await mint(otherInstallation.id))).body, {
    installation_id: otherInstallation.id,
    members: [
      { member_ref: ref(otherOwner.id, otherInstallation.id), role: "owner" },
      { member_ref: ref(otherAdmin.id, otherInstallation.id), role: "admin" },
    ],
  });
  assert.notEqual(ref(never.id, otherInstallation.id), ref(never.id));
});

test("an App's own Server takes server_admins from its owner's declaration, audited; the permission is no stand-in for anything else", async ({ app, db, seed }) => {
  const developer = await seed.human();
  const home = await seed.server({ owner: developer });
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: home.id, createdByUserId: developer.id, appType: "server_local", name: "Local admins fixture", clientId: `local-admins-${suffix}`, allowedScopes: ["openid"] });
  await createAppOutboundPermissionRevision({ clientId: client.client.id, actor: { type: "human", id: developer.id }, groups: ["server_admins"], events: [] });
  const [installation] = await db.select().from(oauthClientInstalls).where(and(eq(oauthClientInstalls.clientId, client.client.id), eq(oauthClientInstalls.serverId, home.id)));
  assert.ok(installation, "fixture: the source installation exists");
  assert.deepEqual(installation.approvedGroups, ["server_admins"]);
  const audits = await grantAudits(db, installation.id);
  assert.equal(audits.length, 1);
  assert.equal((audits[0]!.metadata as { via: string }).via, "source_server");

  const credential = await mintAppInstallationCredential({ clientId: client.client.id, installationId: installation.id });
  assert.deepEqual(credential?.groups, ["server_admins"]);
  const res = await fetch(`${app.baseUrl}/api/app-installation/members?role=owner`, { headers: { Authorization: `Bearer ${credential!.token}` } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    installation_id: installation.id,
    members: [{ member_ref: deriveAppMemberRef({ clientId: client.client.id, installationId: installation.id, principalId: developer.id }).member_ref, role: "owner" }],
  });
  // `server_admins` opens this list only, not the Server projection.
  assert.equal((await fetch(`${app.baseUrl}/api/app-installation/server`, { headers: { Authorization: `Bearer ${credential!.token}` } })).status, 403);

  for (const authorization of [null, "Bearer raft_installation_invalid", "Bearer not-an-installation-token"]) {
    const refused = await fetch(`${app.baseUrl}/api/app-installation/members?role=owner`, authorization ? { headers: { Authorization: authorization } } : {});
    assert.equal(refused.status, 401, `${authorization}`);
    assert.equal(refused.headers.get("cache-control"), "private, no-store");
  }
});

// Warden (#17620): without `server`, a `sub` appears only where the
// per-person read with this same credential answers: an account-mode App's
// account-mode login or card execute, and only while the account-login
// switch allows the person. A login bound to this Server never counts there.
test("without the server group: sub only where the per-person read with that credential answers, the switch read for card executes too", async ({ app, db, seed }) => {
  const developer = await seed.human();
  const home = await seed.server({ owner: developer });
  const owner = await seed.human(), bound = await seed.human(), carder = await seed.human(), account = await seed.human();
  const server = await seed.server({ owner, members: [bound, carder, account] });
  for (const person of [bound, carder, account]) await setRole(db, server.id, person.id, "admin");
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: home.id, createdByUserId: developer.id, appType: "third_party_global", name: "Admins only fixture", clientId: `admins-only-${suffix}`, allowedScopes: ["openid"] });
  const clientId = client.client.id;
  const declared = await createAppOutboundPermissionRevision({ clientId, actor: { type: "human", id: developer.id }, groups: ["server_admins"], events: [] });
  const [installation] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId, installedByUserId: owner.id, approvedRequestRevisionId: declared!.revision.id, approvedGroups: ["server_admins"], approvedScopes: ["openid"], grantRevision: 1 }).returning();
  const credential = await mintAppInstallationCredential({ clientId, installationId: installation!.id });
  assert.deepEqual(credential?.groups, ["server_admins"]);
  const headers = { Authorization: `Bearer ${credential!.token}` };
  const admins = async () => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/members?role=admin`, { headers });
    assert.equal(res.status, 200);
    return ((await res.json()) as { members: Array<Record<string, string>> }).members;
  };
  const ref = (userId: string) => deriveAppMemberRef({ clientId, installationId: installation!.id, principalId: userId }).member_ref;
  const expected = (subs: Set<string>) => [bound.id, carder.id, account.id].sort()
    .map((id) => (subs.has(id) ? { sub: id, role: "admin" } : { member_ref: ref(id), role: "admin" }));
  const roleRead = async (sub: string) => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/members/${sub}/role`, { headers });
    return { status: res.status, body: await res.json() };
  };

  await setAccountLogin(db, true);
  await signIn(db, clientId, bound.id, server.id);
  await db.insert(appCardExecutors).values({ installationId: installation!.id, clientId, serverId: server.id, userId: carder.id, firstExecutedAt: new Date(), lastExecutedAt: new Date() });
  // Server mode without `server`: the per-person read refuses everyone, so no `sub`.
  assert.deepEqual(await admins(), expected(new Set()));
  assert.equal((await roleRead(bound.id)).status, 403, "witness: the per-person read refuses");
  assert.equal((await roleRead(carder.id)).status, 403, "witness: the per-person read refuses");

  // Account mode: an account-mode login and a card execute count while the switch is on.
  await db.update(oauthClients).set({ loginMode: "account" }).where(eq(oauthClients.id, clientId));
  await signIn(db, clientId, account.id, null);
  assert.deepEqual(await admins(), expected(new Set([carder.id, account.id])), "a login bound to this Server does not count without server");
  assert.deepEqual(await roleRead(carder.id), { status: 200, body: { role: "admin" } });
  assert.deepEqual(await roleRead(account.id), { status: 200, body: { role: "admin" } });
  assert.equal((await roleRead(bound.id)).status, 403);

  // The switch off: neither counts, the card execute included.
  await setAccountLogin(db, false);
  assert.deepEqual(await admins(), expected(new Set()));
  assert.equal((await roleRead(carder.id)).status, 403, "witness: the per-person read refuses the card execute too");
});
