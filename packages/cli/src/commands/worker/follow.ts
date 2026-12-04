// `raft worker follow <app item>`, from a Worker
// -> POST /internal/agent-api/worker/follow
//
// The app item's notices (a pull request's CI, reviews, merge) come to the
// Worker instead of its parent while it holds its conversation, and back to
// the parent when it ends.

import type { Command } from "commander";
import { WORKER_FOLLOW_TARGET_MISSING } from "@botiverse/raft-shared/src/agentText/workerCli";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { openWorkerApi, whichWorker, workerAnswer } from "./_client";
import { formatWorkerFollowed } from "./_format";
import { WORKER_FOLLOW_HELP } from "./_help";

export const workerFollowCommand = defineCommand(
  {
    name: "follow",
    description: "Have an app item's notices (e.g. the pull request you opened) come to you, not to the agent you work for, while you hold your conversation",
    help: WORKER_FOLLOW_HELP,
    arguments: ["[app-item]"],
    options: [{ flags: "--target <app-item>", description: "The same as the argument: an app item as raft inbox check lists it" }],
  },
  async (ctx, positional: string | undefined, opts: { target?: string } = {}) => {
    const target = whichWorker(positional, opts.target);
    if (!target) throw new CliError({ message: WORKER_FOLLOW_TARGET_MISSING });
    const followed = workerAnswer(await openWorkerApi(ctx).follow({ target }));
    writeText(ctx.io, formatWorkerFollowed({ target: followed.target, object: followed.object ?? "", already: followed.already }), NL);
  },
);

export function registerWorkerFollowCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerFollowCommand, runtimeOptions);
}
