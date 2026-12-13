import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";

import {
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { computers, machines, users } from "../db/schema";
import { tokenForHuman, fixturePasswordHash } from "../test/integration/credentials";
import { createServer } from "../services/serverService";
import { AgentOrchestrator } from "../services/agentOrchestrator";
import { AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS, createFeatureFlag, updateFeatureFlag } from "../services/featureFlagService";
import { buildMachineReadModel } from "../services/machineReadModel";

// #proj-deploy:#64 (staging load test, 300 Computers on one server): the
// Computer list evaluated `agent_runtime_oar_cursor` once per machine, each
// evaluation reading flag definitions and rules from the DB. Count every
// evaluation that crosses the feature-flag service boundary, forwarding to
// the real implementation.
const flagEvaluations = vi.hoisted(() => [] as string[]);
vi.mock("../services/featureFlagService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/featureFlagService")>();
  return {
    ...actual,
    evaluateFeatureFlag: (input: Parameters<typeof actual.evaluateFeatureFlag>[0]) => {
      flagEvaluations.push(input.key);
      return actual.evaluateFeatureFlag(input);
    },
    evaluateFeatureFlags: (inputs: Parameters<typeof actual.evaluateFeatureFlags>[0]) => {
      for (const input of inputs) flagEvaluations.push(input.key);
      return actual.evaluateFeatureFlags(inputs);
    },
    evaluateServerFlagCached: (...args: Parameters<typeof actual.evaluateServerFlagCached>) => {
      flagEvaluations.push(args[0]);
      return actual.evaluateServerFlagCached(...args);
    },
  };
});

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

function countByKey(keys: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
  return counts;
}

test("#proj-deploy:#64: GET /api/servers/:id/machines evaluates feature flags once per request, not once per machine", async ({ app }) => {
  const db = getDb();
  await createFeatureFlag({ key: AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.cursor, randomizationUnit: "server", defaultEnabled: true });

  const previousOrchestrator = app.app.get("agentOrchestrator");
  const orchestrator = new AgentOrchestrator();
  app.app.set("agentOrchestrator", orchestrator);
  const connect = (machineId: string, serverId: string) => {
    // Online, Cursor-capable over OAR, no `cursor-agent` on PATH: exactly the
    // machines whose runtimes depend on the cursor flag.
    (orchestrator as unknown as { machineConnections: Map<string, Record<string, unknown>> }).machineConnections.set(machineId, {
      ws: {},
      machineId,
      serverId,
      principalKind: "computer",
      connectionEpochId: `epoch-${machineId}`,
      heartbeatTimer: null,
      runtimeAccountUsageTimer: null,
      lastPong: Date.now(),
      lastIngressAt: Date.now(),
      daemonVersion: "1.25.17",
      computerVersion: "1.25.17",
      capabilities: new Set([DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR]),
      runtimeCapabilities: {},
      runtimes: ["claude"],
      migrationTransport: null,
      shutdownIntent: null,
    });
  };

  const seed = async (slug: string, machineCount: number) => {
    const [owner] = await db.insert(users).values({
      email: `owner-${slug}@slock.test`,
      name: `owner-${slug}`,
      displayName: `owner-${slug}`,
      passwordHash: await fixturePasswordHash("password123"),
      emailVerified: true,
      profileSetupCompletedAt: new Date(),
    }).returning();
    const server = await createServer(`Flags ${slug}`, slug, owner!.id);
    const rows = await db.insert(machines).values(Array.from({ length: machineCount }, (_, i) => ({
      serverId: server.id,
      userId: owner!.id,
      name: `${slug}-${i}`,
      apiKeyHash: `unused-${slug}-${i}-hash`,
      runtimes: ["claude"],
      os: "linux",
    }))).returning();
    // Every other machine is a managed Computer, so the list's Computer branch
    // (upgrade policy and its platform-hold flags, version floor, readiness) runs too.
    await db.insert(computers).values(rows.filter((_, i) => i % 2 === 0).map((row, i) => ({
      serverId: server.id,
      name: `${slug}-computer-${i}`,
      apiKeyHash: "x",
      apiKeyPrefix: `sk_computer_${i}`,
      attachedByUserId: owner!.id,
      machineId: row.id,
    })));
    for (const row of rows) connect(row.id, server.id);
    const headers = { Authorization: `Bearer ${await tokenForHuman(owner!.email)}`, "X-Server-Id": server.id };
    return { server, rows, headers };
  };
  const counted = async <T>(fn: () => Promise<T>) => {
    flagEvaluations.length = 0;
    const result = await fn();
    return { result, evaluations: countByKey(flagEvaluations) };
  };
  const list = async ({ server, headers }: Awaited<ReturnType<typeof seed>>) => counted(async () => {
    const res = await fetch(`${app.baseUrl}/api/servers/${server.id}/machines`, { headers });
    assert.equal(res.status, 200);
    return await res.json() as { machines: Array<{ id: string; runtimes: string[]; isComputer: boolean }> };
  });
  const notifications = async ({ server, headers }: Awaited<ReturnType<typeof seed>>) => counted(async () => {
    const res = await fetch(`${app.baseUrl}/api/servers/${server.id}/system-notifications`, { headers });
    assert.equal(res.status, 200);
    return await res.json();
  });
  const assertRuntimes = async (
    { rows }: Awaited<ReturnType<typeof seed>>,
    body: { machines: Array<{ id: string; runtimes: string[] }> },
    expected: string[],
  ) => {
    assert.equal(body.machines.length, rows.length);
    for (const row of rows) {
      const listed = body.machines.find((m) => m.id === row.id);
      assert.deepEqual(listed?.runtimes, expected);
      // Same as the single-machine read model (no shared reader).
      assert.deepEqual(listed?.runtimes, (await buildMachineReadModel(row, orchestrator)).runtimes);
    }
  };

  try {
    const one = await seed("flags-n1", 1);
    const twenty = await seed("flags-n20", 20);

    // Flag on: every machine gets Cursor through the flag, which is read once.
    const onOne = await list(one);
    const onTwenty = await list(twenty);
    assert.ok(onTwenty.result.machines.some((m) => m.isComputer) && onTwenty.result.machines.some((m) => !m.isComputer));
    assert.equal(onOne.evaluations[AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.cursor], 1, JSON.stringify(onOne.evaluations));
    // Independent of the number of machines, key by key.
    assert.deepEqual(onTwenty.evaluations, onOne.evaluations);
    await assertRuntimes(one, onOne.result, ["claude", "cursor"]);
    await assertRuntimes(twenty, onTwenty.result, ["claude", "cursor"]);

    // The system-notifications snapshot builds the same read models.
    const notesOne = await notifications(one);
    const notesTwenty = await notifications(twenty);
    assert.equal(notesOne.evaluations[AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.cursor], 1, JSON.stringify(notesOne.evaluations));
    assert.deepEqual(notesTwenty.evaluations, notesOne.evaluations);

    // Flag off: no Cursor, still one read.
    await updateFeatureFlag(AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.cursor, { defaultEnabled: false });
    const offOne = await list(one);
    const offTwenty = await list(twenty);
    assert.equal(offOne.evaluations[AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS.cursor], 1, JSON.stringify(offOne.evaluations));
    assert.deepEqual(offTwenty.evaluations, offOne.evaluations);
    await assertRuntimes(one, offOne.result, ["claude"]);
    await assertRuntimes(twenty, offTwenty.result, ["claude"]);
  } finally {
    app.app.set("agentOrchestrator", previousOrchestrator);
    await orchestrator.shutdown();
  }
});
