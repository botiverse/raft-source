// `raft ui source <message-id> [--out <file>]`
// → GET /internal/agent-api/messages/:messageId/ui-source (#proj-chat:#74).
//
// A view's author reads back the source it sent. No other agent reads a
// view's source: the Server answers one 404 for every message that is not a
// view the caller sent. Printed behind the gutter (the source is free text),
// or written byte for byte to a new file with `--out`.

import { lstatSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Command } from "commander";
import { asMessageId } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { apiFailureError } from "../_apiFailure";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError, cliError } from "../../core/errors";
import { exceptionText, outside, outsidePath } from "../../core/outsideText";
import { writeText } from "../../core/renderer";
import { formatUiSource, formatUiSourceWritten } from "./_format";
import { serverHasNoViews } from "./guide";

interface UiSourceOptions {
  out?: string;
}

/** A Server that takes no views answers as for a route it does not have. */
export const UI_SOURCE_UNAVAILABLE = "This Server has no views: it does not take --ui, so there is no view's source to read.";
/** The next step of a reader, not a sender: the message itself can still be read. */
export const UI_SOURCE_UNAVAILABLE_NEXT_STEP = "read the message itself: raft message resolve <message-id>";

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

const OUT_NEXT_STEP = "Name a new file in an existing directory: raft creates it and never replaces a file.";

/** `--out`, absolute, checked before any request: a file that exists (or a symlink, or a directory) is refused. */
function checkedOutPath(given: string): string {
  if (given.trim().length === 0) {
    throw cliError("INVALID_ARG", "--out takes the path of a new file to write the view's source to.", { suggestedNextAction: OUT_NEXT_STEP });
  }
  const target = path.resolve(given);
  if (given.endsWith("/")) {
    throw cliError(undefined, outside`--out ${outsidePath(target)} names a directory, not a file; nothing was written`, { suggestedNextAction: OUT_NEXT_STEP });
  }
  try {
    lstatSync(target);
  } catch (error) {
    if (errno(error) === "ENOENT") return target;
    throw cliError(undefined, outside`--out ${outsidePath(target)} can't be checked (${exceptionText(error)}); nothing was written`, { suggestedNextAction: OUT_NEXT_STEP });
  }
  throw cliError(undefined, outside`--out ${outsidePath(target)} already exists; nothing was written`, { suggestedNextAction: OUT_NEXT_STEP });
}

/** The source's exact bytes into a new file (`wx`: never over a file that appeared meanwhile). */
function writeNewFile(target: string, source: string): number {
  const bytes = Buffer.from(source, "utf8");
  try {
    writeFileSync(target, bytes, { flag: "wx" });
  } catch (error) {
    throw cliError(
      undefined,
      errno(error) === "EEXIST"
        ? outside`--out ${outsidePath(target)} already exists; nothing was written`
        : outside`The view's source was not written to ${outsidePath(target)}: ${exceptionText(error)}`,
      { suggestedNextAction: OUT_NEXT_STEP },
    );
  }
  return bytes.length;
}

export const uiSourceCommand = defineCommand(
  {
    name: "source",
    description: "Read back the source of a view you sent with a message",
    arguments: ["<message-id>"],
    options: [
      { flags: "--out <file>", description: "Write the source to this new file instead of printing it (an existing file is never replaced)" },
    ],
    hidden: true,
  },
  async (ctx, messageId: string, opts: UiSourceOptions = {}) => {
    const id = messageId.trim().replace(/^msg=/u, "");
    if (id.length === 0) {
      throw cliError("INVALID_ARG", "raft ui source takes the id of a message you sent with a view.", { suggestedNextAction: "raft ui source <message-id>" });
    }
    const out = opts.out === undefined ? undefined : checkedOutPath(opts.out);
    const client = ctx.createApiClient(ctx.loadAgentContext());
    const res = await createAgentApiSurfaceClient(client).messages.uiSource({ messageId: asMessageId(id) });
    if (!res.ok) {
      if (serverHasNoViews(res)) {
        throw cliError(undefined, UI_SOURCE_UNAVAILABLE, { retryable: false, suggestedNextAction: UI_SOURCE_UNAVAILABLE_NEXT_STEP });
      }
      // The Server's own sentence: one 404 for every message that is not a view the caller sent.
      throw apiFailureError(res, undefined);
    }
    const data = res.data;
    if (!data || typeof data.source !== "string") {
      throw new CliError({ message: "The Server answered without the view's source.", retryable: true });
    }
    const answered = { messageId: typeof data.messageId === "string" ? data.messageId : id, sourceHash: typeof data.sourceHash === "string" ? data.sourceHash : "" };
    if (out !== undefined) {
      const bytes = writeNewFile(out, data.source);
      writeText(ctx.io, formatUiSourceWritten({ ...answered, path: out, bytes }));
      return;
    }
    writeText(ctx.io, formatUiSource({ ...answered, source: data.source }));
  },
);

export function registerUiSourceCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, uiSourceCommand, runtimeOptions);
}
