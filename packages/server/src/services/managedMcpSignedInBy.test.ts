import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  agents,
  featureFlags,
  integrationAuditEvents,
  managedMcpCredentials,
  managedMcpPersonalGrants,
  managedMcpServers,
  notificationOutbox,
  users,
} from "../db/schema";
import { seedBoundGuest } from "../test/guestFixture";
import { MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createAgent } from "./agentService";
import { addMember, createServer, removeMember, removeMemberInTransaction } from "./serverService";
import { decryptManagedMcpSecret } from "./managedMcpCredentialService";
import { admittedMcpConnectionId, createManagedMcpServer, updateManagedMcpServer } from "./managedMcpService";
import {
  __recordConnectionOAuthStatusForTests,
  __setManagedMcpOAuthGatewayForTests,
  disconnectManagedMcpOAuthConnection,
  startManagedMcpOAuthConnection,
} from "./managedMcpOAuthService";
import {
  completeManagedMcpOAuthCallback,
  createManagedMcpHeaderConnection,
  listManagedMcpConnections,
  updateManagedMcpConnection,
} from "./managedMcpConnectionService";
import { getMcpAppView } from "./managedMcpAppService";
import { __setEmailDeliveryObserverForTests, type EmailDelivery } from "./emailService";
import {
  departedSignInNoticeText,
  noticeConnectionsBeforeAccountDeletion,
  noticeConnectionsOfDepartedMember,
  revokePersonalConnectionsOfDepartedMember,
} from "./managedMcpSignedInBy";
import type { ManagedMcpOAuthStorage } from "./managedMcpOAuthProvider";

// Connections signed in with a person's own account: who signed in is recorded on every write of
// the secret, the manager-only view marks one whose signer has left, and leaving tells the
// server's admins (and the person, for OAuth ones). Nothing is revoked on leaving.

const REDIRECT_URL = "https://raft.example.test/api/mcp/oauth/callback";
const ENDPOINT = "https://oauth-app.example.test/mcp";
const catalog = [{ name: "search", inputSchema: { type: "object" as const } }];
const handshakeOk = async () => catalog;
const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;
let emails: EmailDelivery[] = [];

beforeEach(async () => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 29).toString("base64");
  emails = [];
  __setEmailDeliveryObserverForTests((delivery) => emails.push(delivery));
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, provider) => {
      await provider.saveCodeVerifier("fake-verifier");
      provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await provider.state!())}`));
      return "REDIRECT";
    },
    complete: async (_endpoint, provider, code) => {
      await provider.saveTokens({ access_token: `access-for-${code}`, token_type: "Bearer" });
      // The real gateway reads it from a copy of the raw token answer (the SDK strips it from the tokens).
      return { workspaceName: "Acme" };
    },
    listTools: async () => catalog,
  });
});

afterEach(async () => {
  __setManagedMcpOAuthGatewayForTests(null);
  __setEmailDeliveryObserverForTests(null);
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
});

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  return user!;
}

/** A server with an owner, two admins and a member; an OAuth App (Notion) and an API-key App (Docs). */
async function seedServer() {
  const owner = await seedUser("Olive");
  const admin = await seedUser("Ada");
  const otherAdmin = await seedUser("Bea");
  const member = await seedUser("Max");
  const server = await createServer("Acme Server", `signed-in-by-${randomUUID()}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, otherAdmin.id, "admin");
  await addMember(server.id, member.id, "member");
  const oauthApp = await createManagedMcpServer({ serverId: server.id, userId: owner.id, name: "Notion", authMode: "oauth", endpointUrl: ENDPOINT });
  const headerApp = await createManagedMcpServer({
    serverId: server.id, userId: owner.id, name: "Docs", endpointUrl: "https://docs.example.test/mcp",
    authMode: "headers", headers: { "X-Api-Key": "owner-key" },
  });
  await getDb().update(managedMcpServers).set({ requiredHeaderNames: ["X-Api-Key"], toolCatalog: catalog }).where(eq(managedMcpServers.id, headerApp.id));
  return { owner, admin, otherAdmin, member, server, oauthAppId: oauthApp.id, headerAppId: headerApp.id };
}
type Seeded = Awaited<ReturnType<typeof seedServer>>;

