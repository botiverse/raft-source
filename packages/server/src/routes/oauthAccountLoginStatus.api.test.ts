import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { vi } from "vitest";

import { getDb } from "../db/index";
import { featureFlagRules, featureFlags, oauthAccessTokens, oauthAppPermissionRevisions, oauthClientInstalls, oauthClients, serverSsoConnections, sessionFamilies, ssoIdentities, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { currentAppPermissions } from "../test/integration/appPermissions";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { seedBoundGuest } from "../test/guestFixture";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, SERVER_SSO_FEATURE_FLAG_KEY, SERVER_SSO_REQUIRED_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { createOAuthClient, installMarketplaceOAuthClient } from "../services/oauthService";
import { addMember, createServer, deleteServer, removeMember } from "../services/serverService";
import { forgetSsoRequirementCache } from "../services/sso/ssoEnforcement";
import { flushAccountLoginStatusLogsForTests } from "./oauth";

// #proj-apps:#98 (Tenny 738ad4d0, Warden 35e40d56): an account-mode App asks
// GET /api/oauth/account-logins/:sub with its own client credentials whether a
// person who signed in to it still is, and gets the Servers and roles /servers
// lists for them. "Signed in" is the login (the consent with no Server, not
// revoked), never a live token. Every "no" about the person is one 404, the
// same bytes; a refused credential is 401, a server-mode App 403. Account
// sign-in switched off is its own 503 (#proj-stamp:#188): the App's own
// suspension for any sub, the kill switch only for a person otherwise signed in.
//
// Logins go through the real flow (authorize/account, then /token) once the
// App is switched with SQL, as the reviewed switch would, and the kill switch
// is on. Its installations approved only `agent`, never `server`: the
// endpoint reads no installation group.
const test = createApiTest({ skipAuthRateLimit: true });
const PER_CLIENT = 2;
const limitedTest = createApiTest({ oauthAccountLoginStatusRateLimitMax: PER_CLIENT });

const RETURN_URL = "https://account-login-status.example.test/login/raft/callback";
const ALLOWED_SCOPES = ["openid", "profile", "email"];
const RECORDED_HEADERS = ["cache-control", "content-type", "pragma", "retry-after", "www-authenticate"] as const;
const NOT_FOUND_BODY = JSON.stringify({
  error: "This person is not signed in to this App now; end their sessions and wait for them to sign in again.",
  code: "account_login_not_found",
  errorCode: "account_login_not_found",
});

const OFF_BODY = JSON.stringify({
  error: "Account sign-in is switched off for this App right now; this says nothing about the person, so end nothing and ask again later.",
  code: "account_login_off",
  errorCode: "account_login_off",
});
const OFF_ANSWER = {
  status: 503,
  headers: { "cache-control": "private, no-store", "content-type": "application/json; charset=utf-8" },
  body: OFF_BODY,
};

type Base = { baseUrl: string };
type Answer = { status: number; headers: Record<string, string>; body: string };
type RegisteredApp = { id: string; clientId: string; clientSecret: string };
type Person = Awaited<ReturnType<typeof seedUser>>;

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return { ...user!, bearer: await tokenForHuman(user!.email) };
}

async function answerOf(res: Response): Promise<Answer> {
  const headers: Record<string, string> = {};
  for (const name of RECORDED_HEADERS) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { status: res.status, headers, body: await res.text() };
}

function basic(client: { clientId: string; clientSecret: string }) {
  return `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`;
}

/** The App's check of one person, with its own client credentials (or any Authorization header). */
function status(app: Base, authorization: string | null, sub: string): Promise<Answer> {
  return fetch(`${app.baseUrl}/api/oauth/account-logins/${encodeURIComponent(sub)}`, {
    headers: authorization ? { Authorization: authorization } : {},
  }).then(answerOf);
}

function check(app: Base, client: RegisteredApp, sub: string) {
  return status(app, basic(client), sub);
}

