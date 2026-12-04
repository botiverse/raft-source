// A managed agent's stable CLI entry (#proj-raft-computer:#58). The daemon
// writes one `raft` wrapper per launch under
// `<SLOCK_HOME>/cli-transport/<agent>/<launch>/`; a process that outlives its
// launch (nohup, a background job) keeps calling that launch's wrapper after
// a newer session of the agent replaced it. The stable entry
// `<SLOCK_HOME>/cli-transport/<agent>/current/` is rewritten at every launch
// to use that launch's own proxy credential: no credential of its own, so it
// stops working when the agent's current launch ends.

/** Set by the stable entry wrapper on the CLI process it runs. New, so only the canonical RAFT_ name. */
export const RAFT_CLI_ENTRY_ENV = "RAFT_CLI_ENTRY";
/** The CLI sends it to the daemon proxy; the proxy checks it and names it to the Server (`via` on the request span). */
export const RAFT_CLI_ENTRY_HEADER = "X-Raft-Cli-Entry";
/** The one value of RAFT_CLI_ENTRY / X-Raft-Cli-Entry. */
export const RAFT_CLI_STABLE_ENTRY = "stable_entry";
/** The stable entry's directory name under `cli-transport/<agent>/`. Not a launch part: launch parts are UUIDs or `pid-<n>`. */
export const CLI_STABLE_ENTRY_DIRNAME = "current";

/**
 * #154: set by the daemon proxy (only it: a caller's own copy is always
 * stripped) on a request a `raft proc` job made through the stable entry
 * after its agent's session ended idle, while the agent has no session (the
 * ended launch's credential is kept "dormant" for its jobs). The Server then
 * shows no unseen context, holds nothing and moves no read position.
 */
export const RAFT_NO_SESSION_HEADER = "X-Raft-No-Session";

/**
 * #154: the Server's 409 for a no-session request (RAFT_NO_SESSION_HEADER)
 * while it sees the agent with a live launch: the request is not served as
 * an ordinary one (that would show the job unseen messages and move the
 * agent's read state). The daemon proxy sends it once more on the agent's
 * live launch when it has one; otherwise the job gets the refusal, which
 * says to send the same request again.
 */
export const NO_SESSION_LAUNCH_LIVE_CODE = "no_session_launch_live";

/**
 * The daemon proxy's answers for a request it can no longer serve, and the
 * CLI codes it shows for them. Never names the newer launch or where its
 * credential lives: only the stable entry.
 */
export const LOCAL_PROXY_LIFECYCLE_CODES = {
  /** The request's launch ended and a newer launch of the same agent is live. */
  launch_superseded: "LAUNCH_SUPERSEDED",
  /** The request's launch ended and the agent has no live launch on this Computer. */
  agent_not_running: "AGENT_NOT_RUNNING",
  /** A stable-entry request named an agent other than its credential's. */
  agent_proxy_agent_mismatch: "AGENT_ID_MISMATCH",
} as const;

export type LocalProxyLifecycleWireCode = keyof typeof LOCAL_PROXY_LIFECYCLE_CODES;
export type LocalProxyLifecycleCliCode = (typeof LOCAL_PROXY_LIFECYCLE_CODES)[LocalProxyLifecycleWireCode];

export function localProxyLifecycleCliCode(code: unknown): LocalProxyLifecycleCliCode | null {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(LOCAL_PROXY_LIFECYCLE_CODES, code)
    ? LOCAL_PROXY_LIFECYCLE_CODES[code as LocalProxyLifecycleWireCode]
    : null;
}