const row = async (id: string) => (await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, id)))[0]!;
const defaultOf = async (appId: string) =>
  (await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.mcpServerId, appId)))
    .find((connection) => connection.isServerDefault)!;
const stateOf = (authorizationUrl: string) => new URL(authorizationUrl).searchParams.get("state")!;

/** Signs `userId` in on a Connection of the OAuth App (a new one when `connectionId` is omitted). */
async function signIn(f: Seeded, userId: string, connectionId?: string, name = "Work") {
  const started = await startManagedMcpOAuthConnection({
    serverId: f.server.id, userId, mcpServerId: f.oauthAppId, redirectUrl: REDIRECT_URL,
    connection: connectionId ? { connectionId } : { newConnectionName: name },
  });
  await completeManagedMcpOAuthCallback({ state: stateOf(started.authorizationUrl), authorizationCode: `code-${randomUUID()}` });
  return started.connectionId;
}

async function addKey(f: Seeded, userId: string, name = "Prod key") {
  const created = await createManagedMcpHeaderConnection({
    serverId: f.server.id, userId, mcpServerId: f.headerAppId, name, headers: { "X-Api-Key": `key-${name}` },
  }, { listTools: handshakeOk });
  return created.id;
}

const departedNotices = async (serverId: string) => getDb()
  .select({ receiverId: notificationOutbox.receiverId, category: notificationOutbox.category, eventKey: notificationOutbox.eventKey, payload: notificationOutbox.payload })
  .from(notificationOutbox)
  .where(like(notificationOutbox.eventKey, `mcp_connections_departed:${serverId}:%`));

test("every write of a Connection's secret records who it acts as; renaming does not, and removing the secret clears it", async () => {
  const f = await seedServer();
  // App creation with an API key: whoever saved it. An OAuth App's first Connection is not signed in yet.
  assert.equal((await defaultOf(f.headerAppId)).signedInByUserId, f.owner.id);
  assert.equal((await defaultOf(f.oauthAppId)).signedInByUserId, null);

  // OAuth: a new Connection's sign-in, then someone else signing the same Connection in again.
  const work = await signIn(f, f.admin.id);
  assert.equal((await row(work)).signedInByUserId, f.admin.id);
  await signIn(f, f.otherAdmin.id, work);
  assert.equal((await row(work)).signedInByUserId, f.otherAdmin.id, "a re-sign-in acts as the new person");
  // The App's default, signed in through the original route.
  await signIn(f, f.admin.id, (await defaultOf(f.oauthAppId)).id);
  assert.equal((await defaultOf(f.oauthAppId)).signedInByUserId, f.admin.id);

  // API keys: added, renamed (no change), replaced by someone else.
  const key = await addKey(f, f.admin.id);
  assert.equal((await row(key)).signedInByUserId, f.admin.id);
  await updateManagedMcpConnection({ serverId: f.server.id, userId: f.owner.id, mcpServerId: f.headerAppId, connectionId: key, name: "Renamed" }, { listTools: handshakeOk });
  assert.equal((await row(key)).signedInByUserId, f.admin.id, "a rename is not a new key");
  await updateManagedMcpConnection({
    serverId: f.server.id, userId: f.otherAdmin.id, mcpServerId: f.headerAppId, connectionId: key, headers: { "X-Api-Key": "replaced" },
  }, { listTools: handshakeOk });
  assert.equal((await row(key)).signedInByUserId, f.otherAdmin.id);
  // The original single-credential edit of the App's default key.
  await updateManagedMcpServer({ serverId: f.server.id, userId: f.admin.id, mcpServerId: f.headerAppId, headers: { "X-Api-Key": "edited" } });
  assert.equal((await defaultOf(f.headerAppId)).signedInByUserId, f.admin.id);

  // Signing out deletes the tokens: the Connection acts as nobody.
  await disconnectManagedMcpOAuthConnection(f.server.id, f.oauthAppId, work);
  assert.equal((await row(work)).signedInByUserId, null);
  // A new endpoint drops every OAuth sign-in of the App.
  await updateManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, mcpServerId: f.oauthAppId, endpointUrl: "https://oauth-app.example.test/v2/mcp" });
  assert.equal((await defaultOf(f.oauthAppId)).signedInByUserId, null);
});

