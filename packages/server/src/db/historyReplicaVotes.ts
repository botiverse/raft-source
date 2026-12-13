import { HistoryReadError } from "./historyReplicaError";
import { historyProbePublications, recordVoteRead } from "./historyReplicaMetrics";
import { getBoundedRedis } from "../redis";
import type { HistoryFleetObservation } from "./historyReplicaAdmission";

const prefix = "{r5:staging:history}";
const keys = [prefix + ":healthy", prefix + ":unavailable", prefix + ":commit_us"];
const voteLifetimeMs = 15_000;

// Compare decimal integers as strings; Redis Lua numbers are doubles.
const updateMaximum = `
local function updateMaximum(key, candidate, allowSeed)
  local old = redis.call('GET', key)
  if candidate ~= '' and (old or allowSeed) and
      (not old or #candidate > #old or (#candidate == #old and candidate > old)) then
    redis.call('SET', key, candidate, 'EX', 3600)
  end
end
`;

export async function publishHistoryWatermark(commitMicros: bigint) {
  const redis = getBoundedRedis(250);
  if (!redis) throw new HistoryReadError("redis_unavailable");
  await redis.eval(updateMaximum + "\nupdateMaximum(KEYS[1], ARGV[1], false)", 1, keys[2]!, commitMicros.toString());
}

const publish = updateMaximum + `
local ttl = tonumber(ARGV[3])
local now = redis.call('TIME')
local ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
for i = 1,2 do
  redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', ms - ttl)
  redis.call('ZREM', KEYS[i], ARGV[1])
end
local selected = ARGV[2] == 'healthy' and KEYS[1] or KEYS[2]
redis.call('ZADD', selected, ms, ARGV[1])
redis.call('PEXPIRE', selected, ttl)
updateMaximum(KEYS[3], ARGV[4], ARGV[2] == 'healthy' and ARGV[5] == '1')
return 1
`;

export async function publishHistoryProbe(
  taskId: string, healthy: boolean,
  commitMicros: bigint | null, hasFreshPrimaryCommit: boolean,
): Promise<void> {
  const probe = healthy ? "healthy" : "unavailable";
  try {
    const redis = getBoundedRedis(250);
    if (!redis || !taskId || (commitMicros !== null && commitMicros <= 0n)) {
      throw new Error("Cannot publish history probe");
    }
    const ok = await redis.eval(publish, keys.length, ...keys, taskId, healthy ? "healthy" : "unavailable",
      voteLifetimeMs, commitMicros?.toString() ?? "", hasFreshPrimaryCommit ? "1" : "0");
    if (ok !== 1) throw new Error("Stale history probe");
    historyProbePublications.inc({ probe, publication: "success" });
  } catch (error) {
    historyProbePublications.inc({ probe, publication: "error" });
    throw error;
  }
}

export async function readHistoryFleet(
  inventory: Pick<HistoryFleetObservation, "servingTaskIds" | "desiredCount" | "observedAtMs" | "rolloutComplete">,
): Promise<HistoryFleetObservation | null> {
  const redis = getBoundedRedis(250);
  if (!redis) throw new HistoryReadError("redis_unavailable");
  const sampledAtMs = Date.now();
  const replies = await redis.multi().zrange(keys[0]!, 0, -1, "WITHSCORES")
    .zrange(keys[1]!, 0, -1, "WITHSCORES").get(keys[2]!).time().exec();
  if (!replies || replies.length !== 4 || replies.some(([error]) => error)) return null;
  const time = replies[3]?.[1];
  if (!Array.isArray(time) || time.length !== 2) return null;
  const redisMs = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
  if (!Number.isSafeInteger(redisMs)) return null;
  const parseVotes = (rows: unknown) => {
    if (!Array.isArray(rows) || rows.length % 2 !== 0) throw new Error("Invalid history vote snapshot");
    const result = new Map<string, number>();
    for (let i = 0; i < rows.length; i += 2) {
      const ms = Number(rows[i + 1]);
      if (typeof rows[i] !== "string" || !Number.isSafeInteger(ms)) throw new Error("Invalid history vote");
      // Translate elapsed Redis time into the local clock used for inventory and probes.
      result.set(rows[i], sampledAtMs - (redisMs - ms));
    }
    return result;
  };
  const max = replies[2]?.[1];
  const healthyProbeAtMs = parseVotes(replies[0]?.[1]);
  const unavailableProbeAtMs = parseVotes(replies[1]?.[1]);
  const fresh = (at: number) => at <= sampledAtMs && sampledAtMs - at < voteLifetimeMs;
  recordVoteRead([...healthyProbeAtMs.values()].filter(fresh).length,
    inventory.servingTaskIds.filter(id => fresh(unavailableProbeAtMs.get(id) ?? -Infinity)).length, inventory.desiredCount);
  if (typeof max !== "string" || !/^[1-9][0-9]{0,18}$/.test(max)) throw new HistoryReadError("watermark_missing");
  return { ...inventory, healthyProbeAtMs, unavailableProbeAtMs, primaryCommitMicros: BigInt(max) };
}
