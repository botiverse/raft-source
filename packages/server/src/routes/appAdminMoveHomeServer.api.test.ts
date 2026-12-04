import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { vi } from "vitest";
import { isInTransaction } from "../db/ambientTransaction";
import type { Database } from "../db/index";
import {
  agents,
  appOauthProfiles,
  channelAgents,
  integrationAuditEvents,
  marketplaceReviewOutbox,
  oauthAccessTokens,
  oauthClientInstalls,
  oauthClientKeyAliases,
  oauthClientMaintainers,
  oauthClients,
  oauthGrants,
  officialAppRegistry,
  raftApps,
  serverAgentMembers,
  serverMembers,
  servers,
  tasks,
  users,
} from "../db/schema";
import { createManagedAppBot } from "../services/appBotIdentityService";
import { addHuman, createChannel } from "../services/channelService";
import * as taskService from "../services/taskService";
import { seedBoundGuest } from "../test/guestFixture";
import { createAgent } from "../services/agentService";
import { drainMarketplaceReviewOutboxApp, type MarketplaceReviewSideEffectSinks } from "../services/marketplaceReviewOutbox";
import { createOAuthClient, requestAgentAccess, transferClientOwnershipForAgent, uninstallMarketplaceOAuthClient } from "../services/oauthService";
import { addMember } from "../services/serverService";
import { createApiTest } from "../test/integration/apiTest";

// App Admin moves an App's home Server (#proj-apps:#90): a preview, then the
// move with the preview's fingerprint, through the gated entries
// public.app_admin_preview_move_home_server / app_admin_move_home_server
// (migration app_admin_move_home_server). App Admin calls them straight
// against Postgres, as these tests do; the old home's `remove` is delivered by
// the marketplace review outbox worker, which the tests drain themselves.
const test = createApiTest({ skipAuthRateLimit: true });

const BOTIVERSE_SERVER_ID = "95f993fa-2a68-4797-b8ae-7beb7d984ada";
const SCOPES = ["openid", "profile"];
const NO_SINKS: MarketplaceReviewSideEffectSinks = { appBotRemoved: async () => {}, permissionUpdatesChanged: () => {} };

type Human = { id: string; email: string; displayName?: string | null };
type Server = { id: string; slug: string };
type Preview = {
  fingerprint: string;
  plan: Record<string, unknown>;
  homeServer: { from: { id: string; slug: string }; to: { id: string; slug: string } };
  managers: {
    createdBy: { before: { userId: string }; after: { userId: string }; reason: string };
    ownerAgent: { before: { agentId: string } | null; after: { agentId: string } | null };
    maintainers: Array<{ principalType: string; principalId: string; role: string; stays: boolean; reason: string; name: string }>;
    newOwner: { userId: string } | null;
  };
  oldHomeInstallation: { effect: string; liveGrantCount: number; liveTokenCount: number; choice: string; activeBot: boolean };
  untouched: { otherInstallationCount: number };
  keyAliases: string[];
  credentials: { rotated: boolean; clientSecret: boolean; webhookSigningSecret: boolean };
  summary: string[];
  moved?: boolean;
  oldHomeUninstallQueued?: boolean;
  auditEventIds?: string[];
};

async function ensureBotiverseAdmin(db: Database, userId: string) {
  await db.insert(servers)
    .values({ id: BOTIVERSE_SERVER_ID, name: "Botiverse", slug: `botiverse-${randomUUID().slice(0, 8)}`, ownerId: userId })
    .onConflictDoNothing({ target: servers.id });
  await db.insert(serverMembers).values({ serverId: BOTIVERSE_SERVER_ID, userId, role: "admin" }).onConflictDoNothing();
}

