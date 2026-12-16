import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import { runCatchUp } from "../../scripts/app-bot-identity-catch-up";
import { APP_ADMIN_OPERATOR_ROLE } from "../db/appAdminPrivileges";
import type { Database, DatabaseExecutor } from "../db/index";
import {
  agentHandleAliases,
  agents,
  appBotBindings,
  integrationAuditEvents,
  marketplaceReviewOutbox,
  oauthClientInstalls,
  oauthClients,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import { dbTest as test } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import { createAgent } from "./agentService";
import { resolveAgentHandleAlias } from "./agentHandleAliases";
import { AppBotHandleConflictError, createManagedAppBot, uninstallManagedAppBot } from "./appBotIdentityService";
import { APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION, syncAppBotIdentity } from "./appBotIdentitySync";
import { drainMarketplaceReviewOutbox, drainMarketplaceReviewOutboxApp, type MarketplaceReviewSideEffectSinks } from "./marketplaceReviewOutbox";
import { resolveAgentByName } from "./channelService";
import { createOAuthClient } from "./oauthService";
import { renameOAuthClientKey } from "./oauthClientKeys";
import { assertAgentHandleAvailableInServer, isPersonHandleConfusable, PrincipalHandleConflictError } from "./principalHandleService";

// An App bot's identity follows its App (#proj-apps:#160): a rename of the App
// (any writer: the trigger queues the outbox row) moves every bot's display
// name, a client id change moves its handle where the new one passes the
// handle rules, the old handle still reaches the bot and stays reserved, and
// the catch-up script plans and queues the same sync for bots made before.

type Seed = ReturnType<typeof createSeed>;

async function appWithBots(db: DatabaseExecutor, seed: Seed, servers = 1) {
  const owner = await seed.human();
  const home = await seed.server({ owner });
  const key = `vault-${randomUUID().slice(0, 8)}`;
  const { client } = await createOAuthClient({ serverId: home.id, createdByUserId: owner.id, clientId: key, name: "Vault", enableBot: true });
  const bots: Array<{ serverId: string; agentId: string; installId: string }> = [];
  for (let i = 0; i < servers; i += 1) {
    const server = i === 0 ? home : await seed.server({ owner });
    const [install] = await db.insert(oauthClientInstalls)
      .values({ serverId: server.id, clientId: client.id, installedByUserId: owner.id, status: "active", botGrant: "granted" })
      .returning();
    const bot = await db.transaction((tx) => createManagedAppBot(tx, { installId: install!.id, serverId: server.id }));
    bots.push({ serverId: server.id, agentId: bot.agentId, installId: install!.id });
  }
  return { owner, home, client, key, bots };
}

function recordingSinks() {
  const updated: string[] = [];
  const sinks: MarketplaceReviewSideEffectSinks = {
    async appBotRemoved() {},
    permissionUpdatesChanged() {},
    agentsUpdated(bots) { for (const bot of bots) updated.push(`${bot.serverId}:${bot.agentId}`); },
  };
  return { sinks, updated };
}

const outboxRows = (db: DatabaseExecutor, clientId: string) => db
  .select({ kind: marketplaceReviewOutbox.kind, cause: marketplaceReviewOutbox.cause, serverId: marketplaceReviewOutbox.serverId, deliveredAt: marketplaceReviewOutbox.deliveredAt })
  .from(marketplaceReviewOutbox)
  .where(eq(marketplaceReviewOutbox.clientId, clientId));

const agentRow = async (db: DatabaseExecutor, agentId: string) =>
  (await db.select({ name: agents.name, displayName: agents.displayName, handleKeysExempt: agents.handleKeysExempt }).from(agents).where(eq(agents.id, agentId)))[0]!;

const auditRows = (db: DatabaseExecutor, clientId: string, eventType: string) => db
  .select({ serverId: integrationAuditEvents.serverId, outcome: integrationAuditEvents.outcome, metadata: integrationAuditEvents.metadata })
  .from(integrationAuditEvents)
  .where(and(eq(integrationAuditEvents.clientId, clientId), eq(integrationAuditEvents.eventType, eventType)));

test("renaming an App queues one row and every bot takes the new display name", async ({ db, seed }) => {
  const { client, bots } = await appWithBots(db, seed, 2);
  assert.deepEqual(await outboxRows(db, client.id), []);

  await db.update(oauthClients).set({ name: "Secrets" }).where(eq(oauthClients.id, client.id));
  const rows = await outboxRows(db, client.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, "app_bot_identity_changed");
  assert.equal(rows[0]!.cause, "app.name_changed");
  assert.equal(rows[0]!.serverId, client.serverId);
  // A write that leaves both columns as they were queues nothing.
  await db.update(oauthClients).set({ name: "Secrets", description: "x" }).where(eq(oauthClients.id, client.id));
  assert.equal((await outboxRows(db, client.id)).length, 1);

  const { sinks, updated } = recordingSinks();
  assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks }), { clientId: client.id, delivered: 1, failed: 0, busy: false });
  for (const bot of bots) {
    const row = await agentRow(db, bot.agentId);
    assert.equal(row.displayName, "Secrets");
    assert.equal(row.name, client.clientId, "a rename alone keeps the handle");
  }
  assert.deepEqual(updated.sort(), bots.map((bot) => `${bot.serverId}:${bot.agentId}`).sort());
  assert.deepEqual(await auditRows(db, client.id, "app.bot_handle_changed"), []);
  // Each Server records the new name, its admins having done nothing (#proj-apps:#165).
  const named = await auditRows(db, client.id, "app.bot_name_changed");
  assert.deepEqual(named.map((row) => row.serverId).sort(), bots.map((bot) => bot.serverId).sort());
  const first = bots.find((bot) => bot.serverId === named[0]!.serverId)!;
  assert.deepEqual(named[0]!.metadata, { clientKey: client.clientId, installationId: first.installId, previousHandle: client.clientId, handle: client.clientId, previousDisplayName: "Vault", displayName: "Secrets" });
  assert.equal(named[0]!.outcome, "success");
});

