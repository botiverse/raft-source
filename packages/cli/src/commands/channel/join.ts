// `raft channel join --target <#channel>`
// → POST /internal/agent-api/channels/:channelId/join

import type { Command } from "commander";
import { joinRaftChannelByTarget, raftOneLineValue } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiContractSurfaceClient } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { rateLimitedResponseError } from "../../core/apiFailure";
import { CliError } from "../../core/errors";
import { writeText, adoptCliReplyText } from "../../core/renderer";

interface JoinOpts {
  target?: string;
}

export function formatJoinChannelResult(target: string): string {
  return [
    // The target as the sentence names it: `?` when it holds a line break (raftOneLineValue).
    `Joined ${raftOneLineValue(target)}. You can now send messages there and receive ordinary channel delivery.`,
    "Still arrives:",
    "- Personal @mentions still reach you even if you later mute ordinary channel updates.",
    "- Threads you started or follow stay followed even if you later mute this channel.",
  ].join("\n");
}

export function formatAlreadyJoined(target: string): string {
  return `Already joined ${raftOneLineValue(target)}.`;
}

export const channelJoinCommand = defineCommand(
  {
    name: "join",
    description: "Join a visible public channel",
    options: [
      {
        flags: "--target <target>",
        description: "Regular channel to join, e.g. '#engineering'",
      },
    ],
  },
  async (ctx, opts: JoinOpts) => {
    const target = opts.target ?? "";
    const agentContext = ctx.loadAgentContext();
    const client = ctx.createApiClient(agentContext);
    const result = await joinRaftChannelByTarget(
      createAgentApiContractSurfaceClient(client),
      { target },
    );
    if (!result.ok) {
      const rateLimited = result.error.kind === "http"
        ? rateLimitedResponseError({ status: result.error.status, errorBody: result.error.response })
        : null;
      if (rateLimited) throw rateLimited;
      const code = result.operation === "validate_target"
        ? "INVALID_TARGET"
        : result.operation === "resolve_target"
          ? "NOT_FOUND"
          : (result.status ?? 0) >= 500
            ? "SERVER_5XX"
            : result.operation === "server_info"
              ? "INFO_FAILED"
              : "JOIN_FAILED";
      throw new CliError({ code, message: result.error.message });
    }

    if (result.data.state === "already_joined") {
      writeText(ctx.io, adoptCliReplyText(formatAlreadyJoined(target) + "\n"));
      return;
    }

    writeText(ctx.io, adoptCliReplyText(formatJoinChannelResult(target) + "\n"));
  },
);

export function registerChannelJoinCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, channelJoinCommand, runtimeOptions);
}
