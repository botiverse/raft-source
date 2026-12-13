import assert from "node:assert/strict";

const published: Array<{ channel: string; message: string }> = [];

vi.mock("./redis", () => ({
  isRedisAvailable: () => true,
  getRedis: () => ({
    publish: async (channel: string, message: string) => { published.push({ channel, message }); return 1; },
  }),
  getRedisReplicaSub: () => { throw new Error("not used"); },
  resetRedisReplicaSub: () => {},
}));

const { REPLICA_ID, handleReplicaMessage, publishNotificationDrainWake } = await import("./replicaRouter");
const { onNotificationDrainWake } = await import("./services/notifications/drainWakeBus");

afterEach(() => {
  published.length = 0;
});

test("the drain wake is broadcast content-free, tagged with this replica", async () => {
  await publishNotificationDrainWake();
  assert.deepEqual(published, [{ channel: "slock:replica:notification-drain-wake", message: JSON.stringify({ from: REPLICA_ID }) }]);
});

test("a wake from another replica reaches the local worker; this replica's own is skipped", () => {
  let wakes = 0;
  const stop = onNotificationDrainWake(() => { wakes += 1; });
  try {
    handleReplicaMessage("slock:replica:notification-drain-wake", JSON.stringify({ from: "replica-other" }));
    handleReplicaMessage("slock:replica:notification-drain-wake", JSON.stringify({ from: REPLICA_ID }));
    assert.equal(wakes, 1);
  } finally {
    stop();
  }
});
