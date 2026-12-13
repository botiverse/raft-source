/**
 * Worker v1 step 2: `workerRuntimes` (shared WorkerRuntimesFeature) rides the
 * per-machine server features beside `workerV1`, in agent:start and in the
 * `server:features` answer alike. `serverAllows` is what a new agent may take
 * on this Server AND what this machine would run on its OAR host (the
 * agent:start decision: capabilities and `agent_runtime_oar_*` flags);
 * `ownerTurnedOn` is the Computer owner's list (a seam, empty until the
 * Computer page can set it). Real DB rows and the real flag evaluation; only
 * the machine socket is stubbed.
 */
import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";

import {
  DAEMON_CAPABILITY_AGENT_CONFIG_PUSH,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CLAUDE,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI,
  pickAgentServerFeatures,
  WORKER_V1_FEATURE_FLAG_KEY,
  type ServerToMachineMessage,
} from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { eq } from "drizzle-orm";
import { agents, machines, serverMembers, servers, users } from "../db/schema";
import { AgentOrchestrator } from "./agentOrchestrator";
import { __setFlagReadCacheTtlForTests, clearFlagReadCache, FLAG_READ_CACHE_TTL_MS } from "./featureFlagReadCache";
import { AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS, createFeatureFlag, updateFeatureFlag } from "./featureFlagService";
import { __setComputerOwnerNameCacheTtlForTests, clearComputerOwnershipOf, COMPUTER_OWNER_CACHE_KEY, setComputerOwner } from "./computerOwnerService";
import { forgetCachedFlags, onCachedFlagForgotten } from "./featureFlagReadCache";

afterEach(async () => {
  await closeTestDatabase();
});

class CapturingOrchestrator extends AgentOrchestrator {
  readonly starts: Array<Extract<ServerToMachineMessage, { type: "agent:start" }>> = [];
  readonly featureAnswers: Array<Extract<ServerToMachineMessage, { type: "server:features" }>> = [];
  readonly sent: ServerToMachineMessage[] = [];
  turnedOn: string[] = [];
  flagBatches = 0;
  failFlagReads = false;

  protected override async sendToMachine(_machineId: string, msg: ServerToMachineMessage): Promise<boolean> {
    this.sent.push(msg);
    if (msg.type === "agent:start") this.starts.push(msg);
    if (msg.type === "server:features") this.featureAnswers.push(msg);
    return true;
  }

  protected override async workerRuntimesTurnedOn(): Promise<string[]> {
    return this.turnedOn;
  }

  protected override async persistMachineCapabilities(): Promise<void> {}

  protected override async readWorkerRuntimeFlagBatch(serverId: string, keys: readonly string[]): Promise<Map<string, boolean>> {
    this.flagBatches++;
    if (this.failFlagReads) throw new Error("flag store unavailable");
    return super.readWorkerRuntimeFlagBatch(serverId, keys);
  }
}

async function seed(slug: string) {
  const db = getDb();
  const [owner] = await db.insert(users).values({ email: `${slug}@example.com`, name: `Owner ${slug}`, passwordHash: "hash", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "Workers", slug, ownerId: owner!.id }).returning();
  await db.insert(serverMembers).values({ serverId: server!.id, userId: owner!.id, role: "owner" });
  const [machine] = await db.insert(machines).values({ serverId: server!.id, userId: owner!.id, name: "worker-mac", apiKeyHash: `hash-${slug}` }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server!.id,
    name: "parent",
    status: "inactive",
    runtime: "claude",
    model: "sonnet",
    executionMode: "byoc",
    machineId: machine!.id,
  }).returning();
  return { server: server!, machine: machine!, agent: agent! };
}

