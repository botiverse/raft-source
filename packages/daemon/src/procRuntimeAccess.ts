import type { CodexAccess } from "@botiverse/raft-shared";

/**
 * `raft proc` (#proj-raft-computer:#59): which runtimes run their agent with
 * full access (no sandbox, no approval prompts). A job runs as the daemon's
 * user, outside the runtime, with whatever access that user has; that grants
 * nothing new only while the runtime itself already has that access. The
 * daemon starts a job only for an agent whose runtime is listed here.
 *
 * Each driver decides its own permission mode in its launch arguments or
 * session setup; there is no single setting. This table names where, and
 * `drivers/runtimeFullAccess.test.ts` pins it to what the drivers actually
 * pass. A runtime not listed (an OAR-only runtime whose mode the OAR host
 * decides, a new driver, an unknown or missing runtime id) is refused. A
 * driver that ever runs sandboxed must be removed from this table.
 */
export const RUNTIME_FULL_ACCESS: Readonly<Record<string, string>> = {
  claude: "claudeLaunch.ts buildClaudeArgs: --dangerously-skip-permissions --permission-mode bypassPermissions",
  // Only with no codexAccess (All Access, task #113): Auto runs Codex's
  // workspace-write sandbox, inherit follows the agent's own Codex config.
  codex: "@botiverse/oar runtimes/codex: approvalPolicy never, sandbox_mode danger-full-access (All Access only)",
  grok: "grok.ts GROK_AGENT_ARGS: --always-approve",
  cursor: "cursor.ts buildCursorArgs: --force",
  "kimi-sdk": "kimi-sdk.ts: the session's approval handler approves every call",
  opencode: "opencode.ts: --dangerously-skip-permissions (1.x), --auto (2.x)",
  antigravity: "antigravity.ts buildAntigravityArgs: --dangerously-skip-permissions",
  pi: "pi.ts / piCommandTool.ts: an in-process bash tool with no sandbox",
  "pi-sdk": "pi.ts PiSdkDriver: an in-process bash tool with no sandbox",
  builtin: "pi.ts BuiltInDriver: the pi bash tool with no sandbox",
};

/**
 * Whether jobs may be started for an agent on this runtime. Unknown or
 * missing: no. A Codex agent with a Codex access choice (`codexAccess`, task
 * #113: Auto or this Computer's Codex config) does not run with full access.
 */
export function runtimeRunsWithFullAccess(runtime: string | null | undefined, codexAccess?: CodexAccess | null): boolean {
  if (runtime === "codex" && codexAccess) return false;
  return typeof runtime === "string" && Object.prototype.hasOwnProperty.call(RUNTIME_FULL_ACCESS, runtime);
}

/**
 * The `proc_runtime_restricted` refusal for a Codex access choice (task #113),
 * agent-facing: why, and the two ways on. Never the generic "isn't known to
 * run with full access" sentence or its nohup fallback, which would lead the
 * agent around the mode its owner chose.
 */
export const CODEX_ACCESS_PROC_REFUSALS: Readonly<Record<CodexAccess, string>> = {
  auto: "This agent runs in Codex Auto mode, which keeps Codex's writes inside its workspace; a background job would run outside it, so this Computer won't start it. Run the command within your turn instead. Background jobs need All Access, which only a person who manages this agent can set.",
  inherit: "This agent runs with this Computer's Codex config; a background job would run outside it, so this Computer won't start it. Run the command within your turn instead. Background jobs need All Access, which only a person who manages this agent can set.",
};
