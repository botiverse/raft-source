import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
// The `raftbench` permission belongs only to a registered RaftBench service
// agent, whose key carries exactly read + raftbench (#o11y-alerts:#11). A person
// asking for it on an ordinary agent is refused at issue (400), on both the
// direct mint and the bootstrap token, and nothing is written. Before, the key
// was issued and every request it made was then refused at the auth layer.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { agentBootstrapTokens, agentCredentials, raftbenchServiceAgents, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { issueAgentBootstrapToken, mintAgentCredential } from "../services/agentCredentialService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const MINT_GATES = {
  SLOCK_DEVICE_LOGIN_ENABLED: "true",
  SLOCK_SELF_HOSTED_RUNNER_BOOTSTRAP_ENABLED: "true",
  AGENT_BOOTSTRAP_TOKEN_PEPPER: "test-pepper-test-pepper-test-pepper-0000",
};

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function seedFixture() {
  const suffix = randomUUID();
  const email = `raftbench-scope-${suffix}@slock.test`;
  const [owner] = await getDb().insert(users).values({
    email,
    name: `raftbench-scope-${suffix}`,
    displayName: "Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("RaftBench Scope", `raftbench-scope-${suffix}`, owner!.id);
  const ordinary = await createAgent(server.id, "Ordinary", { runtime: "external", model: "external" });
  const service = await createAgent(server.id, "RaftbenchService", { runtime: "external", model: "external" });
  await getDb().insert(raftbenchServiceAgents).values({ serverId: server.id, agentId: service.id });
  return { ownerId: owner!.id, token: await tokenForHuman(email), serverId: server.id, ordinary: ordinary.id, service: service.id };
}

type Fixture = Awaited<ReturnType<typeof seedFixture>>;

async function post(baseUrl: string, f: Fixture, path: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${f.token}`, "X-Server-Id": f.serverId },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

const mint = (baseUrl: string, f: Fixture, agentId: string, body: Record<string, unknown> = {}) =>
  post(baseUrl, f, `/api/agents/${agentId}/credentials`, body);
const issueBootstrap = (baseUrl: string, f: Fixture, agentId: string, body: Record<string, unknown> = {}) =>
  post(baseUrl, f, `/api/agents/${agentId}/bootstrap-tokens`, body);

async function issuedFor(agentId: string) {
  const db = getDb();
  const credentials = await db.select({ id: agentCredentials.id }).from(agentCredentials).where(eq(agentCredentials.agentId, agentId));
  const tokens = await db.select({ id: agentBootstrapTokens.id }).from(agentBootstrapTokens).where(eq(agentBootstrapTokens.targetAgentId, agentId));
  return credentials.length + tokens.length;
}

test("a person cannot issue the raftbench permission for an ordinary agent: 400 on mint and bootstrap token, nothing written", async ({ app }) => {
  await withEnv(MINT_GATES, async () => {
    const f = await seedFixture();
    for (const scopes of [["read", "raftbench"], ["raftbench"], ["channels", "knowledge", "mcp", "mentions", "reactions", "read", "send", "server", "tasks", "raftbench"]]) {
      for (const res of [await mint(app.baseUrl, f, f.ordinary, { scopes }), await issueBootstrap(app.baseUrl, f, f.ordinary, { scopes })]) {
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.code, "raftbench_scope_not_allowed");
      }
    }
    assert.equal(await issuedFor(f.ordinary), 0, "a refused issue writes nothing");

    // The same agent still gets an ordinary key.
    assert.equal((await mint(app.baseUrl, f, f.ordinary, { scopes: ["read", "send"] })).status, 201);
  });
});

test("a RaftBench service agent's key has exactly read + raftbench; anything else is a 400, not a server error", async ({ app }) => {
  await withEnv(MINT_GATES, async () => {
    const f = await seedFixture();
    for (const body of [{}, { scopes: ["read"] }, { scopes: ["read", "raftbench", "send"] }]) {
      for (const res of [await mint(app.baseUrl, f, f.service, body), await issueBootstrap(app.baseUrl, f, f.service, body)]) {
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.code, "raftbench_service_credential_scope_invalid");
      }
    }
    assert.equal(await issuedFor(f.service), 0);

    const minted = await mint(app.baseUrl, f, f.service, { scopes: ["read", "raftbench"] });
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    assert.deepEqual(minted.body.scopes, ["raftbench", "read"]);
  });
});

test("every issue path below the routes refuses it too: direct mint and bootstrap token in the service", async ({ app: _app }) => {
  await withEnv(MINT_GATES, async () => {
    const f = await seedFixture();
    await assert.rejects(
      mintAgentCredential({ agentId: f.ordinary, scopes: ["read", "raftbench"], issuedVia: "human", createdByUserId: f.ownerId }),
      /raftbench_scope_not_allowed/,
    );
    await assert.rejects(
      issueAgentBootstrapToken({ agentId: f.ordinary, serverId: f.serverId, issuedByUserId: f.ownerId, scopes: ["read", "raftbench"] }),
      /raftbench_scope_not_allowed/,
    );
    assert.equal(await issuedFor(f.ordinary), 0);

    // Provisioning's own mint for a registered service agent is unchanged.
    const service = await mintAgentCredential({ agentId: f.service, scopes: ["read", "raftbench"], issuedVia: "provision", createdByUserId: null, requireExternalRuntime: true });
    assert.deepEqual(service.scopes, ["raftbench", "read"]);
  });
});
