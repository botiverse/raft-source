import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { seedBoundGuest } from "../test/guestFixture";
import type { Database } from "../db/index";
import {
  featureFlagRules,
  featureFlags,
  notificationDeliveries,
  oauthAccessTokens,
  oauthAppPermissionRevisions,
  oauthClientInstalls,
  oauthClients,
  oauthUserConsents,
} from "../db/schema";
import { OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { createOAuthClient } from "../services/oauthService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { __setAppMemberRefKeyForTests } from "../services/appOutboundProjectionService";
import { createAppOutboundPermissionRevision } from "../services/appOutboundPermissionService";
import { drainAppNotificationDeliveries, emitAppFacingNotificationEvent } from "../services/appNotificationDeliveryService";
import { __setAppWebhookEncryptionKeyForTests, configureAppWebhook } from "../services/appWebhookConfigService";
import { addMember, removeMember } from "../services/serverService";

// #proj-apps:#98 (Tenny 0530a2c3, Warden 7600ffe0 and e47da53c): an
// account-mode App reads its Server's own basic info, and gets the two
// server events, without `server` while someone eligible signed in to it for
// every Server. Members stay under `server`.

const test = createApiTest({ skipAuthRateLimit: true });

const SERVER_INFO_KEYS = ["id", "name", "slug", "avatar_url", "is_paid", "plan_tier"];
const FULL_SERVER_KEYS = ["id", "name", "slug", "avatar_url", "created_at", "config", "is_paid", "plan_tier", "members"];
const REFUSED = {
  status: 403,
  text: JSON.stringify({ error: "Installation credential lacks server read authority", code: "forbidden", errorCode: "forbidden" }),
  cache: "private, no-store",
  type: "application/json; charset=utf-8",
};

/** The kill switch oauth_account_login for everyone: on (enabled, default on), or off with its kill switch. */
async function setAccountLogin(db: Database, on: boolean) {
  const values = { enabled: true, killSwitch: !on, defaultEnabled: true };
  await db.insert(featureFlags).values({ key: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, randomizationUnit: "user", salt: "server-info-test", ...values })
    .onConflictDoUpdate({ target: featureFlags.key, set: values });
}

/** An App with `groups` and `events` declared, installed on `serverId` with `approved`. */
async function installApp(db: Database, input: {
  homeServerId: string;
  serverId: string;
  ownerId: string;
  groups: string[];
  approved: string[];
  events?: string[];
  appType?: "third_party_global" | "server_local";
  loginMode?: "server" | "account";
}) {
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: input.homeServerId, createdByUserId: input.ownerId, appType: input.appType ?? "third_party_global", name: `Server info ${suffix}`, clientId: `server-info-${suffix}` });
  const events = input.events ?? [];
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: input.groups, requestedEvents: events, state: "active", createdByType: "human", createdById: input.ownerId }).returning();
  await db.update(oauthClients).set({ loginMode: input.loginMode ?? "server", outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: input.groups, outboundCurrentEvents: events }).where(eq(oauthClients.id, client.client.id));
  await db.delete(oauthClientInstalls).where(and(eq(oauthClientInstalls.clientId, client.client.id), eq(oauthClientInstalls.serverId, input.serverId)));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: input.serverId, clientId: client.client.id, installedByUserId: input.ownerId, approvedRequestRevisionId: revision!.id, approvedGroups: input.approved, grantRevision: 1 }).returning();
  const credential = await mintAppInstallationCredential({ clientId: client.client.id, installationId: install!.id, requestedGroups: input.approved });
  assert.ok(credential);
  const login = async (userId: string, serverId: string | null) => {
    await db.insert(oauthAccessTokens).values({ clientId: client.client.id, userId, principalType: "human", serverId, tokenHash: randomUUID(), scopes: ["openid"], expiresAt: new Date("2020-01-01T01:00:00Z") });
    await db.insert(oauthUserConsents).values({ clientId: client.client.id, userId, serverId, scopes: ["openid"], source: "login" });
  };
  const revokeConsent = (userId: string, revokedAt: Date | null) => db.update(oauthUserConsents).set({ revokedAt })
    .where(and(eq(oauthUserConsents.clientId, client.client.id), eq(oauthUserConsents.userId, userId)));
  return { client, install: install!, token: credential.token, login, revokeConsent };
}

async function readServer(baseUrl: string, token: string) {
  const res = await fetch(`${baseUrl}/api/app-installation/server`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, text: await res.text(), cache: res.headers.get("cache-control"), type: res.headers.get("content-type") };
}

