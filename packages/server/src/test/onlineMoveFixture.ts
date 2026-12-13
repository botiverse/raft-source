import assert from "node:assert/strict";
import {
  getChannelConversionJob, ONLINE_MOVE_MAX_FAILURES, runChannelConversionJob, runOnlineMoveJob, setOnlineMoveFailureForTest, startChannelToJointConversion,
} from "../services/channelConversionService";
import { runOnlineMoveBatch } from "../services/channelConversionOnlineMover";
import { isOnlineMovePhase } from "../services/channelConversionReadScope";

/**
 * Drives a conversion job until it ends (or stops), whichever way it runs:
 * fenced by its phases (runChannelConversionJob), online by its mover, its
 * switch and the cleanup after it (runOnlineMoveJob, no throttle).
 */
export async function runConversionJobToEnd(jobId: string): ReturnType<typeof runChannelConversionJob> {
  for (let pass = 0; pass < 200; pass += 1) {
    const job = await runChannelConversionJob(jobId);
    if (job.status !== "running" || !(isOnlineMovePhase(job.phase) || job.phase === "online_switched")) return job;
    await runOnlineMoveJob(jobId, { throttleMs: 0 });
  }
  throw new Error("the conversion did not end");
}

/**
 * An online move that keeps failing (every step forward and the switch
 * throwing) until its failure bound (ONLINE_MOVE_MAX_FAILURES) runs it back:
 * the job ends failed with the channel restored. Its console.error lines are
 * the failures counted.
 */
export async function failOnlineMoveAndRestore(jobId: string): ReturnType<typeof runChannelConversionJob> {
  await prepareOnlineMoveThreads(jobId);
  setOnlineMoveFailureForTest((step) => step === "forward" || step === "switch" ? new Error("injected online move failure") : null);
  try {
    for (let i = 0; i < ONLINE_MOVE_MAX_FAILURES; i += 1) await runOnlineMoveJob(jobId, { throttleMs: 0 });
  } finally {
    setOnlineMoveFailureForTest(null);
  }
  return runConversionJobToEnd(jobId);
}

/**
 * Runs an online move's online_prepare_threads batches (runOnlineMoveBatch,
 * no throttle) until the job leaves that phase: every thread and task
 * conversation of the source is paired, the job is `online_move` (or a
 * cancel turned it). A busy batch yields a timer turn and tries again.
 */
export async function prepareOnlineMoveThreads(jobId: string) {
  for (let pass = 0; pass < 1_000; pass += 1) {
    const job = await getChannelConversionJob(jobId);
    if (!job || job.status !== "running" || job.phase !== "online_prepare_threads") return job!;
    const result = await runOnlineMoveBatch(jobId);
    if (result.kind === "busy") await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("online_prepare_threads did not finish");
}

/**
 * An online start (it ends in online_prepare_threads, having paired nothing
 * but the channel itself), then its thread-preparation batches: the job as
 * the old start left it, in `online_move` with every subconversation paired.
 */
export async function startOnlineMoveWithThreadsPrepared(input: Parameters<typeof startChannelToJointConversion>[0]) {
  const started = await startChannelToJointConversion(input);
  assert.equal(started.phase, "online_prepare_threads", "an online start ends in online_prepare_threads");
  const prepared = await prepareOnlineMoveThreads(started.id);
  assert.equal(prepared.phase, "online_move", "every subconversation paired");
  return prepared;
}