test("signedInBy.departed is read from membership: still a member, left, rejoined, retired; nobody recorded is null", async () => {
  const f = await seedServer();
  const work = await signIn(f, f.admin.id);
  const key = await addKey(f, f.otherAdmin.id);
  await getDb().update(managedMcpCredentials).set({ signedInByUserId: null }).where(eq(managedMcpCredentials.id, (await defaultOf(f.headerAppId)).id));
  // `signedInAt` has its own test below.
  const signedInBy = async (appId: string, id: string) => {
    const view = (await listManagedMcpConnections(f.server.id, appId)).find((connection) => connection.id === id)!.signedInBy;
    if (!view) return view;
    const { signedInAt: _signedInAt, ...rest } = view;
    return rest;
  };

  assert.deepEqual(await signedInBy(f.oauthAppId, work), { userId: f.admin.id, departed: false, displayName: "Ada" });
  assert.equal(await signedInBy(f.headerAppId, (await defaultOf(f.headerAppId)).id), null);

  await removeMember(f.server.id, f.admin.id, { reason: "left", actorUserId: f.admin.id });
  assert.deepEqual(await signedInBy(f.oauthAppId, work), { userId: f.admin.id, departed: true, displayName: "Ada" });
  assert.equal((await row(work)).authStatus, "ready", "leaving revokes nothing");
  assert.ok((decryptManagedMcpSecret((await row(work)).encryptedOAuth!) as ManagedMcpOAuthStorage).tokens, "nor deletes its tokens");
  await addMember(f.server.id, f.admin.id, "member");
  assert.deepEqual(await signedInBy(f.oauthAppId, work), { userId: f.admin.id, departed: false, displayName: "Ada" }, "rejoining clears it");

  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.otherAdmin.id));
  assert.deepEqual(await signedInBy(f.headerAppId, key), { userId: f.otherAdmin.id, departed: true, displayName: null }, "a retired account has left and clears displayName");
});

test("signedInBy is on the manager's App view only", async () => {
  const f = await seedServer();
  await signIn(f, f.admin.id);
  const managerView = await getMcpAppView(f.server.id, f.oauthAppId, f.owner.id);
  assert.ok(managerView.connections.some((connection) => connection.signedInBy?.userId === f.admin.id));
  const memberView = await getMcpAppView(f.server.id, f.oauthAppId, f.member.id);
  assert.deepEqual(memberView.connections, []);
});

test("leaving: one notice to each other owner and admin, one email to the person listing only the OAuth Connections", async () => {
  const f = await seedServer();
  const work = await signIn(f, f.admin.id);
  await addKey(f, f.admin.id);
  await removeMember(f.server.id, f.admin.id, { reason: "left", actorUserId: f.admin.id });

  const rows = await departedNotices(f.server.id);
  assert.deepEqual(rows.map((notice) => notice.receiverId).sort(), [f.owner.id, f.otherAdmin.id].sort(), "owners and admins, not the person, not members");
  assert.equal(new Set(rows.map((notice) => notice.eventKey)).size, 1);
  const payload = rows[0]!.payload as { title: string; body: string; event: string };
  assert.equal(payload.event, "system_notice");
  assert.match(payload.body, /Ada has left Acme Server/);
  assert.match(payload.body, /Notion › Work \(Acme\), signed in by Ada, who has left/);
  assert.match(payload.body, /Docs › Prod key, added by Ada, who has left/);
  assert.match(payload.body, /Settings › Apps/);

  assert.equal(emails.length, 1);
  assert.equal(emails[0]!.to, f.admin.email);
  assert.match(emails[0]!.subject, /still connected to Acme Server/);
  assert.match(emails[0]!.text!, /Notion › Work \(Acme\)/);
  assert.doesNotMatch(emails[0]!.text!, /Docs/, "an API key is not listed to the person");
  assert.match(emails[0]!.text!, /revoke the access yourself/);
  assert.equal((await row(work)).authStatus, "ready");
});