function refusalCode(error: unknown): string | null {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

async function refusal(run: Promise<unknown>): Promise<string | null> {
  try {
    await run;
  } catch (error) {
    return refusalCode(error);
  }
  assert.fail("expected a refusal");
}

async function preview(db: Database, input: { clientId: string; slug: string; choice: "keep" | "remove"; actorId: string; actorType?: string }) {
  const { rows: [row] } = await db.execute<{ result: Preview }>(sql`SELECT public.app_admin_preview_move_home_server(
    ${input.clientId}::uuid, ${input.slug}::text, ${input.choice}::text, ${input.actorType ?? "human"}::text, ${input.actorId}::uuid
  ) AS result`);
  return row!.result;
}

async function move(db: Database, input: { clientId: string; slug: string; choice: "keep" | "remove"; fingerprint: string; actorId: string; reason?: string | null }) {
  const { rows: [row] } = await db.execute<{ result: Preview }>(sql`SELECT public.app_admin_move_home_server(
    ${input.clientId}::uuid, ${input.slug}::text, ${input.choice}::text, ${input.fingerprint}::text,
    'human'::text, ${input.actorId}::uuid, ${input.reason === undefined ? "Requested in #proj-apps:#90" : input.reason}::text
  ) AS result`);
  return row!.result;
}

/**
 * The motivating shape: a shared App homed on `home`, installed there and on
 * `target`, owned by an agent of `home`, with an agent of `home` signed in to
 * it (a grant and a live token).
 */
async function sharedApp(db: Database, baseUrl: string, input: {
  creator: Human;
  home: Server;
  target: Server;
  key: string;
  /** Default true: an agent of the home owns the App (raft-artifacts' Argus). */
  agentOwner?: boolean;
  /** The App declares a Bot, granted on the home's installation. */
  enableBot?: boolean;
}) {
  const created = await createOAuthClient({
    serverId: input.home.id,
    createdByUserId: input.creator.id,
    appType: "third_party_global",
    clientId: input.key,
    name: `App ${input.key}`,
    allowedScopes: SCOPES,
    ...(input.enableBot ? { enableBot: true } : {}),
  });
  const client = created.client;
  for (const server of [input.home, input.target]) {
    await db.insert(oauthClientInstalls)
      .values({
        serverId: server.id, clientId: client.id, installedByUserId: input.creator.id, approvedScopes: SCOPES,
        ...(input.enableBot && server === input.home ? { botGrant: "granted" as const } : {}),
      })
      .onConflictDoNothing();
  }
  const ownerAgent = await createAgent(input.home.id, `argus-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  if (input.agentOwner !== false) {
    await db.insert(oauthClientMaintainers).values({
      clientId: client.id, principalType: "agent", agentId: ownerAgent.id, role: "owner", assignedByType: "system",
    });
    await db.update(oauthClients).set({ ownerAgentId: ownerAgent.id }).where(eq(oauthClients.id, client.id));
  }
  const signedIn = await createAgent(input.home.id, `worker-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const token = await agentToken(baseUrl, { clientId: client.id, clientKey: client.clientId, clientSecret: created.clientSecret, serverSlug: input.home.slug, agentId: signedIn.id });
  return { client, clientSecret: created.clientSecret, ownerAgent, signedIn, token };
}

/** The agent's own login to the App on that Server: an approved request exchanged for an access token. */
async function agentToken(baseUrl: string, input: { clientId: string; clientKey: string; clientSecret: string; serverSlug: string; agentId: string }) {
  const requested = await requestAgentAccess({ clientId: input.clientId, serverSlug: input.serverSlug, agentId: input.agentId, scopes: SCOPES });
  assert.equal(requested.status, "approved");
  const exchange = await fetch(`${baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: input.clientKey,
      clientSecret: input.clientSecret,
      grantType: "urn:slock:grant-type:agent_request",
      requestId: requested.request.id,
    }),
  });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  return (await exchange.json() as { access_token: string }).access_token;
}

async function userinfoStatus(baseUrl: string, token: string) {
  return (await fetch(`${baseUrl}/api/oauth/userinfo`, { headers: { Authorization: `Bearer ${token}` } })).status;
}

async function patchDescription(http: { as: (human: Human, server: Server) => { request(path: string, init: RequestInit): Promise<Response> } }, human: Human, server: Server, clientId: string) {
  const response = await http.as(human, server).request(`/api/integrations/clients/${clientId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ description: `Edited by ${human.id.slice(0, 8)}` }),
  });
  return response.status;
}

