// `raft proc` reply text. Every reply ends with the runnable next step.
// Job names are validated (`^[A-Za-z0-9_-]{1,40}$`) and log paths are built
// by the daemon from the agent id and the name; the command's basename is the
// one free-text field and is folded onto its line.
import type { DaemonApiResponseByRoute } from "@botiverse/raft-shared";
import {
  foldAgentOneLineText,
  formatProcExitStatus,
  formatProcMemoryLimitExit,
  formatProcOwnerStopExit,
  PROC_LOGS_FOLLOW_MAX_MS,
} from "@botiverse/raft-shared/src/agentCliSurface";

import { axSurface } from "../../core/renderer";
import { createGutterFramer, type GutterFramer } from "../../core/gutterFramer";
import { oneLineValue } from "../../core/outsideText";

export type ProcJob = DaemonApiResponseByRoute["procList"]["jobs"][number];

/** The runnable next step after an error or a hand-off, without a job name. */
export const PROC_START_HINT = "raft proc start --name <name> -- <command> [args...]";
export const PROC_FOLLOW_TAIL_HINT_LINES = 100;

export const PROC_UNSUPPORTED_OLDER_DAEMON =
  "This Computer's daemon doesn't run jobs yet; update the Computer, or start it with nohup inside your own process group and stop it with kill -- -<pgid>";
export const PROC_UNSUPPORTED_PLATFORM =
  "This Computer's daemon doesn't run jobs on this platform yet; start it in the background yourself and stop it by its pid";
/** `--restart` against a daemon that declares only `proc@1`: never started without it. */
export const PROC_RESTART_UNSUPPORTED =
  "This Computer's daemon is too old for --restart, so the job was not started. Ask the Computer's owner to upgrade the Computer, or start it without --restart";
export const PROC_UNSUPPORTED_UNMANAGED =
  "raft proc runs jobs through the Computer that runs this agent, and this agent isn't run by one; start it with nohup inside your own process group and stop it with kill -- -<pgid>";

const SAMPLE_JOB: ProcJob = {
  name: "web",
  pid: 4242,
  state: "running",
  command: "node",
  startedAt: "2026-11-10T10:00:00.000Z",
  exitedAt: null,
  exitCode: null,
  exitSignal: null,
  logPath: "/Users/q/.slock/machines/m1/proc/agent-1/web.log",
  scope: "none",
  adopted: false,
};
const SAMPLE_NOW = Date.parse("2026-11-10T12:00:00.000Z");

/** `2h`, `5m`, `30s`, `3d`: the largest whole unit. */
export function formatProcAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function exitedText(job: ProcJob): string {
  // The Computer stopped it at its cap: the same words as the Inbox notice and the Manual.
  if (job.exitReason === "memory_limit") return formatProcMemoryLimitExit(job.memoryMaxBytes);
  // A person stopped it from the Computer page: who, in the Inbox notice's and the Manual's words.
  if (job.exitReason === "owner_stop") return formatProcOwnerStopExit(job.stoppedBy);
  if (job.exitCode !== null) return `exited (code ${job.exitCode})`;
  if (job.exitSignal) return `exited (${job.exitSignal})`;
  return "exited";
}

/** The previous run's end, as the list shows it: `code 1`, `SIGKILL`. */
function lastExitText(job: ProcJob): string {
  return formatProcExitStatus({ exitCode: job.lastExitCode ?? null, exitSignal: job.lastExitSignal ?? null });
}

/**
 * A job with a restart policy (#166): the policy, the restarts so far, the
 * previous run's end, and for an exited one when it starts again or that it
 * gave up. Empty without a policy.
 */
function restartText(job: ProcJob, nowMs: number): string {
  if (!job.restart) return "";
  const count = job.restartCount ?? 0;
  const restarts = count === 0 ? "" : `, ${count} restart${count === 1 ? "" : "s"}, last ${lastExitText(job)}`;
  const policy = ` · restart ${foldAgentOneLineText(job.restart)}${restarts}`;
  if (job.state === "running") return policy;
  // #166: due, but the Computer restarted and has no session settings for the agent yet.
  if (job.restartAt && job.restartWaiting) return `${policy} · waiting for your next session`;
  if (job.restartAt) return `${policy} · restarting in ${formatProcAge(Math.max(0, Date.parse(job.restartAt) - nowMs))}`;
  if (job.restartGaveUp) return `${policy} · gave up, not restarted`;
  return policy;
}

