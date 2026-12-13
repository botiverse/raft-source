import { historyClock, recordSuccessfulPrimaryStatement } from "./historyReplicaHeartbeat";
import { expect, it, vi } from "vitest";
import * as db from "./index";
import * as metadata from "../services/drainCoordinator";
import * as inventory from "./historyReplicaInventory";
import * as votes from "./historyReplicaVotes";
import { historyProbeFinished } from "./historyProbeObserver";
import { startHistoryReplica } from "./historyReplicaRuntime";
import { primaryAvailability, primaryCheckoutBlocked, PrimaryUnavailableError } from "./primaryAvailability";

it("requires a healthy Redis acknowledgment before the first or recovered application checkout", async () => {
  vi.stubEnv("DEPLOYMENT_ENV", "staging");
  const env = { DEPLOYMENT_ENV: "staging", R5_CHANNEL_HISTORY_ENABLED: "1",
    R5_CHANNEL_HISTORY_MAX_CONNECTIONS: "1", ECS_CONTAINER_METADATA_URI_V4: "http://metadata",
    DATABASE_URL_GENERAL_READ_REPLICA: "postgres://replica.test/db", DATABASE_URL: "postgres://primary.test/db" };
  const identity = vi.spyOn(metadata, "readEcsTaskIdentity").mockResolvedValue({ cluster: "c", taskArn: "task" });
  vi.spyOn(inventory, "createHistoryInventory").mockReturnValue({ latest: () => null, close: () => {} });
  vi.spyOn(db, "pingPrimaryAvailability").mockImplementation(async () => {
    const now = performance.now();
    historyClock()?.observePrimaryClock(1_000_000n, now, now);
  });
  const flush = vi.spyOn(votes, "publishHistoryWatermark").mockResolvedValue(undefined);
  const gates: Array<() => void> = [];
  const publish = vi.spyOn(votes, "publishHistoryProbe").mockImplementation(() =>
    new Promise(resolve => gates.push(resolve)));
  let runtime: Awaited<ReturnType<typeof startHistoryReplica>>;
  try {
    vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", "false");
    expect(await startHistoryReplica(env)).toBeUndefined();
    expect(identity).not.toHaveBeenCalled();
    vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", "true");
    const startup = startHistoryReplica(env);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    expect(primaryCheckoutBlocked()).toBe(true);
    gates.shift()!();
    runtime = await startup;
    expect(primaryCheckoutBlocked()).toBe(false);
    const error = new PrimaryUnavailableError();
    for (let n = 0; n < 3; n++) primaryAvailability.recordProbe(false, error);
    expect(primaryCheckoutBlocked()).toBe(true);
    recordSuccessfulPrimaryStatement("primary"); // an in-flight write completed after the probes failed
    const watermark = historyClock()!.lastCommitMicros();
    await vi.waitFor(() => expect(flush).toHaveBeenCalledWith(watermark), { timeout: 2_500 });
    expect(publish).toHaveBeenCalledTimes(1); // no probe completion was required
    primaryAvailability.recordProbe(true);
    primaryAvailability.recordProbe(true);
    historyProbeFinished(true);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(primaryCheckoutBlocked()).toBe(true);
    gates.shift()!();
    await vi.waitFor(() => expect(primaryCheckoutBlocked()).toBe(false));
  } finally {
    await runtime?.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});
