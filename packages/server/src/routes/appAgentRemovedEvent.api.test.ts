import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import type { Database } from "../db/index";
import {
  agents,
  appBotBindings,
  marketplaceReviewOutbox,
  notificationDeliveries,
  notificationEvents,
  notificationRecipients,
  oauthClientInstalls,
  oauthClients,
  type servers,
  type users,
} from "../db/schema";
import { createAgent, deleteAgent, updateAgent, updateAgentStatus } from "../services/agentService";
import { createManagedAppBot, disableManagedAppBot } from "../services/appBotIdentityService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { drainAppNotificationDeliveries } from "../services/appNotificationDeliveryService";
import {
  createAppOutboundPermissionRevision,
  updateAppInstallationSubscriptions,
} from "../services/appOutboundPermissionService";
import { __setAppWebhookEncryptionKeyForTests, configureAppWebhook } from "../services/appWebhookConfigService";
import { drainMarketplaceReviewOutboxApp } from "../services/marketplaceReviewOutbox";
import { createOAuthClient, uninstallMarketplaceOAuthClient } from "../services/oauthService";
import { approvePermissionReview } from "../test/marketplaceReviewFixture";

// #proj-apps:#100 (Stamp, #proj-stamp:#152): `agent.removed` tells an App with
// `agent` that an Agent left its Server's Agent directory, the moment
// GET /api/app-installation/agents/:agentId starts answering 404 for it.

const test = createApiTest({ skipAuthRateLimit: true });

type Human = typeof users.$inferSelect;
type Server = typeof servers.$inferSelect;

test.beforeEach(() => {
  __setAppWebhookEncryptionKeyForTests(Buffer.alloc(32, 7));
});

test.afterEach(() => {
  __setAppWebhookEncryptionKeyForTests(null);
});

/** An App whose source is `source`, installed on `on` with these approved groups and subscriptions, and a webhook. */
async function installApp(db: Database, input: {
  owner: Human;
  source: Server;
  on: Server;
  declaredGroups: string[];
  declaredEvents: string[];
  approvedGroups: string[];
  subscribedEvents: string[];
  enableBot?: boolean;
}) {
  const key = `agent-removed-${randomUUID().slice(0, 8)}`;
  const { client } = await createOAuthClient({
    serverId: input.source.id,
    createdByUserId: input.owner.id,
    appType: "third_party_global",
    clientId: key,
    name: key,
    returnUrl: `https://${key}.example.test/callback`,
  });
  await db.update(oauthClients).set({
    outboundCurrentGroups: input.declaredGroups,
    outboundCurrentEvents: input.declaredEvents,
    enableBot: input.enableBot ?? false,
  }).where(eq(oauthClients.id, client.id));
  const values = {
    status: "active" as const,
    approvedGroups: input.approvedGroups,
    subscribedEvents: input.subscribedEvents,
    botGrant: input.enableBot ? "granted" as const : null,
  };
  const [install] = await db.insert(oauthClientInstalls).values({
    serverId: input.on.id,
    clientId: client.id,
    installedByUserId: input.owner.id,
    grantRevision: 1,
    subscriptionRevision: 1,
    ...values,
  }).onConflictDoUpdate({ target: [oauthClientInstalls.serverId, oauthClientInstalls.clientId], set: values }).returning();
  await configureAppWebhook({ clientId: client.id, actorUserId: input.owner.id, endpointUrl: `https://${key}.example.test/raft` });
  return { client, install: install! };
}

/** Every queued agent.removed: its subject, reason and the installation it is for. */
async function agentRemovedQueue(db: Database) {
  const rows = await db.select({ event: notificationEvents, recipientId: notificationRecipients.recipientId })
    .from(notificationEvents)
    .innerJoin(notificationRecipients, eq(notificationRecipients.eventId, notificationEvents.id))
    .where(eq(notificationEvents.eventType, "agent.removed"));
  return rows.map(({ event, recipientId }) => ({
    serverId: event.serverId,
    subjectId: event.subjectId,
    provenance: event.provenance,
    recipientId,
  }));
}

/** A server with an Agent-only App subscribed to agent.removed (the watcher), and the agent read it makes. */
async function seedWatchedServer(db: Database, seed: { human(): Promise<Human>; server(input: { owner: Human }): Promise<Server> }, app: { baseUrl: string }) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const foreign = await seed.server({ owner });
  const watcher = await installApp(db, {
    owner, source: server, on: server,
    declaredGroups: ["agent"], declaredEvents: ["agent.removed"],
    approvedGroups: ["agent"], subscribedEvents: ["agent.removed"],
  });
  const credential = await mintAppInstallationCredential({ clientId: watcher.client.id, installationId: watcher.install.id, requestedGroups: ["agent"] });
  assert.ok(credential);
  const readStatus = async (agentId: string) => (await fetch(`${app.baseUrl}/api/app-installation/agents/${agentId}`, {
    headers: { Authorization: `Bearer ${credential.token}` },
  })).status;
  return { owner, server, foreign, watcher, readStatus };
}