function challenge(verifier: string) {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** A whole account-mode login (continue, then /token); its access token. */
async function login(app: Base, person: Person, client: RegisteredApp) {
  const verifier = randomBytes(32).toString("base64url");
  const cont = await fetch(`${app.baseUrl}/api/oauth/authorize/account`, {
    method: "POST",
    headers: { Authorization: `Bearer ${person.bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: client.clientId,
      returnUrl: RETURN_URL,
      scopes: ["openid", "profile"],
      oidc: true,
      nonce: `nonce-${randomUUID()}`,
      codeChallenge: challenge(verifier),
      codeChallengeMethod: "S256",
    }),
  });
  assert.equal(cont.status, 200, `fixture: continue (${cont.status}): ${await cont.clone().text()}`);
  const { code } = await cont.json() as { code: string };
  const exchanged = await fetch(`${app.baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { Authorization: basic(client) },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: RETURN_URL, code_verifier: verifier }),
  });
  assert.equal(exchanged.status, 200, `fixture: exchange (${exchanged.status}): ${await exchanged.clone().text()}`);
  return (await exchanged.json() as { access_token: string }).access_token;
}

/**
 * A published third-party App whose current request is only the `agent`
 * group, installed on each Server with that request (approved groups
 * `["agent"]`, no `server`).
 */
async function registerApp(label: string, publisher: { id: string }, owner: { id: string }, suffix: string, installOn: Array<{ id: string }>): Promise<RegisteredApp> {
  const db = getDb();
  const { client, clientSecret } = await createOAuthClient({
    serverId: publisher.id,
    createdByUserId: owner.id,
    appType: "third_party_global",
    clientId: `${label}-${suffix}`,
    name: `${label} App`,
    returnUrl: RETURN_URL,
    allowedScopes: ALLOWED_SCOPES,
  });
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({
    clientId: client.id, revision: 1, requestedGroups: ["agent"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id,
  }).returning();
  await db.update(oauthClients).set({
    enabled: true, publishStatus: "published", humanMarketplaceVisible: true,
    outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["agent"], outboundCurrentEvents: [],
  }).where(eq(oauthClients.id, client.id));
  for (const server of installOn) {
    assert.ok(await installMarketplaceOAuthClient({
      serverId: server.id,
      clientId: client.id,
      installedByUserId: owner.id,
      expected: await currentAppPermissions(client.id),
    }));
  }
  return { id: client.id, clientId: client.clientId, clientSecret };
}

/** The reviewed switch's write, with SQL (db/oauthClientLoginMode.test.ts). */
async function switchToAccountMode(clientId: string) {
  await getDb().execute(sql`UPDATE "oauth_clients" SET "login_mode" = 'account' WHERE "id" = ${clientId}`);
}

async function setAccountLoginFlag(state: "on" | "killed") {
  const values = { enabled: true, killSwitch: state === "killed", defaultEnabled: true };
  await getDb().insert(featureFlags)
    .values({ key: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, randomizationUnit: "user", salt: "account-login-status-test", ...values })
    .onConflictDoUpdate({ target: featureFlags.key, set: values });
}

/**
 * APP and OTHER, both account mode, installed (`agent` only) on A, B and G;
 * SERVER_MODE, never switched, installed on A. The person is a member of A
 * and B, a guest on G, and signed in to APP and OTHER; a bystander is a member
 * of A and signed in to APP. Names sort B before A, as /servers orders them.
 */
async function seed(app: Base) {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("status-owner");
  const person = await seedUser("status-person");
  const bystander = await seedUser("status-bystander");
  const publisher = await createServer("Status Publisher", `status-pub-${suffix}`, owner.id);
  const a = await createServer(`Bravo ${suffix}`, `status-a-${suffix}`, owner.id);
  const b = await createServer(`Alpha ${suffix}`, `status-b-${suffix}`, owner.id);
  const g = await createServer(`Guest ${suffix}`, `status-g-${suffix}`, owner.id);
  await addMember(a.id, person.id, "admin");
  await addMember(b.id, person.id, "member");
  await seedBoundGuest({ serverId: g.id, userId: person.id });
  await addMember(a.id, bystander.id, "member");
  const client = await registerApp("status", publisher, owner, suffix, [a, b, g]);
  const other = await registerApp("status-other", publisher, owner, suffix, [a, b, g]);
  const serverMode = await registerApp("status-server", publisher, owner, suffix, [a]);
  await switchToAccountMode(client.id);
  await switchToAccountMode(other.id);
  await setAccountLoginFlag("on");
  const personToken = await login(app, person, client);
  await login(app, person, other);
  await login(app, bystander, client);
  return { suffix, owner, person, bystander, publisher, a, b, g, client, other, serverMode, personToken };
}

async function suspendApp(clientId: string, suspended: boolean) {
  await getDb().update(oauthClients)
    .set(suspended ? { accountLoginSuspendedAt: new Date(), accountLoginSuspendedReason: "incident pause" } : { accountLoginSuspendedAt: null, accountLoginSuspendedReason: null })
    .where(eq(oauthClients.id, clientId));
}

/** The reference miss: a sub nobody has. */
async function referenceMiss(app: Base, client: RegisteredApp) {
  const ref = await check(app, client, randomUUID());
  assert.deepEqual(ref, {
    status: 404,
    headers: { "cache-control": "private, no-store", "content-type": "application/json; charset=utf-8" },
    body: NOT_FOUND_BODY,
  });
  return ref;
}

test("a signed-in person: 200 with exactly what /servers lists for them (id, slug, name, role per Server), guests excluded, no-store; installations without `server`", async ({ app }) => {
  const f = await seed(app);
  // Witness: no installation approved `server`.
  const installs = await getDb().select({ groups: oauthClientInstalls.approvedGroups }).from(oauthClientInstalls)
    .where(eq(oauthClientInstalls.clientId, f.client.id));
  assert.deepEqual(installs.map((row) => row.groups), [["agent"], ["agent"], ["agent"]]);

  const answer = await check(app, f.client, f.person.id);
  assert.equal(answer.status, 200, answer.body);
  assert.equal(answer.headers["cache-control"], "private, no-store");
  const body = JSON.parse(answer.body) as { sub: string; servers: Array<Record<string, unknown>> };
  assert.deepEqual(body, {
    sub: f.person.id,
    servers: [
      { id: f.b.id, slug: f.b.slug, name: f.b.name, role: "member" },
      { id: f.a.id, slug: f.a.slug, name: f.a.name, role: "admin" },
    ],
  });
  // The field set is pinned: the top level and every Server entry.
  assert.deepEqual(Object.keys(body).sort(), ["servers", "sub"]);
  for (const entry of body.servers) assert.deepEqual(Object.keys(entry).sort(), ["id", "name", "role", "slug"]);
  // The guest Server G is absent, as /servers leaves it out; the two agree.
  const servers = await fetch(`${app.baseUrl}/api/oauth/servers`, { headers: { Authorization: `Bearer ${f.personToken}` } });
  assert.equal(servers.status, 200);
  assert.deepEqual((await servers.json() as { servers: unknown[] }).servers, body.servers);
});

test("signed in long ago: the login counts, not the token (expired an hour later)", async ({ app }) => {
  const f = await seed(app);
  await getDb().execute(sql`UPDATE "oauth_access_tokens" SET "created_at" = now() - interval '3 days', "expires_at" = now() - interval '71 hours' WHERE "user_id" = ${f.person.id} AND "server_id" IS NULL`);
  assert.equal((await fetch(`${app.baseUrl}/api/oauth/servers`, { headers: { Authorization: `Bearer ${f.personToken}` } })).status, 401, "witness: the token expired");
  assert.equal((await check(app, f.client, f.person.id)).status, 200);
});

test("removed from one Server: that Server disappears and the others stay; a deleted Server too; in none: 200 with no Servers", async ({ app }) => {
  const f = await seed(app);
  await removeMember(f.b.id, f.person.id);
  assert.deepEqual((JSON.parse((await check(app, f.client, f.person.id)).body) as { servers: Array<{ id: string }> }).servers.map((s) => s.id), [f.a.id]);
  await addMember(f.b.id, f.person.id, "member");
  await deleteServer(f.b.id);
  assert.deepEqual((JSON.parse((await check(app, f.client, f.person.id)).body) as { servers: Array<{ id: string }> }).servers.map((s) => s.id), [f.a.id]);
  await removeMember(f.a.id, f.person.id);
  assert.deepEqual(JSON.parse((await check(app, f.client, f.person.id)).body), { sub: f.person.id, servers: [] });
});

test("every \"no\" about the person is the same 404, byte for byte: revoked, deleted account, another App's sub, never signed in, malformed", async ({ app }) => {
  const f = await seed(app);
  const ref = await referenceMiss(app, f.client);

  // Never signed in: the App's owner is a member of every Server.
  assert.deepEqual(await check(app, f.client, f.owner.id), ref, "never signed in");
  // Malformed or odd subs: no read, the same answer.
  for (const sub of ["not-a-uuid", "%00", f.person.id.slice(0, 35), `${f.person.id}x`]) {
    assert.deepEqual(await check(app, f.client, sub), ref, `malformed ${JSON.stringify(sub)}`);
  }
  // Another App asking about a sub that signed in only to APP.
  assert.deepEqual(await check(app, f.other, f.bystander.id), ref, "signed in to another App only");
  assert.equal((await check(app, f.client, f.bystander.id)).status, 200, "witness: APP sees the bystander");

  // The person revokes APP: 404 on the very next check; OTHER still 200.
  const revoked = await fetch(`${app.baseUrl}/api/me/app-logins/${f.client.clientId}`, { method: "DELETE", headers: { Authorization: `Bearer ${f.person.bearer}` } });
  assert.equal(revoked.status, 204);
  assert.deepEqual(await check(app, f.client, f.person.id), ref, "revoked");
  assert.equal((await check(app, f.other, f.person.id)).status, 200, "the person's other App untouched");
  assert.equal((await check(app, f.client, f.bystander.id)).status, 200, "the bystander untouched");

  // The bystander's account is deleted (retired).
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.bystander.id));
  assert.deepEqual(await check(app, f.client, f.bystander.id), ref, "account deleted");
});