test("the preview states the move and changes nothing; keep moves the home and manager while the old home's installation keeps working", async ({ app, db, seed, http }) => {
  const admin = await seed.human();
  await ensureBotiverseAdmin(db, admin.id);
  const creator = await seed.human();
  const targetOwner = await seed.human();
  const home = await seed.server({ owner: creator });
  const target = await seed.server({ owner: targetOwner, members: [creator] });
  const elsewhereOwner = await seed.human();
  const elsewhere = await seed.server({ owner: elsewhereOwner });
  const { client, clientSecret, ownerAgent, signedIn, token } = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-keep-${randomUUID().slice(0, 6)}` });
  await db.insert(oauthClientInstalls).values({ serverId: elsewhere.id, clientId: client.id, installedByUserId: elsewhereOwner.id, approvedScopes: SCOPES });
  assert.equal(await userinfoStatus(app.baseUrl, token), 200);

  const shown = await preview(db, { clientId: client.id, slug: target.slug.toUpperCase(), choice: "keep", actorId: admin.id });
  assert.match(shown.fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual([shown.homeServer.from.id, shown.homeServer.to.id], [home.id, target.id]);
  // The creator is a member of the target: they stay. The owner agent belongs to the old home: it can't follow, and the target's owner takes its place.
  assert.deepEqual(shown.managers.createdBy.reason, "member_of_target");
  assert.equal(shown.managers.createdBy.after.userId, creator.id);
  assert.deepEqual(shown.managers.maintainers.map(({ principalId, role, stays, reason }) => ({ principalId, role, stays, reason })), [
    { principalId: ownerAgent.id, role: "owner", stays: false, reason: "agent_not_on_target" },
  ]);
  assert.equal(shown.managers.ownerAgent.before?.agentId, ownerAgent.id);
  assert.equal(shown.managers.ownerAgent.after, null);
  assert.equal(shown.managers.newOwner?.userId, targetOwner.id);
  assert.deepEqual(
    { effect: shown.oldHomeInstallation.effect, liveGrantCount: shown.oldHomeInstallation.liveGrantCount, liveTokenCount: shown.oldHomeInstallation.liveTokenCount },
    { effect: "kept_as_ordinary_installation", liveGrantCount: 1, liveTokenCount: 1 },
  );
  assert.equal(shown.untouched.otherInstallationCount, 1);
  assert.ok(shown.summary.some((line) => line.startsWith(`Home Server: /${home.slug} → /${target.slug}.`)), shown.summary.join("\n"));
  assert.ok(shown.summary.some((line) => line.includes("is removed: it is an agent of another Server")), shown.summary.join("\n"));
  // The move rotates no credential, and says so.
  assert.deepEqual(shown.credentials, { rotated: false, clientSecret: true, webhookSigningSecret: false });
  assert.ok(shown.summary.includes(
    `Not rotated: the App's client secret. Whoever saw it on /${home.slug} (its managers there) can still act as the App; rotate it from /${target.slug} after the move if they shouldn't.`,
  ), shown.summary.join("\n"));
  // A preview writes nothing.
  const [unchanged] = await db.select({ serverId: oauthClients.serverId, ownerAgentId: oauthClients.ownerAgentId }).from(oauthClients).where(eq(oauthClients.id, client.id));
  assert.deepEqual(unchanged, { serverId: home.id, ownerAgentId: ownerAgent.id });

  const moved = await move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: shown.fingerprint, actorId: admin.id });
  assert.equal(moved.moved, true);
  assert.equal(moved.oldHomeUninstallQueued, false);
  assert.equal(moved.fingerprint, shown.fingerprint);

  const [after] = await db.select({ serverId: oauthClients.serverId, createdByUserId: oauthClients.createdByUserId, ownerAgentId: oauthClients.ownerAgentId })
    .from(oauthClients).where(eq(oauthClients.id, client.id));
  assert.deepEqual(after, { serverId: target.id, createdByUserId: creator.id, ownerAgentId: null });
  const [root] = await db.select({ serverId: raftApps.serverId }).from(raftApps)
    .innerJoin(appOauthProfiles, eq(appOauthProfiles.appId, raftApps.id)).where(eq(appOauthProfiles.oauthClientId, client.id));
  assert.equal(root?.serverId, target.id, "the App root follows its trigger");
  const owners = await db.select({ principalType: oauthClientMaintainers.principalType, agentId: oauthClientMaintainers.agentId, userId: oauthClientMaintainers.userId })
    .from(oauthClientMaintainers).where(and(eq(oauthClientMaintainers.clientId, client.id), isNull(oauthClientMaintainers.revokedAt)));
  assert.deepEqual(owners, [{ principalType: "human", agentId: null, userId: targetOwner.id }]);
  // Every installation stays, the old home's included.
  const installs = await db.select({ serverId: oauthClientInstalls.serverId }).from(oauthClientInstalls).where(eq(oauthClientInstalls.clientId, client.id));
  assert.deepEqual(installs.map((row) => row.serverId).sort(), [home.id, target.id, elsewhere.id].sort());
  const outbox = await db.select({ kind: marketplaceReviewOutbox.kind, serverId: marketplaceReviewOutbox.serverId }).from(marketplaceReviewOutbox)
    .where(eq(marketplaceReviewOutbox.clientId, client.id)).orderBy(marketplaceReviewOutbox.seq);
  assert.deepEqual(outbox, [
    { kind: "permission_updates_changed", serverId: home.id },
    { kind: "permission_updates_changed", serverId: target.id },
  ]);
  const audit = await db.select({ serverId: integrationAuditEvents.serverId, actorId: integrationAuditEvents.actorId, metadata: integrationAuditEvents.metadata })
    .from(integrationAuditEvents).where(and(eq(integrationAuditEvents.clientId, client.id), eq(integrationAuditEvents.eventType, "app.home_server_moved")));
  assert.deepEqual(audit.map((row) => row.serverId).sort(), [home.id, target.id].sort());
  assert.ok(audit.every((row) => row.actorId === admin.id && row.metadata.oldHomeInstall === "keep" && row.metadata.reason === "Requested in #proj-apps:#90"));

  // The old home's sign-in keeps working, and its agents still sign in as on any installing Server.
  assert.equal(await userinfoStatus(app.baseUrl, token), 200);
  assert.equal(await userinfoStatus(app.baseUrl, await agentToken(app.baseUrl, { clientId: client.id, clientKey: client.clientId, clientSecret, serverSlug: home.slug, agentId: signedIn.id })), 200);
  // Who manages it in Raft follows the home: the target's owner edits it, the old home's owner no longer finds it.
  assert.equal(await patchDescription(http, targetOwner, target, client.id), 200);
  assert.equal(await patchDescription(http, creator, home, client.id), 404);

  // A repeat changes nothing.
  assert.equal(await refusal(move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: shown.fingerprint, actorId: admin.id })), "MVH02");
  const auditAgain = await db.select({ id: integrationAuditEvents.id }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, client.id), eq(integrationAuditEvents.eventType, "app.home_server_moved")));
  assert.equal(auditAgain.length, 2);

  // The target's owner is now the App's owner row (a person): an admin agent there hands it to an agent,
  // and the audit names the person it took over from.
  const adminAgent = await createAgent(target.id, `admin-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  await db.update(serverAgentMembers).set({ role: "admin" })
    .where(and(eq(serverAgentMembers.serverId, target.id), eq(serverAgentMembers.agentId, adminAgent.id)));
  const nextOwner = await createAgent(target.id, `next-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const transferred = await transferClientOwnershipForAgent({ serverId: target.id, clientKey: client.clientId, actorAgentId: adminAgent.id, targetAgentId: nextOwner.id });
  assert.equal(transferred.status, "ok");
  const [transferAudit] = await db.select({ metadata: integrationAuditEvents.metadata }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, client.id), eq(integrationAuditEvents.eventType, "app.owner_transferred")));
  assert.deepEqual(
    { type: transferAudit?.metadata.previousOwnerType, id: transferAudit?.metadata.previousOwnerId, next: transferAudit?.metadata.nextOwnerId },
    { type: "human", id: targetOwner.id, next: nextOwner.id },
  );
  const [reowned] = await db.select({ ownerAgentId: oauthClients.ownerAgentId }).from(oauthClients).where(eq(oauthClients.id, client.id));
  assert.equal(reowned?.ownerAgentId, nextOwner.id);
});

test("remove uninstalls the old home's installation through Raft's uninstall, and a creator who is not on the target hands over to its owner", async ({ app, db, seed }) => {
  const admin = await seed.human();
  await ensureBotiverseAdmin(db, admin.id);
  const creator = await seed.human();
  const targetOwner = await seed.human();
  const home = await seed.server({ owner: creator });
  const target = await seed.server({ owner: targetOwner });
  const { client, token } = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-remove-${randomUUID().slice(0, 6)}` });

  const shown = await preview(db, { clientId: client.id, slug: target.slug, choice: "remove", actorId: admin.id });
  assert.deepEqual({ reason: shown.managers.createdBy.reason, after: shown.managers.createdBy.after.userId }, { reason: "not_member_of_target", after: targetOwner.id });
  assert.equal(shown.oldHomeInstallation.effect, "uninstalled_after_move");
  // The choice is part of what was shown: a keep preview does not move with remove.
  const keepShown = await preview(db, { clientId: client.id, slug: target.slug, choice: "keep", actorId: admin.id });
  assert.notEqual(keepShown.fingerprint, shown.fingerprint);
  assert.equal(await refusal(move(db, { clientId: client.id, slug: target.slug, choice: "remove", fingerprint: keepShown.fingerprint, actorId: admin.id })), "RVW05");

  const moved = await move(db, { clientId: client.id, slug: target.slug, choice: "remove", fingerprint: shown.fingerprint, actorId: admin.id });
  assert.equal(moved.oldHomeUninstallQueued, true);
  const [after] = await db.select({ serverId: oauthClients.serverId, createdByUserId: oauthClients.createdByUserId }).from(oauthClients).where(eq(oauthClients.id, client.id));
  assert.deepEqual(after, { serverId: target.id, createdByUserId: targetOwner.id });
  // Until the outbox delivers, the old home's installation is an ordinary one.
  assert.equal(await userinfoStatus(app.baseUrl, token), 200);

  const drained = await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: NO_SINKS });
  assert.deepEqual(drained, { clientId: client.id, delivered: 3, failed: 0, busy: false });
  const installs = await db.select({ serverId: oauthClientInstalls.serverId }).from(oauthClientInstalls).where(eq(oauthClientInstalls.clientId, client.id));
  assert.deepEqual(installs.map((row) => row.serverId), [target.id]);
  const liveGrants = await db.select({ id: oauthGrants.id }).from(oauthGrants)
    .where(and(eq(oauthGrants.clientId, client.id), eq(oauthGrants.serverId, home.id), isNull(oauthGrants.revokedAt)));
  assert.equal(liveGrants.length, 0);
  const liveTokens = await db.select({ id: oauthAccessTokens.id }).from(oauthAccessTokens)
    .where(and(eq(oauthAccessTokens.clientId, client.id), eq(oauthAccessTokens.serverId, home.id), isNull(oauthAccessTokens.revokedAt)));
  assert.equal(liveTokens.length, 0);
  assert.equal(await userinfoStatus(app.baseUrl, token), 401);
  const [uninstalled] = await db.select({ source: integrationAuditEvents.source, actorType: integrationAuditEvents.actorType, metadata: integrationAuditEvents.metadata })
    .from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, client.id), eq(integrationAuditEvents.eventType, "private_share.uninstalled")));
  assert.deepEqual(
    { source: uninstalled?.source, actorType: uninstalled?.actorType, reason: uninstalled?.metadata.reason, targetServerId: uninstalled?.metadata.targetServerId, revokedTokenCount: uninstalled?.metadata.revokedTokenCount },
    { source: "system", actorType: "system", reason: "home_moved", targetServerId: home.id, revokedTokenCount: 1 },
  );
  // Delivered again (a crash before the mark), it finds nothing to uninstall.
  await db.update(marketplaceReviewOutbox).set({ deliveredAt: null }).where(eq(marketplaceReviewOutbox.clientId, client.id));
  assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: NO_SINKS }), { clientId: client.id, delivered: 3, failed: 0, busy: false });
  assert.equal((await db.select({ id: oauthClientInstalls.id }).from(oauthClientInstalls).where(eq(oauthClientInstalls.clientId, client.id))).length, 1);
});

