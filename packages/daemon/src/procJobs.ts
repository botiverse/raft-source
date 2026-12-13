/**
 * `raft proc` (#proj-raft-computer:#59): background jobs the Computer owns.
 *
 * An agent's long-running job (a dev server, a watcher, a bot) is spawned by
 * the daemon, not by the agent's shell: `detached: true`, so it leads its own
 * process group, with stdout and stderr opened straight onto
 * `<machine dir>/proc/<agent>/<name>.log`, so a daemon restart never breaks
 * its output. Every job is recorded in `proc-jobs.json` next to
 * `runtime-processes.json` (pid, group, start identity, agent, name, the
 * command's basename, start time), and a job is only ever signalled while
 * its pid still has the recorded start identity (`readProcessIdentity`), so
 * a reused pid is never touched.
 *
 * - What ends them: `raft proc stop`; the owner's Stop of the agent, its
 *   deletion (the `agent:stop` reason, the workspace delete) and its
 *   migration away (`stopAllForAgent`); `raft-computer stop --jobs`, which
 *   reads this ledger itself (packages/computer procJobs.ts). A lifecycle
 *   stop of the agent and a daemon restart leave them running, and so does a
 *   service restart, except on Linux for a job in the service's cgroup (no
 *   user systemd, below).
 * - Stop: the same path as the orphan sweep (`reapRecordedOrphans`): SIGTERM
 *   to the group, the stop grace (`AGENT_STOP_KILL_GRACE_MS`), SIGKILL of the
 *   group and of what left it; `--force` skips the grace.
 * - Daemon restart: the next daemon adopts the ledger's live jobs whose start
 *   identity still matches; the runtime orphan sweep never reaps them
 *   (`RuntimeProcessLedgerDeps.isForeignChild`, `filterProcJobsFromRuntimeRecords`).
 * - Logs: capped at `PROC_LOG_MAX_BYTES` with one rotation (`<name>.log.1`),
 *   checked on a timer and at every `logs` read. The job writes through an
 *   O_APPEND descriptor, so the rotation is copy-then-truncate.
 * - Environment: the caller's own, with the per-session CLI channel variables
 *   replaced by the agent's stable entry `cli-transport/<agent>/current/`
 *   (`procJobEnvironment`), so a job that calls `raft` keeps working after the
 *   agent's session rotates. The daemon's own environment is never added,
 *   except `XDG_RUNTIME_DIR` / `DBUS_SESSION_BUS_ADDRESS` when the caller has
 *   none and the job runs through `systemd-run` (it needs them to reach the
 *   user manager).
 * - Linux: where the agent's runtime runs in a cgroup of its own (an agent
 *   scope), the job joins it, and only for a caller the daemon confirms to
 *   descend from that runtime (`decideJobScope`); otherwise the start is
 *   refused. Where it has none and user systemd answers (`detectUserSystemd`),
 *   the job runs in a transient user scope of its own
 *   (`systemd-run --user --scope --unit raft-proc-<agent8>-<name> --collect -- argv`),
 *   so a restart of the Computer service (whose cgroup it would otherwise
 *   share) does not end it. `systemd-run --scope` registers its own pid as the
 *   scope and then execs the command: the recorded pid, group (it leads its
 *   own, `detached`) and start identity are the command's. Without user
 *   systemd the job stays in the service's cgroup and `start` says it stops
 *   with the service (`stopsWithService`). The ledger records `scope`.
 * - Memory (#proj-raft-computer:#114): each job runs under a cap, read at
 *   its start from the owner's `<Raft home>/computer/proc.json`
 *   (`readProcMemoryMaxBytes`; default `PROC_MEMORY_MAX_DEFAULT_BYTES`, 4 GB).
 *   In a scope of its own (`created`) the scope gets `MemoryMax` and
 *   `MemorySwapMax=0`, plus `OOMPolicy=kill` where scopes take it (systemd
 *   253 on), so an OOM kill ends the whole scope, not one process in it. The
 *   kernel is trusted to enforce it (`memoryEnforcedBy: "kernel"`) only with
 *   `OOMPolicy` and once the job's own cgroup is seen to carry the cap
 *   (`memory.max`; a user manager without the memory controller accepts
 *   `MemoryMax` and ignores it); otherwise the job is sampled as below. A
 *   capped scope is started without `--collect`, under a unit name of its own
 *   (`<procScopeUnitName>-<start time>`, so an earlier failed unit never
 *   blocks a start): its cgroup (and `memory.events`) is gone by the time the
 *   job's exit is seen, and only a unit kept as failed still says why
 *   (`Result=oom-kill`, which systemd takes from the cgroup's `oom_kill`
 *   count); it is read once the unit has settled, then reset
 *   (`ProcScopeUnitOps`). Anywhere else (macOS, Linux without user systemd, a
 *   job in the agent's scope) the daemon samples the job's process group
 *   every 15 s (`sampleMemory`, resident memory from `ps`, which counts pages
 *   shared between the group's processes once per process) and stops it, as
 *   `--force` does, after `PROC_MEMORY_OVER_CAP_SAMPLES` samples in a row over
 *   the cap. A process that left the group (`setsid`), or outlived the job's
 *   lead process, is not counted there: a known gap. Either way the job's
 *   record says `exitReason: "memory_limit"` and the agent gets one Inbox
 *   notice per job (`onMemoryLimit`, apps/proc), unless its restart policy
 *   starts it again (below): a memory_limit stop counts as a failure.
 * - Restart (#proj-raft-computer:#166, `proc@2`): `raft proc start --restart
 *   no|on-failure[:N]|always`, default `no` (never). After an exit the policy
 *   allows (`on-failure`: any but code 0, an unknown one included), the job
 *   is started again under the same name after a wait that starts at 1 s and
 *   doubles per restart in a row, at most 60 s, back to 1 s after a run of
 *   10 min (`procRestartBackoffMs`). Never after a stop: `raft proc stop`, a
 *   person's Stop, the agent's stop/delete/move or Codex access change
 *   (`stopAllForAgent`), `raft-computer stop --jobs` (it removes the spec,
 *   below). When `on-failure:N` is used up the agent gets one Inbox notice
 *   (`onRestartGaveUp`); none per restart.
 *   - Spec: such a job's argv, directory and environment are kept in
 *     `<machine dir>/proc/<agent>/<name>.spec.json` (0600, written
 *     atomically; `writeProcJobSpec`) so a later daemon can start it again.
 *     The environment is the caller's WITHOUT any variable Raft sets
 *     (`procJobSpecEnvironment`: every `SLOCK_*` / `RAFT_*`, the per-session
 *     channel, the launch directory on PATH) and without the calling
 *     runtime's own session variables (`PROC_RUNTIME_SESSION_ENV`: Claude's
 *     session id and messaging token, Codex's thread id, ...; also dropped
 *     from an older spec when it is read): no agent token, server or agent
 *     id, CLI channel or runtime session is written. A restart takes those from the agent's
 *     launch configuration at that moment (`restartEnvironment`, core.ts)
 *     and the stable entry, whose `raft` reads the agent's current
 *     credential at each call. Without a launch layer for the agent (this
 *     daemon started after its latest launch) a due restart is not run: it
 *     waits (`restartWaiting`, no attempt used) for the agent's next launch
 *     (`agentLaunched`, from `noteAgentLaunchEnvLayer`), which runs it at
 *     once; the agent gets one Inbox notice per job (`onRestartWaiting`)
 *     that wakes it, so that launch happens. The spec is removed when the job ends for
 *     good, on any stop, and when the agent is deleted or moved; it never
 *     goes into a trace, a log, `raft proc list` or a diagnostics bundle
 *     (those read only `traces/` and `<Raft home>/computer/`).
 *   - Daemon restart: an adopted job keeps its policy (ledger `restart`, the
 *     spec); a job found gone at adoption (one that stopped with the service,
 *     Linux without user systemd) and a restart that was due are started
 *     again by the policy.
 * - Windows: not in v1 (no daemon support, `proc@1` not declared).
 *
 * Invariant: a job runs as the daemon's user, outside the agent's runtime,
 * with everything that user can reach, not inside whatever the runtime
 * confines its tools to. That grants nothing new only because every runtime
 * runs its agent with full access today (`bypassPermissions`,
 * `danger-full-access`, `--dangerously-skip-permissions`, `--yolo`, ...;
 * `procRuntimeAccess.ts`). `start` refuses an agent whose runtime is not known
 * to run that way (unknown counts as not). If a runtime ever runs sandboxed,
 * its jobs need the same sandbox before it may be listed there.
 *
 * Trace events (`daemon.proc.started|stopped|exited|adopted`) carry counts and
 * codes only; never the command or its arguments.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  CLI_STABLE_ENTRY_DIRNAME,
  daemonApiProcStartBodySchema,
  isValidProcName,
  workerOneLine as one,
  isValidProcStoppedBy,
  formatProcRestartPolicy,
  parseProcJobLedger,
  parseProcRestartPolicy,
  PROC_CAPABILITIES,
  PROC_CAPABILITY,
  PROC_CONFIG_FILE,
  PROC_CONFIG_MEMORY_MAX_KEY,
  PROC_JOB_LEDGER_FILE,
  PROC_LOG_MAX_BYTES,
  PROC_LOGS_DEFAULT_TAIL,
  PROC_LOGS_MAX_TAIL,
  PROC_MAX_JOBS_PER_AGENT,
  PROC_MEMORY_MAX_DEFAULT_BYTES,
  PROC_JOB_SPEC_SUFFIX,
  PROC_NAME_MAX_LENGTH,
  PROC_RESTART_BACKOFF_RESET_MS,
  procJobSpecPathSegments,
  procRestartBackoffMs,
  type ProcErrorCode,
  type ProcExitReason,
  type ProcJobLedgerEntry,
  type ProcJobStopOutcome,
  type ProcJobsSnapshotJob,
  type ProcRestartPolicy,
} from "@botiverse/raft-shared";
import { AGENT_STOP_KILL_CONFIRM_MS, AGENT_STOP_KILL_GRACE_MS } from "./drivers/processStop";
import { ancestorChain, readProcessIdentity, type ProcessIdentityDeps, type ProcessTreeDeps } from "./drivers/processTree";
import {
  reapRecordedOrphans,
  writeLedgerFileAtomic,
  type RuntimeProcessRecord,
} from "./drivers/runtimeProcessLedger";
import { ambientProcessEnv } from "./processEnvPatch";
import { CODEX_ACCESS_PROC_REFUSALS, restrictingCodexAccess, runtimeRunsWithFullAccess, startCodexAccess, type CodexAccessSide } from "./procRuntimeAccess";
import { PROC_RUNTIME_SESSION_ENV, PROC_SHELL_SESSION_ENV_NAMES, type ProcRuntimeSessionEnv } from "./procRuntimeSessionEnv";
import type { CodexAccess } from "@botiverse/raft-shared";

export { PROC_JOB_LEDGER_FILE };

/**
 * Whether this daemon runs `raft proc` jobs on `platform`: it starts its
 * `ProcJobManager` (and so declares `proc@1`) with the machine lock, which it
 * takes before any agent starts, everywhere but Windows (v1). The standing
 * prompt's Background jobs entry follows the same answer (cliTransport.ts).
 */
export function daemonRunsProcJobs(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}
/** Exited jobs one agent's list keeps (the newest), so `list` can show how a job ended. */
const PROC_EXITED_KEPT_PER_AGENT = 8;
const PROC_ROTATE_INTERVAL_MS = 15_000;
const PROC_LOGS_TAIL_READ_BYTES = 1024 * 1024;
const PROC_LOGS_FOLLOW_READ_BYTES = 256 * 1024;
/** Samples in a row over its cap before a sampled job is stopped (one 15 s sample alone may catch a spike). */
export const PROC_MEMORY_OVER_CAP_SAMPLES = 2;
const SYSTEMCTL_TIMEOUT_MS = 3_000;
/** Every job scope (`systemctl --user reset-failed` takes a glob). */
export const PROC_FAILED_SCOPES_PATTERN = "raft-proc-*";
/** How long an ended scope may take to settle (inactive or failed) before its `Result` is read. */
const SCOPE_SETTLE_MS = 3_000;
/** The first systemd whose scope units take `OOMPolicy=` (its NEWS, "CHANGES WITH 253"). */
export const SYSTEMD_SCOPE_OOM_POLICY_VERSION = 253;
/** How long a new scoped job's cgroup is looked for, to see that it carries the cap. */
const SCOPE_CAP_CONFIRM_MS = 1_000;

