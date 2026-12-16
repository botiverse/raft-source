import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";
import { effectiveAllowedOAuthScopes } from "@botiverse/raft-shared";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import { seedBoundGuest } from "../test/guestFixture";
import { approvePermissionReview } from "../test/marketplaceReviewFixture";
import { getDb } from "../db/index";
import {
  notificationOutbox,
  oauthAppLinkPreviews,
  oauthClientInstalls,
  oauthClients,
  serverAgentMembers,
  serverMembers,
  users,
} from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { installMarketplaceOAuthClient } from "../services/oauthService";
import { createAppOutboundPermissionRevision } from "../services/appOutboundPermissionService";
import { backfillAppPromptTextRevisions } from "../services/appPromptTextService";
import {
  announcePermissionUpdatesChanged,
  announcePermissionUpdatesCommitted,
  setPermissionUpdatesCommittedHook,
} from "../services/listChangedRealtime";
import { drainMarketplaceReviewOutboxApp } from "../services/marketplaceReviewOutbox";
import {
  appPermissionUpdateNoticesIdle,
  scheduleAppPermissionUpdateNotices,
} from "../services/appPermissionUpdateNotices";
import type { NotificationNoticePayload } from "../services/notifications/envelope";
import { appPermissionUpdateNoticesCappedTotal } from "../metrics";
import { currentAppPermissions } from "../test/integration/appPermissions";

// #proj-apps:#99: an installed App waiting for Approve update tells that
// Server's human owners and admins once per waiting update, opening the App's
// detail. The trigger is every committed permission-updates:changed (the hook
// server.ts sets; listChangedWriters.contract.test.ts holds every writer of
// the rows behind it to sending one), so these tests set the same hook.
const test = createApiTest();

beforeEach(() => setPermissionUpdatesCommittedHook(scheduleAppPermissionUpdateNotices));
afterEach(async () => {
  await appPermissionUpdateNoticesIdle();
  setPermissionUpdatesCommittedHook(null);
});

