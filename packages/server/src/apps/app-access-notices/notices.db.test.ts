// App access notices (#proj-apps:#110), against a real database: a person
// approves or denies an agent's own access request, or turns its access off
// (the switch, a revoke, the installation narrowed to selected agents), and
// the agent's notices are read back from the agent event queue. One notice per
// real change, the latest standing per agent and App, "your owner" against
// "an owner/admin", never a wake, and dropped (with a trace event) where the
// agent couldn't list it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, vi } from "vitest";
import {
  asServerId,
  APP_ACCESS_NOTICES_FEATURE_FLAG_KEY,
  APP_ACCESS_NOTICES_SYSTEM_APP,
  appAccessAgentNoticeSchema,
  type AppAccessAgentAppEvent,
} from "@botiverse/raft-shared";
import { getDb } from "../../db/index";
import { agents, oauthAccessRequests, oauthAgentAutoGrantBlocks, oauthClientInstalls, oauthClients, oauthGrants, thirdPartyAgentEvents, users } from "../../db/schema";
import type { AppAgentAccessChange, FirstPartyApp } from "../../platform/apps";
import { __setAgentAppAccessAppsForTests } from "../../services/agentAppAccessChanges";
import { appNoticeOutbox } from "../../services/firstPartyAppHost";
import { recordAppEvent } from "../../platform/tracing";
import { recordAgentCliInboxItems } from "../../services/agentCliInboxItems";
import { INBOX_ITEMS_LAUNCH_AT_ENV, listAgentAppItems } from "../../services/agentInboxItems";
import { createAgent } from "../../services/agentService";
import { AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, createFeatureFlag } from "../../services/featureFlagService";
import { __resetInboxItemsLaunchWarningsForTests, inboxItemsLaunch } from "../../services/inboxItemsLaunch";
import {
  approveAccessRequest,
  createOAuthClient,
  denyAccessRequest,
  listPendingThirdPartyAgentEventMessages,
  previewInstallAgentAccess,
  revokeGrant,
  setAgentAppAccess,
  setInstallAgentAccess,
  uninstallMarketplaceOAuthClient,
} from "../../services/oauthService";
import { addMember, createServer } from "../../services/serverService";
import { fixturePasswordHash } from "../../test/integration/credentials";
import { dbTest as test } from "../../test/integration/dbTest";
import { appAccessNoticeDeliveryVerdicts, APP_ACCESS_NOTICE_DROPPED_EVENT, noticeAgentAppAccessChanges } from "./notices";
import { appAccessNoticesApp } from "./register";

vi.mock("../../platform/tracing", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/tracing")>(),
  recordAppEvent: vi.fn(),
}));

const SCOPES = ["openid", "profile", "agent:notification:write"];

