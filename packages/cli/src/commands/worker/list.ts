// `raft worker list [<conversation or worker>] [--target <conversation or worker>]`
// -> GET /internal/agent-api/worker/list

import type { Command } from "commander";
import { WORKER_LIST_DESCRIPTION, WORKER_LIST_OUTPUT_HELP, workerHeldLabel, workerHeldObjects } from "@botiverse/raft-shared/src/agentText/workerCli";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { NL, writeText } from "../../core/renderer";
import { openWorkerApi, whichWorker, workerAnswer } from "./_client";
import { formatWorkerListing } from "./_format";

export const workerListCommand = defineCommand(
  {
    name: "list",
    description: WORKER_LIST_DESCRIPTION,
    arguments: ["[conversation or worker]"],
    options: [{ flags: "--target <conversation or worker>", description: "The same as the argument: a conversation ('#eng:#7') or a Worker ('w1')" }],
    // What its `last output` part means (Sage): output is what the daemon saw, not the Worker's own word.
    helpAfter: `\n${WORKER_LIST_OUTPUT_HELP}\n`,
  },
  async (ctx, positional: string | undefined, opts: { target?: string } = {}) => {
    const filter = whichWorker(positional, opts.target);
    const listing = workerAnswer(await openWorkerApi(ctx).list(filter ? { filter } : {}));
    // What each runs on (a newer daemon's rows; an older one's have no runtime).
    const rows = listing.workers.map((row) => ({
      ...row,
      // #22: every conversation it holds (`objects ?? [object]`), or `no conversation`.
      object: workerHeldLabel(workerHeldObjects(row)),
      runsOn: row.runtime !== undefined ? { runtime: row.runtime, model: row.model ?? null, effort: row.reasoningEffort ?? null, sameAsYours: row.sameAsYours === true } : null,
    }));
    // Filtered to one Worker: its last steps and the Computer under its line.
    writeText(ctx.io, formatWorkerListing(rows, filter ?? null, filter ? { computer: listing.computer ?? null } : null), NL);
  },
);

export function registerWorkerListCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerListCommand, runtimeOptions);
}