test("refusals change nothing: not a Botiverse admin, a stale preview, the same Server, no open target, no installation there, and Apps whose home can't move", async ({ app, db, seed }) => {
  const admin = await seed.human();
  await ensureBotiverseAdmin(db, admin.id);
  const creator = await seed.human();
  const targetOwner = await seed.human();
  const home = await seed.server({ owner: creator });
  const target = await seed.server({ owner: targetOwner });
  const bare = await seed.server({ owner: targetOwner });
  const { client } = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-refuse-${randomUUID().slice(0, 6)}` });
  const ask = (input: Partial<Parameters<typeof preview>[1]> = {}) => preview(db, { clientId: client.id, slug: target.slug, choice: "keep", actorId: admin.id, ...input });

  // Only a person who is a Botiverse owner or admin now: the App's own owner is not.
  assert.equal(await refusal(ask({ actorId: creator.id })), "RVW07");
  assert.equal(await refusal(ask({ actorType: "agent" })), "RVW07");
  const shown = await ask();
  assert.equal(await refusal(move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: shown.fingerprint, actorId: creator.id })), "RVW07");
  assert.equal(await refusal(move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: shown.fingerprint, actorId: admin.id, reason: "  " })), "RVW01");
  assert.equal(await refusal(ask({ choice: "drop" as "keep" })), "RVW01");
  assert.equal(await refusal(ask({ clientId: randomUUID() })), "RVW02");
  assert.equal(await refusal(ask({ slug: home.slug })), "MVH02");
  assert.equal(await refusal(ask({ slug: `nope-${randomUUID().slice(0, 6)}` })), "MVH01");
  assert.equal(await refusal(ask({ slug: bare.slug })), "MVH03");

  // What the preview showed changed (the creator joined the target, so they would stay): the move is refused.
  await addMember(target.id, creator.id, "member");
  assert.equal(await refusal(move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: shown.fingerprint, actorId: admin.id })), "RVW05");

  // A closed target.
  await db.update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, bare.id));
  await db.insert(oauthClientInstalls).values({ serverId: bare.id, clientId: client.id, installedByUserId: creator.id, approvedScopes: SCOPES });
  assert.equal(await refusal(ask({ slug: bare.slug })), "MVH01");
  // An open publish review, then an official registry App.
  await db.update(oauthClients).set({ publishStatus: "in_review" }).where(eq(oauthClients.id, client.id));
  assert.equal(await refusal(ask()), "RVW04");
  await db.update(oauthClients).set({ publishStatus: "private" }).where(eq(oauthClients.id, client.id));
  await db.insert(officialAppRegistry).values({ oauthClientId: client.id, clientKey: client.clientId, publisherServerId: home.id, purpose: "Fixture" });
  assert.equal(await refusal(ask()), "RVW04");
  await db.delete(officialAppRegistry).where(eq(officialAppRegistry.oauthClientId, client.id));
  // A Server-only App is usable on its home alone.
  const local = await createOAuthClient({ serverId: home.id, createdByUserId: creator.id, clientId: `move-local-${randomUUID().slice(0, 6)}`, name: "Local", allowedScopes: SCOPES });
  assert.equal(await refusal(ask({ clientId: local.client.id })), "RVW04");

  // The target's owner can't take the App over: retired, or not a member there (any more). Preview and move refuse alike.
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, target.id), eq(serverMembers.userId, creator.id)));
  const usable = await ask();
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, targetOwner.id));
  assert.equal(await refusal(ask()), "MVH04");
  assert.equal(await refusal(move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: usable.fingerprint, actorId: admin.id })), "MVH04");
  await db.update(users).set({ retiredAt: null }).where(eq(users.id, targetOwner.id));
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, target.id), eq(serverMembers.userId, targetOwner.id)));
  assert.equal(await refusal(ask()), "MVH04");
  assert.equal(await refusal(move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: usable.fingerprint, actorId: admin.id })), "MVH04");

  const [still] = await db.select({ serverId: oauthClients.serverId }).from(oauthClients).where(eq(oauthClients.id, client.id));
  assert.equal(still?.serverId, home.id);
  const audit = await db.select({ id: integrationAuditEvents.id }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, client.id), eq(integrationAuditEvents.eventType, "app.home_server_moved")));
  assert.equal(audit.length, 0);
  assert.equal((await db.select({ id: marketplaceReviewOutbox.id }).from(marketplaceReviewOutbox).where(eq(marketplaceReviewOutbox.clientId, client.id))).length, 0);
});

async function installationOn(db: Database, clientId: string, serverId: string): Promise<string | null> {
  const [row] = await db.select({ id: oauthClientInstalls.id }).from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.clientId, clientId), eq(oauthClientInstalls.serverId, serverId)));
  return row?.id ?? null;
}

test("the queued uninstall removes only the installation the plan named: nothing once the App is home there again, reinstalled there, or deleted", async ({ app, db, seed }) => {
  const admin = await seed.human();
  await ensureBotiverseAdmin(db, admin.id);
  const creator = await seed.human();
  const targetOwner = await seed.human();
  const home = await seed.server({ owner: creator });
  const target = await seed.server({ owner: targetOwner, members: [creator] });
  const moveTo = async (clientId: string, to: Server, choice: "keep" | "remove") => {
    const shown = await preview(db, { clientId, slug: to.slug, choice, actorId: admin.id });
    return move(db, { clientId, slug: to.slug, choice, fingerprint: shown.fingerprint, actorId: admin.id });
  };
  const drained = (clientId: string, delivered: number) => ({ clientId, delivered, failed: 0, busy: false });

  // Moved back before delivery: the old home is the home again, and its installation stays.
  const back = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-back-${randomUUID().slice(0, 6)}` });
  const backInstall = await installationOn(db, back.client.id, home.id);
  assert.equal((await moveTo(back.client.id, target, "remove")).oldHomeUninstallQueued, true);
  await moveTo(back.client.id, home, "keep");
  assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: back.client.id, sinks: NO_SINKS }), drained(back.client.id, 5));
  assert.equal(await installationOn(db, back.client.id, home.id), backInstall);
  assert.equal(await userinfoStatus(app.baseUrl, back.token), 200);

  // Uninstalled and installed again there before delivery (a person's uninstall works there now,
  // the App's home being elsewhere): the new installation is the old home's own later choice.
  const again = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-again-${randomUUID().slice(0, 6)}` });
  await moveTo(again.client.id, target, "remove");
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: home.id, clientId: again.client.id, revokedByUserId: creator.id }));
  const [reinstalled] = await db.insert(oauthClientInstalls)
    .values({ serverId: home.id, clientId: again.client.id, installedByUserId: creator.id, approvedScopes: SCOPES })
    .returning({ id: oauthClientInstalls.id });
  assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: again.client.id, sinks: NO_SINKS }), drained(again.client.id, 3));
  assert.equal(await installationOn(db, again.client.id, home.id), reinstalled!.id);
  const homeMoveUninstalls = await db.select({ id: integrationAuditEvents.id }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, again.client.id), eq(integrationAuditEvents.eventType, "private_share.uninstalled"), eq(integrationAuditEvents.source, "system")));
  assert.equal(homeMoveUninstalls.length, 0, "only the person's uninstall ran");

  // Deleted before delivery: nothing is left to uninstall, and the rows still go.
  const gone = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-gone-${randomUUID().slice(0, 6)}` });
  await moveTo(gone.client.id, target, "remove");
  await db.delete(oauthClients).where(eq(oauthClients.id, gone.client.id));
  assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: gone.client.id, sinks: NO_SINKS }), drained(gone.client.id, 3));
});