test("the App's account login suspended: 503 account_login_off for any sub, signed in or not, malformed too; another App untouched; resumed: 200 and the 404s as before (#proj-stamp:#188)", async ({ app }) => {
  const f = await seed(app);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const ref = await referenceMiss(app, f.client);
    await suspendApp(f.client.id, true);
    // The same status, headers and bytes whoever the sub is: it is answered before any read.
    for (const [label, sub] of [
      ["signed in", f.person.id],
      ["signed in: bystander", f.bystander.id],
      ["never signed in", f.owner.id],
      ["unknown", randomUUID()],
      ["malformed", "not-a-uuid"],
    ] as const) {
      assert.deepEqual(await check(app, f.client, sub), OFF_ANSWER, label);
    }
    assert.equal((await check(app, f.other, f.person.id)).status, 200, "another App untouched");
    assert.deepEqual(await check(app, f.other, f.bystander.id), ref, "another App's 404 untouched");

    await suspendApp(f.client.id, false);
    assert.equal((await check(app, f.client, f.person.id)).status, 200, "resumed");
    assert.deepEqual(await check(app, f.client, f.owner.id), ref, "resumed: never signed in");
    assert.deepEqual(await check(app, f.client, randomUUID()), ref, "resumed: unknown");
  } finally {
    warn.mockRestore();
  }
});