function bindMachine(orchestrator: AgentOrchestrator, machineId: string, serverId: string, capabilities: readonly string[], runtimes: readonly string[] = ["claude", "codex", "pi"]): Array<Record<string, unknown>> {
  const sent: Array<Record<string, unknown>> = [];
  (orchestrator as any).machineConnections.set(machineId, {
    ws: { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) },
    replicaGeneration: 1,
    machineId,
    serverId,
    principalKind: "computer",
    connectionEpochId: `epoch-${machineId}`,
    heartbeatTimer: null,
    runtimeAccountUsageTimer: null,
    lastPong: Date.now(),
    lastIngressAt: Date.now(),
    daemonVersion: "1.25.18",
    capabilities: new Set<string>(capabilities),
    runtimes: [...runtimes],
    migrationTransport: null,
    shutdownIntent: null,
    computerVersion: "1.25.18",
  });
  return sent;
}

const OAR_CAPABLE = [DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CLAUDE, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI];

/** agent:start's config and the `server:features` answer to the same machine right after. */
async function startAndAsk(slug: string, options: { capabilities?: readonly string[]; turnedOn?: string[] } = {}) {
  const seeded = await seed(slug);
  const orchestrator = new CapturingOrchestrator();
  orchestrator.turnedOn = options.turnedOn ?? [];
  try {
    bindMachine(orchestrator, seeded.machine.id, seeded.server.id, options.capabilities ?? OAR_CAPABLE);
    assert.equal((await orchestrator.startAgent(seeded.agent.id)).outcome, "dispatched");
    await orchestrator.handleMachineMessage(seeded.machine.id, { type: "server:features:request", requestId: "req-1" });
    assert.equal(orchestrator.featureAnswers.length, 1);
    const ask = async () => {
      await orchestrator.handleMachineMessage(seeded.machine.id, { type: "server:features:request", requestId: `req-${orchestrator.featureAnswers.length + 1}` });
      return orchestrator.featureAnswers.at(-1)!.features;
    };
    return { config: orchestrator.starts[0]!.config, answer: orchestrator.featureAnswers[0]!.features, ask, done: () => orchestrator.shutdown() };
  } catch (error) {
    await orchestrator.shutdown();
    throw error;
  }
}

test("workerRuntimes: absent while worker_v1 is off", async ({ db: _db }) => {
  await createFeatureFlag({ key: AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.claude, randomizationUnit: "server", defaultEnabled: true });
  const run = await startAndAsk("wr-off");
  try {
    assert.equal(run.config.workerV1, undefined);
    assert.equal("workerRuntimes" in run.config, false);
    assert.equal("workerRuntimes" in run.answer, false);
  } finally {
    await run.done();
  }
});

test("workerRuntimes: the runtimes a new agent may take that this machine runs on its OAR host, the same in agent:start and server:features; none turned on yet", async ({ db: _db }) => {
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  await createFeatureFlag({ key: AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.claude, randomizationUnit: "server", defaultEnabled: true });
  const run = await startAndAsk("wr-on");
  try {
    const feature = run.config.workerRuntimes!;
    assert.ok(feature, "sent beside workerV1");
    assert.ok(feature.serverAllows.includes("claude"), "its flag on and the capability");
    assert.ok(feature.serverAllows.includes("codex"), "Codex needs only runtime-host:oar:codex");
    assert.ok(feature.serverAllows.includes("pi"), "Pi needs only runtime-host:oar:pi (#proj-runtime:#124)");
    assert.equal(feature.serverAllows.includes("grok"), false, "no runtime-host:oar:grok on this machine");
    assert.deepEqual(feature.serverAllows, [...feature.serverAllows].sort());
    assert.deepEqual(feature.ownerTurnedOn, []);
    assert.equal(feature.owner, null, "a Public Computer: no Owner");
    assert.deepEqual(run.answer.workerRuntimes, feature, "the answer is what agent:start carried");
    assert.deepEqual(run.answer, pickAgentServerFeatures(run.config));

    // A flag turned off withdraws it from the next answer (a flag change already tells the machine to ask).
    await updateFeatureFlag(AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.claude, { defaultEnabled: false });
    const after = await run.ask();
    assert.equal(after.workerRuntimes!.serverAllows.includes("claude"), false);
    assert.ok(after.workerRuntimes!.serverAllows.includes("codex"));
  } finally {
    await run.done();
  }
});

