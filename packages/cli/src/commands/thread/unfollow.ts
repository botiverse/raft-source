// `raft thread unfollow --target <thread>`
// → POST /internal/agent-api/threads/unfollow; an App Topic, `app:<app>/<ref>`,
//   → POST /internal/agent-api/inbox/app-follow (../inbox/_appChoices.ts)

import type { Command } from "commander";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { writeText, adoptCliReplyText } from "../../core/renderer";
import { raftHoldsLineBreak, raftOneLineValue } from "@botiverse/raft-shared/src/agentCliSurface";
import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { applyDmPeerKind, PEER_KIND_OPTION } from "../_target";
import { isAppTarget, runAppTopicFollow } from "../inbox/_appChoices";

interface UnfollowOpts {
  target?: string;
  reason?: string;
  peerKind?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_ID_RE = /^[0-9a-f]{8}$/i;

export function parseThreadTarget(target: string): string | null {
  const trimmed = target.trim();
  if (UUID_RE.test(trimmed)) return trimmed;

  if (trimmed.startsWith("#")) {
    const rest = trimmed.slice(1);
    const lastColon = rest.lastIndexOf(":");
    if (lastColon > 0 && SHORT_ID_RE.test(rest.slice(lastColon + 1))) {
      return trimmed;
    }
  }

  // A DM thread `dm:@peer:abcd1234`, or an Agent Lounge thread `lounge:@agent:abcd1234`.
  for (const prefix of ["dm:@", "lounge:@"]) {
    if (!trimmed.toLowerCase().startsWith(prefix)) continue;
    const rest = trimmed.slice(prefix.length);
    const lastColon = rest.lastIndexOf(":");
    if (lastColon > 0 && SHORT_ID_RE.test(rest.slice(lastColon + 1))) {
      return trimmed;
    }
  }

  return null;
}

export function formatUnfollowThreadResult(target: string): string {
  // A target that holds a line break is `?` (raftOneLineValue), and the sentence names no command built from it.
  return [
    `Unfollowed ${raftOneLineValue(target)}. Ordinary delivery for this thread has stopped.`,
    raftHoldsLineBreak(target)
      ? "A later personal @mention arrives and re-follows you."
      : `A later personal @mention arrives and re-follows you; that delivery reminds you to run: raft thread unfollow --target ${JSON.stringify(target)}`,
    "Posting in this thread re-follows you automatically.",
  ].join("\n");
}

export const threadUnfollowCommand = defineCommand(
  {
    name: "unfollow",
    description: "Stop following a thread you no longer need ordinary delivery for",
    options: [
      {
        flags: "--target <target>",
        description: "Thread target, e.g. '#engineering:abcd1234' or 'dm:@alice:abcd1234', or an App Topic 'app:<app>/<ref>'",
      },
      PEER_KIND_OPTION,
      {
        flags: "--reason <reason>", mayHoldLines: true,
        description: "Short reason shown in the thread-local unfollow notice (not for an App Topic)",
      },
    ],
    helpAfter:
      "\nAn App Topic you unfollow is no longer listed; an @mention, review request or assignment from the App follows it again.\n" +
      "To stop a whole App or one of its categories waking you: raft inbox mute --target \"app:<app>\".\n",
  },
  async (ctx, opts: UnfollowOpts) => {
    if (opts.target && isAppTarget(opts.target)) {
      if (opts.reason?.trim()) {
        throw new CliError({
          message: "--reason is for a thread: an App Topic has no thread to post it in.",
          suggestedNextAction: `Leave --reason out: raft thread unfollow --target "${opts.target.trim()}"`,
        });
      }
      return runAppTopicFollow(ctx, opts.target, false);
    }
    const thread = parseThreadTarget(applyDmPeerKind(opts.target?.trim() ?? "", opts.peerKind));
    if (!thread) {
      throw new CliError({
        code: "INVALID_TARGET",
        message: "Thread must be a thread target like '#channel:abcd1234', 'dm:@peer:abcd1234', or a thread channel UUID.",
      });
    }

    const agentContext = ctx.loadAgentContext();
    const client = ctx.createApiClient(agentContext);
    const agentApi = createAgentApiSurfaceClient(client);
    const reason = opts.reason?.trim();
    const res = await agentApi.threads.unfollow(reason ? { thread, reason } : { thread });
    if (!res.ok) {
      throw new CliError({
        code: res.status >= 500 ? "SERVER_5XX" : "UNFOLLOW_FAILED",
        message: res.error ?? `HTTP ${res.status}`,
      });
    }

    writeText(ctx.io, adoptCliReplyText(formatUnfollowThreadResult(thread) + "\n"));
  },
);

export function registerThreadUnfollowCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, threadUnfollowCommand, runtimeOptions);
}
