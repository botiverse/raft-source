// `raft task assign "#ch:#N" @who --reason "<what you need from them, why them, links>"`
// (or `--target <ch> --number <N> --assignee @who`)
// → POST /internal/agent-api/tasks/assign
//
// Clearing is `raft task unassign`, a verb of its own — see unassign.ts.

import type { Command } from "commander";
import type { AgentApiTaskAssignBody } from "@botiverse/raft-shared";
import { checkTaskAssignReason } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { rateLimitedResponseError } from "../../core/apiFailure";
import { CliError } from "../../core/errors";
import { writeText, NL } from "../../core/renderer";
import { PEER_KIND_OPTION, type TargetAliasOpts } from "../_target";
import { formatTaskAssigned, formatTaskAssigneeNotStarted, formatTaskHandoff } from "./_format";
import { resolveTaskWriteAddress } from "./_taskAddress";
import { exitIfHeldTaskWrite } from "../freshness/_taskHold";
import { defineTaskWrite, runTaskWrite, taskViewCheck, taskWriteFlags } from "./_taskWriteContinuation";

interface AssignOpts extends TargetAliasOpts {
  number: string;
  assignee?: string;
  reason?: string;
  expectedRevision?: string;
}

/**
 * `@who` is required and never defaulted: "assign with no assignee" is
 * ambiguous between "to me" and "to nobody", and guessing either would be a
 * silent, wrong write. "To nobody" is `raft task unassign`. It is the second
 * positional (`raft task assign "#ch:#7" @who`) or `--assignee`; a lone
 * `@who` positional with --target/--number is the assignee too.
 */
function validateAssignOpts(
  refArg: string | undefined,
  assigneeArg: string | undefined,
  opts: Partial<AssignOpts>,
): {
  channel: string;
  taskNumber: number;
  assignee: string;
  reason: string;
  expectedRevision?: number;
} {
  let ref = refArg?.trim() || undefined;
  let positionalAssignee = assigneeArg?.trim() || undefined;
  if (ref?.startsWith("@") && positionalAssignee === undefined) {
    positionalAssignee = ref;
    ref = undefined;
  }
  const { channel, taskNumber } = resolveTaskWriteAddress(ref, opts);

  const flagAssignee = opts.assignee?.trim() || undefined;
  if (positionalAssignee && flagAssignee && normalizeHandle(positionalAssignee) !== normalizeHandle(flagAssignee)) {
    throw new CliError({
      code: "INVALID_ARG",
      message: `${positionalAssignee} and --assignee ${flagAssignee} name different assignees; give one of them.`,
    });
  }
  const raw = positionalAssignee ?? flagAssignee ?? "";
  if (!raw) {
    throw new CliError({
      code: "INVALID_ARG",
      message: "--assignee <@who> is required; to clear the assignee use `raft task unassign`",
    });
  }
  const assignee = normalizeHandle(raw);

  // The server knows whether @who is you; here only the text is checked.
  const { reason, refusal } = checkTaskAssignReason(opts.reason, true);
  if (refusal) {
    throw new CliError({ code: "INVALID_ARG", message: `--reason: ${refusal.message}` });
  }

  let expectedRevision: number | undefined;
  if (opts.expectedRevision !== undefined) {
    const n = Number(opts.expectedRevision);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
      throw new CliError({
        code: "INVALID_ARG",
        message: `--expected-revision must be a non-negative integer; got ${opts.expectedRevision}`,
      });
    }
    expectedRevision = n;
  }

  return { channel, taskNumber, assignee, reason: reason ?? "", expectedRevision };
}

function normalizeHandle(raw: string): string {
  return raw.startsWith("@") ? raw : `@${raw}`;
}