// The per-session CLI channel (cliTransport.ts). Named here, not imported:
// cliTransport imports the proxy, which serves these jobs.
const SLOCK_CLI_TRANSPORT_DIR_ENV = "SLOCK_CLI_TRANSPORT_DIR";
const SLOCK_AGENT_LAUNCH_DIR_ENV = "SLOCK_AGENT_LAUNCH_DIR";
/**
 * Values the launch's wrapper set on the CLI process for that one launch: the
 * stable entry sets its own current ones each time a job runs `raft`.
 */
const PER_SESSION_ENV = [
  "SLOCK_AGENT_LAUNCH_ID",
  "SLOCK_AGENT_PROXY_URL",
  "SLOCK_AGENT_PROXY_TOKEN",
  "SLOCK_AGENT_PROXY_TOKEN_FILE",
  "SLOCK_AGENT_ACTIVE_CAPABILITIES",
  "SLOCK_CLI_MANAGED_FORWARD_ATTEMPT",
  "RAFT_CLI_ENTRY",
] as const;

export type ProcScope = "none" | "agent" | "created";
/** `codex_access` (task #113): the agent now runs Codex sandboxed or under its own config, so its full-access jobs stop. */
export type ProcStopReason = "agent" | "force" | "owner_stop" | "agent_deleted" | "migrated" | "uninstall" | "memory_limit" | "codex_access";

/**
 * The job stop an `agent:stop` brings, from its optional `reason` (read as an
 * unknown value: an older server sends none). `owner_stop`, `deleted` and
 * `migrated` stop the agent's jobs; `lifecycle`, no reason or anything else
 * leave them running (null).
 */
export function procStopReasonForAgentStop(reason: unknown): ProcStopReason | null {
  switch (reason) {
    case "owner_stop":
      return "owner_stop";
    case "deleted":
      return "agent_deleted";
    case "migrated":
      return "migrated";
    default:
      return null;
  }
}

/** One ledger entry (shared `ProcJobLedgerEntry`: `raft-computer` reads the same file). */
export type ProcJobRecord = ProcJobLedgerEntry & { scope: ProcScope };

/** The `systemd-run --version` major (`systemd 259 (...)`), or null. */
export function parseSystemdVersion(text: string): number | null {
  const match = /^systemd (\d+)\b/m.exec(text);
  return match ? Number(match[1]) : null;
}

interface ProcLedgerFile {
  version: 1;
  jobs: ProcJobRecord[];
}

export interface ProcJobWire {
  name: string;
  pid: number;
  state: "running" | "exited";
  command: string;
  startedAt: string;
  exitedAt: string | null;
  exitCode: number | null;
  exitSignal: string | null;
  logPath: string;
  scope: ProcScope;
  adopted: boolean;
  memoryMaxBytes: number | null;
  exitReason: ProcExitReason | null;
  /** With `owner_stop`: the handle of the person who stopped it; null: not known. */
  stoppedBy: string | null;
  /** `proc@2`, a policy other than `no`: the policy, restarts so far, the next start, whether it gave up, the previous run's end. */
  restart?: string;
  restartCount?: number;
  restartAt?: string;
  restartGaveUp?: boolean;
  /** With `restartAt`: it waits for the agent's next session on this Computer. */
  restartWaiting?: boolean;
  lastExitCode?: number | null;
  lastExitSignal?: string | null;
}

export type ProcTrace = (name: string, attrs: Record<string, unknown>, status?: "ok" | "error") => void;

export interface ProcJobManagerOptions {
  machineDir: string;
  platform?: NodeJS.Platform;
  /**
   * Running a job in a user systemd scope of its own (`detectUserSystemd`).
   * Default: on Linux, detected on the daemon's PATH; elsewhere off. Tests
   * turn it on with a PATH holding a fake `systemctl` and `systemd-run`.
   */
  userSystemd?: { pathEnv?: string } | false;
  trace?: ProcTrace;
  graceMs?: number;
  confirmMs?: number;
  maxJobsPerAgent?: number;
  logMaxBytes?: number;
  /** 0 turns the rotation/liveness timer off (tests drive `sweep()`). */
  rotateIntervalMs?: number;
  identity?: ProcessIdentityDeps;
  now?: () => number;
  /** Linux cgroup files (`/proc/<pid>/cgroup`, `cgroup.procs`); tests replace them. */
  cgroup?: ProcCgroupDeps;
  /** The process listing a caller's parent chain is read from (tests replace it). */
  tree?: ProcessTreeDeps;
  /** The agent's runtime processes, from the runtime ledger (`RuntimeProcessLedgerService.runtimeProcessesForAgent`). */
  runtimeRoots?: (agentId: string) => readonly ProcRuntimeRoot[];
  /**
   * S-8: the Codex access of the config the agent has taken but not restarted
   * into (OarAgentHost `takenCodexAccess`); a start stays within it as well
   * as within the calling launch's (`startCodexAccess`). Absent: the launch's only.
   */
  takenCodexAccess?: (agentId: string) => CodexAccessSide | null;
  /** A new job's memory cap in bytes, null for none; read at each start. Default: `PROC_MEMORY_MAX_DEFAULT_BYTES`. */
  memoryMaxBytes?: () => number | null;
  /** Resident memory per process group (bytes); groups it can't see are absent. Default: `ps`. */
  memoryUsage?: (pgids: readonly number[]) => Promise<Map<number, number>>;
  /** A job scope's systemd unit (Linux, `created`). Default: `systemctl --user`. */
  scopeUnits?: ProcScopeUnitOps;
  /** The Computer stopped the job at its cap; called once per stop, after the record says so. */
  onMemoryLimit?: (job: ProcJobRecord) => void;
  /** A person stopped the job from the Computer page (`stopByOwner`); called after the record says so. */
  onOwnerStop?: (job: ProcJobRecord) => void;
  /** The jobs changed (a start, an exit, a stop, adoption): called on every ledger write. */
  onChange?: () => void;
  /**
   * #154: a job of `agentId` was found exited (its child's exit, an adopted
   * job gone at the sweep, a stop) and will not be started again: once per
   * job, after its record says so. A job its policy restarts still counts as
   * the agent's (`hasRunningJobs`) until it ends for good.
   */
  onJobExited?: (agentId: string) => void;
  /**
   * #166: what Raft sets on a job of `agentId` started again by its policy,
   * from the agent's launch configuration now (never from the spec file):
   * its Raft variables, its stable entry and runtime. Null: the daemon can't
   * name them, and the job is not started again.
   */
  restartEnvironment?: (agentId: string) => ProcRestartEnvironment | null;
  /**
   * #166: what the daemon set on the agent's latest launch over its own
   * environment (agentLaunchEnvLayer.ts), or null when it knows none. A start
   * with a restart policy needs it (those variables are left out of the
   * spec); none: refused. Default: none.
   */
  launchEnvLayer?: (agentId: string) => Readonly<Record<string, string>> | null;
  /** #166: more provider credential names never saved in a spec (core.ts: the Claude driver's list). */
  providerCredentialEnvNames?: readonly string[];
  /** #166: `on-failure:N` was used up: called once, after the record says so (`restartGaveUp`). */
  onRestartGaveUp?: (job: ProcJobRecord) => void;
  /**
   * #166: a restart came due while the daemon knows no launch layer for the
   * agent (`launchEnvLayer` null: this daemon started after the agent's
   * latest launch), so it waits for the agent's next session
   * (`restartWaiting`, `agentLaunched`). Called once per job per daemon,
   * after the record says so: its notice wakes the agent, and that launch
   * runs the restart.
   */
  onRestartWaiting?: (job: ProcJobRecord) => void;
  /** When a restart is due (tests replace it). Returns its cancel. Default: an unref'ed timer. */
  scheduleRestart?: (run: () => void, delayMs: number) => () => void;
}

/** What a restart puts back on the job's environment (`ProcJobManagerOptions.restartEnvironment`). */
export interface ProcRestartEnvironment {
  /** Raft's own variables for the agent (identity, home, runtime); the channel comes from `stableEntryDir`. */
  env: Record<string, string>;
  /** The agent's stable entry `cli-transport/<agent>/current/`, or null. */
  stableEntryDir: string | null;
  /** The agent's runtime (`claude`, `codex`, ...), for the full-access check; null when not known. */
  runtime: string | null;
}

export interface ProcScopeUnitOps {
  /** The scope's `Result` (`oom-kill`, `success`, ...), or null when the unit is gone or unreadable. */
  result(unit: string): Promise<string | null>;
  /** Drop a failed scope, so the name can be used again. Never throws. */
  resetFailed(unit: string): Promise<void>;
}

export interface ProcCgroupDeps {
  read(file: string): string;
  write(file: string, text: string): void;
  root: string;
}

export interface ProcStartInput {
  name?: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** The CLI's own pid: a claim, checked against the agent's runtime (`decideJobScope`). */
  callerPid?: number;
  /** `cli-transport/<agent>/current/` of the calling launch; null when it has none. */
  stableEntryDir: string | null;
  /** The calling launch's runtime id (`claude`, `codex`, ...); null when the launch didn't say. */
  runtime: string | null;
  /** Task #113: the calling launch's Codex access choice; absent or null is All Access. */
  codexAccess?: CodexAccess | null;
  /** The calling launch, when it has an id. */
  launchId: string | null;
  /** #166: the restart policy; absent is `no`. */
  restart?: ProcRestartPolicy;
}

export type ProcFailure = { ok: false; status: number; code: ProcErrorCode; message: string };
/** `stopsWithService`: the job shares the Computer service's cgroup (Linux without user systemd), so a service restart ends it. */
export type ProcStartResult = { ok: true; job: ProcJobRecord; autoNamed: boolean; stopsWithService: boolean } | ProcFailure;
export type ProcStopResult = { ok: true; job: ProcJobRecord; outcome: "exited" | "killed" | "already_exited"; graceMs: number } | ProcFailure;
export type ProcLogsResult = { ok: true; job: ProcJobRecord; text: string; offset: number; rotated: boolean } | ProcFailure;

const defaultCgroup: ProcCgroupDeps = {
  read: (file) => readFileSync(file, "utf8"),
  write: (file, text) => writeFileSync(file, text),
  root: "/sys/fs/cgroup",
};

const safePathPart = (value: string) => value.replace(/[^a-zA-Z0-9_.-]/g, "_");

/** `<machine dir>/proc/<agent>/<name>.log`: built only from the agent id and a validated name. */
export function procJobLogPath(machineDir: string, agentId: string, name: string): string {
  return path.join(machineDir, "proc", safePathPart(agentId), `${name}.log`);
}

/** `<machine dir>/proc/<agent>/<name>.spec.json`: a restarting job's launch spec (see the header). */
export function procJobSpecPath(machineDir: string, agentId: string, name: string): string {
  return path.join(machineDir, ...procJobSpecPathSegments(agentId, name));
}

/** A restarting job's launch spec. Never traced, logged or listed. */
export interface ProcJobSpec {
  version: 1;
  agentId: string;
  name: string;
  argv: string[];
  cwd: string;
  /** The caller's environment without Raft's variables (`procJobSpecEnvironment`). */
  env: Record<string, string>;
  restart: string;
  /** The runtime the job was started from (its full-access check), for a restart before the daemon knows the agent's current one. */
  runtime: string | null;
}

/** Variable families Raft sets on an agent's runtime and CLI (cliTransport.ts `prepareCliTransport`, the wrappers). */
const RAFT_ENV_PREFIXES = ["SLOCK_", "RAFT_"] as const;

/**
 * Model provider credentials and config a runtime may get from the daemon,
 * from a launch or from the daemon's own environment: never saved in a spec,
 * by name, even when the launch layer doesn't list them. core.ts adds the
 * Claude driver's full list (`CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS`,
 * `ProcJobManagerOptions.providerCredentialEnvNames`).
 */
export const PROC_PROVIDER_CREDENTIAL_ENV_NAMES: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "ANTHROPIC_BEDROCK_MANTLE_API_KEY",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_API_KEY",
  "OPENCODE_CONFIG_CONTENT",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "CURSOR_API_KEY",
];


/**
 * Whether the daemon knows a runtime's session variables
 * (`PROC_RUNTIME_SESSION_ENV`, procRuntimeSessionEnv.ts). A `--restart`
 * start from a runtime it doesn't (grok: not measured yet) is refused, and a spec from one
 * is not run again: its session variables would be saved and passed on. A
 * spec with no runtime gets every runtime's list.
 */
export function procRestartKnowsRuntimeSessionEnv(runtime: string | null): boolean {
  return runtime === null || Object.prototype.hasOwnProperty.call(PROC_RUNTIME_SESSION_ENV, runtime);
}

