// #oar-raft:#79 (stdrc, #oar-raft:6d91e34c): Bottega recycles its own context
// (it repaints its screen from its apps when a step's cost calls for it), so
// Raft's context reclamation must never act on a Bottega session: no cold or
// warm wake recycle, no turn-end compaction. OAR declares `contextUsage`
// (tokens and window) for bottega, so the runtime lists below are what keep
// it out; this pins them.
import assert from "node:assert/strict";
import { test } from "vitest";
import { loadOarRuntime, oarInstalledSessionCapabilities } from "./oarLoader";
import { TURN_END_COMPACTION_OAR_ROLLOUT_RUNTIMES, turnEndCompactionAllowed } from "./turnEndCompaction";
import { WAKE_RECYCLE_ENABLED_RUNTIMES, summarySuppliesResumeFacts } from "./wakeSessionRecycle";
import { warmRecycleCoversRuntime } from "./wakeRecycleWarm";

test("bottega is in neither the wake recycle set nor the turn-end compaction rollout", () => {
  assert.equal(WAKE_RECYCLE_ENABLED_RUNTIMES.has("bottega"), false);
  assert.equal(TURN_END_COMPACTION_OAR_ROLLOUT_RUNTIMES.has("bottega"), false);
});

test("with OAR's own declaration for an installed bottega, no reclamation path covers it", async () => {
  const runtime = await loadOarRuntime("bottega");
  const caps = oarInstalledSessionCapabilities(runtime, { kind: "available", via: "executable", command: "/nonexistent/bottega", version: "0.3.1" });
  // The premise: OAR reports a context size for bottega, which alone would let a listed runtime in.
  assert.equal(caps.contextUsage?.tokens, true);
  assert.equal(summarySuppliesResumeFacts("bottega", caps.contextUsage), false);
  assert.equal(warmRecycleCoversRuntime("oar", "bottega", caps.contextUsage), false);
  assert.equal(turnEndCompactionAllowed("bottega", caps), false);
});
