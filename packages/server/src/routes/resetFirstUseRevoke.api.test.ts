// #wg-rbac:#79 step 2 over HTTP: a person's Restart (the real route, which
// writes the reset's row with its bound), then requests with real runner keys
// through the real agent-key middleware. The reset's orchestrator is stubbed
// as one that never sees the stopped launch's exit, so only a first use can
// revoke the old key.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { tokenForHuman, fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agentCredentials, machines, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { placeAgentOnMachine } from "../test/agentMachineFixture";
import { AGENT_RESET_REVOKE_REASON, mintAgentCredential, renewRunnerCredential } from "../services/agentCredentialService";
import { firstUseResetRevokesSettled } from "../services/resetFirstUseRevoke";

const test = createApiTest();

async function seed() {
  const slug = `first-use-${randomUUID().slice(0, 8)}`;
  const [owner] = await getDb().insert(users).values({
    email: `${slug}@slock.test`, name: slug, displayName: slug, passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer(`${slug} server`, `${slug}-server`, owner!.id);
  const agent = await createAgent(server.id, `${slug}-agent`, { runtime: "claude", creatorType: "user", creatorId: owner!.id });
  const [machine] = await getDb().insert(machines).values({ serverId: server.id, userId: owner!.id, name: `${slug}-mac`, apiKeyHash: `${slug}-hash`, runtimes: ["claude"] }).returning();
  await placeAgentOnMachine(agent.id, machine!.id);
  const mint = async () => mintAgentCredential({
    agentId: agent.id, scopes: ["send", "read"], name: `runner:claude:${agent.id.slice(0, 8)}`,
    issuedVia: "computer", issuedByMachineId: machine!.id, createdByUserId: null,
  });
  return { owner: owner!, server, agent, machine: machine!, mint, token: await tokenForHuman(owner!.email) };
}

async function agentApi(baseUrl: string, apiKey: string): Promise<number> {
  const res = await fetch(`${baseUrl}/internal/agent-api`, { headers: { Authorization: `Bearer ${apiKey}` } });
  await res.text();
  // The claim and its revoke run after the response, off the request path.
  await firstUseResetRevokesSettled();
  return res.status;
}

async function revokedReason(credentialId: string): Promise<string | null> {
  const [row] = await getDb().select({ reason: agentCredentials.revokedReason }).from(agentCredentials).where(eq(agentCredentials.id, credentialId));
  return row!.reason;
}

test("after a person's Restart whose exit was not seen, the rebound process's renewed key keeps working; the new launch key's first request revokes the old keys", async ({ app }) => {
  const s = await seed();
  const original = app.app.get("agentOrchestrator");
  app.app.set("agentOrchestrator", { ...original, resetAgent: async () => undefined });
  onTestFinished(() => {
    app.app.set("agentOrchestrator", original);
  });

  const k1 = await s.mint();
  assert.equal(await agentApi(app.baseUrl, k1.apiKey), 200);
  const reset = await fetch(`${app.baseUrl}/api/agents/${s.agent.id}/reset`, {
    method: "POST", headers: { Authorization: `Bearer ${s.token}`, "X-Server-Id": s.server.id, "Content-Type": "application/json" }, body: JSON.stringify({ mode: "restart" }),
  });
  assert.equal(reset.status, 202);

  // Rebound: the old process renews its key and goes on.
  const renewal = await renewRunnerCredential({ agentId: s.agent.id, serverId: s.server.id, machineId: s.machine.id, credentialId: k1.credentialId });
  assert.ok(renewal.ok);
  assert.equal(await agentApi(app.baseUrl, renewal.apiKey), 200);
  assert.equal(await agentApi(app.baseUrl, renewal.apiKey), 200);
  assert.equal(await revokedReason(k1.credentialId), null);
  assert.equal(await revokedReason(renewal.credentialId), null);

  // A new launch's key: its first request completes the reset's revoke.
  const k2 = await s.mint();
  assert.equal(await agentApi(app.baseUrl, k2.apiKey), 200);
  assert.equal(await revokedReason(k1.credentialId), AGENT_RESET_REVOKE_REASON);
  assert.equal(await revokedReason(renewal.credentialId), AGENT_RESET_REVOKE_REASON);
  assert.equal(await agentApi(app.baseUrl, renewal.apiKey), 401, "the old key's renewal no longer works");
  assert.equal(await agentApi(app.baseUrl, k2.apiKey), 200, "the new key does");
});
