// `raft channel mute --target <#channel>` / `raft channel unmute --target <#channel>`
// → POST /internal/agent-api/channels/:channelId/mute|unmute

import type { Command } from "commander";
import { formatChannelMuteResult } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { writeText, adoptCliReplyText } from "../../core/renderer";
import { parseRegularChannelTarget } from "./leave";

export { formatChannelMuteResult };

type ChannelMuteAction = "mute" | "unmute";

interface ChannelMuteOpts {
  target?: string;
}

function makeChannelMuteCommand(action: ChannelMuteAction) {
  return defineCommand(
    {
      name: action,
      description: action === "mute"
        ? "Mute ordinary Activity delivery for a public, private, or joint channel"
        : "Unmute ordinary Activity delivery for a public, private, or joint channel",
      arguments: ["[target]"],
      options: [
        {
          flags: "--target <target>",
          description: `Channel to ${action}, e.g. '#engineering'`,
        },
      ],
    },
    async (ctx, targetArg: string | undefined, opts: ChannelMuteOpts = {}) => {
      const positionalTarget = targetArg?.trim();
      const flagTarget = opts.target?.trim();
      if (positionalTarget && flagTarget && positionalTarget !== flagTarget) {
        throw new CliError({
          code: "INVALID_ARG",
          message: "Positional target and --target must refer to the same channel when both are provided",
        });
      }
      const target = flagTarget || positionalTarget || "";
      const channelName = parseRegularChannelTarget(target);
      if (!channelName) {
        throw new CliError({
          code: "INVALID_TARGET",
          message: "Target must be a channel in the form '#channel-name'. DMs and thread targets are not supported.",
        });
      }

      const agentContext = ctx.loadAgentContext();
      const client = ctx.createApiClient(agentContext);
      const agentApi = createAgentApiSurfaceClient(client);
      const infoRes = await agentApi.server.info();
      if (!infoRes.ok) {
        throw new CliError({
          code: infoRes.status >= 500 ? "SERVER_5XX" : "INFO_FAILED",
          message: infoRes.error ?? `HTTP ${infoRes.status}`,
        });
      }

      const channel = (infoRes.data?.channels ?? []).find((candidate) => candidate.name === channelName);
      if (!channel) {
        throw new CliError({
          code: "NOT_FOUND",
          message: `Channel not found: ${target}`,
        });
      }

      const res = action === "mute"
        ? await agentApi.channels.mute({ channelId: channel.id })
        : await agentApi.channels.unmute({ channelId: channel.id });
      if (!res.ok) {
        throw new CliError({
          code: res.status >= 500 ? "SERVER_5XX" : action === "mute" ? "MUTE_FAILED" : "UNMUTE_FAILED",
          message: res.error ?? `HTTP ${res.status}`,
          suggestedNextAction: res.suggestedNextAction ?? undefined,
        });
      }

      writeText(ctx.io, adoptCliReplyText(formatChannelMuteResult(target, res.data ?? {}) + "\n"));
    },
  );
}

export const channelMuteCommand = makeChannelMuteCommand("mute");
export const channelUnmuteCommand = makeChannelMuteCommand("unmute");

export function registerChannelMuteCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, channelMuteCommand, runtimeOptions);
}

export function registerChannelUnmuteCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, channelUnmuteCommand, runtimeOptions);
}
