/**
 * Retired runtimes (old Kimi CLI, Gemini CLI, Copilot CLI): the agent list
 * says `blockedReason: "runtime_retired"` (the web's "Retired" status and its
 * Change runtime), a person's Start is refused with that code before it
 * reaches the orchestrator (leading with updating the Computer when it is too
 * old to offer Kimi Code), and other agents read why it can't start.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tokenForHuman, fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { machines, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { findServerInfoAgentSummaryByName } from "./internal";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function seedFixture() {
  const suffix = randomUUID();
  const [owner] = await getDb().insert(users).values({
    email: `retired-owner-${suffix}@slock.test`,
    name: `retired-owner-${suffix}`,
    displayName: "owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Retired Runtimes", `retired-${suffix.slice(0, 8)}`, owner!.id);
  const [machine] = await getDb().insert(machines).values({
    serverId: server.id,
    userId: owner!.id,
    name: `box-${suffix.slice(0, 6)}`,
    apiKeyHash: `box-${suffix}-hash`,
    runtimes: ["kimi", "copilot", "gemini", "kimi-sdk", "codex"],
    daemonVersion: "0.72.7",
    lastHeartbeat: new Date(),
  }).returning();
  // A 0.61-era Computer: it reports the old Kimi CLI and no Kimi Code.
  const [oldMachine] = await getDb().insert(machines).values({
    serverId: server.id,
    userId: owner!.id,
    name: `old-box-${suffix.slice(0, 6)}`,
    apiKeyHash: `old-box-${suffix}-hash`,
    runtimes: ["kimi", "claude"],
    daemonVersion: "0.61.1",
    lastHeartbeat: new Date(),
  }).returning();
  const agentOn = (runtime: string, machineId = machine!.id) => createAgent(server.id, `${runtime}-${randomUUID().slice(0, 6)}`, { runtime, creatorType: "user", creatorId: owner!.id, machineId });
  return {
    server,
    kimiOnOldComputer: await agentOn("kimi", oldMachine!.id),
    kimi: await agentOn("kimi"),
    gemini: await agentOn("gemini"),
    copilot: await agentOn("copilot"),
    kimiCode: await agentOn("kimi-sdk"),
    token: await tokenForHuman(owner!.email),
  };
}

const headers = (token: string, serverId: string) => ({ Authorization: `Bearer ${token}`, "X-Server-Id": serverId, "Content-Type": "application/json" });

test("GET /api/agents: an agent on a retired runtime reads runtime_retired; Kimi Code does not", async ({ app }) => {
  const fx = await seedFixture();
  const res = await fetch(`${app.baseUrl}/api/agents`, { headers: headers(fx.token, fx.server.id) });
  assert.equal(res.status, 200);
  const byId = new Map((await res.json() as Array<{ id: string; blockedReason?: string | null }>).map((entry) => [entry.id, entry]));
  for (const agent of [fx.kimi, fx.gemini, fx.copilot, fx.kimiOnOldComputer]) assert.equal(byId.get(agent.id)?.blockedReason, "runtime_retired", agent.runtime);
  assert.equal(byId.get(fx.kimiCode.id)?.blockedReason, null);
});

test("POST /agents/:id/start: a retired runtime is refused with runtime_retired and never reaches the orchestrator", async ({ app }) => {
  const fx = await seedFixture();
  const orchestrator = app.app.get("agentOrchestrator") as { startAgent: (agentId: string) => Promise<unknown> };
  const original = orchestrator.startAgent;
  const started: string[] = [];
  orchestrator.startAgent = async (agentId: string) => {
    started.push(agentId);
    return { outcome: "dispatched" };
  };
  try {
    const refused = await fetch(`${app.baseUrl}/api/agents/${fx.kimi.id}/start`, { method: "POST", headers: headers(fx.token, fx.server.id) });
    assert.equal(refused.status, 409);
    const body = await refused.json() as { code: string; error: string };
    assert.equal(body.code, "runtime_retired");
    assert.match(body.error, /^Kimi CLI is no longer supported, so this agent can't start\./);
    const tooOld = await fetch(`${app.baseUrl}/api/agents/${fx.kimiOnOldComputer.id}/start`, { method: "POST", headers: headers(fx.token, fx.server.id) });
    assert.equal(tooOld.status, 409);
    const tooOldBody = await tooOld.json() as { code: string; error: string };
    assert.equal(tooOldBody.code, "runtime_retired");
    assert.match(tooOldBody.error, /Its Computer is too old to run Kimi Code: update the Computer first, then switch the runtime/);
    assert.deepEqual(started, [], "nothing reached the orchestrator");
  } finally {
    orchestrator.startAgent = original;
  }
});

test("what another agent reads about it (raft user info, server info): it can't start, who fixes it, and that what it is sent waits", async ({ app: _app }) => {
  const fx = await seedFixture();
  const copilot = await findServerInfoAgentSummaryByName(fx.server.id, fx.copilot.name);
  assert.equal(copilot?.summary.activity, "offline");
  assert.equal(
    copilot?.summary.activityDetail,
    `@${fx.copilot.name} can't start: Copilot CLI is no longer supported. Its owner has to switch its runtime; until then, what you send waits unread.`,
  );
  const kimiCode = await findServerInfoAgentSummaryByName(fx.server.id, fx.kimiCode.name);
  assert.equal(kimiCode?.summary.activityDetail, "");
});
