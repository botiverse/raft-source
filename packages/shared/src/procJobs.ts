// `raft proc` (#proj-raft-computer:#59): background jobs the Computer runs on
// behalf of one agent. The daemon spawns, records, adopts and stops them; the
// CLI reaches it through the agent credential proxy (`/internal/agent-api/proc*`,
// daemonApiContract.ts). Shared so both sides name the same limits and codes.

/**
 * What a daemon that runs jobs declares (proxy responses, `runtime-version`,
 * `X-Raft-Client-Capabilities`). Every proc response keeps `capability:
 * "proc@1"`, so a CLI that knows only `proc@1` keeps working against a newer
 * daemon; what the daemon adds is in the response's `capabilities` list.
 */
export const PROC_CAPABILITY = "proc@1";
/** `raft proc start --restart` (#proj-raft-computer:#166): the daemon restarts a job by its policy. */
export const PROC_RESTART_CAPABILITY = "proc@2";
/** Every proc capability this build declares, oldest first. */
export const PROC_CAPABILITIES = [PROC_CAPABILITY, PROC_RESTART_CAPABILITY] as const;

/**
 * A job's restart policy (`raft proc start --restart`), as Docker names them:
 * `no` (the default: never), `on-failure[:N]` (after an exit other than code
 * 0, at most N times when N is given), `always` (after any exit; Docker's
 * `unless-stopped`: a stop by the agent, a person, the agent's stop, delete or
 * move, or `raft-computer stop --jobs` ends it for good).
 */
export type ProcRestartPolicy =
  | { mode: "no" }
  | { mode: "on-failure"; maxRetries: number | null }
  | { mode: "always" };

/** The largest N `on-failure:N` takes. */
export const PROC_RESTART_MAX_RETRIES = 1000;
/** The wait before the first restart; it doubles with each restart in a row. */
export const PROC_RESTART_BACKOFF_INITIAL_MS = 1_000;
/** The longest wait between two restarts. */
export const PROC_RESTART_BACKOFF_MAX_MS = 60_000;
/** A run at least this long sets the wait back to the first one. */
export const PROC_RESTART_BACKOFF_RESET_MS = 10 * 60_000;

/** `no`, `on-failure`, `on-failure:5`, `always`; null for anything else. */
export function parseProcRestartPolicy(text: unknown): ProcRestartPolicy | null {
  if (typeof text !== "string") return null;
  if (text === "no") return { mode: "no" };
  if (text === "always") return { mode: "always" };
  if (text === "on-failure") return { mode: "on-failure", maxRetries: null };
  const match = /^on-failure:([1-9][0-9]{0,3})$/.exec(text);
  if (!match) return null;
  const maxRetries = Number(match[1]);
  return maxRetries <= PROC_RESTART_MAX_RETRIES ? { mode: "on-failure", maxRetries } : null;
}

/** The policy as `--restart` takes it. */
export function formatProcRestartPolicy(policy: ProcRestartPolicy): string {
  if (policy.mode === "on-failure") return policy.maxRetries === null ? "on-failure" : `on-failure:${policy.maxRetries}`;
  return policy.mode;
}

/** The wait before restart number `step` + 1 of a run of restarts in a row (0 for the first). */
export function procRestartBackoffMs(step: number): number {
  const safe = Math.max(0, Math.min(Math.floor(step), 30));
  return Math.min(PROC_RESTART_BACKOFF_MAX_MS, PROC_RESTART_BACKOFF_INITIAL_MS * 2 ** safe);
}

/** `code 1`, `SIGKILL`, `memory_limit (4 GB)`, or `an unknown status`: how a run ended, for the list and the notice. */
export function formatProcExitStatus(exit: { exitCode: number | null; exitSignal: string | null; exitReason?: ProcExitReason | null; memoryMaxBytes?: number | null }): string {
  if (exit.exitReason === "memory_limit") return exit.memoryMaxBytes ? `memory_limit (${formatProcMemoryCap(exit.memoryMaxBytes)})` : "memory_limit";
  if (exit.exitCode !== null) return `code ${exit.exitCode}`;
  if (exit.exitSignal && /^SIG[A-Z0-9]{1,16}$/.test(exit.exitSignal)) return exit.exitSignal;
  return "an unknown status";
}

/** A job name: what `--name` accepts and what an automatic name is made into. */
export const PROC_NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
export const PROC_NAME_MAX_LENGTH = 40;

/** Jobs one agent can run at once (v1 default; an owner setting later). */
export const PROC_MAX_JOBS_PER_AGENT = 8;

/** One job log's size before it is rotated once to `<name>.log.1` (v1 default). */
export const PROC_LOG_MAX_BYTES = 20 * 1024 * 1024;

/**
 * The memory one job may use (its whole process group or scope) before the
 * Computer stops it, unless the machine's owner sets another in
 * `PROC_CONFIG_FILE` (#proj-raft-computer:#114).
 */
export const PROC_MEMORY_MAX_DEFAULT_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * The owner's job settings, `<Raft home>/computer/proc.json`, read at every
 * `raft proc start`: `{ "memoryMaxMb": 4096 }`; 0 turns the cap off.
 */
