// `raft action view <id> [--json]`
// → GET /internal/agent-api/actions/:messageId
//
// One of this agent's own action cards, by its message id or its first 8
// characters: its type, where it is, its state and one sentence on it, whom it
// waits on, when it was made and ended and by whom, and its answers or result
// as the agent may read them. Ends with its withdraw command while it is open,
// else the read of its thread. Another agent's card is the Server's NOT_FOUND,
// as no card is. The SDK's `actions.view` is the same operation with the same words.

import type { Command } from "commander";

import { viewActionCard } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiContractSurfaceClient, createCliOperationFailures } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError, cliError } from "../../core/errors";
import { writeJson, writeText } from "../../core/renderer";
import { formatActionCardView } from "./_format";
import { actionReadCliError } from "./list";

interface ViewOpts {
  json?: boolean;
}

const VIEW_ID_NEXT_STEP = "Pass the card's id, or its first 8 characters, as raft action list printed them.";

export const actionViewCommand = defineCommand(
  {
    name: "view",
    description: "View one of your own action cards: its state, how it ended, and its answers or result",
    arguments: ["<id>"],
    options: [{ flags: "--json", description: "Emit machine-readable JSON (errors too)" }],
    helpAfter:
      "\n<id> is the card's message id, or its first 8 characters, as raft action list or raft action prepare printed it.\n" +
      "Only your own cards: any other id is not found. Where you can no longer read the card's conversation,\n" +
      "only its state is shown.\n" +
      "Example:\n" +
      "  raft action view 1a2b3c4d\n",
  },
  async (ctx, id: string, opts: ViewOpts = {}) => {
    try {
      const messageId = (id ?? "").trim();
      if (messageId.length < 8 || messageId.length > 64) {
        throw cliError("INVALID_ARG", `${messageId || "<id>"} is not a card id: it needs the full id or at least its first 8 characters.`, { suggestedNextAction: VIEW_ID_NEXT_STEP });
      }
      const api = createAgentApiContractSurfaceClient(ctx.createApiClient(ctx.loadAgentContext()));
      const failures = createCliOperationFailures();
      const outcome = await viewActionCard({ actions: { ...api.actions, view: (params) => failures.observe(api.actions.view(params)) } }, { messageId });
      if (!outcome.ok) throw actionReadCliError(outcome, failures.last());
      if (opts.json) {
        // `state` is the card's (its word), as the Server sent it.
        writeJson(ctx.io, { ok: true, ...outcome.data });
        return;
      }
      writeText(ctx.io, formatActionCardView(outcome.data));
    } catch (err) {
      if (opts.json && err instanceof CliError && err.outputMode === undefined) err.outputMode = "json";
      throw err;
    }
  },
);

export function registerActionViewCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, actionViewCommand, runtimeOptions);
}
