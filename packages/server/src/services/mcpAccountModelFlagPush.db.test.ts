// #wg-apps-ux:#61: flipping `mcp_account_model` for a Server pushes config (with a new revision) to
// its running agents on Computers attached to this replica, and to no one else.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { dbTest as test } from "../test/integration/dbTest";
import { getDb } from "../db/index";
import { agents, machines } from "../db/schema";
import { createAgent } from "./agentService";
import type { FeatureFlagChanges } from "./featureFlagChangeNotifier";
import { mcpAccountModelFlagChangeHandler } from "./mcpAccountModelFlagPush";

test("a flip of mcp_account_model pushes the running agents on this replica's Computers of the affected Server", async ({ seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const elsewhere = await seed.server({ owner });
  const db = getDb();
  const [here, remote, otherServers] = await db.insert(machines).values([
    { serverId: server.id, userId: owner.id, name: "here", apiKeyHash: `hash-${randomUUID()}` },
    { serverId: server.id, userId: owner.id, name: "remote", apiKeyHash: `hash-${randomUUID()}` },
    { serverId: elsewhere.id, userId: owner.id, name: "else", apiKeyHash: `hash-${randomUUID()}` },
  ]).returning();
  const agent = (serverId: string, label: string) => createAgent(serverId, `${label}-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id });
  const running = await agent(server.id, "running");
  const stopped = await agent(server.id, "stopped");
  const onRemote = await agent(server.id, "remote");
  const onOtherServer = await agent(elsewhere.id, "else");
  await db.update(agents).set({ machineId: here!.id, status: "active" }).where(eq(agents.id, running.id));
  await db.update(agents).set({ machineId: here!.id, status: "stopped" }).where(eq(agents.id, stopped.id));
  await db.update(agents).set({ machineId: remote!.id, status: "active" }).where(eq(agents.id, onRemote.id));
  await db.update(agents).set({ machineId: otherServers!.id, status: "active" }).where(eq(agents.id, onOtherServer.id));
  const revisions = async () => new Map((await db.select({ id: agents.id, revision: agents.configRevision }).from(agents)
    .where(inArray(agents.id, [running.id, stopped.id, onRemote.id, onOtherServer.id]))).map((row) => [row.id, row.revision]));
  const before = await revisions();

  const pushed: string[] = [];
  const handler = mcpAccountModelFlagChangeHandler({
    // `remote` is attached to another replica; this one has `here` and the other Server's Computer.
    listLocalMachineServers: () => [{ machineId: here!.id, serverId: server.id }, { machineId: otherServers!.id, serverId: elsewhere.id }],
    applyAgentConfig: async (agentId) => { pushed.push(agentId); },
  });
  const onlyThisServer: FeatureFlagChanges = new Map([[MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, [{ kind: "servers", ids: new Set([server.id]) }]]]);
  assert.deepEqual(await handler(onlyThisServer), [running.id]);
  assert.deepEqual(pushed, [running.id]);
  const after = await revisions();
  assert.equal(after.get(running.id), before.get(running.id)! + 1, "a new revision, so the daemon takes the config");
  for (const id of [stopped.id, onRemote.id, onOtherServer.id]) assert.equal(after.get(id), before.get(id), "untouched");

  // Another flag: nothing. Every Server (a default change): both local running agents.
  pushed.length = 0;
  assert.deepEqual(await handler(new Map([["some_other_flag", [{ kind: "all" }]]])), []);
  assert.deepEqual(new Set(await handler(new Map([[MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, [{ kind: "all" }]]]))), new Set([running.id, onOtherServer.id]));
});

test("one failed batch doesn't stop the later ones (Tenny 07699945)", async ({ seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const db = getDb();
  const [here] = await db.insert(machines).values([{ serverId: server.id, userId: owner.id, name: "here", apiKeyHash: `hash-${randomUUID()}` }]).returning();
  const made = await Promise.all([1, 2, 3].map((n) => createAgent(server.id, `batch${n}-${randomUUID().slice(0, 6)}`, { creatorType: "user", creatorId: owner.id })));
  await db.update(agents).set({ machineId: here!.id, status: "active" }).where(inArray(agents.id, made.map((agent) => agent.id)));
  let updates = 0;
  // The first batch's revision bump fails; every other query goes through.
  const flaky = new Proxy(db, {
    get(target, key, receiver) {
      if (key === "update") {
        return (...args: unknown[]) => {
          updates += 1;
          if (updates === 1) throw new Error("connection reset");
          return (target.update as (...a: unknown[]) => unknown)(...args);
        };
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const pushed: string[] = [];
  const handler = mcpAccountModelFlagChangeHandler({
    listLocalMachineServers: () => [{ machineId: here!.id, serverId: server.id }],
    applyAgentConfig: async (agentId) => { pushed.push(agentId); },
    db: () => flaky,
    batchSize: 1,
  });
  const result = await handler(new Map([[MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, [{ kind: "servers", ids: new Set([server.id]) }]]]));
  assert.equal(result.length, 2, "the two later batches still went");
  assert.deepEqual(pushed, result);
  assert.equal(updates, 3);
});
