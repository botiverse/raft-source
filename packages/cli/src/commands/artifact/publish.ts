// `raft artifact push <dir> [--target <conversation>] [--note …] [--delete <path>…]`
// → POST /internal/agent-api/artifacts/push (+ PUT …/uploads/:sha256 for bytes the Server lacks)
//
// A pulled directory pushes a new version on its recorded base, sending only
// the files that changed. A directory without `.raft-artifact.json` creates a
// new artifact, homed in --target. Files missing locally are not deleted unless
// named with --delete. A new artifact none of whose files is a page (HTML or
// Markdown) is held once before anything is sent, with the attachment to send
// instead; the same command again within 10 minutes goes through (#345: the
// shared push op holds it, the agent ledger keeps the hold). Once the Server
// has taken the push, the base moves to the new version whatever happens
// next: the directory is then brought in line with it
// (others' merged files fetched or removed, deleted files removed), and a file
// that can't be fetched is reported with how to refresh, never as a failed
// push.
//
// `--announcement` (channel announcements, channel_announcement_v0): a new
// artifact pushed into a channel also becomes that channel's announcement, by
// `raft channel update`'s route right after the push. Before pushing, the
// channel's entry in the server inventory says whether announcements are on
// (it carries `announcement`) and whether this agent may set one
// (editChannelMetadata), so a refused set never leaves an artifact behind for
// nothing; a set the Server still refuses after the push says so, with the
// command that sets it later.
//
// In the continuation pilot (continuations_pilot_v0, Claude), the Server's
// hold (409 UNSEEN_CHANGES with every comment shown, or SETTLED) and the
// no-page hold ask instead of asking for the same command again, and "push as
// is" first checks the directory is still the change set it asked about
// (_pushContinuation.ts).

import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import type { Command } from "commander";
import {
  AGENT_API_ARTIFACT_MAX_BINARY_FILE_BYTES,
  AGENT_API_ARTIFACT_MAX_TEXT_FILE_BYTES,
  artifactFileType,
  artifactPageManualHint,
  formatArtifactError,
  parseDmAnnouncementTarget,
  raftTextHoldsBreak,
} from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { commandLineOf, shellWordOrSame } from "../../core/commandLine";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { joinOutside, outside, outsideOneLine, outsidePath } from "../../core/outsideText";
import { writeText } from "../../core/renderer";
import { fileTarget, readDirState, scanDir, sha256Of } from "./_dir";
import { formatArtifactNothingToPublish } from "./_format";
import { PUBLISH_RATE_LIMITED_LEFT_BEHIND, runArtifactPush, type ArtifactPushArgs } from "./_pushContinuation";
import { splitArgs } from "./_shared";
import { shellQuoteArg } from "../message/_card";
import { parseRegularChannelTarget } from "../channel/leave";
import { CHANNEL_ANNOUNCEMENT_TARGET_INVALID } from "../channel/update";

