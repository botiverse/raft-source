import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { getDb } from "../db/index";
import {
  managedMcpAssignments,
  managedMcpCredentials,
  managedMcpPersonalGrants,
  managedMcpServers,
  notificationOutbox,
  serverMembers,
  users,
} from "../db/schema";
import { seedBoundGuest } from "../test/guestFixture";
import { createAgent } from "./agentService";
import { addMember, createServer } from "./serverService";
import { encryptManagedMcpSecret } from "./managedMcpCredentialService";
import { normalizeManagedMcpClientError } from "./managedMcpGateway";
import { createManagedMcpServer, executeManagedMcpCall, setManagedMcpAssignment } from "./managedMcpService";
import { __setManagedMcpOAuthGatewayForTests, disconnectManagedMcpOAuthConnection } from "./managedMcpOAuthService";
import type { ManagedMcpOAuthStorage } from "./managedMcpOAuthProvider";
import {
  __resetMcpSignInNoticeMemoForTests,
  mcpSignInNoticeEventKey,
  notifyMcpConnectionNeedsSignIn,
  type McpSignInNoticeConnection,
} from "./managedMcpSignInNotice";

// #proj-apps:#70: when an MCP App's OAuth Connection needs signing in again, the people who can
// sign it in again are told once per expiry, whether the expiry is written by a call or found by
// admission refusing one.

const REDIRECT_URL = "https://raft.example.test/api/mcp/oauth/callback";
const ENDPOINT = "https://oauth-app.example.test/mcp";
const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;

beforeEach(async () => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 21).toString("base64");
  __resetMcpSignInNoticeMemoForTests();
  __setManagedMcpOAuthGatewayForTests({
    start: async () => "REDIRECT",
    complete: async () => undefined,
    listTools: async () => [{ name: "search", inputSchema: { type: "object" } }],
  });
});

afterEach(async () => {
  __setManagedMcpOAuthGatewayForTests(null);
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
});

function oauthStorage(accessToken: string, refreshToken?: string): ManagedMcpOAuthStorage {
  return {
    redirectUrl: REDIRECT_URL,
    clientInformation: { client_id: "fake-client-id", token_endpoint_auth_method: "none" },
    tokens: { access_token: accessToken, token_type: "Bearer", ...(refreshToken ? { refresh_token: refreshToken } : {}) },
    discoveryState: {
      authorizationServerUrl: "https://auth.example.test",
      authorizationServerMetadata: {
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
      },
      resourceMetadata: { resource: ENDPOINT, authorization_servers: ["https://auth.example.test"] },
    },
  };
}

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