test("each way out of the Agent directory queues one agent.removed for each installation with `agent` that subscribed, on that Server only", async ({ app, db, seed }) => {
  const { owner, server, foreign, watcher, readStatus } = await seedWatchedServer(db, seed, app);
  // The same App on another Server: an Agent there is not this Server's.
  const watcherElsewhere = await installApp(db, {
    owner, source: server, on: foreign,
    declaredGroups: ["agent"], declaredEvents: ["agent.removed"],
    approvedGroups: ["agent"], subscribedEvents: ["agent.removed"],
  });
  void watcherElsewhere;
  // `agent` approved, not subscribed to agent.removed.
  await installApp(db, {
    owner, source: server, on: server,
    declaredGroups: ["agent"], declaredEvents: ["agent.removed", "agent.status_changed"],
    approvedGroups: ["agent"], subscribedEvents: ["agent.status_changed"],
  });
  // Subscribed, but its installer approved only `server`.
  await installApp(db, {
    owner, source: server, on: server,
    declaredGroups: ["agent", "server"], declaredEvents: ["agent.removed"],
    approvedGroups: ["server"], subscribedEvents: ["agent.removed"],
  });
  const botApp = async (source: Server) => {
    const installed = await installApp(db, {
      owner, source, on: server, declaredGroups: [], declaredEvents: [], approvedGroups: [], subscribedEvents: [], enableBot: true,
    });
    const bot = await createManagedAppBot(db, { installId: installed.install.id, serverId: server.id });
    return { ...installed, agentId: bot.agentId };
  };
  const disabledBot = await botApp(server);
  // Uninstalled through the person's uninstall, which needs an App from another Server.
  const uninstalledBot = await botApp(foreign);
  const declinedThenUninstalledBot = await botApp(foreign);

  const ordinary = await createAgent(server.id, `ordinary-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  const foreignAgent = await createAgent(foreign.id, `foreign-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  const assistant = await createAgent(server.id, `pa-${randomUUID().slice(0, 6)}`, {
    creatorType: "user", creatorId: owner.id, kind: "personal_assistant",
    afterInsert: async (tx, created) => {
      await tx.update(agents).set({ assistantOwnerUserId: owner.id }).where(eq(agents.id, created.id));
    },
  });
  for (const agentId of [ordinary.id, disabledBot.agentId, uninstalledBot.agentId, declinedThenUninstalledBot.agentId]) {
    assert.equal(await readStatus(agentId), 200, "fixture: in the directory");
  }

  // Runtime status and profile edits never take an Agent out of the directory.
  await updateAgentStatus(ordinary.id, "active");
  await updateAgentStatus(ordinary.id, "stopped");
  await updateAgent(ordinary.id, { displayName: "Renamed", description: "Edited" });
  assert.deepEqual(await agentRemovedQueue(db), [], "status and profile changes send no agent.removed");

  await deleteAgent(ordinary.id);
  await disableManagedAppBot(db, { installId: disabledBot.install.id });
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: server.id, clientId: uninstalledBot.client.id, revokedByUserId: owner.id }));
  // Declined first (already out of the directory), then uninstalled: one event, at the decline.
  await disableManagedAppBot(db, { installId: declinedThenUninstalledBot.install.id });
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: server.id, clientId: declinedThenUninstalledBot.client.id, revokedByUserId: owner.id }));
  // Never: a personal assistant (never in the directory), another Server's Agent
  // (the watcher there gets it, not this Server's), a repeated delete.
  await deleteAgent(assistant.id);
  await deleteAgent(ordinary.id);

  const expected = [
    { subjectId: ordinary.id, reason: "deleted" },
    { subjectId: disabledBot.agentId, reason: "unlisted" },
    { subjectId: uninstalledBot.agentId, reason: "deleted" },
    { subjectId: declinedThenUninstalledBot.agentId, reason: "unlisted" },
  ].sort((a, b) => a.subjectId.localeCompare(b.subjectId));
  const queued = (await agentRemovedQueue(db)).sort((a, b) => a.subjectId!.localeCompare(b.subjectId!));
  assert.deepEqual(queued, expected.map(({ subjectId, reason }) => ({
    serverId: server.id,
    subjectId,
    provenance: { reason },
    recipientId: watcher.install.id,
  })));
  // The event and the read agree: each Agent announced is a 404 now.
  for (const { subjectId } of expected) assert.equal(await readStatus(subjectId), 404, subjectId);

  // Another Server's Agent goes to that Server's installation only.
  await deleteAgent(foreignAgent.id);
  const elsewhere = (await agentRemovedQueue(db)).filter((row) => row.subjectId === foreignAgent.id);
  assert.deepEqual(elsewhere, [{ serverId: foreign.id, subjectId: foreignAgent.id, provenance: { reason: "deleted" }, recipientId: watcherElsewhere.install.id }]);
});