test("the manager rule replaces a retired or guest creator, keeps a member's owner row and revokes rotate rows off the target; key aliases follow, and a later deletion's tombstones belong to the new home", async ({ app, db, seed, http }) => {
  const admin = await seed.human();
  await ensureBotiverseAdmin(db, admin.id);
  const creator = await seed.human();
  const targetOwner = await seed.human();
  const keeper = await seed.human();
  const outsider = await seed.human();
  const home = await seed.server({ owner: creator, members: [keeper, outsider] });
  const target = await seed.server({ owner: targetOwner, members: [creator, keeper] });
  const { client } = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-rule-${randomUUID().slice(0, 6)}`, agentOwner: false });
  const rotateAgent = await createAgent(home.id, `rotate-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  await db.insert(oauthClientMaintainers).values([
    { clientId: client.id, principalType: "human", userId: keeper.id, role: "owner", assignedByType: "system" },
    { clientId: client.id, principalType: "human", userId: outsider.id, role: "rotate", assignedByType: "system" },
    { clientId: client.id, principalType: "agent", agentId: rotateAgent.id, role: "rotate", assignedByType: "system" },
  ]);
  // An id the App used before a rename (RFC 084): an alias of the App, its source the home.
  const oldKey = `was-${client.clientId}`;
  await db.insert(oauthClientKeyAliases).values({ key: oldKey, clientId: client.id, sourceServerId: home.id });
  // A member of the target, but retired: not a manager anywhere.
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, creator.id));

  const shown = await preview(db, { clientId: client.id, slug: target.slug, choice: "keep", actorId: admin.id });
  assert.deepEqual({ reason: shown.managers.createdBy.reason, after: shown.managers.createdBy.after.userId }, { reason: "not_member_of_target", after: targetOwner.id });
  const byPrincipal = (rows: Preview["managers"]["maintainers"]) => rows
    .map(({ principalType, principalId, role, stays, reason }) => ({ principalType, principalId, role, stays, reason }))
    .sort((a, b) => a.principalId.localeCompare(b.principalId));
  assert.deepEqual(byPrincipal(shown.managers.maintainers), byPrincipal([
    { principalType: "human", principalId: keeper.id, role: "owner", stays: true, reason: "member_of_target", name: "" },
    { principalType: "human", principalId: outsider.id, role: "rotate", stays: false, reason: "not_member_of_target", name: "" },
    { principalType: "agent", principalId: rotateAgent.id, role: "rotate", stays: false, reason: "agent_not_on_target", name: "" },
  ]));
  assert.equal(shown.managers.newOwner, null, "the owner stays, so nobody replaces them");
  assert.deepEqual(shown.keyAliases, [oldKey]);
  await move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: shown.fingerprint, actorId: admin.id });

  const active = await db.select({ userId: oauthClientMaintainers.userId, role: oauthClientMaintainers.role }).from(oauthClientMaintainers)
    .where(and(eq(oauthClientMaintainers.clientId, client.id), isNull(oauthClientMaintainers.revokedAt)));
  assert.deepEqual(active, [{ userId: keeper.id, role: "owner" }]);
  const [alias] = await db.select({ sourceServerId: oauthClientKeyAliases.sourceServerId }).from(oauthClientKeyAliases).where(eq(oauthClientKeyAliases.key, oldKey));
  assert.equal(alias?.sourceServerId, target.id);
  const [audit] = await db.select({ metadata: integrationAuditEvents.metadata }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, client.id), eq(integrationAuditEvents.eventType, "app.home_server_moved"), eq(integrationAuditEvents.serverId, target.id)));
  assert.equal(audit?.metadata.movedKeyAliasCount, 1);
  assert.equal((audit?.metadata.revokedMaintainerIds as string[]).length, 2);

  // Deleted later from its new home: the old id and the current one (it was used) are tombstones the new home may reclaim.
  const deleted = await http.as(targetOwner, target).request(`/api/integrations/clients/${client.id}`, { method: "DELETE" });
  assert.equal(deleted.status, 200, await deleted.clone().text());
  const tombstones = await db.select({ key: oauthClientKeyAliases.key, clientId: oauthClientKeyAliases.clientId, sourceServerId: oauthClientKeyAliases.sourceServerId })
    .from(oauthClientKeyAliases).where(inArray(oauthClientKeyAliases.key, [oldKey, client.clientId]));
  assert.deepEqual(tombstones.sort((a, b) => a.key.localeCompare(b.key)), [
    { key: client.clientId, clientId: null, sourceServerId: target.id },
    { key: oldKey, clientId: null, sourceServerId: target.id },
  ].sort((a, b) => a.key.localeCompare(b.key)));

  // A guest of the target is not a member there either.
  const guestCreator = await seed.human();
  const guestHome = await seed.server({ owner: guestCreator });
  await seedBoundGuest({ serverId: target.id, userId: guestCreator.id });
  const guests = await sharedApp(db, app.baseUrl, { creator: guestCreator, home: guestHome, target, key: `move-guest-${randomUUID().slice(0, 6)}` });
  const guestShown = await preview(db, { clientId: guests.client.id, slug: target.slug, choice: "keep", actorId: admin.id });
  assert.deepEqual({ reason: guestShown.managers.createdBy.reason, after: guestShown.managers.createdBy.after.userId }, { reason: "not_member_of_target", after: targetOwner.id });
});

