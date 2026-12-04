import assert from "node:assert/strict";
import { apiTest } from "../test/integration/apiTest";
import { createAgent } from "../services/agentService";
import { addAgent } from "../services/channelService";
import { seedBoundGuest } from "../test/guestFixture";

type AgentRow = { id: string; runningWorkers?: number };

// An agent's running-Worker count spans its Workers in every conversation; a
// Guest sees only one channel, so it gets presence (1), as a joint viewer
// does (toJointAgentProfile). Members keep the count.
apiTest("a Guest sees an agent's running Workers as presence only; a member sees the count", async ({ seed, http, app }) => {
  const owner = await seed.human(), member = await seed.human(), guest = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  const channel = await seed.channel({ server, members: [owner, member] });
  await seedBoundGuest({ serverId: server.id, userId: guest.id, channelId: channel.id });
  const agent = await createAgent(server.id, "Juniper", { runtime: "claude" });
  await addAgent(channel.id, agent.id);

  const orchestrator = app.app.get("agentOrchestrator") as {
    getRunningWorkersCounts: (rows: ReadonlyArray<{ id: string }>) => Promise<Map<string, number>>;
  };
  orchestrator.getRunningWorkersCounts = async (rows) => new Map(rows.map((row) => [row.id, 3]));

  const read = async (viewer: { id: string }) => {
    const list = await http.as(viewer, server).get("/api/agents");
    assert.equal(list.status, 200, await list.clone().text());
    const row = (await list.json() as AgentRow[]).find((candidate) => candidate.id === agent.id);
    assert.ok(row, "the channel's agent is listed");
    const profile = await http.as(viewer, server).get(`/api/agents/${agent.id}`);
    assert.equal(profile.status, 200, await profile.clone().text());
    return { list: row.runningWorkers, profile: (await profile.json() as AgentRow).runningWorkers };
  };

  assert.deepEqual(await read(guest), { list: 1, profile: 1 }, "a Guest: presence only, never the count");
  assert.deepEqual(await read(member), { list: 3, profile: 3 }, "a member: the count");
});