test("the kill switch off: 503 account_login_off only for a person otherwise signed in; never signed in, unknown, malformed, another App's sub, revoked and deleted stay the same 404; back on: 200 (#proj-stamp:#188)", async ({ app }) => {
  const f = await seed(app);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const ref = await referenceMiss(app, f.client);
    await setAccountLoginFlag("killed");
    assert.deepEqual(await check(app, f.client, f.person.id), OFF_ANSWER, "signed in");
    assert.deepEqual(await check(app, f.client, f.bystander.id), OFF_ANSWER, "signed in: bystander");
    assert.deepEqual(await check(app, f.client, f.owner.id), ref, "never signed in");
    assert.deepEqual(await check(app, f.client, randomUUID()), ref, "unknown");
    assert.deepEqual(await check(app, f.client, "not-a-uuid"), ref, "malformed");
    assert.deepEqual(await check(app, f.other, f.bystander.id), ref, "signed in to another App only");

    // Revoked, then deleted: the 404 even with the switch off.
    const revoked = await fetch(`${app.baseUrl}/api/me/app-logins/${f.client.clientId}`, { method: "DELETE", headers: { Authorization: `Bearer ${f.person.bearer}` } });
    assert.equal(revoked.status, 204);
    assert.deepEqual(await check(app, f.client, f.person.id), ref, "revoked");
    await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.bystander.id));
    assert.deepEqual(await check(app, f.client, f.bystander.id), ref, "account deleted");

    await setAccountLoginFlag("on");
    assert.equal((await check(app, f.other, f.person.id)).status, 200, "back on");
  } finally {
    await setAccountLoginFlag("on");
    warn.mockRestore();
  }
});

test("the flag off for one person by a user rule: 503 for them, 200 for everyone else (#proj-stamp:#188)", async ({ app }) => {
  const f = await seed(app);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const [rule] = await getDb().insert(featureFlagRules).values({
    flagKey: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, stage: "user", decision: "deny", values: [f.person.id],
  }).returning();
  try {
    assert.deepEqual(await check(app, f.client, f.person.id), OFF_ANSWER, "the person");
    assert.equal((await check(app, f.client, f.bystander.id)).status, 200, "everyone else");
  } finally {
    await getDb().delete(featureFlagRules).where(eq(featureFlagRules.id, rule!.id));
    warn.mockRestore();
  }
  assert.equal((await check(app, f.client, f.person.id)).status, 200, "rule gone");
});

