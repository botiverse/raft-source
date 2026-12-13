// App release notes (#proj-apps:#111, docs/raft-app/release-notes.md):
//   raft integration release-notes --service <id>            what this server may read
//   raft integration app release-notes add|list|withdraw ...  the App's developers
//
// A note's title and body are written by the App's developer. Every note is
// printed inside a labelled fence whose content lines all start with `  │ `,
// so the text can't start a line of its own; fence characters, control
// characters and invisible marks in it are neutralized first, so it can't
// draw or close a fence either.

import type { Command } from "commander";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  APP_RELEASE_NOTE_BODY_MAX_CHARS,
  APP_RELEASE_NOTE_PENDING_REVIEW_MAX,
  APP_RELEASE_NOTE_REFUSAL_CODES,
  APP_RELEASE_NOTE_TITLE_MAX_CHARS,
  APP_RELEASE_NOTE_WRITES_PER_WINDOW,
} from "@botiverse/raft-shared/src/agentCliSurface";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { apiFailureError } from "../../core/apiFailure";
import { cliError } from "../../core/errors";
import { writeJson, writeText, NL } from "../../core/renderer";
import { createAgentApiSurfaceClient } from "../../agentApiPath";
import type { ApiResponse } from "../../client";
import {
  formatIntegrationAppReleaseNotes,
  formatIntegrationAppReleaseNoteWithdrawn,
  formatIntegrationAppReleaseNoteWritten,
  formatIntegrationReleaseNotes,
} from "./_format";

const MAX_BODY_FILE_BYTES = 64 * 1024;

function requiredTrimmed(value: string | undefined, flag: string): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) throw cliError("INVALID_ARG", `${flag} is required`);
  return trimmed;
}

/** The Server's refusal, with the one command that helps next when there is one. */
function releaseNoteFailure(res: ApiResponse<unknown>, clientKey: string | null) {
  const list = clientKey ? `raft integration app release-notes list --client ${clientKey}` : null;
  const next = list && (res.errorCode === APP_RELEASE_NOTE_REFUSAL_CODES.pendingLimit || res.errorCode === APP_RELEASE_NOTE_REFUSAL_CODES.notFound)
    ? `See the app's notes and their ids: ${list}`
    : undefined;
  return apiFailureError(res, undefined, next ? { suggestedNextAction: next } : {});
}

interface ReaderOptions {
  service?: string;
  json?: boolean;
}