/** Runtimes `--restart` is offered for (the CLI help and the manual name them). */
export const PROC_RESTART_RUNTIMES: readonly string[] = Object.keys(PROC_RUNTIME_SESSION_ENV);

/** The runtime's session variables (`PROC_RUNTIME_SESSION_ENV`); an unknown or missing runtime: every runtime's. */
function runtimeSessionEnv(runtime: string | null): ProcRuntimeSessionEnv {
  const own = runtime && Object.prototype.hasOwnProperty.call(PROC_RUNTIME_SESSION_ENV, runtime) ? PROC_RUNTIME_SESSION_ENV[runtime] : null;
  const lists = own ? [own] : Object.values(PROC_RUNTIME_SESSION_ENV);
  return {
    names: [...PROC_SHELL_SESSION_ENV_NAMES, ...lists.flatMap((list) => list.names)],
    prefixes: lists.flatMap((list) => list.prefixes),
  };
}

/** `env` without the runtime's session variables and shell bookkeeping; the names removed. */
export function withoutRuntimeSessionEnv(
  env: Record<string, string>,
  runtime: string | null,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const fold = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
  const session = runtimeSessionEnv(runtime);
  const names = new Set(session.names.map(fold));
  const prefixes = session.prefixes.map(fold);
  const removed: string[] = [];
  for (const name of Object.keys(env)) {
    const folded = fold(name);
    if (names.has(folded) || prefixes.some((prefix) => folded.startsWith(prefix))) {
      delete env[name];
      removed.push(name);
    }
  }
  return removed;
}

/**
 * The environment a spec keeps: only what the caller added itself. Without
 * every variable the daemon set on the calling agent's launch (`launchLayer`,
 * agentLaunchEnvLayer.ts: its configured env vars, provider credentials,
 * runtime context, Raft's own; PATH excepted, kept without the CLI transport
 * directories), every `SLOCK_*` / `RAFT_*` variable (ids, the per-session
 * channel and its token file, a raw token an older wrapper might have
 * passed) and every provider credential by name
 * (`PROC_PROVIDER_CREDENTIAL_ENV_NAMES`). A restart puts the agent's current
 * ones back. Also without the calling runtime's own session variables
 * (`PROC_RUNTIME_SESSION_ENV`, `runtime`; unknown: every runtime's), which
 * nothing puts back: the next session has its own.
 */
export function procJobSpecEnvironment(
  callerEnv: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
  launchLayer: Readonly<Record<string, string>> | null = null,
  extraCredentialNames: readonly string[] = [],
  runtime: string | null = null,
): Record<string, string> {
  const env = procJobEnvironment(callerEnv, null, platform);
  withoutRuntimeSessionEnv(env, runtime, platform);
  const fold = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
  const layered = new Set(Object.keys(launchLayer ?? {}).map(fold).filter((name) => name.toUpperCase() !== "PATH"));
  const named = new Set([...PROC_PROVIDER_CREDENTIAL_ENV_NAMES, ...extraCredentialNames].map(fold));
  for (const name of Object.keys(env)) {
    const folded = fold(name);
    if (RAFT_ENV_PREFIXES.some((prefix) => folded.startsWith(prefix)) || layered.has(folded) || named.has(folded)) delete env[name];
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const pathKey = platform === "win32" ? Object.keys(env).find((name) => name.toLowerCase() === "path") : "PATH";
  if (pathKey && env[pathKey] !== undefined) {
    const marker = `${path.sep}cli-transport${path.sep}`;
    env[pathKey] = env[pathKey]!.split(delimiter).filter((entry) => entry.length > 0 && !`${entry}${path.sep}`.includes(marker)).join(delimiter);
  }
  return env;
}

/** Write a spec atomically, 0600 from its first byte, in a 0700 directory. False when it could not be written. */
export function writeProcJobSpec(file: string, spec: ProcJobSpec): boolean {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify(spec), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false;
  }
}

/**
 * A spec as written for this job, or null (missing, unreadable, another
 * job's). Without its runtime's session variables (`withoutRuntimeSessionEnv`):
 * a spec written before they were left out is rewritten without them, so the
 * next restart neither passes them on nor leaves them on disk.
 */
export function readProcJobSpec(file: string, agentId: string, name: string, platform: NodeJS.Platform = process.platform): ProcJobSpec | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ProcJobSpec> | null;
    if (!parsed || parsed.version !== 1 || parsed.agentId !== agentId || parsed.name !== name) return null;
    if (!Array.isArray(parsed.argv) || parsed.argv.length === 0 || !parsed.argv.every((arg) => typeof arg === "string")) return null;
    if (typeof parsed.cwd !== "string" || !path.isAbsolute(parsed.cwd)) return null;
    if (!parsed.env || typeof parsed.env !== "object" || Array.isArray(parsed.env)) return null;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.env)) if (typeof value === "string") env[key] = value;
    const policy = parseProcRestartPolicy(parsed.restart);
    if (!policy || policy.mode === "no") return null;
    const runtime = typeof parsed.runtime === "string" && /^[a-z0-9-]{1,40}$/.test(parsed.runtime) ? parsed.runtime : null;
    const spec: ProcJobSpec = { version: 1, agentId, name, argv: [...parsed.argv], cwd: parsed.cwd, env, restart: formatProcRestartPolicy(policy), runtime };
    // Best effort: unwritten, the restart still runs without them and the next read tries again.
    if (withoutRuntimeSessionEnv(env, runtime, platform).length > 0) writeProcJobSpec(file, spec);
    return spec;
  } catch {
    return null;
  }
}

function removeFile(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // Gone already, or not ours to remove.
  }
}

/** Every job's exit that its policy restarts: a stop never is. */
function exitedWithFailure(job: ProcJobRecord): boolean {
  return job.exitCode !== 0 || job.exitSignal !== null || job.exitReason === "memory_limit";
}

/** Every refusal that leaves the agent no `raft proc` way ends with the one thing it can do instead. */
const PROC_FALLBACK = "start it with nohup inside your own process group and stop it with kill -- -<pgid>";

export function procRuntimeRestrictedMessage(runtime: string | null, codexAccess?: CodexAccess | null): string {
  if (runtime === "codex" && codexAccess) {
    return CODEX_ACCESS_PROC_REFUSALS[codexAccess];
  }
  const named = runtime && /^[a-z0-9-]{1,40}$/.test(runtime) ? `This agent's runtime (${runtime})` : "This agent's runtime";
  return `${named} isn't known to run with full access, and a job would run with more access than the agent has, so this Computer won't start it; ${PROC_FALLBACK}`;
}

export const PROC_SCOPE_UNCONFIRMED_MESSAGE =
  `This agent's commands run in their own resource scope on this Computer, and the daemon couldn't confirm this command runs inside it, so it won't start a job outside that budget; ${PROC_FALLBACK}`;

function failure(status: number, code: ProcErrorCode, message: string): ProcFailure {
  return { ok: false, status, code, message: one(message) };
}

function key(agentId: string, name: string): string {
  return `${agentId}\u0000${name}`;
}

/**
 * The job's environment: the caller's own, with the per-session CLI channel
 * replaced by the agent's stable entry (#13975). PATH entries naming the
 * caller's launch directory become the stable entry directory (put first if
 * none did), and `SLOCK_CLI_TRANSPORT_DIR` / `SLOCK_AGENT_LAUNCH_DIR` name the
 * stable entry, so even a host-global `raft` hands the job's command to it
 * (`resolveManagedTransportWrapper`). The launch's own proxy URL, token file
 * and launch id are dropped: the stable entry sets the current ones.
 */
export function procJobEnvironment(
  callerEnv: Readonly<Record<string, string>>,
  stableEntryDir: string | null,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = { ...callerEnv };
  const launchDir = env[SLOCK_CLI_TRANSPORT_DIR_ENV];
  for (const name of PER_SESSION_ENV) delete env[name];
  delete env[SLOCK_CLI_TRANSPORT_DIR_ENV];
  delete env[SLOCK_AGENT_LAUNCH_DIR_ENV];
  const delimiter = platform === "win32" ? ";" : ":";
  const pathKey = platform === "win32"
    ? Object.keys(env).find((name) => name.toLowerCase() === "path") ?? "PATH"
    : "PATH";
  const isLaunchDir = (entry: string) => Boolean(launchDir) && path.resolve(entry) === path.resolve(launchDir!);
  const entries = (env[pathKey] ?? "").split(delimiter).filter((entry) => entry.length > 0);
  let next: string[];
  if (stableEntryDir) {
    next = [];
    for (const entry of entries) {
      const value: string = isLaunchDir(entry) ? stableEntryDir : entry;
      if (value === stableEntryDir && next.includes(stableEntryDir)) continue;
      next.push(value);
    }
    if (!next.includes(stableEntryDir)) next.unshift(stableEntryDir);
    env[SLOCK_CLI_TRANSPORT_DIR_ENV] = stableEntryDir;
    env[SLOCK_AGENT_LAUNCH_DIR_ENV] = CLI_STABLE_ENTRY_DIRNAME;
  } else {
    next = entries.filter((entry) => !isLaunchDir(entry));
  }
  env[pathKey] = next.join(delimiter);
  return env;
}