test("workerRuntimes: a Computer without runtime-host:oar allows none", async ({ db: _db }) => {
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const run = await startAndAsk("wr-no-oar", { capabilities: [] });
  try {
    assert.deepEqual(run.config.workerRuntimes, { serverAllows: [], ownerTurnedOn: [], owner: null });
  } finally {
    await run.done();
  }
});

test("workerRuntimes: the owner's list as the seam gives it, sorted and de-duplicated, even a runtime the Server does not allow", async ({ db: _db }) => {
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const run = await startAndAsk("wr-owner", { turnedOn: ["grok", "codex", "grok"] });
  try {
    assert.deepEqual(run.config.workerRuntimes!.ownerTurnedOn, ["codex", "grok"]);
    assert.equal(run.config.workerRuntimes!.serverAllows.includes("grok"), false, "the daemon tells the two apart: not allowed here, not the owner's to change");
  } finally {
    await run.done();
  }
});

test("workerRuntimes: names the Computer's Owner by handle while they are a member, else Public", async ({ db: _db }) => {
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const seeded = await seed("wr-owned");
  await getDb().update(users).set({ name: "alice" }).where(eq(users.id, seeded.server.ownerId));
  await getDb().update(machines).set({ ownerUserId: seeded.server.ownerId }).where(eq(machines.id, seeded.machine.id));
  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE);
    assert.equal((await orchestrator.startAgent(seeded.agent.id)).outcome, "dispatched");
    assert.deepEqual(orchestrator.starts[0]!.config.workerRuntimes!.owner, { name: "alice" });
    // No longer a member: Public on read, as the Computer list shows it.
    await getDb().delete(serverMembers).where(eq(serverMembers.userId, seeded.server.ownerId));
    await orchestrator.handleMachineMessage(seeded.machine.id, { type: "server:features:request", requestId: "req-owner" });
    assert.equal(orchestrator.featureAnswers.at(-1)!.features.workerRuntimes!.owner, null);
  } finally {
    await orchestrator.shutdown();
  }
});

test("workerRuntimes: a failing flag read answers no server:features (the daemon keeps its values) and leaves the field out of that agent:start", async ({ db: _db }) => {
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const seeded = await seed("wr-fail");
  const orchestrator = new CapturingOrchestrator();
  orchestrator.failFlagReads = true;
  try {
    bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE);
    assert.equal((await orchestrator.startAgent(seeded.agent.id)).outcome, "dispatched");
    const config = orchestrator.starts[0]!.config;
    assert.equal(config.workerV1, true, "the rest of the start is unchanged");
    assert.equal("workerRuntimes" in config, false);
    await orchestrator.handleMachineMessage(seeded.machine.id, { type: "server:features:request", requestId: "req-fail" });
    assert.equal(orchestrator.featureAnswers.length, 0, "never an empty serverAllows taken as true");
  } finally {
    await orchestrator.shutdown();
  }
});

test("workerRuntimes: one flag read per (Server, machine) within the cache's lifetime, however many agents start", async ({ db: _db, onTestFinished }) => {
  __setFlagReadCacheTtlForTests(FLAG_READ_CACHE_TTL_MS);
  clearFlagReadCache();
  onTestFinished(() => { __setFlagReadCacheTtlForTests(0); clearFlagReadCache(); });
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const seeded = await seed("wr-count");
  const more = await Promise.all([1, 2].map(async (n) => (await getDb().insert(agents).values({
    serverId: seeded.server.id,
    name: `parent-${n}`,
    status: "inactive",
    runtime: "claude",
    model: "sonnet",
    executionMode: "byoc",
    machineId: seeded.machine.id,
  }).returning())[0]!));
  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE);
    for (const agent of [seeded.agent, ...more]) assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    await orchestrator.handleMachineMessage(seeded.machine.id, { type: "server:features:request", requestId: "req-count" });
    assert.equal(orchestrator.starts.length, 3);
    assert.ok(orchestrator.starts.every((start) => start.config.workerRuntimes !== undefined));
    assert.equal(orchestrator.flagBatches, 1);
  } finally {
    await orchestrator.shutdown();
  }
});

