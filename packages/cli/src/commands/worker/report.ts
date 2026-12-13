// `raft worker report --kind out_of_scope|needs_decision|needs_parent|progress|delivered|heads_up` (text on stdin), from a Worker
// -> POST /internal/agent-api/worker/report

import type { Command } from "commander";
import {
  WORKER_REPORT_EMPTY,
  WORKER_TEXT_MAX_BYTES,
  workerTextTooLong,
  workerTooLongRefusal,
  WORKER_REPORT_KIND_MISSING,
  WORKER_REPORT_KINDS,
  workerReportKindRefusal,
  WORKER_DELIVERED_DAEMON_TOO_OLD,
  WORKER_HEADS_UP_DAEMON_TOO_OLD,
  type WorkerReportKind,
} from "@botiverse/raft-shared/src/agentText/workerCli";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { openWorkerApi, readWorkerStdin, workerAnswer } from "./_client";
import { formatWorkerReported } from "./_format";
import { WORKER_REPORT_HELP } from "./_help";

export const workerReportCommand = defineCommand(
  {
    name: "report",
    description: "Tell the agent you work for something it must act on, or where the work stands (progress); the text is read from stdin. You keep working",
    help: WORKER_REPORT_HELP,
    options: [{ flags: "--kind <kind>", description: "out_of_scope | needs_decision | needs_parent | progress | delivered | heads_up" }],
  },
  async (ctx, opts: { kind?: string } = {}) => {
    const kind = opts.kind?.trim();
    if (!kind) throw new CliError({ message: WORKER_REPORT_KIND_MISSING });
    if (!(WORKER_REPORT_KINDS as readonly string[]).includes(kind)) throw new CliError({ message: workerReportKindRefusal(kind) });
    const text = await readWorkerStdin(ctx);
    if (!text.trim()) throw new CliError({ message: WORKER_REPORT_EMPTY });
    if (workerTextTooLong(text, WORKER_TEXT_MAX_BYTES)) throw new CliError({ message: workerTooLongRefusal("report", WORKER_TEXT_MAX_BYTES) });
    const res = await openWorkerApi(ctx).report({ kind: kind as WorkerReportKind, text });
    // #31: a daemon from before `delivered` refuses it with its own kinds list; say what to send instead.
    // refusal-ok: the local daemon's API, not the Raft Server; an older daemon has no code to send, its own refusal of this kind is the signal.
    if (kind === "delivered" && !res.ok && res.status === 400 && res.error?.includes('You gave "delivered"')) throw new CliError({ message: WORKER_DELIVERED_DAEMON_TOO_OLD });
    // #39: the same for heads_up, from a daemon older than it (with or without `delivered`).
    // refusal-ok: the local daemon's API, not the Raft Server; an older daemon has no code to send, its own refusal of this kind is the signal.
    if (kind === "heads_up" && !res.ok && res.status === 400 && res.error?.includes('You gave "heads_up"')) throw new CliError({ message: WORKER_HEADS_UP_DAEMON_TOO_OLD });
    const reported = workerAnswer(res);
    writeText(ctx.io, formatWorkerReported(reported.parentHandle, kind as WorkerReportKind), NL);
  },
);

export function registerWorkerReportCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerReportCommand, runtimeOptions);
}
