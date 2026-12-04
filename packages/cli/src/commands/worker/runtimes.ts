// `raft worker runtimes [--json]`
// -> GET /internal/agent-api/worker/runtimes

import type { Command } from "commander";
import { WORKER_RUNTIMES_DAEMON_TOO_OLD, WORKER_RUNTIMES_DESCRIPTION } from "@botiverse/raft-shared/src/agentText/workerCli";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeJson, writeText } from "../../core/renderer";
import { daemonLacksWorkerVerb, openWorkerApi, workerAnswer } from "./_client";
import { formatWorkerRuntimesListing } from "./_format";

export const workerRuntimesCommand = defineCommand(
  {
    name: "runtimes",
    description: WORKER_RUNTIMES_DESCRIPTION,
    options: [{ flags: "--json", description: "Emit machine-readable JSON (errors too)" }],
  },
  async (ctx, opts: { json?: boolean } = {}) => {
    try {
      const res = await openWorkerApi(ctx).runtimes();
      // An older daemon (Worker routes, but not this one): the Worker then runs on the caller's own model, and that is said, never a bare status.
      // Any other 404 is a daemon with no Worker routes at all: workerAnswer says Workers are not on.
      if (daemonLacksWorkerVerb(res, "runtimes")) {
        if (opts.json) writeJson(ctx.io, { ok: true, runtimes: null, message: WORKER_RUNTIMES_DAEMON_TOO_OLD });
        else writeText(ctx.io, formatWorkerRuntimesListing(null), NL);
        return;
      }
      const answer = workerAnswer(res);
      if (opts.json) {
        writeJson(ctx.io, { ok: true, ...answer });
        return;
      }
      writeText(ctx.io, formatWorkerRuntimesListing(answer.runtimes, answer.turnOnBy ?? null), NL);
    } catch (err) {
      if (opts.json && err instanceof CliError && err.outputMode === undefined) err.outputMode = "json";
      throw err;
    }
  },
);

export function registerWorkerRuntimesCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerRuntimesCommand, runtimeOptions);
}
