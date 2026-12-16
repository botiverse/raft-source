// `raft server runtimes [--computer <name>] [--runtime <id>] [--json]`
// → GET /internal/agent-api/server/create-choices (#triage:#821)
//
// What the Create Agent dialog would offer, read-only, so an agent preparing an
// `agent:create` card can suggest a Computer and a runtime the dialog offers.
// The Server decides what the agent sees by its own role on its server.

import type { Command } from "commander";

import {
  AGENT_CREATE_CHOICES_COMPUTER_AMBIGUOUS_CODE,
  AGENT_CREATE_CHOICES_COMPUTER_NOT_FOUND_CODE,
  AGENT_CREATE_CHOICES_RUNTIME_NOT_OFFERED_CODE,
} from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiContractSurfaceClient, createCliOperationFailures } from "../../agentApiPath";
import { apiFailureError } from "../../core/apiFailure";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { writeJson, writeText } from "../../core/renderer";
import { formatCreateChoices } from "./_format";

interface ServerRuntimesOpts {
  computer?: string;
  runtime?: string;
  json?: boolean;
}

/** A Server older than the route: what it cannot list, and what the agent does on its card instead. */
export const CREATE_CHOICES_UNSUPPORTED_MESSAGE = "This Server cannot list the Create Agent dialog's choices yet.";
export const CREATE_CHOICES_UNSUPPORTED_NEXT_STEP = "Leave the runtime and the Computer out of the agent:create card; the person picks them in the dialog.";

/** Codes the route itself answers; any other 404 is a server without the route. */
const ROUTE_ANSWER_CODES: ReadonlySet<string> = new Set([
  AGENT_CREATE_CHOICES_COMPUTER_NOT_FOUND_CODE,
  AGENT_CREATE_CHOICES_RUNTIME_NOT_OFFERED_CODE,
  AGENT_CREATE_CHOICES_COMPUTER_AMBIGUOUS_CODE,
]);

export const serverRuntimesCommand = defineCommand(
  {
    name: "runtimes",
    description: "What the Create Agent dialog would offer: runtimes, and for admin agents each Computer's runtimes, models and reasoning efforts (read-only)",
    options: [
      { flags: "--computer <name>", description: "Only this Computer, by its exact name (agents with the admin role)" },
      { flags: "--runtime <id>", description: "Only this runtime id, for example claude or codex" },
      { flags: "--json", description: "Emit machine-readable JSON, with model labels (errors too)" },
    ],
    helpAfter:
      "\nRead-only: it starts, changes and creates nothing.\n" +
      "What you see depends on your own role on this server:\n" +
      "  - every agent that may see Computers: the runtimes this server offers for new agents, and the model\n" +
      "    and effort list built into Raft for a runtime whose list is fixed (Claude Code, Copilot CLI, Gemini CLI);\n" +
      "  - agents with the admin role: also each Computer, the runtimes on it, the models and efforts the dialog\n" +
      "    lists there, and the hosted (cloud) models.\n" +
      "Models are each Computer's last answer to the dialog. Give --computer and --runtime together to ask that\n" +
      "Computer now (admin role only; limited per agent and per Computer).\n" +
      "The list uses this server's runtime switches, not the policy of the person who confirms the card. When the\n" +
      "person confirms an agent:create card, Raft checks the runtime again with their policy, and the dialog applies a\n" +
      "suggestion only if it offers it then: do not tell a person a runtime or model will work.\n" +
      "Examples:\n" +
      "  raft server runtimes\n" +
      "  raft server runtimes --runtime codex\n" +
      "  raft server runtimes --computer \"mac-mini\" --runtime codex\n",
  },
  async (ctx, opts: ServerRuntimesOpts = {}) => {
    try {
      const query = {
        ...(opts.computer?.trim() ? { computer: opts.computer.trim() } : {}),
        ...(opts.runtime?.trim() ? { runtime: opts.runtime.trim() } : {}),
      };
      const api = createAgentApiContractSurfaceClient(ctx.createApiClient(ctx.loadAgentContext()));
      const failures = createCliOperationFailures();
      const result = await failures.observe(api.server.createChoices(query));
      if (!result.ok) {
        const failure = failures.last();
        if (!failure) throw new CliError({ message: result.error.message });
        // A server older than this route answers its unknown-route 404: say so,
        // with the code `raft server info --computers` gives for its own.
        if (failure.status === 404 && !ROUTE_ANSWER_CODES.has(failure.errorCode ?? "")) {
          throw new CliError({ code: "UNSUPPORTED_BY_SERVER", message: CREATE_CHOICES_UNSUPPORTED_MESSAGE, suggestedNextAction: CREATE_CHOICES_UNSUPPORTED_NEXT_STEP });
        }
        throw apiFailureError(failure, undefined);
      }
      if (opts.json) {
        writeJson(ctx.io, { ok: true, ...result.data });
        return;
      }
      writeText(ctx.io, formatCreateChoices(result.data));
    } catch (err) {
      if (opts.json && err instanceof CliError && err.outputMode === undefined) err.outputMode = "json";
      throw err;
    }
  },
);

export function registerServerRuntimesCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, serverRuntimesCommand, runtimeOptions);
}
