import { primaryJobReady } from "../db/primaryAvailability";
import { noopTracer, type Tracer } from "@botiverse/raft-shared";
import { runConversionCommandWorkerPass } from "./channelConversionCommandService";
import { CHANNEL_CONVERSION_JOB_EVENT, ONLINE_MOVE_WORKER_PASS_MS, runChannelConversionTaskPass } from "./channelConversionTasks";
import { runExternalConnectWorkerPass, type ExternalConnection } from "./externalInviteConnectService";
import type { ChannelConversionPrivacyRevalidator, runChannelConversionJob } from "./channelConversionService";
import { getCurrentTraceSpan, withTraceRoot } from "../tracing/semanticTrace";

type ConversionReceipt = Awaited<ReturnType<typeof runChannelConversionJob>>;

// Conversion jobs are driven by their durable tasks (channelConversionTasks.ts:
// the `channel_conversion.drive` lane, server.ts). This interval loop, on
// every replica, keeps the two passes that are not a job's: pending
// conversion commands whose request did not settle them (a crashed executor,
// a busy lock), and external invites connecting a server (P2a-3: one whose
// conversion committed is connected, one whose conversion rolled back
// returns to pending). Both schedule themselves on their own rows
// (channel_conversion_commands.status, channel_external_invites.connect_next_attempt_at).

/**
 * A whole worker pass, as one replica's round ran it before the lane: the
 * command pass, every conversion task due now once (a fenced job's next
 * phase; the online moves sharing ONLINE_MOVE_WORKER_PASS_MS; a finished
 * job's completion broadcast), then the external connect pass. Tests and
 * tools drive conversions with it; the server runs the lane and
 * runChannelConversionCommandAndConnectPass instead. A job's event
 * (server.channel_conversion_worker.job) goes to the span this runs in.
 */
export async function runChannelConversionWorkerPass(
  onProgress?: (job: ConversionReceipt) => Promise<void>,
  onCommandSettled?: (sourceChannelId: string) => Promise<void>,
  revalidateExternalPrivacy?: ChannelConversionPrivacyRevalidator,
  onExternalConnected?: (connection: ExternalConnection) => Promise<void>,
): Promise<number> {
  await runConversionCommandWorkerPass(onCommandSettled, revalidateExternalPrivacy);
  const passSpan = getCurrentTraceSpan();
  const jobs = await runChannelConversionTaskPass({
    onProgress,
    deadline: performance.now() + ONLINE_MOVE_WORKER_PASS_MS,
    ...(passSpan ? { traceJob: (attrs) => passSpan.addEvent(CHANNEL_CONVERSION_JOB_EVENT, attrs) } : {}),
  });
  await runExternalConnectWorkerPass(onExternalConnected);
  return jobs;
}

/** The interval loop's pass: pending commands, then external connections. */
export async function runChannelConversionCommandAndConnectPass(
  onCommandSettled?: (sourceChannelId: string) => Promise<void>,
  revalidateExternalPrivacy?: ChannelConversionPrivacyRevalidator,
  onExternalConnected?: (connection: ExternalConnection) => Promise<void>,
): Promise<number> {
  const commands = await runConversionCommandWorkerPass(onCommandSettled, revalidateExternalPrivacy);
  const connects = await runExternalConnectWorkerPass(onExternalConnected);
  return commands + connects;
}

/**
 * Every 500 ms after the last pass ended. `wake()`: the next pass now (a
 * conversion slice moved a job: its connection is connected without waiting
 * out the pause, as when the job's phase and the connect ran in one pass).
 */
export function startChannelConversionWorker(
  onCommandSettled?: (sourceChannelId: string) => Promise<void>,
  revalidateExternalPrivacy?: ChannelConversionPrivacyRevalidator,
  tracer: Tracer = noopTracer,
  onExternalConnected?: (connection: ExternalConnection) => Promise<void>,
) {
  let stopped = false;
  let running = false;
  let woken = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready = primaryJobReady();
  const tick = async () => {
    running = true;
    woken = false;
    try {
      // Each pass is a root span. A failure also records the
      // `server.channel_conversion_worker.error` event inside it.
      if (ready()) await withTraceRoot(
        tracer,
        "server.channel_conversion_worker.pass",
        { surface: "server", kind: "internal" },
        () => runChannelConversionCommandAndConnectPass(onCommandSettled, revalidateExternalPrivacy, onExternalConnected),
        "server.channel_conversion_worker.error",
      );
    } catch (error) {
      console.error("[ChannelConversionWorker] pass failed", error);
    }
    running = false;
    if (!stopped) { timer = setTimeout(() => { void tick(); }, woken ? 0 : 500); timer.unref(); }
  };
  void tick();
  return {
    stop() { stopped = true; if (timer) clearTimeout(timer); },
    wake() {
      if (stopped) return;
      if (running) { woken = true; return; }
      if (timer) clearTimeout(timer);
      timer = undefined;
      void tick();
    },
  };
}
