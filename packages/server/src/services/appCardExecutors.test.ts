import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import type { Database } from "../db/index";
import { migratePglite } from "../db/pgliteMigrations";
import * as schema from "../db/schema";
import { appCardExecutors, channels, oauthAppPermissionRevisions, oauthClientInstalls, oauthClients, serverMembers, servers, users } from "../db/schema";
import { endAppCardExecutorsForPerson, endAppCardExecutorsOfInstallation, recordAppCardExecute, type DoneAppCardOperation } from "./appCardExecutors";
import { drainAppNotificationDeliveries, emitAppFacingMemberEvents, type AppFacingMemberEventType } from "./appNotificationDeliveryService";
import { __setAppMemberRefKeyForTests, deriveAppMemberRef } from "./appOutboundProjectionService";
import { __resetOAuthServiceDbForTests, __setOAuthServiceDbForTests } from "./oauthService";
import { __setAppWebhookEncryptionKeyForTests, configureAppWebhook } from "./appWebhookConfigService";

// #proj-apps:#130: a person an App knows through a successful card execute
// on an installation is named by `sub` in their membership events delivered
// to that installation, as a Server-bound sign-in is; the record ends when
// they leave (the removal itself still names them), when the person ends it
// from their App logins, on suspension (the suspending code path) and with
// the installation (cascade). The real execute path and the role read:
// routes/appCardExecutors.api.test.ts.

const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const SERVER_ID = "22222222-2222-4222-8222-222222222222";
const CLIENT_ID = "33333333-3333-4333-8333-333333333333";
const CLIENT_KEY = "card-executor-test-app";
const REVISION_ID = "44444444-4444-4444-8444-444444444444";
const INSTALLATION_ID = "55555555-5555-4555-8555-555555555555";
const OTHER_SERVER_ID = "66666666-6666-4666-8666-666666666666";
const OTHER_INSTALLATION_ID = "77777777-7777-4777-8777-777777777777";
const KNOWN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const STRANGER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MEMBER_EVENT_TYPES = ["server.member_added", "server.member_removed", "server.member_role_changed"];

async function createTestDb() {
  const client = new PGlite();
  await migratePglite(client);
  const db = drizzle(client, { schema }) as unknown as Database;
  await db.insert(users).values([OWNER_ID, KNOWN_ID, STRANGER_ID].map((id, index) => ({
    id, email: `card-executor-${index}@example.com`, name: `card-executor-${index}`, passwordHash: "test",
  })));
  await db.insert(servers).values([
    { id: SERVER_ID, name: "Card executors", slug: "card-executors", ownerId: OWNER_ID },
    { id: OTHER_SERVER_ID, name: "Other", slug: "card-executors-other", ownerId: OWNER_ID },
  ]);
  await db.insert(serverMembers).values([
    { serverId: SERVER_ID, userId: KNOWN_ID, role: "member" },
    { serverId: SERVER_ID, userId: STRANGER_ID, role: "member" },
    { serverId: OTHER_SERVER_ID, userId: KNOWN_ID, role: "member" },
  ]);
  await db.insert(oauthClients).values({
    id: CLIENT_ID, serverId: SERVER_ID, clientId: CLIENT_KEY, clientSecretHash: "test", appType: "third_party_global", name: "Card executor App",
    publishStatus: "published", createdByUserId: OWNER_ID, outboundRequestRevision: 1,
    outboundCurrentGroups: ["server"], outboundCurrentEvents: MEMBER_EVENT_TYPES,
  });
  await db.insert(oauthAppPermissionRevisions).values({
    id: REVISION_ID, clientId: CLIENT_ID, revision: 1, requestedGroups: ["server"], requestedEvents: MEMBER_EVENT_TYPES, state: "active", createdByType: "human", createdById: OWNER_ID,
  });
  await db.update(oauthClients).set({ outboundCurrentRevisionId: REVISION_ID }).where(eq(oauthClients.id, CLIENT_ID));
  await db.insert(oauthClientInstalls).values([
    { id: INSTALLATION_ID, serverId: SERVER_ID },
    { id: OTHER_INSTALLATION_ID, serverId: OTHER_SERVER_ID },
  ].map((install) => ({
    ...install, clientId: CLIENT_ID, installedByUserId: OWNER_ID, approvedRequestRevisionId: REVISION_ID,
    approvedGroups: ["server"], subscribedEvents: MEMBER_EVENT_TYPES, grantRevision: 1, subscriptionRevision: 1,
  })));
  return { client, db };
}

