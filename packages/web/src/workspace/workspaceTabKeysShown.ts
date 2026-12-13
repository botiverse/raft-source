import { create } from "zustand";

/**
 * Whether the keyboard shortcuts panel lists the workspace tabs shell's keys (registry `workspaceTabs`): while the
 * shell is mounted, which is only with `workspace_tabs_v0` on (WorkspaceShellEntry). The shell sets it from its
 * own chunk; the panel reads it here, a module of its own, so neither the flag nor the shell's chunk is read on the
 * boot path, and with the flag off the panel lists what it always has.
 */
export const useWorkspaceTabKeysShown = create<{ shown: boolean }>(() => ({ shown: false }));

/** A command of the shell's while its keys aren't listed: the panel's checks and counts leave it out, as its list does. */
export function isHiddenWorkspaceTabCommand(command: { workspaceTabs?: true }): boolean {
  return command.workspaceTabs === true && !useWorkspaceTabKeysShown.getState().shown;
}
