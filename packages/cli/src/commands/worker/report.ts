// `raft worker report --kind out_of_scope|needs_decision|needs_parent|progress` (text on stdin), from a Worker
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
    options: [{ flags: "--kind <kind>", description: "out_of_scope | needs_decision | needs_parent | progress" }],
  },
  async (ctx, opts: { kind?: string } = {}) => {
    const kind = opts.kind?.trim();
    if (!kind) throw new CliError({ message: WORKER_REPORT_KIND_MISSING });
    if (!(WORKER_REPORT_KINDS as readonly string[]).includes(kind)) throw new CliError({ message: workerReportKindRefusal(kind) });
    const text = await readWorkerStdin(ctx);
    if (!text.trim()) throw new CliError({ message: WORKER_REPORT_EMPTY });
    if (workerTextTooLong(text, WORKER_TEXT_MAX_BYTES)) throw new CliError({ message: workerTooLongRefusal("report", WORKER_TEXT_MAX_BYTES) });
    const reported = workerAnswer(await openWorkerApi(ctx).report({ kind: kind as WorkerReportKind, text }));
    writeText(ctx.io, formatWorkerReported(reported.parentHandle, kind as WorkerReportKind), NL);
  },
);

export function registerWorkerReportCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerReportCommand, runtimeOptions);
}
