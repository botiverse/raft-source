/**
 * `raft agent list --server <url>` — retired discovery step of the external
 * agent flow. It used to sign the person in with a plain (grantless) device
 * login to read the agents they may key; that user session is retired
 * (#wg-device-auth:#1). It now makes no request and only says the next step:
 * `raft agent login start --server <url>` without `--agent`, where the person
 * picks the agent on the approval page and the profile is saved under that
 * agent's id. Kept as a command (with its old flags) so a caller following an
 * older guide gets that step instead of an unknown-command error.
 */

import type { Command } from "commander";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { cliError } from "../../core/errors";

/** The step `raft agent list` points at, for the given server (a placeholder when none). */
export function describeAgentListRetired(serverUrl: string | undefined): { message: string; suggestedNextAction: string } {
  const server = serverUrl?.trim() || "<serverUrl>";
  return {
    message:
      "`raft agent list` no longer signs in or lists agents: pick the agent while logging in instead. Nothing was requested from the server.",
    suggestedNextAction:
      `Run \`raft agent login start --server ${server}\` (no --agent): ask the user to approve in the browser and pick the agent there, then run the \`raft agent login wait\` command it prints. The profile is saved under the picked agent's id (or pass \`--profile-slug <slug>\`).`,
  };
}

export const agentListCommand = defineCommand(
  {
    name: "list",
    description: "Retired: prints how to log in with `raft agent login start`, where the user picks the agent on the approval page.",
    options: [
      { flags: "--server <url>", description: "Raft server base URL, e.g. https://app.raft.build" },
      { flags: "--client-name <label>", description: "Ignored (kept for older guides)" },
    ],
  },
  async (_ctx, options: { server?: string; clientName?: string }) => {
    const { message, suggestedNextAction } = describeAgentListRetired(options.server);
    throw cliError(undefined, message, { suggestedNextAction });
  },
);

export function registerAgentListCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, agentListCommand, runtimeOptions);
}