/** A fresh database with the App's webhook configured; `run` gets it, and everything is reset after. */
async function withDb(run: (db: Database) => Promise<void>) {
  const { client, db } = await createTestDb();
  __setAppWebhookEncryptionKeyForTests(Buffer.alloc(32, 9));
  __setAppMemberRefKeyForTests(Buffer.alloc(32, 7));
  __setOAuthServiceDbForTests(() => db);
  try {
    await configureAppWebhook({ clientId: CLIENT_ID, actorUserId: OWNER_ID, endpointUrl: "https://hooks.example.com/raft" }, db);
    await run(db);
  } finally {
    __resetOAuthServiceDbForTests();
    __setAppWebhookEncryptionKeyForTests(null);
    __setAppMemberRefKeyForTests(null);
    await client.close();
  }
}

/** The operation an App answered `done` to, pressed by `viewerId`, on `installationId`'s Server. */
const done = (viewerId: string, overrides: Partial<DoneAppCardOperation> = {}): DoneAppCardOperation => ({
  viewerId, serverId: SERVER_ID, providerKind: "app", providerKey: CLIENT_KEY, installationKey: INSTALLATION_ID, ...overrides,
});

const emit = (db: Database, eventType: AppFacingMemberEventType, principalId: string, role: string, previousRole?: string) =>
  emitAppFacingMemberEvents({
    serverId: SERVER_ID, eventType, members: [{ principalType: "human", principalId, role }],
    provenance: { source: "server_service", actor_type: "human", ...(previousRole ? { previous_role: previousRole } : {}) },
  }, db);

type Delivered = { installation_id: string; event: { type: string; subject: Record<string, unknown> } };
/** Everything queued, delivered now: [event type, member_ref, sub or null] per delivery to INSTALLATION_ID, in order. */
async function drain(db: Database): Promise<Array<[string, string, unknown]>> {
  const posts: Delivered[] = [];
  await drainAppNotificationDeliveries({ executor: db, post: async ({ body }) => { posts.push(JSON.parse(body) as Delivered); return { status: 204 }; } });
  return posts.filter((post) => post.installation_id === INSTALLATION_ID)
    .map((post) => [post.event.type, post.event.subject.member_ref as string, post.event.subject.sub ?? null]);
}
const ref = (principalId: string) => deriveAppMemberRef({ clientId: CLIENT_ID, installationId: INSTALLATION_ID, principalId }).member_ref;
const rowsOf = (db: Database, userId: string) => db.select().from(appCardExecutors).where(eq(appCardExecutors.userId, userId));

test("a person known through a successful card execute is named by sub in their membership events on that installation; anyone else is not", async () => {
  await withDb(async (db) => {
    await emit(db, "server.member_role_changed", KNOWN_ID, "admin", "member");
    assert.deepEqual(await drain(db), [["server.member_role_changed", ref(KNOWN_ID), null]], "before the execute: no sub");

    await recordAppCardExecute(db, done(KNOWN_ID));
    await emit(db, "server.member_role_changed", KNOWN_ID, "member", "admin");
    await emit(db, "server.member_role_changed", STRANGER_ID, "admin", "member");
    assert.deepEqual(await drain(db), [
      ["server.member_role_changed", ref(KNOWN_ID), KNOWN_ID],
      ["server.member_role_changed", ref(STRANGER_ID), null],
    ]);
  });
});

