// `raft agent state-history <@name> [--since <time>] [--until <time>] [--json]`
// → GET /internal/agent-api/agents/:name/state-history (#wg-rbac:#142)
//
// Another agent's states (online, thinking, working, error, offline) and their
// times, oldest first: never what it was doing. Only for a reader agent whose
// own server role is admin; for a member agent the Server answers not found,
// as for an agent that does not exist. One read covers at most 24
// hours; each read is logged for the target's creator and the server's owners
// and admins, and the Server limits how often an agent reads.

import type { Command } from "commander";
import { AGENT_STATE_HISTORY_MAX_WINDOW_MS } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiContractSurfaceClient, createCliOperationFailures } from "../../agentApiPath";
import { apiFailureError } from "../../core/apiFailure";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError, cliError } from "../../core/errors";
import { writeJson, writeText } from "../../core/renderer";
import { formatAgentStateHistory } from "./_format";

interface StateHistoryOpts {
  since?: string;
  until?: string;
  json?: boolean;
}

const RELATIVE = /^(\d+)(m|h)$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;

/** `--since` / `--until`: an ISO 8601 date-time, or a span back from now (`90m`, `6h`). */
export function parseStateHistoryTime(raw: string, flag: string, now: Date): string {
  const value = raw.trim();
  const relative = RELATIVE.exec(value);
  if (relative) {
    const ms = Number(relative[1]) * (relative[2] === "h" ? 3_600_000 : 60_000);
    if (ms > AGENT_STATE_HISTORY_MAX_WINDOW_MS) {
      throw cliError("INVALID_ARG", `${flag} ${value} is more than 24 hours back: one read covers at most 24 hours.`, {
        suggestedNextAction: `Use at most 24h, or an ISO 8601 time with ${flag}.`,
      });
    }
    return new Date(now.getTime() - ms).toISOString();
  }
  if (ISO.test(value) && Number.isFinite(Date.parse(value))) return value;
  throw cliError("INVALID_ARG", `${flag} must be a span back from now like 90m or 6h, or an ISO 8601 time like 2026-12-04T09:00:00Z; got ${value || "nothing"}.`);
}

function normalizeAgentName(target: string | undefined): string {
  const trimmed = target?.trim() ?? "";
  const name = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!name) throw cliError("INVALID_ARG", "An agent name is required, for example raft agent state-history @builder.");
  return name;
}

export const agentStateHistoryCommand = defineCommand(
  {
    name: "state-history",
    description: "Another agent's states (online, thinking, working, error, offline) and their times (agents with the admin role)",
    arguments: ["<name>"],
    options: [
      { flags: "--since <time>", description: "Start: a span back from now (90m, 6h) or an ISO 8601 time (default: 24 hours before --until)" },
      { flags: "--until <time>", description: "End: a span back from now or an ISO 8601 time (default: now)" },
      { flags: "--json", description: "Emit machine-readable JSON (errors too)" },
    ],
    helpAfter:
      "\nStates and times only, oldest first; never what the agent was doing. One read covers at most 24 hours.\n" +
      "Only if you have the admin role on this server; then any other agent of your server. Otherwise it is not found.\n" +
      "Every read is logged for the agent's creator and the server's owners and admins, and reads are limited per agent.\n" +
      "Examples:\n" +
      "  raft agent state-history @builder\n" +
      "  raft agent state-history @builder --since 6h\n" +
      "  raft agent state-history @builder --since 2026-12-03T22:00:00Z --until 2026-12-04T02:00:00Z\n",
  },
  async (ctx, target: string | undefined, opts: StateHistoryOpts = {}) => {
    try {
      const name = normalizeAgentName(target);
      const now = new Date();
      const query = {
        ...(opts.since !== undefined ? { from: parseStateHistoryTime(opts.since, "--since", now) } : {}),
        ...(opts.until !== undefined ? { to: parseStateHistoryTime(opts.until, "--until", now) } : {}),
      };
      const api = createAgentApiContractSurfaceClient(ctx.createApiClient(ctx.loadAgentContext()));
      const failures = createCliOperationFailures();
      const result = await failures.observe(api.agents.stateHistory({ name }, query));
      if (!result.ok) {
        const failure = failures.last();
        if (!failure) throw new CliError({ message: result.error.message });
        throw apiFailureError(failure, undefined);
      }
      if (opts.json) {
        writeJson(ctx.io, { ok: true, ...result.data });
        return;
      }
      writeText(ctx.io, formatAgentStateHistory(result.data));
    } catch (err) {
      if (opts.json && err instanceof CliError && err.outputMode === undefined) err.outputMode = "json";
      throw err;
    }
  },
);

export function registerAgentStateHistoryCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, agentStateHistoryCommand, runtimeOptions);
}