beforeEach(() => {
  __resetInboxItemsLaunchWarningsForTests();
  vi.stubEnv(INBOX_ITEMS_LAUNCH_AT_ENV, "2026-01-01T00:00:00.000Z");
  vi.mocked(recordAppEvent).mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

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
  return user!;
}

/**
 * A published App ("Vault <suffix>") installed on a server with an owner, an
 * admin and a member who created an agent; the owner created two more.
 * `notices` / `items`: the two flags (on unless false). Every agent's CLI
 * lists app inbox items unless `cli` is false.
 */
async function seedWorld(options: { agentAccess?: "all" | "selected"; notices?: boolean; items?: boolean; cli?: boolean } = {}) {
  const db = getDb();
  if (options.items !== false) await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  if (options.notices !== false) await createFeatureFlag({ key: APP_ACCESS_NOTICES_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("aan-owner");
  const admin = await seedUser("aan-admin");
  const creator = await seedUser("aan-creator");
  const publisher = await createServer("AAN Publisher", `aan-pub-${suffix}`, owner.id);
  const server = await createServer("AAN Installer", `aan-inst-${suffix}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, creator.id, "member");
  const { client } = await createOAuthClient({
    serverId: publisher.id,
    createdByUserId: owner.id,
    appType: "third_party_global",
    clientId: `vault-${suffix}`,
    name: `Vault ${suffix}`,
    allowedScopes: SCOPES,
  });
  await db.update(oauthClients).set({ enabled: true, publishStatus: "published", humanMarketplaceVisible: true }).where(eq(oauthClients.id, client.id));
  const [install] = await db.insert(oauthClientInstalls).values({
    serverId: server.id,
    clientId: client.id,
    installedByUserId: owner.id,
    approvedGroups: [],
    grantRevision: 0,
    approvedScopes: SCOPES,
    agentAccess: options.agentAccess ?? "all",
  }).returning();
  const creatorAgent = await createAgent(server.id, `aan-creator-${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: creator.id });
  const ownerAgent = await createAgent(server.id, `aan-owner-${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: owner.id });
  const otherAgent = await createAgent(server.id, `aan-other-${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: owner.id });
  for (const agent of [creatorAgent, ownerAgent, otherAgent]) await recordAgentCliInboxItems(agent.id, null, options.cli !== false);
  return { owner, admin, creator, server, client, install: install!, creatorAgent, ownerAgent, otherAgent, suffix };
}
type World = Awaited<ReturnType<typeof seedWorld>>;

/** A pending access request of the agent's own. */
async function pendingRequest(w: World, agentId: string) {
  const [request] = await getDb().insert(oauthAccessRequests).values({
    serverId: w.server.id, principalType: "agent", agentId, clientId: w.client.id, scopes: ["agent:notification:write"], status: "pending",
  }).returning();
  return request!;
}

/** The agent's App access notices, oldest first. */
async function notices(agentId: string) {
  return getDb().select().from(thirdPartyAgentEvents)
    .where(and(eq(thirdPartyAgentEvents.agentId, agentId), eq(thirdPartyAgentEvents.systemApp, APP_ACCESS_NOTICES_SYSTEM_APP)))
    .orderBy(asc(thirdPartyAgentEvents.createdAt), asc(thirdPartyAgentEvents.id));
}
const unread = async (agentId: string) => (await notices(agentId)).filter((row) => row.status === "queued");

/** The agent's App access rows as `raft inbox check` lists them (the delivery guard decides). */
async function listed(w: World, agentId: string) {
  const listing = await listAgentAppItems({ serverId: w.server.id, agentId, launch: inboxItemsLaunch()! });
  return listing.rows.filter((row) => row.app?.key === APP_ACCESS_NOTICES_SYSTEM_APP);
}
const switchOn = (w: World, agentId: string) =>
  setAgentAppAccess({ serverId: w.server.id, agentId, clientId: w.client.id, enabled: true, actorUserId: w.owner.id, actingAs: "admin" });

const minute = (at: Date) => `${at.toISOString().slice(0, 16).replace("T", " ")}Z`;
const switchOff = (w: World, agentId: string, by: { id: string }, actingAs: "admin" | "creator") =>
  setAgentAppAccess({ serverId: w.server.id, agentId, clientId: w.client.id, enabled: false, actorUserId: by.id, actingAs });

test("approved by the agent's own owner: one inbox-only notice, listed, never handed over as a wake", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld({ agentAccess: "selected" });
  const request = await pendingRequest(w, w.creatorAgent.id);
  const result = await approveAccessRequest({ serverId: w.server.id, requestId: request.id, resolvedByUserId: w.creator.id, remember: true, actingAs: "creator" });
  assert.equal(result.request.status, "approved");

  const [event, ...rest] = await notices(w.creatorAgent.id);
  assert.equal(rest.length, 0);
  assert.equal(event!.objectRef, `app/${w.client.clientId}`);
  assert.equal(event!.serverId, w.server.id);
  assert.equal(event!.kind, "notification");
  assert.equal(event!.summary, `Vault ${w.suffix} on /${w.server.slug}: your access request was approved by your owner at ${minute(result.request.resolvedAt!)}. You can use it now; check with: raft integration list`);
  // Inbox only: its wake is spent at once, so no push and no re-delivery takes it.
  assert.equal(event!.delivery, "inbox");
  assert.ok(event!.wakeCoalescedAt);
  assert.equal(event!.status, "queued");
  assert.deepEqual(await listPendingThirdPartyAgentEventMessages({ agentId: w.creatorAgent.id }), []);

  const { app, kind, ...notice } = event!.payload.app_event as AppAccessAgentAppEvent;
  assert.deepEqual([app, kind], ["app-access-notices", "app_access"]);
  assert.deepEqual(appAccessAgentNoticeSchema.parse(notice), {
    change: "request_approved",
    integration: { id: w.client.id, key: w.client.clientId, name: `Vault ${w.suffix}` },
    server: { slug: w.server.slug },
    by: "your_owner",
    at: result.request.resolvedAt!.toISOString(),
  });
  // No person's id anywhere in what the agent gets.
  for (const person of [w.owner, w.admin, w.creator]) assert.equal(JSON.stringify(event!.payload).includes(person.id), false);

  // Listed in the agent's inbox as its own item.
  const listing = await listAgentAppItems({ serverId: w.server.id, agentId: w.creatorAgent.id, launch: inboxItemsLaunch()! });
  const rows = listing.rows.filter((row) => row.app?.key === APP_ACCESS_NOTICES_SYSTEM_APP);
  assert.equal(rows.length, 1);

  // Approving again (no longer pending) tells nothing.
  await approveAccessRequest({ serverId: w.server.id, requestId: request.id, resolvedByUserId: w.creator.id, remember: true, actingAs: "creator" });
  assert.equal((await notices(w.creatorAgent.id)).length, 1);
});

test("denied by someone else, with no access: an owner/admin; listed only while it still has none", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld({ agentAccess: "selected" });
  const request = await pendingRequest(w, w.creatorAgent.id);
  const denied = await denyAccessRequest({ serverId: w.server.id, requestId: request.id, resolvedByUserId: w.admin.id });
  const [event, ...rest] = await notices(w.creatorAgent.id);
  assert.equal(rest.length, 0);
  assert.equal(event!.summary, `Vault ${w.suffix} on /${w.server.slug}: your access request was denied by an owner/admin at ${minute(denied!.resolvedAt!)}. You have no access to it. If you still need it, ask your owner or an admin in a message, saying what you need it for.`);
  assert.equal((event!.payload.app_event as AppAccessAgentAppEvent).by, "owner_or_admin");
  // Denying it again tells nothing.
  await denyAccessRequest({ serverId: w.server.id, requestId: request.id, resolvedByUserId: w.admin.id });
  assert.equal((await notices(w.creatorAgent.id)).length, 1);
  assert.equal((await listed(w, w.creatorAgent.id)).length, 1);
  // Turned on since: "you have no access" no longer holds, so it is no longer listed.
  await switchOn(w, w.creatorAgent.id);
  assert.equal((await listed(w, w.creatorAgent.id)).length, 0);
});

test("a request for more denied while the agent keeps its access: the scopes it asked for, listed only while that access remains", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld();
  // On (open to all) with a grant for the login scopes; the request asks for one more.
  await getDb().insert(oauthGrants).values({ serverId: w.server.id, agentId: w.creatorAgent.id, clientId: w.client.id, scopes: ["openid", "profile"], grantedByUserId: w.owner.id, grantSource: "person" });
  const [request] = await getDb().insert(oauthAccessRequests).values({
    serverId: w.server.id, principalType: "agent", agentId: w.creatorAgent.id, clientId: w.client.id, scopes: ["openid", "agent:notification:write"], status: "pending",
  }).returning();
  const denied = await denyAccessRequest({ serverId: w.server.id, requestId: request!.id, resolvedByUserId: w.admin.id });
  const [event, ...rest] = await notices(w.creatorAgent.id);
  assert.equal(rest.length, 0);
  assert.equal(event!.summary, `Vault ${w.suffix} on /${w.server.slug}: your request for the agent:notification:write scope was denied by an owner/admin at ${minute(denied!.resolvedAt!)}. The access you already had is unchanged. If you still need more, ask your owner or an admin in a message, saying what you need it for.`);
  const appEvent = event!.payload.app_event as AppAccessAgentAppEvent;
  assert.deepEqual([appEvent.change, appEvent.scopes], ["more_access_denied", ["agent:notification:write"]]);
  assert.equal((await listed(w, w.creatorAgent.id)).length, 1);
  // Its access ends: "unchanged" no longer holds.
  await switchOff(w, w.creatorAgent.id, w.admin, "admin");
  const after = await notices(w.creatorAgent.id);
  assert.equal(after[0]!.status, "expired", "taken back by the turn-off's notice");
  await getDb().update(thirdPartyAgentEvents).set({ status: "queued" }).where(eq(thirdPartyAgentEvents.id, event!.id));
  assert.equal((await appAccessNoticeDeliveryVerdicts([event!])).get(event!.id), false);
});