export const PROC_CONFIG_FILE = "proc.json";
export const PROC_CONFIG_MEMORY_MAX_KEY = "memoryMaxMb";

/**
 * A restarting job's launch spec, `<machine dir>/proc/<agent>/<name>.spec.json`
 * (mode 0600; only for a policy other than `no`): its argv, directory and
 * environment without any variable Raft sets, so the daemon can start it
 * again. Removed when the job ends for good. Never read into a trace, a log,
 * `raft proc list` or a diagnostics bundle.
 */
export const PROC_JOB_SPEC_SUFFIX = ".spec.json";

/** The spec file's path below the machine directory, as path segments (`proc`, the agent, the file). */
export function procJobSpecPathSegments(agentId: string, name: string): [string, string, string] {
  return ["proc", agentId.replace(/[^a-zA-Z0-9_.-]/g, "_"), `${name}${PROC_JOB_SPEC_SUFFIX}`];
}

/**
 * Why a job ended other than the agent's own stop or the job's own exit:
 * `memory_limit`, the Computer stopped it at its cap; `owner_stop`, a person
 * stopped it from the Computer page (`stoppedBy` names them).
 */
export const PROC_EXIT_REASONS = ["memory_limit", "owner_stop"] as const;
export type ProcExitReason = (typeof PROC_EXIT_REASONS)[number];

/**
 * The Raft handle of the person who stopped a job from the Computer page, as
 * the server filled it in from the signed-in person (never the web's word):
 * letters, digits, `_`, `-` and `.`, at most 64 characters. Anything else is
 * read as absent ("stopped by a person").
 */
export const PROC_STOPPED_BY_PATTERN = /^[\p{L}\p{N}_.-]{1,64}$/u;

/** Whether a value is a stopper's handle as `PROC_STOPPED_BY_PATTERN` reads it. */
export function isValidProcStoppedBy(value: unknown): value is string {
  return typeof value === "string" && PROC_STOPPED_BY_PATTERN.test(value);
}

/** `exited: stopped by @tygg`: the same words in `raft proc list`, the Inbox notice and the Manual. */
export function formatProcOwnerStopExit(stoppedBy: string | null | undefined): string {
  return isValidProcStoppedBy(stoppedBy) ? `exited: stopped by @${stoppedBy}` : "exited: stopped by a person";
}