test("an App with no owner row, only owner_agent_id on the old home, ends with exactly one owner row: the target's owner", async ({ app, db, seed }) => {
  const admin = await seed.human();
  await ensureBotiverseAdmin(db, admin.id);
  const creator = await seed.human();
  const targetOwner = await seed.human();
  const home = await seed.server({ owner: creator });
  const target = await seed.server({ owner: targetOwner, members: [creator] });
  // A legacy App: its owner agent recorded only in the compatibility column, and an owner row revoked long ago.
  const { client, ownerAgent } = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-noowner-${randomUUID().slice(0, 6)}`, agentOwner: false });
  await db.update(oauthClients).set({ ownerAgentId: ownerAgent.id }).where(eq(oauthClients.id, client.id));
  await db.insert(oauthClientMaintainers).values({
    clientId: client.id, principalType: "agent", agentId: ownerAgent.id, role: "owner", assignedByType: "system", revokedAt: new Date(Date.now() - 86_400_000),
  });

  const shown = await preview(db, { clientId: client.id, slug: target.slug, choice: "keep", actorId: admin.id });
  assert.deepEqual(shown.managers.maintainers, []);
  assert.equal(shown.managers.newOwner?.userId, targetOwner.id);
  assert.equal((shown.managers as { newOwnerReason?: string }).newOwnerReason, "no_owner_row");
  assert.equal(shown.plan.newOwnerReason, "no_owner_row", "the reason is part of what the fingerprint covers");
  assert.equal(shown.managers.ownerAgent.after, null);
  assert.ok(shown.summary.includes(`${targetOwner.displayName}, the owner of /${target.slug}, becomes the App's owner (it has no owner row now).`), shown.summary.join("\n"));
  await move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: shown.fingerprint, actorId: admin.id });

  const owners = await db.select({ principalType: oauthClientMaintainers.principalType, userId: oauthClientMaintainers.userId }).from(oauthClientMaintainers)
    .where(and(eq(oauthClientMaintainers.clientId, client.id), eq(oauthClientMaintainers.role, "owner"), isNull(oauthClientMaintainers.revokedAt)));
  assert.deepEqual(owners, [{ principalType: "human", userId: targetOwner.id }]);
  const [after] = await db.select({ ownerAgentId: oauthClients.ownerAgentId }).from(oauthClients).where(eq(oauthClients.id, client.id));
  assert.equal(after?.ownerAgentId, null);
});

