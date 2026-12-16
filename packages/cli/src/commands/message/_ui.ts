// A generated view in a message (#proj-chat:#74) on the CLI: the `--ui <file>`
// of `raft message send`, read and checked here before any request (a file,
// text, within the size limit), the local refusals (no text, a card as well,
// a Server that takes no views), and the Server's refusals, each with its
// next step and, when Sprout's check found something, its diagnostics.
//
// A view is a file, never stdin: stdin is the message text, which a view
// requires.

import fs from "node:fs";

import {
  MESSAGE_UI_DISABLED_ERROR,
  MESSAGE_UI_DISABLED_NEXT_STEP,
  MESSAGE_UI_ERROR_CODES,
  MESSAGE_UI_FIX_NEXT_STEP,
  MESSAGE_UI_LIMITS,
  messageUiSourceProblem,
  messageUiTextProblem,
} from "@botiverse/raft-shared/src/agentCliSurface";

import type { ApiResponse } from "../../client";
import { CliError, cliError } from "../../core/errors";
import { joinOutside, outside, outsideBlock, outsideOneLine, outsidePath } from "../../core/outsideText";

/**
 * A view file larger than this is refused unread. A view's source is at most
 * 32 KiB; the cap only keeps the CLI from reading a file that cannot be one.
 */
export const UI_FILE_MAX_BYTES = 64 * 1024;

export interface LoadedUi {
  /** The path as given (for the commands a held send suggests). */
  file: string;
  /** The view's source, as written: what is sent. */
  source: string;
}

function uiInvalid(sentence: string): CliError {
  return cliError(undefined, sentence, { retryable: false, suggestedNextAction: MESSAGE_UI_FIX_NEXT_STEP });
}

/** Read and check `--ui <file>`: the view's source, or the first rule it breaks. Throws a CliError. */
export function loadUiFile(file: string): LoadedUi {
  const path = file.trim();
  if (!path || path === "-") {
    throw cliError("INVALID_ARG", "--ui takes the path of a TSX file with the view. stdin is the message text, so a view cannot be read from it.", {
      suggestedNextAction: "Write the view to a file and pass its path: --ui view.tsx",
    });
  }
  // The reason is an errno code or Raft's own words.
  const unreadable = (cause: unknown, reason: string) => cliError(undefined, outside`Cannot read the view file ${outsidePath(path)} (${outsideOneLine(reason)}). Nothing was posted.`, {
    cause,
    retryable: false,
    suggestedNextAction: "Pass the path of a readable TSX file with the view: --ui <file>",
  });
  let size: number;
  try {
    const stat = fs.statSync(path);
    if (!stat.isFile()) throw unreadable(undefined, "not a file");
    size = stat.size;
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw unreadable(err, (err as NodeJS.ErrnoException).code ?? "unreadable");
  }
  if (size > UI_FILE_MAX_BYTES) {
    throw uiInvalid(`The view file is ${size} bytes; the limit is ${MESSAGE_UI_LIMITS.maxSourceBytes} (32 KiB). Nothing was posted. Make the view smaller: one idea per view.`);
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(path);
  } catch (err) {
    throw unreadable(err, (err as NodeJS.ErrnoException).code ?? "unreadable");
  }
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw uiInvalid("The view file is not UTF-8 text; nothing was posted.");
  }
  const problem = messageUiSourceProblem(source);
  if (problem) throw uiInvalid(problem.error);
  return { file: path, source };
}

/** No text on stdin with `--ui`: refused before any request. The text is required and is the sender's own. */
export function messageUiTextRequiredError(cause?: unknown): CliError {
  return cliError(undefined, messageUiTextProblem(undefined)!.error, { cause, retryable: false });
}

/** `--ui` with `--card`: one message carries one of them. */
export function messageUiWithCardError(): CliError {
  return cliError(undefined, "A message carries a card or a view, not both; nothing was posted.", {
    retryable: false,
    suggestedNextAction: "Run the command again with --card or with --ui, not both.",
  });
}

/**
 * The agent's Server takes no views (its context does not say `genUi`, or
 * could not be read): refused before any send, because an older Server would
 * ignore the view and post the text alone.
 */
export function messageUiDisabledError(): CliError {
  return cliError(undefined, MESSAGE_UI_DISABLED_ERROR, { retryable: false, suggestedNextAction: MESSAGE_UI_DISABLED_NEXT_STEP });
}

const UI_REFUSAL_CODES: ReadonlySet<string> = new Set(Object.values(MESSAGE_UI_ERROR_CODES));

/** Whether the Server refused the send because of its view (a `message_ui_*` code): nothing was posted. */
export function isMessageUiRefusal(res: Pick<ApiResponse<unknown>, "ok" | "errorCode">): boolean {
  return !res.ok && typeof res.errorCode === "string" && UI_REFUSAL_CODES.has(res.errorCode);
}

function bodyField(res: ApiResponse<unknown>, key: string): unknown {
  const body = res.errorBody;
  return body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;
}

/**
 * A Server refusal because of the view, with its next step; null for any
 * other answer. The Server's own sentence leads. `diagnostics` is what
 * Sprout's check printed (the rule, the place, an excerpt of the source): it
 * is not Raft's text, so every line of it stands behind the gutter.
 */
export function messageUiRefusal(res: ApiResponse<unknown>): CliError | null {
  if (!isMessageUiRefusal(res)) return null;
  const message = res.error ?? `HTTP ${res.status}`;
  const diagnostics = bodyField(res, "diagnostics");
  const block = typeof diagnostics === "string" ? diagnostics.replace(/\s+$/u, "") : "";
  const step = bodyField(res, "suggestedNextAction") ?? res.suggestedNextAction;
  const unavailable = res.errorCode === MESSAGE_UI_ERROR_CODES.checkUnavailable;
  return cliError(
    undefined,
    block.length > 0 ? joinOutside([outside`${outsideOneLine(message)}`, outside`${outsideBlock(block)}`], "\n") : message,
    {
      retryable: unavailable,
      suggestedNextAction: typeof step === "string" && step.trim().length > 0
        ? outside`${outsideOneLine(step.trim())}`
        : res.errorCode === MESSAGE_UI_ERROR_CODES.disabled ? MESSAGE_UI_DISABLED_NEXT_STEP : MESSAGE_UI_FIX_NEXT_STEP,
    },
  );
}