/** `4 GB`, `1.5 GB`, `512 MB`: a cap as the agent and the owner read it. */
export function formatProcMemoryCap(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (Number.isInteger(gb)) return `${gb} GB`;
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

/** `exited: memory_limit (4 GB)`: the same words in `raft proc list`, the Inbox notice and the Manual. */
export function formatProcMemoryLimitExit(memoryMaxBytes: number | null | undefined): string {
  return memoryMaxBytes ? `exited: memory_limit (${formatProcMemoryCap(memoryMaxBytes)})` : "exited: memory_limit";
}

/** `raft proc logs --follow` stops after this long, so a tool call never hangs. */
export const PROC_LOGS_FOLLOW_MAX_MS = 30_000;

/** Lines `raft proc logs` prints without `--tail`, and the most it prints with it. */
export const PROC_LOGS_DEFAULT_TAIL = 50;
export const PROC_LOGS_MAX_TAIL = 2_000;

/** The daemon's refusal codes (`code` of a 4xx/5xx proc response). */
export const PROC_ERROR_CODES = [
  "proc_unsupported",
  "proc_invalid_name",
  "proc_invalid_argv",
  "proc_invalid_cwd",
  "proc_name_taken",
  "proc_limit",
  "proc_not_found",
  "proc_spawn_failed",
  "proc_stop_unconfirmed",
  /** Linux: the agent runs in a scope of its own and the caller couldn't be confirmed to be in it. */
  "proc_scope_unconfirmed",
  /** The agent's runtime isn't known to run with full access (a job would get more than the agent has). */
  "proc_runtime_restricted",
  /** `--restart` is not `no`, `on-failure[:N]` or `always` (#166). */
  "proc_invalid_restart",
  /** #166: the daemon doesn't know what it set on the agent's launch, so it can't save a restart spec without it. */
  "proc_restart_unavailable",
] as const;
export type ProcErrorCode = (typeof PROC_ERROR_CODES)[number];

/** Whether a name is a valid job name. */
export function isValidProcName(name: unknown): name is string {
  return typeof name === "string" && PROC_NAME_PATTERN.test(name);
}

/**
 * The jobs ledger, `<machine dir>/proc-jobs.json`. The daemon writes it
 * (atomically); `raft-computer status` and `stop` read it to show and stop
 * the jobs without the daemon. A job is only ever signalled while its pid
 * still has the recorded `startIdentity` (the daemon's `readProcessIdentity`:
 * `linux:<starttime>` from `/proc/<pid>/stat`, `ps:<lstart>` elsewhere).
 */
export const PROC_JOB_LEDGER_FILE = "proc-jobs.json";

export interface ProcJobLedgerEntry {
  agentId: string;
  name: string;
  pid: number;
  pgid: number;
  /** Null until read (or when it could not be read): such a job is never signalled. */
  startIdentity: string | null;
  /** The command's basename, never its arguments. */
  command: string;
  startedAtMs: number;
  logPath: string;
  /** `created`: a user systemd scope of the job's own (Linux). */
  scope: "none" | "agent" | "created";
  state: "running" | "exited";
  exitCode: number | null;
  exitSignal: string | null;
  exitedAtMs: number | null;
  /** Taken over from an earlier daemon: its exit code can't be collected. */
  adopted: boolean;
  /** The cap the job ran under (bytes); absent or null: none (an older daemon wrote the entry). */
  memoryMaxBytes?: number | null;
  /** Set when the Computer ended the job itself; absent or null otherwise. */
  exitReason?: ProcExitReason | null;
  /** Who holds the job to its cap: the kernel (its own systemd scope) or the daemon's sampling; null: no cap. */
  memoryEnforcedBy?: "kernel" | "sampler" | null;
  /** The systemd scope unit of a capped `created` job (without `.scope`). */
  scopeUnit?: string;
  /** With `exitReason: "owner_stop"`: the handle of the person who stopped it (`PROC_STOPPED_BY_PATTERN`); null: not known. */
  stoppedBy?: string | null;
  /** The restart policy (`formatProcRestartPolicy`) when other than `no`; absent: `no` (or an older daemon). */
  restart?: string;
  /** Times the daemon has started the job again under its policy. */
  restartCount?: number;
  /** Restarts in a row with less than `PROC_RESTART_BACKOFF_RESET_MS` of run between them (the backoff's step). */
  restartStreak?: number;
  /** With `state: "exited"`: when the daemon starts it again; absent when it won't. */
  restartAtMs?: number;
  /** The policy gave up (`on-failure:N` used up): it is not started again. */
  restartGaveUp?: boolean;
  /**
   * With `restartAtMs`: the restart is due but waits for the agent's next
   * session on this daemon (no launch environment known for it yet, #166);
   * it starts as soon as that session launches.
   */
  restartWaiting?: boolean;
  /** How the previous run ended, for a job the daemon started again. */
  lastExitCode?: number | null;
  lastExitSignal?: string | null;
}

/** The optional fields (memory, exit reason, stopper) as written, or none: a value that isn't one of them is read as absent. */
function normalizeMemoryFields(job: ProcJobLedgerEntry): ProcJobLedgerEntry {
  const {
    memoryMaxBytes, exitReason, memoryEnforcedBy, scopeUnit, stoppedBy,
    restart, restartCount, restartStreak, restartAtMs, restartGaveUp, restartWaiting, lastExitCode, lastExitSignal,
    ...rest
  } = job;
  const policy = parseProcRestartPolicy(restart);
  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
  return {
    ...rest,
    ...(policy && policy.mode !== "no" ? { restart: formatProcRestartPolicy(policy) } : {}),
    ...(count(restartCount) ? { restartCount } : {}),
    ...(count(restartStreak) ? { restartStreak } : {}),
    ...(policy && policy.mode !== "no" && count(restartAtMs) ? { restartAtMs } : {}),
    ...(restartGaveUp === true ? { restartGaveUp } : {}),
    ...(restartWaiting === true && policy && policy.mode !== "no" && count(restartAtMs) ? { restartWaiting } : {}),
    ...(lastExitCode === null || Number.isSafeInteger(lastExitCode) ? { lastExitCode } : {}),
    ...(lastExitSignal === null || (typeof lastExitSignal === "string" && /^SIG[A-Z0-9]{1,16}$/.test(lastExitSignal)) ? { lastExitSignal } : {}),
    ...(Number.isSafeInteger(memoryMaxBytes) && memoryMaxBytes! > 0 ? { memoryMaxBytes } : {}),
    ...((PROC_EXIT_REASONS as readonly unknown[]).includes(exitReason) ? { exitReason } : {}),
    ...(memoryEnforcedBy === "kernel" || memoryEnforcedBy === "sampler" ? { memoryEnforcedBy } : {}),
    ...(typeof scopeUnit === "string" && /^raft-proc-[A-Za-z0-9_-]{1,80}$/.test(scopeUnit) ? { scopeUnit } : {}),
    ...(exitReason === "owner_stop" && isValidProcStoppedBy(stoppedBy) ? { stoppedBy } : {}),
  };
}

/** The ledger's well-formed entries; anything unreadable is none. */
export function parseProcJobLedger(text: string): ProcJobLedgerEntry[] {
  try {
    const parsed = JSON.parse(text) as { version?: unknown; jobs?: unknown };
    if (parsed?.version !== 1 || !Array.isArray(parsed.jobs)) return [];
    return parsed.jobs.filter((job): job is ProcJobLedgerEntry => Boolean(job)
      && typeof job === "object"
      && typeof job.agentId === "string"
      && isValidProcName(job.name)
      && Number.isInteger(job.pid) && job.pid > 0
      && Number.isInteger(job.pgid) && job.pgid > 0
      && (job.state === "running" || job.state === "exited"))
      .map((job) => normalizeMemoryFields(job));
  } catch {
    return [];
  }
}
