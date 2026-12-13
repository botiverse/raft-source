// `raft channel update --target <#channel> [--name <name>] [--description <text>] [--public|--private]
//   [--announcement <artifact> | --no-announcement]`
// -> PATCH /internal/agent-api/channels/:channelId

import type { Command } from "commander";
import {
  CHANNEL_ANNOUNCEMENT_REF_INVALID,
  channelAnnouncementArtifactId,
  formatAgentChannelUpdated,
  parseDmAnnouncementTarget,
} from "@botiverse/raft-shared/src/agentCliSurface";

import { raftOneLineValue } from "@botiverse/raft-shared/src/agentCliSurface";
import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { writeText, adoptCliReplyText } from "../../core/renderer";
import { parseRegularChannelTarget, refuseLoungeChannelTarget } from "./leave";

interface UpdateChannelOpts {
  target?: string;
  name?: string;
  description?: string;
  public?: boolean;
  private?: boolean;
  /** `--announcement <artifact>`: a string; `--no-announcement`: false. */
  announcement?: string | false;
}

interface UpdatedChannel {
  id: string;
  name: string;
  type?: string;
}

/** Said when --announcement names a thread or task, which have none. */
export const CHANNEL_ANNOUNCEMENT_TARGET_INVALID = "Only a channel ('#channel-name') or a DM ('dm:@peer') has an announcement; a thread or a task has none.";

function normalizeChannelName(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^#/, "");
}

export function formatUpdateChannelResult(channel: UpdatedChannel): string {
  const visibility = channel.type === "private" ? "private" : "public";
  // The channel's name is the Server's stored value: one that holds a line break is `?` (raftOneLineValue).
  return `Updated ${raftOneLineValue(`#${channel.name}`)} (${visibility}).`;
}

