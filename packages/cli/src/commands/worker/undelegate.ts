// `raft worker undelegate <worker> <conversation...>` (#22)
// -> POST /internal/agent-api/worker/undelegate
// Each conversation comes back as a stop brings it back (what it had not handled comes next); the Worker
// keeps the rest and runs on, holding none if that was its last.

import type { Command } from "commander";
import { workerDelegateDaemonTooOldRefusal, workerDelegateTargetsMissing } from "@botiverse/raft-shared/src/agentText/workerCli";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { daemonLacksWorkerVerb, openWorkerApi, workerAnswer } from "./_client";
import { formatWorkerUndelegateAnswer } from "./_format";
import { WORKER_UNDELEGATE_DESCRIPTION, WORKER_UNDELEGATE_HELP } from "./_help";

export const workerUndelegateCommand = defineCommand(
  {
    name: "undelegate",
    description: WORKER_UNDELEGATE_DESCRIPTION,
    help: WORKER_UNDELEGATE_HELP,
    arguments: ["[worker]", "[conversations...]"],
  },
  async (ctx, worker: string | undefined, given: string[] | undefined) => {
    const name = worker?.trim();
    const targets = (given ?? []).map((each) => each.trim()).filter(Boolean);
    if (!name || targets.length === 0) throw new CliError({ message: workerDelegateTargetsMissing("undelegate") });
    const res = await openWorkerApi(ctx).undelegate({ worker: name, targets });
    if (daemonLacksWorkerVerb(res, "undelegate")) throw new CliError({ message: workerDelegateDaemonTooOldRefusal("undelegate", name) });
    const answer = workerAnswer(res);
    const text = formatWorkerUndelegateAnswer(answer.worker, answer.results, answer.objects, answer.postOnly);
    // Nothing came back (none held, or each refused): an error; a single refusal is the daemon's lines as they are.
    if (!answer.results.some((result) => result.outcome === "undelegated")) {
      const only = answer.results.length === 1 ? answer.results[0]! : null;
      throw new CliError({ message: only?.outcome === "refused" && only.error?.trim() ? only.error.trim() : text });
    }
    writeText(ctx.io, text, NL);
  },
);

export function registerWorkerUndelegateCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerUndelegateCommand, runtimeOptions);
}