/** An OAuth App whose default Connection (signed in by the owner) is ready; an admin and a member. */
async function seedOAuthApp() {
  const owner = await seedUser("mcp-notice-owner");
  const admin = await seedUser("mcp-notice-admin");
  const member = await seedUser("mcp-notice-member");
  const server = await createServer("Notice Server", `mcp-notice-${randomUUID()}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, member.id, "member");
  const agent = await createAgent(server.id, `agent-${randomUUID().slice(0, 8)}`, { creatorType: "user", creatorId: owner.id });
  const app = await createManagedMcpServer({ serverId: server.id, userId: owner.id, name: "Docs", authMode: "oauth", endpointUrl: ENDPOINT });
  await getDb().update(managedMcpCredentials)
    .set({ encryptedOAuth: encryptManagedMcpSecret(oauthStorage("default-access-token")), authStatus: "ready", createdByUserId: owner.id })
    .where(eq(managedMcpCredentials.mcpServerId, app.id));
  await getDb().update(managedMcpServers)
    .set({ oauthStatus: "connected", toolCatalog: [{ name: "search", inputSchema: { type: "object" } }] })
    .where(eq(managedMcpServers.id, app.id));
  const [defaultConnection] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.mcpServerId, app.id));
  return { owner, admin, member, server, agent, appId: app.id, defaultConnection: defaultConnection! };
}

const connection = async (id: string) =>
  (await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, id)))[0]!;
const configVersionOf = async (id: string) =>
  (await getDb().select({ v: managedMcpServers.configVersion }).from(managedMcpServers).where(eq(managedMcpServers.id, id)))[0]!.v;

/** Receivers of this Connection's sign-in notices, by event key. */
async function notices(connectionId: string) {
  const rows = await getDb().select({ receiverId: notificationOutbox.receiverId, eventKey: notificationOutbox.eventKey, category: notificationOutbox.category, payload: notificationOutbox.payload })
    .from(notificationOutbox)
    .where(like(notificationOutbox.eventKey, `mcp_connection_signin:${connectionId}:%`));
  return rows;
}
const receivers = (rows: Array<{ receiverId: string }>) => rows.map((row) => row.receiverId).sort();

test("a refresh failure on a call notifies whoever signed the Connection in, once; later refused calls add nothing", async () => {
  const f = await seedOAuthApp();
  const [second] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.appId, isServerDefault: false, name: "Second", authKind: "oauth", authStatus: "ready",
    createdByUserId: f.owner.id, encryptedOAuth: encryptManagedMcpSecret(oauthStorage("expired-access-token", "revoked-refresh-token")),
  }).returning();
  await setManagedMcpAssignment({ serverId: f.server.id, userId: f.owner.id, agentId: f.agent.id, mcpServerId: f.appId, connectionId: second!.id });
  const configVersion = await configVersionOf(f.appId);
  const call = () => executeManagedMcpCall(f.server.id, f.agent.id, {
    mcpServerId: f.appId, toolName: "search", arguments: {}, expectedConfigVersion: configVersion, expectedAssignmentVersion: 1,
  }, undefined, async ({ provider }) => {
    try {
      await auth(provider as OAuthClientProvider, {
        serverUrl: new URL(ENDPOINT),
        fetchFn: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "Content-Type": "application/json" } }),
      });
    } catch (error) {
      throw normalizeManagedMcpClientError(error, false, "oauth");
    }
    return { content: [], isError: false };
  });

  // #proj-apps:#146: the agent is told the shared Connection expired and who can fix it, not "not authorized".
  await assert.rejects(call(), { code: "managed_mcp_login_required", message: SHARED_EXPIRED_TOLD, agentFacing: true });
  const expired = await connection(second!.id);
  assert.equal(expired.authStatus, "expired");
  const first = await notices(second!.id);
  assert.deepEqual(receivers(first), [f.owner.id], "the signer only: not the default Connection, so no other admin");
  assert.equal(first[0]!.eventKey, mcpSignInNoticeEventKey(second!.id, expired.credentialVersion));
  assert.equal(first[0]!.category, "system_notice");
  const payload = first[0]!.payload as { title: string; body: string };
  assert.equal(payload.title, "Sign in to Docs again");
  assert.match(payload.body, /Notice Server/u);

  // Refused at admission from now on, with the same words: the notice went out with the expiry.
  await assert.rejects(call(), { code: "managed_mcp_login_required", message: SHARED_EXPIRED_TOLD });
  await assert.rejects(call(), { code: "managed_mcp_login_required", message: SHARED_EXPIRED_TOLD });
  assert.equal((await notices(second!.id)).length, 1, "one notice per expiry");
});

test("a refused call on a default Connection that expired before this shipped notifies the signer and every admin who can sign it in", async () => {
  const f = await seedOAuthApp();
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, f.defaultConnection.id));
  await getDb().update(managedMcpServers).set({ oauthStatus: "error" }).where(eq(managedMcpServers.id, f.appId));
  const configVersion = await configVersionOf(f.appId);
  let reached = 0;
  const call = () => executeManagedMcpCall(f.server.id, f.agent.id, {
    mcpServerId: f.appId, toolName: "search", arguments: {}, expectedConfigVersion: configVersion, expectedAssignmentVersion: 1,
  }, undefined, async () => {
    reached += 1;
    return { content: [], isError: false };
  });

  await assert.rejects(call(), { code: "managed_mcp_login_required", message: SHARED_EXPIRED_TOLD, agentFacing: true });
  assert.equal(reached, 0, "refused at admission, as before");
  const sent = await notices(f.defaultConnection.id);
  assert.deepEqual(receivers(sent), [f.owner.id, f.admin.id].sort(), "no plain member");
  // The admins' notice carries copy keys (key set 8), so it is shown translated (zh, ...); English is the fallback.
  assert.deepEqual(sent[0]!.payload, {
    title: "Sign in to Docs again",
    titleKey: "push.title.mcp_sign_in_again",
    titleArgs: ["Docs"],
    body: "Agents on Notice Server can’t use Docs until someone signs in again: its sign-in was rejected. Settings › Apps › Docs.",
    bodyKey: "push.body.mcp_shared_sign_in_again",
    bodyArgs: ["Notice Server", "Docs"],
    kind: "mention",
    event: "system_notice",
    route: { type: "channel", serverId: f.server.id, channelId: "", messageId: null },
    opensActivity: true,
  });

  // A restarted process has no memo: the outbox key still keeps it to one notice.
  __resetMcpSignInNoticeMemoForTests();
  await assert.rejects(call(), { code: "managed_mcp_login_required", message: SHARED_EXPIRED_TOLD });
  assert.equal((await notices(f.defaultConnection.id)).length, 2);

  // Signed in again (credential_version moves) and expired again: a new notice.
  await getDb().update(managedMcpCredentials)
    .set({ credentialVersion: f.defaultConnection.credentialVersion + 1, authStatus: "expired" })
    .where(eq(managedMcpCredentials.id, f.defaultConnection.id));
  await assert.rejects(call(), { code: "managed_mcp_login_required" });
  assert.equal((await notices(f.defaultConnection.id)).length, 4);
});

/** What an Agent reads when the shared "Docs" Connection expired and its admins were told (#proj-apps:#146, Sage). */
const SHARED_EXPIRED_TOLD = "The shared \"Docs\" connection on this server has expired and needs signing in again; only a server owner or admin "
  + "can do that, in Raft (Settings › Apps › \"Docs\"). They have been told. Tell the person who asked; retrying will not help until one of them signs in again.";

test("an expired shared Connection whose admins could not be told does not say they were; one never signed in stays 'not authorized'", async () => {
  const f = await seedOAuthApp();
  const configVersion = await configVersionOf(f.appId);
  const call = () => executeManagedMcpCall(f.server.id, f.agent.id, {
    mcpServerId: f.appId, toolName: "search", arguments: {}, expectedConfigVersion: configVersion, expectedAssignmentVersion: 1,
  }, undefined, async () => ({ content: [], isError: false }));

  // Nobody left who can sign it in again (owner and admin retired): no notice, so no "They have been told".
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.owner.id));
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.admin.id));
  await getDb().update(managedMcpCredentials).set({ authStatus: "expired" }).where(eq(managedMcpCredentials.id, f.defaultConnection.id));
  await assert.rejects(call(), {
    code: "managed_mcp_login_required",
    message: SHARED_EXPIRED_TOLD.replace("They have been told. ", ""),
  });
  assert.equal((await notices(f.defaultConnection.id)).length, 0);

  // Sent back to sign-in by an address change: says so, rather than "expired".
  __resetMcpSignInNoticeMemoForTests();
  await getDb().update(managedMcpCredentials)
    .set({ authStatus: "needs_auth", authorizedEndpointUrl: "https://old-address.example.test/mcp", credentialVersion: f.defaultConnection.credentialVersion + 1 })
    .where(eq(managedMcpCredentials.id, f.defaultConnection.id));
  await assert.rejects(call(), (error: Error & { code?: string }) => {
    assert.equal(error.code, "managed_mcp_login_required");
    assert.match(error.message, /^The shared "Docs" connection on this server needs signing in again because the App's address changed; only a server owner or admin/u);
    return true;
  });

  // Never signed in: not a sign-in-again case, the code and words are unchanged.
  await getDb().update(managedMcpCredentials)
    .set({ authStatus: "needs_auth", authorizedEndpointUrl: null })
    .where(eq(managedMcpCredentials.id, f.defaultConnection.id));
  await assert.rejects(call(), { code: "managed_mcp_login_required", message: "MCP connection is not authorized for this agent", agentFacing: false });
});

test("a signer who can no longer sign it in again is replaced by the Server's owners", async () => {
  const f = await seedOAuthApp();
  const lapsed: McpSignInNoticeConnection = {
    id: randomUUID(), authStatus: "expired", credentialVersion: 1, isServerDefault: false, createdByUserId: f.member.id, authorizedEndpointUrl: ENDPOINT,
  };
  await notifyMcpConnectionNeedsSignIn({ trigger: "admission", serverId: f.server.id, mcpServerId: f.appId, connection: lapsed });
  assert.deepEqual(receivers(await notices(lapsed.id)), [f.owner.id]);

  const gone: McpSignInNoticeConnection = { ...lapsed, id: randomUUID(), createdByUserId: null };
  await notifyMcpConnectionNeedsSignIn({ trigger: "admission", serverId: f.server.id, mcpServerId: f.appId, connection: gone });
  assert.deepEqual(receivers(await notices(gone.id)), [f.owner.id]);
});

test("a Connection that was never signed in, or whose sign-in is under way, is not a sign-in-again notice", async () => {
  const f = await seedOAuthApp();
  for (const state of [
    { authStatus: "needs_auth", authorizedEndpointUrl: null },
    { authStatus: "pending", authorizedEndpointUrl: null },
    { authStatus: "ready", authorizedEndpointUrl: ENDPOINT },
  ]) {
    const id = randomUUID();
    await notifyMcpConnectionNeedsSignIn({
      trigger: "admission", serverId: f.server.id, mcpServerId: f.appId,
      connection: { id, credentialVersion: 1, isServerDefault: true, createdByUserId: f.owner.id, ...state },
    });
    assert.equal((await notices(id)).length, 0, state.authStatus);
  }
  const moved = randomUUID();
  await notifyMcpConnectionNeedsSignIn({
    trigger: "oauth_write", serverId: f.server.id, mcpServerId: f.appId,
    connection: { id: moved, authStatus: "needs_auth", authorizedEndpointUrl: ENDPOINT, credentialVersion: 1, isServerDefault: false, createdByUserId: f.owner.id },
  });
  assert.deepEqual(receivers(await notices(moved)), [f.owner.id], "signed in before, sent back by an address change");
});

test("RFC 087 §7.3 personal expiry on a call: sent only to its owner (not managers), names the Agents waiting on it (no fallback account), and the next call is refused, not moved to a shared account", async () => {
  const f = await seedOAuthApp();
  const db = getDb();
  await db.update(managedMcpServers)
    .set({ serverVouchedAt: new Date(), serverVouchedByUserId: f.owner.id })
    .where(eq(managedMcpServers.id, f.appId));
  await db.update(managedMcpCredentials)
    .set({ name: "Team", authorizedEndpointUrl: ENDPOINT })
    .where(eq(managedMcpCredentials.id, f.defaultConnection.id));
  const [ops] = await db.insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.appId, isServerDefault: false, name: "SecretOps", authKind: "oauth", authStatus: "ready",
    createdByUserId: f.owner.id, authorizedEndpointUrl: ENDPOINT, encryptedOAuth: encryptManagedMcpSecret(oauthStorage("ops-access-token")),
  }).returning();
  const [personal] = await db.insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.appId, isServerDefault: false, ownerKind: "personal", ownerUserId: f.member.id,
    name: "Member Personal", authKind: "oauth", authStatus: "ready", createdByUserId: f.member.id, signedInByUserId: f.member.id,
    authorizedEndpointUrl: ENDPOINT, encryptedOAuth: encryptManagedMcpSecret(oauthStorage("member-expired-token", "revoked-refresh")),
  }).returning();

  // Four agents granted the member's personal Connection, whatever shared account sits below it:
  // 1) Alpha: member's own agent, follows shared default "Team"
  // 2) Beta: owner's agent, pinned to "SecretOps"
  // 3) Gamma: owner's agent with a dead pin
  // 4) Delta: the App switched off for it (not waiting: it does not have the App)
  const alpha = await createAgent(f.server.id, "Alpha", { creatorType: "user", creatorId: f.member.id });
  const beta = await createAgent(f.server.id, "Beta", { creatorType: "user", creatorId: f.owner.id });
  const gamma = await createAgent(f.server.id, "Gamma", { creatorType: "user", creatorId: f.owner.id });
  const delta = await createAgent(f.server.id, "Delta", { creatorType: "user", creatorId: f.owner.id });
  await db.insert(managedMcpAssignments).values([
    { serverId: f.server.id, agentId: beta.id, mcpServerId: f.appId, enabled: true, connectionMode: "pinned", boundConnectionId: ops!.id },
    { serverId: f.server.id, agentId: gamma.id, mcpServerId: f.appId, enabled: true, connectionMode: "pinned", boundConnectionId: null },
    { serverId: f.server.id, agentId: delta.id, mcpServerId: f.appId, enabled: false },
  ]);
  await db.insert(managedMcpPersonalGrants).values([alpha, beta, gamma, delta].map((agent) => (
    { serverId: f.server.id, agentId: agent.id, mcpServerId: f.appId, connectionId: personal!.id, grantedByUserId: f.member.id }
  )));

  const configVersion = await configVersionOf(f.appId);
  await assert.rejects(executeManagedMcpCall(f.server.id, alpha.id, {
    mcpServerId: f.appId, toolName: "search", arguments: {}, expectedConfigVersion: configVersion, expectedAssignmentVersion: 1,
  }, undefined, async ({ provider }) => {
    try {
      await auth(provider as OAuthClientProvider, {
        serverUrl: new URL(ENDPOINT),
        fetchFn: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "Content-Type": "application/json" } }),
      });
    } catch (error) {
      throw normalizeManagedMcpClientError(error, false, "oauth");
    }
    return { content: [], isError: false };
  }), { code: "managed_mcp_login_required", waitsOnPersonalOwner: true }, "a personal account expiring mid-call waits on its owner too");

  const sent = await notices(personal!.id);
  assert.deepEqual(receivers(sent), [f.member.id], "routed only to the personal Connection's owner, never admins/owners");
  const payload = sent[0]!.payload as { title: string; body: string };
  assert.equal(payload.title, "Sign in to Docs again");
  assert.match(payload.body, /Alpha, Beta and Gamma can't use Docs until you do: Raft won't switch them to another account\./u, "names every Agent waiting on it");
  assert.doesNotMatch(payload.body, /Delta/u, "an Agent the App is switched off for is not waiting on it");
  assert.doesNotMatch(payload.body, /Team|SecretOps|shared account|fallback|now uses/u, "no fallback account is named");

  // Next call by Alpha is refused (never the ready shared default) and sends no duplicate notice.
  let usedToken: string | undefined;
  await assert.rejects(executeManagedMcpCall(f.server.id, alpha.id, {
    mcpServerId: f.appId, toolName: "search", arguments: {}, expectedConfigVersion: configVersion, expectedAssignmentVersion: 1,
  }, undefined, async ({ provider }) => {
    usedToken = (await provider.tokens())?.access_token;
    return { content: [], isError: false };
  }), { code: "managed_mcp_login_required", waitsOnPersonalOwner: true });
  assert.equal(usedToken, undefined, "nothing sent, and never with the shared default's token");
  assert.equal((await notices(personal!.id)).length, 1, "still one notice");
  assert.equal((await notices(f.defaultConnection.id)).length, 0, "the ready shared default is not what the call waits on");
});

test("RFC 087 §7.3 admission expiry routing: a refused personal notifies its owner once (not the shared account's managers), deliberate sign-out and guest/departed owner send nothing", async () => {
  const f = await seedOAuthApp();
  const db = getDb();
  await db.update(managedMcpServers)
    .set({ serverVouchedAt: new Date(), serverVouchedByUserId: f.owner.id })
    .where(eq(managedMcpServers.id, f.appId));
  await db.update(managedMcpCredentials)
    .set({ name: "Team", authorizedEndpointUrl: ENDPOINT })
    .where(eq(managedMcpCredentials.id, f.defaultConnection.id));

  const agent = await createAgent(f.server.id, "Helper", { creatorType: "user", creatorId: f.member.id });
  const [personal] = await db.insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.appId, isServerDefault: false, ownerKind: "personal", ownerUserId: f.member.id,
    name: "Mine", authKind: "oauth", authStatus: "expired", createdByUserId: f.member.id, signedInByUserId: f.member.id,
    authorizedEndpointUrl: ENDPOINT, encryptedOAuth: encryptManagedMcpSecret(oauthStorage("stale")),
  }).returning();
  await db.insert(managedMcpPersonalGrants).values({
    serverId: f.server.id, agentId: agent.id, mcpServerId: f.appId, connectionId: personal!.id, grantedByUserId: f.member.id,
  });
  const configVersion = await configVersionOf(f.appId);
  const runCall = () => executeManagedMcpCall(f.server.id, agent.id, {
    mcpServerId: f.appId, toolName: "search", arguments: {}, expectedConfigVersion: configVersion, expectedAssignmentVersion: 1,
  }, undefined, async () => ({ content: [], isError: false }));

  // 1) Already-expired personal Connection over a ready shared default: refused (no fallback) AND notifies its owner once.
  await assert.rejects(runCall(), { code: "managed_mcp_login_required", waitsOnPersonalOwner: true });
  const firstNotices = await notices(personal!.id);
  assert.deepEqual(receivers(firstNotices), [f.member.id]);
  assert.match((firstNotices[0]!.payload as { body: string }).body, /Helper can't use Docs until you do: Raft won't switch it to another account\./u);
  await assert.rejects(runCall(), { code: "managed_mcp_login_required" });
  assert.equal((await notices(personal!.id)).length, 1);

  // 2) Both personal and shared default expired: refused on the personal account, so only its owner
  // is told; the shared default is not what this Agent waits on (its own Agents' calls report it).
  await db.update(managedMcpCredentials).set({ authStatus: "expired", credentialVersion: 2 }).where(eq(managedMcpCredentials.id, personal!.id));
  await db.update(managedMcpCredentials).set({ authStatus: "expired", credentialVersion: 2 }).where(eq(managedMcpCredentials.id, f.defaultConnection.id));
  await db.update(managedMcpServers).set({ oauthStatus: "error" }).where(eq(managedMcpServers.id, f.appId));
  await assert.rejects(runCall(), { code: "managed_mcp_login_required" });
  const personalNotices = await notices(personal!.id);
  assert.equal(personalNotices.length, 2, "new credentialVersion sent a fresh notice");
  assert.match((personalNotices.find((n) => n.eventKey === mcpSignInNoticeEventKey(personal!.id, 2))!.payload as { body: string }).body, /Helper can't use Docs until you do/u);
  assert.equal((await notices(f.defaultConnection.id)).length, 0);

  // 3) Deliberate sign-out clears authorizedEndpointUrl so it never sends a rejected-sign-in notice;
  // the Agent is refused all the same (grant kept), never moved to the ready shared default.
  await db.update(managedMcpCredentials).set({ authStatus: "ready", authorizedEndpointUrl: ENDPOINT }).where(eq(managedMcpCredentials.id, f.defaultConnection.id));
  await db.update(managedMcpServers).set({ oauthStatus: "connected" }).where(eq(managedMcpServers.id, f.appId));
  await disconnectManagedMcpOAuthConnection(f.server.id, f.appId, personal!.id);
  const afterSignOut = await connection(personal!.id);
  assert.equal(afterSignOut.authStatus, "needs_auth");
  assert.equal(afterSignOut.authorizedEndpointUrl, null);
  await assert.rejects(runCall(), { code: "managed_mcp_login_required", waitsOnPersonalOwner: true });
  assert.equal((await notices(personal!.id)).length, 2, "no sign-in-again notice after deliberate sign-out");
  // Taken back: nothing is assigned any more, so the shared default applies again.
  await db.delete(managedMcpPersonalGrants).where(eq(managedMcpPersonalGrants.connectionId, personal!.id));
  await runCall();

  // 4) Endpoint-change needs_auth (authorizedEndpointUrl still set): notifies owner with address-changed reason.
  const movedId = randomUUID();
  await notifyMcpConnectionNeedsSignIn({
    trigger: "admission", serverId: f.server.id, mcpServerId: f.appId,
    connection: {
      id: movedId, authStatus: "needs_auth", authorizedEndpointUrl: ENDPOINT, credentialVersion: 1,
      isServerDefault: false, createdByUserId: f.member.id, ownerKind: "personal", ownerUserId: f.member.id,
    },
  });
  const movedNotices = await notices(movedId);
  assert.deepEqual(receivers(movedNotices), [f.member.id]);
  assert.match((movedNotices[0]!.payload as { body: string }).body, /address changed/u);

  // 5) Owner turned into a guest or removed from the Server: zero notices (never falls back to Server owners).
  await seedBoundGuest({ serverId: f.server.id, userId: f.member.id });
  const guestConnId = randomUUID();
  const guestConn = {
    id: guestConnId, authStatus: "expired", authorizedEndpointUrl: ENDPOINT, credentialVersion: 1,
    isServerDefault: false, createdByUserId: f.member.id, ownerKind: "personal" as const, ownerUserId: f.member.id,
  };
  await notifyMcpConnectionNeedsSignIn({ trigger: "oauth_write", serverId: f.server.id, mcpServerId: f.appId, connection: guestConn });
  assert.equal((await notices(guestConnId)).length, 0, "guest owner gets no notice, nor do server owners");
  // If that guest is promoted back to member, the memo didn't permanently suppress their notice.
  await db.update(serverMembers).set({ role: "member", guestChannelId: null }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.member.id)));
  await notifyMcpConnectionNeedsSignIn({ trigger: "admission", serverId: f.server.id, mcpServerId: f.appId, connection: guestConn });
  assert.deepEqual(receivers(await notices(guestConnId)), [f.member.id], "promoted back to member receives the notice");

  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.member.id)));
  const departedConnId = randomUUID();
  await notifyMcpConnectionNeedsSignIn({
    trigger: "oauth_write", serverId: f.server.id, mcpServerId: f.appId,
    connection: {
      id: departedConnId, authStatus: "expired", authorizedEndpointUrl: ENDPOINT, credentialVersion: 1,
      isServerDefault: false, createdByUserId: f.member.id, ownerKind: "personal", ownerUserId: f.member.id,
    },
  });
  assert.equal((await notices(departedConnId)).length, 0, "departed owner gets no notice, nor do server owners");

  // 6) Retired admin does not soak up a shared Connection notice (falls back to live owner).
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.admin.id));
  const retiredSignerConnId = randomUUID();
  await notifyMcpConnectionNeedsSignIn({
    trigger: "admission", serverId: f.server.id, mcpServerId: f.appId,
    connection: {
      id: retiredSignerConnId, authStatus: "expired", authorizedEndpointUrl: ENDPOINT, credentialVersion: 1,
      isServerDefault: false, createdByUserId: f.admin.id, ownerKind: "shared", ownerUserId: null,
    },
  });
  assert.deepEqual(receivers(await notices(retiredSignerConnId)), [f.owner.id], "retired admin skipped; live owner notified");
});