test("stale notices are no longer listed: off then on, approved then uninstalled", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld({ agentAccess: "selected" });
  // Approved, then the App uninstalled: "you can use it now" no longer holds.
  const request = await pendingRequest(w, w.creatorAgent.id);
  await approveAccessRequest({ serverId: w.server.id, requestId: request.id, resolvedByUserId: w.admin.id, remember: true, actingAs: "admin" });
  assert.equal((await listed(w, w.creatorAgent.id)).length, 1);
  // Turned off, then on again (no notice for on): the off notice no longer holds.
  await switchOn(w, w.otherAgent.id);
  await switchOff(w, w.otherAgent.id, w.admin, "admin");
  assert.equal((await listed(w, w.otherAgent.id)).length, 1);
  await switchOn(w, w.otherAgent.id);
  assert.equal((await unread(w.otherAgent.id)).length, 1, "still unread: only the guard hides it");
  assert.equal((await listed(w, w.otherAgent.id)).length, 0);

  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: w.server.id, clientId: w.client.id, revokedByUserId: w.owner.id }));
  const [approved] = await notices(w.creatorAgent.id);
  assert.equal((await appAccessNoticeDeliveryVerdicts([approved!])).get(approved!.id), false);
});

test("turned off by the switch: once per real change, the latest standing; the requests it denied fold into it", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld();
  await pendingRequest(w, w.creatorAgent.id);
  await switchOff(w, w.creatorAgent.id, w.admin, "admin");
  const [first, ...rest] = await notices(w.creatorAgent.id);
  assert.equal(rest.length, 0, "one notice: the turn-off, not the request it denied");
  assert.match(first!.summary, new RegExp(`^Vault ${w.suffix} on /${w.server.slug}: an owner/admin turned off your access at .+\\. Calls to it now fail\\. If you still need it, ask your owner or an admin in a message, saying what you need it for\\.$`));
  assert.equal((first!.payload.app_event as AppAccessAgentAppEvent).change, "turned_off");

  // Already off: nothing.
  await switchOff(w, w.creatorAgent.id, w.admin, "admin");
  assert.equal((await notices(w.creatorAgent.id)).length, 1);

  // On (no notice), then off again by the agent's own owner: only the latest stands.
  await setAgentAppAccess({ serverId: w.server.id, agentId: w.creatorAgent.id, clientId: w.client.id, enabled: true, actorUserId: w.owner.id, actingAs: "admin" });
  assert.equal((await notices(w.creatorAgent.id)).length, 1);
  await switchOff(w, w.creatorAgent.id, w.creator, "creator");
  const all = await notices(w.creatorAgent.id);
  assert.equal(all.length, 2);
  assert.equal(all[0]!.status, "expired", "the earlier unread notice was taken back");
  const latest = await unread(w.creatorAgent.id);
  assert.equal(latest.length, 1);
  assert.match(latest[0]!.summary, /: your owner turned off your access at /);
});