test("the leave ends it: the removal, and an event queued before it, still name them; after a rejoin nothing does until a new successful execute", async () => {
  await withDb(async (db) => {
    await recordAppCardExecute(db, done(KNOWN_ID));
    await emit(db, "server.member_role_changed", KNOWN_ID, "admin", "member");
    await db.delete(serverMembers).where(and(eq(serverMembers.serverId, SERVER_ID), eq(serverMembers.userId, KNOWN_ID)));
    await emit(db, "server.member_removed", KNOWN_ID, "admin");
    const [ended] = await rowsOf(db, KNOWN_ID).then((rows) => rows.filter((row) => row.installationId === INSTALLATION_ID));
    assert.ok(ended?.endedAt, "ended by the removal");
    assert.deepEqual(await drain(db), [
      ["server.member_role_changed", ref(KNOWN_ID), KNOWN_ID],
      ["server.member_removed", ref(KNOWN_ID), KNOWN_ID],
    ], "delivered after the end, both created before it: both name them");
    const [elsewhere] = (await rowsOf(db, KNOWN_ID)).filter((row) => row.installationId === OTHER_INSTALLATION_ID);
    assert.equal(elsewhere, undefined, "nothing was recorded on the other Server");

    await db.insert(serverMembers).values({ serverId: SERVER_ID, userId: KNOWN_ID, role: "member" });
    await emit(db, "server.member_added", KNOWN_ID, "member");
    assert.deepEqual(await drain(db), [["server.member_added", ref(KNOWN_ID), null]], "rejoined: not named");

    await recordAppCardExecute(db, done(KNOWN_ID));
    const [again] = await rowsOf(db, KNOWN_ID);
    assert.equal(again?.endedAt, null);
    await emit(db, "server.member_role_changed", KNOWN_ID, "admin", "member");
    assert.deepEqual(await drain(db), [["server.member_role_changed", ref(KNOWN_ID), KNOWN_ID]], "a new execute: named again");
  });
});

test("only an App's operation on its own active installation, for a current non-guest member, is recorded", async () => {
  await withDb(async (db) => {
    const misses: Array<[string, DoneAppCardOperation, (() => Promise<unknown>)?, (() => Promise<unknown>)?]> = [
      ["a native provider", done(KNOWN_ID, { providerKind: "native" })],
      ["another App's key", done(KNOWN_ID, { providerKey: "someone-else" })],
      ["the installation of another Server", done(KNOWN_ID, { installationKey: OTHER_INSTALLATION_ID })],
      ["not an installation id", done(KNOWN_ID, { installationKey: "native:x" })],
      ["not a member", done(OWNER_ID)],
      ["a suspended installation", done(KNOWN_ID),
        () => db.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.id, INSTALLATION_ID)),
        () => db.update(oauthClientInstalls).set({ status: "active" }).where(eq(oauthClientInstalls.id, INSTALLATION_ID))],
      ["a disabled App", done(KNOWN_ID),
        () => db.update(oauthClients).set({ enabled: false }).where(eq(oauthClients.id, CLIENT_ID)),
        () => db.update(oauthClients).set({ enabled: true }).where(eq(oauthClients.id, CLIENT_ID))],
      ["a guest (guests do not use Apps)", done(KNOWN_ID),
        // Every guest is bound to its one channel (server_members_guest_has_channel).
        async () => {
          const [home] = await db.insert(channels).values({ serverId: SERVER_ID, name: "guest-home", type: "private" }).returning({ id: channels.id });
          await db.update(serverMembers).set({ role: "guest", guestChannelId: home!.id }).where(and(eq(serverMembers.serverId, SERVER_ID), eq(serverMembers.userId, KNOWN_ID)));
        },
        () => db.update(serverMembers).set({ role: "member", guestChannelId: null }).where(and(eq(serverMembers.serverId, SERVER_ID), eq(serverMembers.userId, KNOWN_ID)))],
      ["a retired account", done(KNOWN_ID),
        () => db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, KNOWN_ID)),
        () => db.update(users).set({ retiredAt: null }).where(eq(users.id, KNOWN_ID))],
    ];
    for (const [label, op, before, after] of misses) {
      await before?.();
      await recordAppCardExecute(db, op);
      await after?.();
      assert.deepEqual(await db.select().from(appCardExecutors), [], label);
    }
    await recordAppCardExecute(db, done(KNOWN_ID));
    assert.equal((await db.select().from(appCardExecutors)).length, 1, "control: recorded");
  });
});

