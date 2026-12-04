import assert from "node:assert/strict";
import { getChannelConversionJob, startChannelToJointConversion } from "../services/channelConversionService";
import { runOnlineMoveBatch } from "../services/channelConversionOnlineMover";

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