test("account mode with only agent: the Server's whitelisted basic info while someone eligible signed in; otherwise today's refusal", async ({ app, db, seed }) => {
  const owner = await seed.human(), person = await seed.human(), guest = await seed.human(), bound = await seed.human();
  const server = await seed.server({ owner, members: [person, guest, bound] });
  // This Server approved only `agent` (Stamp's 76 installations on 11-24).
  const fx = await installApp(db, { homeServerId: server.id, serverId: server.id, ownerId: owner.id, groups: ["server", "agent"], approved: ["agent"] });
  const read = () => readServer(app.baseUrl, fx.token);
  await setAccountLogin(db, true);

  // Server mode: the refusal every check below must match, byte for byte.
  await fx.login(bound.id, server.id);
  const serverModeRefusal = await read();
  assert.deepEqual(serverModeRefusal, REFUSED);

  await db.update(oauthClients).set({ loginMode: "account" }).where(eq(oauthClients.id, fx.client.client.id));
  assert.deepEqual(await read(), serverModeRefusal, "nobody signed in for every Server (only a Server-bound login)");
  await fx.login(guest.id, null);
  await seedBoundGuest({ serverId: server.id, userId: guest.id });
  assert.deepEqual(await read(), serverModeRefusal, "only a guest signed in");

  await fx.login(person.id, null);
  const ok = await read();
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.cache, "private, no-store");
  const body = JSON.parse(ok.text) as { installation_id: string; server: Record<string, unknown> };
  assert.equal(body.installation_id, fx.install.id);
  assert.deepEqual(Object.keys(body.server), SERVER_INFO_KEYS, "exactly the whitelist: no members, created_at or config");
  assert.equal("members" in body.server, false);
  assert.equal(body.server.id, server.id);
  assert.equal(body.server.slug, server.slug);
  assert.equal(body.server.plan_tier, "free");

  // Per person: a deny rule for the only signer is the refusal; lifting it restores the read.
  const [rule] = await db.insert(featureFlagRules).values({ flagKey: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, stage: "user", decision: "deny", values: [person.id] }).returning();
  assert.deepEqual(await read(), serverModeRefusal, "the only signer is outside the rollout");
  await db.delete(featureFlagRules).where(eq(featureFlagRules.id, rule!.id));
  assert.equal((await read()).status, 200);

  // Computed live: the last eligible person revoking or leaving ends it at once.
  await fx.revokeConsent(person.id, new Date());
  assert.deepEqual(await read(), serverModeRefusal, "consent revoked");
  await fx.revokeConsent(person.id, null);
  assert.equal((await read()).status, 200);
  await removeMember(server.id, person.id);
  assert.deepEqual(await read(), serverModeRefusal, "left the Server");
  await addMember(server.id, person.id);
  assert.equal((await read()).status, 200, "rejoined with the login still standing");
});

