import { HistoryReadError } from "./historyReplicaError";
import type { RequestHandler } from "express";
import { setHistoryProbeObserver } from "./historyProbeObserver";
import { createHistoryReplicaPool } from "./historyReplicaPool";
import { HistoryCommitClock, installHistoryClock, writeHistoryHeartbeat } from "./historyReplicaHeartbeat";
import { createHistoryInventory } from "./historyReplicaInventory";
import { publishHistoryProbe, publishHistoryWatermark, readHistoryFleet } from "./historyReplicaVotes";
import { primaryAvailabilityEnforced, getPrimaryAvailabilitySnapshot, registerPrimaryAdmissionCheck, isPrimaryUnavailableError } from "./primaryAvailability";
import { readEcsTaskIdentity } from "../services/drainCoordinator";
import { historyReplicaMiddleware } from "../middleware/historyReplica";
import { getDb, pingPrimaryAvailability } from "./index";

export function historyRuntimeEnabled(env: NodeJS.ProcessEnv) {
  return primaryAvailabilityEnforced() && env.DEPLOYMENT_ENV === "staging" && env.R5_CHANNEL_HISTORY_ENABLED === "1";
}

export async function startHistoryReplica(env: NodeJS.ProcessEnv): Promise<{ middleware: RequestHandler; close(): Promise<void> } | undefined> {
  if (!historyRuntimeEnabled(env)) return;
  const pool = createHistoryReplicaPool(env);
  if (!pool || !env.ECS_CONTAINER_METADATA_URI_V4) throw new Error("Missing staging replica pool budget, endpoint or ECS identity");
  const self = await readEcsTaskIdentity({ metadataUri: env.ECS_CONTAINER_METADATA_URI_V4 });
  if (!self) throw new Error("Missing staging ECS task identity");
  const clock = new HistoryCommitClock();
  installHistoryClock(clock);
  let acknowledged: number | null = null;
  let freshBeat = false;
  let publishing = false;
  let beating = false;
  const unregister = registerPrimaryAdmissionCheck(epoch => acknowledged === epoch);
  const publish = async (healthy: boolean, error?: unknown) => {
    if ((!healthy && !isPrimaryUnavailableError(error)) || publishing) return;
    publishing = true;
    const epoch = getPrimaryAvailabilitySnapshot().admissionEpoch;
    const maySeed = healthy && freshBeat;
    freshBeat = false;
    try {
      await publishHistoryProbe(self.taskArn, healthy, clock.lastCommitMicros(), maySeed);
      if (healthy && epoch === getPrimaryAvailabilitySnapshot().admissionEpoch) acknowledged = epoch;
    } finally { publishing = false; }
  };
  // No application work begins until a successful primary probe is visible to peers.
  const startupDeadline = Date.now() + 10_000;
  for (;;) {
    await pingPrimaryAvailability(() => {});
    try { await publish(true); break; }
    catch (error) {
      if (Date.now() >= startupDeadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  setHistoryProbeObserver(publish);
  const beat = async () => {
    if (beating || getPrimaryAvailabilitySnapshot().fastFail) return;
    beating = true;
    try {
      if (await writeHistoryHeartbeat(self.taskArn, getDb(), clock)) freshBeat = true;
    } catch { /* no fresh heartbeat evidence on failure */ }
    finally { beating = false; }
  };
  const timer = setInterval(() => void beat(), 2_000);
  timer.unref();
  const inventory = createHistoryInventory(self.cluster, self.taskArn);
  // A hung primary probe must never strand a completed write in process memory.
  let sentWatermark: bigint | null = null;
  let flushing = false;
  const flush = async () => {
    const value = clock.lastCommitMicros();
    if (flushing || value === null || value === sentWatermark) return;
    flushing = true;
    try {
      await publishHistoryWatermark(value);
      sentWatermark = value;
    } catch { /* retry the monotonic maximum on the next tick */ }
    finally { flushing = false; }
  };
  const watermarkTimer = setInterval(() => void flush(), 1_000);
  watermarkTimer.unref();
  const refreshVotes = async () => {
    const sample = inventory.latest();
    if (sample) await readHistoryFleet(sample);
  };
  const voteTimer = setInterval(() => void refreshVotes().catch(() => {}), 5_000);
  voteTimer.unref();
  return {
    middleware: historyReplicaMiddleware({ pool, taskId: self.taskArn, primary: getPrimaryAvailabilitySnapshot,
      enforcementEnabled: primaryAvailabilityEnforced, fleet: async () => {
        const sample = inventory.latest();
        if (!sample || Date.now() - sample.observedAtMs >= 15_000) throw new HistoryReadError("inventory_unavailable");
        try {
          const fleet = await readHistoryFleet(sample);
          if (!fleet) throw new HistoryReadError("redis_unavailable");
          return fleet;
        } catch (error) {
          if (error instanceof HistoryReadError) throw error;
          throw new HistoryReadError("redis_unavailable");
        }
      } }),
    async close() {
      clearInterval(timer);
      clearInterval(watermarkTimer);
      clearInterval(voteTimer);
      inventory.close();
      setHistoryProbeObserver(undefined);
      installHistoryClock(undefined);
      unregister();
      await pool.close();
    },
  };
}
