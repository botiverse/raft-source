// Until P5 drops `agents.assistant_owner_user_id` (#proj-assistant:#41 P5): a
// legacy personal assistant row not yet archived by the removal script leaves
// with its owner (archiveAssistantsOfDepartingOwner). Otherwise the owner FK's
// ON DELETE SET NULL would turn it into an ordinary agent once the owner's
// account is gone.
import assert from "node:assert/strict";
import { vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import { seedLegacyAssistant, withHostedRuntime } from "../test/hostedAssistantFixture";
import { getDb } from "../db/index";
import { agentCredentials, agentRuntimeProvisions, agents } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { addHuman, createChannel } from "../services/channelService";
import { addMember, removeMember } from "../services/serverService";
import * as taskService from "../services/taskService";
import { createServer, headers, seedUser } from "./channels.api.fixtures";

const test = createApiTest();

async function seed() {
  const suffix = randomUUID().slice(0, 8);
  const serverOwner = await seedUser(`pa-dep-server-owner-${suffix}@slock.test`, `pa-dep-so-${suffix}`);
  const admin = await seedUser(`pa-dep-admin-${suffix}@slock.test`, `pa-dep-admin-${suffix}`);
  const owner = await seedUser(`pa-dep-owner-${suffix}@slock.test`, `pa-dep-owner-${suffix}`);
  const server = await createServer("PA Departure", `pa-dep-${suffix}`, serverOwner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, owner.id);
  const { agentId } = await seedLegacyAssistant({ serverId: server.id, ownerUserId: owner.id, hosted: true });
  await mintAgentCredential({ agentId, scopes: ["read", "send"], name: "pa-departure", issuedVia: "provision", createdByUserId: null });
  return { serverOwner, admin, owner, server, agentId };
}

test("the owner leaving the server archives their legacy assistant: credentials revoked, hosted runtime deleted", async ({ app: _app }) => {
  await withHostedRuntime(async () => {
    const s = await seed();
    const ordinary = await getDb().select({ id: agents.id }).from(agents).where(eq(agents.serverId, s.server.id));
    const removed = await removeMember(s.server.id, s.owner.id, { actorUserId: s.admin.id });
    assert.deepEqual(removed.releasedTaskIds, []);

    const [row] = await getDb().select({ deletedAt: agents.deletedAt, assistantOwnerUserId: agents.assistantOwnerUserId }).from(agents).where(eq(agents.id, s.agentId));
    assert.ok(row?.deletedAt, "archived with its owner");
    assert.equal(row?.assistantOwnerUserId, s.owner.id, "still marked as an assistant");
    const credentials = await getDb().select({ revokedAt: agentCredentials.revokedAt }).from(agentCredentials).where(eq(agentCredentials.agentId, s.agentId));
    assert.ok(credentials.length > 0 && credentials.every((c) => c.revokedAt !== null), "every credential revoked");
    const [provision] = await getDb().select({ state: agentRuntimeProvisions.state }).from(agentRuntimeProvisions).where(eq(agentRuntimeProvisions.agentId, s.agentId));
    assert.equal(provision?.state, "deleting", "the hosted runtime is being deleted");
    // Nothing else in the server was archived.
    const live = await getDb().select({ id: agents.id, deletedAt: agents.deletedAt }).from(agents).where(eq(agents.serverId, s.server.id));
    assert.deepEqual(live.filter((agent) => agent.deletedAt === null).map((agent) => agent.id).sort(), ordinary.map((agent) => agent.id).filter((id) => id !== s.agentId).sort());
  });
});

test("removing the owner sends task:updated for the tasks their legacy assistant had claimed, now unclaimed", async ({ app }) => {
  await withHostedRuntime(async () => {
    const s = await seed();
    const channel = await createChannel(s.server.id, `pa-dep-tasks-${randomUUID().slice(0, 8)}`);
    await addHuman(channel.id, s.owner.id);
    const { tasks: [task] } = await taskService.createTasks(channel.id, "user", s.owner.id, [{ title: "the assistant's" }]);
    await taskService.claimTask(task.id, "agent", s.agentId);

    const previousIo = app.app.get("io");
    const events: Array<{ rooms: string[]; event: string; payload: unknown }> = [];
    const audience = (rooms: string[]): { to(room: string): unknown; emit(event: string, payload: unknown): void } => ({
      to: (room: string) => audience([...rooms, room]),
      emit: (event: string, payload: unknown) => { events.push({ rooms, event, payload }); },
    });
    app.app.set("io", { to: (room: string) => audience([room]) });
    try {
      const res = await fetch(`${app.baseUrl}/api/servers/${s.server.id}/members/${s.owner.id}`, {
        method: "DELETE",
        headers: headers(await tokenForHuman(s.serverOwner.email), s.server.id),
      });
      assert.equal(res.status, 200, await res.text());
      // Sent after the response (not awaited by the route).
      await vi.waitFor(() => assert.ok(events.some((e) => e.event === "task:updated")));
      const updates = events.filter((e) => e.event === "task:updated");
      assert.equal(updates.length, 1);
      assert.deepEqual(updates[0].rooms, [`channel:${channel.id}`]);
      const sent = (updates[0].payload as { task: { id: string; claimedById: string | null; claimedByType: string | null } }).task;
      assert.equal(sent.id, task.id);
      assert.equal(sent.claimedById, null);
      assert.equal(sent.claimedByType, null);
    } finally {
      app.app.set("io", previousIo);
    }
    const [row] = await getDb().select({ deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, s.agentId));
    assert.ok(row?.deletedAt, "archived with its owner");
  });
});
