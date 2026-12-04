/** Public read model for Channel → Joint. Commands acknowledge one action;
 * jobs describe the longer-lived conversion. Neither completion implies the other. */
export interface ChannelConversionCommandView {
  id: string;
  kind: "start" | "retry" | "cancel";
  status: "pending" | "completed" | "failed";
  jobId?: string | null;
  error?: string | null;
  createdAt?: string;
}

export interface ChannelConversionJobView {
  id: string;
  status: "pending" | "running" | "failed" | "done" | "canceled";
  phase: string;
  canCancel?: boolean;
  /**
   * Whether the server refuses writes to the channel while this job is its
   * active one (the fenced conversion's phases), by the same rule the server's
   * writer fence applies. False for an online move (channel_conversion_online_move_v1)
   * in every phase, its switch's cleanup included. Absent from older servers.
   */
  blocksSending?: boolean;
  // Existing phase-specific wire payload, retained for protocol compatibility.
  progress?: Record<string, unknown>;
  error?: string | null;
}

type ConversionCommand = ChannelConversionCommandView | null;
export type ChannelConversionState =
  | { status: "idle"; command: ConversionCommand; job: null }
  | { status: "pending"; command: ChannelConversionCommandView; job: ChannelConversionJobView | null }
  | { status: "running"; command: ConversionCommand; job: ChannelConversionJobView }
  | { status: "failed"; command: ConversionCommand; job: ChannelConversionJobView | null }
  | { status: "canceled" | "done"; command: ConversionCommand; job: ChannelConversionJobView };

export function isActiveChannelConversionJob(job: { status: string } | null | undefined): boolean {
  if (!job) return false;
  if (job.status === "failed" && typeof (job as { progress?: unknown }).progress === "object"
    && (job as { progress?: Record<string, unknown> }).progress?.rollbackState === "restored") return false;
  return job.status === "pending" || job.status === "running" || job.status === "failed";
}

/** One interpretation for server reads and the old-server client adapter.
 * Transport uncertainty is deliberately absent: a failed GET is not a job failure.
 * The server supplies the current job (active first, otherwise latest terminal).
 */
export function projectConversionState(
  command: ChannelConversionCommandView | null | undefined,
  job: ChannelConversionJobView | null | undefined,
): ChannelConversionState {
  command = command ?? null;
  job = job ?? null;
  // A newly admitted Retry/Cancel must not settle from the preceding job snapshot.
  if (command?.status === "pending") return { status: "pending", command, job };
  if (job) {
    switch (job.status) {
      case "pending":
      case "running": return { status: "running", command, job };
      case "failed": return { status: "failed", command, job };
      case "canceled": return { status: "canceled", command, job };
      case "done": return { status: "done", command, job };
    }
  }
  // Admission failure does not mean that the source was fenced. In particular,
  // a rejected command must not override an existing active job above.
  if (command?.status === "failed") return { status: "failed", command, job: null };
  return { status: "idle", command, job: null };
}

function isActiveNonBlockingConversionJob(job: ChannelConversionJobView | null | undefined): job is ChannelConversionJobView {
  return isActiveChannelConversionJob(job) && job?.blocksSending === false;
}

/** Conversion-specific write block only; callers still enforce archive/RBAC. */
export function conversionStateBlocksSending(state: ChannelConversionState): boolean {
  if (state.status === "pending") {
    // Canceling or retrying an active non-blocking job (e.g. online move or
    // post-switch cleanup) does not fence writes. Start, unknown jobs, and
    // compensated failures (rollbackState: "restored") still block during admission.
    if (
      (state.command.kind === "cancel" || state.command.kind === "retry")
      && isActiveNonBlockingConversionJob(state.job)
      && (!state.command.jobId || state.command.jobId === state.job.id)
    ) {
      return false;
    }
    return true;
  }
  if (typeof state.job?.blocksSending === "boolean") return state.job.blocksSending;
  return isActiveChannelConversionJob(state.job);
}