test("a revoke that turns the agent off, then the range narrowed: one notice for the agent", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld();
  // A grant of its own, so the revoke is what turns it off.
  await setAgentAppAccess({ serverId: w.server.id, agentId: w.otherAgent.id, clientId: w.client.id, enabled: true, actorUserId: w.owner.id, actingAs: "admin" });
  const [grant] = await getDb().select().from(oauthGrants).where(and(eq(oauthGrants.agentId, w.otherAgent.id), eq(oauthGrants.clientId, w.client.id)));
  await revokeGrant({ serverId: w.server.id, grantId: grant!.id, revokedByUserId: w.owner.id, actingAs: "admin" });
  assert.equal((await unread(w.otherAgent.id)).length, 1);
  assert.match((await unread(w.otherAgent.id))[0]!.summary, /: your owner turned off your access at /);

  const preview = (await previewInstallAgentAccess({ serverId: w.server.id, installId: w.install.id, mode: "selected" }))!;
  assert.equal(preview.turningOff.includes(w.otherAgent.id), false, "already off");
  await setInstallAgentAccess({ serverId: w.server.id, installId: w.install.id, mode: "selected", expected: preview, actorUserId: w.owner.id });
  assert.equal((await notices(w.otherAgent.id)).length, 1);
});

test("the range narrowed to selected: one notice per agent it turned off, none for one that stays on", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld();
  await setAgentAppAccess({ serverId: w.server.id, agentId: w.ownerAgent.id, clientId: w.client.id, enabled: true, actorUserId: w.owner.id, actingAs: "admin" });
  const preview = (await previewInstallAgentAccess({ serverId: w.server.id, installId: w.install.id, mode: "selected" }))!;
  assert.deepEqual([...preview.turningOff].sort(), [w.creatorAgent.id, w.otherAgent.id].sort());
  await setInstallAgentAccess({ serverId: w.server.id, installId: w.install.id, mode: "selected", expected: preview, actorUserId: w.owner.id });
  assert.equal((await notices(w.ownerAgent.id)).length, 0);
  const [toCreatorAgent, ...moreC] = await notices(w.creatorAgent.id);
  const [toOtherAgent, ...moreO] = await notices(w.otherAgent.id);
  assert.equal(moreC.length + moreO.length, 0);
  // The owner made the change: the owner's own agent hears "your owner", the member's agent "an owner/admin".
  assert.match(toOtherAgent!.summary, /: your owner turned off your access at /);
  assert.match(toCreatorAgent!.summary, /: an owner\/admin turned off your access at /);
});