export const integrationReleaseNotesCommand = defineCommand(
  {
    name: "release-notes",
    description: "Show the release notes of an app available on this server, newest first (written by the app's developer)",
    options: [
      { flags: "--service <id>", description: "Service id, client id or name, as `raft integration list` shows it" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx: CommandContext, opts: ReaderOptions) => {
    const service = requiredTrimmed(opts.service, "--service");
    const client = ctx.createApiClient(ctx.loadAgentContext());
    const res = await createAgentApiSurfaceClient(client).integrations.releaseNotes({ service });
    if (!res.ok || !res.data) throw releaseNoteFailure(res, null);
    if (opts.json) {
      writeJson(ctx.io, { ok: true, data: res.data });
      return;
    }
    writeText(ctx.io, formatIntegrationReleaseNotes(res.data), NL);
  },
);

interface AddOptions {
  client?: string;
  title?: string;
  body?: string;
  bodyFile?: string;
  json?: boolean;
}

function readBody(opts: AddOptions): string {
  if ((opts.body === undefined) === (opts.bodyFile === undefined)) {
    throw cliError("INVALID_ARG", "Exactly one of --body or --body-file is required");
  }
  if (opts.body !== undefined) return opts.body;
  const path = opts.bodyFile!;
  if (!existsSync(path) || !statSync(path).isFile()) throw cliError("INVALID_ARG", `--body-file ${path} is not a readable file`);
  if (statSync(path).size > MAX_BODY_FILE_BYTES) {
    throw cliError("INVALID_ARG", `--body-file is too large: a release note's body is at most ${APP_RELEASE_NOTE_BODY_MAX_CHARS} characters`);
  }
  return readFileSync(path, "utf8");
}

export const integrationAppReleaseNoteAddCommand = defineCommand(
  {
    name: "add",
    description: "Write a release note for an app you own or administer",
    options: [
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--title <text>", description: `One line, at most ${APP_RELEASE_NOTE_TITLE_MAX_CHARS} characters` },
      { flags: "--body <text>", mayHoldLines: true, description: `What changed, plain text or light Markdown, at most ${APP_RELEASE_NOTE_BODY_MAX_CHARS} characters` },
      { flags: "--body-file <path>", description: "Read the body from this UTF-8 file instead of --body" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
    helpAfter: [
      "",
      "A server-local app's note is read on this server at once, and never on another server, even if the app is shared later.",
      "Any other app's note waits for Raft's review, then is read wherever the app is installed or listed.",
      `A note never changes: withdraw it and write a new one. An app has at most ${APP_RELEASE_NOTE_PENDING_REVIEW_MAX} notes waiting for review, and writes at most ${APP_RELEASE_NOTE_WRITES_PER_WINDOW} an hour.`,
    ].join("\n"),
  },
  async (ctx: CommandContext, opts: AddOptions) => {
    const clientKey = requiredTrimmed(opts.client, "--client");
    const title = requiredTrimmed(opts.title, "--title");
    const body = readBody(opts);
    if (!body.trim()) throw cliError("INVALID_ARG", "The release note's body must not be empty");
    const client = ctx.createApiClient(ctx.loadAgentContext());
    const res = await createAgentApiSurfaceClient(client).integrations.addAppReleaseNote({ clientKey, title, body });
    if (!res.ok || !res.data) throw releaseNoteFailure(res, clientKey);
    if (opts.json) {
      writeJson(ctx.io, { ok: true, data: res.data });
      return;
    }
    writeText(ctx.io, formatIntegrationAppReleaseNoteWritten(res.data), NL);
  },
);

interface ListOptions {
  client?: string;
  json?: boolean;
}

export const integrationAppReleaseNoteListCommand = defineCommand(
  {
    name: "list",
    description: "List every release note of an app you own or administer, newest first, with its state",
    options: [
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx: CommandContext, opts: ListOptions) => {
    const clientKey = requiredTrimmed(opts.client, "--client");
    const client = ctx.createApiClient(ctx.loadAgentContext());
    const res = await createAgentApiSurfaceClient(client).integrations.listAppReleaseNotes({ client: clientKey });
    if (!res.ok || !res.data) throw releaseNoteFailure(res, null);
    if (opts.json) {
      writeJson(ctx.io, { ok: true, data: res.data });
      return;
    }
    writeText(ctx.io, formatIntegrationAppReleaseNotes(res.data), NL);
  },
);

interface WithdrawOptions {
  client?: string;
  note?: string;
  reason?: string;
  json?: boolean;
}

export const integrationAppReleaseNoteWithdrawCommand = defineCommand(
  {
    name: "withdraw",
    description: "Withdraw one of an app's release notes; nobody reads it after that",
    options: [
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--note <id>", description: "The note's id, as `raft integration app release-notes list` shows it" },
      { flags: "--reason <text>", description: "Why, one line (optional)" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx: CommandContext, opts: WithdrawOptions) => {
    const clientKey = requiredTrimmed(opts.client, "--client");
    const noteId = requiredTrimmed(opts.note, "--note");
    const client = ctx.createApiClient(ctx.loadAgentContext());
    const res = await createAgentApiSurfaceClient(client).integrations.withdrawAppReleaseNote({
      clientKey,
      noteId,
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
    });
    if (!res.ok || !res.data) throw releaseNoteFailure(res, clientKey);
    if (opts.json) {
      writeJson(ctx.io, { ok: true, data: res.data });
      return;
    }
    writeText(ctx.io, formatIntegrationAppReleaseNoteWithdrawn(res.data), NL);
  },
);

export function registerIntegrationReleaseNotesCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, integrationReleaseNotesCommand, runtimeOptions);
}

/** `raft integration app release-notes add|list|withdraw`, under `app`. */
export function registerIntegrationAppReleaseNoteCommands(appCmd: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  const notesCmd = appCmd.command("release-notes").description("Write, list and withdraw an app's release notes (you own or administer it)");
  registerCliCommand(notesCmd, integrationAppReleaseNoteAddCommand, runtimeOptions);
  registerCliCommand(notesCmd, integrationAppReleaseNoteListCommand, runtimeOptions);
  registerCliCommand(notesCmd, integrationAppReleaseNoteWithdrawCommand, runtimeOptions);
}
