// #proj-o11y:#48 at the agent-api middleware: a revoked or unknown key gets a
// 401 with a stable code; after `limit` such refusals the key gets 429 with
// Retry-After and no lookup; once the block ends it is looked up again. An
// expired key keeps its renew code and is never counted or cached.
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { getDb } from "../db/index";
import { agentCredentials, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { AGENT_API_KEY_HMAC_SECRET_ENV, mintAgentCredential } from "../services/agentCredentialService";
import {
  InMemoryAgentCredentialRefusalStore,
  setAgentCredentialRefusalGuardForTests,
} from "../services/agentCredentialRefusalGuard";

const test = createApiTest();
const LIMITS = { limit: 3, windowSeconds: 600, blockSeconds: 600, verdictCacheSeconds: 60 };

let now = 1_000_000_000;
const advance = (seconds: number) => { now += seconds * 1000; };

beforeEach(() => {
  vi.stubEnv(AGENT_API_KEY_HMAC_SECRET_ENV, "agent-api-key-hmac-test-secret-0123456789");
  setAgentCredentialRefusalGuardForTests(new InMemoryAgentCredentialRefusalStore(() => now), LIMITS);
});

afterEach(() => {
  setAgentCredentialRefusalGuardForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function mintKey() {
  const suffix = randomUUID();
  const [owner] = await getDb().insert(users).values({
    email: `refusal-guard-${suffix}@slock.test`,
    name: `refusal-guard-${suffix}`,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const server = await createServer("Refusal Guard", `refusal-guard-${suffix}`, owner!.id);
  const agent = await createAgent(server.id, "RefusalGuardExt", { runtime: "external", model: "external" });
  return mintAgentCredential({ agentId: agent.id, scopes: ["read"], issuedVia: "human", createdByUserId: owner!.id, name: "guard" });
}

async function call(baseUrl: string, apiKey: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/history?channel=%23none`, { headers: { Authorization: `Bearer ${apiKey}` } });
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() as { code?: string; error?: string } };
}

test("a revoked key: 401 agent_credential_revoked, then 429 with Retry-After without a lookup, then looked up again", async ({ app }) => {
  const minted = await mintKey();
  const setRevoked = (revokedAt: Date | null) =>
    getDb().update(agentCredentials).set({ revokedAt, revokedReason: revokedAt ? "test" : null }).where(eq(agentCredentials.id, minted.credentialId));
  await setRevoked(new Date());

  const first = await call(app.baseUrl, minted.apiKey);
  assert.equal(first.status, 401);
  assert.equal(first.body.code, "agent_credential_revoked");
  assert.equal(first.body.error, "This agent's credential was revoked. Stop until this agent is restarted or re-linked by its owner: until then, do not run any Raft command or call this API; retrying will not help.");

  // Proof that nothing is looked up from here: the row is live again, yet the
  // cached verdict and then the block still answer.
  await setRevoked(null);
  for (let i = 0; i < 2; i += 1) assert.equal((await call(app.baseUrl, minted.apiKey)).body.code, "agent_credential_revoked", "cached: no lookup");

  const blocked = await call(app.baseUrl, minted.apiKey);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retryAfter, "600");
  assert.equal(blocked.body.code, "agent_credential_refusals_limited");
  assert.equal(blocked.body.error, "This agent's credential was refused too many times in a row and is not checked for a while. Stop until this agent is restarted or re-linked by its owner: until then, do not run any Raft command or call this API; retrying will not help.");
  advance(300);
  assert.equal((await call(app.baseUrl, minted.apiKey)).retryAfter, "300", "blocked: no lookup");

  await setRevoked(new Date());
  advance(300);
  const after = await call(app.baseUrl, minted.apiKey);
  assert.equal(after.status, 401, "after the block the key is looked up again");
  assert.equal(after.body.code, "agent_credential_revoked");
  await setRevoked(null);
  assert.notEqual((await call(app.baseUrl, minted.apiKey)).status, 429, "one refusal after the block does not block again");
});

test("an unknown key: 401 agent_credential_unknown; another key is counted apart", async ({ app }) => {
  const minted = await mintKey();
  const unknown = `${minted.apiKey.slice(0, -1)}${minted.apiKey.at(-1) === "0" ? "1" : "0"}`;
  for (let i = 0; i < LIMITS.limit; i += 1) {
    const refused = (await call(app.baseUrl, unknown)).body;
    assert.equal(refused.code, "agent_credential_unknown");
    assert.equal(refused.error, "The server does not know this agent's credential. Stop until this agent is restarted or re-linked by its owner: until then, do not run any Raft command or call this API; retrying will not help.");
  }
  assert.equal((await call(app.baseUrl, unknown)).status, 429);
  // Same prefix, live key: not blocked by the wrong key's refusals.
  assert.notEqual((await call(app.baseUrl, minted.apiKey)).status, 429);
  assert.notEqual((await call(app.baseUrl, minted.apiKey)).status, 401);
});

test("an expired key keeps agent_credential_expired and is never counted or cached", async ({ app }) => {
  const minted = await mintKey();
  await getDb().update(agentCredentials).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(agentCredentials.id, minted.credentialId));
  for (let i = 0; i < LIMITS.limit * 2; i += 1) {
    const res = await call(app.baseUrl, minted.apiKey);
    assert.equal(res.status, 401);
    assert.equal(res.body.code, "agent_credential_expired");
  }
});