test("never a personal assistant, an App's bot or a deleted agent: the switch, the range, and the app's own queue path", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld();
  const assistant = await createAgent(w.server.id, `aan-pa-${w.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: w.creator.id });
  await getDb().update(agents).set({ assistantOwnerUserId: w.creator.id }).where(eq(agents.id, assistant.id));
  await getDb().update(agents).set({ managedByAppInstallId: w.install.id }).where(eq(agents.id, w.otherAgent.id));
  await getDb().update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, w.ownerAgent.id));
  const excluded = [assistant.id, w.otherAgent.id, w.ownerAgent.id];
  for (const agentId of excluded) await recordAgentCliInboxItems(agentId, null, true);

  // The per-agent switch off (a deleted agent is refused outright).
  for (const agentId of excluded) await switchOff(w, agentId, w.admin, "admin").catch(() => undefined);
  // The range narrowed to selected: the one ordinary agent hears it, nobody else.
  const preview = (await previewInstallAgentAccess({ serverId: w.server.id, installId: w.install.id, mode: "selected" }))!;
  await setInstallAgentAccess({ serverId: w.server.id, installId: w.install.id, mode: "selected", expected: preview, actorUserId: w.owner.id });
  assert.equal((await notices(w.creatorAgent.id)).length, 1);
  for (const agentId of excluded) assert.equal((await notices(agentId)).length, 0, agentId);

  // The app's own queue path, handed these agents directly: it skips each.
  const change = (agentId: string, kind: AppAgentAccessChange["change"]): AppAgentAccessChange => ({
    change: kind, agentId, serverId: asServerId(w.server.id), serverSlug: w.server.slug,
    integration: { id: w.client.id, key: w.client.clientId, name: w.client.name }, byAgentOwner: false, accessOn: false, at: new Date(),
  });
  await getDb().transaction((tx) => noticeAgentAppAccessChanges(
    excluded.flatMap((agentId) => [change(agentId, "turned_off"), change(agentId, "request_denied")]),
    { executor: tx, noticeOutbox: appNoticeOutbox(appAccessNoticesApp, undefined) },
  ));
  for (const agentId of excluded) assert.equal((await notices(agentId)).length, 0, agentId);
});

test("queued, then the agent deleted: the delivery guard stops it, and it is not listed", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld();
  await switchOff(w, w.creatorAgent.id, w.admin, "admin");
  const [event] = await notices(w.creatorAgent.id);
  assert.equal((await listed(w, w.creatorAgent.id)).length, 1);
  await getDb().update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, w.creatorAgent.id));
  assert.equal((await appAccessNoticeDeliveryVerdicts([event!])).get(event!.id), false);
  assert.equal((await listed(w, w.creatorAgent.id)).length, 0);
});

test("SQL that fails inside an app's hook is rolled back alone: the access change commits", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld();
  const failing: FirstPartyApp = {
    ...appAccessNoticesApp,
    agentAppAccess: { changed: async (_changes, { executor }) => { await executor.execute(sql`select * from no_such_table_for_this_test`); } },
  };
  const restore = __setAgentAppAccessAppsForTests([failing, appAccessNoticesApp]);
  const logged: unknown[][] = [];
  const errors = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args); });
  try {
    const result = await switchOff(w, w.creatorAgent.id, w.admin, "admin");
    assert.equal(result.changed, true);
  } finally {
    errors.mockRestore();
    restore();
  }
  assert.ok(logged.some((args) => JSON.stringify(args).includes("agent_app_access.app_step_failed")), JSON.stringify(logged));
  // Committed: the agent is off with its block, and the app after the failing one still wrote its notice.
  const blocks = await getDb().select().from(oauthAgentAutoGrantBlocks).where(and(eq(oauthAgentAutoGrantBlocks.agentId, w.creatorAgent.id), eq(oauthAgentAutoGrantBlocks.clientId, w.client.id)));
  assert.equal(blocks.length, 1);
  assert.equal((await notices(w.creatorAgent.id)).length, 1);
});

test("no notice: an uninstall, a personal assistant, an App's bot, or the flag off", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld();
  // A personal assistant and an App's bot: their requests denied tell them nothing.
  await getDb().update(agents).set({ assistantOwnerUserId: w.creator.id }).where(eq(agents.id, w.creatorAgent.id));
  await getDb().update(agents).set({ managedByAppInstallId: w.install.id }).where(eq(agents.id, w.otherAgent.id));
  for (const agentId of [w.creatorAgent.id, w.otherAgent.id]) {
    const request = await pendingRequest(w, agentId);
    await denyAccessRequest({ serverId: w.server.id, requestId: request.id, resolvedByUserId: w.owner.id });
    assert.equal((await notices(agentId)).length, 0);
  }
  // An uninstall turns every agent off, and tells none of them.
  await pendingRequest(w, w.ownerAgent.id);
  assert.ok(await uninstallMarketplaceOAuthClient({ serverId: w.server.id, clientId: w.client.id, revokedByUserId: w.owner.id }));
  assert.equal((await notices(w.ownerAgent.id)).length, 0);
});

test("no notice with the flag off", async ({ db }) => {
  void db; // the fixture opens the database
  const off = await seedWorld({ notices: false });
  await switchOff(off, off.creatorAgent.id, off.admin, "admin");
  const request = await pendingRequest(off, off.ownerAgent.id);
  await denyAccessRequest({ serverId: off.server.id, requestId: request.id, resolvedByUserId: off.owner.id });
  assert.equal((await notices(off.creatorAgent.id)).length + (await notices(off.ownerAgent.id)).length, 0);
});

test("dropped, never a wake, where the agent's server has no inbox items", async ({ db }) => {
  void db; // the fixture opens the database
  const noInbox = await seedWorld({ items: false });
  await switchOff(noInbox, noInbox.creatorAgent.id, noInbox.admin, "admin");
  assert.equal((await notices(noInbox.creatorAgent.id)).length, 0);
  assert.deepEqual(vi.mocked(recordAppEvent).mock.calls, [[APP_ACCESS_NOTICE_DROPPED_EVENT, { reason: "no_inbox", change: "turned_off" }]]);
});

test("dropped, never a wake, for an agent whose CLI can't list app items", async ({ db }) => {
  void db; // the fixture opens the database
  const oldCli = await seedWorld({ cli: false });
  const request = await pendingRequest(oldCli, oldCli.creatorAgent.id);
  await denyAccessRequest({ serverId: oldCli.server.id, requestId: request.id, resolvedByUserId: oldCli.creator.id });
  assert.equal((await notices(oldCli.creatorAgent.id)).length, 0);
  assert.deepEqual(vi.mocked(recordAppEvent).mock.calls, [[APP_ACCESS_NOTICE_DROPPED_EVENT, { reason: "cli_too_old", change: "request_denied" }]]);
});

test("the delivery guard: only an ordinary, live agent of a server with the flag on", async ({ db }) => {
  void db; // the fixture opens the database
  const w = await seedWorld();
  await switchOff(w, w.creatorAgent.id, w.admin, "admin");
  await switchOff(w, w.otherAgent.id, w.admin, "admin");
  const events = [...await notices(w.creatorAgent.id), ...await notices(w.otherAgent.id)];
  assert.deepEqual([...(await appAccessNoticeDeliveryVerdicts(events)).values()], [true, true]);
  await getDb().update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, w.otherAgent.id));
  await getDb().update(agents).set({ assistantOwnerUserId: w.creator.id }).where(eq(agents.id, w.creatorAgent.id));
  assert.deepEqual([...(await appAccessNoticeDeliveryVerdicts(events)).values()], [false, false]);
});
