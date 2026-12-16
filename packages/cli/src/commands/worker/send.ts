// `raft worker send <conversation or worker>` (text on stdin)
// -> POST /internal/agent-api/worker/send
// `raft worker send --all` | `--to w3,w5,"#eng:#7"` (#37: one message to several Workers)
// -> POST /internal/agent-api/worker/broadcast

import type { Command } from "commander";
import {
  WORKER_SEND_ALL_DESCRIPTION,
  WORKER_SEND_DESCRIPTION,
  WORKER_SEND_INTERRUPT_DESCRIPTION,
  WORKER_SEND_INTERRUPT_SEVERAL,
  WORKER_SEND_ONE_WAY,
  WORKER_SEND_SEVERAL_DAEMON_TOO_OLD,
  WORKER_SEND_TO_DESCRIPTION,
  WORKER_SEND_TO_MAX,
  WORKER_SEND_TO_TOO_MANY,
  WORKER_TEXT_MAX_BYTES,
  workerTextTooLong,
  workerTooLongRefusal,
} from "@botiverse/raft-shared/src/agentText/workerCli";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { daemonLacksWorkerVerb, openWorkerApi, readWorkerStdin, whichWorker, workerAnswer } from "./_client";
import { formatWorkerBroadcastAnswer, formatWorkerSent } from "./_format";

/** Not on the page: send with nothing to say, or naming nothing. */
const SEND_EMPTY = "The message is empty. Write it on stdin.";
const SEND_TO_MISSING = "Name who gets it: a conversation or Worker (raft worker send \"#eng:#7\"), --to w3,w5, or --all.";

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/**
 * `--to` values (repeatable) split at commas, in order. A comma inside double
 * quotes stays in the name (`--to 'w3,"#a,b:#7"'`); the quotes are dropped.
 */
export function splitWorkerList(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    let current = "";
    let quoted = false;
    for (const char of value) {
      if (char === "\"") quoted = !quoted;
      else if (char === "," && !quoted) {
        out.push(current);
        current = "";
      } else current += char;
    }
    out.push(current);
  }
  return out.map((each) => each.trim()).filter(Boolean);
}

interface SendOptions {
  target?: string;
  interrupt?: boolean;
  all?: boolean;
  to?: string[];
}

export const workerSendCommand = defineCommand(
  {
    name: "send",
    description: WORKER_SEND_DESCRIPTION,
    arguments: ["[conversation or worker]"],
    options: [
      { flags: "--target <conversation or worker>", description: "The same as the argument: a conversation ('#eng:#7') or a Worker ('w1')" },
      { flags: "--interrupt", description: WORKER_SEND_INTERRUPT_DESCRIPTION },
      { flags: "--all", description: WORKER_SEND_ALL_DESCRIPTION },
      { flags: "--to <workers>", description: WORKER_SEND_TO_DESCRIPTION, parse: collect },
    ],
  },
  async (ctx, positional: string | undefined, opts: SendOptions = {}) => {
    const one = whichWorker(positional, opts.target);
    const several = opts.to !== undefined ? splitWorkerList(opts.to) : null;
    if ([one !== undefined, several !== null, opts.all === true].filter(Boolean).length > 1) throw new CliError({ message: WORKER_SEND_ONE_WAY });
    if ((several !== null || opts.all) && opts.interrupt) throw new CliError({ message: WORKER_SEND_INTERRUPT_SEVERAL });
    if (several !== null && several.length > WORKER_SEND_TO_MAX) throw new CliError({ message: WORKER_SEND_TO_TOO_MANY });
    if (!one && !opts.all && (several === null || several.length === 0)) throw new CliError({ message: SEND_TO_MISSING });
    const text = await readWorkerStdin(ctx);
    if (!text.trim()) throw new CliError({ message: SEND_EMPTY });
    if (workerTextTooLong(text, WORKER_TEXT_MAX_BYTES)) throw new CliError({ message: workerTooLongRefusal("message", WORKER_TEXT_MAX_BYTES) });
    if (!one) {
      const res = await openWorkerApi(ctx).broadcast({ ...(opts.all ? { all: true } : { to: several! }), text });
      if (daemonLacksWorkerVerb(res, "broadcast")) throw new CliError({ message: WORKER_SEND_SEVERAL_DAEMON_TOO_OLD });
      const { results } = workerAnswer(res);
      const answer = formatWorkerBroadcastAnswer(results);
      // Reached none: an error, with the same answer.
      if (!results.some((row) => row.landed && !row.refused)) throw new CliError({ message: answer });
      writeText(ctx.io, answer, NL);
      return;
    }
    const sent = workerAnswer(await openWorkerApi(ctx).send({ to: one, text, ...(opts.interrupt ? { interrupt: true } : {}) }));
    // #22: a Worker that holds no conversation has no `object`; several: its first, as before.
    writeText(ctx.io, formatWorkerSent(sent.worker, sent.object ?? null, sent.landed), NL);
  },
);

export function registerWorkerSendCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerSendCommand, runtimeOptions);
}