test("a new App name that looks like someone on a Server is kept off the bot there, audited once, and tried again later", async ({ db, seed }) => {
  const { client, bots } = await appWithBots(db, seed, 3);
  const [plain, personServer, agentServer] = bots;
  // Server 2: a member person shows "Ian Li"; "Iаn LI" (a Cyrillic а, other
  // case) reads as it. Server 3: another agent's handle is "ianli".
  const person = await seed.human({ displayName: "Ian Li" });
  await db.insert(serverMembers).values({ serverId: personServer!.serverId, userId: person.id, role: "member" });
  await createAgent(agentServer!.serverId, `ianli`, { runtime: "claude" });

  await db.update(oauthClients).set({ name: "Iаn LI" }).where(eq(oauthClients.id, client.id));
  const { sinks, updated } = recordingSinks();
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks });

  assert.equal((await agentRow(db, plain!.agentId)).displayName, "Iаn LI");
  assert.equal((await agentRow(db, personServer!.agentId)).displayName, "Vault", "kept where it looks like a member");
  assert.equal((await agentRow(db, agentServer!.agentId)).displayName, "Vault", "kept where it looks like an agent");
  assert.deepEqual(updated, [`${plain!.serverId}:${plain!.agentId}`], "only the bot that changed is broadcast");
  const kept = await auditRows(db, client.id, "app.bot_name_kept");
  assert.deepEqual(
    kept.map((row) => [row.serverId, row.outcome, (row.metadata as { displayNameReason: string }).displayNameReason]).sort(),
    [[personServer!.serverId, "failure", "person"], [agentServer!.serverId, "failure", "agent"]].sort(),
  );
  const personRow = kept.find((row) => row.serverId === personServer!.serverId)!;
  assert.deepEqual(personRow.metadata, {
    clientKey: client.clientId, installationId: personServer!.installId, previousHandle: client.clientId, handle: client.clientId,
    previousDisplayName: "Vault", displayName: "Vault", wantedDisplayName: "Iаn LI", displayNameReason: "person",
  });
  assert.deepEqual((await auditRows(db, client.id, "app.bot_name_changed")).map((row) => row.serverId), [plain!.serverId]);

  // Delivered again (a crash before the commit, or a key change queued with it): no second row.
  await db.insert(marketplaceReviewOutbox).values({ clientId: client.id, kind: "app_bot_identity_changed", serverId: client.serverId, cause: "test" });
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks });
  assert.equal((await auditRows(db, client.id, "app.bot_name_kept")).length, 2);

  // Once the member has another name, the next sync gives the bot the App's name there.
  await db.update(users).set({ displayName: "Someone Else" }).where(eq(users.id, person.id));
  await db.insert(marketplaceReviewOutbox).values({ clientId: client.id, kind: "app_bot_identity_changed", serverId: client.serverId, cause: "test" });
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks });
  assert.equal((await agentRow(db, personServer!.agentId)).displayName, "Iаn LI");
  assert.equal((await agentRow(db, agentServer!.agentId)).displayName, "Vault");
  assert.deepEqual((await auditRows(db, client.id, "app.bot_name_changed")).map((row) => row.serverId).sort(), [plain!.serverId, personServer!.serverId].sort());
});