/** `web · running 2h · pid 4242 · node`, or `bot · exited (code 1) 5m ago`, plus its restart policy when it has one. */
export function formatProcJobRow(job: ProcJob, nowMs: number): string {
  if (job.state === "running") {
    return `${foldAgentOneLineText(job.name)} · running ${formatProcAge(nowMs - Date.parse(job.startedAt))} · pid ${job.pid} · ${foldAgentOneLineText(job.command)}${restartText(job, nowMs)}`;
  }
  const exitedAt = job.exitedAt ? Date.parse(job.exitedAt) : nowMs;
  return `${foldAgentOneLineText(job.name)} · ${exitedText(job)} ${formatProcAge(nowMs - exitedAt)} ago${restartText(job, nowMs)}`;
}

export const formatProcStarted = axSurface(
  "`raft proc start` success: the job's actual name, its pid, its log and the commands to read and stop it.",
  (job: ProcJob, autoNamed: boolean, stopsWithService = false): string => {
    const named = autoNamed ? ", named after the command (choose one with --name)" : "";
    const started = `Started ${foldAgentOneLineText(job.name)} (pid ${job.pid})${named}, log ${oneLineValue(job.logPath)}. Logs: raft proc logs ${foldAgentOneLineText(job.name)} · Stop: raft proc stop ${foldAgentOneLineText(job.name)}`;
    return stopsWithService ? `${started}\n${PROC_STOPS_WITH_SERVICE_NOTE}` : started;
  },
  {
    examples: [
      { args: [SAMPLE_JOB, false] },
      { args: [{ ...SAMPLE_JOB, name: "node-2" }, true] },
      { args: [SAMPLE_JOB, false, true] },
    ],
  },
);

/** After `start`, where a restart of the Computer service ends the job (Linux without user systemd). */
export const PROC_STOPS_WITH_SERVICE_NOTE = "On this Computer, jobs stop when the Computer service restarts (an upgrade restarts it): raft proc list shows whether this one is still running.";

export const formatProcList = axSurface(
  "`raft proc list`: one row per background job of this agent (running, or how it exited), then the commands to read and stop one.",
  (jobs: readonly ProcJob[], nowMs: number): string => {
    if (jobs.length === 0) return `No jobs. Start one: ${PROC_START_HINT}`;
    const rows = jobs.map((job) => formatProcJobRow(job, nowMs));
    const last = jobs[jobs.length - 1]!.name;
    // Stop names a job that is still running; with none running there is nothing to stop.
    const running = [...jobs].reverse().find((job) => job.state === "running");
    const next = running ? `Logs: raft proc logs ${last} · Stop: raft proc stop ${running.name}` : `Logs: raft proc logs ${last}`;
    return [...rows, next].join("\n");
  },
  {
    examples: [
      { args: [[SAMPLE_JOB, { ...SAMPLE_JOB, name: "bot", pid: 4300, state: "exited", exitCode: 1, exitedAt: "2026-11-10T11:55:00.000Z" }], SAMPLE_NOW] },
      { args: [[{ ...SAMPLE_JOB, state: "exited", exitSignal: "SIGKILL", exitedAt: "2026-11-10T11:55:00.000Z", memoryMaxBytes: 4 * 1024 ** 3, exitReason: "memory_limit" }], SAMPLE_NOW] },
      { args: [[{ ...SAMPLE_JOB, state: "exited", exitSignal: "SIGTERM", exitedAt: "2026-11-10T11:55:00.000Z", exitReason: "owner_stop", stoppedBy: "tygg" }], SAMPLE_NOW] },
      { args: [[{ ...SAMPLE_JOB, restart: "always", restartCount: 3, lastExitCode: 1, lastExitSignal: null }], SAMPLE_NOW] },
      { args: [[{ ...SAMPLE_JOB, state: "exited", exitCode: 1, exitedAt: "2026-11-10T11:59:58.000Z", restart: "on-failure:5", restartCount: 2, lastExitCode: 1, lastExitSignal: null, restartAt: "2026-11-10T12:00:04.000Z" }], SAMPLE_NOW] },
      { args: [[{ ...SAMPLE_JOB, state: "exited", exitCode: 1, exitedAt: "2026-11-10T11:55:00.000Z", restart: "on-failure:5", restartCount: 5, lastExitCode: 1, lastExitSignal: null, restartGaveUp: true }], SAMPLE_NOW] },
      { args: [[{ ...SAMPLE_JOB, state: "exited", exitCode: 1, exitedAt: "2026-11-10T11:55:00.000Z", restart: "always", restartCount: 1, lastExitCode: 0, lastExitSignal: null, restartAt: "2026-11-10T11:55:01.000Z", restartWaiting: true }], SAMPLE_NOW] },
      { args: [[], SAMPLE_NOW] },
    ],
  },
);

