import { tokenForHuman, fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { AGENT_MIGRATION_CAPABILITY, agentMigrateOperationSchema } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentMigrations, agentOperatorEvents, machines, serverMembers, servers, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { __clearAgentMoveAskedForTests, recordAgentMoveAsked } from "../services/agentMoveAsked";
import { beginArrivingTestAgentMigration } from "../test/agentMigrationFixture";
import {
  agentMigrationGeneration,
  completeAgentMigrationAutoStart,
  markAgentMigrationTargetImportArrived,
  recordAgentMigrationSourceWorkspaceArchived,
} from "../services/agentMigrationService";
import { __clearMigrationLandingForTests, noteMigrationLandingEvidence } from "../services/agentMigrationLanding";
import { runtimeAuthService } from "../services/runtimeAuthService";

// #proj-raft-computer:#135 item 4 (Tenny 13b228ca): a move to a Computer where
// the agent's runtime could not answer is refused (409 TARGET_RUNTIME_NOT_READY)
// only for a client that declared it reads the answer, never for `unverified`,
// not when the person moved anyway (recorded with who and when), and not when
// the system asked for the move. Nothing is written when it is refused.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function seedUser(email: string, name: string) {
  const [user] = await getDb().insert(users).values({
    email, name, displayName: name, passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

function authHeaders(token: string, serverId: string) {
  return { Authorization: `Bearer ${token}`, "X-Server-Id": serverId, "Content-Type": "application/json" };
}

test("POST /api/agents/:id/migrate asks the target's preflight and refuses only a preflight-aware start", async ({ app }) => {
  __clearAgentMoveAskedForTests();
  const db = getDb();
  const owner = await seedUser("preflight-owner@slock.test", "preflight-owner");
  const server = await createServer("Preflight", "preflight-srv", owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  const now = new Date();
  const machine = async (name: string) => (await db.insert(machines).values({
    id: randomUUID(), serverId: server.id, userId: owner.id, name, apiKeyHash: `${name}-hash`, runtimes: ["claude"], daemonVersion: "1.25.14", lastHeartbeat: now,
  }).returning())[0]!;
  const source = await machine("pf-source");
  const target = await machine("pf-target");
  let answer: unknown = { kind: "needs_login" };
  const asked: Array<{ machineId: string; runtime: string; model: string | null }> = [];
  const originalOrchestrator = app.app.get("agentOrchestrator") as Record<string, unknown>;
  app.app.set("agentOrchestrator", {
    ...originalOrchestrator,
    getMachineStatus: async () => "online",
    getMachineMigrationTransport: async () => ({ capabilities: [AGENT_MIGRATION_CAPABILITY] }),
    getMachineRuntimeDetection: async () => null,
    sendAgentMigrationTransportLease: async () => undefined,
    runtimePreflight: async (machineId: string, runtime: string, model: string | null) => {
      asked.push({ machineId, runtime, model });
      return answer;
    },
  });
  app.app.set("agentMigrationObjectStoreTransferProvisioner", async () => ({
    provider: "object_store" as const, sessionId: `pf-session-${randomUUID()}`, leaseMs: 60 * 60 * 1000, maxBytes: 123_456,
  }));
  const token = await tokenForHuman(owner.email);
  const migrate = async (agentId: string, body: Record<string, unknown>) => fetch(`${app.baseUrl}/api/agents/${agentId}/migrate`, {
    method: "POST", headers: authHeaders(token, server.id), body: JSON.stringify({ targetComputer: target.id, ...body }),
  });
  const rowsFor = async (agentId: string) => db.select().from(agentMigrations).where(eq(agentMigrations.agentId, agentId));

  // A preflight-aware start (the new web dialog) is refused; nothing is written, the agent stays.
  const refusedAgent = await createAgent(server.id, "pf-refused", { runtime: "claude", model: "sonnet", machineId: source.id });
  const refused = await migrate(refusedAgent.id, { preflight: "v1" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), {
    error: "The agent's runtime is not signed in on the target computer",
    code: "TARGET_RUNTIME_NOT_READY",
    details: { failureReason: "TARGET_RUNTIME_NOT_READY", side: "target", runtime: "claude", computerName: "pf-target", preflight: { kind: "needs_login" } },
  });
  assert.deepEqual(asked.at(-1), { machineId: target.id, runtime: "claude", model: "sonnet" });
  assert.equal((await rowsFor(refusedAgent.id)).length, 0, "no migration row, no lease: the agent keeps running on its source");

  // A client that does not declare it (an older web, the mobile app) moves as before, and is told.
  const oldClient = await migrate(refusedAgent.id, {});
  assert.equal(oldClient.status, 200, await oldClient.clone().text());
  assert.deepEqual((await oldClient.json() as { preflight?: unknown }).preflight, { kind: "needs_login" });
  assert.equal((await rowsFor(refusedAgent.id)).length, 1);

  // "Move anyway": the person's override moves it, recorded with who and when.
  const overrideAgent = await createAgent(server.id, "pf-override", { runtime: "claude", machineId: source.id });
  answer = { kind: "usage_limit", untilMs: Date.now() + 60_000 };
  const overridden = await migrate(overrideAgent.id, { preflight: "v1", preflightOverride: true });
  assert.equal(overridden.status, 200, await overridden.clone().text());
  const [overrideRow] = await rowsFor(overrideAgent.id);
  assert.ok(overrideRow);
  const [event] = await db.select().from(agentOperatorEvents).where(eq(agentOperatorEvents.agentId, overrideAgent.id));
  assert.equal(event?.kind, "migration_started");
  assert.equal(event?.actorUserId, owner.id);
  assert.ok(event?.occurredAt);
  assert.deepEqual(event?.details, {
    fromMachineId: source.id, toMachineId: target.id, migrationRef: overrideRow.supportRef, preflight: "not_ready", preflightOverride: "true",
  }, "the agent's creator reads these events: the answer is collapsed, the real one goes to the trace only");
  // `preflightOverride` without `preflight: "v1"` is not an override (and not a refusal either).
  const stray = await createAgent(server.id, "pf-stray-override", { runtime: "claude", machineId: source.id });
  const strayRes = await migrate(stray.id, { preflightOverride: true });
  assert.equal(strayRes.status, 200);
  const [strayEvent] = await db.select().from(agentOperatorEvents).where(eq(agentOperatorEvents.agentId, stray.id));
  assert.equal((strayEvent?.details as Record<string, string>).preflightOverride, undefined);

  // `unverified` never refuses: a daemon without the capability (no answer) and no stored status.
  const unverifiedAgent = await createAgent(server.id, "pf-unverified", { runtime: "claude", machineId: source.id });
  answer = null;
  const unverified = await migrate(unverifiedAgent.id, { preflight: "v1" });
  assert.equal(unverified.status, 200, await unverified.clone().text());
  assert.deepEqual((await unverified.json() as { preflight?: unknown }).preflight, { kind: "unverified" });
  // An answer the server cannot read is `unverified` too, never a refusal.
  const garbledAgent = await createAgent(server.id, "pf-garbled", { runtime: "claude", machineId: source.id });
  answer = { kind: "needs_login", account: "someone@example.com" };
  const garbled = await migrate(garbledAgent.id, { preflight: "v1" });
  assert.equal(garbled.status, 200);
  assert.deepEqual((await garbled.json() as { preflight?: unknown }).preflight, { kind: "unverified" });

  // Old daemon (no live preflight capability) whose last stored report already says logged_in:
  // omit response.preflight so the web does not pop an "unverified" toast, while keeping the
  // operator event recorded as "unverified" (never promoted to live "usable").
  await runtimeAuthService.recordStatus(target.id, {
    collectedAt: now.toISOString(),
    runtimes: { claude: { kind: "logged_in" } },
  });
  const storedSignedInAgent = await createAgent(server.id, "pf-stored-signed-in", { runtime: "claude", machineId: source.id });
  answer = null;
  const storedSignedInRes = await migrate(storedSignedInAgent.id, { preflight: "v1" });
  assert.equal(storedSignedInRes.status, 200, await storedSignedInRes.clone().text());
  assert.equal((await storedSignedInRes.json() as { preflight?: unknown }).preflight, undefined, "stored logged_in fallback omits preflight toast");
  const [storedSignedInEvent] = await db.select().from(agentOperatorEvents).where(eq(agentOperatorEvents.agentId, storedSignedInAgent.id));
  assert.equal((storedSignedInEvent?.details as Record<string, string>).preflight, "unverified", "stored status stays unverified in audit, never usable");

  // Forced: the Computer's remover or owner asked for the agent to be moved off it.
  const forcedAgent = await createAgent(server.id, "pf-forced", { runtime: "claude", machineId: source.id });
  await recordAgentMoveAsked(forcedAgent.id);
  answer = { kind: "credential_invalid" };
  const forced = await migrate(forcedAgent.id, { preflight: "v1" });
  assert.equal(forced.status, 200, await forced.clone().text());

  // An agent on its own credentials (its own HOME) is not asked about.
  const ownCredsAgent = await createAgent(server.id, "pf-own-creds", { runtime: "claude", machineId: source.id, envVars: { HOME: "/home/agent-own" } });
  const askedBefore = asked.length;
  const ownCreds = await migrate(ownCredsAgent.id, { preflight: "v1" });
  assert.equal(ownCreds.status, 200, await ownCreds.clone().text());
  assert.equal((await ownCreds.json() as { preflight?: unknown }).preflight, undefined, "nothing to say about the target: the web shows no \"couldn't check\"");
  assert.equal(asked.length, askedBefore, "nothing sent to the Computer for it");
});

test("an agent's agent:migrate card cannot carry a preflight override", () => {
  const parsed = agentMigrateOperationSchema.parse({ type: "agent:migrate", suggestedComputer: "box", preflightOverride: true, preflight: "v1" });
  assert.equal("preflightOverride" in parsed, false);
  assert.equal("preflight" in parsed, false);
});

test("a member who may move the agent but not see the target's runtime accounts is told not_ready, never which (Warden ec05ad82)", async ({ app }) => {
  __clearAgentMoveAskedForTests();
  __clearMigrationLandingForTests();
  const db = getDb();
  const owner = await seedUser("preflight-sight-owner@slock.test", "preflight-sight-owner");
  const member = await seedUser("preflight-sight-member@slock.test", "preflight-sight-member");
  const server = await createServer("Preflight sight", "preflight-sight-srv", owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values({ serverId: server.id, userId: member.id, role: "member" });
  const now = new Date();
  const machine = async (name: string) => (await db.insert(machines).values({
    id: randomUUID(), serverId: server.id, userId: owner.id, name, apiKeyHash: `${name}-hash`, runtimes: ["claude"], daemonVersion: "1.25.14", lastHeartbeat: now,
  }).returning())[0]!;
  const source = await machine("sight-source");
  const target = await machine("sight-target");
  let answer: unknown = { kind: "usage_limit", untilMs: Date.now() + 60_000 };
  const originalOrchestrator = app.app.get("agentOrchestrator") as Record<string, unknown>;
  app.app.set("agentOrchestrator", {
    ...originalOrchestrator,
    getMachineStatus: async () => "online",
    getMachineMigrationTransport: async () => ({ capabilities: [AGENT_MIGRATION_CAPABILITY] }),
    getMachineRuntimeDetection: async () => null,
    sendAgentMigrationTransportLease: async () => undefined,
    runtimePreflight: async () => answer,
  });
  app.app.set("agentMigrationObjectStoreTransferProvisioner", async () => ({
    provider: "object_store" as const, sessionId: `sight-session-${randomUUID()}`, leaseMs: 60 * 60 * 1000, maxBytes: 123_456,
  }));
  const memberToken = await tokenForHuman(member.email);
  const ownerToken = await tokenForHuman(owner.email);
  const migrate = async (token: string, agentId: string, body: Record<string, unknown>) => fetch(`${app.baseUrl}/api/agents/${agentId}/migrate`, {
    method: "POST", headers: authHeaders(token, server.id), body: JSON.stringify({ targetComputer: target.id, ...body }),
  });

  // The member created the agent, so may move it; the target is someone else's Computer.
  const agent = await createAgent(server.id, "sight-agent", { runtime: "claude", machineId: source.id, creatorType: "user", creatorId: member.id });
  const refused = await migrate(memberToken, agent.id, { preflight: "v1" });
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.deepEqual(await refused.json(), {
    error: "The agent's runtime cannot answer on the target computer",
    code: "TARGET_RUNTIME_NOT_READY",
    details: { failureReason: "TARGET_RUNTIME_NOT_READY", side: "target", runtime: "claude", computerName: "sight-target", preflight: { kind: "not_ready" } },
  });
  // The server's owner may see them: the reason and the limit's end.
  const ownerRefused = await migrate(ownerToken, agent.id, { preflight: "v1" });
  assert.equal(ownerRefused.status, 409);
  assert.equal(((await ownerRefused.json()) as { details: { preflight: { kind: string } } }).details.preflight.kind, "usage_limit");
  // An older client's 200 says it the same way.
  answer = { kind: "needs_login" };
  const moved = await migrate(memberToken, agent.id, {});
  assert.equal(moved.status, 200, await moved.clone().text());
  assert.deepEqual((await moved.json() as { preflight?: unknown }).preflight, { kind: "not_ready" });

  // After a move marked "can't respond" for a sign-in reason, GET /migration says not_ready to the member, the reason to the owner.
  const moving = await createAgent(server.id, "sight-moved", { runtime: "claude", model: "sonnet", machineId: source.id, creatorType: "user", creatorId: member.id });
  const arriving = await beginArrivingTestAgentMigration({ agentId: moving.id, targetMachineId: target.id, initiatedByUserId: member.id, now });
  await db.update(agentMigrations).set({
    transferSummary: { includedFileCount: 1, includedBytes: 10, excludedRegenerableCount: 0, excludedRegenerableByCategory: { thirdPartyDependencies: 0, caches: 0, buildArtifacts: 0, otherRegenerable: 0 }, keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: false } },
  }).where(eq(agentMigrations.id, arriving.id));
  const archived = await recordAgentMigrationSourceWorkspaceArchived({
    migrationId: arriving.id, migrationGeneration: agentMigrationGeneration(arriving), serverId: server.id, targetMachineId: target.id, now,
  });
  await markAgentMigrationTargetImportArrived({ migrationId: arriving.id, migrationGeneration: archived.migrationGeneration, serverId: server.id, targetMachineId: target.id, now });
  await completeAgentMigrationAutoStart({ migrationId: arriving.id, agentId: moving.id, targetMachineId: target.id, now });
  assert.equal(await noteMigrationLandingEvidence(undefined, { agentId: moving.id, machineId: target.id, evidence: { kind: "cannot_respond", reason: "credential_invalid" } }, {
    emitUpdated: async () => undefined, postNotice: async () => true, seesTargetAccounts: async () => false,
  }), "marked");
  const status = async (token: string) => ((await (await fetch(`${app.baseUrl}/api/agents/${moving.id}/migration`, { headers: authHeaders(token, server.id) })).json()) as { migration: { cannotRespond: string | null } }).migration.cannotRespond;
  assert.equal(await status(memberToken), "not_ready");
  assert.equal(await status(ownerToken), "credential_invalid");
});
