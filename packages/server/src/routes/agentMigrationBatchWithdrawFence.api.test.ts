// Batch card withdraw (#wg-agent-migration:#31, Tenny c906fcee): a person's
// owner/admin role is re-read inside the writing transaction under the actor
// membership fence, so the route's `pure` classification holds. The role read
// before the transaction is wrapped here so the person is demoted (or removed)
// right after it, i.e. between the read and the write; the write must refuse
// and leave the batch pending.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { vi } from "vitest";
import { getDb } from "../db/index";
import { agentMigrationBatches, serverMembers } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { seedBatchWorld } from "../test/agentMigrationBatchFixture";

const afterRoleRead = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));

vi.mock("../lib/actorPermissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/actorPermissions")>();
  return {
    ...actual,
    getActorServerRoleInServer: vi.fn(async (...args: Parameters<typeof actual.getActorServerRoleInServer>) => {
      const role = await actual.getActorServerRoleInServer(...args);
      const run = afterRoleRead.run;
      afterRoleRead.run = null;
      if (run) await run();
      return role;
    }),
  };
});

const { AgentMigrationBatchRefusal, withdrawAgentMigrationBatch } = await import("../services/agentMigrationBatch");

const test = createApiTest();
const GIB = 1024 ** 3;

async function preparedBatch(w: Awaited<ReturnType<typeof seedBatchWorld>>) {
  const agent = await w.agent("a1", w.A.id);
  w.state.scans.set(w.A.id, new Map([[agent.id, GIB]]));
  return await w.prepare([{ agent: agent.name, from: w.A.name, to: w.X.name }]);
}

async function stateOf(batchId: string) {
  const [row] = await getDb().select({ state: agentMigrationBatches.state }).from(agentMigrationBatches).where(eq(agentMigrationBatches.id, batchId));
  return row?.state;
}

for (const change of ["demoted to member", "removed from the server"] as const) {
  test(`withdraw: an admin ${change} between the role read and the write is refused; the card stays pending`, async ({ app }) => {
    const w = await seedBatchWorld(app);
    const batch = await preparedBatch(w);
    const membership = and(eq(serverMembers.serverId, w.server.id), eq(serverMembers.userId, w.admin.id));
    afterRoleRead.run = async () => {
      if (change === "demoted to member") await getDb().update(serverMembers).set({ role: "member" }).where(membership);
      else await getDb().delete(serverMembers).where(membership);
    };
    const refused = await withdrawAgentMigrationBatch({ serverId: w.server.id, batchId: batch.id, actor: { type: "user", id: w.admin.id }, now: new Date() })
      .then(() => assert.fail("a withdraw by a just-demoted admin went through"), (err: unknown) => err);
    assert.ok(refused instanceof AgentMigrationBatchRefusal, String(refused));
    assert.equal(refused.status, 403);
    assert.equal(refused.code, "BATCH_WITHDRAW_FORBIDDEN");
    assert.equal(afterRoleRead.run, null, "the demotion ran after the read");
    assert.equal(await stateOf(batch.id), "pending");
  });
}

test("withdraw: an admin whose role is unchanged still withdraws (the fence does not refuse a valid write)", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const batch = await preparedBatch(w);
  const ended = await withdrawAgentMigrationBatch({ serverId: w.server.id, batchId: batch.id, actor: { type: "user", id: w.admin.id }, now: new Date() });
  assert.equal(ended.state, "cancelled");
  assert.equal(ended.stoppedByUserId, w.admin.id);
});
