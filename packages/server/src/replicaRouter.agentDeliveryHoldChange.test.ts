import assert from "node:assert/strict";

const published: Array<{ channel: string; message: string }> = [];
let receivers = 1;
let publishFails = false;

vi.mock("./redis", () => ({
  isRedisAvailable: () => true,
  getRedis: () => ({
    publish: async (channel: string, message: string) => {
      if (publishFails) throw new Error("redis down");
      published.push({ channel, message });
      return receivers;
    },
  }),
  getRedisReplicaSub: () => { throw new Error("not used"); },
  resetRedisReplicaSub: () => {},
}));

const { REPLICA_ID, handleReplicaMessage, publishAgentDeliveryHoldChange, setAgentDeliveryHoldChangeHandler } = await import("./replicaRouter");

const signal = { agentId: "agent-1", machineId: "machine-1", version: 3, hold: "null" };

afterEach(() => {
  published.length = 0;
  receivers = 1;
  publishFails = false;
  setAgentDeliveryHoldChangeHandler(null);
  vi.restoreAllMocks();
});

test("a hold record written here is sent to the replica holding the Computer only", async () => {
  assert.equal(await publishAgentDeliveryHoldChange("replica-b", signal), true);
  assert.deepEqual(published.map((p) => [p.channel, JSON.parse(p.message)]), [["slock:replica:replica-b", { type: "agent:delivery-hold:changed", ...signal }]]);
});

test("no receiver or a failed publish answers false and never throws; this replica is never sent to", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  receivers = 0;
  assert.equal(await publishAgentDeliveryHoldChange("replica-b", signal), false);
  publishFails = true;
  assert.equal(await publishAgentDeliveryHoldChange("replica-b", signal), false);
  published.length = 0;
  publishFails = false;
  assert.equal(await publishAgentDeliveryHoldChange(REPLICA_ID, signal), false);
  assert.deepEqual(published, []);
});

test("the owner hands a well-formed change to its handler and drops a malformed one", () => {
  const seen: unknown[] = [];
  setAgentDeliveryHoldChangeHandler((s) => seen.push(s));
  const channel = `slock:replica:${REPLICA_ID}`;
  handleReplicaMessage(channel, JSON.stringify({ type: "agent:delivery-hold:changed", ...signal }));
  handleReplicaMessage(channel, JSON.stringify({ type: "agent:delivery-hold:changed", ...signal, version: 0 }));
  handleReplicaMessage(channel, JSON.stringify({ type: "agent:delivery-hold:changed", ...signal, hold: null }));
  handleReplicaMessage(channel, JSON.stringify({ type: "agent:delivery-hold:changed", agentId: "agent-1" }));
  assert.deepEqual(seen, [signal]);
});