/** The cgroup v2 path of a `/proc/<pid>/cgroup` text (`0::<path>`), or null. */
export function cgroupV2Path(text: string): string | null {
  for (const line of text.split("\n")) {
    if (line.startsWith("0::")) {
      const value = line.slice(3).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/** A runtime process of the agent, as the runtime ledger records it. */
export interface ProcRuntimeRoot {
  pid: number;
  startIdentity: string;
  launchId: string | null;
}

export type ProcScopeDecision =
  | { kind: "none" }
  | { kind: "agent"; cgroup: string }
  /** The agent runs in a scope of its own, and the caller could not be confirmed to be in it. */
  | { kind: "refuse" };

export interface ProcScopeDeps {
  cgroup?: ProcCgroupDeps;
  tree?: ProcessTreeDeps;
  identity?: ProcessIdentityDeps;
}

const inCgroupSubtree = (cgroup: string, root: string) => cgroup === root || cgroup.startsWith(`${root.replace(/\/+$/, "")}/`);

/**
 * Linux: which cgroup a new job of the agent joins. The daemon decides who
 * the caller is; the CLI's `callerPid` is only a claim.
 *
 * - The agent's runtime processes come from the runtime ledger (this launch's,
 *   when the ledger names launches), each still alive with its recorded start
 *   identity.
 * - The agent has a scope of its own when such a runtime runs in a cgroup
 *   other than the daemon's (`/proc/<runtime>/cgroup` vs `/proc/self/cgroup`).
 *   Without one, the job stays in the daemon's cgroup (`none`), whoever the
 *   caller is.
 * - With one, the caller is accepted only when its parent chain (one process
 *   listing, at most 64 steps) reaches one of those runtimes. The job then
 *   joins the caller's cgroup when that lies inside the runtime's, else the
 *   runtime's own. A caller that can't be confirmed is refused: the job never
 *   lands in the daemon's cgroup, out of the agent's budget.
 *
 * Off Linux there are no cgroups: `none`.
 */
export async function decideJobScope(
  input: {
    callerPid: number | undefined;
    launchId: string | null;
    roots: readonly ProcRuntimeRoot[];
    platform: NodeJS.Platform;
    /** #166: the daemon itself starts the job again (no caller): it joins a live runtime's own cgroup. */
    daemonOwned?: boolean;
  },
  deps: ProcScopeDeps = {},
): Promise<ProcScopeDecision> {
  if (input.platform !== "linux") return { kind: "none" };
  const cgroup = deps.cgroup ?? defaultCgroup;
  const readCgroup = (pid: number | "self") => {
    try {
      return cgroupV2Path(cgroup.read(`/proc/${pid}/cgroup`));
    } catch {
      return null;
    }
  };
  const candidates = input.roots.filter((root) => !input.launchId || !root.launchId || root.launchId === input.launchId);
  const live = (await Promise.all(candidates.map(async (root) => {
    const identity = await readProcessIdentity(root.pid, { platform: input.platform, ...deps.identity });
    return identity?.startIdentity === root.startIdentity ? root : null;
  }))).filter((root): root is ProcRuntimeRoot => root !== null);
  if (live.length === 0) return { kind: "none" };
  const own = readCgroup("self");
  const rootCgroups = new Map(live.map((root) => [root.pid, readCgroup(root.pid)]));
  const scoped = (cg: string | null | undefined): cg is string => Boolean(cg) && cg !== "/" && cg !== own;
  if (![...rootCgroups.values()].some(scoped)) return { kind: "none" };
  if (input.daemonOwned) {
    const root = live.find((candidate) => scoped(rootCgroups.get(candidate.pid)));
    return root ? { kind: "agent", cgroup: rootCgroups.get(root.pid)! } : { kind: "none" };
  }
  const chain = input.callerPid ? await ancestorChain(input.callerPid, { platform: input.platform, ...deps.tree }) : [];
  const confirmed = live.find((root) => chain.includes(root.pid));
  if (!confirmed) return { kind: "refuse" };
  const rootCgroup = rootCgroups.get(confirmed.pid);
  if (!scoped(rootCgroup)) return { kind: "none" };
  const callerCgroup = readCgroup(input.callerPid!);
  return { kind: "agent", cgroup: callerCgroup && inCgroupSubtree(callerCgroup, rootCgroup) ? callerCgroup : rootCgroup };
}

/** Move a just-spawned job into a cgroup; false when the kernel refuses. */
export function moveJobIntoCgroup(cgroupPath: string, jobPid: number, deps: ProcCgroupDeps = defaultCgroup): boolean {
  try {
    deps.write(path.join(deps.root, cgroupPath, "cgroup.procs"), String(jobPid));
    return true;
  } catch {
    return false;
  }
}

/** The user systemd manager states in which it answers (`systemctl --user is-system-running`; `degraded` exits 1). */
const USER_SYSTEMD_REACHABLE_STATES = new Set(["initializing", "starting", "running", "degraded", "maintenance"]);
const AGENT_SHORT_PATTERN = /^[0-9a-f]{8}$/;

/** `name` on a PATH, as an absolute executable path, or null. */
function whichOnPath(name: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(":")) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

/**
 * Whether user systemd can take a job: `systemd-run` is on the PATH and
 * `systemctl --user is-system-running` reports a state of a running user
 * manager (its exit code alone is not enough: `degraded` exits 1;
 * `systemd-run --version` alone never contacts the manager). The absolute
 * `systemd-run`, or null.
 */
export async function detectUserSystemd(pathEnv: string): Promise<string | null> {
  const systemdRun = whichOnPath("systemd-run", pathEnv);
  const systemctl = whichOnPath("systemctl", pathEnv);
  if (!systemdRun || !systemctl) return null;
  const state = await new Promise<string>((resolve) => {
    // The ambient env carries XDG_RUNTIME_DIR / DBUS_SESSION_BUS_ADDRESS, which `systemctl --user` needs.
    execFile(systemctl, ["--user", "is-system-running"], { env: ambientProcessEnv(), timeout: 3_000, windowsHide: true }, (_err, stdout) => {
      resolve(String(stdout ?? "").trim());
    });
  });
  return USER_SYSTEMD_REACHABLE_STATES.has(state) ? systemdRun : null;
}

/**
 * `raft-proc-<agent8>-<name>.scope`'s unit name, only from the first 8 hex
 * characters of the agent id and a valid job name (`^[A-Za-z0-9_-]{1,40}$`):
 * nothing else reaches systemd. Null for anything else.
 */
export function procScopeUnitName(agentId: string, name: string): string | null {
  const agentShort = agentId.slice(0, 8).toLowerCase();
  if (!AGENT_SHORT_PATTERN.test(agentShort) || !isValidProcName(name)) return null;
  return `raft-proc-${agentShort}-${name}`;
}

/**
 * The argv that runs `argv` in a transient user scope (no shell: systemd-run
 * execs it). With a memory cap the kernel enforces it on the whole scope, and
 * the scope is kept when it fails, so its `Result` can say `oom-kill` (see the
 * header); without one it is collected at once.
 */
export function procScopeArgv(
  systemdRun: string,
  unit: string,
  argv: readonly string[],
  memoryMaxBytes: number | null = null,
  options: { oomPolicy?: boolean } = {},
): string[] {
  const limits = memoryMaxBytes
    ? ["-p", `MemoryMax=${memoryMaxBytes}`, "-p", "MemorySwapMax=0", ...(options.oomPolicy ? ["-p", "OOMPolicy=kill"] : [])]
    : ["--collect"];
  return [systemdRun, "--user", "--scope", "--unit", unit, ...limits, "--", ...argv];
}

/** `systemctl --user` for job scopes, found on `pathEnv`; every call gives up after 3 s. */
export function systemctlScopeUnitOps(pathEnv: string): ProcScopeUnitOps {
  const run = (args: string[]) => new Promise<string | null>((resolve) => {
    const systemctl = whichOnPath("systemctl", pathEnv);
    if (!systemctl) return resolve(null);
    execFile(systemctl, ["--user", ...args], { env: ambientProcessEnv(), timeout: SYSTEMCTL_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
      resolve(err ? null : String(stdout ?? "").trim());
    });
  });
  return {
    // systemd records the OOM kill when it handles the cgroup's event, which
    // may come after the job's exit is seen: wait (bounded) for the unit to
    // settle before reading why it ended.
    result: async (unit) => {
      for (let waited = 0; ; waited += 200) {
        const state = await run(["show", "--property=ActiveState", "--value", `${unit}.scope`]);
        if (state === null || !["active", "activating", "deactivating"].includes(state) || waited >= SCOPE_SETTLE_MS) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return (await run(["show", "--property=Result", "--value", `${unit}.scope`])) || null;
    },
    resetFailed: async (unit) => { await run(["reset-failed", `${unit}.scope`]); },
  };
}

/** Whether this host's scopes take `OOMPolicy=` (`systemd-run --version`). */
function scopesTakeOomPolicy(systemdRun: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(systemdRun, ["--version"], { env: ambientProcessEnv(), timeout: SYSTEMCTL_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
      const version = err ? null : parseSystemdVersion(String(stdout ?? ""));
      resolve(version !== null && version >= SYSTEMD_SCOPE_OOM_POLICY_VERSION);
    });
  });
}

/** Resident memory per process group from one `ps` listing (macOS and Linux), in bytes. */
export function readGroupMemoryBytes(pgids: readonly number[]): Promise<Map<number, number>> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-A", "-o", "pgid=,rss="], { env: ambientProcessEnv(), timeout: 5_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) return reject(err);
      resolve(sumGroupMemoryBytes(String(stdout), pgids));
    });
  });
}

/** `ps -o pgid=,rss=` rows (rss in KiB, as macOS and procps print it) summed per wanted group, in bytes. */
export function sumGroupMemoryBytes(psOutput: string, pgids: readonly number[]): Map<number, number> {
  const wanted = new Set(pgids);
  const totals = new Map<number, number>();
  for (const line of psOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pgid = Number(match[1]);
    if (!wanted.has(pgid)) continue;
    totals.set(pgid, (totals.get(pgid) ?? 0) + Number(match[2]) * 1024);
  }
  return totals;
}

/**
 * The owner's cap for new jobs from `<Raft home>/computer/proc.json`
 * (`{ "memoryMaxMb": 4096 }`): a whole number of MB, 0 for none. No file, or
 * one that can't be read as that, gives the default.
 */
