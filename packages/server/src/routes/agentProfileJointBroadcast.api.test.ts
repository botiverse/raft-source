import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { jointChannels, jointChannelServers } from "../db/schema";
import { createAgent } from "../services/agentService";
import { addAgent } from "../services/channelService";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { seedJointChannel } from "../test/integration/jointFixture";
import { createServer, headers, installFakeIo, seedUser } from "./channels.api.fixtures";

const test = createApiTest();

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("an agent profile edit pushes actor:updated to active joint peer rooms only, and agent:updated home", async ({ app }) => {
  const owner = await seedUser("actor-updated-home@slock.test", "actor-updated-home");
  const home = await createServer("Actor Updated Home", "actor-updated-home", owner.id);
  const peer = await createServer("Actor Updated Peer", "actor-updated-peer", owner.id);
  const disconnectedPeer = await createServer("Actor Updated Gone", "actor-updated-gone", owner.id);
  const closedPeer = await createServer("Actor Updated Closed", "actor-updated-closed", owner.id);
  const agent = await createAgent(home.id, "actor-updated-agent", { runtime: "codex" });
  const loner = await createAgent(home.id, "actor-updated-loner", { runtime: "codex" });

  const live = await seedJointChannel({ name: "live-joint", serverIds: [home.id, peer.id, disconnectedPeer.id], createdByUserId: owner.id });
  const closed = await seedJointChannel({ name: "closed-joint", serverIds: [home.id, closedPeer.id], createdByUserId: owner.id });
  await addAgent(live.projections[0]!.id, agent.id);
  await addAgent(closed.projections[0]!.id, agent.id);
  await getDb().update(jointChannelServers)
    .set({ status: "disconnected", disconnectedAt: new Date() })
    .where(eq(jointChannelServers.localChannelId, live.projections[2]!.id));
  await getDb().update(jointChannels).set({ status: "closed" }).where(eq(jointChannels.id, closed.jointChannelId));

  const events = installFakeIo(app.app);
  const actorUpdates = () => events.filter((entry) => entry.event === "actor:updated");
  const token = await tokenForHuman(owner.email);

  const patch = await fetch(`${app.baseUrl}/api/agents/${agent.id}`, {
    method: "PATCH",
    headers: headers(token, home.id),
    body: JSON.stringify({ displayName: "Renamed Agent", avatarUrl: "pixel:mug" }),
  });
  assert.equal(patch.status, 200);

  assert.deepEqual(
    events.filter((entry) => entry.event === "agent:updated"),
    [{ room: `server:${home.id}`, event: "agent:updated", payload: { agentId: agent.id } }],
    "the home server keeps its id-only push",
  );
  await waitFor(() => actorUpdates().length > 0, "actor:updated");
  assert.deepEqual(actorUpdates(), [{
    room: `channel:${live.projections[1]!.id}`,
    event: "actor:updated",
    payload: {
      kind: "agent",
      id: agent.id,
      homeServerId: home.id,
      name: "actor-updated-agent",
      displayName: "Renamed Agent",
      avatarUrl: "pixel:mug",
    },
  }], "only the active peer projection of the active joint channel gets the external profile");

  // An agent in no joint channel: the home push only.
  events.length = 0;
  const lonerPatch = await fetch(`${app.baseUrl}/api/agents/${loner.id}`, {
    method: "PATCH",
    headers: headers(token, home.id),
    body: JSON.stringify({ displayName: "Still Local" }),
  });
  assert.equal(lonerPatch.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(events.map((entry) => entry.event).filter((event) => event.endsWith(":updated")), ["agent:updated"]);
});

test("deleting an agent sends actor:invalidated to the rooms actor:updated reaches, read before its memberships go", async ({ app }) => {
  const owner = await seedUser("actor-invalidated-home@slock.test", "actor-invalidated-home");
  const home = await createServer("Actor Invalidated Home", "actor-invalidated-home", owner.id);
  const peer = await createServer("Actor Invalidated Peer", "actor-invalidated-peer", owner.id);
  const disconnectedPeer = await createServer("Actor Invalidated Gone", "actor-invalidated-gone", owner.id);
  const closedPeer = await createServer("Actor Invalidated Closed", "actor-invalidated-closed", owner.id);
  const otherPeer = await createServer("Actor Invalidated Other", "actor-invalidated-other", owner.id);
  const agent = await createAgent(home.id, "actor-invalidated-agent", { runtime: "codex" });
  const bystander = await createAgent(home.id, "actor-invalidated-bystander", { runtime: "codex" });
  const loner = await createAgent(home.id, "actor-invalidated-loner", { runtime: "codex" });

  const live = await seedJointChannel({ name: "inv-live-joint", serverIds: [home.id, peer.id, disconnectedPeer.id], createdByUserId: owner.id });
  const closed = await seedJointChannel({ name: "inv-closed-joint", serverIds: [home.id, closedPeer.id], createdByUserId: owner.id });
  // A joint channel the deleted agent is not in: its peer never saw it.
  const unrelated = await seedJointChannel({ name: "inv-unrelated-joint", serverIds: [home.id, otherPeer.id], createdByUserId: owner.id });
  await addAgent(live.projections[0]!.id, agent.id);
  await addAgent(closed.projections[0]!.id, agent.id);
  await addAgent(unrelated.projections[0]!.id, bystander.id);
  await getDb().update(jointChannelServers)
    .set({ status: "disconnected", disconnectedAt: new Date() })
    .where(eq(jointChannelServers.localChannelId, live.projections[2]!.id));
  await getDb().update(jointChannels).set({ status: "closed" }).where(eq(jointChannels.id, closed.jointChannelId));

  const events = installFakeIo(app.app);
  const invalidations = () => events.filter((entry) => entry.event === "actor:invalidated");
  const token = await tokenForHuman(owner.email);

  const removed = await fetch(`${app.baseUrl}/api/agents/${agent.id}`, { method: "DELETE", headers: headers(token, home.id) });
  assert.equal(removed.status, 200);
  assert.deepEqual(
    events.filter((entry) => entry.event === "agent:deleted"),
    [{ room: `server:${home.id}`, event: "agent:deleted", payload: { agentId: agent.id } }],
    "the home server keeps its agent:deleted",
  );
  assert.deepEqual(invalidations(), [{
    room: `channel:${live.projections[1]!.id}`,
    event: "actor:invalidated",
    payload: { actors: [{ kind: "agent", id: agent.id }] },
  }], "only the active peer projection of the active joint channel the agent was in");
  assert.equal(events.some((entry) => entry.event === "actor:updated"), false, "a deleted agent gets no actor:updated");

  // An agent in no joint channel: nothing leaves its server.
  events.length = 0;
  const lonerRemoved = await fetch(`${app.baseUrl}/api/agents/${loner.id}`, { method: "DELETE", headers: headers(token, home.id) });
  assert.equal(lonerRemoved.status, 200);
  assert.deepEqual(invalidations(), []);
});