/** `raft task assign`'s request and what it prints for the response; held in the continuation pilot, a question (_taskWriteContinuation.ts). */
export const TASK_ASSIGN_WRITE = defineTaskWrite({
  name: "task assign",
  action: "task_assign",
  verb: "assign",
  send: (ctx, agentContext, body: AgentApiTaskAssignBody) => createAgentApiSurfaceClient(ctx.createApiClient(agentContext)).tasks.assign(body),
  finish(ctx, agentId, body, res) {
    if (!res.ok) {
      const rateLimited = rateLimitedResponseError(res);
      if (rateLimited) throw rateLimited;
      throw new CliError({
        code: res.status >= 500 ? "SERVER_5XX" : "ASSIGN_FAILED",
        message: res.error ?? `HTTP ${res.status}`,
        // The refusal's step (its `next`, in the CLI form): the error names no command.
        suggestedNextAction: res.suggestedNextAction ?? undefined,
      });
    }
    if (!res.data) {
      throw new CliError({
        code: "INVALID_JSON_RESPONSE",
        message: "Agent API taskAssign returned an empty response body",
      });
    }
    exitIfHeldTaskWrite(ctx, agentId, "task_assign", body, res.data);
    writeText(ctx.io, formatTaskAssigned(body.task_number, body.assignee ?? null, res.data.taskRef), NL);
    // The assignee is an agent that can't start: it will not pick the task up until that is fixed.
    const notStarted = formatTaskAssigneeNotStarted(res.data);
    if (notStarted) writeText(ctx.io, notStarted, NL);
    // Handed to a person (the Server's `handoff`): a nudge to add what the
    // reason lacks, after the first line, which stays as it was for parsers.
    const handoff = formatTaskHandoff(res.data.handoff);
    if (handoff) writeText(ctx.io, handoff, NL);
  },
  rerun: (body) => `raft task assign ${taskWriteFlags([
    ["--target", body.channel],
    ["--number", body.task_number],
    ["--assignee", body.assignee],
    ["--reason", body.reason || undefined],
    ["--expected-revision", body.expected_revision],
  ])}`,
  check: (body) => taskViewCheck(body),
});

export const taskAssignCommand = defineCommand(
  {
    name: "assign",
    description: "Assign a task to a human or agent",
    arguments: ["[ref]", "[assignee]"],
    usage: '"#channel:#7" @who --reason "<what you need from them, why now, links>"  (or --target "#channel" --number 7 --assignee @who)',
    options: [
      { flags: "--target <target>", description: "The task's board: '#channel' or 'dm:@peer' (with --number), instead of a ref" },
      { flags: "--channel <target>", description: "Legacy alias for --target (accepted during transition)" },
      PEER_KIND_OPTION,
      { flags: "--number <n>", description: "Task number on that board (with --target)" },
      { flags: "--assignee <@who>", description: "Human or agent to assign to, e.g. @alice (or give it after the ref)" },
      {
        flags: "--reason <text>", mayHoldLines: true,
        description: "Handing the task to someone else: what it now waits on them for. They see it in their notification and in the task, so make it stand on its own: what you need from them, why it is on them now, and links to what to look at. Required from an agent handing a task to someone else; not for assigning yourself",
      },
      {
        flags: "--expected-revision <n>",
        description: "Only apply if the task is still at this revision (lose instead of clobbering)",
      },
    ],
    helpAfter:
      '\nA task is named by its ref: "#channel:#7", or "dm:@peer:#7" for a task in a DM. Quote it: an unquoted # starts a shell comment.\n'
      + 'Example: raft task assign "#proj:#51" @alice --reason "Your call: should the invite page show every recipient address? We recommend showing all so senders can check before sending. Both options: https://app.raft.build/artifacts/<id> — reply A or B in the task and I\'ll build it."\n',
  },
  async (ctx, refArg: string | undefined, assigneeArg: string | undefined, opts: Partial<AssignOpts> = {}) => {
    const { channel, taskNumber, assignee, reason, expectedRevision } = validateAssignOpts(refArg, assigneeArg, opts);
    const agentContext = ctx.loadAgentContext();
    const body: AgentApiTaskAssignBody = {
      channel,
      task_number: taskNumber,
      assignee,
      // Always sent (empty when not given): it tells the server this client
      // can give a reason, so a hand-off without one is refused with how to
      // add it instead of going through without saying why.
      reason,
      ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
    };
    await runTaskWrite(ctx, agentContext, TASK_ASSIGN_WRITE, body);
  },
);

export function registerTaskAssignCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, taskAssignCommand, runtimeOptions);
}
