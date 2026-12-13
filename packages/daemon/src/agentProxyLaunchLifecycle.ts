import { createHash } from "node:crypto";
import path from "node:path";
import { workerOneLine as one } from "@botiverse/raft-shared";

/**
 * What the agent credential proxy remembers about a launch whose proxy token
 * it unregistered (#proj-raft-computer:#58): a process that outlived its
 * session keeps calling that launch's wrapper, and must learn why it fails
 * and where the agent's stable entry is, not see a bare "invalid token".
 *
 * A record holds no credential: the token is kept only as a hash, and a
 * retired token never authorizes anything again. It only selects which
 * refusal the proxy answers.
 */
export type RetiredLaunch = {
  agentId: string;
  /** Whose launch it was on this daemon (the proxy registration's `owner`: the agent id, or a Worker's key). */
  owner: string;
  launchId: string | null;
  /** The agent's stable entry wrapper, when the launch's transport wrote one. */
  stableEntryPath: string | null;
};

/** Enough for every launch a long-running daemon retires between restarts; the oldest record goes first. */
const RETIRED_LAUNCH_LIMIT = 4_096;
const retiredLaunches = new Map<string, RetiredLaunch>();

function tokenKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function rememberRetiredLaunch(token: string, launch: RetiredLaunch): void {
  const key = tokenKey(token);
  retiredLaunches.delete(key);
  retiredLaunches.set(key, launch);
  while (retiredLaunches.size > RETIRED_LAUNCH_LIMIT) {
    const oldest = retiredLaunches.keys().next().value;
    if (oldest === undefined) break;
    retiredLaunches.delete(oldest);
  }
}

export function retiredLaunchForToken(token: string): RetiredLaunch | null {
  if (!token) return null;
  return retiredLaunches.get(tokenKey(token)) ?? null;
}

export function __resetRetiredLaunchesForTest(): void {
  retiredLaunches.clear();
}

export type LocalProxyRefusal = {
  status: number;
  body: {
    error: string;
    code: "launch_superseded" | "agent_not_running" | "agent_proxy_agent_mismatch" | "no_session_not_allowed";
    suggestedNextAction?: string;
    stableEntry?: string;
  };
};

function stableEntryInstruction(stableEntryPath: string | null): string {
  if (!stableEntryPath) {
    return "call raft through the agent's stable entry, `cli-transport/<agent id>/current/raft` under the Raft home, instead of `raft`";
  }
  return `run \`${one(stableEntryPath)} <command>\` instead of \`raft <command>\`, or put \`${one(path.dirname(stableEntryPath))}\` first on that process's PATH`;
}

/**
 * The request's launch ended and a newer launch of the same agent is live.
 * Names only the stable entry: never the newer launch or its credential.
 */
export function launchSupersededRefusal(stableEntryPath: string | null): LocalProxyRefusal {
  return {
    status: 410,
    body: {
      error: "This command ran through the Raft transport of a session of this agent that has ended; a newer session replaced it. Nothing was sent.",
      code: "launch_superseded",
      suggestedNextAction:
        "A process that outlives its session (nohup, a background job) must call raft through the agent's stable entry, "
        + `which always uses the agent's current session: ${stableEntryInstruction(stableEntryPath)}. Then run the command again.`,
      ...(stableEntryPath ? { stableEntry: stableEntryPath } : {}),
    },
  };
}

/** The request's launch ended and the agent has no live launch on this Computer (stopped, deleted, removed, or the Computer revoked). */
export function agentNotRunningRefusal(stableEntryPath: string | null): LocalProxyRefusal {
  return {
    status: 410,
    body: {
      error: "This agent has no running session on this Computer, so its Raft transport is closed. Nothing was sent.",
      code: "agent_not_running",
      suggestedNextAction:
        "Run the command again once the agent is running. A process that keeps working across the agent's sessions "
        + `must ${stableEntryInstruction(stableEntryPath)}; that entry works only while the agent has a running session.`,
      ...(stableEntryPath ? { stableEntry: stableEntryPath } : {}),
    },
  };
}