test("leaving with only API-key Connections: the notice, no email; with none: nothing", async () => {
  const f = await seedServer();
  await addKey(f, f.admin.id);
  await removeMember(f.server.id, f.admin.id, { reason: "removed", actorUserId: f.owner.id });
  assert.equal((await departedNotices(f.server.id)).length, 2);
  assert.equal(emails.length, 0);

  await removeMember(f.server.id, f.member.id, { reason: "left", actorUserId: f.member.id });
  assert.ok((await departedNotices(f.server.id)).every((notice) => !notice.eventKey!.includes(f.member.id)));
  assert.equal(emails.length, 0);
});

test("the same departure told twice sends one notice per admin; a failing email never throws", async () => {
  const f = await seedServer();
  await signIn(f, f.admin.id);
  await removeMember(f.server.id, f.admin.id, { reason: "left", actorUserId: f.admin.id });
  const [first] = await departedNotices(f.server.id);
  const departedAt = new Date(Number(first!.eventKey!.split(":").at(-1)));
  await noticeConnectionsOfDepartedMember({ serverId: f.server.id, userId: f.admin.id, departedAt }, {
    sendLeftEmail: async () => { throw new Error("mail down"); },
  });
  assert.equal((await departedNotices(f.server.id)).length, 2);
});

test("the account deletion notice says when OAuth Connections stop, and not for API keys", () => {
  const text = departedSignInNoticeText({
    personName: "Ada",
    serverName: "Acme Server",
    stopsOn: new Date("2026-11-23T10:00:00Z"),
    connections: [
      { appName: "Notion", connectionName: "Notion", accountLabel: "Acme", authKind: "oauth" },
      { appName: "Docs", connectionName: "Prod key", accountLabel: null, authKind: "headers" },
    ],
  });
  assert.equal(text.title, "Ada is deleting their account");
  assert.match(text.body, /Notion \(Acme\), signed in by Ada: this stops on November 23, 2026 \(UTC\)/);
  assert.match(text.body, /Docs › Prod key, added by Ada\./);
});

