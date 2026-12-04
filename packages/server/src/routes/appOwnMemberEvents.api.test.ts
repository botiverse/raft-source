import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import type { createSeed } from "../test/integration/seed";
import { seedBoundGuest } from "../test/guestFixture";
import type { Database } from "../db/index";
import {
  accountDeletionRequests,
  featureFlags,
  notificationDeliveries,
  notificationRecipients,
  oauthAccessTokens,
  oauthClientInstalls,
  oauthClients,
  oauthUserConsents,
  users,
} from "../db/schema";
import { OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { createOAuthClient, uninstallMarketplaceOAuthClient } from "../services/oauthService";
import { revokeAccountAppLogin } from "../services/oauthAccountLogin";
import { addMember, removeMember, transitionMemberRole } from "../services/serverService";
import { createAgent, deleteAgent } from "../services/agentService";
import { requestAccountDeletion } from "../services/accountDeletion/requests";
import {
  ACCOUNT_DELETION_LOGIN_ROWS_HOLD_MS,
  cleanUpRetiredAccounts,
  retireDueAccounts,
  runAccountDeletionCleanup,
} from "../services/accountDeletion/cleanup";
import { __setAppWebhookEncryptionKeyForTests, configureAppWebhook } from "../services/appWebhookConfigService";
import { __setAppMemberRefKeyForTests, deriveAppMemberRef } from "../services/appOutboundProjectionService";
import { currentAppPermissionSet } from "../services/appPermissionExpectation";
import {
  createAppOutboundPermissionRevision,
  updateAppInstallationGrant,
  updateAppInstallationSubscriptions,
} from "../services/appOutboundPermissionService";
import { drainAppNotificationDeliveries, emitAppFacingMemberEvents } from "../services/appNotificationDeliveryService";

// #proj-apps:#98 (Tenny 778a02c7, Warden dd8a2cc7/fa6881f7): an account-mode
// App whose installation lacks `server` gets the membership events of the
// person who signed in to it for every Server, and only theirs.
const test = createApiTest({ skipAuthRateLimit: true });

const OWN_EVENTS = ["server.member_added", "server.member_removed", "server.member_role_changed"];

test.beforeEach(() => {
  __setAppWebhookEncryptionKeyForTests(Buffer.alloc(32, 7));
  __setAppMemberRefKeyForTests(Buffer.alloc(32, 9));
});

test.afterEach(() => {
  __setAppWebhookEncryptionKeyForTests(null);
  __setAppMemberRefKeyForTests(null);
});

/** The global account-login switch oauth_account_login for everyone: on, or off with its kill switch. */
async function setAccountLogin(db: Database, on: boolean) {
  const values = { enabled: true, killSwitch: !on, defaultEnabled: true };
  await db.insert(featureFlags).values({ key: OAUTH_ACCOUNT_LOGIN_FEATURE_FLAG_KEY, randomizationUnit: "user", salt: "own-events-test", ...values })
    .onConflictDoUpdate({ target: featureFlags.key, set: values });
}

type Seed = ReturnType<typeof createSeed>;
type Human = typeof users.$inferSelect;

/**
 * An App from another Server (its developer's), declared through the
 * developer path and installed on `serverId` with only `approvedGroups`, its
 * webhook configured. Subscribing goes through the App's own path.
 */
async function installApp(db: Database, seed: Seed, input: {
  serverId: string;
  loginMode: "account" | "server";
  requestedGroups: string[];
  approvedGroups: string[];
  appType?: "third_party_global" | "server_local";
  subscribe?: boolean;
}) {
  const developer = await seed.human();
  const home = await seed.server({ owner: developer });
  const suffix = randomUUID().slice(0, 8);
  const { client } = await createOAuthClient({
    serverId: home.id, createdByUserId: developer.id, appType: input.appType ?? "third_party_global",
    name: `Own events ${suffix}`, clientId: `own-events-${suffix}`, returnUrl: "https://app.example.test/callback",
  });
  await db.update(oauthClients).set({ loginMode: input.loginMode }).where(eq(oauthClients.id, client.id));
  const declared = await createAppOutboundPermissionRevision({
    clientId: client.id, actor: { type: "human", id: developer.id }, groups: input.requestedGroups, events: OWN_EVENTS,
  });
  assert.ok(declared);
  const [install] = await db.insert(oauthClientInstalls).values({
    serverId: input.serverId, clientId: client.id, installedByUserId: developer.id, approvedRequestRevisionId: declared.revision.id,
    approvedGroups: input.approvedGroups, grantRevision: 1,
  }).returning();
  await configureAppWebhook({ clientId: client.id, actorUserId: developer.id, endpointUrl: "https://app.example.test/raft" });
  if (input.subscribe !== false) {
    await updateAppInstallationSubscriptions({ installationId: install!.id, clientId: client.id, subscribedEvents: OWN_EVENTS, actor: { type: "app" } });
  }
  return { client, install: install! };
}

/** `user`'s account-mode login to the App: a consent and a login token, no Server. */
async function signInForEveryServer(db: Database, clientId: string, user: Human) {
  await db.insert(oauthAccessTokens).values({ clientId, userId: user.id, principalType: "human", serverId: null, tokenHash: randomUUID(), scopes: ["openid"], expiresAt: new Date(Date.now() + 60 * 60 * 1000) });
  await db.insert(oauthUserConsents).values({ clientId, userId: user.id, serverId: null, scopes: ["openid"], source: "login" });
}

type Post = { installation_id: string; event: { type: string; subject: Record<string, unknown>; provenance: Record<string, unknown> } };

async function drain() {
  const posts: Post[] = [];
  const summary = await drainAppNotificationDeliveries({
    batchSize: 100,
    post: async ({ body }) => { posts.push(JSON.parse(body) as Post); return { status: 204 }; },
  });
  return { summary, posts };
}

async function deliveryRowsFor(db: Database, installationId: string) {
  return db.select({ status: notificationDeliveries.status, reason: notificationDeliveries.terminalReason })
    .from(notificationRecipients)
    .innerJoin(notificationDeliveries, eq(notificationDeliveries.notificationId, notificationRecipients.id))
    .where(eq(notificationRecipients.recipientId, installationId));
}

function serverHeaders(token: string, serverId: string) {
  return { Authorization: `Bearer ${token}`, "X-Server-Id": serverId, "Content-Type": "application/json" };
}

test("(a) agent-only installation of an account-mode App: the signed-in person's own role change, removal and leaving arrive, with sub", async ({ app, db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const { client, install } = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);

  // Approving an update keeps the subscription: the App still requests the events.
  const [current] = await db.select({ allowedScopes: oauthClients.allowedScopes, outboundCurrentGroups: oauthClients.outboundCurrentGroups })
    .from(oauthClients).where(eq(oauthClients.id, client.id));
  const approved = await updateAppInstallationGrant({ installationId: install.id, actorUserId: owner.id, expected: currentAppPermissionSet(current!) });
  assert.deepEqual(approved?.subscribedEvents, OWN_EVENTS);

  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "admin" });
  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "member" });
  await removeMember(server.id, person.id);
  // Leaving a Server revokes only its Server-bound logins: rejoining needs no new sign-in.
  await addMember(server.id, person.id);
  const left = await fetch(`${app.baseUrl}/api/servers/${server.id}/leave`, { method: "POST", headers: serverHeaders(await tokenForHuman(person.email), server.id) });
  assert.equal(left.status, 200, await left.clone().text());

  const { summary, posts } = await drain();
  assert.equal(summary.suppressed, 0);
  const ref = deriveAppMemberRef({ clientId: client.id, installationId: install.id, principalId: person.id });
  assert.deepEqual(posts.map((post) => [post.installation_id, post.event.type, post.event.provenance.role, post.event.provenance.reason ?? null]), [
    [install.id, "server.member_role_changed", "admin", null],
    [install.id, "server.member_role_changed", "member", null],
    [install.id, "server.member_removed", "member", "removed"],
    [install.id, "server.member_added", "member", "added"],
    [install.id, "server.member_removed", "member", "left"],
  ]);
  for (const post of posts) {
    assert.deepEqual(post.event.subject, { type: "member", principal_type: "human", ...ref, sub: person.id });
  }
});

