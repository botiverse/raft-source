import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import type { Database } from "../db/index";
import {
  appInstallationRemovals,
  notificationDeliveries,
  notificationEvents,
  notificationRecipients,
  oauthAccessRequests,
  oauthAccessTokens,
  oauthClientInstalls,
  oauthClients,
  oauthGrants,
  type servers,
  type users,
} from "../db/schema";
import { createAgent, deleteAgent } from "../services/agentService";
import { drainAppNotificationDeliveries } from "../services/appNotificationDeliveryService";
import { __setAppWebhookEncryptionKeyForTests, configureAppWebhook } from "../services/appWebhookConfigService";
import {
  createOAuthClient,
  issueHumanAuthorizationCode,
  uninstallMarketplaceOAuthClient,
  uninstallOAuthClientInstallsOfClosedServer,
} from "../services/oauthService";
import { deleteServer, softDeleteServerInTransaction } from "../services/serverService";
import { signInForTest } from "../test/integration/credentials";
import { decidePublishReview } from "../test/marketplaceReviewFixture";

// #proj-stamp:#174 (contract: #proj-stamp:f800ffef, AppFather 488d3871,
// Warden 4ae8bf2f, Tenny 57ae5e1d). An App is told, explicitly, that its
// installation on a Server is gone or that an agent it held a grant for was
// deleted (a `reason` added to refusals whose status and body stay as they
// were), and is pushed `installation.removed`. It learns only about its own
// past installation or an agent it once held a grant for; everything else is
// today's 404, byte for byte. docs/raft-app/README.md "Refusal reasons".

const test = createApiTest({ skipAuthRateLimit: true });

type Human = typeof users.$inferSelect;
type Server = typeof servers.$inferSelect;
type Base = { baseUrl: string };

const LOOKUP_NOT_FOUND = { error: "Active installation not found", code: "installation_not_found", errorCode: "installation_not_found" };
const AGENT_NOT_FOUND = { error: "Agent not found", code: "not_found", errorCode: "not_found" };
const SCOPES = ["openid", "profile", "identity"];

test.beforeEach(() => {
  __setAppWebhookEncryptionKeyForTests(Buffer.alloc(32, 5));
});

test.afterEach(() => {
  __setAppWebhookEncryptionKeyForTests(null);
});

/** A third-party App published from `source`, with a webhook unless `webhook: false`. */
async function createApp(input: { owner: Human; source: Server; webhook?: boolean }) {
  const key = `removed-${randomUUID().slice(0, 8)}`;
  const { client, clientSecret } = await createOAuthClient({
    serverId: input.source.id,
    createdByUserId: input.owner.id,
    appType: "third_party_global",
    clientId: key,
    name: key,
    returnUrl: `https://${key}.example.test/callback`,
    allowedScopes: SCOPES,
  });
  const webhook = input.webhook === false
    ? null
    : await configureAppWebhook({ clientId: client.id, actorUserId: input.owner.id, endpointUrl: `https://${key}.example.test/raft` });
  return { client, clientSecret, secret: webhook?.secret ?? null };
}

type App = Awaited<ReturnType<typeof createApp>>;

async function install(db: Database, app: App, on: Server, owner: Human) {
  const [row] = await db.insert(oauthClientInstalls).values({
    serverId: on.id,
    clientId: app.client.id,
    installedByUserId: owner.id,
    status: "active",
    approvedScopes: SCOPES,
  }).returning();
  return row!;
}

function basic(app: App) {
  return `Basic ${Buffer.from(`${app.client.clientId}:${app.clientSecret}`).toString("base64")}`;
}

