// `raft proc start [--name <name>] [--cwd <dir>] [--restart <policy>] -- <command> [args...]`
// -> GET /internal/agent-api/proc, then POST /internal/agent-api/proc/start
// `--restart` (#proj-raft-computer:#166) is sent only to a daemon that
// declares `proc@2`: a `proc@1` daemon would ignore it, so the CLI refuses
// instead of starting a job that silently never restarts.

import path from "node:path";
import type { Command } from "commander";
import { parseProcRestartPolicy, PROC_RESTART_CAPABILITY } from "@botiverse/raft-shared/src/agentCliSurface";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { openProcApi, procFailure, requireProcName } from "./_client";
import { formatProcLimitMessage, formatProcStarted, PROC_RESTART_UNSUPPORTED } from "./_format";

interface StartOptions {
  name?: string;
  cwd?: string;
  restart?: string;
}

const USAGE = "Usage: raft proc start [--name <name>] [--cwd <dir>] [--restart no|on-failure[:N]|always] -- <command> [args...]";

export const procStartCommand = defineCommand(
  {
    name: "start",
    description: "Start a background job the Computer runs for this agent; returns at once",
    arguments: ["[command...]"],
    argumentsMayHoldLines: ["[command...]"],
    usage: "[--name <name>] [--cwd <dir>] [--restart no|on-failure[:N]|always] -- <command> [args...]",
    options: [
      { flags: "--name <name>", description: "Job name (letters, digits, - and _; at most 40). Default: the command's name, made unique" },
      { flags: "--cwd <dir>", description: "Working directory, resolved against the current one. Default: the current directory" },
      {
        flags: "--restart <policy>",
        description: "Start it again when it exits: no (default), on-failure[:N] (exit code not 0; at most N times, 1-1000), always. Its environment variables are saved on this machine until the job ends",
      },
    ],
    helpAfter: [
      "",
      "Put the command after --. The job keeps running after this command returns,",
      "across turns and while the agent sleeps; it stops when a person stops the agent,",
      "or the agent is deleted or moved to another Computer.",
      "Its stdout and stderr go to a log the Computer keeps (raft proc logs).",
      "At most 8 jobs run at once per agent.",
      "",
      "--restart starts it again after it exits (on-failure: only after an exit",
      "code other than 0, a signal or the memory cap), waiting 1 s, doubling up to",
      "60 s, back to 1 s after 10 minutes of running. raft proc stop, a person's",
      "Stop, and your stop, deletion or move end it for good. When on-failure:N is",
      "used up you get one Inbox notice. With --restart the command, its directory",
      "and the environment variables you set yourself are saved on this machine until",
      "the job ends. What the Computer sets for your session (Raft's variables, model",
      "provider credentials, your configured env vars) is never saved: each restart",
      "takes it from your latest session. After a Computer restart a due restart",
      "waits for your next session (you get one Inbox notice, which wakes you).",
      "--restart works for the claude, codex, antigravity, cursor, opencode, pi,",
      "pi-sdk, builtin and kimi-sdk runtimes; from another one it is refused.",
      "",
      "  raft proc start --name web -- npm run dev",
      "  raft proc start --name watcher --restart on-failure:5 -- node watch.js",
      "  raft proc logs web",
      "  raft proc stop web",
    ].join("\n"),
  },
  async (ctx, command: string[] = [], opts: StartOptions = {}) => {
    if (command.length === 0) {
      throw new CliError({ code: "INVALID_ARG", message: `Give the command to run after --. ${USAGE}` });
    }
    const name = opts.name === undefined ? undefined : requireProcName(opts.name, "Pick another --name.");
    const restart = opts.restart === undefined ? undefined : parseProcRestartPolicy(opts.restart);
    if (restart === null) {
      throw new CliError({ code: "INVALID_ARG", message: `--restart takes no, on-failure, on-failure:<N> (N from 1 to 1000) or always; got ${JSON.stringify(opts.restart)}. ${USAGE}` });
    }
    const { api, listing } = await openProcApi(ctx);
    // Never sent to a daemon that would ignore it (`proc@1`).
    if (restart && restart.mode !== "no" && !listing.capabilities?.includes(PROC_RESTART_CAPABILITY)) {
      throw new CliError({ code: "PROC_UNSUPPORTED", message: PROC_RESTART_UNSUPPORTED });
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(ctx.env)) if (typeof value === "string") env[key] = value;
    const res = await api.start({
      ...(name !== undefined ? { name } : {}),
      argv: command,
      cwd: path.resolve(process.cwd(), opts.cwd ?? "."),
      env,
      callerPid: process.pid,
      ...(restart && restart.mode !== "no" ? { restart: opts.restart } : {}),
    });
    if (!res.ok) {
      if (res.errorCode === "proc_limit") {
        throw new CliError({ code: "PROC_LIMIT", message: formatProcLimitMessage(listing.jobs, listing.maxJobs, Date.now()) });
      }
      throw procFailure(res);
    }
    writeText(ctx.io, formatProcStarted(res.data!.job, res.data!.autoNamed, res.data!.stopsWithService === true), NL);
  },
);

export function registerProcStartCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, procStartCommand, runtimeOptions);
}