test("a rename and a key change synced together write one row per bot, the handle's, carrying the name", async ({ db, seed }) => {
  const { owner, client, key, bots } = await appWithBots(db, seed);
  const newKey = `secrets-${randomUUID().slice(0, 8)}`;
  await db.update(oauthClients).set({ name: "Secrets" }).where(eq(oauthClients.id, client.id));
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey, actor: { type: "human", id: owner.id } }));
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: recordingSinks().sinks });
  assert.deepEqual(await auditRows(db, client.id, "app.bot_name_changed"), []);
  const [row, ...rest] = await auditRows(db, client.id, "app.bot_handle_changed");
  assert.deepEqual(rest, []);
  assert.deepEqual(row!.metadata, { clientKey: newKey, installationId: bots[0]!.installId, previousHandle: key, handle: newKey, previousDisplayName: "Vault", displayName: "Secrets" });
  assert.equal(row!.outcome, "success");

  // The handle moves again while the new name is refused there: still the handle's row, a success, carrying the refusal.
  const member = await seed.human({ displayName: "Ledger" });
  await db.insert(serverMembers).values({ serverId: bots[0]!.serverId, userId: member.id, role: "member" });
  const thirdKey = `ledger-${randomUUID().slice(0, 8)}`;
  await db.update(oauthClients).set({ name: "Ledger" }).where(eq(oauthClients.id, client.id));
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey: thirdKey, actor: { type: "human", id: owner.id } }));
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: recordingSinks().sinks });
  assert.deepEqual(await agentRow(db, bots[0]!.agentId), { name: thirdKey, displayName: "Secrets", handleKeysExempt: true });
  const moved = (await auditRows(db, client.id, "app.bot_handle_changed")).find((audit) => (audit.metadata as { handle: string }).handle === thirdKey)!;
  assert.equal(moved.outcome, "success");
  assert.deepEqual(moved.metadata, { clientKey: thirdKey, installationId: bots[0]!.installId, previousHandle: newKey, handle: thirdKey, previousDisplayName: "Secrets", displayName: "Secrets", wantedDisplayName: "Ledger", displayNameReason: "person" });
  assert.deepEqual(await auditRows(db, client.id, "app.bot_name_kept"), []);
});

test("an App without a live bot queues nothing", async ({ db, seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const { client } = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, clientId: `nobot-${randomUUID().slice(0, 8)}`, name: "No Bot" });
  await db.update(oauthClients).set({ name: "Still No Bot" }).where(eq(oauthClients.id, client.id));
  assert.deepEqual(await outboxRows(db, client.id), []);
});

