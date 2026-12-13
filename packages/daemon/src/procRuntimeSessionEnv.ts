// What each runtime adds to the environment of a command its shell tool
// runs, for its own session (`raft proc start --restart`, procJobs.ts). Its
// own module, with no imports, so the measuring script
// (packages/daemon/scripts/measure-runtime-session-env.ts, run on every
// runtime version bump) checks the daemon's list itself, not a copy.

/** pi's bash tool: its session (pi-coding-agent core/tools/bash.js `resolveSpawnContext`). */
const PI_SESSION_ENV_NAMES: readonly string[] = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

/** Exact names and name prefixes of a runtime's own session variables. */
export interface ProcRuntimeSessionEnv {
  names: readonly string[];
  prefixes: readonly string[];
}

/**
 * What each runtime adds for its own session to the environment of a command
 * its shell tool runs: its session/thread/process ids, a messaging socket
 * and token, "you're inside runtime X" markers, paths into that session's
 * install or temp dirs. A spec outlives the session, so these are never saved
 * in it, and a spec written before this list is cleaned when it is read
 * (`readProcJobSpec`): a restarted job doesn't run as if it were inside a
 * session that has ended, and no session token stays on disk.
 *
 * Derived per runtime by diffing the environment the runtime was given with
 * what a command its shell tool ran saw (`pnpm measure:runtime-session-env
 * <runtime>`; measured on Claude Code 2.1.332, Codex 0.172.0 via OAR 0.141.1
 * and `codex exec`, Antigravity 1.5.19 via OAR, OpenCode 2.4.2 via OAR and
 * `opencode run`, OpenCode 1.14.30-1.19.6, see its entry), else from the runtime's source (Cursor, pi). kimi-sdk adds
 * none. Grok has no list: it was not signed in where it was measured, so a
 * `--restart` from it is refused.
 * Exact names (prefixes only where the runtime names its session variables
 * under its own brand), never a "looks like a token" pattern: a variable the
 * agent exported on purpose stays. Kept although a runtime adds them, as they
 * name no session and a job may rely on them: `RUNTIME_ADDED_ENV_KEPT`. The
 * Claude list also has the variable the Claude driver sets at spawn outside
 * the launch layer (drivers/claude.ts, agentHost/oarClaudeLaunch.ts).
 */
export const PROC_RUNTIME_SESSION_ENV: Readonly<Record<string, ProcRuntimeSessionEnv>> = {
  claude: {
    names: [
      "AI_AGENT",
      "CLAUDECODE",
      "CLAUDE_PID",
      "CLAUDE_EFFORT",
      "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_CODE_SESSION_ATTENDED",
      "CLAUDE_CODE_CHILD_SESSION",
      "CLAUDE_CODE_CHILD_NOTES_DIR",
      "CLAUDE_CODE_MESSAGING_SOCKET",
      "CLAUDE_CODE_MESSAGING_TOKEN",
      "CLAUDE_CODE_EXECPATH",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
    ],
    prefixes: [],
  },
  codex: {
    names: [
      "CODEX_CI",
      "CODEX_SESSION_ID",
      "CODEX_THREAD_ID",
      "CODEX_TOOL_CALL_ID",
      "CODEX_VERSION",
      "CODEX_MANAGED_BY_NPM",
      "CODEX_MANAGED_PACKAGE_ROOT",
      "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS",
      "CODEX_SANDBOX",
      "CODEX_SANDBOX_NETWORK_DISABLED",
    ],
    prefixes: [],
  },
  antigravity: {
    names: ["AGY_CLI_DISABLE_AUTO_UPDATE"],
    prefixes: ["ANTIGRAVITY_"],
  },
  // From source (@cursor/sdk 1.5.3 shell executor; OAR's per-child marker): not signed in here.
  cursor: {
    names: [
      "CURSOR_AGENT",
      "CURSOR_CONVERSATION_ID",
      "CURSOR_REQUEST_ID",
      "CURSOR_AGENT_STORE_FILES_DIR",
      "CURSOR_AGENT_STORE_SHARED_PATHS",
      "CURSOR_ASKPASS_SOCKET",
      "CURSOR_ASKPASS_SECRET",
      "SUDO_ASKPASS",
      "CURSOR_SANDBOX",
      "__CURSOR_SANDBOX_ENV_RESTORE",
      "__CURSOR_SANDBOX_OWNED_ENV",
      "__CURSOR_SANDBOX_TEMP_RESTORE",
      "AGENT_TRANSCRIPTS",
    ],
    prefixes: ["OAR_CURSOR_CHILD_"],
  },
  // From source (pi-coding-agent 1.7.0 bash tool): reach a command when OAR hosts pi; the daemon's own driver replaces them.
  pi: { names: PI_SESSION_ENV_NAMES, prefixes: [] },
  "pi-sdk": { names: PI_SESSION_ENV_NAMES, prefixes: [] },
  builtin: { names: PI_SESSION_ENV_NAMES, prefixes: [] },
  // From source (kimi-code-sdk bash tool): only terminal defaults, kept.
  "kimi-sdk": { names: [], prefixes: [] },
  // Measured: OpenCode 2.4.2 (free model) via `opencode run` (the opencode driver) and `oar run opencode` (ACP, adds
  // OPENCODE_CLIENT); 1.x via `opencode run` on 1.14.30, 1.14.51, 1.15.13, 1.16.2, 1.17.20, 1.18.0 and 1.19.6 (a local
  // mock model: the free tier refuses OpenCode below 1.18.0) and `oar run opencode` on 1.18.30 and 1.19.6 (free model).
  // 1.x adds OPENCODE_PID; 1.14-1.16 also OPENCODE_PROCESS_ROLE and OPENCODE_RUN_ID; npm_config_user_agent is
  // OpenCode's own bundled runtime's ("npm/undefined node/v24.3.0 ..."), seen on some 1.x runs.
  opencode: {
    names: [
      "AGENT",
      "AI_AGENT",
      "OPENCODE",
      "OPENCODE_CLIENT",
      "OPENCODE_SESSION_ID",
      "OPENCODE_TERMINAL",
      "OPENCODE_PID",
      "OPENCODE_PROCESS_ROLE",
      "OPENCODE_RUN_ID",
      "npm_config_user_agent",
    ],
    prefixes: [],
  },
};

