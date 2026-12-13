import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { agents, machines, oauthAppPermissionRevisions, oauthClientInstalls, oauthClients } from "../db/schema";
import { createManagedAppBot } from "../services/appBotIdentityService";
import { createAgent } from "../services/agentService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { createOAuthClient } from "../services/oauthService";
import type { LiveActivityReading, LiveActivityTarget } from "../services/agentOrchestrator";

const test = createApiTest({ skipAuthRateLimit: true });

type Reader = { readLiveActivities: (targets: readonly LiveActivityTarget[]) => Promise<Map<string, LiveActivityReading>> };
type DirectoryEntry = { id: string; status: string; activity: LiveActivityReading | null } & Record<string, unknown>;

// #proj-runtime:#129: each App Installation Directory entry carries a
// read-only, best-effort `activity`: the live reading while `status` is
// `active`, `null` otherwise; any failed read is `unknown` and the read is 200.
test("directory entries carry activity: live reading while active, null otherwise, unknown when the read fails", async ({ app, db, seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const suffix = randomUUID().slice(0, 8);
  const client = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Activity fixture", clientId: `activity-${suffix}` });
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: ["agent"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["agent"], outboundCurrentEvents: [], enableBot: true }).where(eq(oauthClients.id, client.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["agent"], grantRevision: 1, botGrant: "granted" }).returning();
  const credential = await mintAppInstallationCredential({ clientId: client.client.id, installationId: install!.id, requestedGroups: ["agent"] });
  assert.ok(credential);

  const [machine] = await db.insert(machines).values({ serverId: server.id, userId: owner.id, name: `activity-${suffix}`, apiKeyHash: `activity-${suffix}`, runtimes: ["claude"] }).returning();
  const runtimeError = { message: "boom", at: new Date().toISOString(), actionRequired: false };
  const make = async (name: string, status: "active" | "inactive" | "stopped", fields: Partial<typeof agents.$inferInsert> = {}) => {
    const agent = await createAgent(server.id, `${name}-${suffix}`, { creatorType: "user", creatorId: owner.id });
    await db.update(agents).set({ status, machineId: machine!.id, ...fields }).where(eq(agents.id, agent.id));
    return agent.id;
  };
  const busy = await make("busy", "active");
  const idle = await make("idle", "active");
  const unread = await make("unread", "active");
  const errored = await make("errored", "active", { lastRuntimeError: runtimeError });
  const inactive = await make("inactive", "inactive");
  const stopped = await make("stopped", "stopped");
  const bot = await createManagedAppBot(db, { installId: install!.id, serverId: server.id });
  await db.update(agents).set({ status: "active" }).where(eq(agents.id, bot.agentId));

  const orchestrator = app.app.get("agentOrchestrator") as Reader;
  const calls: LiveActivityTarget[][] = [];
  orchestrator.readLiveActivities = async (targets) => {
    calls.push([...targets]);
    // What the orchestrator answers; it never sees an agent that is not active.
    return new Map(targets.map((target) => [target.id, target.id === busy ? "busy" : target.id === idle ? "idle" : "unknown"]));
  };

  const list = async () => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/agents`, { headers: { Authorization: `Bearer ${credential.token}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    const body = await res.json() as { agents: DirectoryEntry[] };
    return new Map(body.agents.map((entry) => [entry.id, entry]));
  };
  const readOne = async (agentId: string) => {
    const res = await fetch(`${app.baseUrl}/api/app-installation/agents/${agentId}`, { headers: { Authorization: `Bearer ${credential.token}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    return (await res.json() as { agent: DirectoryEntry }).agent;
  };

  const expected = new Map<string, [string, LiveActivityReading | null]>([
    [busy, ["active", "busy"]],
    [idle, ["active", "idle"]],
    [unread, ["active", "unknown"]],
    [errored, ["active", "unknown"]],
    [bot.agentId, ["active", "unknown"]],
    [inactive, ["inactive", null]],
    [stopped, ["stopped", null]],
  ]);
  const entries = await list();
  for (const [id, [status, activity]] of expected) {
    const entry = entries.get(id);
    assert.ok(entry, `${id} listed`);
    assert.equal(entry.status, status, "status is the lifecycle row, untouched by the activity read");
    assert.equal(entry.activity, activity);
    assert.equal("liveMachineId" in entry || "liveRuntimeError" in entry || "machine_id" in entry, false, "no internal read fields leak");
  }

  // One batched read for the whole list, only for active agents, with the row's machine and runtime error.
  assert.equal(calls.length, 1);
  const targets = new Map(calls[0]!.map((target) => [target.id, target]));
  assert.deepEqual([...targets.keys()].sort(), [busy, idle, unread, errored, bot.agentId].sort());
  assert.equal(targets.get(busy)!.machineId, machine!.id);
  assert.equal(targets.get(bot.agentId)!.machineId, null);
  assert.equal(targets.get(errored)!.lastRuntimeError?.message, "boom");

  // The single read answers the same activity as its list entry; a non-active agent is not read at all.
  calls.length = 0;
  assert.equal((await readOne(busy)).activity, "busy");
  assert.equal((await readOne(idle)).activity, "idle");
  assert.equal((await readOne(stopped)).activity, null);
  assert.deepEqual(calls.map((batch) => batch.map((target) => target.id)), [[busy], [idle]]);

  // A failed live read: every active agent reads unknown, nothing else changes, still 200.
  orchestrator.readLiveActivities = async () => { throw new Error("redis down"); };
  const degraded = await list();
  for (const [id, [status, activity]] of expected) {
    assert.equal(degraded.get(id)!.status, status);
    assert.equal(degraded.get(id)!.activity, activity === null ? null : "unknown");
  }
  assert.equal((await readOne(busy)).activity, "unknown");

  // `/agents/:agentId/status` stays `{ active }` only.
  const statusRes = await fetch(`${app.baseUrl}/api/app-installation/agents/${busy}/status`, { headers: { Authorization: `Bearer ${credential.token}` } });
  assert.equal(statusRes.status, 200);
  assert.deepEqual(Object.keys(await statusRes.json() as object), ["active"]);
});