interface PublishOpts {
  dir?: string;
  target?: string;
  title?: string;
  description?: string;
  entry?: string;
  note?: string;
  label?: string;
  delete?: string[];
  includeHidden?: boolean;
  announcement?: boolean;
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

export const artifactPublishCommand = defineCommand(
  {
    name: "push",
    description: "Push a directory as a new version of the artifact pulled into it (only changed files are sent), or as a new artifact homed in --target",
    arguments: ["[dir]"],
    options: [
      { flags: "--dir <dir>", description: "The directory, if not given as the first argument" },
      { flags: "--target <target>", description: "A new artifact's home: the conversation whose members can see it ('#channel', 'dm:@peer')" },
      { flags: "--title <title>", description: "Title (required for a new artifact unless its entry page has a <title>; for a pulled one with no file changed, renames it without a new version)" },
      { flags: "--description <text>", mayHoldLines: true, description: "What the artifact is (up to 1000 characters)" },
      { flags: "--entry <file>", description: "The file it opens at (default: the base's; for a new one index.html, else the only file, else its only HTML page (with none, its only Markdown file))" },
      { flags: "--note <text>", mayHoldLines: true, description: "What changed in this version (up to 500 characters)" },
      { flags: "--label <text>", description: "A short name for this version (up to 60 characters)" },
      { flags: "--delete <path>", description: "Remove this file from the artifact and the directory (repeat for each file); files missing locally are kept otherwise", parse: collect },
      { flags: "--include-hidden", description: "Also push new hidden files (.name); they are left out by default" },
      { flags: "--announcement", description: "Also make the new artifact the announcement of the --target channel or DM, replacing any other (in a channel, a channel admin or server owner/admin only, on the host server for a joint channel; in a DM, either participant)" },
    ],
    helpAfter: "\nAn HTML page can ask Raft to open its comment box with an answer filled in (decision buttons), copy text and open links; what it can call and what the sandbox blocks:\n"
      + `  ${artifactPageManualHint()}\n`,
  },
  async (ctx, ...args: unknown[]) => {
    const { positionals, opts } = splitArgs<PublishOpts>(args, 1);
    const command = args[2] as { args?: unknown[] } | undefined;
    if (Array.isArray(command?.args) && command.args.length > 1) {
      throw new CliError({ code: "INVALID_ARG", message: `push takes one directory; got ${command.args.length} arguments`, suggestedNextAction: "To delete several files, repeat --delete: --delete a.html --delete b.html" });
    }
    if (positionals[0] !== undefined && opts.dir !== undefined && positionals[0] !== opts.dir) {
      throw new CliError({ code: "INVALID_ARG", message: "pass the directory either as the first argument or with --dir, not both" });
    }
    const dir = positionals[0] ?? opts.dir;
    if (!dir) {
      throw new CliError({ code: "INVALID_ARG", message: "which directory? Pass the directory to push", suggestedNextAction: "To work on an existing artifact, pull it first: raft artifact pull <artifact>" });
    }
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new CliError({ code: "INVALID_ARG", message: `${dir} is not a directory` });
    }
    const state = readDirState(dir);
    if (state && opts.target !== undefined) {
      throw new CliError({
        code: "ARTIFACT_DIR_CONFLICT",
        // The id is what the directory's state file says: someone else may have written that file.
        message: outside`${dir} holds ${outsideOneLine(state.artifact)} (pulled at v${state.version}); --target is only for a new artifact.`,
        suggestedNextAction: outside`To push a new version of ${outsideOneLine(state.artifact)}, drop it. To make a new artifact from these files, copy them (without .raft-artifact.json) into a new directory and push that with --target.`,
      });
    }
    if (!state && !opts.target) {
      const e = formatArtifactError("TARGET_REQUIRED", { dir, publishing: true }, "cli");
      throw new CliError({ code: "TARGET_REQUIRED", message: e.message, suggestedNextAction: e.nextAction });
    }
    if (opts.announcement && state) {
      throw new CliError({
        code: "INVALID_ARG",
        message: outside`--announcement is only for a new artifact pushed into a channel or DM with --target; ${dir} holds ${outsideOneLine(state.artifact)}.`,
        suggestedNextAction: outside`Push without it, then make it the announcement: raft channel update --target "<#channel or dm:@peer>" --announcement ${outsideOneLine(state.artifact)}`,
      });
    }
    const channelAnnouncementChannelName = opts.announcement ? parseRegularChannelTarget(opts.target ?? "") : null;
    const channelAnnouncementDmTarget = opts.announcement && !channelAnnouncementChannelName ? parseDmAnnouncementTarget(opts.target ?? "") : null;
    if (opts.announcement && !channelAnnouncementChannelName && !channelAnnouncementDmTarget) {
      throw new CliError({ code: "INVALID_TARGET", message: CHANNEL_ANNOUNCEMENT_TARGET_INVALID, suggestedNextAction: "Push it without --announcement, or push it into a channel ('#channel-name') or DM ('dm:@peer')." });
    }

    const scan = scanDir(dir, state ? Object.keys(state.files) : [], opts.includeHidden === true);
    const local = scan.files;
    if (!state && local.size === 0) {
      throw new CliError({ code: "INVALID_ARG", message: scan.skipped.length > 0
        // The names are the file system's: a line break in one starts no line of the error.
        ? outside`No files in ${dir} to push (left out: ${joinOutside(scan.skipped.map((name) => outside`${outsidePath(name)}`), ", ")}).`
        : `No files in ${dir} to push.` });
    }
    const deletes = opts.delete ?? [];
    const changed = state ? [...local].filter(([path, f]) => state.files[path] !== f.sha256).map(([path]) => path) : [...local.keys()];
    const notDeleted = state ? Object.keys(state.files).filter((path) => !local.has(path) && !deletes.includes(path)).sort() : [];
    const settings = [opts.title, opts.description, opts.entry, opts.note, opts.label].some((v) => v !== undefined);
    if (state && changed.length === 0 && deletes.length === 0 && !settings) {
      writeText(ctx.io, formatArtifactNothingToPublish({ dir, version: state.version, notDeleted }));
      return;
    }
    for (const path of changed) {
      const size = local.get(path)!.size;
      const limit = artifactFileType(path).text ? AGENT_API_ARTIFACT_MAX_TEXT_FILE_BYTES : AGENT_API_ARTIFACT_MAX_BINARY_FILE_BYTES;
      if (size > limit) {
        const e = formatArtifactError("FILE_TOO_LARGE", { dir, publishing: true, details: { path, size, limit } }, "cli");
        throw new CliError({ code: "FILE_TOO_LARGE", message: e.message, suggestedNextAction: e.nextAction });
      }
    }
    // The bytes sent are the bytes recorded: hash what is read now, not the earlier scan.
    const sent = changed.map((path) => ({ path, bytes: new Uint8Array(readFileSync(fileTarget(dir, path))) }));

    const agentContext = ctx.loadAgentContext();
    const client = ctx.createApiClient(agentContext);
    const channelAnnouncementTarget = channelAnnouncementChannelName ? await channelAnnouncementChannelFor(client, channelAnnouncementChannelName) : null;
    if (channelAnnouncementDmTarget) await channelAnnouncementDmPreflight(client, channelAnnouncementDmTarget);

    // Held in the continuation pilot (the Server's hold, or a new artifact with no page): a question (_pushContinuation.ts).
    const push: ArtifactPushArgs = {
      dir,
      absDir: resolve(dir),
      ...(state ? { artifact: state.artifact, base: state.version } : { target: opts.target }),
      ...(opts.title === undefined ? {} : { title: opts.title }),
      ...(opts.description === undefined ? {} : { description: opts.description }),
      ...(opts.entry === undefined ? {} : { entry: opts.entry }),
      ...(opts.note === undefined ? {} : { note: opts.note }),
      ...(opts.label === undefined ? {} : { label: opts.label }),
      delete: deletes,
      includeHidden: opts.includeHidden === true,
      files: sent.map(({ path, bytes }) => ({ path, sha256: sha256Of(bytes) })),
      ...(channelAnnouncementTarget ? { announcement: { channel: channelAnnouncementTarget } } : channelAnnouncementDmTarget ? { announcement: { dm: channelAnnouncementDmTarget } } : {}),
      rerun: pushRerunLine(dir, opts),
    };
    await runArtifactPush(ctx, agentContext, push, sent, { skipped: scan.skipped, links: scan.links, notDeleted, stateFiles: state?.files ?? {} }, commandLineOf(args), PUBLISH_RATE_LIMITED_LEFT_BEHIND);
  },
);