/** Shell bookkeeping a shell sets for itself: stale in a spec, set again by any shell the job starts. */
export const PROC_SHELL_SESSION_ENV_NAMES: readonly string[] = ["PWD", "OLDPWD", "SHLVL", "_"];

/**
 * Added by a runtime but kept in a spec on purpose: they name no session, a
 * job's first run had them too, and a job may rely on them. Terminal, pager,
 * locale, editor, proxy and user-bus defaults. The measuring script doesn't count them
 * as session variables; a new name a runtime adds goes either on its
 * `PROC_RUNTIME_SESSION_ENV` list or here, with the reason.
 */
export const RUNTIME_ADDED_ENV_KEPT: readonly string[] = [
  "TERM",
  "PAGER",
  "GIT_PAGER",
  "GH_PAGER",
  "NO_COLOR",
  "COLORTERM",
  "LC_ALL",
  "LC_CTYPE",
  "GIT_EDITOR",
  "GIT_TERMINAL_PROMPT",
  "COREPACK_ENABLE_AUTO_PIN",
  "NoDefaultCurrentDirectoryInExePath",
  // OpenCode: loopback only (127.0.0.1,localhost,::1), the same in every session.
  "NO_PROXY",
  "no_proxy",
  // Antigravity: the user's D-Bus session bus (unix:path=/run/user/<uid>/bus), the same for every session of the user.
  "DBUS_SESSION_BUS_ADDRESS",
];

/** A runtime-added name and whether the runtime's list (or the kept set) covers it. */
export interface RuntimeSessionEnvCheck {
  /** Names the runtime's list covers (exact name or prefix), or shell bookkeeping. */
  covered: string[];
  /** Names kept on purpose (`RUNTIME_ADDED_ENV_KEPT`). */
  kept: string[];
  /** Names neither covers: the list needs them, or the kept set does with a reason. */
  uncovered: string[];
}

/**
 * Sort the names a runtime added (what its shell tool's command saw, minus
 * what the runtime was given) by whether `PROC_RUNTIME_SESSION_ENV[runtime]`
 * covers them. A runtime with no list covers nothing but shell bookkeeping.
 */
export function checkRuntimeSessionEnv(runtime: string, added: readonly string[]): RuntimeSessionEnvCheck {
  const list = Object.prototype.hasOwnProperty.call(PROC_RUNTIME_SESSION_ENV, runtime) ? PROC_RUNTIME_SESSION_ENV[runtime] : { names: [], prefixes: [] };
  const names = new Set([...PROC_SHELL_SESSION_ENV_NAMES, ...list.names]);
  const kept = new Set(RUNTIME_ADDED_ENV_KEPT);
  const check: RuntimeSessionEnvCheck = { covered: [], kept: [], uncovered: [] };
  for (const name of [...new Set(added)].sort()) {
    if (names.has(name) || list.prefixes.some((prefix) => name.startsWith(prefix))) check.covered.push(name);
    else if (kept.has(name)) check.kept.push(name);
    else check.uncovered.push(name);
  }
  return check;
}
