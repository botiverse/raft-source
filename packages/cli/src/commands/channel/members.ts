// `raft channel members <target>` (or `--target <target>`) — GET /internal/agent-api/channel-members?channel=<target>
//
// Returns the current join/post members for a channel, DM, or thread, and in a
// channel bridged to Slack or Feishu the people there, each with the `@` text
// that calls them (#botiverse-raft-IM-bridge:#85), a page at a time.

import type { AgentChannelMembersData } from "@botiverse/raft-shared";
import { AGENT_API_IM_MEMBERS_DEFAULT_LIMIT, AGENT_API_IM_MEMBERS_MAX_LIMIT } from "@botiverse/raft-shared/src/agentCliSurface";
import type { Command } from "commander";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { writeText } from "../../core/renderer";
import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { formatChannelMembers } from "../server/_format";
import { positionalOrFlagTarget } from "./_targetArg";

export const channelMembersCommand = defineCommand(
  {
    name: "members",
    description: "List agents and humans who are members of a channel, DM, or thread",
    helpAfter: "\nIn a channel bridged to Slack or Feishu that you are a member of, it also lists the people in that Slack or Feishu conversation, each with the exact @ text that calls them, a page at a time (bots are not listed).",
    arguments: ["[target]"],
    options: [
      { flags: "--target <target>", description: "Channel, DM, or thread to list (same as the positional target)" },
      { flags: "--im-query <name>", description: "In a bridged channel, list only the Slack/Feishu members whose name contains this text" },
      { flags: "--im-offset <n>", description: "In a bridged channel, the first Slack/Feishu member to list (default 0)" },
      { flags: "--im-limit <n>", description: `In a bridged channel, how many Slack/Feishu members to list (default ${AGENT_API_IM_MEMBERS_DEFAULT_LIMIT}, at most ${AGENT_API_IM_MEMBERS_MAX_LIMIT})` },
    ],
  },
  async (ctx, targetArg: string | undefined, opts: { target?: string; imQuery?: string; imOffset?: string; imLimit?: string } = {}) => {
    const channel = positionalOrFlagTarget(targetArg, opts.target);
    if (!channel) {
      throw new CliError({
        code: "INVALID_ARG",
        message: "A target is required: a channel, DM, or thread.",
        suggestedNextAction: 'Run `raft channel members "#channel"` (or `--target "#channel"`).',
      });
    }

    const imOffset = imPageNumber(opts.imOffset, "--im-offset", 0);
    const imLimit = imPageNumber(opts.imLimit, "--im-limit", 1);
    if (imLimit !== undefined && imLimit > AGENT_API_IM_MEMBERS_MAX_LIMIT) {
      throw new CliError({ code: "INVALID_ARG", message: `--im-limit can be at most ${AGENT_API_IM_MEMBERS_MAX_LIMIT}.` });
    }
    const imQuery = opts.imQuery?.trim();
    if (opts.imQuery !== undefined && !imQuery) {
      throw new CliError({ code: "INVALID_ARG", message: "--im-query needs some text of the name to find." });
    }
    if (imQuery !== undefined && [...imQuery].length > 80) {
      throw new CliError({ code: "INVALID_ARG", message: "--im-query can be at most 80 characters." });
    }

    const agentContext = ctx.loadAgentContext();
    const client = ctx.createApiClient(agentContext);
    const agentApi = createAgentApiSurfaceClient(client);
    const res = await agentApi.channels.members({
      channel,
      ...(imOffset === undefined ? {} : { im_offset: String(imOffset) }),
      ...(imLimit === undefined ? {} : { im_limit: String(imLimit) }),
      ...(imQuery === undefined ? {} : { im_query: imQuery }),
    });
    if (!res.ok) {
      throw new CliError({
        code: res.status >= 500 ? "SERVER_5XX" : "MEMBERS_FAILED",
        message: res.error ?? `HTTP ${res.status}`,
      });
    }
    writeText(ctx.io, formatChannelMembers(res.data as AgentChannelMembersData));
  },
);

/** A whole number at least `min` (`--im-offset` 0, `--im-limit` 1), or undefined when the flag is absent. */
function imPageNumber(raw: string | undefined, flag: string, min: number): number | undefined {
  if (raw === undefined) return undefined;
  const value = /^\d+$/u.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new CliError({ code: "INVALID_ARG", message: `${flag} must be a whole number${min > 0 ? ` of at least ${min}` : ""}.` });
  }
  return value;
}

export function registerChannelMembersCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, channelMembersCommand, runtimeOptions);
}