test("(b) agent-only installation: no row for a member who never signed in, an agent, or a guest joining or leaving", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human(), stranger = await seed.human(), guest = await seed.human();
  const server = await seed.server({ owner, members: [person, stranger] });
  const { client, install } = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);
  // The guest signed in too: it is the guest role, not a missing login, that keeps them out.
  await signInForEveryServer(db, client.id, guest);

  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: stranger.id, nextRole: "admin" });
  await removeMember(server.id, stranger.id);
  const agent = await createAgent(server.id, `OwnEventsBot${randomUUID().slice(0, 4)}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: owner.id });
  await deleteAgent(agent.id);
  // A guest joining (an accepted external invite emits this) and leaving.
  await emitAppFacingMemberEvents({
    serverId: server.id, eventType: "server.member_added", members: [{ principalType: "human", principalId: guest.id, role: "guest" }],
    provenance: { source: "server_service", actor_type: "human", reason: "added" },
  });
  await seedBoundGuest({ serverId: server.id, userId: guest.id });
  await removeMember(server.id, guest.id);
  assert.deepEqual(await deliveryRowsFor(db, install.id), []);

  // The witness: the signed-in member's own change does get a row.
  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "admin" });
  assert.equal((await deliveryRowsFor(db, install.id)).length, 1);
});

const NO_EXTERNAL_CALLS = { deps: { deleteResendContact: async () => {}, cancelScheduledEmail: async () => {}, cancelStripeSubscription: async () => {} } };

/** The person's account deletion, due now. */
async function scheduleDeletion(db: Database, person: Human) {
  const outcome = await requestAccountDeletion({ userId: person.id, source: "self", actorUserId: person.id });
  assert.equal(outcome.kind, "scheduled");
  await db.update(accountDeletionRequests).set({ scheduledFor: new Date(Date.now() - 60_000) })
    .where(and(eq(accountDeletionRequests.userId, person.id), eq(accountDeletionRequests.state, "pending")));
}

async function loginRowCounts(db: Database, userId: string) {
  const tokens = await db.select({ id: oauthAccessTokens.id }).from(oauthAccessTokens).where(eq(oauthAccessTokens.userId, userId));
  const consents = await db.select({ id: oauthUserConsents.id }).from(oauthUserConsents).where(eq(oauthUserConsents.userId, userId));
  return { tokens: tokens.length, consents: consents.length };
}

test("(c) an account deletion still tells the App with sub, though it revokes the login in the same transaction", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const { client, install } = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);

  await scheduleDeletion(db, person);
  await retireDueAccounts(NO_EXTERNAL_CALLS);
  const [consent] = await db.select({ revokedAt: oauthUserConsents.revokedAt }).from(oauthUserConsents).where(eq(oauthUserConsents.userId, person.id));
  assert.ok(consent?.revokedAt, "the retirement revoked the consent");

  const { posts } = await drain();
  assert.deepEqual(posts.map((post) => [post.installation_id, post.event.type, post.event.provenance.reason, post.event.subject.sub]), [
    [install.id, "server.member_removed", "account_deleted", person.id],
  ]);
});

test("(c2) the hourly cleanup keeps the person's login rows until their removal is delivered, then deletes them", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const { client, install } = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);
  await scheduleDeletion(db, person);

  // Phase A and phase B in one run, as hourly: the rows delivery reads stay, the rest of phase B goes on.
  const first = await runAccountDeletionCleanup(NO_EXTERNAL_CALLS);
  assert.deepEqual([first.retired, first.completed, first.resumeLater], [[person.id], [], [person.id]]);
  assert.deepEqual(await loginRowCounts(db, person.id), { tokens: 1, consents: 1 });

  const { posts } = await drain();
  assert.deepEqual(posts.map((post) => [post.installation_id, post.event.type, post.event.provenance.reason, post.event.subject.sub]), [
    [install.id, "server.member_removed", "account_deleted", person.id],
  ]);

  // Delivered: the next run deletes them and completes the deletion.
  const second = await runAccountDeletionCleanup(NO_EXTERNAL_CALLS);
  assert.deepEqual([second.completed, second.resumeLater], [[person.id], []]);
  assert.deepEqual(await loginRowCounts(db, person.id), { tokens: 0, consents: 0 });
});

test("(c3) a day after the retirement the login rows go even with the removal still undelivered", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const { client, install } = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);
  await scheduleDeletion(db, person);

  await retireDueAccounts(NO_EXTERNAL_CALLS);
  assert.deepEqual((await deliveryRowsFor(db, install.id)).map((row) => row.status), ["pending"]);
  const [request] = await db.select({ retiredAt: accountDeletionRequests.accountRetiredAt }).from(accountDeletionRequests)
    .where(eq(accountDeletionRequests.userId, person.id));
  const justBefore = new Date(request!.retiredAt!.getTime() + ACCOUNT_DELETION_LOGIN_ROWS_HOLD_MS - 60_000);
  assert.deepEqual((await cleanUpRetiredAccounts({ ...NO_EXTERNAL_CALLS, now: justBefore })).resumeLater, [person.id]);
  assert.deepEqual(await loginRowCounts(db, person.id), { tokens: 1, consents: 1 });

  const past = new Date(request!.retiredAt!.getTime() + ACCOUNT_DELETION_LOGIN_ROWS_HOLD_MS + 60_000);
  assert.deepEqual((await cleanUpRetiredAccounts({ ...NO_EXTERNAL_CALLS, now: past })).completed, [person.id]);
  assert.deepEqual(await loginRowCounts(db, person.id), { tokens: 0, consents: 0 });
  assert.deepEqual((await deliveryRowsFor(db, install.id)).map((row) => row.status), ["pending"], "the delivery itself is untouched");
});

test("(d) after the person revokes their consent only a queued removal still goes", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const { client, install } = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);

  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "admin" });
  await removeMember(server.id, person.id);
  assert.ok(await revokeAccountAppLogin({ userId: person.id, clientKey: client.clientId }));

  const { summary, posts } = await drain();
  assert.deepEqual(posts.map((post) => [post.event.type, post.event.subject.sub]), [["server.member_removed", person.id]]);
  assert.equal(summary.suppressed, 1);
  assert.deepEqual((await deliveryRowsFor(db, install.id)).map((row) => row.reason).sort(), ["authority_or_visibility_changed", null]);
});

test("(e) with the account-login switch off only the person's own removal still goes, with sub; their other own events are held", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const { client, install } = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);
  const subject = { type: "member", principal_type: "human", ...deriveAppMemberRef({ clientId: client.id, installationId: install.id, principalId: person.id }), sub: person.id };

  // Queued while on, sent while off: the role change is held, the removal goes.
  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "admin" });
  await removeMember(server.id, person.id);
  await setAccountLogin(db, false);
  const queued = await drain();
  assert.deepEqual(queued.posts.map((post) => [post.event.type, post.event.provenance.role, post.event.subject]), [
    ["server.member_removed", "admin", subject],
  ]);
  assert.equal(queued.summary.suppressed, 1);

  // Off at emit time: an addition and a role change get no row; a removal,
  // and a change from member to guest (Raft refuses it today; emitted as a
  // transition would, as in (f)), do.
  await addMember(server.id, person.id);
  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "admin" });
  assert.equal((await deliveryRowsFor(db, install.id)).length, 2);
  await removeMember(server.id, person.id);
  await addMember(server.id, person.id);
  await emitAppFacingMemberEvents({
    serverId: server.id, eventType: "server.member_role_changed", members: [{ principalType: "human", principalId: person.id, role: "guest" }],
    provenance: { source: "server_service", actor_type: "human", previous_role: "member" },
  });
  assert.equal((await deliveryRowsFor(db, install.id)).length, 4);
  const offAtEmit = await drain();
  assert.equal(offAtEmit.summary.suppressed, 0);
  assert.deepEqual(offAtEmit.posts.map((post) => [post.event.type, post.event.provenance.role, post.event.subject]), [
    ["server.member_removed", "admin", subject],
    ["server.member_removed", "member", subject],
  ]);
});

test("(e2) the App's own suspension, like the global switch, holds every own event but a removal", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const { client, install } = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);

  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "admin" });
  await db.update(oauthClients).set({ accountLoginSuspendedAt: new Date(), accountLoginSuspendedReason: "incident pause" }).where(eq(oauthClients.id, client.id));
  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "member" });
  await removeMember(server.id, person.id);
  await addMember(server.id, person.id);
  assert.equal((await deliveryRowsFor(db, install.id)).length, 2, "the change while on, and the removal");
  const { summary, posts } = await drain();
  assert.equal(summary.suppressed, 1, "the change queued while on");
  assert.deepEqual(posts.map((post) => [post.installation_id, post.event.type, post.event.provenance.role, post.event.subject.sub]), [
    [install.id, "server.member_removed", "member", person.id],
  ]);
});

test("(e3) with the switch off, a revoked consent still lets a queued removal go and an uninstalled App gets nothing", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const kept = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  const gone = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, kept.client.id, person);
  await signInForEveryServer(db, gone.client.id, person);

  await removeMember(server.id, person.id);
  assert.ok(await revokeAccountAppLogin({ userId: person.id, clientKey: kept.client.clientId }));
  await setAccountLogin(db, false);
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: server.id, clientId: gone.client.id, revokedByUserId: owner.id }));
  // After the uninstall: no installation, so no row at all.
  await addMember(server.id, person.id);
  await removeMember(server.id, person.id);

  const { posts } = await drain();
  assert.deepEqual(posts.filter((post) => post.event.type.startsWith("server.member_"))
    .map((post) => [post.installation_id, post.event.type, post.event.subject.sub]), [
    [kept.install.id, "server.member_removed", person.id],
  ]);
});

test("(f) without server a guest is a non-member: member to guest is a removal, guest to member an addition; with server unchanged", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const own = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent"], approvedGroups: ["agent"] });
  const full = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["server"], approvedGroups: ["server"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, own.client.id, person);

  // Raft refuses member to guest today (transition_forbidden); the event is still defined, so emit it as a transition would.
  await emitAppFacingMemberEvents({
    serverId: server.id, eventType: "server.member_role_changed", members: [{ principalType: "human", principalId: person.id, role: "guest" }],
    provenance: { source: "server_service", actor_type: "human", previous_role: "member" },
  });
  await seedBoundGuest({ serverId: server.id, userId: person.id });
  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "member" });

  const { summary, posts } = await drain();
  assert.equal(summary.suppressed, 0);
  const seen = (installationId: string) => posts.filter((post) => post.installation_id === installationId)
    .map((post) => [post.event.type, post.event.provenance]);
  const base = { source: "server_service", actor_type: "human", principal_type: "human" };
  assert.deepEqual(seen(own.install.id), [
    ["server.member_removed", { ...base, role: "member" }],
    ["server.member_added", { ...base, role: "member" }],
  ]);
  assert.deepEqual(seen(full.install.id), [
    ["server.member_role_changed", { ...base, role: "guest", previous_role: "member" }],
    ["server.member_role_changed", { ...base, role: "member", previous_role: "guest" }],
  ]);
  assert.ok(posts.filter((post) => post.installation_id === own.install.id).every((post) => post.event.subject.sub === person.id));
});

test("(g) a server-local account-mode App installed on another Server gets no own-event rows there", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human();
  const server = await seed.server({ owner, members: [person] });
  const { client, install } = await installApp(db, seed, {
    serverId: server.id, loginMode: "account", appType: "server_local", requestedGroups: ["agent"], approvedGroups: ["agent"], subscribe: false,
  });
  // Its audience is its own Server, so it cannot subscribe here; put the subscription in place anyway.
  await assert.rejects(
    updateAppInstallationSubscriptions({ installationId: install.id, clientId: client.id, subscribedEvents: OWN_EVENTS, actor: { type: "app" } }),
    /Subscription exceeds approved event authority/,
  );
  await db.update(oauthClientInstalls).set({ subscribedEvents: OWN_EVENTS }).where(eq(oauthClientInstalls.id, install.id));
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);

  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "admin" });
  await removeMember(server.id, person.id);
  assert.deepEqual(await deliveryRowsFor(db, install.id), []);
});

test("(h) a server-mode App still needs server to declare or subscribe to member events", async ({ db, seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  await assert.rejects(
    installApp(db, seed, { serverId: server.id, loginMode: "server", requestedGroups: ["agent"], approvedGroups: ["agent"] }),
    /Event server\.member_added requires group server/,
  );
  // It asks for both; the Server approved only `agent`.
  const { client, install } = await installApp(db, seed, {
    serverId: server.id, loginMode: "server", requestedGroups: ["agent", "server"], approvedGroups: ["agent"], subscribe: false,
  });
  const subscribe = () => updateAppInstallationSubscriptions({ installationId: install.id, clientId: client.id, subscribedEvents: OWN_EVENTS, actor: { type: "app" } });
  await assert.rejects(subscribe(), /Subscription exceeds approved event authority/);
  // The same App in account mode may: then they are only its signed-in person's own.
  await db.update(oauthClients).set({ loginMode: "account" }).where(eq(oauthClients.id, client.id));
  assert.deepEqual((await subscribe())?.subscribedEvents, OWN_EVENTS);
});

test("(i) with server every member's events arrive as before; once server is revoked, queued events about other people are suppressed", async ({ db, seed }) => {
  const owner = await seed.human(), person = await seed.human(), stranger = await seed.human();
  const server = await seed.server({ owner, members: [person, stranger] });
  const { client, install } = await installApp(db, seed, { serverId: server.id, loginMode: "account", requestedGroups: ["agent", "server"], approvedGroups: ["agent", "server"] });
  await setAccountLogin(db, true);
  await signInForEveryServer(db, client.id, person);

  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: stranger.id, nextRole: "admin" });
  const before = await drain();
  assert.deepEqual(before.posts.map((post) => [post.event.type, post.event.subject.sub ?? null]), [["server.member_role_changed", null]]);

  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: stranger.id, nextRole: "member" });
  await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: person.id, nextRole: "admin" });
  await db.update(oauthClientInstalls).set({ approvedGroups: ["agent"] }).where(eq(oauthClientInstalls.id, install.id));
  const after = await drain();
  assert.equal(after.summary.suppressed, 1, "the stranger's change");
  assert.deepEqual(after.posts.map((post) => [post.event.type, post.event.provenance.role, post.event.subject.sub]), [
    ["server.member_role_changed", "admin", person.id],
  ]);
});