export const channelUpdateCommand = defineCommand(
  {
    name: "update",
    description: "Edit a public, private, or joint channel (as a channel admin there or with the admin role on this server; a joint channel only from its host server: its name and description change for every connected server; its visibility cannot change; in a DM: either participant, pinned content only)",
    options: [
      {
        flags: "--target <target>",
        description: "Channel to edit, e.g. '#engineering', or for --announcement / --no-announcement a DM, e.g. 'dm:@peer'",
      },
      {
        flags: "--name <name>",
        description: "New channel name, with or without a leading '#'",
      },
      {
        flags: "--description <description>", mayHoldLines: true,
        description: "New channel description",
      },
      {
        flags: "--public",
        description: "Make the channel public (needs the admin role on this server, not only channel admin; you must be a member; not on #all or a joint channel)",
      },
      {
        flags: "--private",
        description: "Make the channel private (needs the admin role on this server, not only channel admin; you must be a member; not on #all or a joint channel)",
      },
      {
        flags: "--announcement <artifact>",
        description: "Make an Artifact homed in this channel or DM (its id pt_… or link) its announcement, replacing any other: for standing rules and link round-ups (in a channel, a channel admin or server owner/admin only, on the host server for a joint channel; in a DM, either participant)",
      },
      {
        flags: "--no-announcement",
        description: "Remove the channel's or DM's announcement (the Artifact itself stays)",
      },
    ],
  },
  async (ctx, opts: UpdateChannelOpts) => {
    const target = opts.target ?? "";
    refuseLoungeChannelTarget(target);
    const channelName = parseRegularChannelTarget(target);
    const dmTarget = channelName ? null : parseDmAnnouncementTarget(target);
    if (!channelName && !dmTarget) {
      if (opts.announcement !== undefined) {
        throw new CliError({
          code: "INVALID_TARGET",
          message: CHANNEL_ANNOUNCEMENT_TARGET_INVALID,
          suggestedNextAction: "Post it as a message in that conversation instead, or pass the channel ('#channel-name') or DM ('dm:@peer') it belongs to.",
        });
      }
      throw new CliError({
        code: "INVALID_TARGET",
        message: "Target must be a channel in the form '#channel-name' (or 'dm:@peer' with --announcement / --no-announcement). Thread targets are not supported.",
      });
    }
    if (opts.public && opts.private) {
      throw new CliError({
        code: "INVALID_ARG",
        message: "Use either --public or --private, not both.",
      });
    }
    if (dmTarget && (opts.name !== undefined || opts.description !== undefined || opts.public || opts.private)) {
      const setCmd = `raft channel update --target "${dmTarget}" --announcement <artifactId>`;
      throw new CliError({
        code: "INVALID_ARG",
        message: "A DM has no name, description or visibility to change; only its pinned content can be set or removed.",
        suggestedNextAction: `Use --announcement <artifactId> or --no-announcement alone: ${setCmd}`,
      });
    }

    const listTarget = dmTarget ?? `#${channelName}`;
    const body: { name?: string; description?: string; visibility?: "public" | "private"; announcement?: string | null } = {};
    if (opts.name !== undefined) body.name = normalizeChannelName(opts.name);
    if (opts.description !== undefined) body.description = opts.description;
    if (opts.public) body.visibility = "public";
    if (opts.private) body.visibility = "private";
    if (opts.announcement === false) body.announcement = null;
    else if (opts.announcement !== undefined) {
      const artifactId = channelAnnouncementArtifactId(opts.announcement);
      if (!artifactId) {
        throw new CliError({
          code: "INVALID_ARG",
          message: CHANNEL_ANNOUNCEMENT_REF_INVALID,
          suggestedNextAction: `Find its id with: raft artifact list --target "${listTarget}"`,
        });
      }
      body.announcement = artifactId;
    }
    if (body.name === undefined && body.description === undefined && body.visibility === undefined && body.announcement === undefined) {
      throw new CliError({
        code: "INVALID_ARG",
        message: dmTarget
          ? `Pass --announcement <artifactId> or --no-announcement to change ${dmTarget}'s pinned content.`
          : "Provide at least one of --name, --description, --public, --private, --announcement, or --no-announcement.",
        ...(dmTarget ? { suggestedNextAction: `raft channel update --target "${dmTarget}" --announcement <artifactId>` } : {}),
      });
    }

    const agentContext = ctx.loadAgentContext();
    const client = ctx.createApiClient(agentContext);
    if (dmTarget) {
      const updateRes = await createAgentApiSurfaceClient(client).channels.update({ channelId: dmTarget as never }, body);
      if (!updateRes.ok || !updateRes.data) {
        throw new CliError({
          code: updateRes.status >= 500 ? "SERVER_5XX" : "UPDATE_FAILED",
          message: updateRes.error ?? `HTTP ${updateRes.status}`,
          ...(updateRes.suggestedNextAction ? { suggestedNextAction: updateRes.suggestedNextAction } : {}),
        });
      }
      writeText(ctx.io, adoptCliReplyText(formatAgentChannelUpdated({ ...updateRes.data, target: dmTarget }, { channelAnnouncementChanged: true }) + "\n"));
      return;
    }

    const infoRes = await createAgentApiSurfaceClient(client).server.info();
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

    const updateRes = await createAgentApiSurfaceClient(client).channels.update({ channelId: channel.id as never }, body);
    if (!updateRes.ok || !updateRes.data) {
      throw new CliError({
        code: updateRes.status >= 500 ? "SERVER_5XX" : "UPDATE_FAILED",
        message: updateRes.error ?? `HTTP ${updateRes.status}`,
        ...(updateRes.suggestedNextAction ? { suggestedNextAction: updateRes.suggestedNextAction } : {}),
      });
    }

    writeText(ctx.io, adoptCliReplyText(formatAgentChannelUpdated(updateRes.data, { channelAnnouncementChanged: body.announcement !== undefined }) + "\n"));
  },
);

export function registerChannelUpdateCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, channelUpdateCommand, runtimeOptions);
}
