// Who can install an App shared by link (#wg-apps-ux:#48, Tenny bb40584a):
// where it was shared, removing it from a Server that used a link, and back
// to "only this server".
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { and, desc, eq, sql } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { accessTokenForTest } from "../test/integration/credentials";
import { currentAppPermissions } from "../test/integration/appPermissions";
import {
  actionCards,
  appInstallationRemovals,
  integrationAuditEvents,
  notificationOutbox,
  oauthAccessRequests,
  oauthClientInstallSources,
  oauthClientInstalls,
  oauthClientShareLinks,
  oauthClients,
  oauthGrants,
  servers,
} from "../db/schema";
import {
  createOAuthClient,
  createOAuthClientShareLink,
  installOAuthClientShareInvite,
  uninstallMarketplaceOAuthClient,
} from "../services/oauthService";
import { addMember } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { createMessage } from "../services/messageService";

const test = createApiTest();

type Seed = { human(values?: Record<string, unknown>): Promise<{ id: string }>; server(input: { owner: { id: string }; slug?: string }): Promise<{ id: string; slug: string }> };

async function setUp({ app, seed }: { app: { baseUrl: string }; seed: Seed }) {
  const maker = await seed.human();
  const home = await seed.server({ owner: maker });
  const { client } = await createOAuthClient({
    serverId: home.id, createdByUserId: maker.id, name: `Shared App ${randomUUID().slice(0, 6)}`,
    returnUrl: "https://shared.example.test/callback", allowedScopes: ["openid", "profile"],
  });
  const token = await accessTokenForTest(maker.id);
  const call = (method: string, path: string, body?: unknown) => fetch(`${app.baseUrl}/api/integrations/clients/${client.id}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "X-Server-Id": home.id, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  /** A Server of someone else's that installs the App through a link made for its slug, with an admin besides the owner. */
  const shareTo = async () => {
    const owner = await seed.human();
    const admin = await seed.human();
    const target = await seed.server({ owner });
    await addMember(target.id, admin.id, "admin");
    const share = await createOAuthClientShareLink({ serverId: home.id, clientId: client.id, targetServerSlug: target.slug, createdByUserId: maker.id });
    const installed = await installOAuthClientShareInvite({ token: share!.token, userId: owner.id, serverId: target.id, expected: await currentAppPermissions(client.id) });
    assert.equal(installed?.status, "ok");
    return { owner, admin, target, linkId: share!.link.id };
  };
  const shareLinks = async () => {
    const res = await call("GET", "/share-links");
    assert.equal(res.status, 200);
    return await res.json() as {
      links: Array<{ id: string }>;
      usedLinks: Array<{ id: string; targetServerSlug: string; installed: boolean; installedAt: string | null; consumedAt: string }>;
      serverOnly: { available: boolean; blockedBy: string[] };
    };
  };
  return { maker, home, client, call, shareTo, shareLinks };
}

test("a share-link install records its link; the App's admins see the slug as typed, installed and since when", async ({ app, seed, db }) => {
  const fx = await setUp({ app, seed });
  const shared = await fx.shareTo();
  const [source] = await db.select().from(oauthClientInstallSources).where(eq(oauthClientInstallSources.clientId, fx.client.id));
  assert.equal(source?.serverId, shared.target.id);
  assert.equal(source?.shareLinkId, shared.linkId);
  // Equal at the database's precision (microseconds), not only in a JS Date's milliseconds.
  const [{ same }] = await db.execute(sql`
    select count(*)::int as same from oauth_client_installs i join oauth_client_install_sources s
      on s.client_id = i.client_id and s.server_id = i.server_id and s.installed_at = i.created_at
     where i.client_id = ${fx.client.id}`).then((result: any) => result.rows ?? result) as Array<{ same: number }>;
  assert.equal(same, 1);

  // Renaming that Server changes nothing the maker sees: the slug as it was typed.
  await db.update(servers).set({ name: "Renamed", slug: `renamed-${randomUUID().slice(0, 6)}` }).where(eq(servers.id, shared.target.id));
  const body = await fx.shareLinks();
  assert.equal(body.usedLinks.length, 1);
  assert.equal(body.usedLinks[0]!.targetServerSlug, shared.target.slug);
  assert.equal(body.usedLinks[0]!.installed, true);
  assert.equal(new Date(body.usedLinks[0]!.installedAt!).getTime(), source!.installedAt.getTime());
  assert.deepEqual(Object.keys(body.usedLinks[0]!).sort(), ["consumedAt", "id", "installed", "installedAt", "targetServerSlug"]);
  assert.deepEqual(body.serverOnly, { available: false, blockedBy: ["installed_elsewhere"] });
});

test("removing it from the Server that used a link uninstalls it there, tells its owners and admins a fixed notice, and audits both sides", async ({ app, seed, db }) => {
  const fx = await setUp({ app, seed });
  const shared = await fx.shareTo();
  const agent = await createAgent(shared.target.id, `remove-${randomUUID().slice(0, 6)}`, { runtime: "codex" });
  await db.insert(oauthGrants).values({ serverId: shared.target.id, agentId: agent.id, clientId: fx.client.id, scopes: ["openid"], grantedByUserId: shared.owner.id });

  const res = await fx.call("POST", `/share-links/${shared.linkId}/remove`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { removed: true });

  assert.equal((await db.select().from(oauthClientInstalls).where(and(eq(oauthClientInstalls.clientId, fx.client.id), eq(oauthClientInstalls.serverId, shared.target.id)))).length, 0);
  assert.equal((await db.select().from(oauthClientInstallSources).where(eq(oauthClientInstallSources.clientId, fx.client.id))).length, 0);
  const [grant] = await db.select({ revokedAt: oauthGrants.revokedAt }).from(oauthGrants).where(eq(oauthGrants.agentId, agent.id));
  assert.ok(grant?.revokedAt, "the agent's login there is revoked");
  const [removal] = await db.select({ reason: appInstallationRemovals.reason }).from(appInstallationRemovals).where(eq(appInstallationRemovals.serverId, shared.target.id));
  assert.equal(removal?.reason, "removed_by_maker");

  // That Server's side: the uninstall, by the system, reason removed_by_maker; nobody of theirs named.
  const [theirs] = await db.select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.serverId, shared.target.id), eq(integrationAuditEvents.eventType, "private_share.uninstalled"),
  ));
  assert.equal(theirs?.actorType, "system");
  assert.equal((theirs?.metadata as Record<string, unknown>).reason, "removed_by_maker");
  // The App's side: the maker, the link.
  const [ours] = await db.select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.serverId, fx.home.id), eq(integrationAuditEvents.eventType, "private_share.install_removed"),
  ));
  assert.equal(ours?.actorId, fx.maker.id);
  assert.deepEqual(ours?.metadata, { clientKey: fx.client.clientId, shareLinkId: shared.linkId });

  // The fixed notice, to that Server's owner and admin only (sent after commit).
  let notices: Array<{ receiverId: string; payload: unknown }> = [];
  for (let attempt = 0; attempt < 50 && notices.length < 2; attempt += 1) {
    notices = await db.select({ receiverId: notificationOutbox.receiverId, payload: notificationOutbox.payload }).from(notificationOutbox)
      .where(sql`${notificationOutbox.eventKey} like 'app_removed_by_maker:%'`);
    if (notices.length < 2) await new Promise((done) => setTimeout(done, 20));
  }
  assert.deepEqual(notices.map((row) => row.receiverId).sort(), [shared.owner.id, shared.admin.id].sort());
  const payload = notices[0]!.payload as Record<string, unknown>;
  assert.equal(payload.titleKey, "push.title.app_removed_by_maker");
  assert.deepEqual(payload.titleArgs, [fx.client.name]);
  assert.equal(payload.bodyKey, "push.body.app_removed_by_maker");
  assert.equal(payload.title, `${fx.client.name} was removed by its maker`);

  // The same answer again, with nothing left to remove; the list says not installed.
  const again = await fx.call("POST", `/share-links/${shared.linkId}/remove`);
  assert.deepEqual([again.status, await again.json()], [200, { removed: true }]);
  const body = await fx.shareLinks();
  assert.equal(body.usedLinks[0]!.installed, false);
  assert.equal(body.usedLinks[0]!.installedAt, null);
});

test("only a link's own install is removed: one reinstalled some other way after an uninstall stays", async ({ app, seed, db }) => {
  const fx = await setUp({ app, seed });
  const shared = await fx.shareTo();
  // That Server uninstalls it; it comes back some other way (here: a row, as a Marketplace install would make).
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: shared.target.id, clientId: fx.client.id, revokedByUserId: shared.owner.id }));
  assert.equal((await db.select().from(oauthClientInstallSources).where(eq(oauthClientInstallSources.clientId, fx.client.id))).length, 0);
  await db.insert(oauthClientInstalls).values({ serverId: shared.target.id, clientId: fx.client.id, installedByUserId: shared.owner.id });

  const res = await fx.call("POST", `/share-links/${shared.linkId}/remove`);
  assert.deepEqual([res.status, await res.json()], [200, { removed: true }], "the same answer");
  assert.equal((await db.select().from(oauthClientInstalls).where(and(eq(oauthClientInstalls.clientId, fx.client.id), eq(oauthClientInstalls.serverId, shared.target.id)))).length, 1);
});

test("removal: an unused link is 409, an unknown one 404, and nothing is removed", async ({ app, seed }) => {
  const fx = await setUp({ app, seed });
  const other = await seed.server({ owner: await seed.human() });
  const open = await createOAuthClientShareLink({ serverId: fx.home.id, clientId: fx.client.id, targetServerSlug: other.slug, createdByUserId: fx.maker.id });
  const unused = await fx.call("POST", `/share-links/${open!.link.id}/remove`);
  assert.equal(unused.status, 409);
  assert.equal((await unused.json() as { code: string }).code, "SHARE_LINK_NOT_USED");
  const unknown = await fx.call("POST", `/share-links/${randomUUID()}/remove`);
  assert.equal(unknown.status, 404);
});

test("back to only this server: refused while another Server has it, then server_local with open links revoked", async ({ app, seed, db }) => {
  const fx = await setUp({ app, seed });
  const shared = await fx.shareTo();
  const blocked = await fx.call("POST", "/server-only");
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json() as { code: string }).code, "APP_INSTALLED_ELSEWHERE");

  assert.equal((await fx.call("POST", `/share-links/${shared.linkId}/remove`)).status, 200);
  const other = await seed.server({ owner: await seed.human() });
  const open = await createOAuthClientShareLink({ serverId: fx.home.id, clientId: fx.client.id, targetServerSlug: other.slug, createdByUserId: fx.maker.id });
  assert.deepEqual((await fx.shareLinks()).serverOnly, { available: true, blockedBy: [] });

  const res = await fx.call("POST", "/server-only");
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json() as { appType: string }).appType, "server_local");
  const [row] = await db.select({ appType: oauthClients.appType }).from(oauthClients).where(eq(oauthClients.id, fx.client.id));
  assert.equal(row?.appType, "server_local");
  const [link] = await db.select({ revokedAt: oauthClientShareLinks.revokedAt }).from(oauthClientShareLinks).where(eq(oauthClientShareLinks.id, open!.link.id));
  assert.ok(link?.revokedAt, "the open link is revoked");
  const [audit] = await db.select({ metadata: integrationAuditEvents.metadata }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, fx.client.id), eq(integrationAuditEvents.eventType, "app.made_server_local")))
    .orderBy(desc(integrationAuditEvents.createdAt)).limit(1);
  assert.deepEqual(audit?.metadata, { clientKey: fx.client.clientId, revokedLinkCount: 1, cardButtonsKeptOff: false });
  // Again: nothing to change.
  assert.equal((await fx.call("POST", "/server-only")).status, 200);
});

test("back to only this server: refused while on its way to the Marketplace or with a request open elsewhere", async ({ app, seed, db }) => {
  const fx = await setUp({ app, seed });
  const other = await seed.server({ owner: await seed.human() });
  await createOAuthClientShareLink({ serverId: fx.home.id, clientId: fx.client.id, targetServerSlug: other.slug, createdByUserId: fx.maker.id });

  await db.update(oauthClients).set({ publishStatus: "publish_requested" }).where(eq(oauthClients.id, fx.client.id));
  const marketplace = await fx.call("POST", "/server-only");
  assert.equal(marketplace.status, 409);
  assert.equal((await marketplace.json() as { code: string }).code, "APP_IN_MARKETPLACE");
  await db.update(oauthClients).set({ publishStatus: "private" }).where(eq(oauthClients.id, fx.client.id));

  const agent = await createAgent(other.id, `pending-${randomUUID().slice(0, 6)}`, { runtime: "codex" });
  const [request] = await db.insert(oauthAccessRequests).values({ serverId: other.id, agentId: agent.id, clientId: fx.client.id, scopes: ["openid"], status: "pending" }).returning();
  const pending = await fx.call("POST", "/server-only");
  assert.equal(pending.status, 409);
  assert.equal((await pending.json() as { code: string }).code, "APP_REQUESTS_PENDING");
  assert.deepEqual((await fx.shareLinks()).serverOnly, { available: false, blockedBy: ["pending_requests"] });
  await db.delete(oauthAccessRequests).where(eq(oauthAccessRequests.id, request!.id));

  assert.equal((await fx.call("POST", "/server-only")).status, 200);
});

test("card buttons after un-sharing: the own-Server default, unless an admin there withdrew them while shared", async ({ app, seed, db }) => {
  for (const withdrawn of [false, true]) {
    const fx = await setUp({ app, seed });
    const other = await seed.server({ owner: await seed.human() });
    await createOAuthClientShareLink({ serverId: fx.home.id, clientId: fx.client.id, targetServerSlug: other.slug, createdByUserId: fx.maker.id });
    if (withdrawn) {
      // Allowed while shared, then withdrawn by an admin here: the row keeps the last allowed endpoint.
      await db.update(oauthClientInstalls).set({ allowedActionEndpoint: null, actionsAllowedAt: null, lastAllowedActionEndpoint: "https://shared.example.test/actions" })
        .where(and(eq(oauthClientInstalls.clientId, fx.client.id), eq(oauthClientInstalls.serverId, fx.home.id)));
    }
    assert.equal((await fx.call("POST", "/server-only")).status, 200);
    const [own] = await db.select({ actionsOffAt: oauthClientInstalls.actionsOffAt }).from(oauthClientInstalls)
      .where(and(eq(oauthClientInstalls.clientId, fx.client.id), eq(oauthClientInstalls.serverId, fx.home.id)));
    assert.equal(own?.actionsOffAt !== null, withdrawn, withdrawn ? "the admin's off stays" : "the default fills in");
  }
});

test("the backfill migration fills install sources from private_share.installed events, and only for link installs still there", async ({ app, seed, db }) => {
  const fx = await setUp({ app, seed });
  const shared = await fx.shareTo();
  const marketplaceLike = await seed.server({ owner: await seed.human() });
  await db.insert(oauthClientInstalls).values({ serverId: marketplaceLike.id, clientId: fx.client.id, installedByUserId: fx.maker.id });
  // As before this release: no source rows.
  await db.delete(oauthClientInstallSources).where(eq(oauthClientInstallSources.clientId, fx.client.id));

  const file = readFileSync(resolve(import.meta.dirname, "../../drizzle/0854_oauth_client_install_sources_backfill.sql"), "utf8");
  for (const statement of file.split("--> statement-breakpoint")) {
    const text = statement.replace(/^--.*$/gm, "").trim();
    if (text && !text.startsWith("SET LOCAL")) await db.execute(sql.raw(text));
  }
  const rows = await db.select().from(oauthClientInstallSources).where(eq(oauthClientInstallSources.clientId, fx.client.id));
  assert.deepEqual(rows.map((row) => [row.serverId, row.shareLinkId]), [[shared.target.id, shared.linkId]]);
  const [install] = await db.select({ createdAt: oauthClientInstalls.createdAt }).from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.clientId, fx.client.id), eq(oauthClientInstalls.serverId, shared.target.id)));
  assert.equal(rows[0]!.installedAt.getTime(), install!.createdAt.getTime());
});

test("a source row left behind (its installation replaced by another, as an older replica's uninstall would leave it) removes nothing", async ({ app, seed, db }) => {
  const fx = await setUp({ app, seed });
  const shared = await fx.shareTo();
  // The link's installation goes without its source row; another comes later (a Marketplace install, say).
  await db.delete(oauthClientInstalls).where(and(eq(oauthClientInstalls.clientId, fx.client.id), eq(oauthClientInstalls.serverId, shared.target.id)));
  await db.insert(oauthClientInstalls).values({
    serverId: shared.target.id, clientId: fx.client.id, installedByUserId: shared.owner.id, createdAt: new Date(Date.now() + 60_000),
  });
  assert.equal((await fx.shareLinks()).usedLinks[0]!.installed, false, "the list does not count another installation as the link's");

  const res = await fx.call("POST", `/share-links/${shared.linkId}/remove`);
  assert.deepEqual([res.status, await res.json()], [200, { removed: true }], "the same answer");
  assert.equal((await db.select().from(oauthClientInstalls).where(and(eq(oauthClientInstalls.clientId, fx.client.id), eq(oauthClientInstalls.serverId, shared.target.id)))).length, 1, "the other installation stays");
  assert.equal((await db.select().from(oauthClientInstallSources).where(eq(oauthClientInstallSources.clientId, fx.client.id))).length, 0, "the stale row goes");
  assert.equal((await db.select().from(appInstallationRemovals).where(eq(appInstallationRemovals.serverId, shared.target.id))).length, 0);
});

test("back to only this server: a card left open on the App's own Server does not block it; one on another Server does", async ({ app, seed, db }) => {
  const fx = await setUp({ app, seed });
  const otherOwner = await seed.human();
  const other = await seed.server({ owner: otherOwner });
  await createOAuthClientShareLink({ serverId: fx.home.id, clientId: fx.client.id, targetServerSlug: other.slug, createdByUserId: fx.maker.id });
  const openCard = async (server: { id: string }, member: { id: string }) => {
    const agent = await createAgent(server.id, `card-${randomUUID().slice(0, 6)}`, { runtime: "codex" });
    const channel = await (seed as any).channel({ server, members: [member] });
    const message = await createMessage(channel.id, "agent", agent.id, "Approve this agent's login");
    const payload = { type: "integration:approve_agent_login", clientId: fx.client.id };
    const [card] = await db.insert(actionCards).values({ serverId: server.id, messageId: message.id, requesterAgentId: agent.id, actionType: payload.type, payload, state: "prepared" }).returning();
    return card!;
  };
  await openCard(fx.home, fx.maker);
  assert.deepEqual((await fx.shareLinks()).serverOnly, { available: true, blockedBy: [] }, "its own Server's card is its own business");
  const elsewhere = await openCard(other, otherOwner);
  assert.deepEqual((await fx.shareLinks()).serverOnly, { available: false, blockedBy: ["pending_requests"] });
  await db.delete(actionCards).where(eq(actionCards.messageId, elsewhere.messageId));
  assert.equal((await fx.call("POST", "/server-only")).status, 200);
});