async function lookup(base: Base, app: App, serverId: string) {
  const res = await fetch(`${base.baseUrl}/api/oauth/installations/lookup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic(app) },
    body: JSON.stringify({ server_id: serverId }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function requestAgent(base: Base, app: App, body: { serverSlug: string; agentName?: string; agentId?: string }) {
  const res = await fetch(`${base.baseUrl}/api/oauth/requests/agent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic(app) },
    body: JSON.stringify({ ...body, scopes: SCOPES }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function exchange(base: Base, app: App, requestId: string) {
  const res = await fetch(`${base.baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: app.client.clientId,
      clientSecret: app.clientSecret,
      grantType: "urn:slock:grant-type:agent_request",
      requestId,
    }),
  });
  return { status: res.status, text: await res.text() };
}

/** Every installation.removed written about these Servers, with who it is addressed to and its delivery. */
async function removedEvents(db: Database, serverIds: string[]) {
  const rows = await db.select({
    event: notificationEvents,
    recipientType: notificationRecipients.recipientType,
    recipientId: notificationRecipients.recipientId,
    deliveryStatus: notificationDeliveries.status,
  }).from(notificationEvents)
    .leftJoin(notificationRecipients, eq(notificationRecipients.eventId, notificationEvents.id))
    .leftJoin(notificationDeliveries, eq(notificationDeliveries.notificationId, notificationRecipients.id))
    .where(and(eq(notificationEvents.eventType, "installation.removed"), inArray(notificationEvents.serverId, serverIds)));
  return rows.map((row) => ({
    serverId: row.event.serverId,
    installationId: row.event.subjectId,
    subjectType: row.event.subjectType,
    provenance: row.event.provenance,
    recipientType: row.recipientType,
    recipientId: row.recipientId,
    deliveryStatus: row.deliveryStatus,
  }));
}

async function removalRows(db: Database, clientId: string) {
  return db.select().from(appInstallationRemovals).where(eq(appInstallationRemovals.clientId, clientId));
}

test("lookup: a suspended installation and a removed one say so; a reinstall is the new installation; never installed, another App's and an unknown Server stay the identical 404", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const source = await seed.server({ owner });
  const server = await seed.server({ owner });
  const neverInstalled = await seed.server({ owner });
  const stamp = await createApp({ owner, source });
  const other = await createApp({ owner, source });
  const first = await install(db, stamp, server, owner);

  assert.equal((await lookup(app, stamp, server.id)).status, 200);

  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.id, first.id));
  assert.deepEqual(await lookup(app, stamp, server.id), { status: 404, body: { ...LOOKUP_NOT_FOUND, reason: "installation_suspended" } });
  await db.update(oauthClientInstalls).set({ status: "active" }).where(eq(oauthClientInstalls.id, first.id));

  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: server.id, clientId: stamp.client.id, revokedByUserId: owner.id }));
  const [record] = await removalRows(db, stamp.client.id);
  assert.ok(record);
  assert.deepEqual({ ...record, removedAt: "<time>" }, {
    installationId: first.id, clientId: stamp.client.id, serverId: server.id, removedAt: "<time>", reason: "uninstalled",
  });
  assert.deepEqual(await lookup(app, stamp, server.id), {
    status: 404,
    body: { ...LOOKUP_NOT_FOUND, reason: "installation_removed", installation_id: first.id, removed_at: record.removedAt.toISOString() },
  });

  // Probe rule: nothing about a Server it was never on, another App, or no Server at all.
  assert.deepEqual(await lookup(app, stamp, neverInstalled.id), { status: 404, body: LOOKUP_NOT_FOUND });
  assert.deepEqual(await lookup(app, other, server.id), { status: 404, body: LOOKUP_NOT_FOUND });
  assert.deepEqual(await lookup(app, stamp, randomUUID()), { status: 404, body: LOOKUP_NOT_FOUND });

  // Warden (1): after a reinstall the lookup describes the new installation, never the removed one.
  const second = await install(db, stamp, server, owner);
  const reinstalled = await lookup(app, stamp, server.id);
  assert.equal(reinstalled.status, 200);
  assert.equal(reinstalled.body.installation_id, second.id);
  assert.notEqual(second.id, first.id);
  assert.equal(reinstalled.body.reason, undefined);
});

test("requests/agent: a removed installation and an agent deleted after a grant say so; by name, or an id never held, it is the identical 404", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const source = await seed.server({ owner });
  const server = await seed.server({ owner });
  const neverInstalled = await seed.server({ owner });
  const stamp = await createApp({ owner, source });
  const installation = await install(db, stamp, server, owner);
  const held = await createAgent(server.id, `held-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  const neverHeld = await createAgent(server.id, `never-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  // A grant the App held once (revoked since): enough for agent_deleted.
  await db.insert(oauthGrants).values({
    serverId: server.id, agentId: held.id, clientId: stamp.client.id, scopes: SCOPES, grantedByUserId: owner.id, revokedAt: new Date(),
  });

  await deleteAgent(held.id);
  await deleteAgent(neverHeld.id);

  // Warden (2): only by agentId, only for an id this App held a grant for.
  assert.deepEqual(await requestAgent(app, stamp, { serverSlug: server.slug, agentId: held.id }), {
    status: 404, body: { ...AGENT_NOT_FOUND, reason: "agent_deleted" },
  });
  assert.deepEqual(await requestAgent(app, stamp, { serverSlug: server.slug, agentName: held.name }), { status: 404, body: AGENT_NOT_FOUND });
  assert.deepEqual(await requestAgent(app, stamp, { serverSlug: server.slug, agentId: neverHeld.id }), { status: 404, body: AGENT_NOT_FOUND });
  assert.deepEqual(await requestAgent(app, stamp, { serverSlug: server.slug, agentId: randomUUID() }), { status: 404, body: AGENT_NOT_FOUND });
  // Another App that never held a grant for it learns nothing.
  const other = await createApp({ owner, source });
  await install(db, other, server, owner);
  assert.deepEqual(await requestAgent(app, other, { serverSlug: server.slug, agentId: held.id }), { status: 404, body: AGENT_NOT_FOUND });

  // Suspended: today's 403 with the reason added.
  const live = await createAgent(server.id, `live-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  await db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.id, installation.id));
  assert.deepEqual(await requestAgent(app, stamp, { serverSlug: server.slug, agentId: live.id }), {
    status: 403,
    body: {
      error: "installation_suspended",
      error_description: "This App's installation on the agent's Server is suspended. A Server owner or admin must restore it first.",
      reason: "installation_suspended",
    },
  });
  await db.update(oauthClientInstalls).set({ status: "active" }).where(eq(oauthClientInstalls.id, installation.id));

  // Uninstalled: the unknown agent's 404, with the removed installation; by name, by id, or an agent that never existed.
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: server.id, clientId: stamp.client.id, revokedByUserId: owner.id }));
  const [record] = await removalRows(db, stamp.client.id);
  const removed = { ...AGENT_NOT_FOUND, reason: "installation_removed", installation_id: installation.id, removed_at: record!.removedAt.toISOString() };
  for (const body of [{ agentId: live.id }, { agentName: live.name }, { agentId: held.id }, { agentName: `nobody-${randomUUID().slice(0, 6)}` }]) {
    assert.deepEqual(await requestAgent(app, stamp, { serverSlug: server.slug, ...body }), { status: 404, body: removed }, JSON.stringify(body));
  }
  // A Server it was never on, and one that does not exist: the identical 404.
  const there = await createAgent(neverInstalled.id, `there-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  assert.deepEqual(await requestAgent(app, stamp, { serverSlug: neverInstalled.slug, agentId: there.id }), { status: 404, body: AGENT_NOT_FOUND });
  assert.deepEqual(await requestAgent(app, stamp, { serverSlug: `no-such-${randomUUID().slice(0, 8)}`, agentName: "x" }), { status: 404, body: AGENT_NOT_FOUND });
});

test("token exchange: a request the uninstall denied answers access_denied with the removed installation; a denial with the App still installed is the bare access_denied", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const source = await seed.server({ owner });
  const server = await seed.server({ owner });
  const stamp = await createApp({ owner, source });
  const installation = await install(db, stamp, server, owner);
  const agent = await createAgent(server.id, `worker-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  const request = async (status: "approved" | "denied") => (await db.insert(oauthAccessRequests).values({
    serverId: server.id, agentId: agent.id, clientId: stamp.client.id, principalType: "agent", scopes: ["openid"], status, resolvedAt: new Date(),
  }).returning())[0]!;

  const deniedByPerson = await request("denied");
  assert.deepEqual(await exchange(app, stamp, deniedByPerson.id), { status: 403, text: JSON.stringify({ error: "access_denied" }) });

  const open = await request("approved");
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: server.id, clientId: stamp.client.id, revokedByUserId: owner.id }));
  const [record] = await removalRows(db, stamp.client.id);
  const removed = { error: "access_denied", reason: "installation_removed", installation_id: installation.id, removed_at: record!.removedAt.toISOString() };
  assert.deepEqual(await exchange(app, stamp, open.id), { status: 403, text: JSON.stringify(removed) });

  // Reinstalled: the old request stays denied, and says nothing of a removal (Warden (1)).
  await install(db, stamp, server, owner);
  assert.deepEqual(await exchange(app, stamp, open.id), { status: 403, text: JSON.stringify({ error: "access_denied" }) });
});

