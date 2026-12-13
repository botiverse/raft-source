import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { integrationAuditEvents, managedMcpCredentials, managedMcpServers, users } from "../db/schema";
import { createManagedMcpServer } from "./managedMcpService";
import { __setManagedMcpOAuthGatewayForTests, startManagedMcpOAuthConnection } from "./managedMcpOAuthService";
import { completeManagedMcpOAuthCallback } from "./managedMcpConnectionService";
import { getMcpAppView } from "./managedMcpAppService";
import { mcpStoredServerInfo, type McpStoredServerInfo } from "./managedMcpServerSuggestion";
import { mcpAppServerName, nameMcpAppAfterSignIn } from "./managedMcpAppServerName";
import { addMember, createServer } from "./serverService";

const REDIRECT_URL = "https://raft.example.test/api/mcp/oauth/callback";
const HOST = "mcp.tracker.example.test";
const ENDPOINT = `https://${HOST}/mcp`;
const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;

let handshake: McpStoredServerInfo | undefined;

beforeEach(() => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 23).toString("base64");
  handshake = undefined;
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, provider) => {
      await provider.saveCodeVerifier("fake-verifier");
      provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await provider.state!())}`));
      return "REDIRECT";
    },
    complete: async (_endpoint, provider, code) => {
      await provider.saveTokens({ access_token: `access-for-${code}`, token_type: "Bearer" });
    },
    listTools: async (_endpoint, _provider, onServerInfo) => {
      if (handshake) onServerInfo?.(handshake);
      return [{ name: "search", inputSchema: { type: "object" } }, { name: "create_issue", inputSchema: { type: "object" } }];
    },
  });
});

afterEach(() => {
  __setManagedMcpOAuthGatewayForTests(null);
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
});

async function newUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `mcp-09-${label}-${randomUUID()}@slock.test`,
    name: `mcp-09-${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  return user!;
}

/** An OAuth App added by its URL, named by its host as the add flow names it before a sign-in, never signed in. */
async function seed(name = HOST, endpointUrl = ENDPOINT) {
  const owner = await newUser("owner");
  const server = await createServer("mcp-09", `mcp-09-${randomUUID()}`, owner.id);
  const app = await createManagedMcpServer({ serverId: server.id, userId: owner.id, name, authMode: "oauth", endpointUrl });
  await getDb().update(managedMcpServers).set({ sourceKind: "url", toolCatalog: [] }).where(eq(managedMcpServers.id, app.id));
  return { owner, server, appId: app.id };
}

async function appRow(id: string) {
  return (await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, id)))[0]!;
}

async function signIn(f: { owner: { id: string }; server: { id: string }; appId: string }, userId = f.owner.id) {
  const started = await startManagedMcpOAuthConnection({ serverId: f.server.id, userId, mcpServerId: f.appId, redirectUrl: REDIRECT_URL });
  return completeManagedMcpOAuthCallback({ state: new URL(started.authorizationUrl).searchParams.get("state")!, authorizationCode: randomUUID() });
}

async function renames(appId: string) {
  return getDb().select().from(integrationAuditEvents).where(and(eq(integrationAuditEvents.eventType, "mcp_app.renamed"), eq(integrationAuditEvents.targetId, appId)));
}

test("⭐ mcp-09: after the first sign-in an App named by its host takes its server's title, audited; its tools appear", async () => {
  const f = await seed();
  assert.equal((await getMcpAppView(f.server.id, f.appId, f.owner.id)).server.toolCount, 0, "no tools before a sign-in");
  handshake = mcpStoredServerInfo("2025-06-18", { name: "tracker-mcp", title: "Tracker", version: "1" }, undefined);
  await signIn(f);
  const view = await getMcpAppView(f.server.id, f.appId, f.owner.id);
  assert.equal(view.profile.name, "Tracker", "the title, preferred over the name");
  assert.deepEqual(view.server.tools.map((tool) => tool.name), ["search", "create_issue"], "the signed-in handshake's tools are the App's");

  const [event, ...more] = await renames(f.appId);
  assert.equal(more.length, 0);
  assert.equal(event!.serverId, f.server.id);
  assert.deepEqual([event!.actorType, event!.requesterType, event!.requesterId, event!.source, event!.eventCategory], ["system", "human", f.owner.id, "system", "membership"]);
  assert.deepEqual(event!.metadata, { appId: f.appId, appName: "Tracker", previousName: HOST, reason: "server_info" });

  // Once: the name is no longer the host, so a later sign-in with another name changes nothing.
  handshake = mcpStoredServerInfo("2025-06-18", { name: "other-mcp", title: "Other" }, undefined);
  await signIn(f);
  assert.equal((await appRow(f.appId)).name, "Tracker");
  assert.equal((await renames(f.appId)).length, 1);
});

test("mcp-09: serverInfo.name when the server has no title; the host stays when it says nothing usable", async () => {
  const named = await seed();
  handshake = mcpStoredServerInfo("2025-03-26", { name: "Tracker MCP" }, undefined);
  await signIn(named);
  assert.equal((await appRow(named.appId)).name, "Tracker MCP");

  const silent = await seed();
  // Only invisible and direction-changing characters: nothing is left after the cleaning.
  handshake = mcpStoredServerInfo("2025-06-18", { name: "‮​", title: " ⁦ " }, undefined);
  await signIn(silent);
  assert.equal((await appRow(silent.appId)).name, HOST);
  const none = await seed();
  await signIn(none);
  assert.equal((await appRow(none.appId)).name, HOST, "no serverInfo at all");
  assert.equal((await renames(silent.appId)).length + (await renames(none.appId)).length, 0);
});