test("a server-local account-mode App installed on another Server gets the refusal there", async ({ app, db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const home = await seed.server({ owner, members: [person] });
  const other = await seed.server({ owner, members: [person] });
  await setAccountLogin(db, true);
  const fx = await installApp(db, { homeServerId: home.id, serverId: other.id, ownerId: owner.id, groups: ["server", "agent"], approved: ["agent"], appType: "server_local", loginMode: "account" });
  await fx.login(person.id, null);
  assert.deepEqual(await readServer(app.baseUrl, fx.token), REFUSED);
  // Witness: the same App and signer on its own Server read it.
  await db.delete(oauthClientInstalls).where(and(eq(oauthClientInstalls.clientId, fx.client.client.id), eq(oauthClientInstalls.serverId, home.id)));
  const [homeInstall] = await db.insert(oauthClientInstalls).values({ serverId: home.id, clientId: fx.client.client.id, installedByUserId: owner.id, approvedGroups: ["agent"], grantRevision: 1 }).returning();
  const homeCredential = await mintAppInstallationCredential({ clientId: fx.client.client.id, installationId: homeInstall!.id, requestedGroups: ["agent"] });
  assert.ok(homeCredential);
  assert.equal((await readServer(app.baseUrl, homeCredential.token)).status, 200);
});

test("server mode without server is refused as before; with server the full response, members included, in either mode", async ({ app, db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  await setAccountLogin(db, true);
  const agentOnly = await installApp(db, { homeServerId: server.id, serverId: server.id, ownerId: owner.id, groups: ["server", "agent"], approved: ["agent"] });
  await agentOnly.login(person.id, server.id);
  assert.deepEqual(await readServer(app.baseUrl, agentOnly.token), REFUSED, "a server-mode App is never eligible, signed in or not");

  __setAppMemberRefKeyForTests(Buffer.alloc(32, 7));
  try {
    for (const loginMode of ["server", "account"] as const) {
      const full = await installApp(db, { homeServerId: server.id, serverId: server.id, ownerId: owner.id, groups: ["server"], approved: ["server"], loginMode });
      const res = await readServer(app.baseUrl, full.token);
      assert.equal(res.status, 200, res.text);
      const body = JSON.parse(res.text) as { server: Record<string, unknown> & { members: unknown[] } };
      assert.deepEqual(Object.keys(body.server), FULL_SERVER_KEYS, `${loginMode} mode with server`);
      assert.ok(body.server.members.length >= 2, "owner and person at least; nobody signed in needed");
    }
  } finally {
    __setAppMemberRefKeyForTests(null);
  }
});

test("server.plan_changed reaches an agent-only account-mode install while someone eligible signed in, re-checked at send", async ({ app, db, seed }) => {
  __setAppWebhookEncryptionKeyForTests(Buffer.alloc(32, 7));
  try {
    const owner = await seed.human(), person = await seed.human();
    const dev = await seed.server({ owner });
    const server = await seed.server({ owner, members: [person] });
    await setAccountLogin(db, true);
    const events = ["server.plan_changed"];

    // Declaring them without `server`: account mode only.
    const fx = await installApp(db, { homeServerId: dev.id, serverId: server.id, ownerId: owner.id, groups: ["agent"], approved: ["agent"] });
    await assert.rejects(
      createAppOutboundPermissionRevision({ clientId: fx.client.client.id, actor: { type: "human", id: owner.id }, groups: ["agent"], events }),
      /Event server.plan_changed requires group server/,
    );
    await db.update(oauthClients).set({ loginMode: "account" }).where(eq(oauthClients.id, fx.client.client.id));
    // config is not in the whitelist, so its event still needs `server` (Tenny 53bc0962).
    await assert.rejects(
      createAppOutboundPermissionRevision({ clientId: fx.client.client.id, actor: { type: "human", id: owner.id }, groups: ["agent"], events: ["server.config_updated"] }),
      /Event server.config_updated requires group server/,
    );
    const declared = await createAppOutboundPermissionRevision({ clientId: fx.client.client.id, actor: { type: "human", id: owner.id }, groups: ["agent"], events });
    assert.deepEqual(declared?.currentEvents, events);
    assert.ok(await configureAppWebhook({ clientId: fx.client.client.id, actorUserId: owner.id, endpointUrl: "https://hooks.example.com/raft" }));

    const subscribe = (clientKey: string, secret: string, installationId: string) => fetch(`${app.baseUrl}/api/oauth/installations/${installationId}/subscriptions`, {
      method: "PUT",
      headers: { Authorization: `Basic ${Buffer.from(`${clientKey}:${secret}`).toString("base64")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ events }),
    });
    const subscribed = await subscribe(fx.client.client.clientId, fx.client.clientSecret, fx.install.id);
    assert.equal(subscribed.status, 200, await subscribed.clone().text());

    // A server-mode App's agent-only installation still can't subscribe.
    const serverMode = await installApp(db, { homeServerId: dev.id, serverId: server.id, ownerId: owner.id, groups: ["server", "agent"], approved: ["agent"], events });
    const refused = await subscribe(serverMode.client.client.clientId, serverMode.client.clientSecret, serverMode.install.id);
    assert.equal(refused.status, 400);
    assert.equal((await refused.json() as { error: string }).error, "Subscription exceeds approved event authority");

    const posts: Array<{ installation_id: string; event: Record<string, unknown> & { type: string; subject: unknown; provenance: unknown } }> = [];
    const drain = () => drainAppNotificationDeliveries({ post: async ({ body }) => { posts.push(JSON.parse(body)); return { status: 204 }; } });
    const emit = (eventType: "server.plan_changed") => emitAppFacingNotificationEvent({
      serverId: server.id, eventType, subjectType: "server", subjectId: server.id, provenance: { actor_type: "human", source: "test" },
    });

    // Nobody signed in: no recipient.
    assert.equal((await emit("server.plan_changed")).recipientCount, 0);

    await fx.login(person.id, null);
    assert.equal((await emit("server.plan_changed")).recipientCount, 1);
    assert.deepEqual(await drain(), { claimed: 1, delivered: 1, retried: 0, suppressed: 0, deadLettered: 0 });
    assert.equal(posts.length, 1);
    // The payload carries nothing beyond the whitelist: the Server's id, and no provenance.
    assert.deepEqual(Object.keys(posts[0]!), ["installation_id", "delivery_id", "attempt", "event"]);
    assert.deepEqual(Object.keys(posts[0]!.event), ["id", "type", "server_id", "occurred_at", "subject", "provenance"]);
    assert.deepEqual([posts[0]!.installation_id, posts[0]!.event.type, posts[0]!.event.subject, posts[0]!.event.provenance],
      [fx.install.id, "server.plan_changed", { type: "server", id: server.id }, {}]);

    // Queued, then the last signer revokes before delivery: suppressed at send.
    assert.equal((await emit("server.plan_changed")).recipientCount, 1);
    await fx.revokeConsent(person.id, new Date());
    assert.deepEqual(await drain(), { claimed: 1, delivered: 0, retried: 0, suppressed: 1, deadLettered: 0 });
    const [suppressed] = await db.select({ status: notificationDeliveries.status, reason: notificationDeliveries.terminalReason })
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.status, "suppressed"));
    assert.deepEqual(suppressed, { status: "suppressed", reason: "authority_or_visibility_changed" });
    assert.equal(posts.length, 1);
  } finally {
    __setAppWebhookEncryptionKeyForTests(null);
  }
});