test("RFC 087 §7.3 leave: personal Connections are revoked (tokens then rows, grants gone, agents fall back, audited) and excluded from shared departed notices; becoming a guest stops personal grants", async () => {
  const f = await seedServer();
  const db = getDb();
  await db.insert(featureFlags)
    .values({ key: MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  const agent = await createAgent(f.server.id, `bot-${randomUUID().slice(0, 8)}`, { creatorType: "user", creatorId: f.owner.id });
  // Make the App's shared default ready so fallback lands on it.
  const defaultId = (await defaultOf(f.oauthAppId)).id;
  await signIn(f, f.owner.id, defaultId);
  await db.update(managedMcpServers).set({ membersCanConnect: true, serverVouchedAt: new Date(), serverVouchedByUserId: f.owner.id }).where(eq(managedMcpServers.id, f.oauthAppId));

  // Admin has BOTH a shared OAuth Connection they signed in AND their own personal OAuth Connection.
  const sharedByAdmin = await signIn(f, f.admin.id, undefined, "Shared Work");
  const personalStarted = await startManagedMcpOAuthConnection({
    serverId: f.server.id, userId: f.admin.id, mcpServerId: f.oauthAppId, redirectUrl: REDIRECT_URL,
    connection: { newConnectionName: "Ada Personal" }, intent: { kind: "personal" },
  });
  await completeManagedMcpOAuthCallback({ state: stateOf(personalStarted.authorizationUrl), authorizationCode: "ada-personal" });
  const personalId = personalStarted.connectionId;
  await db.insert(managedMcpPersonalGrants).values({
    serverId: f.server.id, agentId: agent.id, mcpServerId: f.oauthAppId, connectionId: personalId, grantedByUserId: f.admin.id,
  });
  assert.equal(await admittedMcpConnectionId(db, f.server.id, agent.id, f.oauthAppId), personalId);
  const revBefore = (await db.select({ rev: agents.configRevision }).from(agents).where(eq(agents.id, agent.id)))[0]!.rev;

  await removeMember(f.server.id, f.admin.id, { reason: "left", actorUserId: f.admin.id });

  // Personal Connection and its grant are gone; agent falls back to the shared default and config revision bumped.
  assert.equal((await db.select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, personalId))).length, 0);
  assert.equal((await db.select().from(managedMcpPersonalGrants).where(eq(managedMcpPersonalGrants.connectionId, personalId))).length, 0);
  assert.equal(await admittedMcpConnectionId(db, f.server.id, agent.id, f.oauthAppId), defaultId);
  const revAfter = (await db.select({ rev: agents.configRevision }).from(agents).where(eq(agents.id, agent.id)))[0]!.rev;
  assert.ok(revAfter > revBefore, "agent configRevision bumped on personal leave revoke");

  // Audited mcp_connection.deleted (system actor, reason member_left, agentIds, no label/endpoint).
  const deletedAudits = await db.select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.serverId, f.server.id),
    eq(integrationAuditEvents.eventType, "mcp_connection.deleted"),
  ));
  assert.equal(deletedAudits.length, 1);
  assert.equal(deletedAudits[0]!.actorType, "system");
  assert.equal(deletedAudits[0]!.subjectId, f.admin.id);
  const meta = deletedAudits[0]!.metadata as Record<string, unknown>;
  assert.equal(meta.connectionId, personalId);
  assert.equal(meta.ownerKind, "personal");
  assert.equal(meta.ownerUserId, f.admin.id);
  assert.equal(meta.reason, "member_left");
  assert.deepEqual(meta.agentIds, [agent.id]);
  const [removedAudit] = await db.select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.serverId, f.server.id),
    eq(integrationAuditEvents.eventType, "membership.removed"),
  ));
  assert.equal(meta.operationId, (removedAudit!.metadata as Record<string, unknown>).operationId, "operationId links deletion to membership.removed");
  assert.equal(JSON.stringify(meta).includes("Acme"), false, "no account label in audit");

  // Shared Connection stays ready; departed notices and email name ONLY the shared one, never the personal one.
  assert.equal((await row(sharedByAdmin)).authStatus, "ready");
  const notices = await departedNotices(f.server.id);
  assert.deepEqual(notices.map((n) => n.receiverId).sort(), [f.owner.id, f.otherAdmin.id].sort());
  const noticeBody = (notices[0]!.payload as { body: string }).body;
  assert.match(noticeBody, /Shared Work/);
  assert.doesNotMatch(noticeBody, /Ada Personal/);
  assert.equal(emails.length, 1);
  assert.match(emails[0]!.text!, /Shared Work/);
  assert.doesNotMatch(emails[0]!.text!, /Ada Personal/);

  // A member with ONLY a personal Connection leaving: revoked cleanly, zero departed notices or emails.
  emails = [];
  const memberStarted = await startManagedMcpOAuthConnection({
    serverId: f.server.id, userId: f.member.id, mcpServerId: f.oauthAppId, redirectUrl: REDIRECT_URL,
    connection: { newConnectionName: "Max Personal" }, intent: { kind: "personal" },
  });
  await completeManagedMcpOAuthCallback({ state: stateOf(memberStarted.authorizationUrl), authorizationCode: "max-personal" });
  const maxPersonalId = memberStarted.connectionId;
  await db.insert(managedMcpPersonalGrants).values({
    serverId: f.server.id, agentId: agent.id, mcpServerId: f.oauthAppId, connectionId: maxPersonalId, grantedByUserId: f.member.id,
  });
  assert.equal(await admittedMcpConnectionId(db, f.server.id, agent.id, f.oauthAppId), maxPersonalId);

  // Turning the member into a guest immediately stops their personal grant (falls back to shared).
  await seedBoundGuest({ serverId: f.server.id, userId: f.member.id });
  assert.equal(await admittedMcpConnectionId(db, f.server.id, agent.id, f.oauthAppId), defaultId, "guest cannot hold an active personal grant");

  // Leaving then revokes the personal Connection with no shared departed notice or email.
  await removeMember(f.server.id, f.member.id, { reason: "left", actorUserId: f.member.id });
  assert.equal((await db.select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, maxPersonalId))).length, 0);
  assert.ok((await departedNotices(f.server.id)).every((n) => !n.eventKey!.includes(f.member.id)));
  assert.equal(emails.length, 0);
});