test("⭐ mcp-09: third-party text is cleaned and capped like any App name before it is used", async () => {
  const f = await seed();
  handshake = mcpStoredServerInfo("2025-06-18", { name: "x", title: `Track‮er\nline two\u0007 ${"y".repeat(200)}` }, undefined);
  await signIn(f);
  const name = (await appRow(f.appId)).name;
  assert.ok(name.startsWith("Tracker line two y"), name);
  assert.equal(Array.from(name).length <= 80, true, "at most an App name's limit");
  assert.doesNotMatch(name, /[\u0000-\u001F\u007F‪-‮⁦-⁩​]/u);
});

test("⭐ mcp-09: a name a person typed or changed is never replaced", async () => {
  const typed = await seed("Our tracker");
  handshake = mcpStoredServerInfo("2025-06-18", { name: "tracker-mcp", title: "Tracker" }, undefined);
  await signIn(typed);
  assert.equal((await appRow(typed.appId)).name, "Our tracker");
  assert.equal((await renames(typed.appId)).length, 0);
});

test("⭐ mcp-09: never a name that reads as Raft or as a recommended App on another host", async () => {
  for (const title of ["Raft", "Official Raft Support", "Rаft Bot" /* Cyrillic а */, "Notion", "N o t i o n", "Nоtion" /* Cyrillic о */]) {
    const f = await seed();
    handshake = mcpStoredServerInfo("2025-06-18", { name: "x-mcp", title }, undefined);
    await signIn(f);
    assert.equal((await appRow(f.appId)).name, HOST, title);
    assert.equal((await renames(f.appId)).length, 0, title);
  }
  // On the recommended App's own host the name is its own.
  const linear = await seed("mcp.linear.app", "https://mcp.linear.app/mcp");
  handshake = mcpStoredServerInfo("2025-06-18", { name: "Linear" }, undefined);
  await signIn(linear);
  assert.equal((await appRow(linear.appId)).name, "Linear");
});

test("mcp-09: another App's name on the Server keeps the host, and the sign-in still completes", async () => {
  const f = await seed();
  await createManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, name: "Tracker", authMode: "oauth", endpointUrl: "https://elsewhere.example.test/mcp" });
  handshake = mcpStoredServerInfo("2025-06-18", { name: "tracker-mcp", title: "Tracker" }, undefined);
  const completion = await signIn(f);
  assert.equal((await appRow(f.appId)).name, HOST);
  const [account] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, completion.connectionId));
  assert.equal(account!.authStatus, "ready");
});

test("mcp-09: only a sign-in by someone who may rename the App, of the App as it still is", async () => {
  const f = await seed();
  const member = await newUser("member");
  await addMember(f.server.id, member.id, "member");
  const app = await appRow(f.appId);
  const serverInfo = mcpStoredServerInfo("2025-06-18", { name: "tracker-mcp", title: "Tracker" }, undefined);
  assert.equal(await nameMcpAppAfterSignIn({ app, serverInfo, signedInByUserId: member.id }), "not_permitted");
  // A sign-in that saw an older configuration (the App moved since) renames nothing.
  await getDb().update(managedMcpServers).set({ configVersion: app.configVersion + 1 }).where(eq(managedMcpServers.id, f.appId));
  assert.equal(await nameMcpAppAfterSignIn({ app, serverInfo, signedInByUserId: f.owner.id }), "changed");
  // A template App keeps the name Raft gave it.
  await getDb().update(managedMcpServers).set({ sourceKind: "template", templateKey: "linear" }).where(eq(managedMcpServers.id, f.appId));
  assert.equal(await nameMcpAppAfterSignIn({ app: await appRow(f.appId), serverInfo, signedInByUserId: f.owner.id }), "not_host_name");
  assert.equal((await appRow(f.appId)).name, HOST);
  // Defensive: a failure inside never escapes to the sign-in.
  const broken = { ...app, endpointUrl: "not a url" };
  assert.equal(await nameMcpAppAfterSignIn({ app: broken, serverInfo, signedInByUserId: f.owner.id }), "not_host_name");
});

test("mcpAppServerName prefers the title and refuses what an App name could not be", () => {
  assert.equal(mcpAppServerName(mcpStoredServerInfo("2025-06-18", { name: "a", title: "A Title" }, undefined)), "A Title");
  assert.equal(mcpAppServerName(mcpStoredServerInfo("2025-06-18", { name: "a" }, undefined)), "a");
  assert.equal(mcpAppServerName({ protocolVersion: "x", name: "bad‮name" }), null, "stored by an older build without the cleaning");
  assert.equal(mcpAppServerName({ protocolVersion: "x", name: "z".repeat(81) }), null);
  assert.equal(mcpAppServerName(null), null);
});

test("mcp-09: a name that reads as another App on the Server keeps the host", async () => {
  const f = await seed();
  await createManagedMcpServer({ serverId: f.server.id, userId: f.owner.id, name: "Tracker", authMode: "oauth", endpointUrl: "https://elsewhere.example.test/mcp" });
  handshake = mcpStoredServerInfo("2025-06-18", { name: "tracker-mcp", title: "Trаcker" /* Cyrillic а */ }, undefined);
  await signIn(f);
  assert.equal((await appRow(f.appId)).name, HOST);
  assert.equal((await renames(f.appId)).length, 0);
});
