// `raft task amend "#ch:#N"` (or `--target <ch> --number <N>`) [--title <title>]
//                  [--description <text> | --clear-description]`
// → Agent API taskAmend contract route

import type { Command } from "commander";
import type { AgentApiTaskAmendBody } from "@botiverse/raft-shared";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { rateLimitedResponseError } from "../../core/apiFailure";
import { CliError } from "../../core/errors";
import { writeText, NL } from "../../core/renderer";
import { PEER_KIND_OPTION, type TargetAliasOpts } from "../_target";
import { resolveTaskWriteAddress, TASK_REF_ARGUMENT } from "./_taskAddress";
import {
  reviewerIsolationEnabled,
  reviewerIsolationOption,
  type ReviewerIsolationOpts,
} from "../reviewerIsolation";
import { formatTaskAmended } from "./_format";
import { writeAttachedUnseen, exitIfHeldTaskWrite } from "../freshness/_taskHold";
import { defineTaskWrite, runTaskWrite, taskViewCheck, taskWriteFlags } from "./_taskWriteContinuation";

interface AmendOpts extends TargetAliasOpts, ReviewerIsolationOpts {
  number: string;
  title?: string;
  description?: string;
  clearDescription?: boolean;
}

function buildAmendBody(refArg: string | undefined, opts: Partial<AmendOpts>): AgentApiTaskAmendBody {
  const { channel, taskNumber } = resolveTaskWriteAddress(refArg, opts);
  if (opts.description !== undefined && opts.clearDescription) {
    throw new CliError({ code: "INVALID_ARG", message: "Use either --description or --clear-description, not both" });
  }
  if (opts.title === undefined && opts.description === undefined && !opts.clearDescription) {
    throw new CliError({
      code: "INVALID_ARG",
      message: "At least one amendment is required: --title, --description, or --clear-description",
    });
  }
  return {
    channel,
    task_number: taskNumber,
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    ...(opts.clearDescription ? { description: null } : opts.description !== undefined ? { description: opts.description } : {}),
  };
}

/** `raft task amend`'s request and what it prints for the response; held in the continuation pilot, a question (_taskWriteContinuation.ts). */
export const TASK_AMEND_WRITE = defineTaskWrite({
  name: "task amend",
  action: "task_amend",
  verb: "amend",
  async send(ctx, agentContext, body: AgentApiTaskAmendBody) {
    const agentApi = createAgentApiSurfaceClient(ctx.createApiClient(agentContext));
    try {
      return await agentApi.tasks.amend(body);
    } catch (err) {
      if (body.freshnessContextMode === "withheld") {
        throw new CliError({
          code: "AMEND_FAILED",
          message: "Reviewer-isolation task amendment failed; upstream response detail was withheld.",
          cause: err,
        });
      }
      throw err;
    }
  },
  finish(ctx, agentId, body, res) {
    const reviewerIsolation = body.freshnessContextMode === "withheld";
    if (!res.ok) {
      const rateLimited = rateLimitedResponseError(res);
      if (rateLimited) throw rateLimited;
      throw new CliError({
        code: res.status >= 500 ? "SERVER_5XX" : "AMEND_FAILED",
        message: reviewerIsolation
          ? `Reviewer-isolation task amendment failed (HTTP ${res.status}); upstream error detail was withheld.`
          : res.error ?? `HTTP ${res.status}`,
      });
    }
    if (!res.data) {
      throw new CliError({ code: "INVALID_JSON_RESPONSE", message: "Agent API taskAmend returned an empty response body" });
    }
    exitIfHeldTaskWrite(ctx, agentId, "task_amend", body, res.data, { reviewerIsolation });
    writeText(ctx.io, formatTaskAmended(res.data), NL);
    writeAttachedUnseen(ctx, agentId, res.data);
  },
  rerun: (body) => `raft task amend ${taskWriteFlags([
    ["--target", body.channel],
    ["--number", body.task_number],
    ["--title", body.title],
    ["--description", body.description],
    ["--clear-description", body.description === null],
  ])}`,
  check: (body) => taskViewCheck(body),
});

export const taskAmendCommand = defineCommand(
  {
    name: "amend",
    description: "Amend task card fields with append-only audit history",
    arguments: [TASK_REF_ARGUMENT],
    usage: '"#channel:#7" [--title <title>] [--description <text> | --clear-description]  (or --target "#channel" --number 7)',
    options: [
      { flags: "--target <target>", description: "The task's board: '#channel' or 'dm:@peer' (with --number), instead of a ref" },
      { flags: "--channel <target>", description: "Legacy alias for --target (accepted during transition)" },
      PEER_KIND_OPTION,
      { flags: "--number <n>", description: "Task number to amend (with --target)" },
      { flags: "--title <title>", description: "New current task title" },
      { flags: "--description <text>", mayHoldLines: true, description: "New current task details / acceptance criteria" },
      { flags: "--clear-description", description: "Clear current task details" },
      reviewerIsolationOption,
    ],
  },
  async (ctx, refArg: string | undefined, opts: Partial<AmendOpts> = {}) => {
    const body = buildAmendBody(refArg, opts);
    if (reviewerIsolationEnabled(opts, ctx.env)) body.freshnessContextMode = "withheld";
    await runTaskWrite(ctx, ctx.loadAgentContext(), TASK_AMEND_WRITE, body);
  },
);

export function registerTaskAmendCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, taskAmendCommand, runtimeOptions);
}