test("SSO no longer met by the person's latest sign-in is the same 404, byte for byte; met again: 200 (RFC 083 §6.2, Warden 720500f4)", async ({ app }) => {
  const f = await seed(app);
  const ref = await referenceMiss(app, f.client);
  const db = getDb();
  // The platform reviewed SSO requirements (ssoEnforcement.api.test.ts's setup).
  for (const key of [SERVER_SSO_FEATURE_FLAG_KEY, SERVER_SSO_REQUIRED_FEATURE_FLAG_KEY]) {
    await db.insert(featureFlags).values({ key, randomizationUnit: "server", salt: "test", defaultEnabled: true })
      .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  }
  // A's connection manages the person through an SSO identity (their email's
  // domain is every fixture's, so no verified domain); the owner of A is exempt.
  const [connection] = await db.insert(serverSsoConnections).values({
    serverId: f.a.id, protocol: "oidc", status: "active", displayName: "Status SSO",
    config: { protocol: "oidc", issuer: "https://status-sso.example.test", clientId: "raft" },
  }).returning();
  await db.insert(ssoIdentities).values({ connectionId: connection!.id, subject: `sub-${randomUUID()}`, userId: f.person.id, emailAtLink: f.person.email });
  // The Raft session the person's sign-in to APP was approved from.
  const [token] = await db.select({ familyId: oauthAccessTokens.issuedBySessionFamilyId }).from(oauthAccessTokens)
    .where(and(eq(oauthAccessTokens.userId, f.person.id), eq(oauthAccessTokens.clientId, f.client.id), isNull(oauthAccessTokens.serverId)));
  assert.ok(token?.familyId, "fixture: the sign-in names the session it was approved from");
  const signedInWith = async (connectionId: string | null, at: Date | null) => {
    await db.update(sessionFamilies).set({ ssoConnectionId: connectionId, ssoAuthenticatedAt: at }).where(eq(sessionFamilies.id, token.familyId!));
  };
  const requireSso = async (on: boolean) => {
    await db.update(serverSsoConnections).set({ required: on }).where(eq(serverSsoConnections.id, connection!.id));
    forgetSsoRequirementCache();
  };

  await requireSso(true);
  // Signed in without SSO (a password session): 404.
  assert.deepEqual(await check(app, f.client, f.person.id), ref, "SSO required, signed in without it");
  assert.equal((await check(app, f.client, f.bystander.id)).status, 200, "witness: the bystander is not managed");
  // That sign-in was through A's connection, just now: 200.
  await signedInWith(connection!.id, new Date());
  assert.equal((await check(app, f.client, f.person.id)).status, 200, "SSO met");
  // Older than the max age (7 days): 404.
  await signedInWith(connection!.id, new Date(Date.now() - 8 * 24 * 60 * 60 * 1000));
  assert.deepEqual(await check(app, f.client, f.person.id), ref, "SSO sign-in past the max age");
  // Through another connection: 404.
  await signedInWith(randomUUID(), new Date());
  assert.deepEqual(await check(app, f.client, f.person.id), ref, "another connection's sign-in");
  // The requirement turned off: 200 again.
  await requireSso(false);
  assert.equal((await check(app, f.client, f.person.id)).status, 200, "SSO no longer required");
});

test("a link-preview-only consent is no sign-in: 404", async ({ app }) => {
  const f = await seed(app);
  const ref = await referenceMiss(app, f.client);
  const stranger = await seedUser("status-preview");
  await addMember(f.a.id, stranger.id, "member");
  // The link-preview prompt's write: the account consent with no login behind it.
  await getDb().execute(sql`INSERT INTO "oauth_user_consents" ("id", "user_id", "server_id", "client_id", "scopes", "source") VALUES (${randomUUID()}, ${stranger.id}, NULL, ${f.client.id}, '["openid","profile"]'::jsonb, 'preview_prompt')`);
  assert.deepEqual(await check(app, f.client, stranger.id), ref);
});