/** `raft artifact push` again, as given (the line an expired question gives). A description or note with a line break is not written back (shellWordOrSame); a title or label is one line. */
export function pushRerunLine(dir: string, opts: PublishOpts): string {
  const words = ["raft artifact push", shellQuoteArg(dir)];
  const flag = (name: string, value: string | undefined) => { if (value !== undefined) words.push(`${name} ${raftTextHoldsBreak(value) ? shellWordOrSame(value, name.replace(/^-+/, "")) : shellQuoteArg(value)}`); };
  flag("--target", opts.target);
  flag("--title", opts.title);
  flag("--description", opts.description);
  flag("--entry", opts.entry);
  flag("--note", opts.note);
  flag("--label", opts.label);
  for (const path of opts.delete ?? []) flag("--delete", path);
  if (opts.includeHidden) words.push("--include-hidden");
  if (opts.announcement) words.push("--announcement");
  return words.join(" ");
}

/**
 * The channel --announcement names, from the server inventory, once it is
 * known the agent may set its announcement there: announcements on (the
 * entry carries `announcement`) and editChannelMetadata. Refused before
 * anything is pushed otherwise.
 */
async function channelAnnouncementChannelFor(client: Parameters<typeof createAgentApiSurfaceClient>[0], name: string): Promise<{ id: string; name: string }> {
  const info = await createAgentApiSurfaceClient(client).server.info();
  if (!info.ok) {
    throw new CliError({ code: info.status >= 500 ? "SERVER_5XX" : "INFO_FAILED", message: info.error ?? `HTTP ${info.status}` });
  }
  const channel = (info.data?.channels ?? []).find((candidate) => candidate.name === name);
  if (!channel) {
    throw new CliError({ code: "NOT_FOUND", message: `Channel not found or not visible: #${name}. Nothing was pushed.`, suggestedNextAction: "See the channels you can use: raft server info --channels --query <name>" });
  }
  if (!("announcement" in channel)) {
    throw new CliError({
      code: "CHANNEL_ANNOUNCEMENT_DISABLED",
      message: "Channel announcements are not turned on for this server. Nothing was pushed.",
      suggestedNextAction: `Push it without --announcement and post a message in #${name} pointing to it.`,
    });
  }
  const capabilities = (channel as { channelCapabilities?: Record<string, boolean> | null }).channelCapabilities;
  if (capabilities?.editChannelMetadata !== true) {
    throw new CliError({
      code: "CHANNEL_ANNOUNCEMENT_FORBIDDEN",
      message: `Only a channel admin of #${name} or a server owner or admin can set its announcement. Nothing was pushed.`,
      suggestedNextAction: `Push it without --announcement and ask one of them to set it: raft channel update --target "#${name}" --announcement <artifact>`,
    });
  }
  return { id: channel.id, name: channel.name };
}

/**
 * Before pushing a new artifact into a DM with `--announcement`: when the
 * server inventory lists any channel and none carries `announcement`, the
 * server's announcement flag is off, so refuse before storing anything.
 */
async function channelAnnouncementDmPreflight(client: Parameters<typeof createAgentApiSurfaceClient>[0], dmTarget: string): Promise<void> {
  // Best effort: an unread inventory (a failure, or the read budget's 429) lets the push go on.
  const info = await createAgentApiSurfaceClient(client).server.info().catch((err: unknown) => {
    if (err instanceof CliError && err.code === "RATE_LIMITED") return null;
    throw err;
  });
  if (!info?.ok) return;
  const channels = info.data?.channels ?? [];
  if (channels.length > 0 && !("announcement" in channels[0]!)) {
    throw new CliError({
      code: "CHANNEL_ANNOUNCEMENT_DISABLED",
      message: "Channel announcements are not turned on for this server. Nothing was pushed.",
      suggestedNextAction: `Push it without --announcement and post a message in ${dmTarget} pointing to it.`,
    });
  }
}

export function registerArtifactPublishCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, artifactPublishCommand, runtimeOptions);
}