test("a client id change moves the handle on every Server, keeps the old one as an alias, and audits each move", async ({ db, seed }) => {
  const { owner, client, key, bots } = await appWithBots(db, seed, 2);
  const newKey = `secrets-${randomUUID().slice(0, 8)}`;
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey, actor: { type: "human", id: owner.id } }));
  assert.equal((await outboxRows(db, client.id))[0]?.cause, "app.client_key_changed");

  const { sinks } = recordingSinks();
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks });
  for (const bot of bots) {
    const row = await agentRow(db, bot.agentId);
    assert.equal(row.name, newKey);
    assert.equal(row.handleKeysExempt, true, "a derived handle, as at creation");
    const [binding] = await db.select({ handle: appBotBindings.handle }).from(appBotBindings).where(eq(appBotBindings.agentId, bot.agentId));
    assert.equal(binding?.handle, newKey);
    const [alias] = await db.select().from(agentHandleAliases).where(and(eq(agentHandleAliases.serverId, bot.serverId), eq(agentHandleAliases.handle, key)));
    assert.equal(alias?.agentId, bot.agentId);
  }
  const changed = await auditRows(db, client.id, "app.bot_handle_changed");
  assert.deepEqual(changed.map((row) => row.serverId).sort(), bots.map((bot) => bot.serverId).sort());
  assert.deepEqual(changed[0]!.metadata, { clientKey: newKey, installationId: bots.find((bot) => bot.serverId === changed[0]!.serverId)!.installId, previousHandle: key, handle: newKey, previousDisplayName: "Vault", displayName: "Vault" });

  // A second delivery (a crash before the commit) changes nothing.
  await db.insert(marketplaceReviewOutbox).values({ clientId: client.id, kind: "app_bot_identity_changed", serverId: client.serverId, cause: "test" });
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks });
  assert.equal((await auditRows(db, client.id, "app.bot_handle_changed")).length, 2);

  // Back to the old id: the old handle is live again and its alias row goes; the other becomes the alias.
  await db.execute(sql`SELECT public.oauth_client_change_key(${client.id}::uuid, ${key}, true, 'human', ${owner.id}::uuid, 'api', NULL)`);
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks });
  const aliases = await db.select({ handle: agentHandleAliases.handle }).from(agentHandleAliases).where(eq(agentHandleAliases.agentId, bots[0]!.agentId));
  assert.deepEqual(aliases.map((row) => row.handle), [newKey]);
  assert.equal((await agentRow(db, bots[0]!.agentId)).name, key);
});

const BOTIVERSE_SERVER_ID = "95f993fa-2a68-4797-b8ae-7beb7d984ada";

/** A Botiverse owner/admin, the only one App Admin's entries accept. */
async function botiverseAdmin(seed: Seed, db: Database) {
  const [existing] = await db.select({ id: servers.id }).from(servers).where(eq(servers.id, BOTIVERSE_SERVER_ID));
  if (!existing) {
    const owner = await seed.human();
    await db.insert(servers).values({ id: BOTIVERSE_SERVER_ID, name: "Botiverse", slug: `botiverse-${randomUUID().slice(0, 8)}`, ownerId: owner.id });
  }
  const human = await seed.human();
  await db.insert(serverMembers).values({ serverId: BOTIVERSE_SERVER_ID, userId: human.id, role: "admin" });
  return human;
}

test("App Admin's client id change, under App Admin's role, reaches the bots through the same trigger", async ({ db, seed }) => {
  await db.execute(sql.raw(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ADMIN_OPERATOR_ROLE}') THEN CREATE ROLE ${APP_ADMIN_OPERATOR_ROLE} NOLOGIN; END IF; END $$`));
  await db.execute(sql`SELECT public.reconcile_app_admin_privileges()`);
  const admin = await botiverseAdmin(seed, db);
  const { client, key, bots } = await appWithBots(db, seed);
  const newKey = `admin-${randomUUID().slice(0, 8)}`;

  // The role holds no write on oauth_clients, the outbox, installs or agents: the entry runs as its owner, and so does the trigger it fires.
  await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL ROLE ${APP_ADMIN_OPERATOR_ROLE}`));
    await tx.execute(sql`SELECT public.app_admin_change_client_key(${client.id}::uuid, ${key}, ${newKey}, 'human', ${admin.id}::uuid, 'renamed in review')`);
  });
  assert.equal((await outboxRows(db, client.id))[0]?.cause, "app.client_key_changed");
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: recordingSinks().sinks });
  assert.equal((await agentRow(db, bots[0]!.agentId)).name, newKey);
});

test("Raft's runtime role fires the trigger with its own privileges", async ({ db, seed }) => {
  const { client } = await appWithBots(db, seed);
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE slock_server_rw`);
    await tx.update(oauthClients).set({ name: "Secrets" }).where(eq(oauthClients.id, client.id));
  });
  assert.equal((await outboxRows(db, client.id)).length, 1);
});