test("suspending the installation ends it there only, ending it from App logins ends it for that App everywhere, uninstalling deletes it with the installation", async () => {
  await withDb(async (db) => {
    const both = async () => {
      await recordAppCardExecute(db, done(KNOWN_ID));
      await recordAppCardExecute(db, done(KNOWN_ID, { serverId: OTHER_SERVER_ID, installationKey: OTHER_INSTALLATION_ID }));
      assert.equal((await live(db)).length, 2);
    };
    const live = async (database: Database) => (await rowsOf(database, KNOWN_ID)).filter((row) => row.endedAt === null).map((row) => row.installationId).sort();

    // The suspending code path (slackBridgeProvisioningControlPlane's disconnect is the one that exists).
    await both();
    await db.transaction(async (tx) => {
      await tx.update(oauthClientInstalls).set({ status: "suspended" }).where(eq(oauthClientInstalls.id, INSTALLATION_ID));
      await endAppCardExecutorsOfInstallation(tx, { clientId: CLIENT_ID, serverId: SERVER_ID });
    });
    assert.deepEqual(await live(db), [OTHER_INSTALLATION_ID], "suspend: that installation's rows only");
    await db.update(oauthClientInstalls).set({ status: "active" }).where(eq(oauthClientInstalls.id, INSTALLATION_ID));
    assert.deepEqual(await live(db), [OTHER_INSTALLATION_ID], "resume: not back");
    await emit(db, "server.member_role_changed", KNOWN_ID, "admin", "member");
    assert.deepEqual(await drain(db), [["server.member_role_changed", ref(KNOWN_ID), null]]);

    // The person ends it from their App logins: every Server, as a leave ends it.
    await both();
    await emit(db, "server.member_role_changed", KNOWN_ID, "member", "admin");
    assert.equal(await endAppCardExecutorsForPerson(db, { clientId: CLIENT_ID, userId: KNOWN_ID }), 2);
    assert.deepEqual(await live(db), []);
    await emit(db, "server.member_role_changed", KNOWN_ID, "admin", "member");
    assert.deepEqual(await drain(db), [
      ["server.member_role_changed", ref(KNOWN_ID), KNOWN_ID],
      ["server.member_role_changed", ref(KNOWN_ID), null],
    ], "an event created before it ended still names them; one after does not");
    assert.equal(await endAppCardExecutorsForPerson(db, { clientId: CLIENT_ID, userId: KNOWN_ID }), 0, "nothing left to end");
    // A later removal still names them (Tenny): the App must learn to end access it may still hold, as after a revoked sign-in.
    await db.delete(serverMembers).where(and(eq(serverMembers.serverId, SERVER_ID), eq(serverMembers.userId, KNOWN_ID)));
    await emit(db, "server.member_removed", KNOWN_ID, "member");
    assert.deepEqual(await drain(db), [["server.member_removed", ref(KNOWN_ID), KNOWN_ID]], "ended by the person: the removal still names them");
    await db.insert(serverMembers).values({ serverId: SERVER_ID, userId: KNOWN_ID, role: "member" });
    await emit(db, "server.member_added", KNOWN_ID, "member");
    await emit(db, "server.member_removed", KNOWN_ID, "member");
    assert.deepEqual(await drain(db), [
      ["server.member_added", ref(KNOWN_ID), null],
      ["server.member_removed", ref(KNOWN_ID), KNOWN_ID],
    ], "rejoined without a new execute: the join is not named, a removal is");

    await both();
    await db.delete(oauthClientInstalls).where(eq(oauthClientInstalls.id, INSTALLATION_ID));
    assert.deepEqual((await rowsOf(db, KNOWN_ID)).map((row) => row.installationId), [OTHER_INSTALLATION_ID], "uninstall: with the installation");
  });
});