test("a target owner who already keeps a rotate row has it promoted to owner: one active row for them, no second one", async ({ app, db, seed }) => {
  const admin = await seed.human();
  await ensureBotiverseAdmin(db, admin.id);
  const creator = await seed.human();
  const targetOwner = await seed.human();
  const home = await seed.server({ owner: creator });
  const target = await seed.server({ owner: targetOwner, members: [creator] });
  // The owner agent belongs to the old home and can't follow; the target's owner already rotates the App's secret.
  const { client } = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-promote-${randomUUID().slice(0, 6)}` });
  const [rotateRow] = await db.insert(oauthClientMaintainers)
    .values({ clientId: client.id, principalType: "human", userId: targetOwner.id, role: "rotate", assignedByType: "system" })
    .returning({ id: oauthClientMaintainers.id });

  const shown = await preview(db, { clientId: client.id, slug: target.slug, choice: "keep", actorId: admin.id });
  assert.equal(shown.managers.newOwner?.userId, targetOwner.id);
  assert.equal(shown.plan.newOwnerPromotedMaintainerId, rotateRow!.id, "the promotion is part of what the fingerprint covers");
  assert.ok(shown.summary.includes(`${targetOwner.displayName}, the owner of /${target.slug}, becomes the App's owner; their rotate row is promoted to owner.`), shown.summary.join("\n"));
  await move(db, { clientId: client.id, slug: target.slug, choice: "keep", fingerprint: shown.fingerprint, actorId: admin.id });

  const theirs = await db.select({ id: oauthClientMaintainers.id, role: oauthClientMaintainers.role, assignedById: oauthClientMaintainers.assignedById })
    .from(oauthClientMaintainers)
    .where(and(eq(oauthClientMaintainers.clientId, client.id), eq(oauthClientMaintainers.userId, targetOwner.id), isNull(oauthClientMaintainers.revokedAt)));
  assert.deepEqual(theirs, [{ id: rotateRow!.id, role: "owner", assignedById: admin.id }]);
  const active = await db.select({ id: oauthClientMaintainers.id }).from(oauthClientMaintainers)
    .where(and(eq(oauthClientMaintainers.clientId, client.id), isNull(oauthClientMaintainers.revokedAt)));
  assert.equal(active.length, 1, "the old home's owner agent is revoked and nothing else is added");
  const [audit] = await db.select({ metadata: integrationAuditEvents.metadata }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, client.id), eq(integrationAuditEvents.eventType, "app.home_server_moved"), eq(integrationAuditEvents.serverId, target.id)));
  assert.deepEqual({ newOwnerUserId: audit?.metadata.newOwnerUserId, promotedMaintainerId: audit?.metadata.promotedMaintainerId }, { newOwnerUserId: targetOwner.id, promotedMaintainerId: rotateRow!.id });
});

