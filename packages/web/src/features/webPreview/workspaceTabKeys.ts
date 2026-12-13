import type { DesktopWebPreviewTabRequest } from "@botiverse/raft-shared";

/**
 * A tab key pressed in the page of a built-in browser whose tab is a workspace tab (Raft Desktop, a page tab's own
 * browser or an App tab's), which the shell hands to the workspace's tabs while they take the tab keys
 * (DesktopPaneFocusBridge.setTabKeys, #proj-workspace:#479). The workspace tabs shell carries it out
 * (workspace/shell/shellKeys.ts registers while it takes the keys); with none registered it does nothing.
 *
 * Light on purpose (no store, no React): browserViews hears the request and hands it here.
 */
export type WorkspaceTabKey = Extract<DesktopWebPreviewTabRequest, { type: "workspace-tab" }>;

let handler: ((key: WorkspaceTabKey) => void) | null = null;

/** The shell carries out the workspace tab keys from now on; returns the unregister. */
export function registerWorkspaceTabKeys(next: (key: WorkspaceTabKey) => void): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = null;
  };
}

const COMMANDS: ReadonlySet<string> = new Set(["close-tab", "reopen-tab", "next-tab", "previous-tab"]);

/** A request from the shell: carried out when it is one (a known command, an owner) and the shell took the keys. */
export function runWorkspaceTabKey(request: { command?: unknown; owner?: unknown }): void {
  if (typeof request.command !== "string" || !COMMANDS.has(request.command) || typeof request.owner !== "string") return;
  handler?.(request as WorkspaceTabKey);
}