test("workerRuntimes: an OAR-only runtime counts only where the machine reported it", async ({ db: _db }) => {
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  for (const [slug, runtimes, expected] of [["wr-qwen-no", ["claude"], false], ["wr-qwen-yes", ["claude", "qwen"], true]] as const) {
    const seeded = await seed(slug);
    const orchestrator = new CapturingOrchestrator();
    try {
      bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE, runtimes);
      assert.equal((await orchestrator.startAgent(seeded.agent.id)).outcome, "dispatched");
      assert.equal(orchestrator.starts[0]!.config.workerRuntimes!.serverAllows.includes("qwen"), expected, slug);
    } finally {
      await orchestrator.shutdown();
    }
  }
});

test("workerRuntimes: agent:config carries the same value as agent:start; worker_v1 turned off drops it from the next answer", async ({ db: _db }) => {
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const seeded = await seed("wr-config");
  const orchestrator = new CapturingOrchestrator();
  try {
    const sent = bindMachine(orchestrator, seeded.machine.id, seeded.server.id, [...OAR_CAPABLE, DAEMON_CAPABILITY_AGENT_CONFIG_PUSH]);
    assert.equal((await orchestrator.startAgent(seeded.agent.id)).outcome, "dispatched");
    const started = orchestrator.starts[0]!.config.workerRuntimes;
    assert.ok(started);
    await getDb().update(agents).set({ status: "active" }).where(eq(agents.id, seeded.agent.id));
    assert.equal(await orchestrator.applyAgentConfig(seeded.agent.id), "pushed");
    const frame = sent.find((message) => message.type === "agent:config") as { config: { workerRuntimes?: unknown } } | undefined;
    assert.deepEqual(frame?.config.workerRuntimes, started);
    await updateFeatureFlag(WORKER_V1_FEATURE_FLAG_KEY, { defaultEnabled: false });
    await orchestrator.handleMachineMessage(seeded.machine.id, { type: "server:features:request", requestId: "req-off" });
    const answer = orchestrator.featureAnswers.at(-1)!.features;
    assert.equal(answer.workerV1, undefined);
    assert.equal("workerRuntimes" in answer, false, "absent: the daemon removes it (withAgentServerFeatures)");
  } finally {
    await orchestrator.shutdown();
  }
});

test("workerRuntimes: an Owner handle that cannot be sent is sent as Public, and the runtimes stay", async ({ db: _db }) => {
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const seeded = await seed("wr-odd-owner");
  await getDb().update(users).set({ name: "alice.smith" }).where(eq(users.id, seeded.server.ownerId));
  await getDb().update(machines).set({ ownerUserId: seeded.server.ownerId }).where(eq(machines.id, seeded.machine.id));
  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE);
    assert.equal((await orchestrator.startAgent(seeded.agent.id)).outcome, "dispatched");
    const feature = orchestrator.starts[0]!.config.workerRuntimes!;
    assert.equal(feature.owner, null);
    assert.ok(feature.serverAllows.includes("codex"));
  } finally {
    await orchestrator.shutdown();
  }
});