test("agent.removed is delivered and retried like every App Notification, and not sent about an Agent back in the directory", async ({ app, db, seed }) => {
  const { owner, server, watcher } = await seedWatchedServer(db, seed, app);
  const ordinary = await createAgent(server.id, `ordinary-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  await deleteAgent(ordinary.id);

  const posts: Array<{ endpointUrl: string; body: string }> = [];
  let status = 503;
  const post = async (input: { endpointUrl: string; body: string }) => {
    posts.push(input);
    return { status };
  };
  const start = new Date();
  const first = await drainAppNotificationDeliveries({ post, now: start });
  assert.deepEqual({ claimed: first.claimed, retried: first.retried }, { claimed: 1, retried: 1 });
  status = 204;
  const second = await drainAppNotificationDeliveries({ post, now: new Date(start.getTime() + 11_000) });
  assert.deepEqual({ claimed: second.claimed, delivered: second.delivered }, { claimed: 1, delivered: 1 });
  assert.equal(posts.length, 2);
  const bodies = posts.map((entry) => JSON.parse(entry.body) as { installation_id: string; attempt: number; event: Record<string, unknown> });
  assert.deepEqual(bodies.map((body) => body.attempt), [1, 2]);
  const [firstEvent, secondEvent] = bodies.map((body) => body.event);
  assert.equal(firstEvent!.id, secondEvent!.id, "a retry carries the same event id");
  assert.equal(bodies[1]!.installation_id, watcher.install.id);
  assert.deepEqual({ ...secondEvent, id: "<id>", occurred_at: "<time>" }, {
    id: "<id>",
    type: "agent.removed",
    server_id: server.id,
    occurred_at: "<time>",
    subject: { type: "agent", id: ordinary.id },
    provenance: { reason: "deleted" },
  });

  // A Bot a Server admin removed and then added back before the send: not told as removed.
  const installed = await installApp(db, {
    owner, source: server, on: server, declaredGroups: [], declaredEvents: [], approvedGroups: [], subscribedEvents: [], enableBot: true,
  });
  const bot = await createManagedAppBot(db, { installId: installed.install.id, serverId: server.id });
  await disableManagedAppBot(db, { installId: installed.install.id });
  await createManagedAppBot(db, { installId: installed.install.id, serverId: server.id });
  const later = await drainAppNotificationDeliveries({ post, now: new Date(start.getTime() + 20_000) });
  assert.deepEqual({ claimed: later.claimed, suppressed: later.suppressed }, { claimed: 1, suppressed: 1 });
  assert.equal(posts.length, 2, "nothing posted about the re-added Bot");
  const [suppressed] = await db.select({ status: notificationDeliveries.status, reason: notificationDeliveries.terminalReason })
    .from(notificationDeliveries)
    .innerJoin(notificationRecipients, eq(notificationRecipients.id, notificationDeliveries.notificationId))
    .innerJoin(notificationEvents, eq(notificationEvents.id, notificationRecipients.eventId))
    .where(eq(notificationEvents.subjectId, bot.agentId));
  assert.deepEqual(suppressed, { status: "suppressed", reason: "authority_or_visibility_changed" });
});

test("an offline marketplace approval's removed Bot is announced from the review outbox once, however often its row is sent", async ({ app, db, seed }) => {
  const { owner, server, foreign, watcher } = await seedWatchedServer(db, seed, app);
  const installed = await installApp(db, {
    owner, source: foreign, on: server, declaredGroups: [], declaredEvents: [], approvedGroups: [], subscribedEvents: [], enableBot: true,
  });
  const bot = await createManagedAppBot(db, { installId: installed.install.id, serverId: server.id });
  // What public.marketplace_decide_publish_review does to it, and its outbox row.
  const decidedAt = new Date(Date.now() - 1_000);
  await db.update(appBotBindings).set({ state: "uninstalled", uninstalledAt: decidedAt }).where(eq(appBotBindings.installId, installed.install.id));
  await db.update(agents).set({ deletedAt: decidedAt }).where(eq(agents.id, bot.agentId));
  await db.delete(oauthClientInstalls).where(eq(oauthClientInstalls.id, installed.install.id));
  await db.insert(marketplaceReviewOutbox).values({
    clientId: installed.client.id, kind: "app_bot_removed", serverId: server.id, agentId: bot.agentId, cause: "app.offline_approved", createdAt: decidedAt,
  });

  let failSink = true;
  const sinks = {
    appBotRemoved: async () => {
      if (failSink) throw new Error("socket down");
    },
    permissionUpdatesChanged: () => {},
  };
  const failed = await drainMarketplaceReviewOutboxApp({ clientId: installed.client.id, sinks });
  assert.equal(failed.failed, 1, "the row stays undelivered");
  failSink = false;
  const sent = await drainMarketplaceReviewOutboxApp({ clientId: installed.client.id, sinks });
  assert.equal(sent.delivered, 1);

  const queued = await agentRemovedQueue(db);
  assert.deepEqual(queued, [{ serverId: server.id, subjectId: bot.agentId, provenance: { reason: "deleted" }, recipientId: watcher.install.id }]);
  const [event] = await db.select({ occurredAt: notificationEvents.occurredAt }).from(notificationEvents)
    .where(and(eq(notificationEvents.eventType, "agent.removed"), eq(notificationEvents.subjectId, bot.agentId)));
  assert.equal(event!.occurredAt.getTime(), decidedAt.getTime(), "it happened at the decision");
});

test("declaring agent.removed on an App whose installations approved `agent` invalidates none, and they can subscribe at once", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const other = await seed.server({ owner });
  const key = `agent-removed-declare-${randomUUID().slice(0, 8)}`;
  const { client } = await createOAuthClient({
    serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", clientId: key, name: key,
    returnUrl: `https://${key}.example.test/callback`,
  });
  const v1 = await createAppOutboundPermissionRevision({ clientId: client.id, actor: { type: "human", id: owner.id }, groups: ["agent"], events: ["agent.status_changed"] });
  assert.equal(v1?.requiresReview, false);
  const [installed] = await db.insert(oauthClientInstalls).values({
    serverId: other.id, clientId: client.id, installedByUserId: owner.id, status: "active",
    approvedRequestRevisionId: v1!.revision.id, approvedGroups: ["agent"], subscribedEvents: ["agent.status_changed"],
    grantRevision: 1, subscriptionRevision: 1,
  }).returning();
  const credential = await mintAppInstallationCredential({ clientId: client.id, installationId: installed!.id, requestedGroups: ["agent"] });
  assert.ok(credential);
  const listAgents = async () => (await fetch(`${app.baseUrl}/api/app-installation/agents`, { headers: { Authorization: `Bearer ${credential.token}` } })).status;
  assert.equal(await listAgents(), 200);

  const declare = async (events: string[]) => {
    const result = await createAppOutboundPermissionRevision({ clientId: client.id, actor: { type: "human", id: owner.id }, groups: ["agent"], events });
    assert.ok(result);
    assert.equal(result.invalidatedInstallationCount, 0);
    const [row] = await db.select().from(oauthClientInstalls).where(eq(oauthClientInstalls.id, installed!.id));
    assert.deepEqual({ approvedGroups: row!.approvedGroups, grantRevision: row!.grantRevision, status: row!.status }, { approvedGroups: ["agent"], grantRevision: 1, status: "active" });
    assert.equal(await listAgents(), 200, "its installation token keeps working");
    return result;
  };

  // An App not in the Marketplace: the declaration is current at once.
  const added = await declare(["agent.removed", "agent.status_changed"]);
  assert.equal(added.requiresReview, false);
  const subscribed = await updateAppInstallationSubscriptions({
    installationId: installed!.id, clientId: client.id, subscribedEvents: ["agent.removed", "agent.status_changed"], actor: { type: "app" },
  });
  assert.deepEqual(subscribed?.subscribedEvents, ["agent.removed", "agent.status_changed"]);

  // A published App: a new event waits for the marketplace review (as any
  // added event does); approving it still asks no installer to approve again.
  await createAppOutboundPermissionRevision({ clientId: client.id, actor: { type: "human", id: owner.id }, groups: ["agent"], events: ["agent.status_changed"] });
  await db.update(oauthClients).set({ publishStatus: "published" }).where(eq(oauthClients.id, client.id));
  const reviewed = await declare(["agent.removed", "agent.status_changed"]);
  assert.equal(reviewed.requiresReview, true);
  await approvePermissionReview({ clientId: client.id, reviewerUserId: owner.id }, db);
  const [afterReview] = await db.select().from(oauthClientInstalls).where(eq(oauthClientInstalls.id, installed!.id));
  assert.equal(afterReview!.grantRevision, 1);
  assert.equal(await listAgents(), 200);
  const resubscribed = await updateAppInstallationSubscriptions({
    installationId: installed!.id, clientId: client.id, subscribedEvents: ["agent.removed"], actor: { type: "app" },
  });
  assert.deepEqual(resubscribed?.subscribedEvents, ["agent.removed"]);
});
