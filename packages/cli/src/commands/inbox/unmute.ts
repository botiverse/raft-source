// `raft inbox unmute --target "app:<app>" [--category <id>]`
// -> POST /internal/agent-api/inbox/app-mute (#proj-apps:#101, RFC 081 §15.6)

import type { Command } from "commander";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { runAppMute } from "./_appChoices";

interface InboxUnmuteOpts {
  target?: string;
  category?: string;
}

export const inboxUnmuteCommand = defineCommand(
  {
    name: "unmute",
    description: "Unmute an App or one of its categories you muted: its notices can wake you again",
    options: [
      { flags: "--target <app>", description: "The App, app:<app>, as raft inbox check lists it" },
      { flags: "--category <id>", description: "The category you muted; leave it out to unmute the whole App" },
    ],
    helpAfter: "\nMuting the whole App and muting one category are separate: unmute the one you muted.\n",
  },
  async (ctx, opts: InboxUnmuteOpts = {}) => {
    await runAppMute(ctx, opts, false);
  },
);

export function registerInboxUnmuteCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, inboxUnmuteCommand, runtimeOptions);
}
