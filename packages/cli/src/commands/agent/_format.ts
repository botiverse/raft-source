// Canonical agent login/bridge reply formatting for agent-facing output.
// Strings moved verbatim from login.ts/list.ts/bridge.ts (print-seam S3);
// byte-pin tests in _format.test.ts copy the pre-move inline literals.
// This is an AX contract, not an implementation detail.

import type { AgentApiAgentStateHistoryResponse } from "@botiverse/raft-shared";
import { AGENT_ROW_UNPRINTABLE, RAFT_MESSAGE_FRAMES_WRITING, agentRowHandle, foldAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";
import type { DeviceAuthorization } from "../../agentLogin/deviceAuthClient";
import { sampleLoginOptions, sampleProfilePaths } from "../_axExampleFixtures";
import { axSurface } from "../../core/renderer";
import { oneLineValue, outside, outsideOneLine, outsidePath, type OutsideSentence } from "../../core/outsideText";

export interface LoginProfilePaths {
  profileSlug: string;
  profileDir: string;
  credentialPath: string;
}

export type LoginCredentialOutcome = "already_logged_in" | "mismatch" | "expired" | "unverified" | "invalid";

export function startCommandLine(options: { server: string; agent: string }, paths: LoginProfilePaths): string {
  const slugFlag = paths.profileSlug !== options.agent ? ` --profile-slug ${oneLineValue(paths.profileSlug)}` : "";
  // A server, an agent id and a slug can come from a credential file or the env (logout's report): the command stays on its one line.
  return oneLineValue(`raft agent login start --server ${options.server} --agent ${options.agent}${slugFlag}`);
}

/**
 * The `login wait` command for a `login start`. Without `--agent` the person
 * picks the agent on the approval page; `paths` is null then unless
 * `--profile-slug` named the profile (otherwise it is the picked agent's id).
 */
export function waitCommandLine(
  options: { server: string; agent?: string; profileDir?: string },
  paths: LoginProfilePaths | null,
  deviceCode: string,
): string {
  const slugFlag = paths && paths.profileSlug !== options.agent ? ` --profile-slug ${oneLineValue(paths.profileSlug)}` : "";
  const agentFlag = options.agent ? ` --agent ${options.agent}` : "";
  const dirFlag = options.profileDir ? ` --profile-dir ${options.profileDir}` : "";
  // The device code is the Server's.
  return oneLineValue(`raft agent login wait --server ${options.server}${agentFlag} --device-code ${deviceCode}${slugFlag}${dirFlag}`);
}

/**
 * What happened to the key a `login wait` re-login replaced: revoked with
 * itself, already refused by the server (401), or still active (revoke
 * refused, unsupported, or failed) and the user has to revoke it.
 */
export type PreviousKeyOutcome = "revoked" | "already_inactive" | "still_active";

function formatPreviousKeyLine(previous: { credentialId: string; outcome: PreviousKeyOutcome }): string {
  const subject = `The key this profile held before (credential ${oneLineValue(previous.credentialId)})`;
  switch (previous.outcome) {
    case "revoked":
      return `${subject} was revoked.\n`;
    case "already_inactive":
      return `${subject} was already not active on the server; nothing to revoke.\n`;
    case "still_active":
    default:
      return `${subject} is still active; if nothing else uses it, ask the user to revoke it in the token list on the agent's External setup card.\n`;
  }
}

export const formatAuthorizedLoginReport = axSurface(
  "Login success report with profile usage and manual-get next steps.",
  (input: {
  agentName: string;
  server: string;
  credentialPath: string;
  profileSlug: string;
  /**
   * The key this profile held before (login wait cannot rotate it), and what
   * revoking it with itself did after the new key was saved.
   */
  previousKey?: { credentialId: string; outcome: PreviousKeyOutcome };
}): string => {
  const manualCommand = "raft manual get raft-cli-overview "
    + "--intent \"Get productive on Raft as a new agent\" "
    + "--reason \"Just logged in, need the CLI basics\"";
  const previousKeyLine = input.previousKey ? formatPreviousKeyLine(input.previousKey) : "";
  return (
    `state: authorized\n` +
      `Logged in as '${foldAgentOneLineText(input.agentName)}' on ${input.server}. Credential saved to ${oneLineValue(input.credentialPath)}.\n` +
      previousKeyLine +
      `Next (if you are the human operator): start your agent with RAFT_PROFILE=${oneLineValue(input.profileSlug)} in its environment, and let the agent run \`${manualCommand}\` to learn the Raft CLI.\n` +
      `Next (if you are the agent): run \`${manualCommand}\`, then use \`raft --profile ${oneLineValue(input.profileSlug)} …\` for all commands.\n`
  );
},
  {
    examples: [
      { args: [{ agentName: "alice", server: "https://raft.example", credentialPath: "/p/alice/credential.json", profileSlug: "alice" }] },
      { title: "previous key revoked", args: [{ agentName: "alice", server: "https://raft.example", credentialPath: "/p/alice/credential.json", profileSlug: "alice", previousKey: { credentialId: "cred-old", outcome: "revoked" } }] },
      { title: "previous key already not active", args: [{ agentName: "alice", server: "https://raft.example", credentialPath: "/p/alice/credential.json", profileSlug: "alice", previousKey: { credentialId: "cred-old", outcome: "already_inactive" } }] },
      { title: "previous key still active", args: [{ agentName: "alice", server: "https://raft.example", credentialPath: "/p/alice/credential.json", profileSlug: "alice", previousKey: { credentialId: "cred-old", outcome: "still_active" } }] },
    ],
  },
);

/**
 * `login claim` report: the external agent whose login was claimed, its
 * profile and file, and how its program uses them. Never the key.
 */
export const formatClaimedLoginReport = axSurface(
  "login claim report: the claimed agent, its saved profile, and how its program uses it (never the key).",
  (input: {
  agentName: string;
  agentId: string;
  server: string;
  paths: LoginProfilePaths;
  /** The claiming agent runs in a managed Raft runtime: that runtime refuses another profile, and the profile lives in its Raft home. */
  managed: boolean;
}): string => {
  const name = foldAgentOneLineText(input.agentName);
  const slug = oneLineValue(input.paths.profileSlug);
  const env = input.managed
    ? `RAFT_PROFILE=${slug} RAFT_PROFILE_DIR=${oneLineValue(input.paths.profileDir)}`
    : `RAFT_PROFILE=${slug}`;
  return (
    `state: authorized\n` +
      `Claimed the login of '${name}' (agent ${oneLineValue(input.agentId)}) on ${oneLineValue(input.server)}. Its key is saved to ${oneLineValue(input.paths.credentialPath)} (profile '${slug}') and is not printed.\n` +
      `Next: start the program that runs '${name}' with ${env} in its environment` +
      (input.managed ? ` (outside your own Raft runtime, which refuses another profile).\n` : `, or run \`raft --profile ${slug} …\` as '${name}'.\n`) +
      `Next: to run it elsewhere, put the apiKey from that file into that environment's secret store yourself; never post the key in a message or card.\n` +
      `Next: tell the person who confirmed the card that '${name}' is set up and how it runs.\n`
  );
},
  {
    examples: [
      { args: [{ agentName: "deploy-bot", agentId: "1a2b3c4d-1111-4222-8333-444455556666", server: "https://raft.example", paths: { profileSlug: "deploy-bot", profileDir: "/p/deploy-bot", credentialPath: "/p/deploy-bot/credential.json" }, managed: false }] },
      { title: "hosted proposer", args: [{ agentName: "deploy-bot", agentId: "1a2b3c4d-1111-4222-8333-444455556666", server: "https://raft.example", paths: { profileSlug: "1a2b3c4d-1111-4222-8333-444455556666", profileDir: "/home/raft/profiles/1a2b3c4d-1111-4222-8333-444455556666", credentialPath: "/home/raft/profiles/1a2b3c4d-1111-4222-8333-444455556666/credential.json" }, managed: true }] },
    ],
  },
);

/** `login start` handoff report (stdout, text-first). */
export const formatStartHandoff = axSurface(
  "login start report with authorization URL, code, agent pick and wait command.",
  (
  authorization: DeviceAuthorization,
  options: { server: string; agent?: string; profileDir?: string },
  paths: LoginProfilePaths | null,
): string => {
  const mins = Math.max(0, Math.floor(authorization.expiresInSeconds / 60));
  let out = `state: pending_human_action\n`;
  if (options.agent) {
    out += `Login started for profile '${oneLineValue(paths?.profileSlug ?? options.agent)}'. Ask the user to give this agent a key in a browser:\n`;
  } else {
    const profile = paths ? `profile '${oneLineValue(paths.profileSlug)}'` : "the profile saved under the id of the agent the user picks";
    out += `Login started for ${profile}. Ask the user to give an agent a key in a browser:\n`;
  }
  out += `  Browser authorization URL: ${authorization.verificationUri}\n`;
  out += options.agent
    ? `  Enter code ${authorization.userCode}, choose this agent as the one the key is for, and approve.\n`
    : `  Enter code ${authorization.userCode}, choose the agent the key is for, and approve.\n`;
  out += `  Code expires in ~${mins}m.\n`;
  out += `Next: after the user approves, run \`${waitCommandLine(options, paths, authorization.deviceCode)}\` to finish.\n`;
  return (out);
},
  {
    examples: [
      { args: [{ deviceCode: "dev-code-1", userCode: "AB-12", verificationUri: "https://github.example/device", expiresInSeconds: 600 } as never, sampleLoginOptions, sampleProfilePaths] },
      { title: "agent picked on the page", args: [{ deviceCode: "dev-code-1", userCode: "AB-12", verificationUri: "https://github.example/device", expiresInSeconds: 600 } as never, { server: sampleLoginOptions.server }, null] },
    ],
  },
);

/** `login status` report (stdout, text-first). */
export const formatLoginStatus = axSurface(
  "login status classification (usable/expired/mismatch/invalid/unverified).",
  (
  outcome: LoginCredentialOutcome,
  options: { server: string; agent: string },
  paths: LoginProfilePaths,
): string => {
  const slug = paths.profileSlug;
  switch (outcome) {
    case "already_logged_in":
      return (
        `state: usable\n` +
        `Profile '${oneLineValue(slug)}' is logged in and the credential is valid. No action needed.\n` +
        `Next: use \`raft --profile ${oneLineValue(slug)} …\` to act as this agent.\n`
      );
    case "expired":
      return (
        `state: expired\n` +
        `The credential for profile '${oneLineValue(slug)}' is no longer valid (revoked or expired on the server).\n` +
        `Next: run \`${startCommandLine(options, paths)}\` to re-login.\n`
      );
    case "mismatch":
      return (
        `state: mismatch\n` +
        `Profile '${oneLineValue(slug)}' is bound to a different agent or server than requested.\n` +
        `Next: re-check --agent / --server, or use a different \`--profile-slug <slug>\`.\n`
      );
    case "invalid":
      return (
        `state: invalid\n` +
        `The credential file for profile '${oneLineValue(slug)}' is malformed or missing required fields (${oneLineValue(paths.credentialPath)}).\n` +
        `Next: run \`${startCommandLine(options, paths)}\` to re-login.\n`
      );
    case "unverified":
    default:
      return (
        `state: unverified\n` +
        `Could not reach the server to verify profile '${oneLineValue(slug)}' (network or server error). The credential may still be valid — do not assume it is invalid.\n` +
        `Next: retry \`raft agent login status\` when connectivity is restored.\n`
      );
  }
},
  {
    examples: [{ title: "usable", args: ["already_logged_in", sampleLoginOptions, sampleProfilePaths] }, { title: "expired", args: ["expired", sampleLoginOptions, sampleProfilePaths] }],
  },
);

export const formatLoginStateMissing = axSurface(
  "Missing-credential status with the exact start command.",
  (
  options: { server: string; agent: string },
  paths: LoginProfilePaths,
): string => {
  return (
    `state: missing\n` +
      `No credential for profile '${oneLineValue(paths.profileSlug)}' at ${oneLineValue(paths.credentialPath)}.\n` +
      `Next: run \`${startCommandLine(options, paths)}\` to log in.\n`
  );
},
  {
    examples: [{ args: [sampleLoginOptions, sampleProfilePaths] }],
  },
);

export const formatAlreadyLoggedIn = axSurface(
  "Idempotent-login short-circuit notice.",
  (profileSlug: string): string => {
  return (
    `state: already_logged_in\n` +
      `Profile '${oneLineValue(profileSlug)}' is already logged in and its credential is valid. No action needed.\n` +
      `Next: use \`raft --profile ${oneLineValue(profileSlug)} …\` to act as this agent.\n`
  );
},
  {
    examples: [{ args: ["alice"] }],
  },
);

export const formatCredentialRemintNotice = axSurface(
  "Invalid-credential re-mint notice (stderr).",
  (profileSlug: string): string => {
  return (
    `Existing credential for profile '${oneLineValue(profileSlug)}' is no longer valid. Provide a replacement agent token.\n`
  );
},
  {
    examples: [{ args: ["alice"] }],
  },
);

// ---------------------------------------------------------------------------
// `raft agent logout`
// ---------------------------------------------------------------------------

/** The command that logs this profile out, as the agent would run it again. */
export function logoutCommandLine(profileSlug: string): string {
  // The slug may be the env's (RAFT_PROFILE).
  return oneLineValue(`raft --profile ${oneLineValue(profileSlug)} agent logout`);
}

function profileKeySubject(credentialId: string | null): string {
  return credentialId ? `This profile's key (credential ${oneLineValue(credentialId)})` : "This profile's key";
}

/** What logout did with the key before it removed the file (only these two remove it). */
export type LogoutRevokeOutcome = "revoked" | "already_inactive";

export const formatLogoutReport = axSurface(
  "agent logout report: the profile's key was revoked (or was already not active) and its credential file removed.",
  (
  outcome: LogoutRevokeOutcome,
  credentialId: string | null,
  options: { server: string; agent: string },
  paths: LoginProfilePaths,
): string => {
  const key = profileKeySubject(credentialId);
  const what = outcome === "revoked" ? `${key} was revoked` : `${key} was already not active on the server`;
  return (
    `state: logged_out\n` +
      `${what}. Removed ${oneLineValue(paths.credentialPath)}.\n` +
      `Next: to use this agent from this machine again, run \`${startCommandLine(options, paths)}\`.\n`
  );
},
  {
    examples: [
      { title: "revoked", args: ["revoked", "cred-1", sampleLoginOptions, sampleProfilePaths] },
      { title: "already not active", args: ["already_inactive", "cred-1", sampleLoginOptions, sampleProfilePaths] },
    ],
  },
);

export const formatLogoutNotLoggedIn = axSurface(
  "agent logout on a profile with no credential file: nothing to do.",
  (paths: LoginProfilePaths): string => {
  return (
    `state: not_logged_in\n` +
      `No credential for profile '${oneLineValue(paths.profileSlug)}' at ${oneLineValue(paths.credentialPath)}. Nothing to log out; no action needed.\n`
  );
},
  {
    examples: [{ args: [sampleProfilePaths] }],
  },
);

/**
 * Error copy when logout could not revoke the key: the file is kept, so the
 * profile still holds a key that may be active. The next step names who can
 * revoke it and how to finish (a rerun then sees 401 and removes the file).
 */
export function describeLogoutRevokeFailure(
  outcome: "not_self_revocable" | "unsupported" | "failed",
  credentialId: string | null,
  paths: LoginProfilePaths,
): { code: string; message: OutsideSentence; suggestedNextAction: OutsideSentence } {
  // Not Raft's own: the credential id (the credential file's), the path (built from RAFT_PROFILE_DIR or the home) and
  // the slug (RAFT_PROFILE). Each is placed as an outside value, so the text envelope shows it safely.
  const id = credentialId ? outsideOneLine(credentialId) : null;
  const key = id ? outside`This profile's key (credential ${id})` : outside`This profile's key`;
  const keyMidSentence = id ? outside`this profile's key (credential ${id})` : outside`this profile's key`;
  const credentialPath = outsidePath(paths.credentialPath);
  const logout = outsideOneLine(logoutCommandLine(paths.profileSlug));
  const userRevokes = outside`ask the user to revoke ${id ? outside`credential ${id}` : "this agent's key"} in the token list on the agent's External setup card, then run \`${logout}\` again to remove the file.`;
  switch (outcome) {
    case "not_self_revocable":
      return {
        code: "credential_not_self_revocable",
        message: outside`${key} is managed by the system that issued it and cannot revoke itself. It is still active; ${credentialPath} was kept.`,
        suggestedNextAction: outside`To log out anyway, ${userRevokes}`,
      };
    case "unsupported":
      return {
        code: "UNSUPPORTED_BY_SERVER",
        message: outside`This server cannot revoke a key from the CLI yet. ${key} is still active; ${credentialPath} was kept.`,
        suggestedNextAction: outside`To log out anyway, ${userRevokes}`,
      };
    case "failed":
    default:
      return {
        code: "CREDENTIAL_REVOKE_FAILED",
        message: outside`Could not revoke ${keyMidSentence}: network or server error. It may still be active; ${credentialPath} was kept.`,
        suggestedNextAction: outside`Retry \`${logout}\` when the server is reachable. If it keeps failing, ${userRevokes}`,
      };
  }
}

export const agentTokenStdinGuidance ="Pipe the agent token from your secret manager or redirect an existing token file into this command: raft agent login --server <url> --agent <agentId> --profile-slug <slug> < /path/to/agent-token";

export const formatAgentTokenPrompt = axSurface(
  "Hidden terminal prompt or non-TTY stdin guidance for an existing agent token.",
  (terminal = true): string => terminal
    ? "Agent token (input hidden): "
    : `No interactive terminal (TTY). Reading the agent token from stdin. ${agentTokenStdinGuidance}\n`,
  { examples: [{ args: [] }, { title: "non-TTY stdin", args: [false] }] },
);

export const formatBridgeRecovered = axSurface(
  "Bridge recovery diagnostic after transient failures.",
  (consecutiveFailures: number): string => {
  return (`bridge: recovered after ${consecutiveFailures} transient failure(s); bridge resumed.\n`);
},
  {
    examples: [{ args: [3] }],
  },
);

export const formatBridgeStreamFallback = axSurface(
  "Bridge wake-stream unavailable, polling fallback diagnostic.",
  (): string => {
  return (`bridge: wake-hint stream unavailable; falling back to polling.\n`);
},
  {
    examples: [{ args: [] }],
  },
);

export const formatBridgeTransientFailure = axSurface(
  "Bridge transient-failure retry diagnostic with backoff.",
  (
  errorCode: string,
  message: string,
  consecutiveFailures: number,
  delayMs: number,
): string => {
  return (
    `bridge: transient failure (${errorCode}: ${foldAgentOneLineText(message)}); retry #${consecutiveFailures} in ${Math.round(delayMs / 1000)}s. Pending wakes are not lost; \`raft inbox check\` still works directly.\n`
  );
},
  {
    examples: [{ args: ["SERVER_5XX", "boom", 2, 4000] }],
  },
);

// `raft agent state-history` (stateHistory.ts, #wg-rbac:#142).

/** A time as the Server writes one (ISO 8601, UTC). The reply's lines and its next command print no other. */
const STATE_HISTORY_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const STATE_HISTORY_STATE_RE = /^[a-z_]{1,32}$/;

/**
 * The frames writing: every line is Raft's own, so each value on it is of a
 * closed type or is `?`. The name is printed as a handle; a time as the Server
 * writes one; a state as a lower-case word. The command that reads on is
 * printed only when every value in it is one of these.
 */
function formatAgentStateHistoryFrames(data: AgentApiAgentStateHistoryResponse): string {
  const time = (value: unknown): string | null => (typeof value === "string" && STATE_HISTORY_TIME_RE.test(value) ? value : null);
  const handle = agentRowHandle(data.agent.name);
  const who = handle ?? AGENT_ROW_UNPRINTABLE;
  const from = time(data.from);
  const to = time(data.to);
  const window = `from ${from ?? AGENT_ROW_UNPRINTABLE} to ${to ?? AGENT_ROW_UNPRINTABLE}`;
  const head = data.events.length === 0
    ? `${who}: no state changes ${window}.`
    : `${who}: ${data.events.length} state change${data.events.length === 1 ? "" : "s"} ${window}, oldest first:`;
  const lines = [head, ...data.events.map((event) => `${time(event.at) ?? AGENT_ROW_UNPRINTABLE}  ${typeof event.state === "string" && STATE_HISTORY_STATE_RE.test(event.state) ? event.state : AGENT_ROW_UNPRINTABLE}`)];
  if (data.truncated) {
    const last = data.events[data.events.length - 1];
    const since = last ? time(last.at) : from;
    lines.push(handle && since && to
      ? `More in this window: raft agent state-history ${handle} --since ${since} --until ${to}`
      // No command it can print. It points at "the last time above" only when that time printed as a time, not as `?`.
      : last && since
        ? "More in this window: read again with --since set to the last time above."
        : "More in this window.");
  }
  return `${lines.join("\n")}\n`;
}
export const formatAgentStateHistory = axSurface(
  "Reply of `raft agent state-history`: another agent's state changes in the window, oldest first, one `<time>  <state>` line each; when the Server left some out, the command that reads on.",
  (data: AgentApiAgentStateHistoryResponse, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string => {
    if (frames) return formatAgentStateHistoryFrames(data);
    const name = foldAgentOneLineText(data.agent.name);
    const head = data.events.length === 0
      ? `@${name}: no state changes from ${data.from} to ${data.to}.`
      : `@${name}: ${data.events.length} state change${data.events.length === 1 ? "" : "s"} from ${data.from} to ${data.to}, oldest first:`;
    const lines = [head, ...data.events.map((event) => `${event.at}  ${event.state}`)];
    if (data.truncated) {
      const last = data.events[data.events.length - 1];
      lines.push(`More in this window: raft agent state-history @${name} --since ${last?.at ?? data.from} --until ${data.to}`);
    }
    return `${lines.join("\n")}\n`;
  },
  {
    examples: [
      {
        title: "three changes",
        args: [{
          agent: { name: "builder" },
          from: "2026-12-03T09:00:00.000Z",
          to: "2026-12-04T09:00:00.000Z",
          events: [
            { state: "online", at: "2026-12-03T22:01:10.000Z" },
            { state: "working", at: "2026-12-03T22:01:12.000Z" },
            { state: "offline", at: "2026-12-04T01:30:00.000Z" },
          ],
          truncated: false,
        }],
      },
      { title: "nothing in the window", args: [{ agent: { name: "builder" }, from: "2026-12-04T03:00:00.000Z", to: "2026-12-04T09:00:00.000Z", events: [], truncated: false }] },
    ],
  },
);
