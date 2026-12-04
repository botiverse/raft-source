/**
 * Refuse `raft-computer stop` / `restart` / `detach` aimed at the Computer that hosts the
 * agent session running the command (#proj-raft-computer:#125).
 *
 * On a shared host an agent can run a second Computer under another home for
 * testing. If it forgets to point the command at that home, the command
 * inherits the agent's own Raft home and stops the production Computer with
 * every agent on it (hetzner-ax42-cedar, 2026-11-20 12:43Z). `detach` of the
 * server this session runs on would revoke the hosting Computer's key there,
 * which is harder to undo than a stop (Tenny, #125); detaching another server
 * (a deleted one, say) leaves the session alone and stays allowed. A person at a
 * terminal has no agent variables, so this never applies to them.
 *
 * Which Computer hosts the session: the daemon gives every agent
 * `SLOCK_CLI_TRANSPORT_DIR = <its Raft home>/cli-transport/<agentId>/<launch>`,
 * so that path names the hosting home even when the agent has since changed
 * RAFT_HOME / SLOCK_HOME in its shell. When that variable is missing or has
 * another shape, fall back to the attachment: the target home holds this
 * session's server attachment and its machineId is the one the daemon gave
 * the session (RAFT_CURRENT_COMPUTER_ID).
 */
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fail } from "./output";
import { formatRaftHomeForDisplay } from "./paths";
import { normalizeServerSlug } from "./serverState";
import { RUNNER_HOSTED_AGENT_ENV_VAR } from "./restartReadiness";

export const HOSTING_COMPUTER_REFUSED = "HOSTING_COMPUTER_REFUSED";

const CLI_TRANSPORT_DIR_ENV = "SLOCK_CLI_TRANSPORT_DIR";
const CLI_TRANSPORT_DIRECTORY = "cli-transport";
/** The daemon names the agent's transport directory with this (drivers/cliTransport.ts safePathPart). */
const safePathPart = (value: string) => value.replace(/[^a-zA-Z0-9_.-]/g, "_");

export type HostingGuardAction = "stop" | "restart";

export interface HostingGuardDeps {
  readonly readFile?: (p: string) => string;
  readonly realpath?: (p: string) => string;
}

function canonical(p: string, realpath: (p: string) => string): string {
  const resolved = path.resolve(p);
  try {
    return realpath(resolved);
  } catch {
    return resolved;
  }
}

/** The Raft home of the Computer hosting this agent session, from its CLI transport dir; null when it cannot tell. */
export function hostingHomeFromTransportDir(env: NodeJS.ProcessEnv): string | null {
  const rawAgentId = env[RUNNER_HOSTED_AGENT_ENV_VAR]?.trim();
  const agentId = rawAgentId ? safePathPart(rawAgentId) : "";
  const transportDir = env[CLI_TRANSPORT_DIR_ENV]?.trim();
  if (!agentId || !transportDir) return null;
  const parts = path.resolve(transportDir).split(path.sep);
  for (let i = parts.length - 2; i >= 1; i -= 1) {
    if (parts[i] === CLI_TRANSPORT_DIRECTORY && parts[i + 1] === agentId) {
      const home = parts.slice(0, i).join(path.sep);
      return home.length > 0 ? home : path.sep;
    }
  }
  return null;
}

function attachmentMatchesSession(targetHome: string, env: NodeJS.ProcessEnv, readFile: (p: string) => string): boolean {
  const serverId = env.SLOCK_CURRENT_SERVER_ID?.trim();
  const machineId = env.RAFT_CURRENT_COMPUTER_ID?.trim();
  if (!serverId || !machineId || serverId.includes("/") || serverId.includes("\\") || serverId.includes("..")) return false;
  try {
    const state = JSON.parse(readFile(path.join(targetHome, "computer", "servers", serverId, "runner.state.json"))) as { machineId?: unknown };
    return state.machineId === machineId;
  } catch {
    return false;
  }
}

/** True when this command runs inside an agent session hosted by the Computer at `targetHome`. */
export function targetsHostingComputer(targetHome: string, env: NodeJS.ProcessEnv = process.env, deps: HostingGuardDeps = {}): boolean {
  const agentId = env[RUNNER_HOSTED_AGENT_ENV_VAR];
  if (typeof agentId !== "string" || agentId.length === 0) return false;
  const realpath = deps.realpath ?? ((p: string) => realpathSync.native(p));
  const hostingHome = hostingHomeFromTransportDir(env);
  if (hostingHome !== null) return canonical(hostingHome, realpath) === canonical(targetHome, realpath);
  return attachmentMatchesSession(targetHome, env, deps.readFile ?? ((p: string) => readFileSync(p, "utf8")));
}

export function hostingComputerRefusal(action: HostingGuardAction, targetHome: string): string {
  const shown = formatRaftHomeForDisplay(targetHome);
  // Only the command to run next is in backticks: the error's "Next:" line is
  // built from backticked raft-computer commands, and must not offer the
  // refused one. Literal text, so the CLI command-reference contract checks it.
  const example = action === "stop" ? "`RAFT_HOME=<its home> raft-computer stop`" : "`RAFT_HOME=<its home> raft-computer restart`";
  return (
    `Refusing to ${action} the Raft Computer at ${shown}: it runs this agent session; ` +
    `to ${action} a different Computer, name its home, for example ${example}.`
  );
}

export function refuseHostingComputerLifecycle(
  action: HostingGuardAction,
  targetHome: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: HostingGuardDeps = {},
): void {
  if (targetsHostingComputer(targetHome, env, deps)) fail(HOSTING_COMPUTER_REFUSED, hostingComputerRefusal(action, targetHome));
}

/** The session's own server attachment in `targetHome`: its id and slug, or null. */
function sessionAttachment(targetHome: string, env: NodeJS.ProcessEnv, readFile: (p: string) => string): { serverId: string; serverSlug: string | null } | null {
  const serverId = env.SLOCK_CURRENT_SERVER_ID?.trim();
  if (!serverId || serverId.includes("/") || serverId.includes("\\") || serverId.includes("..")) return null;
  try {
    const state = JSON.parse(readFile(path.join(targetHome, "computer", "servers", serverId, "runner.state.json"))) as { serverSlug?: unknown };
    return { serverId, serverSlug: typeof state.serverSlug === "string" ? normalizeServerSlug(state.serverSlug) : null };
  } catch {
    return null;
  }
}

/**
 * `detach <server>` from an agent session, aimed at the server that session
 * runs on in the Computer hosting it. Matches the requested slug (or id) to the
 * session's attachment; when it cannot tell, detach goes on and reports itself.
 */
export function refuseHostingServerDetach(
  requestedServer: string,
  targetHome: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: HostingGuardDeps = {},
): void {
  if (!targetsHostingComputer(targetHome, env, deps)) return;
  const attachment = sessionAttachment(targetHome, env, deps.readFile ?? ((p: string) => readFileSync(p, "utf8")));
  if (attachment === null) return;
  const requested = normalizeServerSlug(requestedServer);
  if (requested !== attachment.serverId && requested !== attachment.serverSlug) return;
  const shown = formatRaftHomeForDisplay(targetHome);
  const slug = `/${attachment.serverSlug ?? requested}`;
  fail(
    HOSTING_COMPUTER_REFUSED,
    `Refusing to detach ${slug} from the Raft Computer at ${shown}: this agent session runs on that server there, and detaching would revoke the Computer's key for it; ` +
      `to detach ${slug} from a different Computer, name its home, for example \`RAFT_HOME=<its home> raft-computer detach ${slug}\`.`,
  );
}
