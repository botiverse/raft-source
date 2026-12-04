import { describe, expect, it } from "vitest";
import { isWorkerLaunchId, WORKER_LAUNCH_ID_PREFIX, workerLaunchId } from "./workerLaunchId";

describe("workerLaunchId", () => {
  it("keeps the prefix released Computers send (the Server depends on it)", () => {
    expect(WORKER_LAUNCH_ID_PREFIX).toBe("worker-");
    expect(workerLaunchId("w1", "0b0c")).toBe("worker-w1-0b0c");
  });

  it("tells a Worker's launch id from a parent's or none", () => {
    expect(isWorkerLaunchId(workerLaunchId("w2", "abc"))).toBe(true);
    expect(isWorkerLaunchId("3f2a9c1e-launch")).toBe(false);
    expect(isWorkerLaunchId("")).toBe(false);
    expect(isWorkerLaunchId(null)).toBe(false);
    expect(isWorkerLaunchId(undefined)).toBe(false);
  });
});