test("RFC 087 §7.3 leave: OAuth tokens are wiped before the personal Connection row is deleted; a disconnect failure keeps the row", async () => {
  const f = await seedServer();
  const db = getDb();
  await db.insert(featureFlags)
    .values({ key: MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  const agent = await createAgent(f.server.id, `bot-${randomUUID().slice(0, 8)}`, { creatorType: "user", creatorId: f.owner.id });
  const defaultId = (await defaultOf(f.oauthAppId)).id;
  await signIn(f, f.owner.id, defaultId);
  await db.update(managedMcpServers).set({ membersCanConnect: true, serverVouchedAt: new Date(), serverVouchedByUserId: f.owner.id }).where(eq(managedMcpServers.id, f.oauthAppId));

  const started = await startManagedMcpOAuthConnection({
    serverId: f.server.id, userId: f.member.id, mcpServerId: f.oauthAppId, redirectUrl: REDIRECT_URL,
    connection: { newConnectionName: "Max OAuth" }, intent: { kind: "personal" },
  });
  await completeManagedMcpOAuthCallback({ state: stateOf(started.authorizationUrl), authorizationCode: "max-tok" });
  const personalId = started.connectionId;
  await db.insert(managedMcpPersonalGrants).values({
    serverId: f.server.id, agentId: agent.id, mcpServerId: f.oauthAppId, connectionId: personalId, grantedByUserId: f.member.id,
  });

  // If clearing tokens fails, the row is NOT deleted before tokens are wiped, and the helper never throws.
  const failed = await revokePersonalConnectionsOfDepartedMember({ serverId: f.server.id, userId: f.member.id }, {
    disconnectOAuth: async () => { throw new Error("lease busy"); },
  });
  assert.deepEqual(failed, { revoked: 0, failed: 1 });
  assert.equal((await db.select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, personalId))).length, 1);

  // On success: tokens are wiped via Disconnect's helper WHILE the row still exists, before row deletion.
  const order: string[] = [];
  const ok = await revokePersonalConnectionsOfDepartedMember({ serverId: f.server.id, userId: f.member.id }, {
    disconnectOAuth: async (serverId, appId, connectionId) => {
      const before = await row(connectionId!);
      assert.ok((decryptManagedMcpSecret(before.encryptedOAuth!) as ManagedMcpOAuthStorage).tokens, "tokens present before disconnect");
      order.push("disconnect_start");
      await disconnectManagedMcpOAuthConnection(serverId, appId, connectionId);
      const after = await row(connectionId!);
      assert.equal((decryptManagedMcpSecret(after.encryptedOAuth!) as ManagedMcpOAuthStorage).tokens, undefined, "tokens wiped before row deletion");
      assert.equal(after.signedInByUserId, null);
      assert.equal(after.authorizedEndpointUrl, null);
      order.push("disconnect_done");
    },
  });
  assert.deepEqual(ok, { revoked: 1, failed: 0 });
  assert.deepEqual(order, ["disconnect_start", "disconnect_done"]);
  assert.equal((await db.select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, personalId))).length, 0);
  assert.equal(await admittedMcpConnectionId(db, f.server.id, agent.id, f.oauthAppId), defaultId);

  // Account deletion request: admin notices list shared Connections only, while the person's own
  // deletion email list includes both shared and live personal OAuth Connections during grace period.
  const sharedByOther = await signIn(f, f.otherAdmin.id, undefined, "Shared Team");
  const personalOther = await startManagedMcpOAuthConnection({
    serverId: f.server.id, userId: f.otherAdmin.id, mcpServerId: f.oauthAppId, redirectUrl: REDIRECT_URL,
    connection: { newConnectionName: "Bea Personal" }, intent: { kind: "personal" },
  });
  await completeManagedMcpOAuthCallback({ state: stateOf(personalOther.authorizationUrl), authorizationCode: "bea-personal" });
  const ending = await noticeConnectionsBeforeAccountDeletion({
    requestId: randomUUID(), userId: f.otherAdmin.id, personName: "Bea", scheduledFor: new Date("2026-11-30T00:00:00Z"),
  });
  assert.equal(ending.length, 1);
  assert.ok(ending[0]!.connections.some((label) => label.includes("Shared Team")), "shared OAuth in deletion email");
  assert.ok(ending[0]!.connections.some((label) => label.includes("Bea Personal")), "personal OAuth in person's deletion email");
  const delAdminNotices = await db.select().from(notificationOutbox)
    .where(like(notificationOutbox.eventKey, "mcp_connections_account_deletion:%"));
  assert.ok(delAdminNotices.length > 0);
  const delAdminBody = (delAdminNotices[0]!.payload as { body: string }).body;
  assert.match(delAdminBody, /Shared Team/);
  assert.doesNotMatch(delAdminBody, /Bea Personal/, "admins are not told to reconnect someone's personal account");
  assert.equal((await row(sharedByOther)).authStatus, "ready");
});