test("a Server's deletion records each installation on it and tells only those Apps, with no actor; the record outlives the purge's uninstall and no second event is sent", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const source = await seed.server({ owner });
  const doomed = await seed.server({ owner });
  const kept = await seed.server({ owner });
  const onBoth = await createApp({ owner, source });
  const onKeptOnly = await createApp({ owner, source });
  const noWebhook = await createApp({ owner, source, webhook: false });
  const doomedInstall = await install(db, onBoth, doomed, owner);
  await install(db, onBoth, kept, owner);
  await install(db, onKeptOnly, kept, owner);
  const silentInstall = await install(db, noWebhook, doomed, owner);

  // Rolled back with the deletion: neither the record nor the event.
  await assert.rejects(db.transaction(async (tx) => {
    await softDeleteServerInTransaction(tx, doomed.id, { deletedByUserId: owner.id });
    throw new Error("roll back");
  }), /roll back/);
  assert.deepEqual(await removalRows(db, onBoth.client.id), []);
  assert.deepEqual(await removedEvents(db, [doomed.id, kept.id]), []);

  // An Agent request made before the deletion, approved and not exchanged yet.
  const worker = await createAgent(doomed.id, `worker-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  const [open] = await db.insert(oauthAccessRequests).values({
    serverId: doomed.id, agentId: worker.id, clientId: onBoth.client.id, principalType: "agent", scopes: ["openid"], status: "approved", resolvedAt: new Date(),
  }).returning();

  await deleteServer(doomed.id, { deletedByUserId: owner.id });
  const [record] = await removalRows(db, onBoth.client.id);
  assert.equal(record?.installationId, doomedInstall.id);
  assert.equal(record?.reason, "server_deleted");
  assert.equal((await removalRows(db, noWebhook.client.id))[0]?.installationId, silentInstall.id);
  assert.deepEqual(await removalRows(db, onKeptOnly.client.id), [], "an App not on the deleted Server has none");

  const sortById = <T extends { installationId: string | null }>(rows: T[]) => rows.sort((a, b) => a.installationId!.localeCompare(b.installationId!));
  assert.deepEqual(sortById(await removedEvents(db, [doomed.id, kept.id])), sortById([
    // Only the deleted Server's installations; the App without a webhook gets the event row, no delivery.
    { serverId: doomed.id, installationId: doomedInstall.id, subjectType: "installation", provenance: { reason: "server_deleted" }, recipientType: "app", recipientId: onBoth.client.id, deliveryStatus: "pending" },
    { serverId: doomed.id, installationId: silentInstall.id, subjectType: "installation", provenance: { reason: "server_deleted" }, recipientType: null, recipientId: null, deliveryStatus: null },
  ]));

  // The lookup answers from the record, though the installation row waits for the purge.
  assert.deepEqual(await lookup(app, onBoth, doomed.id), {
    status: 404,
    body: { ...LOOKUP_NOT_FOUND, reason: "installation_removed", installation_id: doomedInstall.id, removed_at: record!.removedAt.toISOString() },
  });
  assert.equal((await lookup(app, onBoth, kept.id)).status, 200, "its installation on another Server is untouched");
  // The token exchange refuses it as a removal, though the deletion left the request approved.
  assert.deepEqual(await exchange(app, onBoth, open!.id), {
    status: 403,
    text: JSON.stringify({ error: "access_denied", reason: "installation_removed", installation_id: doomedInstall.id, removed_at: record!.removedAt.toISOString() }),
  });

  // The closed-server purge's system uninstall: the record stays `server_deleted`, no second event.
  await db.transaction((tx) => uninstallOAuthClientInstallsOfClosedServer(tx, { serverId: doomed.id, limit: 20 }));
  assert.equal((await db.select().from(oauthClientInstalls).where(eq(oauthClientInstalls.serverId, doomed.id))).length, 0);
  assert.deepEqual((await removalRows(db, onBoth.client.id)).map((row) => row.reason), ["server_deleted"]);
  assert.equal((await removedEvents(db, [doomed.id, kept.id])).length, 2);

  // Tenny (1): no key to servers, so the purge's server rows step never reaches it.
  const { rows: keys } = await db.execute<{ referenced: string }>(sql`
    SELECT confrelid::regclass::text AS referenced FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.app_installation_removals'::regclass AND contype = 'f'`);
  assert.deepEqual(keys.map((key) => key.referenced), ["oauth_clients"]);
});

