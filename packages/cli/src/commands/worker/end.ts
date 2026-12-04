// `raft worker end [--object <conversation>] --done | --waiting-on @<name> | --stopped-by @<name>` (text on stdin), from a Worker
// -> POST /internal/agent-api/worker/end
// #22 `--object`: give back only that conversation and keep running (`kept: true` in the answer). A daemon
// before part 6 ignores it and ends the Worker: its answer has no `kept`, so it is said as the end it was.

import type { Command } from "commander";
import {
  hasWorthRememberingSection,
  WORKER_END_DONE_NEEDS_SECTION,
  WORKER_END_EMPTY,
  WORKER_TEXT_MAX_BYTES,
  workerTextTooLong,
  workerTooLongRefusal,
  WORKER_END_ONE_OF,
  WORKER_END_STOPPED_NEEDS_NAME,
  WORKER_END_WAITING_NEEDS_NAME,
  workerPersonHandle,
  WORKER_END_OBJECT_STOPPED_BY,
  workerHeldObjects,
} from "@botiverse/raft-shared/src/agentText/workerCli";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { openWorkerApi, readWorkerStdin, workerAnswer } from "./_client";
import { formatWorkerEnded, formatWorkerGaveBack } from "./_format";
import { WORKER_END_HELP } from "./_help";

interface EndOptions {
  done?: boolean;
  /** `true` when given with no name. */
  waitingOn?: string | true;
  stoppedBy?: string | true;
  /** #22: give back only this conversation. */
  object?: string;
}

export const workerEndCommand = defineCommand(
  {
    name: "end",
    description: "End your work and give the conversation back to the agent you work for; the text is read from stdin",
    help: WORKER_END_HELP,
    options: [
      { flags: "--done", description: "the work is finished" },
      { flags: "--waiting-on [name]", description: "you asked someone and are waiting" },
      { flags: "--stopped-by [name]", description: "a person told you to stop" },
      { flags: "--object <conversation>", description: "give back only this conversation and keep the rest (with --done or --waiting-on)" },
    ],
  },
  async (ctx, opts: EndOptions = {}) => {
    const given = [opts.done === true, opts.waitingOn !== undefined, opts.stoppedBy !== undefined].filter(Boolean).length;
    if (given !== 1) throw new CliError({ message: WORKER_END_ONE_OF });
    const how = opts.done ? "done" : opts.waitingOn !== undefined ? "waiting_on" : "stopped_by";
    const named = how === "waiting_on" ? opts.waitingOn : how === "stopped_by" ? opts.stoppedBy : undefined;
    const who = how === "done" ? null : workerPersonHandle(typeof named === "string" ? named : "");
    const object = opts.object?.trim() || undefined;
    if (object !== undefined && how === "stopped_by") throw new CliError({ message: WORKER_END_OBJECT_STOPPED_BY });
    if (how !== "done" && !who) throw new CliError({ message: how === "waiting_on" ? WORKER_END_WAITING_NEEDS_NAME : WORKER_END_STOPPED_NEEDS_NAME });
    const text = await readWorkerStdin(ctx);
    if (!text.trim()) throw new CliError({ message: WORKER_END_EMPTY });
    if (workerTextTooLong(text, WORKER_TEXT_MAX_BYTES)) throw new CliError({ message: workerTooLongRefusal("text", WORKER_TEXT_MAX_BYTES) });
    if (how === "done" && !hasWorthRememberingSection(text)) throw new CliError({ message: WORKER_END_DONE_NEEDS_SECTION });
    const ended = workerAnswer(await openWorkerApi(ctx).end({ how, ...(who ? { who } : {}), ...(object !== undefined ? { object } : {}), text }));
    if (object !== undefined && ended.kept === true && ended.object) {
      writeText(ctx.io, formatWorkerGaveBack({ object: ended.object, keeps: ended.objects ?? [], parentHandle: ended.parentHandle, waitingOn: ended.waitingOn ?? null }), NL);
      return;
    }
    // #22: every conversation it held (`objects ?? [object]`), or none.
    writeText(ctx.io, formatWorkerEnded(workerHeldObjects(ended), ended.parentHandle, ended.waitingOn ?? null, typeof ended.warning === "string" ? ended.warning : null), NL);
  },
);

export function registerWorkerEndCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerEndCommand, runtimeOptions);
}