const BASE = ["openid", "profile"];
const WIDER = ["openid", "profile", "email"];

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@raft.test`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

/** A Server with an owner, an admin, a member, a guest, a retired admin and an admin agent. */
async function seedTeam(baseUrl: string, label = "perm-notice") {
  const owner = await seedUser(`${label}-owner`);
  const admin = await seedUser(`${label}-admin`);
  const member = await seedUser(`${label}-member`);
  const guest = await seedUser(`${label}-guest`);
  const retired = await seedUser(`${label}-retired`);
  const server = await createServer("Team", `${label}-${randomUUID().slice(0, 8)}`, owner.id);
  await getDb().insert(serverMembers).values([
    { serverId: server.id, userId: admin.id, role: "admin" },
    { serverId: server.id, userId: member.id, role: "member" },
    { serverId: server.id, userId: retired.id, role: "admin" },
  ]);
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, retired.id));
  await seedBoundGuest({ serverId: server.id, userId: guest.id });
  const agent = await createAgent(server.id, `perm-notice-agent-${randomUUID().slice(0, 6)}`, { runtime: "external", model: "external" });
  await getDb().update(serverAgentMembers).set({ role: "admin" })
    .where(and(eq(serverAgentMembers.serverId, server.id), eq(serverAgentMembers.agentId, agent.id)));
  const headersFor = async (email: string) => ({
    Authorization: `Bearer ${await tokenForHuman(email)}`,
    "X-Server-Id": server.id,
    "Content-Type": "application/json",
  });
  const ownerHeaders = await headersFor(owner.email);
  const api = (path: string, headers: Record<string, string>, init: RequestInit = {}) =>
    fetch(`${baseUrl}/api/integrations${path}`, { ...init, headers });
  return { owner, admin, member, guest, retired, agent, server, ownerHeaders, api };
}

/** A third-party App on another Server; `published` sends a widening to marketplace review. */
async function seedApp(name: string, options: { published?: boolean } = {}) {
  const suffix = randomUUID().slice(0, 8);
  const developer = await seedUser(`${name}-developer`);
  const publisher = await createServer("Publisher", `perm-notice-pub-${suffix}`, developer.id);
  const [client] = await getDb().insert(oauthClients).values({
    serverId: publisher.id,
    createdByUserId: developer.id,
    clientId: `perm-notice-${name}-${suffix}`,
    clientSecretHash: createHash("sha256").update(randomUUID()).digest("hex"),
    appType: "third_party_global",
    enabled: true,
    publishStatus: options.published ? "published" : "private",
    humanMarketplaceVisible: options.published === true,
    name,
    description: "An app from another Server",
    whenToUse: "use it for meeting notes",
    returnUrl: "https://market.example.test/callback",
    allowedScopes: BASE,
  }).returning();
  await backfillAppPromptTextRevisions(getDb(), true);
  const developerHeaders = {
    Authorization: `Bearer ${await tokenForHuman(developer.email)}`,
    "X-Server-Id": publisher.id,
    "Content-Type": "application/json",
  };
  return { client: client!, developer, publisher, developerHeaders };
}

/** A published App through the marketplace install; a private one as an accepted share leaves it. */
async function install(serverId: string, userId: string, clientId: string) {
  const [client] = await getDb().select({ publishStatus: oauthClients.publishStatus }).from(oauthClients).where(eq(oauthClients.id, clientId));
  if (client!.publishStatus === "published") {
    assert.ok(await installMarketplaceOAuthClient({ serverId, clientId, installedByUserId: userId, expected: { scopes: BASE, groups: [], textRevisionId: (await currentAppPermissions(clientId)).textRevisionId } }));
  } else {
    await getDb().insert(oauthClientInstalls).values({ serverId, clientId, installedByUserId: userId, approvedScopes: effectiveAllowedOAuthScopes(BASE) });
  }
  const [row] = await getDb().select().from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.serverId, serverId), eq(oauthClientInstalls.clientId, clientId)));
  return row!;
}

const request = (clientId: string, groups: string[]) =>
  createAppOutboundPermissionRevision({ clientId, actor: { type: "system" }, groups, events: [] });

type Notice = { receiverId: string; eventKey: string | null; category: string | null; payload: NotificationNoticePayload };

/** The App permission update notices sent on a Server, by receiver, after the queued passes ran. */
async function notices(serverId: string): Promise<Notice[]> {
  await appPermissionUpdateNoticesIdle();
  const rows = await getDb().select({
    receiverId: notificationOutbox.receiverId,
    eventKey: notificationOutbox.eventKey,
    category: notificationOutbox.category,
    payload: notificationOutbox.payload,
  }).from(notificationOutbox)
    .where(and(eq(notificationOutbox.serverId, serverId), like(notificationOutbox.eventKey, "app_permission_update:%")));
  return rows.map((row) => ({ ...row, payload: row.payload as unknown as NotificationNoticePayload }));
}

const receivers = (rows: Notice[]) => rows.map((row) => row.receiverId).sort();

/** Moves this Server's App permission update notices `hours` into the past (the cap reads `created_at`). */
async function backdateNotices(serverId: string, hours: number) {
  await getDb().update(notificationOutbox)
    .set({ createdAt: sql`${notificationOutbox.createdAt} - make_interval(hours => ${hours})` })
    .where(and(eq(notificationOutbox.serverId, serverId), like(notificationOutbox.eventKey, "app_permission_update:%")));
}

/** The capped-notice counter's value. */
async function cappedCount() {
  return (await appPermissionUpdateNoticesCappedTotal.get()).values[0]?.value ?? 0;
}

test("a widening tells each human owner and admin once; members, guests, agents and retired admins nothing", async ({ app }) => {
  const t = await seedTeam(app.baseUrl);
  const market = await seedApp("Stamp");
  const installation = await install(t.server.id, t.owner.id, market.client.id);
  assert.deepEqual(await notices(t.server.id), [], "installing approves what it shows: nothing waits");

  assert.ok(await request(market.client.id, ["server"]));
  const sent = await notices(t.server.id);
  assert.deepEqual(receivers(sent), [t.owner.id, t.admin.id].sort());
  for (const notice of sent) {
    assert.equal(notice.category, "system_notice");
    assert.match(notice.eventKey ?? "", new RegExp(`^app_permission_update:${installation.id}:[0-9a-f]{24}$`));
    assert.equal(notice.payload.title, "Stamp has an update to approve on Team");
    assert.equal(notice.payload.titleKey, "push.title.app_permission_update");
    assert.deepEqual(notice.payload.titleArgs, ["Stamp", "Team"]);
    assert.equal(notice.payload.body, "It asks for more access to data on this Server. Approve the update or uninstall the App.");
    assert.equal(notice.payload.bodyKey, "push.body.app_permission_update.data");
    assert.equal(notice.payload.event, "system_notice");
    assert.deepEqual(notice.payload.route, { type: "app", serverId: t.server.id, appId: market.client.id });
  }
  assert.equal(new Set(sent.map((notice) => notice.eventKey)).size, 1, "one update, one key");
});

test("the same waiting update is told once however often it is seen; a different one is told again after the 24-hour cap; approved, nothing", async ({ app }) => {
  const t = await seedTeam(app.baseUrl);
  const market = await seedApp("Again");
  await install(t.server.id, t.owner.id, market.client.id);
  assert.ok(await request(market.client.id, ["server"]));
  const first = await notices(t.server.id);
  assert.equal(first.length, 2);

  // Seen again: a ping for the Server, and the same request saved again.
  announcePermissionUpdatesChanged([t.server.id]);
  assert.ok(await request(market.client.id, ["server"]));
  assert.equal((await notices(t.server.id)).length, 2, "nothing new for the same waiting update");

  // A further change within 24 hours: held back by the cap, and counted.
  const cappedBefore = await cappedCount();
  await getDb().update(oauthClients).set({ allowedScopes: WIDER }).where(eq(oauthClients.id, market.client.id));
  announcePermissionUpdatesChanged([t.server.id]);
  assert.equal((await notices(t.server.id)).length, 2, "a second update within the window is capped");
  assert.equal(await cappedCount() - cappedBefore, 2, "one capped notice per owner and admin");
  // Still capped on another ping inside the window.
  announcePermissionUpdatesChanged([t.server.id]);
  assert.equal((await notices(t.server.id)).length, 2);

  // The window has passed: the next ping tells what waits then, once each, naming both kinds.
  await backdateNotices(t.server.id, 25);
  announcePermissionUpdatesChanged([t.server.id]);
  const second = (await notices(t.server.id)).filter((notice) => !first.some((old) => old.eventKey === notice.eventKey));
  assert.deepEqual(receivers(second), [t.owner.id, t.admin.id].sort());
  assert.equal(second[0]!.payload.bodyKey, "push.body.app_permission_update.sign_in_data");

  // Approved: nothing waits, nothing more is told.
  const state = await (await t.api(`/marketplace/${market.client.id}/install/app-notifications`, t.ownerHeaders)).json() as { requested_scopes: string[]; requested_groups: string[] };
  const approved = await t.api(`/marketplace/${market.client.id}/install/app-notifications/grant`, t.ownerHeaders, {
    method: "PUT",
    body: JSON.stringify({ expected_scopes: state.requested_scopes, expected_groups: state.requested_groups }),
  });
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.equal((await notices(t.server.id)).length, 4);
  // Narrowing after that waits for nothing.
  assert.ok(await request(market.client.id, []));
  assert.equal((await notices(t.server.id)).length, 4, "a narrowing tells nobody");
});

test("the cap is per installation: another App's update within the window is told; the same update past the window is not repeated", async ({ app }) => {
  const t = await seedTeam(app.baseUrl);
  const first = await seedApp("First");
  const second = await seedApp("Second");
  await install(t.server.id, t.owner.id, first.client.id);
  await install(t.server.id, t.owner.id, second.client.id);
  assert.ok(await request(first.client.id, ["server"]));
  assert.ok(await request(second.client.id, ["server"]));
  const sent = await notices(t.server.id);
  assert.equal(sent.length, 4, "each App's update to the owner and the admin");
  const told = sent.map((notice) => `${(notice.payload.route as { appId: string }).appId} ${notice.receiverId}`).sort();
  assert.deepEqual(told, [first.client.id, second.client.id].flatMap((appId) => [t.owner.id, t.admin.id].map((user) => `${appId} ${user}`)).sort());

  // Past the window, the same waiting updates are still the same rows: nothing again.
  await backdateNotices(t.server.id, 25);
  announcePermissionUpdatesChanged([t.server.id]);
  assert.equal((await notices(t.server.id)).length, 4);
});

test("a widening the App's own Server approves for itself tells nobody there", async ({ app }) => {
  const t = await seedTeam(app.baseUrl);
  // An App built here and shared privately: this Server holds its own installation.
  const created = await t.api("/clients", t.ownerHeaders, {
    method: "POST",
    body: JSON.stringify({ name: "Own Tool", returnUrl: "https://own-tool.example.test/callback", allowedScopes: BASE }),
  });
  assert.equal(created.status, 200, await created.clone().text());
  const { client } = await created.json() as { client: { id: string } };
  const shared = await t.api(`/clients/${client.id}/share-links`, t.ownerHeaders, { method: "POST", body: JSON.stringify({ targetServerSlug: "share-target" }) });
  assert.equal(shared.status, 200, await shared.clone().text());

  const widened = await t.api(`/clients/${client.id}/app-notifications/permissions`, t.ownerHeaders, {
    method: "PUT", body: JSON.stringify({ groups: ["server"], events: [] }),
  });
  assert.equal(widened.status, 200, await widened.clone().text());
  assert.deepEqual(await notices(t.server.id), []);
  // Control: the same installation is watched; a scope nobody approved here is told.
  await getDb().update(oauthClients).set({ allowedScopes: WIDER }).where(eq(oauthClients.id, client.id));
  announcePermissionUpdatesChanged([t.server.id]);
  const sent = await notices(t.server.id);
  assert.deepEqual(receivers(sent), [t.owner.id, t.admin.id].sort());
  assert.equal(sent[0]!.payload.bodyKey, "push.body.app_permission_update.sign_in");
});

test("a widening in marketplace review tells nobody until the review approves it", async ({ app }) => {
  const t = await seedTeam(app.baseUrl);
  const market = await seedApp("Reviewed", { published: true });
  await install(t.server.id, t.owner.id, market.client.id);
  const pending = await request(market.client.id, ["server"]);
  assert.equal(pending?.requiresReview, true);
  assert.deepEqual(await notices(t.server.id), [], "pending review: nothing to approve yet");

  const reviewer = await seedUser("perm-notice-reviewer");
  await approvePermissionReview({ clientId: market.client.id, reviewerUserId: reviewer.id });
  // The review outbox's permission_updates_changed rows, as the worker sends them.
  const drained = await drainMarketplaceReviewOutboxApp({
    clientId: market.client.id,
    sinks: { appBotRemoved: async () => {}, permissionUpdatesChanged: (serverId) => announcePermissionUpdatesCommitted([serverId]) },
  });
  assert.ok(drained.delivered > 0);
  assert.deepEqual(receivers(await notices(t.server.id)), [t.owner.id, t.admin.id].sort());
});

test("a changed card-button endpoint is told; new prompt text is not a permission update", async ({ app }) => {
  const t = await seedTeam(app.baseUrl);
  const market = await seedApp("Buttons");
  const installation = await install(t.server.id, t.owner.id, market.client.id);

  // New prompt text (the developer's edit announces): not in Approve update's permission rows.
  const edited = await fetch(`${app.baseUrl}/api/integrations/clients/${market.client.id}`, {
    method: "PATCH", headers: market.developerHeaders, body: JSON.stringify({ whenToUse: "use it for standups" }),
  });
  assert.equal(edited.status, 200, await edited.clone().text());
  assert.deepEqual(await notices(t.server.id), []);

  // Buttons allowed at one endpoint, then the App moved them (the writer announces it).
  await getDb().insert(oauthAppLinkPreviews).values({
    clientId: market.client.id,
    origin: `https://buttons-${randomUUID().slice(0, 8)}.example.test`,
    endpoint: "https://buttons.example.test/preview",
    paths: ["/*"],
    actionEndpoint: "https://buttons.example.test/v2/actions",
  });
  await getDb().update(oauthClientInstalls).set({ allowedActionEndpoint: "https://buttons.example.test/v1/actions", actionsAllowedAt: new Date() })
    .where(eq(oauthClientInstalls.id, installation.id));
  announcePermissionUpdatesChanged([t.server.id]);
  const sent = await notices(t.server.id);
  assert.deepEqual(receivers(sent), [t.owner.id, t.admin.id].sort());
  assert.equal(sent[0]!.payload.bodyKey, "push.body.app_permission_update.card_button");
  assert.equal(sent[0]!.payload.body, "It changed the address its card buttons call. Approve the update or uninstall the App.");
});

test("a notice that fails never fails the write it follows", async ({ app }) => {
  const t = await seedTeam(app.baseUrl);
  const market = await seedApp("Failing");
  await install(t.server.id, t.owner.id, market.client.id);
  const calls: string[] = [];
  setPermissionUpdatesCommittedHook((serverId) => {
    calls.push(serverId);
    throw new Error("notice pass exploded");
  });
  const widened = await fetch(`${app.baseUrl}/api/integrations/clients/${market.client.id}/app-notifications/permissions`, {
    method: "PUT", headers: market.developerHeaders, body: JSON.stringify({ groups: ["server"], events: [] }),
  });
  assert.equal(widened.status, 200, await widened.clone().text());
  assert.ok(calls.includes(t.server.id), "the hook ran for the Server it is installed on");
  assert.deepEqual(await notices(t.server.id), []);
});