/** The proc_limit refusal: the running jobs and how to stop one, not only the limit. */
export function formatProcLimitMessage(jobs: readonly ProcJob[], maxJobs: number, nowMs: number): string {
  const running = jobs.filter((job) => job.state === "running");
  const rows = running.map((job) => `  ${formatProcJobRow(job, nowMs)}`);
  const example = foldAgentOneLineText(running[0]?.name ?? "<name>");
  return [`This agent already runs ${running.length} jobs, the most it can run at once (${maxJobs}):`, ...rows, `Stop one first: raft proc stop ${example}`].join("\n");
}

export const formatProcStopped = axSurface(
  "`raft proc stop` success: how the job ended (exited on SIGTERM, killed after the grace or at once with --force, or had already exited) and the next command.",
  (job: ProcJob, outcome: "exited" | "killed" | "already_exited", graceMs: number): string => {
    if (outcome === "already_exited") {
      return `${foldAgentOneLineText(job.name)} had already ${exitedText(job)}. Logs: raft proc logs ${foldAgentOneLineText(job.name)}`;
    }
    const how = outcome === "exited"
      ? ""
      : graceMs === 0 ? ": killed at once (--force)" : `: killed after the ${Math.round(graceMs / 1000)} s grace`;
    return `Stopped ${foldAgentOneLineText(job.name)} (pid ${job.pid})${how}. List: raft proc list`;
  },
  {
    examples: [
      { args: [SAMPLE_JOB, "exited", 10_000] },
      { args: [SAMPLE_JOB, "killed", 10_000] },
      { args: [{ ...SAMPLE_JOB, state: "exited", exitCode: 1 }, "already_exited", 10_000] },
    ],
  },
);

/** The line before a log's text. */
export const formatProcLogsHeader = axSurface(
  "`raft proc logs` header: which job's log follows, its state and where the file is.",
  (job: ProcJob, lines: number): string => `${foldAgentOneLineText(job.name)} (${job.state === "running" ? `running, pid ${job.pid}` : exitedText(job)}): last ${lines} line${lines === 1 ? "" : "s"} of ${oneLineValue(job.logPath)}`,
  { examples: [{ args: [SAMPLE_JOB, 50] }] },
);

/** The line after a log's text (`--follow` ended, or a plain tail). */
export const formatProcLogsFooter = axSurface(
  "`raft proc logs` footer: the next command (follow, a longer tail after --follow's time limit, or stop).",
  (job: ProcJob, mode: "tail" | "follow_timeout" | "follow_exited"): string => {
    if (mode === "follow_timeout") {
      return `Stopped following after ${PROC_LOGS_FOLLOW_MAX_MS / 1000} s. More: raft proc logs ${foldAgentOneLineText(job.name)} --tail ${PROC_FOLLOW_TAIL_HINT_LINES}`;
    }
    if (mode === "follow_exited") {
      return `${foldAgentOneLineText(job.name)} ${exitedText(job)}. More: raft proc logs ${foldAgentOneLineText(job.name)} --tail ${PROC_FOLLOW_TAIL_HINT_LINES}`;
    }
    return job.state === "running"
      ? `Follow: raft proc logs ${foldAgentOneLineText(job.name)} --follow · Stop: raft proc stop ${foldAgentOneLineText(job.name)}`
      : `${foldAgentOneLineText(job.name)} ${exitedText(job)}. Start it again: raft proc start --name ${foldAgentOneLineText(job.name)} -- <command> [args...]`;
  },
  {
    examples: [
      { args: [SAMPLE_JOB, "tail"] },
      { args: [SAMPLE_JOB, "follow_timeout"] },
      { args: [{ ...SAMPLE_JOB, state: "exited", exitCode: 0 }, "follow_exited"] },
    ],
  },
);

/** A job's log goes out behind the gutter, across the chunks `--follow` reads (core/gutterFramer.ts). */
export type ProcLogFramer = GutterFramer;
export const createProcLogFramer = createGutterFramer;

/** A piece of the log, behind the gutter (the job's own output: never parsed, never at the left). */
export const formatProcLogText = axSurface(
  "`raft proc logs` body: the job's own stdout and stderr lines, each behind the `  │ ` gutter.",
  (framer: ProcLogFramer, text: string): string => framer.frame(text),
  { examples: [{ args: [createProcLogFramer(), "listening on :3000\n"] }] },
);

/** Closes a log line the job left open, before a line of Raft's. */
export const formatProcLogEnd = axSurface(
  "`raft proc logs`: the line break after a log that did not end with one, so the footer starts a line of its own.",
  (framer: ProcLogFramer): string => framer.end(),
  { examples: [{ args: [createProcLogFramer()] }] },
);