test("a sync writes a few Servers per transaction and says when more are left", async ({ db, seed }) => {
  const { client, bots } = await appWithBots(db, seed, 3);
  await db.update(oauthClients).set({ name: "Secrets" }).where(eq(oauthClients.id, client.id));
  const passes: number[] = [];
  for (let more = true; more;) {
    const result = await db.transaction((tx) => syncAppBotIdentity(tx, { clientId: client.id, maxServers: 1 }));
    passes.push(result.changes.length);
    more = result.more;
  }
  assert.deepEqual(passes, [1, 1, 1]);
  for (const bot of bots) assert.equal((await agentRow(db, bot.agentId)).displayName, "Secrets");
  assert.deepEqual(await db.transaction((tx) => syncAppBotIdentity(tx, { clientId: client.id, maxServers: 1 })), { changes: [], more: false });
});

test("the delivery keeps a row with Servers left undelivered and the poll finishes it in new transactions", async ({ db, seed }) => {
  const { client, bots } = await appWithBots(db, seed, APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION + 1);
  await db.update(oauthClients).set({ name: "Secrets" }).where(eq(oauthClients.id, client.id));
  const { sinks, updated } = recordingSinks();

  const first = await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks });
  assert.deepEqual(first, { clientId: client.id, delivered: 0, failed: 0, busy: false, more: true });
  assert.equal(updated.length, APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION, "the first transaction's Servers are told once it commits");
  assert.equal((await outboxRows(db, client.id))[0]?.deliveredAt, null);

  const summary = await drainMarketplaceReviewOutbox({ sinks });
  assert.equal(summary.delivered, 1);
  assert.ok((await outboxRows(db, client.id))[0]?.deliveredAt);
  assert.equal(updated.length, bots.length);
  for (const bot of bots) assert.equal((await agentRow(db, bot.agentId)).displayName, "Secrets");
});