/** A stable-entry request named another agent than its credential's. */
export function stableEntryAgentMismatchRefusal(): LocalProxyRefusal {
  return {
    status: 403,
    body: {
      error: "This stable-entry request names a different agent than the session credential it carries. Nothing was sent.",
      code: "agent_proxy_agent_mismatch",
      suggestedNextAction:
        "Call the stable entry of the agent this process belongs to, and leave SLOCK_AGENT_ID as that entry sets it.",
    },
  };
}

/**
 * #154: what a `raft proc` job may still call through the agent's stable
 * entry while the agent has no session (its ended launch's credential kept
 * "dormant", agentDormantLaunch.ts). Matched on the route the proxy forwards
 * (or answers itself), never on a CLI command name; default deny: reads and
 * writes not listed here are refused with NO_SESSION_NOT_ALLOWED.
 *
 * `server`: the Server treats it differently for a no-session request
 * (RAFT_NO_SESSION_HEADER), so it is forwarded only to a Server that says it
 * reads the header (SERVER_CAPABILITY_NO_SESSION_SEND_V1).
 */
const NO_SESSION_ROUTES: ReadonlyArray<{ methods: readonly string[]; path: RegExp; server?: true }> = [
  // raft message send (v2; v1 for older clients)
  { methods: ["POST"], path: /^\/internal\/agent-api\/v2\/send$/, server: true },
  { methods: ["POST"], path: /^\/internal\/agent-api\/send$/, server: true },
  // raft task reply
  { methods: ["POST"], path: /^\/internal\/agent-api\/tasks\/reply$/, server: true },
  // raft message react (add, remove)
  { methods: ["POST", "DELETE"], path: /^\/internal\/agent-api\/messages\/[^/]+\/reactions$/ },
  // raft attachment upload: its capability read, its target lookup, the small-file upload and the upload session
  { methods: ["GET"], path: /^\/internal\/agent-api\/attachment-upload-capabilities$/ },
  { methods: ["POST"], path: /^\/internal\/agent-api\/resolve-channel$/ },
  { methods: ["POST"], path: /^\/internal\/agent-api\/upload$/ },
  { methods: ["POST"], path: /^\/internal\/agent-api\/attachment-upload-sessions$/ },
  { methods: ["POST"], path: /^\/internal\/agent-api\/attachment-upload-sessions\/[^/]+\/complete$/ },
  { methods: ["DELETE"], path: /^\/internal\/agent-api\/attachment-upload-sessions\/[^/]+$/ },
  // raft proc list / logs / stop (answered by this daemon, never forwarded).
  // Never `proc start`: a job could otherwise start its successor and keep the
  // agent's access alive for ever without a session (`last_job` never comes).
  { methods: ["GET"], path: /^\/internal\/agent-api\/proc$/ },
  { methods: ["GET"], path: /^\/internal\/agent-api\/proc\/logs$/ },
  { methods: ["POST"], path: /^\/internal\/agent-api\/proc\/stop$/ },
];

/** Whether a no-session call may make this request; `server`: only to a Server that reads RAFT_NO_SESSION_HEADER. */
export function noSessionRoute(method: string, pathname: string): { allowed: boolean; needsServer: boolean } {
  const route = NO_SESSION_ROUTES.find((candidate) => candidate.methods.includes(method) && candidate.path.test(pathname));
  return { allowed: route !== undefined, needsServer: route?.server === true };
}

/**
 * #154: a no-session call the allow list refuses (text by Sage, verbatim).
 * The proxy does not know which CLI command made the request (the CLI names
 * none), so the command is "This call". `agentHandle`: the launch's agent
 * handle (`AgentConfig.name`); without one, "this agent".
 */
export function noSessionNotAllowedRefusal(agentHandle: string | null): LocalProxyRefusal {
  const agent = agentHandle ? `@${one(agentHandle)}` : "this agent";
  const agentPossessive = agentHandle ? `@${one(agentHandle)}'s` : "this agent's";
  const command = "This call";
  return {
    status: 403,
    body: {
      error: `NO_SESSION_NOT_ALLOWED: ${agent} has no session right now, so its background jobs may only send messages, reply in tasks, react, upload attachments, and list, read the logs of or stop jobs (raft message send, raft task reply, raft message react, raft attachment upload, raft proc list/logs/stop). ${command} works again at ${agentPossessive} next session. To not lose it, have the job keep a record of what it still has to do and retry then.`,
      code: "no_session_not_allowed",
    },
  };
}
