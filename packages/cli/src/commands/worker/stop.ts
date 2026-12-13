// `raft worker stop <conversation or worker> [--reason <text>]`
// -> POST /internal/agent-api/worker/stop

import type { Command } from "commander";
import { WORKER_STOP_DESCRIPTION, workerHeldObjects } from "@botiverse/raft-shared/src/agentText/workerCli";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { openWorkerApi, whichWorker, workerAnswer } from "./_client";
import { formatWorkerStopped } from "./_format";

/** Not on the page: stop naming nothing. */
const STOP_TO_MISSING = "Name the Worker's conversation or the Worker, e.g. raft worker stop \"#eng:#7\".";

export const workerStopCommand = defineCommand(
  {
    name: "stop",
    description: WORKER_STOP_DESCRIPTION,
    arguments: ["[conversation or worker]"],
    options: [
      { flags: "--target <conversation or worker>", description: "The same as the argument: a conversation ('#eng:#7') or a Worker ('w1')" },
      { flags: "--reason <text>", mayHoldLines: true, description: "Why you take it back" },
    ],
  },
  async (ctx, positional: string | undefined, opts: { target?: string; reason?: string } = {}) => {
    const to = whichWorker(positional, opts.target);
    if (!to) throw new CliError({ message: STOP_TO_MISSING });
    const stopped = workerAnswer(await openWorkerApi(ctx).stop({ to, ...(opts.reason?.trim() ? { reason: opts.reason.trim() } : {}) }));
    // #22: every conversation it held (`objects ?? [object]`).
    writeText(ctx.io, formatWorkerStopped({ worker: stopped.worker, objects: workerHeldObjects(stopped), handedBack: stopped.handedBack, reads: stopped.reads, kept: typeof stopped.kept === "string" ? stopped.kept : null }), NL);
  },
);

export function registerWorkerStopCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerStopCommand, runtimeOptions);
}