test("installation.removed is delivered to the App's webhook, signed with its webhook secret, after the installation is gone, with the lookup's removed_at", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const source = await seed.server({ owner });
  const server = await seed.server({ owner });
  const stamp = await createApp({ owner, source });
  const installation = await install(db, stamp, server, owner);
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: server.id, clientId: stamp.client.id, revokedByUserId: owner.id }));
  const [record] = await removalRows(db, stamp.client.id);

  const posts: Array<{ endpointUrl: string; body: string; headers: Record<string, string> }> = [];
  const drained = await drainAppNotificationDeliveries({ post: async (input) => {
    posts.push(input);
    return { status: 204 };
  } });
  assert.deepEqual({ claimed: drained.claimed, delivered: drained.delivered }, { claimed: 1, delivered: 1 });
  const [sent] = posts;
  assert.ok(sent);
  assert.equal(sent.endpointUrl, `https://${stamp.client.clientId}.example.test/raft`);
  const expectedSignature = createHmac("sha256", stamp.secret!).update(`${sent.headers["x-raft-timestamp"]}.${sent.body}`).digest("hex");
  assert.equal(sent.headers["x-raft-signature"], `v1=${expectedSignature}`);
  const body = JSON.parse(sent.body) as { delivery_id: string; event: { id: string } };
  const removedAt = record!.removedAt.toISOString();
  assert.deepEqual({ ...body, delivery_id: "<delivery>", event: { ...body.event, id: "<event>" } }, {
    installation_id: installation.id,
    delivery_id: "<delivery>",
    attempt: 1,
    event: {
      id: "<event>",
      type: "installation.removed",
      server_id: server.id,
      occurred_at: removedAt,
      subject: { type: "installation", id: installation.id },
      provenance: {},
      data: { installation_id: installation.id, server_id: server.id, removed_at: removedAt, reason: "uninstalled" },
    },
  });

  // One time everywhere (Stamp compares session issue times with it, Tenny 61f6a83e): the event's
  // removed_at is the durable record's, the uninstall transaction's, and the lookup's.
  const looked = await lookup(app, stamp, server.id);
  assert.equal(looked.body.removed_at, removedAt);
  assert.equal((body as unknown as { event: { data: { removed_at: string } } }).event.data.removed_at, looked.body.removed_at);

  // A reinstall changes nothing about it: the next one is about the new installation.
  await install(db, stamp, server, owner);
  assert.equal((await drainAppNotificationDeliveries({ post: async () => ({ status: 204 }) })).claimed, 0);
});