test("remove with a Bot on the old home: Raft's uninstall removes the Bot and, after the commit, tells the tasks it had claimed", async ({ app, db, seed }) => {
  const admin = await seed.human();
  await ensureBotiverseAdmin(db, admin.id);
  const creator = await seed.human();
  const targetOwner = await seed.human();
  const home = await seed.server({ owner: creator });
  const target = await seed.server({ owner: targetOwner });
  const { client } = await sharedApp(db, app.baseUrl, { creator, home, target, key: `move-bot-${randomUUID().slice(0, 6)}`, enableBot: true });
  const homeInstall = (await installationOn(db, client.id, home.id))!;
  const bot = await db.transaction((tx) => createManagedAppBot(tx, { installId: homeInstall, serverId: home.id }));
  const channel = await createChannel(home.id, `move-bot-${randomUUID().slice(0, 8)}`);
  await addHuman(channel.id, creator.id);
  await db.insert(channelAgents).values({ channelId: channel.id, agentId: bot.agentId }).onConflictDoNothing();
  const { tasks: [task] } = await taskService.createTasks(channel.id, "user", creator.id, [{ title: "the bot's" }]);
  await taskService.claimTask(task!.id, "agent", bot.agentId);

  const shown = await preview(db, { clientId: client.id, slug: target.slug, choice: "remove", actorId: admin.id });
  assert.equal(shown.oldHomeInstallation.activeBot, true);
  assert.ok(shown.summary.some((line) => line.endsWith("are revoked and its Bot removed.")), shown.summary.join("\n"));
  await move(db, { clientId: client.id, slug: target.slug, choice: "remove", fingerprint: shown.fingerprint, actorId: admin.id });

  const told: Array<{ taskIds: readonly string[]; inTransaction: boolean }> = [];
  const sinks: MarketplaceReviewSideEffectSinks = {
    ...NO_SINKS,
    tasksReleased: async (taskIds) => { told.push({ taskIds, inTransaction: isInTransaction() }); },
  };
  assert.deepEqual(await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks }), { clientId: client.id, delivered: 3, failed: 0, busy: false });
  await vi.waitFor(() => assert.equal(told.length, 1));
  assert.deepEqual(told, [{ taskIds: [task!.id], inTransaction: false }]);
  const [released] = await db.select({ claimedById: tasks.claimedById }).from(tasks).where(eq(tasks.id, task!.id));
  assert.equal(released?.claimedById, null);
  const [botAgent] = await db.select({ deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, bot.agentId));
  assert.ok(botAgent?.deletedAt, "the Bot's agent is retired with the installation");
});
