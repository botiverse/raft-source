// `raft task unclaim "#ch:#N"` (or `--target <ch> --number <N>`)
// → POST /internal/agent-api/tasks/unclaim

import type { Command } from "commander";
import type { AgentApiTaskUnclaimBody } from "@botiverse/raft-shared";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { rateLimitedResponseError } from "../../core/apiFailure";
import { CliError } from "../../core/errors";
import { writeText, NL } from "../../core/renderer";
import { PEER_KIND_OPTION, type TargetAliasOpts } from "../_target";
import { resolveTaskWriteAddress, TASK_REF_ARGUMENT } from "./_taskAddress";
import { formatTaskUnclaimed } from "./_format";
import { writeAttachedUnseen, exitIfHeldTaskWrite } from "../freshness/_taskHold";
import { defineTaskWrite, runTaskWrite, taskViewCheck, taskWriteFlags } from "./_taskWriteContinuation";

interface UnclaimOpts extends TargetAliasOpts {
  number: string;
}

/** `raft task unclaim`'s request and what it prints for the response; held in the continuation pilot, a question (_taskWriteContinuation.ts). */
export const TASK_UNCLAIM_WRITE = defineTaskWrite({
  name: "task unclaim",
  action: "task_unclaim",
  verb: "release",
  send: (ctx, agentContext, body: AgentApiTaskUnclaimBody) => createAgentApiSurfaceClient(ctx.createApiClient(agentContext)).tasks.unclaim(body),
  finish(ctx, agentId, body, res) {
    if (!res.ok) {
      const rateLimited = rateLimitedResponseError(res);
      if (rateLimited) throw rateLimited;
      throw new CliError({
        code: res.status >= 500 ? "SERVER_5XX" : "UNCLAIM_FAILED",
        message: res.error ?? `HTTP ${res.status}`,
      });
    }
    if (!res.data) {
      throw new CliError({
        code: "INVALID_JSON_RESPONSE",
        message: "Agent API taskUnclaim returned an empty response body",
      });
    }
    exitIfHeldTaskWrite(ctx, agentId, "task_unclaim", body, res.data);
    writeText(ctx.io, formatTaskUnclaimed(body.task_number, res.data.taskRef), NL);
    writeAttachedUnseen(ctx, agentId, res.data);
  },
  rerun: (body) => `raft task unclaim ${taskWriteFlags([["--target", body.channel], ["--number", body.task_number]])}`,
  check: (body) => taskViewCheck(body),
});

export const taskUnclaimCommand = defineCommand(
  {
    name: "unclaim",
    description: "Release a previously-claimed task",
    arguments: [TASK_REF_ARGUMENT],
    usage: '"#channel:#7"  (or --target "#channel" --number 7)',
    options: [
      { flags: "--target <target>", description: "The task's board: '#channel' or 'dm:@peer' (with --number), instead of a ref" },
      { flags: "--channel <target>", description: "Legacy alias for --target (accepted during transition)" },
      PEER_KIND_OPTION,
      { flags: "--number <n>", description: "Task number to unclaim (with --target)" },
    ],
  },
  async (ctx, refArg: string | undefined, opts: Partial<UnclaimOpts> = {}) => {
    const { channel, taskNumber } = resolveTaskWriteAddress(refArg, opts);
    const agentContext = ctx.loadAgentContext();
    const body: AgentApiTaskUnclaimBody = { channel, task_number: taskNumber };
    await runTaskWrite(ctx, agentContext, TASK_UNCLAIM_WRITE, body);
  },
);

export function registerTaskUnclaimCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, taskUnclaimCommand, runtimeOptions);
}