test("an offline marketplace approval records each installation it removes and queues the App's installation.removed in its own transaction", async ({ db, seed }) => {
  const owner = await seed.human();
  const source = await seed.server({ owner });
  const external = await seed.server({ owner });
  const stamp = await createApp({ owner, source });
  await db.update(oauthClients).set({ description: "An App going offline.", publishStatus: "unpublish_requested" }).where(eq(oauthClients.id, stamp.client.id));
  const externalInstall = await install(db, stamp, external, owner);

  const result = await decidePublishReview({ clientId: stamp.client.id, reviewerUserId: owner.id, decision: "approve" });
  assert.equal(result.status, "private");
  const [record] = await removalRows(db, stamp.client.id);
  assert.deepEqual({ ...record, removedAt: "<time>" }, {
    installationId: externalInstall.id, clientId: stamp.client.id, serverId: external.id, removedAt: "<time>", reason: "uninstalled",
  });
  assert.deepEqual(await removedEvents(db, [external.id]), [{
    serverId: external.id, installationId: externalInstall.id, subjectType: "installation", provenance: { reason: "uninstalled" },
    recipientType: "app", recipientId: stamp.client.id, deliveryStatus: "pending",
  }]);
  const [event] = await db.select({ occurredAt: notificationEvents.occurredAt }).from(notificationEvents)
    .where(and(eq(notificationEvents.eventType, "installation.removed"), eq(notificationEvents.subjectId, externalInstall.id)));
  assert.equal(event!.occurredAt.getTime(), record!.removedAt.getTime());
});