test("workerRuntimes: the Owner's handle is read once per (Server, machine) while cached, and forgotten when the owner changes or leaves", async ({ db: _db, onTestFinished }) => {
  __setComputerOwnerNameCacheTtlForTests(30_000);
  onTestFinished(() => { __setComputerOwnerNameCacheTtlForTests(0); });
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const seeded = await seed("wr-owner-cache");
  await getDb().update(users).set({ name: "alice" }).where(eq(users.id, seeded.server.ownerId));
  await getDb().update(machines).set({ ownerUserId: seeded.server.ownerId }).where(eq(machines.id, seeded.machine.id));
  const orchestrator = new CapturingOrchestrator();
  const ask = async (id: string) => {
    await orchestrator.handleMachineMessage(seeded.machine.id, { type: "server:features:request", requestId: id });
    return orchestrator.featureAnswers.at(-1)!.features.workerRuntimes!.owner;
  };
  try {
    bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE);
    assert.deepEqual(await ask("r1"), { name: "alice" });
    // A rename is not an owner change: the cached handle stands until it expires.
    await getDb().update(users).set({ name: "alicia" }).where(eq(users.id, seeded.server.ownerId));
    assert.deepEqual(await ask("r2"), { name: "alice" }, "read from the cache");
    // Made Public through the owner route's service: forgotten.
    const made = await setComputerOwner({ serverId: seeded.server.id, machineId: seeded.machine.id, actorUserId: seeded.server.ownerId, ownerUserId: null });
    assert.equal(made.ok, true);
    assert.equal(await ask("r3"), null);
    // Owned again, then cleared as when the owner leaves the server: forgotten again.
    await getDb().update(machines).set({ ownerUserId: seeded.server.ownerId }).where(eq(machines.id, seeded.machine.id));
    assert.equal(await ask("r4"), null, "cached as Public until a change is recorded");
    await getDb().transaction((tx) => clearComputerOwnershipOf(tx, { userId: seeded.server.ownerId, serverId: seeded.server.id, reason: "owner_left_server", actorUserId: null }));
    await getDb().update(machines).set({ ownerUserId: seeded.server.ownerId }).where(eq(machines.id, seeded.machine.id));
    assert.deepEqual(await ask("r5"), { name: "alicia" }, "the clear forgot the cached value");
  } finally {
    await orchestrator.shutdown();
  }
});

test("workerRuntimes: the Owner's handle cached on this replica is forgotten when a peer relays the change (the flag read cache's own path)", async ({ db: _db, onTestFinished }) => {
  __setComputerOwnerNameCacheTtlForTests(30_000);
  onTestFinished(() => { __setComputerOwnerNameCacheTtlForTests(0); });
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const seeded = await seed("wr-owner-peer");
  await getDb().update(users).set({ name: "alice" }).where(eq(users.id, seeded.server.ownerId));
  await getDb().update(machines).set({ ownerUserId: seeded.server.ownerId }).where(eq(machines.id, seeded.machine.id));
  const orchestrator = new CapturingOrchestrator();
  const ask = async (id: string) => {
    await orchestrator.handleMachineMessage(seeded.machine.id, { type: "server:features:request", requestId: id });
    return orchestrator.featureAnswers.at(-1)!.features.workerRuntimes!.owner;
  };
  try {
    bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE);
    assert.deepEqual(await ask("p1"), { name: "alice" });
    // The owner changed on another replica (its write is only in the database here).
    await getDb().update(users).set({ name: "bob" }).where(eq(users.id, seeded.server.ownerId));
    assert.deepEqual(await ask("p2"), { name: "alice" }, "cached");
    // The notifier relays that replica's key here: forgetCachedFlags, as for a flag.
    forgetCachedFlags([COMPUTER_OWNER_CACHE_KEY]);
    assert.deepEqual(await ask("p3"), { name: "bob" }, "the next read goes to the database");
  } finally {
    await orchestrator.shutdown();
  }
});

test("workerRuntimes: an owner change is announced only after its transaction commits", async ({ db: _db, onTestFinished }) => {
  const seeded = await seed("wr-owner-commit");
  await getDb().update(machines).set({ ownerUserId: seeded.server.ownerId }).where(eq(machines.id, seeded.machine.id));
  let forgotten = 0;
  onTestFinished(onCachedFlagForgotten(COMPUTER_OWNER_CACHE_KEY, () => { forgotten++; }));
  await getDb().transaction(async (tx) => {
    await clearComputerOwnershipOf(tx, { userId: seeded.server.ownerId, serverId: seeded.server.id, reason: "owner_left_server", actorUserId: null });
    assert.equal(forgotten, 0, "not inside the transaction");
  });
  assert.equal(forgotten, 1, "after its commit");
});

