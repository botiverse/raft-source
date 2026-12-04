// `raft inbox mute --target "app:<app>" [--category <id>]`
// -> POST /internal/agent-api/inbox/app-mute (#proj-apps:#101, RFC 081 §15.6)

import type { Command } from "commander";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { runAppMute } from "./_appChoices";

interface InboxMuteOpts {
  target?: string;
  category?: string;
}

export const inboxMuteCommand = defineCommand(
  {
    name: "mute",
    description: "Mute an App or one of its categories: its notices are still listed but don't wake you, even in Topics you follow; only an @mention gets through",
    options: [
      { flags: "--target <app>", description: "The App, app:<app>, as raft inbox check lists it" },
      { flags: "--category <id>", description: "One of the App's notification categories; leave it out to mute the whole App" },
    ],
    helpAfter: "\nA single Topic (app:<app>/<ref>) is unfollowed instead: raft thread unfollow --target \"app:<app>/<ref>\".\nTo undo: raft inbox unmute --target \"app:<app>\" [--category <id>].\n",
  },
  async (ctx, opts: InboxMuteOpts = {}) => {
    await runAppMute(ctx, opts, true);
  },
);

export function registerInboxMuteCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, inboxMuteCommand, runtimeOptions);
}
