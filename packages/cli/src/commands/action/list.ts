// `raft action list [--target <t>] [--before <id>] [--json]`
// → GET /internal/agent-api/actions
//
// This agent's own action cards on its server that have not ended (open, on
// hold while their conversation moves, or waiting to be confirmed again),
// newest first, 20 a page: one line each with its short id, type, where it
// is, its state, whom it waits on, its age and its withdraw command when it
// has one. The SDK's `actions.list` is the same operation with the same words.

import type { Command } from "commander";

import type { RaftFailure } from "@botiverse/raft-shared";
import { listActionCards } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiContractSurfaceClient, createCliOperationFailures } from "../../agentApiPath";
import type { ApiResponse } from "../../client";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError, cliError, serverRefusalCode } from "../../core/errors";
import { writeJson, writeText } from "../../core/renderer";
import { formatActionCardList } from "./_format";

interface ListOpts {
  target?: string;
  before?: string;
  json?: boolean;
}

/** A refused read: the Server's code as listed, its sentence and its next step; a 5xx is SERVER_5XX. */
export function actionReadCliError(failure: RaftFailure, response: ApiResponse<unknown> | null): CliError {
  const { error } = failure;
  if (error.code === "INVALID_REQUEST") return cliError("INVALID_ARG", error.message, { suggestedNextAction: error.nextAction });
  if (response && response.status >= 500) return new CliError({ code: "SERVER_5XX", message: response.error ?? `HTTP ${response.status}` });
  return cliError(serverRefusalCode(error.serverCode) ?? "LIST_FAILED", error.message, { suggestedNextAction: error.nextAction, retryable: error.retryable });
}

export const actionListCommand = defineCommand(
  {
    name: "list",
    description: "List your own action cards that have not ended, newest first, with the withdraw command of each",
    options: [
      { flags: "--target <target>", description: "Only the cards in this conversation: '#channel', 'dm:@peer', '#channel:shortid', 'dm:@peer:shortid', a task conversation '#channel:#7' (a person and an agent of one name: 'dm:@name~human')" },
      { flags: "--before <id>", description: "The next page: the card id the previous page's More: line gave" },
      { flags: "--json", description: "Emit machine-readable JSON (errors too)" },
    ],
    helpAfter:
      "\nLists the action cards you prepared on this server that nobody has finished yet: open, on hold while their\n" +
      "conversation moves into a shared channel, or waiting to be confirmed again. 20 a page, newest first.\n" +
      "Answered, done, withdrawn, declined and closed cards are not listed, and neither is an expired card, except a\n" +
      "question card: see one with raft action view <id>.\n" +
      "A question card past its time is still listed, as expired: it can still be answered, and you can still withdraw it,\n" +
      "until it ends 30 days after it was asked.\n" +
      "A card in a conversation you can no longer read is still listed, and you can still withdraw it.\n" +
      "Examples:\n" +
      "  raft action list\n" +
      "  raft action list --target \"#general\"\n",
  },
  async (ctx, opts: ListOpts) => {
    try {
      const target = opts.target?.trim() || undefined;
      const before = opts.before?.trim() || undefined;
      const api = createAgentApiContractSurfaceClient(ctx.createApiClient(ctx.loadAgentContext()));
      const failures = createCliOperationFailures();
      const outcome = await listActionCards({ actions: { ...api.actions, list: (query) => failures.observe(api.actions.list(query)) } }, { ...(target ? { target } : {}), ...(before ? { before } : {}) });
      if (!outcome.ok) throw actionReadCliError(outcome, failures.last());
      if (opts.json) {
        writeJson(ctx.io, { ok: true, state: outcome.state, ...outcome.data });
        return;
      }
      writeText(ctx.io, formatActionCardList(outcome.data, { ...(target ? { target } : {}), ...(before ? { before } : {}) }, Date.now()));
    } catch (err) {
      if (opts.json && err instanceof CliError && err.outputMode === undefined) err.outputMode = "json";
      throw err;
    }
  },
);

export function registerActionListCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, actionListCommand, runtimeOptions);
}