test("a stale alias row of a deleted agent is taken over by the bot's old handle", async ({ db, seed }) => {
  const { owner, client, key, bots } = await appWithBots(db, seed);
  const bot = bots[0]!;
  const gone = await createAgent(bot.serverId, `gone-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await db.update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, gone.id));
  await db.insert(agentHandleAliases).values({ serverId: bot.serverId, handle: key, agentId: gone.id });

  const newKey = `secrets-${randomUUID().slice(0, 8)}`;
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey, actor: { type: "human", id: owner.id } }));
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: recordingSinks().sinks });
  const [alias] = await db.select({ agentId: agentHandleAliases.agentId }).from(agentHandleAliases)
    .where(and(eq(agentHandleAliases.serverId, bot.serverId), eq(agentHandleAliases.handle, key)));
  assert.equal(alias?.agentId, bot.agentId);
  assert.equal(await resolveAgentByName(bot.serverId, key, {}), bot.agentId);
});

test("a handle taken on one Server is kept there, audited, and its display name still follows", async ({ db, seed }) => {
  const { owner, client, key, bots } = await appWithBots(db, seed, 3);
  const newKey = `secrets-${randomUUID().slice(0, 8)}`;
  const [, agentServer, personServer] = bots;
  // Server 2: an agent already has the handle. Server 3: a member person does.
  await createAgent(agentServer!.serverId, newKey, { runtime: "claude" });
  const person = await seed.human({ name: newKey });
  await db.insert(serverMembers).values({ serverId: personServer!.serverId, userId: person.id, role: "member" });

  await db.update(oauthClients).set({ name: "Secrets" }).where(eq(oauthClients.id, client.id));
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey, actor: { type: "human", id: owner.id } }));
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: recordingSinks().sinks });

  assert.equal((await agentRow(db, bots[0]!.agentId)).name, newKey);
  for (const bot of [agentServer!, personServer!]) {
    const row = await agentRow(db, bot.agentId);
    assert.equal(row.name, key, "keeps its handle where the new one is taken");
    assert.equal(row.displayName, "Secrets");
  }
  const kept = await auditRows(db, client.id, "app.bot_handle_kept");
  assert.deepEqual(
    kept.map((row) => [row.serverId, row.outcome, (row.metadata as { reason: string }).reason]).sort(),
    [[agentServer!.serverId, "failure", "agent"], [personServer!.serverId, "failure", "person"]].sort(),
  );
  assert.deepEqual(await db.select().from(agentHandleAliases).where(eq(agentHandleAliases.serverId, agentServer!.serverId)), []);
});

test("a reserved or assistant handle is never taken by a key change", async ({ db, seed }) => {
  const { owner, client, key, bots } = await appWithBots(db, seed);
  const newKey = `ian-assistant`;
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey, actor: { type: "human", id: owner.id } }));
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: recordingSinks().sinks });
  assert.equal((await agentRow(db, bots[0]!.agentId)).name, key);
  const [kept] = await auditRows(db, client.id, "app.bot_handle_kept");
  assert.equal((kept!.metadata as { reason: string }).reason, "assistant_reserved");
});

/** Server handle locks (pg_advisory_xact_lock(server key, 1)) this transaction holds. */
const heldServerHandleLocks = async (tx: DatabaseExecutor) => {
  const result = await tx.execute(sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 2 AND objid = 1 AND pid = pg_backend_pid() AND granted`);
  return (result as unknown as { rows: Array<{ n: number }> }).rows[0]!.n;
};

test("a handle refused on every Server locks no Server once its refusal is audited", async ({ db, seed }) => {
  const servers = APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION + 1;
  const { owner, client, key, bots } = await appWithBots(db, seed, servers);
  const newKey = `z${randomUUID().slice(0, 6)}-assistant`;
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey, actor: { type: "human", id: owner.id } }));

  // First delivery: each Server is locked once, to audit the refusal, a share per transaction.
  const firstPasses: number[] = [];
  for (let more = true; more;) {
    more = await db.transaction(async (tx) => {
      const result = await syncAppBotIdentity(tx, { clientId: client.id, maxServers: APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION });
      firstPasses.push(await heldServerHandleLocks(tx));
      return result.more;
    });
  }
  assert.deepEqual(firstPasses, [APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION, 1]);
  assert.equal((await auditRows(db, client.id, "app.bot_handle_kept")).length, servers);

  // Second delivery: nothing to write, so no Server is locked.
  await db.transaction(async (tx) => {
    const result = await syncAppBotIdentity(tx, { clientId: client.id, maxServers: APP_BOT_IDENTITY_SERVERS_PER_TRANSACTION });
    assert.equal(result.more, false);
    assert.equal(await heldServerHandleLocks(tx), 0);
  });
  for (const bot of bots) assert.equal((await agentRow(db, bot.agentId)).name, key);
  assert.equal((await auditRows(db, client.id, "app.bot_handle_kept")).length, servers);
});

test("the old handle reaches the bot, is reserved while it lives, and goes with its uninstall", async ({ db, seed }) => {
  const { owner, client, key, bots } = await appWithBots(db, seed);
  const bot = bots[0]!;
  const newKey = `secrets-${randomUUID().slice(0, 8)}`;
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey, actor: { type: "human", id: owner.id } }));
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: recordingSinks().sinks });

  // Lookups by name (DM targets, profiles, task assignees) find the bot by its old handle.
  assert.equal(await resolveAgentByName(bot.serverId, key, {}), bot.agentId);
  assert.equal(await resolveAgentByName(bot.serverId, newKey, {}), bot.agentId);
  // No new agent may take it there, and no member person either.
  await assert.rejects(assertAgentHandleAvailableInServer(db, bot.serverId, key), PrincipalHandleConflictError);
  const member = await seed.human();
  await db.insert(serverMembers).values({ serverId: bot.serverId, userId: member.id, role: "member" });
  assert.equal(await isPersonHandleConfusable(db, key, member.id), true);

  // A member person who already had the name wins over the alias.
  const [holder] = await db.update(users).set({ name: key }).where(eq(users.id, member.id)).returning();
  assert.equal(await resolveAgentHandleAlias(db, bot.serverId, holder!.name), null);
  await db.update(users).set({ name: `m-${randomUUID().slice(0, 8)}` }).where(eq(users.id, member.id));

  await db.transaction((tx) => uninstallManagedAppBot(tx, { installId: bot.installId }));
  assert.deepEqual(await db.select().from(agentHandleAliases).where(eq(agentHandleAliases.agentId, bot.agentId)), []);
  assert.equal(await resolveAgentByName(bot.serverId, key, {}), null);
  await assertAgentHandleAvailableInServer(db, bot.serverId, key);
});