test("credentials: none, a wrong or empty secret, a person's session or access token, an installation token are 401; a server-mode App is 403; all no-store", async ({ app }) => {
  const f = await seed(app);
  const noCredentials = await status(app, null, f.person.id);
  assert.deepEqual(noCredentials, { status: 401, headers: { "cache-control": "private, no-store", "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ error: "Client credentials are required" }) });
  const invalid = { status: 401, headers: noCredentials.headers, body: JSON.stringify({ error: "Invalid client credentials" }) };
  assert.deepEqual(await status(app, basic({ clientId: f.client.clientId, clientSecret: "wrong" }), f.person.id), invalid, "wrong secret");
  assert.deepEqual(await status(app, basic({ clientId: f.client.clientId, clientSecret: "" }), f.person.id), invalid, "no secret (a public client)");
  // Bearer credentials of any kind are not client credentials.
  const [install] = await getDb().select({ id: oauthClientInstalls.id }).from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.clientId, f.client.id), eq(oauthClientInstalls.serverId, f.a.id)));
  const installation = await mintAppInstallationCredential({ clientId: f.client.id, installationId: install!.id, requestedGroups: ["agent"] });
  assert.ok(installation);
  for (const [label, token] of [["session", f.person.bearer], ["account access token", f.personToken], ["installation token", installation.token]] as const) {
    assert.deepEqual(await status(app, `Bearer ${token}`, f.person.id), noCredentials, label);
  }
  // A server-mode App: its own refusal, not the person's 404.
  assert.deepEqual(await check(app, f.serverMode, f.person.id), {
    status: 403,
    headers: noCredentials.headers,
    body: JSON.stringify({ error: "This App signs people in per Server, so it has no account-mode logins to check.", code: "account_login_mode_required", errorCode: "account_login_mode_required" }),
  });
  // Not on the Server-scoped mount.
  const scoped = await fetch(`${app.baseUrl}/oidc/${f.a.id}/api/oauth/account-logins/${f.person.id}`, { headers: { Authorization: basic(f.client) } });
  assert.equal(scoped.status, 404);
});

test("outcome counts are logged per App once a minute, with no sub in them; switched-off answers counted apart from misses", async ({ app }) => {
  const f = await seed(app);
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // Earlier tests' windows, logged now, so only this test's is left.
  flushAccountLoginStatusLogsForTests();
  info.mockClear();
  warn.mockClear();
  try {
    assert.equal((await check(app, f.client, f.person.id)).status, 200);
    for (let i = 0; i < 20; i += 1) assert.equal((await check(app, f.client, randomUUID())).status, 404);
    await suspendApp(f.client.id, true);
    assert.equal((await check(app, f.client, f.person.id)).status, 503);
    flushAccountLoginStatusLogsForTests();
    const logged = [...info.mock.calls, ...warn.mock.calls].filter(([line]) => typeof line === "string" && line.startsWith("[oauth-account-login-status]"));
    assert.deepEqual(logged, [["[oauth-account-login-status] many misses", { clientId: f.client.id, windowSeconds: 60, found: 1, notFound: 20, switchedOff: 1 }]]);
    assert.ok(!JSON.stringify(logged).includes(f.person.id));
  } finally {
    info.mockRestore();
    warn.mockRestore();
  }
});

limitedTest("limited per App on its own budget: misses spend it too, another App and wrong secrets do not", async ({ app }) => {
  const f = await seed(app);
  vi.spyOn(console, "info").mockImplementation(() => {});
  // A wrong secret spends the per-IP invalid budget, never APP's.
  assert.equal((await status(app, basic({ clientId: f.client.clientId, clientSecret: "wrong" }), f.person.id)).status, 401);
  assert.equal((await check(app, f.client, f.person.id)).status, 200);
  assert.equal((await check(app, f.client, randomUUID())).status, 404);
  const limited = await check(app, f.client, f.person.id);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers["cache-control"], "private, no-store");
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  assert.equal((await check(app, f.other, f.person.id)).status, 200, "another App's budget");
  // The installation-token budget is separate (unlimited here).
  const [install] = await getDb().select({ id: oauthClientInstalls.id }).from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.clientId, f.client.id), eq(oauthClientInstalls.serverId, f.a.id)));
  const minted = await fetch(`${app.baseUrl}/api/oauth/installation-token`, {
    method: "POST",
    headers: { Authorization: basic(f.client), "Content-Type": "application/json" },
    body: JSON.stringify({ installation_id: install!.id }),
  });
  assert.equal(minted.status, 200);
});
