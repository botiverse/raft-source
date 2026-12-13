import { expect, it, vi } from "vitest";
import Redis from "ioredis";
import * as redisClient from "../redis";
import { HistoryCommitClock, installHistoryClock, recordSuccessfulPrimaryStatement } from "./historyReplicaHeartbeat";
import { publishHistoryProbe, publishHistoryWatermark, readHistoryFleet } from "./historyReplicaVotes";
import { hasHistoryReplicaQuorum } from "./historyReplicaAdmission";

const url = process.env.HISTORY_VOTE_TEST_REDIS_URL;
it.skipIf(!url)("uses Redis time, keeps the last commit across unavailable votes and refuses missing evidence", async () => {
  const redis = new Redis(url!);
  const bounded = vi.spyOn(redisClient, "getBoundedRedis").mockReturnValue(redis);
  const watermark = "{r5:staging:history}:commit_us";
  const keys = [watermark, "{r5:staging:history}:healthy", "{r5:staging:history}:unavailable"];
  const clock = new HistoryCommitClock();
  try {
    await redis.del(...keys);
    const start = performance.now();
    clock.observePrimaryClock(1_000_000n, start, start);
    installHistoryClock(clock);
    await publishHistoryProbe("a", true, 1_000_000n, true);
    recordSuccessfulPrimaryStatement("primary"); // autocommit revocation returned
    const revocation = clock.lastCommitMicros()!;
    expect(revocation).toBeGreaterThanOrEqual(1_000_000n);
    await publishHistoryWatermark(revocation);
    await publishHistoryProbe("a", false, 1n, false);
    await publishHistoryProbe("b", false, 1n, false);
    expect(await redis.get(watermark)).toBe(revocation.toString());
    const localNow = Date.now() + 120_000;
    const time = vi.spyOn(Date, "now").mockReturnValue(localNow);
    try {
      const inventory = { servingTaskIds: ["a", "b", "c"], desiredCount: 3, observedAtMs: localNow, rolloutComplete: true };
      expect(hasHistoryReplicaQuorum("a", await readHistoryFleet(inventory), localNow)).toBe(true);
      await publishHistoryProbe("c", true, null, false);
      expect(hasHistoryReplicaQuorum("a", await readHistoryFleet(inventory), localNow)).toBe(false);
      await redis.pexpire(watermark, 0);
      await publishHistoryWatermark(revocation);
      await publishHistoryProbe("a", false, revocation, false);
      await expect(readHistoryFleet(inventory)).rejects.toThrow("watermark_missing");
    } finally { time.mockRestore(); }
  } finally {
    installHistoryClock(undefined);
    bounded.mockRestore();
    await redis.del(...keys);
    await redis.quit();
  }
});