export function readProcMemoryMaxBytes(raftHome: string, read: (file: string) => string = (file) => readFileSync(file, "utf8")): number | null {
  let value: unknown;
  try {
    value = (JSON.parse(read(path.join(raftHome, "computer", PROC_CONFIG_FILE))) as Record<string, unknown> | null)?.[PROC_CONFIG_MEMORY_MAX_KEY];
  } catch {
    return PROC_MEMORY_MAX_DEFAULT_BYTES;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return PROC_MEMORY_MAX_DEFAULT_BYTES;
  if (value === 0) return null;
  return Number.isSafeInteger(value * 1024 * 1024) ? value * 1024 * 1024 : PROC_MEMORY_MAX_DEFAULT_BYTES;
}

/** An automatic name: the command's basename in the name alphabet, unique among the agent's jobs. */
function automaticName(argv0: string, taken: (name: string) => boolean): string {
  const base = (path.basename(argv0).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "job")
    .slice(0, PROC_NAME_MAX_LENGTH - 4);
  if (!taken(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken(candidate)) return candidate;
  }
}

function readLedger(file: string): ProcJobRecord[] {
  try {
    return parseProcJobLedger(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

/**
 * The runtime orphan sweep's leftover without the proc jobs a ledger names
 * (same pid and start identity): those are adopted, never reaped.
 */
export function filterProcJobsFromRuntimeRecords(
  machineDir: string,
  records: readonly RuntimeProcessRecord[],
): RuntimeProcessRecord[] {
  const jobs = new Set(readLedger(path.join(machineDir, PROC_JOB_LEDGER_FILE))
    .filter((job) => job.state === "running" && job.startIdentity)
    .map((job) => `${job.pid}:${job.startIdentity}`));
  if (jobs.size === 0) return [...records];
  return records.filter((record) => !jobs.has(`${record.pid}:${record.startIdentity}`));
}

export function procJobToWire(job: ProcJobRecord): ProcJobWire {
  return {
    name: job.name,
    pid: job.pid,
    state: job.state,
    command: job.command,
    startedAt: new Date(job.startedAtMs).toISOString(),
    exitedAt: job.exitedAtMs === null ? null : new Date(job.exitedAtMs).toISOString(),
    exitCode: job.exitCode,
    exitSignal: job.exitSignal,
    logPath: job.logPath,
    scope: job.scope,
    adopted: job.adopted,
    memoryMaxBytes: job.memoryMaxBytes ?? null,
    exitReason: job.exitReason ?? null,
    stoppedBy: job.exitReason === "owner_stop" ? job.stoppedBy ?? null : null,
    ...(job.restart ? { restart: job.restart } : {}),
    ...(job.restart || job.restartCount ? { restartCount: job.restartCount ?? 0 } : {}),
    ...(job.state === "exited" && job.restartAtMs !== undefined ? { restartAt: new Date(job.restartAtMs).toISOString() } : {}),
    ...(job.restartGaveUp ? { restartGaveUp: true } : {}),
    ...(job.state === "exited" && job.restartAtMs !== undefined && job.restartWaiting ? { restartWaiting: true } : {}),
    ...(job.lastExitCode !== undefined ? { lastExitCode: job.lastExitCode } : {}),
    ...(job.lastExitSignal !== undefined ? { lastExitSignal: job.lastExitSignal } : {}),
  };
}

/**
 * One job as the Computer's owner sees it (`machine:proc_jobs:snapshot`,
 * shared procJobsSnapshot.ts): never its command, arguments, directory,
 * environment, log path or pid. `rssBytes`: its process group's resident
 * memory at the last sample, for a job the daemon samples (absent otherwise).
 */
export function procJobToSnapshot(job: ProcJobRecord, rssBytes?: number): ProcJobsSnapshotJob {
  return {
    agentId: job.agentId,
    name: job.name,
    state: job.state,
    startedAt: new Date(job.startedAtMs).toISOString(),
    exitedAt: job.exitedAtMs === null ? null : new Date(job.exitedAtMs).toISOString(),
    exitCode: job.exitCode,
    exitSignal: job.exitSignal && /^SIG[A-Z0-9]{1,16}$/.test(job.exitSignal) ? job.exitSignal : null,
    exitReason: job.exitReason ?? null,
    stoppedBy: job.exitReason === "owner_stop" && isValidProcStoppedBy(job.stoppedBy) ? job.stoppedBy : null,
    memoryMaxBytes: job.memoryMaxBytes ?? null,
    ...(job.state === "running" && rssBytes !== undefined && Number.isSafeInteger(rssBytes) && rssBytes >= 0 ? { rssBytes } : {}),
  };
}

function rotateIfNeeded(logPath: string, maxBytes: number): boolean {
  try {
    if (statSync(logPath).size <= maxBytes) return false;
    copyFileSync(logPath, `${logPath}.1`);
    truncateSync(logPath, 0);
    return true;
  } catch {
    return false;
  }
}

function readRange(file: string, start: number, end: number): string {
  if (end <= start) return "";
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(end - start);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export class ProcJobManager {
  private readonly jobs = new Map<string, ProcJobRecord>();
  /** Jobs this daemon spawned: their exit is observed (code and signal). */
  private readonly children = new Map<number, ChildProcess>();
  private readonly exitTraced = new WeakSet<ProcJobRecord>();
  private readonly file: string;
  private readonly platform: NodeJS.Platform;
  private readonly graceMs: number;
  private readonly confirmMs: number;
  private readonly maxJobs: number;
  private readonly logMaxBytes: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The absolute `systemd-run` when user systemd takes jobs; detected once. */
  private userSystemdRun: Promise<string | null> | null = null;
  /** Whether its scopes take `OOMPolicy=`; detected once. */
  private scopeOomPolicy: Promise<boolean> | null = null;
  /** Samples in a row a sampled job was over its cap. */
  private readonly overCap = new WeakMap<ProcJobRecord, number>();
  /** A sampled job's process group's resident memory at the last sample (bytes). */
  private readonly lastRss = new WeakMap<ProcJobRecord, number>();
  private sampling = false;
  /** Exit classifications under way (a scope's `Result`); `settled()` waits for them. */
  private readonly pending = new Set<Promise<void>>();
  /** #166: jobs being stopped on purpose (any stop but the memory cap's): never started again. */
  private readonly stopping = new WeakSet<ProcJobRecord>();
  /** #166: a due restart's cancel, by job key. */
  private readonly restartTimers = new Map<string, () => void>();
  /** #166: jobs whose `onRestartWaiting` was called by this daemon (once each). */
  private readonly waitNoticed = new WeakSet<ProcJobRecord>();

  private constructor(private readonly options: ProcJobManagerOptions) {
    this.file = path.join(options.machineDir, PROC_JOB_LEDGER_FILE);
    this.platform = options.platform ?? process.platform;
    this.graceMs = options.graceMs ?? AGENT_STOP_KILL_GRACE_MS;
    this.confirmMs = options.confirmMs ?? AGENT_STOP_KILL_CONFIRM_MS;
    this.maxJobs = options.maxJobsPerAgent ?? PROC_MAX_JOBS_PER_AGENT;
    this.logMaxBytes = options.logMaxBytes ?? PROC_LOG_MAX_BYTES;
    this.now = options.now ?? Date.now;
    this.ready = this.adopt().catch(() => {});
  }

  /** Settles once what an earlier daemon left running is adopted; every operation waits for it. */
  readonly ready: Promise<void>;

  /** Open the ledger and adopt what an earlier daemon left running. Never rejects. */
  static async open(options: ProcJobManagerOptions): Promise<ProcJobManager> {
    const manager = ProcJobManager.start(options);
    await manager.ready;
    return manager;
  }

  /** The same, usable at once: adoption runs in the background and operations wait for it. */
  static start(options: ProcJobManagerOptions): ProcJobManager {
    const manager = new ProcJobManager(options);
    const interval = options.rotateIntervalMs ?? PROC_ROTATE_INTERVAL_MS;
    if (interval > 0) {
      manager.timer = setInterval(() => {
        manager.sweep();
        void manager.sampleMemory();
      }, interval);
      manager.timer.unref?.();
    }
    return manager;
  }

  private closed = false;

  /**
   * The jobs keep running: a daemon restart adopts them. Stops the sweep, and
   * from here on nothing writes the ledger (an exit observed later, a stop
   * still under way, adoption finishing): the next daemon reads the jobs as
   * they are. Settles once adoption has. Idempotent; a closed manager is not
   * reopened (the daemon opens a new one on its next start).
   */
  close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.closed = true;
    // A due restart stays in the ledger (`restartAtMs`) and the spec: the next daemon runs it.
    for (const cancel of this.restartTimers.values()) cancel();
    this.restartTimers.clear();
    return this.ready;
  }

  /** A running job's pid (not a runtime): the runtime ledger never records it. */
  ownsPid(pid: number): boolean {
    if (this.children.has(pid)) return true;
    for (const job of this.jobs.values()) if (job.state === "running" && job.pid === pid) return true;
    return false;
  }

  /** #154: whether `agentId` has a job in state "running", or one its policy is about to start again (#166). */
  hasRunningJobs(agentId: string): boolean {
    for (const job of this.jobs.values()) if (job.agentId === agentId && (job.state === "running" || job.restartAtMs !== undefined)) return true;
    return false;
  }

  /** Running jobs' roots (the proxy's caller check maps a caller back to its agent). */
  runningJobRoots(): Array<{ pid: number; startIdentity: string | null; agentId: string }> {
    return [...this.jobs.values()]
      .filter((job) => job.state === "running")
      .map((job) => ({ pid: job.pid, startIdentity: job.startIdentity, agentId: job.agentId }));
  }

  /** Sync snapshot of this agent's currently running `raft proc` jobs for constructed wake panels (zero I/O). */
  runningJobsForAgent(agentId: string): Array<{ name: string; command: string; startedAt: string }> {
    return this.agentJobs(agentId)
      .filter((job) => job.state === "running")
      .sort((a, b) => a.startedAtMs - b.startedAtMs)
      .map((job) => ({ name: job.name, command: job.command, startedAt: new Date(job.startedAtMs).toISOString() }));
  }

  private userSystemdEnabled(): boolean {
    return this.options.userSystemd === undefined ? this.platform === "linux" : this.options.userSystemd !== false;
  }

  private detectUserSystemdOnce(): Promise<string | null> {
    if (!this.userSystemdEnabled()) return Promise.resolve(null);
    const pathEnv = (this.options.userSystemd || undefined)?.pathEnv ?? process.env.PATH ?? "";
    this.userSystemdRun ??= detectUserSystemd(pathEnv).catch(() => null);
    return this.userSystemdRun;
  }

  /** The cap a job started now gets: the owner's setting, read each time (a bad reading is the default). */
  private memoryCap(): number | null {
    try {
      const value = this.options.memoryMaxBytes ? this.options.memoryMaxBytes() : PROC_MEMORY_MAX_DEFAULT_BYTES;
      return value !== null && Number.isSafeInteger(value) && value > 0 ? value : null;
    } catch {
      return PROC_MEMORY_MAX_DEFAULT_BYTES;
    }
  }

  get maxJobsPerAgent(): number {
    return this.maxJobs;
  }

  private trace(name: string, attrs: Record<string, unknown>, status?: "ok" | "error"): void {
    try {
      this.options.trace?.(name, attrs, status);
    } catch {
      // Tracing never breaks a job.
    }
  }

  private persist(): void {
    if (this.closed) return;
    mkdirSync(this.options.machineDir, { recursive: true });
    writeLedgerFileAtomic(this.file, { version: 1, jobs: [...this.jobs.values()] } satisfies ProcLedgerFile);
    try {
      this.options.onChange?.();
    } catch {
      // A listener never breaks the record.
    }
  }

  /** Every job it knows, of every agent, as the Computer's owner sees them (`procJobToSnapshot`), oldest first. */
  snapshotJobs(): ProcJobsSnapshotJob[] {
    return [...this.jobs.values()]
      .sort((a, b) => a.startedAtMs - b.startedAtMs)
      .map((job) => procJobToSnapshot(job, this.lastRss.get(job)));
  }

  private agentJobs(agentId: string): ProcJobRecord[] {
    return [...this.jobs.values()].filter((job) => job.agentId === agentId);
  }

  private async adopt(): Promise<void> {
    const recorded = readLedger(this.file);
    let adopted = 0;
    let gone = 0;
    await Promise.all(recorded.map(async (job) => {
      if (job.state === "running") {
        const identity = job.startIdentity ? await readProcessIdentity(job.pid, this.identityDeps()) : null;
        if (identity && identity.startIdentity === job.startIdentity) {
          job.adopted = true;
          adopted += 1;
        } else {
          // Gone, or the pid now belongs to another process: never signalled.
          this.markExited(job, null, null);
          gone += 1;
        }
      }
    }));
    for (const job of recorded) this.jobs.set(key(job.agentId, job.name), job);
    // #166: a restart the previous daemon had due (or found due above) runs here.
    for (const job of recorded) {
      if (job.state === "exited" && job.restartAtMs !== undefined && !this.restartTimers.has(key(job.agentId, job.name))) {
        this.scheduleRestart(job, Math.max(0, job.restartAtMs - this.now()));
      }
    }
    this.prune();
    this.persist();
    if (recorded.length > 0) {
      this.trace("daemon.proc.adopted", {
        recorded_count: recorded.length,
        adopted_count: adopted,
        gone_count: gone,
        agent_count: new Set(recorded.filter((job) => job.adopted && job.state === "running").map((job) => job.agentId)).size,
      });
    }
      // Failed job scopes nothing reset (the lead exited before its scope
    // settled, a daemon that died first): dropped once per daemon start,
    // after the exits found above are classified. A running scope is never
    // failed, so none is touched.
    if (this.userSystemdEnabled()) {
      const ops = this.scopeUnitOps();
      // The classifications started above, not this sweep itself.
      const sweep = Promise.all([...this.pending]).then(() => ops.resetFailed(PROC_FAILED_SCOPES_PATTERN)).catch(() => {});
      this.pending.add(sweep);
      void sweep.finally(() => this.pending.delete(sweep));
    }
  }

  private scopeUnitOps(): ProcScopeUnitOps {
    return this.options.scopeUnits ?? systemctlScopeUnitOps((this.options.userSystemd || undefined)?.pathEnv ?? process.env.PATH ?? "");
  }

  /**
   * Whether the job runs in its scope's cgroup and that cgroup's `memory.max`
   * is the cap. `systemd-run --scope` moves itself into the scope before it
   * execs the job, so the cgroup is looked for a little while.
   */
  private async scopeCarriesCap(pid: number, unit: string, memoryMaxBytes: number): Promise<boolean> {
    const cgroup = this.options.cgroup ?? defaultCgroup;
    for (let waited = 0; waited <= SCOPE_CAP_CONFIRM_MS; waited += 50) {
      let cgroupPath: string | null = null;
      try {
        cgroupPath = cgroupV2Path(cgroup.read(`/proc/${pid}/cgroup`));
      } catch {
        return false;
      }
      if (cgroupPath?.endsWith(`/${unit}.scope`)) {
        try {
          return cgroup.read(path.join(cgroup.root, cgroupPath, "memory.max")).trim() === String(memoryMaxBytes);
        } catch {
          return false;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  /** Settles once every exit classification started so far has. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /**
   * A capped job's own scope ended: whether the kernel's OOM kill ended it
   * (its unit kept as failed, `Result=oom-kill`), then the failed unit is
   * dropped so the name can be used again.
   */
  private classifyScopeExit(job: ProcJobRecord): void {
    if (job.scope !== "created" || !job.memoryMaxBytes || job.exitReason) return;
    const unit = job.scopeUnit;
    if (!unit) return;
    const ops = this.scopeUnitOps();
    const run = (async () => {
      const result = await ops.result(unit).catch(() => null);
      if (result === "oom-kill") this.recordMemoryLimit(job, "kernel");
      await ops.resetFailed(unit).catch(() => {});
    })().finally(() => this.pending.delete(run));
    this.pending.add(run);
  }

  private recordMemoryLimit(job: ProcJobRecord, enforcedBy: "kernel" | "sampler", usedBytes?: number): void {
    if (job.exitReason === "memory_limit") return;
    job.exitReason = "memory_limit";
    if (this.jobs.get(key(job.agentId, job.name)) === job) this.persist();
    this.trace("daemon.proc.memory_limit", {
      agentId: job.agentId,
      enforced_by: enforcedBy,
      cap_mb: Math.round((job.memoryMaxBytes ?? 0) / (1024 * 1024)),
      ...(usedBytes !== undefined ? { used_mb: Math.round(usedBytes / (1024 * 1024)) } : {}),
      run_ms: Math.max(0, (job.exitedAtMs ?? this.now()) - job.startedAtMs),
    });
    // #166: a job with a restart policy is started again (or gave up, with its own notice): no notice per restart.
    if (job.restart) return;
    try {
      this.options.onMemoryLimit?.(job);
    } catch {
      // A notice never breaks the record.
    }
  }

  /**
   * Stop a sampled job (not in a capped scope of its own) whose process group
   * was over its cap in `PROC_MEMORY_OVER_CAP_SAMPLES` samples in a row:
   * SIGKILL at once, as `--force`. Called on the sweep timer; one run at a
   * time.
   */
  async sampleMemory(): Promise<void> {
    if (this.sampling || this.closed) return;
    this.sampling = true;
    try {
      await this.ready;
      const watched = [...this.jobs.values()].filter((job) => job.state === "running"
        && job.memoryMaxBytes
        && job.memoryEnforcedBy === "sampler"
        && job.startIdentity !== null);
      if (watched.length === 0) return;
      let usage: Map<number, number>;
      try {
        usage = await (this.options.memoryUsage ?? readGroupMemoryBytes)(watched.map((job) => job.pgid));
      } catch (err) {
        // Nothing measured, nothing stopped; said once per failing sample.
        this.trace("daemon.proc.memory_sample_failed", { job_count: watched.length, code: (err as NodeJS.ErrnoException).code ?? "unknown" }, "error");
        return;
      }
      for (const job of watched) {
        const used = usage.get(job.pgid);
        if (used !== undefined) this.lastRss.set(job, used);
        if (job.state !== "running" || used === undefined || used <= job.memoryMaxBytes!) {
          this.overCap.delete(job);
          continue;
        }
        const count = (this.overCap.get(job) ?? 0) + 1;
        if (count < PROC_MEMORY_OVER_CAP_SAMPLES) {
          this.overCap.set(job, count);
          continue;
        }
        this.overCap.delete(job);
        const result = await this.stop(job.agentId, job.name, { force: true, reason: "memory_limit" });
        if (result.ok && result.outcome !== "already_exited") this.recordMemoryLimit(job, "sampler", used);
      }
    } finally {
      this.sampling = false;
    }
  }

  private identityDeps(): ProcessIdentityDeps {
    return { platform: this.platform, ...this.options.identity };
  }

  private markExited(job: ProcJobRecord, code: number | null, signal: string | null): void {
    job.state = "exited";
    job.exitCode = code;
    job.exitSignal = signal;
    job.exitedAtMs ??= this.now();
    this.classifyScopeExit(job);
    if (this.exitTraced.has(job)) return;
    this.exitTraced.add(job);
    this.trace("daemon.proc.exited", {
      agentId: job.agentId,
      code: code ?? "unknown",
      signal: signal ?? "none",
      adopted: job.adopted,
      run_ms: Math.max(0, job.exitedAtMs - job.startedAtMs),
    });
    this.afterExit(job);
  }

  private noteJobExited(agentId: string): void {
    try {
      this.options.onJobExited?.(agentId);
    } catch {
      // The caller's: never the job manager's problem.
    }
  }

  /**
   * #166: once per exit, what the job's restart policy does: start it again
   * after its backoff, or end it for good (spec removed, `onJobExited`). The
   * caller persists the record.
   */
  private afterExit(job: ProcJobRecord): void {
    const policy = parseProcRestartPolicy(job.restart);
    if (this.closed || !policy || policy.mode === "no") {
      this.noteJobExited(job.agentId);
      return;
    }
    // A stop, or a spec someone removed (`raft-computer stop --jobs`): ends it.
    if (this.stopping.has(job) || !existsSync(this.specPath(job))) {
      this.endForGood(job);
      return;
    }
    if (policy.mode === "on-failure" && !exitedWithFailure(job)) {
      this.endForGood(job);
      return;
    }
    if (policy.mode === "on-failure" && policy.maxRetries !== null && (job.restartCount ?? 0) >= policy.maxRetries) {
      job.restartGaveUp = true;
      this.endForGood(job);
      this.trace("daemon.proc.restart_gave_up", { agentId: job.agentId, restart_count: job.restartCount ?? 0, code: job.exitCode ?? "unknown", signal: job.exitSignal ?? "none" });
      try {
        this.options.onRestartGaveUp?.(job);
      } catch {
        // A notice never breaks the record.
      }
      return;
    }
    // A long enough run starts the backoff over.
    const ranMs = Math.max(0, (job.exitedAtMs ?? this.now()) - job.startedAtMs);
    if (ranMs >= PROC_RESTART_BACKOFF_RESET_MS) job.restartStreak = 0;
    const delayMs = procRestartBackoffMs(job.restartStreak ?? 0);
    job.restartAtMs = this.now() + delayMs;
    this.scheduleRestart(job, delayMs);
  }

  private specPath(job: Pick<ProcJobRecord, "agentId" | "name">): string {
    return procJobSpecPath(this.options.machineDir, job.agentId, job.name);
  }

  /** #166: not started again: no due restart, no spec; the agent may lose the credential kept for its jobs (#154). */
  private endForGood(job: ProcJobRecord): void {
    const k = key(job.agentId, job.name);
    if (this.jobs.get(k) === job || !this.jobs.has(k)) {
      this.restartTimers.get(k)?.();
      this.restartTimers.delete(k);
    }
    delete job.restartAtMs;
    delete job.restartWaiting;
    if (job.restart && !this.closed) removeFile(this.specPath(job));
    this.noteJobExited(job.agentId);
  }

  private scheduleRestart(job: ProcJobRecord, delayMs: number): void {
    const k = key(job.agentId, job.name);
    this.restartTimers.get(k)?.();
    const run = () => {
      this.restartTimers.delete(k);
      void this.restart(job).catch(() => {});
    };
    const cancel = this.options.scheduleRestart
      ? this.options.scheduleRestart(run, delayMs)
      : (() => {
          const timer = setTimeout(run, delayMs);
          timer.unref?.();
          return () => clearTimeout(timer);
        })();
    this.restartTimers.set(k, cancel);
  }

  /**
   * #166: start an exited job again from its spec, with Raft's variables from
   * the agent's launch configuration now. A start that fails counts as a
   * failed run (the policy decides again). Never while closed, never for a
   * job stopped or replaced meanwhile.
   */
  private async restart(job: ProcJobRecord): Promise<void> {
    await this.ready;
    const k = key(job.agentId, job.name);
    if (this.closed || this.jobs.get(k) !== job || job.state !== "exited" || job.restartAtMs === undefined) return;
    const spec = readProcJobSpec(this.specPath(job), job.agentId, job.name, this.platform);
    // A spec from a runtime whose session variables the daemon doesn't know
    // (an older daemon wrote it) is not run again, nor waited for.
    if (spec && !procRestartKnowsRuntimeSessionEnv(spec.runtime)) {
      this.trace("daemon.proc.restart_failed", { agentId: job.agentId, code: "runtime_session_env_unknown" }, "error");
      this.endForGood(job);
      this.persist();
      return;
    }
    // No launch layer known (this daemon started after the agent's latest
    // launch): the job would run without the agent's configured variables and
    // provider credentials. It waits for the agent's next session instead,
    // without using up an attempt (`agentLaunched`).
    if (spec && !this.launchLayerKnown(job.agentId)) {
      this.waitForLaunch(job);
      return;
    }
    delete job.restartWaiting;
    const environment = spec ? this.restartEnvironment(job.agentId) : null;
    if (!spec || !environment) {
      this.trace("daemon.proc.restart_failed", { agentId: job.agentId, code: spec ? "no_environment" : "no_spec" }, "error");
      this.endForGood(job);
      this.persist();
      return;
    }
    const failed = (code: string) => {
      this.trace("daemon.proc.restart_failed", { agentId: job.agentId, code }, "error");
      // Closed, replaced, or stopped meanwhile (the stop already ended it).
      if (this.closed || this.jobs.get(k) !== job || job.restartAtMs === undefined) return;
      // The attempt counts as a run that failed at once.
      job.restartCount = (job.restartCount ?? 0) + 1;
      job.restartStreak = (job.restartStreak ?? 0) + 1;
      job.startedAtMs = this.now();
      job.exitedAtMs = job.startedAtMs;
      job.exitCode = null;
      job.exitSignal = null;
      delete job.restartAtMs;
      this.afterExit(job);
      this.persist();
    };
    if (!runtimeRunsWithFullAccess(environment.runtime ?? spec.runtime, null)) return failed("proc_runtime_restricted");
    const scope = await decideJobScope({
      callerPid: undefined,
      launchId: null,
      roots: this.options.runtimeRoots?.(job.agentId) ?? [],
      platform: this.platform,
      daemonOwned: true,
    }, this.scopeDeps());
    if (scope.kind === "refuse") return failed("proc_scope_unconfirmed");
    const systemdRun = scope.kind === "none" ? await this.detectUserSystemdOnce() : null;
    const oomPolicy = systemdRun ? await (this.scopeOomPolicy ??= scopesTakeOomPolicy(systemdRun).catch(() => false)) : false;
    try {
      if (!statSync(spec.cwd).isDirectory()) return failed("proc_invalid_cwd");
    } catch {
      return failed("proc_invalid_cwd");
    }
    // Re-checked after the awaits: a stop may have come in between.
    if (this.closed || this.jobs.get(k) !== job || job.restartAtMs === undefined) return;
    const env = procJobEnvironment({ ...spec.env, ...environment.env }, environment.stableEntryDir, this.platform);
    const result = await this.launch(job.agentId, {
      name: job.name,
      argv: spec.argv,
      cwd: spec.cwd,
      env,
      scope,
      systemdRun,
      oomPolicy,
      carry: {
        restart: spec.restart,
        restartCount: (job.restartCount ?? 0) + 1,
        restartStreak: (job.restartStreak ?? 0) + 1,
        lastExitCode: job.exitCode,
        lastExitSignal: job.exitSignal,
      },
    });
    if (!result.ok) return failed(result.code);
    this.trace("daemon.proc.restarted", {
      agentId: job.agentId,
      restart_count: result.job.restartCount ?? 0,
      scope: result.job.scope,
    });
  }

  private launchLayerKnown(agentId: string): boolean {
    try {
      return Boolean(this.options.launchEnvLayer?.(agentId));
    } catch {
      return false;
    }
  }

  /** #166: a due restart waits for the agent's next session (`agentLaunched`); one notice per job per daemon. */
  private waitForLaunch(job: ProcJobRecord): void {
    if (!job.restartWaiting) {
      job.restartWaiting = true;
      this.persist();
      this.trace("daemon.proc.restart_waiting", { agentId: job.agentId, restart_count: job.restartCount ?? 0 });
    }
    if (this.waitNoticed.has(job)) return;
    this.waitNoticed.add(job);
    try {
      this.options.onRestartWaiting?.(job);
    } catch {
      // A notice never breaks the record.
    }
  }

  /**
   * #166: the agent's runtime launched on this daemon and its launch layer is
   * known now (cliTransport.ts `noteAgentLaunchEnvLayer`): its restarts that
   * were waiting for it start at once (their backoff applies after).
   */
  agentLaunched(agentId: string): void {
    if (this.closed) return;
    for (const job of this.agentJobs(agentId)) {
      if (job.state !== "exited" || job.restartAtMs === undefined || !job.restartWaiting) continue;
      const k = key(job.agentId, job.name);
      this.restartTimers.get(k)?.();
      this.restartTimers.delete(k);
      // Taken here, so a second launch meanwhile starts it only once.
      delete job.restartWaiting;
      this.persist();
      void this.restart(job).catch(() => {});
    }
  }

  private restartEnvironment(agentId: string): ProcRestartEnvironment | null {
    try {
      return this.options.restartEnvironment?.(agentId) ?? null;
    } catch {
      return null;
    }
  }

  private scopeDeps(): ProcScopeDeps {
    return {
      ...(this.options.cgroup ? { cgroup: this.options.cgroup } : {}),
      ...(this.options.tree ? { tree: this.options.tree } : {}),
      ...(this.options.identity ? { identity: this.options.identity } : {}),
    };
  }

  /** Keep the newest exited records per agent. */
  private prune(): void {
    const exitedByAgent = new Map<string, ProcJobRecord[]>();
    for (const job of this.jobs.values()) {
      // A job about to start again is not one that exited for good.
      if (job.state !== "exited" || job.restartAtMs !== undefined) continue;
      const list = exitedByAgent.get(job.agentId) ?? [];
      list.push(job);
      exitedByAgent.set(job.agentId, list);
    }
    for (const list of exitedByAgent.values()) {
      list.sort((a, b) => (b.exitedAtMs ?? 0) - (a.exitedAtMs ?? 0));
      for (const job of list.slice(PROC_EXITED_KEPT_PER_AGENT)) this.jobs.delete(key(job.agentId, job.name));
    }
  }

  /** An adopted job (not this daemon's child) is checked by identity; a spawned one reports its own exit. */
  private async refresh(job: ProcJobRecord): Promise<void> {
    if (job.state !== "running" || this.children.has(job.pid)) return;
    const identity = job.startIdentity ? await readProcessIdentity(job.pid, this.identityDeps()) : null;
    if (!identity || identity.startIdentity !== job.startIdentity) {
      this.markExited(job, null, null);
      this.persist();
    }
  }

  /** Rotate oversized logs; notice adopted jobs that are gone. Called on a timer. */
  sweep(): void {
    let changed = false;
    for (const job of this.jobs.values()) {
      if (job.state !== "running") continue;
      rotateIfNeeded(job.logPath, this.logMaxBytes);
      if (this.children.has(job.pid)) continue;
      try {
        process.kill(job.pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          this.markExited(job, null, null);
          changed = true;
        }
      }
    }
    if (changed) {
      this.prune();
      this.persist();
    }
  }

  async list(agentId: string): Promise<ProcJobRecord[]> {
    await this.ready;
    const jobs = this.agentJobs(agentId);
    await Promise.all(jobs.map((job) => this.refresh(job)));
    return this.agentJobs(agentId).sort((a, b) => a.startedAtMs - b.startedAtMs);
  }

  async start(agentId: string, input: ProcStartInput): Promise<ProcStartResult> {
    await this.ready;
    if (input.argv.length === 0 || !input.argv[0]) return failure(400, "proc_invalid_argv", "Give the command after --: raft proc start -- <command> [args...]");
    if (input.name !== undefined && !isValidProcName(input.name)) {
      return failure(400, "proc_invalid_name", `A job name uses letters, digits, - and _ only, at most ${PROC_NAME_MAX_LENGTH} characters; pick another --name`);
    }
    if (!path.isAbsolute(input.cwd)) return failure(400, "proc_invalid_cwd", `The working directory must be an absolute path: ${input.cwd}`);
    try {
      if (!statSync(input.cwd).isDirectory()) return failure(400, "proc_invalid_cwd", `Not a directory: ${input.cwd}`);
    } catch {
      return failure(400, "proc_invalid_cwd", `No such directory: ${input.cwd}`);
    }
    // The job is spawned in this directory as the Computer's own OS user. A
    // directory that user cannot enter (another user's home, e.g. /root when
    // the CLI ran from a root shell) fails the spawn's chdir with a bare
    // EACCES; name the directory instead (#proj-raft-computer:#59, AX42-1).
    try {
      accessSync(input.cwd, fsConstants.X_OK);
    } catch {
      return failure(
        400,
        "proc_invalid_cwd",
        `The Computer can't enter the working directory ${input.cwd}; run the command from a directory it can enter, or pass --cwd`,
      );
    }
    // S-8: the Codex access the start stays within: the calling launch's, or the one a config the agent has
    // taken but not restarted into names (an `agent:config` push to Auto reaches a running session only at its restart).
    const codexAccess = startCodexAccess({ runtime: input.runtime, codexAccess: input.codexAccess }, this.options.takenCodexAccess?.(agentId) ?? null);
    if (codexAccess || !runtimeRunsWithFullAccess(input.runtime, null)) {
      this.trace("daemon.proc.start_refused", {
        agentId,
        code: "proc_runtime_restricted",
        runtime_known: Boolean(input.runtime),
        ...(codexAccess ? { codex_access: codexAccess } : {}),
        ...(codexAccess && !restrictingCodexAccess(input.runtime, input.codexAccess) ? { codex_access_taken: true } : {}),
      }, "error");
      return failure(403, "proc_runtime_restricted", procRuntimeRestrictedMessage(codexAccess ? "codex" : input.runtime, codexAccess));
    }
    const scope = await decideJobScope({
      callerPid: input.callerPid,
      launchId: input.launchId,
      roots: this.options.runtimeRoots?.(agentId) ?? [],
      platform: this.platform,
    }, this.scopeDeps());
    if (scope.kind === "refuse") {
      this.trace("daemon.proc.start_refused", { agentId, code: "proc_scope_unconfirmed" }, "error");
      return failure(403, "proc_scope_unconfirmed", PROC_SCOPE_UNCONFIRMED_MESSAGE);
    }
    // No scope of the agent's: a user scope of the job's own, where user systemd answers.
    const systemdRun = scope.kind === "none" ? await this.detectUserSystemdOnce() : null;
    const oomPolicy = systemdRun ? await (this.scopeOomPolicy ??= scopesTakeOomPolicy(systemdRun).catch(() => false)) : false;
    // Make sure adopted jobs that ended no longer count.
    await Promise.all(this.agentJobs(agentId).map((job) => this.refresh(job)));

    // From here to the record, nothing awaits: two starts can't both pass the checks.
    const mine = this.agentJobs(agentId);
    // A job its policy is about to start again holds its name and its place (#166).
    const live = mine.filter((job) => job.state === "running" || job.restartAtMs !== undefined);
    if (input.name !== undefined && live.some((job) => job.name === input.name)) {
      const pending = live.find((job) => job.name === input.name)?.state !== "running";
      return failure(409, "proc_name_taken", pending
        ? `A job named ${input.name} is about to be restarted by its policy; stop it (raft proc stop ${input.name}) or pick another --name`
        : `A job named ${input.name} is already running; stop it (raft proc stop ${input.name}) or pick another --name`);
    }
    if (live.length >= this.maxJobs) {
      return failure(409, "proc_limit", `This agent already runs ${live.length} jobs, the most it can run at once`);
    }
    const autoNamed = input.name === undefined;
    const name = input.name ?? automaticName(input.argv[0], (candidate) => mine.some((job) => job.name === candidate));
    const restart = input.restart && input.restart.mode !== "no" ? formatProcRestartPolicy(input.restart) : null;
    let launchLayer: Readonly<Record<string, string>> | null = null;
    if (restart && (input.runtime === null || !procRestartKnowsRuntimeSessionEnv(input.runtime))) {
      this.trace("daemon.proc.start_refused", { agentId, code: "proc_restart_unavailable", reason: "runtime_session_env_unknown" }, "error");
      const named = input.runtime && /^[a-z0-9-]{1,40}$/.test(input.runtime) ? `your runtime (${input.runtime})` : "your runtime";
      return failure(409, "proc_restart_unavailable", `This Computer doesn't know which environment variables ${named} sets for its own session, so it can't keep them out of what it saves for a restart; start it without --restart (--restart works for ${PROC_RESTART_RUNTIMES.join(", ")})`);
    }
    if (restart) {
      try {
        launchLayer = this.options.launchEnvLayer?.(agentId) ?? null;
      } catch {
        launchLayer = null;
      }
      if (!launchLayer) {
        this.trace("daemon.proc.start_refused", { agentId, code: "proc_restart_unavailable" }, "error");
        return failure(409, "proc_restart_unavailable", "This Computer can't tell which of your environment variables it set itself, so it won't save them for a restart; start it without --restart, or again after your next session starts");
      }
    }
    const specFile = procJobSpecPath(this.options.machineDir, agentId, name);
    // A spec an earlier job of this name left behind is never this job's.
    removeFile(specFile);
    if (restart && !writeProcJobSpec(specFile, {
      version: 1,
      agentId,
      name,
      argv: [...input.argv],
      cwd: input.cwd,
      env: procJobSpecEnvironment(input.env, this.platform, launchLayer, this.options.providerCredentialEnvNames, input.runtime),
      restart,
      runtime: input.runtime,
    })) {
      this.trace("daemon.proc.start_failed", { agentId, code: "spec_write_failed" }, "error");
      return failure(500, "proc_spawn_failed", "The Computer couldn't save what it needs to restart this job; it was not started. Try again, or start it without --restart");
    }
    const result = await this.launch(agentId, {
      name,
      autoNamed,
      argv: input.argv,
      cwd: input.cwd,
      env: procJobEnvironment(input.env, input.stableEntryDir, this.platform),
      scope,
      systemdRun,
      oomPolicy,
      runningBefore: live.length,
      ...(restart ? { carry: { restart, restartCount: 0, restartStreak: 0 } } : {}),
    });
    if (!result.ok && restart) removeFile(specFile);
    return result;
  }

  /**
   * Spawn a job and record it: `start` after its checks, and a restart (#166)
   * with the job's spec. Synchronous up to the record (spawn included), so
   * the caller's checks still hold when it is written.
   */
  private async launch(agentId: string, input: {
    name: string;
    autoNamed?: boolean;
    argv: string[];
    cwd: string;
    /** The job's final environment (`procJobEnvironment`). */
    env: Record<string, string>;
    scope: Exclude<ProcScopeDecision, { kind: "refuse" }>;
    systemdRun: string | null;
    oomPolicy: boolean;
    runningBefore?: number;
    carry?: Pick<ProcJobRecord, "restart" | "restartCount" | "restartStreak" | "lastExitCode" | "lastExitSignal">;
  }): Promise<ProcStartResult> {
    const { name, scope, systemdRun, oomPolicy } = input;
    const autoNamed = input.autoNamed ?? false;
    const jobEnv = input.env;
    const memoryMaxBytes = this.memoryCap();
    const startedAtMs = this.now();
    let argv = input.argv;
    let scopeUnit: string | null = null;
    if (systemdRun) {
      const unit = procScopeUnitName(agentId, name);
      if (!unit) {
        this.trace("daemon.proc.start_refused", { agentId, code: "proc_spawn_failed", stage: "scope_unit_name" }, "error");
        return failure(500, "proc_spawn_failed", "This job can't be given a systemd scope name on this Computer; it was not started");
      }
      // systemd-run execs the command itself, so a missing one would only
      // show as an exited job: refuse it here, as a direct spawn does.
      const command = input.argv[0]!;
      const found = command.includes("/")
        ? (() => { try { accessSync(path.resolve(input.cwd, command), fsConstants.X_OK); return true; } catch { return false; } })()
        : whichOnPath(command, jobEnv.PATH ?? "") !== null;
      if (!found) {
        this.trace("daemon.proc.start_failed", { agentId, code: "ENOENT", stage: "scope" }, "error");
        return failure(400, "proc_spawn_failed", `Could not start ${path.basename(command)}: command not found`);
      }
      // systemd-run reaches the user manager through these; only they are
      // taken from the daemon, and only when the caller had none.
      for (const variable of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const) {
        if (jobEnv[variable] === undefined && process.env[variable]) jobEnv[variable] = process.env[variable]!;
      }
      // A capped scope is kept when it fails (to read why): its own name, so
      // a failed one left behind never blocks this name's next start.
      scopeUnit = memoryMaxBytes ? `${unit}-${startedAtMs.toString(36)}` : unit;
      argv = procScopeArgv(systemdRun, scopeUnit, input.argv, memoryMaxBytes, { oomPolicy });
    }
    const jobScope: ProcScope = systemdRun ? "created" : scope.kind;
    const logPath = procJobLogPath(this.options.machineDir, agentId, name);
    let child: ChildProcess;
    try {
      mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
      // The previous log of this name (a job that has exited) is kept once.
      if (existsSync(logPath)) renameSync(logPath, `${logPath}.1`);
      const fd = openSync(logPath, "a", 0o600);
      try {
        child = spawn(argv[0]!, argv.slice(1), {
          cwd: input.cwd,
          env: jobEnv,
          detached: true,
          stdio: ["ignore", fd, fd],
          windowsHide: true,
        });
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      return failure(500, "proc_spawn_failed", `Could not start ${path.basename(input.argv[0]!)}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
    // Later signal errors are expected (a job that already exited); never let them throw.
    const spawnError = new Promise<NodeJS.ErrnoException>((resolve) => child.once("error", resolve));
    child.on("error", () => {});
    const pid = child.pid;
    if (typeof pid !== "number") {
      const err = await spawnError;
      this.trace("daemon.proc.start_failed", { agentId, code: err.code ?? "unknown" }, "error");
      return failure(400, "proc_spawn_failed", `Could not start ${path.basename(input.argv[0]!)}: ${err.code === "ENOENT" ? "command not found" : err.code ?? err.message}`);
    }
    child.unref();
    if (scope.kind === "agent" && !moveJobIntoCgroup(scope.cgroup, pid, this.options.cgroup)) {
      // Never left running in the daemon's cgroup, out of the agent's budget.
      try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
      this.trace("daemon.proc.start_refused", { agentId, code: "proc_scope_unconfirmed", stage: "move" }, "error");
      return failure(403, "proc_scope_unconfirmed", PROC_SCOPE_UNCONFIRMED_MESSAGE);
    }
    this.children.set(pid, child);
    const job: ProcJobRecord = {
      agentId,
      name,
      pid,
      pgid: pid,
      startIdentity: null,
      command: path.basename(input.argv[0]!),
      startedAtMs,
      logPath,
      scope: jobScope,
      state: "running",
      exitCode: null,
      exitSignal: null,
      exitedAtMs: null,
      adopted: false,
      memoryMaxBytes,
      exitReason: null,
      // Until the scope is seen to carry the cap, it is sampled.
      memoryEnforcedBy: memoryMaxBytes ? "sampler" : null,
      ...(scopeUnit && memoryMaxBytes ? { scopeUnit } : {}),
      ...(input.carry ?? {}),
    };
    this.jobs.set(key(agentId, name), job);
    child.once("exit", (code, signal) => {
      this.children.delete(pid);
      this.markExited(job, code, signal);
      if (this.jobs.get(key(agentId, name)) === job) {
        this.prune();
        this.persist();
      }
    });
    const identity = await readProcessIdentity(pid, this.identityDeps());
    if (identity && job.state === "running") {
      job.startIdentity = identity.startIdentity;
      job.pgid = identity.pgid;
    }
    if (oomPolicy && job.scopeUnit && job.memoryMaxBytes && await this.scopeCarriesCap(pid, job.scopeUnit, job.memoryMaxBytes)) {
      job.memoryEnforcedBy = "kernel";
    }
    this.persist();
    this.trace("daemon.proc.started", {
      agentId,
      scope: job.scope,
      auto_named: autoNamed,
      running_count: (input.runningBefore ?? this.agentJobs(agentId).filter((other) => other.state === "running" && other !== job).length) + 1,
      identity_read: job.startIdentity !== null,
      cap_mb: memoryMaxBytes === null ? 0 : Math.round(memoryMaxBytes / (1024 * 1024)),
      memory_enforced_by: job.memoryEnforcedBy ?? "none",
      ...(job.restart ? { restart: parseProcRestartPolicy(job.restart)?.mode ?? "no", restart_count: job.restartCount ?? 0 } : {}),
    });
    // Linux, in the service's cgroup: a restart of the Computer service ends it.
    const stopsWithService = this.userSystemdEnabled() && jobScope === "none";
    return { ok: true, job, autoNamed, stopsWithService };
  }

  async stop(agentId: string, name: string, options: { force?: boolean; reason?: ProcStopReason } = {}): Promise<ProcStopResult> {
    await this.ready;
    const job = this.jobs.get(key(agentId, name));
    if (!job) return failure(404, "proc_not_found", `No job named ${name}; list them: raft proc list`);
    const graceMs = options.force ? 0 : this.graceMs;
    // #166: any stop but the memory cap's ends the job for good: its spec goes
    // first, so even a daemon that dies mid-stop leaves nothing to restart.
    const final = options.reason !== "memory_limit";
    if (final) {
      this.stopping.add(job);
      if (job.restart) removeFile(this.specPath(job));
    }
    await this.refresh(job);
    if (job.state === "exited") {
      if (final && job.restartAtMs !== undefined) {
        // About to start again: that restart is called off.
        this.endForGood(job);
        this.prune();
        this.persist();
        this.trace("daemon.proc.stopped", { agentId, reason: options.reason ?? (options.force ? "force" : "agent"), outcome: "restart_cancelled", grace_ms: graceMs });
      }
      return { ok: true, job, outcome: "already_exited", graceMs };
    }
    if (!job.startIdentity) {
      const identity = await readProcessIdentity(job.pid, this.identityDeps());
      if (identity && this.children.has(job.pid)) {
        job.startIdentity = identity.startIdentity;
        job.pgid = identity.pgid;
      }
    }
    if (!job.startIdentity) {
      return failure(500, "proc_stop_unconfirmed", `Could not confirm that pid ${job.pid} is still ${name}; it was not signalled`);
    }
    const result = await reapRecordedOrphans([{
      pid: job.pid,
      pgid: job.pgid,
      startIdentity: job.startIdentity,
      agentId,
      launchId: null,
      host: "legacy",
      recordedAtMs: job.startedAtMs,
    }], {
      platform: this.platform,
      graceMs,
      confirmMs: this.confirmMs,
      ...(this.options.identity ? { identity: this.options.identity } : {}),
    });
    const reason: ProcStopReason = options.reason ?? (options.force ? "force" : "agent");
    if (result.stillAlive.length > 0) {
      this.trace("daemon.proc.stopped", { agentId, reason, outcome: "unconfirmed", grace_ms: graceMs }, "error");
      return failure(500, "proc_stop_unconfirmed", `${name} (pid ${job.pid}) was sent SIGKILL but was not seen to exit`);
    }
    const outcome = result.skipped > 0 ? "already_exited" : result.escalated.length > 0 ? "killed" : "exited";
    // A spawned job's exit event brings its code and signal; give it a moment.
    const child = this.children.get(job.pid);
    if (child && job.state === "running") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    if (job.state === "running") this.markExited(job, null, outcome === "killed" ? "SIGKILL" : null);
    this.prune();
    this.persist();
    this.trace("daemon.proc.stopped", { agentId, reason, outcome, grace_ms: graceMs, adopted: job.adopted });
    return { ok: true, job, outcome, graceMs };
  }

  /**
   * A person's Stop from the Computer page (`machine:proc_job:stop`): the job
   * named by its agent and name in this manager's own records (no pid crosses
   * the wire), stopped as the agent's own stop is (SIGTERM, the grace, then
   * SIGKILL), its exit recorded as `owner_stop` by `stoppedBy` (a handle the
   * server filled in; anything else is not kept).
   */
  async stopByOwner(agentId: string, name: string, stoppedBy: string | null): Promise<ProcJobStopOutcome> {
    if (!isValidProcName(name)) return "not_found";
    const result = await this.stop(agentId, name, { reason: "owner_stop" });
    if (!result.ok) return result.code === "proc_not_found" ? "not_found" : "failed";
    if (result.outcome === "already_exited") return "already_exited";
    const job = result.job;
    job.exitReason = "owner_stop";
    if (isValidProcStoppedBy(stoppedBy)) job.stoppedBy = stoppedBy;
    else delete job.stoppedBy;
    if (this.jobs.get(key(agentId, name)) === job) this.persist();
    try {
      this.options.onOwnerStop?.(job);
    } catch {
      // A notice never breaks the record.
    }
    return "stopped";
  }

  /**
   * Every running job of the agent: the owner's Stop and a delete
   * (`agent:stop` reason, `procStopReasonForAgentStop`), a deleted workspace,
   * a migration away (core.ts). A lifecycle stop leaves them running.
   */
  async stopAllForAgent(agentId: string, reason: ProcStopReason): Promise<number> {
    await this.ready;
    // Running, or about to be started again by its policy (#166).
    const live = this.agentJobs(agentId).filter((job) => job.state === "running" || job.restartAtMs !== undefined);
    const results = await Promise.all(live.map((job) => this.stop(agentId, job.name, { reason })));
    // No spec of the agent's outlives this (deleted, moved, stopped by a person).
    this.removeAgentSpecs(agentId);
    return results.filter((result) => result.ok && result.outcome !== "already_exited").length;
  }

  /** Every `*.spec.json` in the agent's job directory (#166). */
  private removeAgentSpecs(agentId: string): void {
    const dir = path.dirname(procJobSpecPath(this.options.machineDir, agentId, "x"));
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) if (name.endsWith(PROC_JOB_SPEC_SUFFIX)) removeFile(path.join(dir, name));
  }

  async logs(agentId: string, name: string, options: { tail?: number; offset?: number } = {}): Promise<ProcLogsResult> {
    await this.ready;
    const job = this.jobs.get(key(agentId, name));
    if (!job) return failure(404, "proc_not_found", `No job named ${name}; list them: raft proc list`);
    await this.refresh(job);
    rotateIfNeeded(job.logPath, this.logMaxBytes);
    let size = 0;
    try {
      size = statSync(job.logPath).size;
    } catch {
      return { ok: true, job, text: "", offset: 0, rotated: false };
    }
    if (options.offset !== undefined) {
      const rotated = options.offset > size;
      const start = rotated ? 0 : options.offset;
      const end = Math.min(size, start + PROC_LOGS_FOLLOW_READ_BYTES);
      return { ok: true, job, text: readRange(job.logPath, start, end), offset: end, rotated };
    }
    const tail = Math.min(Math.max(1, options.tail ?? PROC_LOGS_DEFAULT_TAIL), PROC_LOGS_MAX_TAIL);
    const start = Math.max(0, size - PROC_LOGS_TAIL_READ_BYTES);
    const lines = readRange(job.logPath, start, size).split("\n");
    if (start > 0) lines.shift();
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const kept = lines.slice(-tail);
    return { ok: true, job, text: kept.length > 0 ? `${kept.join("\n")}\n` : "", offset: size, rotated: false };
  }
}

/** One request to `/internal/agent-api/proc*`, already authenticated as a live launch of `agentId`. */
export interface ProcEndpointRequest {
  agentId: string;
  /** The launch's stable entry wrapper (`cli-transport/<agent>/current/raft`), or null. */
  stableEntryPath: string | null;
  /** The serving launch's id and runtime, as the daemon registered them (never the caller's word). */
  launchId: string | null;
  runtime: string | null;
  /** Task #113: the serving launch's Codex access choice, as the daemon registered it; absent or null is All Access. */
  codexAccess?: CodexAccess | null;
  method: string;
  pathname: string;
  query: URLSearchParams;
  body: Buffer | undefined;
}

export interface ProcEndpointResponse {
  status: number;
  body: Record<string, unknown>;
}

function errorResponse(result: ProcFailure): ProcEndpointResponse {
  return { status: result.status, body: { capability: PROC_CAPABILITY, capabilities: [...PROC_CAPABILITIES], error: one(result.message), code: result.code } };
}

function queryInt(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

/** The proxy's proc routes. `manager` null: this daemon runs no jobs (Windows). */
export async function handleProcRequest(manager: ProcJobManager | null, request: ProcEndpointRequest): Promise<ProcEndpointResponse> {
  if (!manager) {
    return {
      status: 501,
      body: { error: "This Computer's daemon does not run jobs on this platform yet", code: "proc_unsupported" satisfies ProcErrorCode },
    };
  }
  const base = "/internal/agent-api/proc";
  const route = request.pathname === base ? "" : request.pathname.slice(base.length);
  if (request.method === "GET" && route === "") {
    const jobs = await manager.list(request.agentId);
    return { status: 200, body: { capability: PROC_CAPABILITY, capabilities: [...PROC_CAPABILITIES], jobs: jobs.map(procJobToWire), maxJobs: manager.maxJobsPerAgent } };
  }
  if (request.method === "GET" && route === "/logs") {
    const name = request.query.get("name") ?? "";
    if (!isValidProcName(name)) return errorResponse(failure(400, "proc_invalid_name", "Name a job: raft proc logs <name>"));
    const result = await manager.logs(request.agentId, name, {
      tail: queryInt(request.query.get("tail")),
      offset: queryInt(request.query.get("offset")),
    });
    if (!result.ok) return errorResponse(result);
    return { status: 200, body: { capability: PROC_CAPABILITY, capabilities: [...PROC_CAPABILITIES], job: procJobToWire(result.job), text: result.text, offset: result.offset, rotated: result.rotated } };
  }
  if (request.method === "POST" && (route === "/start" || route === "/stop")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(request.body?.toString("utf8") ?? "");
    } catch {
      return errorResponse(failure(400, "proc_invalid_argv", "The request body is not JSON"));
    }
    if (route === "/start") {
      const body = daemonApiProcStartBodySchema.safeParse(parsed);
      if (!body.success) return errorResponse(failure(400, "proc_invalid_argv", "Give the command after --: raft proc start -- <command> [args...]"));
      const restart = body.data.restart === undefined ? undefined : parseProcRestartPolicy(body.data.restart);
      if (restart === null) {
        return errorResponse(failure(400, "proc_invalid_restart", "--restart takes no, on-failure, on-failure:<N> (N from 1 to 1000) or always"));
      }
      const result = await manager.start(request.agentId, {
        ...(restart ? { restart } : {}),
        ...(body.data.name !== undefined ? { name: body.data.name } : {}),
        argv: body.data.argv,
        cwd: body.data.cwd,
        env: body.data.env,
        ...(body.data.callerPid !== undefined ? { callerPid: body.data.callerPid } : {}),
        stableEntryDir: request.stableEntryPath ? path.dirname(request.stableEntryPath) : null,
        runtime: request.runtime,
        ...(request.codexAccess ? { codexAccess: request.codexAccess } : {}),
        launchId: request.launchId,
      });
      if (!result.ok) return errorResponse(result);
      return {
        status: 200,
        body: {
          capability: PROC_CAPABILITY,
          capabilities: [...PROC_CAPABILITIES],
          job: procJobToWire(result.job),
          autoNamed: result.autoNamed,
          ...(result.stopsWithService ? { stopsWithService: true } : {}),
        },
      };
    }
    const body = parsed as { name?: unknown; force?: unknown } | null;
    const name = body?.name;
    if (!isValidProcName(name)) return errorResponse(failure(400, "proc_invalid_name", "Name a job: raft proc stop <name>"));
    const result = await manager.stop(request.agentId, name, { force: body?.force === true });
    if (!result.ok) return errorResponse(result);
    return { status: 200, body: { capability: PROC_CAPABILITY, capabilities: [...PROC_CAPABILITIES], job: procJobToWire(result.job), outcome: result.outcome, graceMs: result.graceMs } };
  }
  return { status: 404, body: { capability: PROC_CAPABILITY, capabilities: [...PROC_CAPABILITIES], error: `No such proc route: ${one(request.method)} ${one(request.pathname)}`, code: "proc_not_found" } };
}
