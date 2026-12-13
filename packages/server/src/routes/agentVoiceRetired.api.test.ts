/**
 * Regression guard for #wg-live:#68 (retiring holt-live agent voice calls and
 * OAuth `voice/{status,ask,operations}`):
 * 1. All retired call, voice-settings, voice-questions, webhook, and OAuth
 *    voice routes return 404 (even if legacy `agent_voice_v1` rows still exist
 *    in the database).
 * 2. The `"agent:voice"` OAuth scope remains recognized in the catalog as a
 *    retired no-op scope (`defaultAllowed: false`, `publicDiscovery: false`) so
 *    existing apps registered with `"agent:voice"` and live user tokens still
 *    authorize, exchange tokens, and read `/api/oauth/userinfo` without errors.
 * 3. `GET /api/servers/:id/machines` always projects `voiceWorker: false`.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getDb } from "../db/index";
import { agents, featureFlagRules, featureFlags, machines, users } from "../db/schema";
import { createOAuthClient, issueHumanAuthorizationCode } from "../services/oauthService";
import { createServer } from "../services/serverService";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, signInForTest, tokenForHuman } from "../test/integration/credentials";

const test = createApiTest();

async function seedOwnerWithAgent() {
  const suffix = randomUUID();
  const [owner] = await getDb().insert(users).values({
    email: `voice-retired-${suffix}@raft.test`,
    name: `vret-${suffix.slice(0, 8)}`,
    displayName: "Voice Retired Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();

  const server = await createServer("RetiredVoice", `vret-${suffix.slice(0, 8)}`, owner!.id);
  const [machine] = await getDb().insert(machines).values({
    serverId: server.id,
    userId: owner!.id,
    name: `vret-box-${suffix.slice(0, 6)}`,
    apiKeyHash: `hash-${suffix}`,
  }).returning();
  const [agent] = await getDb().insert(agents).values({
    serverId: server.id,
    machineId: machine!.id,
    name: `vret${suffix.slice(0, 6)}`,
    status: "active",
    runtime: "claude",
    model: "sonnet",
    executionMode: "byoc",
    creatorType: "user",
    creatorId: owner!.id,
  }).returning();

  // Even if pre-existing legacy DB rows still enable the retired flags, routes stay gone.
  for (const key of ["agent_voice_v1", "agent_voice_worker_v1"]) {
    await getDb().insert(featureFlags)
      .values({ key, randomizationUnit: "server", salt: "test", defaultEnabled: false })
      .onConflictDoNothing();
    await getDb().insert(featureFlagRules).values({
      id: randomUUID(),
      flagKey: key,
      stage: "server",
      priority: 0,
      decision: "allow",
      values: [server.id],
    });
  }

  return { owner: owner!, server, machine: machine!, agent: agent! };
}

test("retired holt-live voice call, settings, questions, and webhook routes return 404", async ({ app }) => {
  const { owner, server, agent } = await seedOwnerWithAgent();
  const bearer = await tokenForHuman(owner.email);
  const headers = {
    Authorization: `Bearer ${bearer}`,
    "X-Server-Id": server.id,
    "Content-Type": "application/json",
  };
  const callId = randomUUID();

  const checks: Array<[string, string, unknown?]> = [
    ["POST", `/api/agents/${agent.id}/voice/calls`, {}],
    ["POST", `/api/agents/${agent.id}/voice/calls/${callId}/token`, {}],
    ["POST", `/api/agents/${agent.id}/voice/calls/${callId}/hang-up`, {}],
    ["POST", `/api/agents/${agent.id}/voice/calls/${callId}/feedback`, { rating: "good" }],
    ["GET", `/api/agents/${agent.id}/voice-settings`],
    ["PUT", `/api/agents/${agent.id}/voice-settings`, { askable: false, callable: false }],
    ["GET", `/api/agents/${agent.id}/voice-questions`],
  ];

  for (const [method, path, body] of checks) {
    const res = await fetch(`${app.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 404, `${method} ${path} must return 404`);
  }

  const webhook = await fetch(`${app.baseUrl}/api/webhooks/holt-live/calls/${callId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event: "session.ended" }),
  });
  assert.equal(webhook.status, 404, "holt-live call webhook must return 404");
});

test("legacy OAuth apps and tokens carrying retired agent:voice scope keep working while voice routes return 404", async ({ app }) => {
  const { owner, server, agent } = await seedOwnerWithAgent();
  const { client, clientSecret } = await createOAuthClient({
    serverId: server.id,
    createdByUserId: owner.id,
    clientId: `legacy-voice-${randomUUID().slice(0, 8)}`,
    vouchAsCreator: true,
    name: "Legacy Voice Client",
    returnUrl: "https://legacy-voice.example.test/callback",
    allowedScopes: ["openid", "profile", "agent:voice"],
  });

  // Issuing and exchanging an authorization code that still includes `agent:voice` must not fail.
  const { code } = await issueHumanAuthorizationCode({
    clientKey: client.clientId,
    userId: owner.id,
    serverId: server.id,
    returnUrl: client.returnUrl!,
    scopes: ["openid", "profile", "agent:voice"],
    approverSessionFamilyId: (await signInForTest(owner.id)).familyId,
  });

  const tokenRes = await fetch(`${app.baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${client.clientId}:${clientSecret}`).toString("base64")}`,
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code,
      redirect_uri: client.returnUrl,
    }),
  });
  const tokenBody = await tokenRes.json() as { access_token?: string; scope?: string };
  assert.equal(tokenRes.status, 200, JSON.stringify(tokenBody));
  assert.ok(tokenBody.access_token, "expected access_token for legacy agent:voice grant");
  assert.ok(tokenBody.scope?.split(/\s+/).includes("agent:voice"), `expected scope preserved: ${tokenBody.scope}`);

  // Existing token with `agent:voice` still authenticates cleanly at /userinfo.
  const userinfo = await fetch(`${app.baseUrl}/api/oauth/userinfo`, {
    headers: { Authorization: `Bearer ${tokenBody.access_token}` },
  });
  assert.equal(userinfo.status, 200);
  const info = await userinfo.json() as { sub?: string };
  assert.equal(info.sub, owner.id);

  // Retired OAuth voice endpoints return 404 on both root and server-scoped mounts.
  for (const prefix of ["", `/oidc/${server.slug}`]) {
    const routes: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [
      { method: "POST", path: `${prefix}/api/oauth/agents/${agent.id}/voice/status`, body: {} },
      { method: "POST", path: `${prefix}/api/oauth/agents/${agent.id}/voice/ask`, body: { question: "hello" } },
      { method: "GET", path: `${prefix}/api/oauth/agents/${agent.id}/voice/operations/${randomUUID()}` },
    ];
    for (const { method, path, body } of routes) {
      const init: RequestInit = {
        method,
        headers: {
          Authorization: `Bearer ${tokenBody.access_token}`,
          "Content-Type": "application/json",
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      };
      const res = await fetch(`${app.baseUrl}${path}`, init);
      assert.equal(res.status, 404, `${method} ${path} must return 404`);
    }
  }

  // Public OIDC discovery must not advertise the retired scope.
  const discovery = await fetch(`${app.baseUrl}/api/oauth/.well-known/openid-configuration`);
  assert.equal(discovery.status, 200);
  const doc = await discovery.json() as { scopes_supported?: string[] };
  assert.ok(!doc.scopes_supported?.includes("agent:voice"), "discovery must not advertise retired agent:voice scope");
});

test("GET /api/servers/:id/machines projects voiceWorker as false even if legacy flag is enabled", async ({ app }) => {
  const { owner, server, machine } = await seedOwnerWithAgent();
  const existing = app.app.get("agentOrchestrator") as Record<string, unknown>;
  app.app.set("agentOrchestrator", {
    ...existing,
    getMachineStatus: async () => "online",
  });

  const bearer = await tokenForHuman(owner.email);
  const res = await fetch(`${app.baseUrl}/api/servers/${server.id}/machines`, {
    headers: { Authorization: `Bearer ${bearer}`, "X-Server-Id": server.id },
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { machines: Array<{ id: string; voiceWorker?: boolean }> };
  const row = body.machines.find((m) => m.id === machine.id);
  assert.ok(row, "expected machine row");
  assert.equal(row.voiceWorker, false);
});