test("RFC 087 §7.3 leave in-tx fence: bumps credentialVersion (blocking stale ready write-back) and bumps agent configRevision before finishRemovedMember", async () => {
  const f = await seedServer();
  const db = getDb();
  await db.insert(featureFlags)
    .values({ key: MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  const agent = await createAgent(f.server.id, `bot-${randomUUID().slice(0, 8)}`, { creatorType: "user", creatorId: f.owner.id });
  await db.update(managedMcpServers).set({ membersCanConnect: true, serverVouchedAt: new Date(), serverVouchedByUserId: f.owner.id }).where(eq(managedMcpServers.id, f.oauthAppId));

  const started = await startManagedMcpOAuthConnection({
    serverId: f.server.id, userId: f.member.id, mcpServerId: f.oauthAppId, redirectUrl: REDIRECT_URL,
    connection: { newConnectionName: "Max Fence" }, intent: { kind: "personal" },
  });
  await completeManagedMcpOAuthCallback({ state: stateOf(started.authorizationUrl), authorizationCode: "max-fence" });
  const personalId = started.connectionId;
  await db.insert(managedMcpPersonalGrants).values({
    serverId: f.server.id, agentId: agent.id, mcpServerId: f.oauthAppId, connectionId: personalId, grantedByUserId: f.member.id,
  });

  // The account's own tool list (#wg-apps-ux:#61, Tenny 2d723785): cleared in the same commit.
  await db.update(managedMcpCredentials).set({ toolCatalog: [{ name: "search", inputSchema: { type: "object" } }] }).where(eq(managedMcpCredentials.id, personalId));
  const beforeConn = await row(personalId);
  const revBefore = (await db.select({ rev: agents.configRevision }).from(agents).where(eq(agents.id, agent.id)))[0]!.rev;

  // Commit only executeMemberRemoval without running finishRemovedMember (crash or disconnectOAuth failure).
  await db.transaction(async (tx) => {
    await removeMemberInTransaction(tx, f.server.id, f.member.id, { reason: "left", actorUserId: f.member.id });
  });

  assert.equal((await db.select().from(managedMcpPersonalGrants).where(eq(managedMcpPersonalGrants.connectionId, personalId))).length, 0);
  const revAfter = (await db.select({ rev: agents.configRevision }).from(agents).where(eq(agents.id, agent.id)))[0]!.rev;
  assert.ok(revAfter > revBefore, "agent configRevision bumped in-tx when grants are cleared");

  const afterConn = await row(personalId);
  assert.equal(afterConn.authStatus, "needs_auth");
  assert.equal(afterConn.credentialVersion, beforeConn.credentialVersion + 1, "credentialVersion bumped in-tx");
  assert.equal(afterConn.toolCatalog, null, "the departed owner's account keeps no tool list");

  // A stale in-flight tool-call write-back carrying the pre-removal credentialVersion cannot flip the row back to ready.
  const [appRow] = await db.select().from(managedMcpServers).where(eq(managedMcpServers.id, f.oauthAppId));
  const wrote = await __recordConnectionOAuthStatusForTests(appRow!, personalId, {
    status: "ready",
    expectedCredentialVersion: beforeConn.credentialVersion,
  });
  assert.equal(wrote, false, "stale write-back rejected by bumped credentialVersion");
  assert.equal((await row(personalId)).authStatus, "needs_auth");
});

test("#wg-apps-ux:#49 item 2: an expired shared sign-in keeps who signed in and when, for those who see the row", async () => {
  const f = await seedServer();
  const work = await signIn(f, f.admin.id);
  const [event] = await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.eventType, "mcp_connection.signed_in"), eq(integrationAuditEvents.targetId, work)));
  assert.ok(event, "the sign-in is audited");
  // The token stops working: the Connection expires; nothing about who signed in is cleared.
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired", lastError: "Sign in again" }).where(eq(managedMcpCredentials.id, work));
  const viewOf = async (viewerId: string) => (await getMcpAppView(f.server.id, f.oauthAppId, viewerId)).connections.find((connection) => connection.id === work);
  const managerSees = await viewOf(f.owner.id);
  assert.equal(managerSees?.status, "expired");
  assert.deepEqual(managerSees?.signedInBy, { userId: f.admin.id, departed: false, displayName: "Ada", signedInAt: event.createdAt.toISOString() });
  assert.equal(await viewOf(f.member.id), undefined, "a member doesn't see the shared row at all");

  // A newer sign-in by someone else names them and their time; an older event of the first person doesn't count.
  await getDb().update(managedMcpCredentials).set({ authStatus: "ready" }).where(eq(managedMcpCredentials.id, work));
  await signIn(f, f.otherAdmin.id, work);
  const again = (await viewOf(f.owner.id))?.signedInBy;
  assert.equal(again?.userId, f.otherAdmin.id);
  assert.ok(again?.signedInAt && again.signedInAt >= event.createdAt.toISOString());

  // A sign-in older than its audit record: who, but not when.
  await getDb().delete(integrationAuditEvents).where(and(eq(integrationAuditEvents.eventType, "mcp_connection.signed_in"), eq(integrationAuditEvents.targetId, work)));
  assert.deepEqual((await viewOf(f.owner.id))?.signedInBy, { userId: f.otherAdmin.id, departed: false, displayName: "Bea", signedInAt: null });
  // A personal Connection's owner never carries a time.
  assert.equal("signedInAt" in ((await viewOf(f.owner.id))?.owner ?? {}), false);
});
