// `raft worker send <object or worker>` (text on stdin)
// -> POST /internal/agent-api/worker/send

import type { Command } from "commander";
import { WORKER_SEND_DESCRIPTION, WORKER_SEND_INTERRUPT_DESCRIPTION, WORKER_TEXT_MAX_BYTES, workerTextTooLong, workerTooLongRefusal } from "@botiverse/raft-shared/src/agentText/workerCli";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { openWorkerApi, readWorkerStdin, whichWorker, workerAnswer } from "./_client";
import { formatWorkerSent } from "./_format";

/** Not on the page: send with nothing to say, or naming nothing. */
const SEND_EMPTY = "The message is empty. Write it on stdin.";
const SEND_TO_MISSING = "Name the Worker's object or the Worker, e.g. raft worker send \"#eng:#7\".";

export const workerSendCommand = defineCommand(
  {
    name: "send",
    description: WORKER_SEND_DESCRIPTION,
    arguments: ["[object-or-worker]"],
    options: [
      { flags: "--target <object-or-worker>", description: "The same as the argument: an object ('#eng:#7') or a Worker ('w1')" },
      { flags: "--interrupt", description: WORKER_SEND_INTERRUPT_DESCRIPTION },
    ],
  },
  async (ctx, positional: string | undefined, opts: { target?: string; interrupt?: boolean } = {}) => {
    const to = whichWorker(positional, opts.target);
    if (!to) throw new CliError({ message: SEND_TO_MISSING });
    const text = await readWorkerStdin(ctx);
    if (!text.trim()) throw new CliError({ message: SEND_EMPTY });
    if (workerTextTooLong(text, WORKER_TEXT_MAX_BYTES)) throw new CliError({ message: workerTooLongRefusal("message", WORKER_TEXT_MAX_BYTES) });
    const sent = workerAnswer(await openWorkerApi(ctx).send({ to, text, ...(opts.interrupt ? { interrupt: true } : {}) }));
    // #22: a Worker that holds no conversation has no `object`; several: its first, as before.
    writeText(ctx.io, formatWorkerSent(sent.worker, sent.object ?? null, sent.landed), NL);
  },
);

export function registerWorkerSendCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerSendCommand, runtimeOptions);
}