test("the catch-up plans stale bots without writing, then queues them for the same delivery", async ({ db, seed }) => {
  const { client, key, bots } = await appWithBots(db, seed, 2);
  const newKey = `secrets-${randomUUID().slice(0, 8)}`;
  // A rename from before this change: the App moved, its bots did not (no outbox row).
  await db.execute(sql`ALTER TABLE oauth_clients DISABLE TRIGGER oauth_clients_app_bot_identity_changed`);
  try {
    await db.update(oauthClients).set({ name: "Secrets", clientId: newKey }).where(eq(oauthClients.id, client.id));
  } finally {
    await db.execute(sql`ALTER TABLE oauth_clients ENABLE TRIGGER oauth_clients_app_bot_identity_changed`);
  }
  assert.deepEqual(await outboxRows(db, client.id), []);

  const lines: string[] = [];
  const dry = await runCatchUp({ apply: false, clientId: client.id }, { executor: db, log: (line) => lines.push(line) });
  assert.deepEqual(
    { apps: dry.apps, appsToChange: dry.appsToChange, bots: dry.bots, displayName: dry.displayName, handle: dry.handle, handleKept: dry.handleKept, queued: dry.queued },
    { apps: 1, appsToChange: 1, bots: 2, displayName: 2, handle: 2, handleKept: 0, queued: 0 },
  );
  assert.equal(lines.filter((line) => line.startsWith("[APP_BOT_IDENTITY_ROW]")).length, 2);
  assert.ok(lines.at(-1)!.startsWith("[APP_BOT_IDENTITY_TOTAL]"));
  assert.equal(lines.some((line) => line.includes("Secrets")), false, "never prints a display name");
  assert.equal((await agentRow(db, bots[0]!.agentId)).name, key, "the dry-run writes nothing");
  assert.deepEqual(await outboxRows(db, client.id), []);

  const applied = await runCatchUp({ apply: true, clientId: client.id }, { executor: db, log: () => {} });
  assert.equal(applied.queued, 1);
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: recordingSinks().sinks });
  for (const bot of bots) assert.deepEqual(await agentRow(db, bot.agentId), { name: newKey, displayName: "Secrets", handleKeysExempt: true });

  const again = await runCatchUp({ apply: false, clientId: client.id }, { executor: db, log: () => {} });
  assert.equal(again.appsToChange, 0);
});

test("another App's bot can't be installed onto a live bot's earlier handle", async ({ db, seed }) => {
  const { owner, client, key, bots } = await appWithBots(db, seed);
  const bot = bots[0]!;
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey: `secrets-${randomUUID().slice(0, 8)}`, actor: { type: "human", id: owner.id } }));
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: recordingSinks().sinks });

  // A second App whose client id derives the same handle the first bot left.
  await db.update(oauthClients).set({ name: "Vault" }).where(eq(oauthClients.id, client.id));
  const { client: other } = await createOAuthClient({ serverId: bot.serverId, createdByUserId: owner.id, clientId: key, name: "Other Vault", enableBot: true });
  const [install] = await db.insert(oauthClientInstalls)
    .values({ serverId: bot.serverId, clientId: other.id, installedByUserId: owner.id, status: "active", botGrant: "granted" })
    .returning();
  await assert.rejects(
    db.transaction((tx) => createManagedAppBot(tx, { installId: install!.id, serverId: bot.serverId })),
    AppBotHandleConflictError,
  );
  assert.equal(await resolveAgentByName(bot.serverId, key, {}), bot.agentId);
});