test("workerRuntimes: a rescan that adds or drops an OAR-only runtime tells that machine to ask again; one that does not, nothing", async ({ db: _db }) => {
  const seeded = await seed("wr-rescan");
  const orchestrator = new CapturingOrchestrator();
  const changed = () => orchestrator.sent.filter((message) => message.type === "server:features-changed");
  try {
    bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE, ["claude"]);
    const persist = (runtimes: string[]) => (orchestrator as any).enqueueCapabilitiesPersist(seeded.machine.id, { runtimes, runtimeVersions: {}, hostname: "h", os: "linux" });
    await persist(["claude", "codex"]);
    assert.equal(changed().length, 0, "no OAR-only runtime changed");
    await persist(["claude", "codex", "qwen"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(changed(), [{ type: "server:features-changed", serverId: seeded.server.id, keys: ["worker_runtimes"] }]);
    await persist(["claude", "codex"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(changed().length, 2, "dropped again");
  } finally {
    await orchestrator.shutdown();
  }
});

test("workerRuntimes: the first report of a connection that carries an OAR-only runtime tells that machine to ask again; one without, nothing", async ({ db: _db }) => {
  // #raft-airwing-1:#42: after a daemon restart, the ready carries no inventory (detection pending), so starts and
  // the features answer saw no dsh; the first report must tell the machine, or Workers read "not allowed" for minutes.
  for (const [slug, runtimes, expected] of [["wr-first-dsh", ["claude", "dsh"], 1], ["wr-first-plain", ["claude", "codex"], 0]] as const) {
    const seeded = await seed(slug);
    const orchestrator = new CapturingOrchestrator();
    try {
      bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE);
      (orchestrator as any).machineConnections.get(seeded.machine.id).runtimes = null;
      await (orchestrator as any).enqueueCapabilitiesPersist(seeded.machine.id, { runtimes: [...runtimes], runtimeVersions: {}, hostname: "h", os: "linux" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const changed = orchestrator.sent.filter((message) => message.type === "server:features-changed");
      assert.equal(changed.length, expected, slug);
      if (expected === 1) assert.deepEqual(changed[0], { type: "server:features-changed", serverId: seeded.server.id, keys: ["worker_runtimes"] });
    } finally {
      await orchestrator.shutdown();
    }
  }
});

test("workerRuntimes: ownerTurnedOn is what the Computer page set (computer_settings), and a change tells this machine to ask again", async ({ db: _db }) => {
  await createFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });
  const seeded = await seed("wr-setting");
  const { setWorkerRuntimesTurnedOn } = await import("./computerSettingsService");
  // The real seam, not the test override.
  const orchestrator = new (class extends AgentOrchestrator {
    readonly answers: Array<Extract<ServerToMachineMessage, { type: "server:features" }>> = [];
    protected override async sendToMachine(_machineId: string, msg: ServerToMachineMessage): Promise<boolean> {
      if (msg.type === "server:features") this.answers.push(msg);
      return true;
    }
  })();
  try {
    bindMachine(orchestrator, seeded.machine.id, seeded.server.id, OAR_CAPABLE);
    const set = await setWorkerRuntimesTurnedOn({ serverId: seeded.server.id, machineId: seeded.machine.id, actorType: "user", actorUserId: seeded.server.ownerId, runtimes: ["codex", "pi"] });
    assert.ok(set.ok, JSON.stringify(set));
    await orchestrator.handleMachineMessage(seeded.machine.id, { type: "server:features:request", requestId: "s1" });
    assert.deepEqual(orchestrator.answers.at(-1)!.features.workerRuntimes!.ownerTurnedOn, ["codex", "pi"]);
  } finally {
    await orchestrator.shutdown();
  }
});