test("an Agent's token names the installation it was issued under: absent without one (server-local), the new id after a reinstall", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const source = await seed.server({ owner });
  const server = await seed.server({ owner });
  const stamp = await createApp({ owner, source });
  const agent = await createAgent(server.id, `worker-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  const approved = async (clientId: string) => (await db.insert(oauthAccessRequests).values({
    serverId: server.id, agentId: agent.id, clientId, principalType: "agent", scopes: ["openid", "profile"], status: "approved", resolvedAt: new Date(),
  }).returning())[0]!;
  const tokenInstallation = async (client: App, requestId: string) => {
    const res = await exchange(app, client, requestId);
    assert.equal(res.status, 200, res.text);
    return (JSON.parse(res.text) as { installation_id?: string }).installation_id;
  };

  const first = await install(db, stamp, server, owner);
  assert.equal(await tokenInstallation(stamp, (await approved(stamp.client.id)).id), first.id);

  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: server.id, clientId: stamp.client.id, revokedByUserId: owner.id }));
  const second = await install(db, stamp, server, owner);
  assert.equal(await tokenInstallation(stamp, (await approved(stamp.client.id)).id), second.id);
  assert.notEqual(second.id, first.id);

  // A server-local App of this Server with no installation row: no installation_id.
  const key = `local-${randomUUID().slice(0, 8)}`;
  const local = await createOAuthClient({
    serverId: server.id, createdByUserId: owner.id, appType: "server_local", clientId: key, name: key,
    returnUrl: `https://${key}.example.test/callback`, allowedScopes: SCOPES,
  });
  await db.delete(oauthClientInstalls).where(eq(oauthClientInstalls.clientId, local.client.id));
  const localApp: App = { client: local.client, clientSecret: local.clientSecret, secret: null };
  assert.equal(await tokenInstallation(localApp, (await approved(local.client.id)).id), undefined);
});

/** A person's Server-bound authorization code for `client` on `server`, asked for from a live web sign-in. */
async function personCode(client: App, person: Human, server: Server, scopes: string[]) {
  const { code } = await issueHumanAuthorizationCode({
    clientKey: client.client.clientId, userId: person.id, serverId: server.id, returnUrl: client.client.returnUrl, scopes,
    approverSessionFamilyId: (await signInForTest(person.id)).familyId,
  });
  return code;
}

async function exchangeCode(base: Base, client: App, code: string) {
  const res = await fetch(`${base.baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: client.client.clientId, clientSecret: client.clientSecret, grantType: "authorization_code", code }),
  });
  return { status: res.status, text: await res.text() };
}

test("a person's code: its Server-bound token names the active installation; on a deleted Server it is the bare access_denied at exchange, with or without openid, and no token is written", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const source = await seed.server({ owner });
  const server = await seed.server({ owner });
  const stamp = await createApp({ owner, source });
  const installation = await install(db, stamp, server, owner);

  // Server-bound, with and without openid: the token answer adds the installation it was issued under.
  for (const scopes of [SCOPES, ["profile"]]) {
    const res = await exchangeCode(app, stamp, await personCode(stamp, owner, server, scopes));
    assert.equal(res.status, 200, res.text);
    const body = JSON.parse(res.text) as Record<string, unknown>;
    assert.equal(body.installation_id, installation.id, JSON.stringify(scopes));
    assert.equal(Object.keys(body).at(-1), "installation_id", "added after today's fields, which are unchanged");
  }

  // Codes issued before the Server's deletion, still live: refused, with no `reason` for a person.
  const withOpenid = await personCode(stamp, owner, server, SCOPES);
  const withoutOpenid = await personCode(stamp, owner, server, ["profile"]);
  const tokensBefore = (await db.select({ id: oauthAccessTokens.id }).from(oauthAccessTokens).where(eq(oauthAccessTokens.serverId, server.id))).length;
  await deleteServer(server.id, { deletedByUserId: owner.id });
  for (const code of [withOpenid, withoutOpenid]) {
    assert.deepEqual(await exchangeCode(app, stamp, code), { status: 403, text: JSON.stringify({ error: "access_denied" }) });
  }
  assert.equal(
    (await db.select({ id: oauthAccessTokens.id }).from(oauthAccessTokens).where(eq(oauthAccessTokens.serverId, server.id))).length,
    tokensBefore,
    "no token is issued on a deleted Server",
  );
});
