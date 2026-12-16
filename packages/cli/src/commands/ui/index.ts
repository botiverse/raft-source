// `raft ui`: the guide for views in a message and a view's source read back
// by its author (#proj-chat:#74). The group and its commands are hidden: the
// feature is on per Server, and `--help` is the same for every Server. The
// prompt names them where the Server takes views.
import type { Command } from "commander";

import type { CommandRuntimeOptions } from "../../core/context";
import { registerUiGuideCommand } from "./guide";
import { registerUiSourceCommand } from "./source";

export function registerUiCommands(program: Command, runtimeOptions?: CommandRuntimeOptions): void {
  const uiCmd = program.command("ui", { hidden: true }).description("Views in a message");
  registerUiGuideCommand(uiCmd, runtimeOptions);
  registerUiSourceCommand(uiCmd, runtimeOptions);
}
