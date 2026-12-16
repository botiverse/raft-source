/**
 * Ordinary login accepts an existing sk_agent_* through a hidden prompt or
 * stdin, verifies its identity, and atomically saves a mode-0600 profile.
 * It does not request device authorization or mint another credential.
 * Explicit `login start` / `login wait` are the browser flow: `start` asks
 * the server for an `agent_key` grant, a person approves it and picks the
 * agent, and `wait` saves the `sk_agent_*` the token poll returns, then has
 * the key the profile held before revoke itself. `--agent` is optional there:
 * without it the profile is named after the picked agent, and a profile of
 * that name held by another agent or server is never overwritten. No user session is
 * requested or kept on that path. `raft agent logout` (logout.ts) revokes the
 * profile's key the same way and removes the file.
 * `login status` verifies an existing profile. Subsequent commands select
 * it with `raft --profile <slug>` or RAFT_PROFILE. Tokens are never printed.
 */

import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

import type { Command } from "commander";
import { undiciFetch } from "../../proxy";

import {
  authorizeDeviceCode,
  DEFAULT_DEVICE_LOGIN_CLIENT_NAME,
  DeviceCodeLoginError,
  describeDeviceCodeLoginError,
  pollAgentKey,
  type AgentKeyCredential,
  type AgentKeyGrantRequest,
  type AgentKeyTokenResult,
  type DeviceAuthorization,
} from "../../agentLogin/deviceAuthClient";
import { resolveProfileDir } from "../../auth/env";
import { forgetCredentialRefusal } from "../../state/credentialRefusalMemory";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { cliError, listedCliErrorCode, serverRefusalCode } from "../../core/errors";
import { NL, writeDiagnostic, writeText } from "../../core/renderer";
import {
  formatAlreadyLoggedIn,
  formatAgentTokenPrompt,
  agentTokenStdinGuidance,
  formatAuthorizedLoginReport,
  formatCredentialRemintNotice,
  formatLoginStateMissing,
  formatLoginStatus,
  formatStartHandoff,
  startCommandLine,
  waitCommandLine,
  type LoginProfilePaths as ProfilePaths,
  type PreviousKeyOutcome,
} from "./_format";
import { selfRevokeAgentKey } from "../../agentLogin/selfRevoke";
import { agentLoginClaimCommand } from "./loginClaim";
import { foldAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";
import { outside, outsideOneLine, outsidePath } from "../../core/outsideText";

// Re-export for existing test imports; canonical home is agent/_format.ts.
export { formatAuthorizedLoginReport } from "./_format";

export interface AgentCredentialResponse {
  credentialId: string;
  apiKey: string;
  scopes: string[];
  agentId: string;
  agentName: string;
  serverId: string;
}

interface MintErrorDetail {
  message: string;
  suggestedNextAction?: string;
}



interface BaseLoginOptions {
  server: string;
  /** Required for a token login and `status`; optional for `start` / `wait` (the user picks on the page). */
  agent?: string;
  profileSlug?: string;
  profileDir?: string;
}

// Client-side safety ceiling for `login wait` polling. The server enforces
// the real expiry (returns `expired_token` once the device_code dies); this
// only bounds how long `wait` blocks if the server never resolves.
const WAIT_MAX_POLL_MS = 15 * 60 * 1000;

const SERVER_OPTION = {
  flags: "--server <url>",
  description: "Raft server base URL, e.g. https://app.raft.build",
} as const;
const AGENT_OPTION = {
  flags: "--agent <agentId>",
  description: "Agent id to log in as",
} as const;
const AGENT_PICK_OPTION = {
  flags: "--agent <agentId>",
  description:
    "Agent id to log in as (optional: without it the user picks the agent on the approval page and the profile is saved under that agent's id)",
} as const;
const CLIENT_NAME_OPTION = {
  flags: "--client-name <label>",
  description: "Human-readable label shown on the web approval page",
} as const;
const PROFILE_SLUG_OPTION = {
  flags: "--profile-slug <slug>",
  description:
    "Slug to save the new profile under (defaults to the agent id, or the picked agent's id). Distinct from root `raft --profile`, which selects an existing profile to use.",
} as const;
const PROFILE_DIR_OPTION = {
  flags: "--profile-dir <path>",
  description:
    "Override the profile directory root (default resolution uses the managed Raft home when present, otherwise the local profile store)",
} as const;
const DEVICE_CODE_OPTION = {
  flags: "--device-code <code>",
  description: "The device_code returned by `raft agent login start`",
} as const;

/**
 * Commander (without positional-options mode) lets the PARENT `login`
 * command consume any flag it also declares — even when the flag is written
 * after the subcommand: `raft agent login start --server x` binds `--server`
 * to `login`, and `start`'s own options object arrives empty, failing
 * validation with a misleading "--server is required" (task #61, field
 * repro by xxchan on @slock-ai/cli 0.0.4). `optsWithGlobals()` merges the
 * full parent chain with local values taking precedence, so the subcommand
 * sees the flag wherever the user wrote it. Same root-shadow class as the
 * `--profile` contract pinned in login.test.ts — one level down.
 */
export function mergeParentLoginOpts<T extends object>(options: T, command?: Command): T {
  if (command && typeof command.optsWithGlobals === "function") {
    return { ...command.optsWithGlobals(), ...options } as T;
  }
  return options;
}

// ---------------------------------------------------------------------------
// `raft agent login` — direct existing-token login
// ---------------------------------------------------------------------------

export const agentLoginCommand = defineCommand(
  {
    name: "login",
    description: "Log in with an existing agent token (hidden prompt or stdin). No browser approval required.",
    helpAfter: `
Token input:
  With a terminal, paste the token at the hidden prompt.
  Without a TTY, pipe the token from your secret manager or redirect an existing token file:
    raft agent login --server <url> --agent <agentId> --profile-slug <slug> < /path/to/agent-token
  stdin supplies one token on its first line. Do not put the token in command arguments.
`,
    options: [
      SERVER_OPTION,
      AGENT_OPTION,
      CLIENT_NAME_OPTION,
      PROFILE_SLUG_OPTION,
      PROFILE_DIR_OPTION,
    ],
  },
  async (ctx, rawOptions: BaseLoginOptions & { clientName?: string }) => {
    const options = { ...rawOptions, agent: requireServerAgent(rawOptions) };
    const paths = resolveProfilePaths(options);

    // Idempotency: re-running login on an existing profile verifies the
    // credential against the server rather than failing blindly (SHA-V0-006C).
    const idempotent = await handleExistingCredential(ctx, options, paths);
    if (idempotent === "handled") return;

    const apiKey = await readAgentToken(ctx);
    let response;
    try {
      response = await undiciFetch(`${options.server.replace(/\/+$/, "")}/internal/agent-api/`, {
        headers: { authorization: `Bearer ${apiKey}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw cliError(undefined, "Could not verify the token with this server. The profile was not changed.");
    }
    if (!response.ok) {
      throw cliError(
        undefined,
        "The server did not accept the token. The profile was not changed.",
      );
    }
    const identity = await safeJson(response) as Partial<AgentCredentialResponse> | null;
    if (!identity || typeof identity.agentId !== "string" || typeof identity.agentName !== "string"
      || typeof identity.serverId !== "string" || !identity.serverId
      || typeof identity.credentialId !== "string" || !identity.credentialId
      || !Array.isArray(identity.scopes) || !identity.scopes.every((scope) => typeof scope === "string")) {
      throw cliError(undefined, "The server returned an invalid identity response. The profile was not changed.");
    }
    if (identity.agentId !== options.agent) {
      throw cliError(undefined, "This token belongs to a different agent. The profile was not changed.");
    }
    await persistCredential(ctx, options, { ...identity, apiKey } as AgentCredentialResponse, paths);
  },
);

/** Never accept a bearer in argv or echo it, including readline's TTY redraws. */
async function readAgentToken(ctx: CommandContext): Promise<string> {
  const input = ctx.io.stdin;
  if (!input) throw cliError(undefined, `No token input is available. ${agentTokenStdinGuidance}`);
  const terminal = Boolean((input as NodeJS.ReadStream).isTTY);
  writeDiagnostic(ctx.io, formatAgentTokenPrompt(terminal));
  const muted = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const reader = createInterface({ input, output: muted, terminal });
  const token = await new Promise<string>((resolve, reject) => {
    reader.once("line", (line) => { resolve(line.trim()); reader.close(); });
    reader.once("close", () => resolve(""));
    reader.once("SIGINT", () => { reader.close(); });
    input.once("error", onError);
    function onError() { reject(cliError(undefined, "Could not read an agent token.")); reader.close(); }
    reader.once("close", () => input.removeListener("error", onError));
  });
  if (terminal) writeDiagnostic(ctx.io, NL);
  if (!token) {
    throw cliError(undefined, terminal
      ? "No agent token was entered. Run login again and paste the token at the hidden prompt."
      : `No agent token was received on stdin. ${agentTokenStdinGuidance}`);
  }
  if (!/^sk_agent_[A-Za-z0-9_-]+$/.test(token) || token.length > 4096) {
    throw cliError(undefined, "Enter a valid agent token from the External Agent setup page.");
  }
  return token;
}

// ---------------------------------------------------------------------------
// `raft agent login start` — nonblocking handoff
// ---------------------------------------------------------------------------

export const agentLoginStartCommand = defineCommand(
  {
    name: "start",
    description:
      "Ask for an agent key through browser approval and print the handoff, then exit (does not wait for approval).",
    options: [SERVER_OPTION, AGENT_PICK_OPTION, CLIENT_NAME_OPTION, PROFILE_SLUG_OPTION, PROFILE_DIR_OPTION],
  },
  async (ctx, rawOptions: BaseLoginOptions & { clientName?: string }, command?: Command) => {
    const options = mergeParentLoginOpts(rawOptions, command);
    validateServerOptionalAgent(options);
    // Without --agent (and --profile-slug) the profile is named after the
    // agent the user picks, known only once `wait` has the key.
    const named = options.agent ?? options.profileSlug;
    const paths = named ? resolveProfilePaths({ ...options, agent: named }) : null;

    let authorization: DeviceAuthorization;
    try {
      authorization = await authorizeDeviceCode({
        serverUrl: options.server,
        ...(options.clientName ? { clientName: options.clientName } : {}),
        grant: agentKeyGrantRequest(options),
      });
    } catch (err) {
      throw asCliError(err);
    }

    writeText(ctx.io, formatStartHandoff(authorization, options, paths));
  },
);

// ---------------------------------------------------------------------------
// `raft agent login wait` — resume polling + save the issued agent key
// ---------------------------------------------------------------------------

export const agentLoginWaitCommand = defineCommand(
  {
    name: "wait",
    description:
      "Wait for the user to approve a `login start` request, then save the agent key it gives.",
    options: [SERVER_OPTION, AGENT_PICK_OPTION, DEVICE_CODE_OPTION, PROFILE_SLUG_OPTION, PROFILE_DIR_OPTION],
  },
  async (ctx, rawOptions: BaseLoginOptions & { deviceCode: string }, command?: Command) => {
    const asked = mergeParentLoginOpts(rawOptions, command);
    validateServerOptionalAgent(asked);
    if (!asked.deviceCode?.trim()) {
      throw cliError("INVALID_ARG", "--device-code is required (the value printed by `raft agent login start`).");
    }

    let answer: AgentKeyTokenResult;
    try {
      answer = await pollAgentKey({
        serverUrl: asked.server,
        deviceCode: asked.deviceCode,
        pollIntervalMs: 5000,
        deadlineMs: Date.now() + WAIT_MAX_POLL_MS,
      });
    } catch (err) {
      throw asCliError(err);
    }

    if (answer.kind === "legacy_session") {
      // A server older than one-time grants ignored the grant and answered
      // with a device session: mint with it as before (rotating this
      // profile's key), then drop it. It is never written or signed out on
      // the server: revoking it revokes the credential it just minted
      // (server deviceSessionKeys.ts).
      if (!asked.agent) {
        // Such a server cannot let the person pick: nothing to mint for.
        throw cliError(
          undefined,
          "This server is older than agent-key approval, so the user could not pick the agent on the page. Nothing was saved.",
          { suggestedNextAction: `Get the agent's id from its External setup card in Raft, then run \`raft agent login start --server ${asked.server} --agent <id>\`.` },
        );
      }
      const options = { ...asked, agent: asked.agent };
      await mintAndPersist(ctx, options, answer.session.accessToken, resolveProfilePaths(options));
      return;
    }

    const { credential } = answer;
    const agentName = foldAgentOneLineText(credential.agentName);
    // The server's agent id may become the profile's slug (a path) and is
    // printed in commands: only an id is taken.
    if (!UUID_RE.test(credential.agentId)) {
      const newKey = await revokeNewKey(ctx, asked.server, credential);
      throw cliError(undefined, `The server's answer did not name a valid agent id, so the key was not saved. ${newKey}`, {
        suggestedNextAction: `Run the login again: \`raft agent login start --server ${asked.server}${asked.agent ? ` --agent ${asked.agent}` : ""}\`.`,
      });
    }
    // Without --agent the key is for the agent the user picked, and the
    // profile is named after it unless --profile-slug named one.
    const options = { ...asked, agent: asked.agent ?? credential.agentId };
    const paths = resolveProfilePaths(options);
    // The person picks the agent on the approval page; `--agent` only asks.
    // A key for another agent never lands in this profile, and revokes itself.
    if (credential.agentId.toLowerCase() !== options.agent.toLowerCase()) {
      const newKey = await revokeNewKey(ctx, options.server, credential);
      throw cliError(
        undefined,
        `The approval gave a key for a different agent ('${agentName}'), not ${options.agent}. The profile was not changed. ${newKey}`,
        {
          suggestedNextAction: `Run \`${startCommandLine(options, paths)}\` and have the user pick agent ${options.agent} on the approval page.`,
        },
      );
    }
    // Never overwrite a profile that belongs to another agent or server
    // (#wg-device-auth:#1), with or without --agent.
    const holder = await profileHeldByAnother(paths.credentialPath, options);
    if (holder) await refuseProfileHeldByAnother(ctx, options, credential, paths, holder);
    // The grant cannot rotate. Once the new key is saved, the key this
    // profile held revokes itself (it is the bearer, so only it can end);
    // the report says once what became of it. A failed revoke never fails
    // the login: the new key stays saved and the user is asked to revoke.
    const previous = await readReplaceableCredential(paths.credentialPath, options);
    const replaced = previous && previous.credentialId !== credential.credentialId ? previous : null;
    await writeCredentialFile(options, credential, paths);
    let previousKey: { credentialId: string; outcome: PreviousKeyOutcome } | undefined;
    if (replaced) {
      const outcome = replaced.apiKey && replaced.apiKey !== credential.apiKey
        ? await selfRevokeAgentKey(ctx, {
          serverUrl: replaced.serverUrl,
          agentId: replaced.agentId,
          serverId: replaced.serverId,
          apiKey: replaced.apiKey,
        })
        : "failed";
      previousKey = {
        credentialId: replaced.credentialId,
        outcome: outcome === "revoked" || outcome === "already_inactive" ? outcome : "still_active",
      };
    }
    writeAuthorizedLoginReport(ctx, options, credential, paths, previousKey);
  },
);

/**
 * The `agent_key` grant `login start` asks for. `agentId` is sent only when
 * it is a UUID (the server refuses anything else); the approval page shows
 * the machine fields as this machine's own account of itself.
 */
function agentKeyGrantRequest(options: { agent?: string; clientName?: string }): AgentKeyGrantRequest {
  const label = (value: string): string | null => value.trim().slice(0, 200) || null;
  return {
    kind: "agent_key",
    machineName: label(options.clientName ?? "") ?? DEFAULT_DEVICE_LOGIN_CLIENT_NAME,
    hostname: label(osHostname()),
    os: process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : process.platform === "linux" ? "Linux" : process.platform,
    ...(options.agent && UUID_RE.test(options.agent) ? { agentId: options.agent } : {}),
  };
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// `raft agent login status` — classify the existing profile credential
// ---------------------------------------------------------------------------

export const agentLoginStatusCommand = defineCommand(
  {
    name: "status",
    description: "Report whether the local profile credential is usable, expired, or needs re-login.",
    options: [SERVER_OPTION, AGENT_OPTION, PROFILE_SLUG_OPTION, PROFILE_DIR_OPTION],
  },
  async (ctx, rawOptions: BaseLoginOptions, command?: Command) => {
    const merged = mergeParentLoginOpts(rawOptions, command);
    const options = { ...merged, agent: requireServerAgent(merged, "status") };
    const paths = resolveProfilePaths(options);

    if (!(await profileFileExists(paths.credentialPath))) {
      writeText(ctx.io, formatLoginStateMissing(options, paths));
      return;
    }

    const outcome = await tryIdempotentLogin(paths.credentialPath, options);
    writeText(ctx.io, formatLoginStatus(outcome, options, paths));
  },
);

export function registerAgentLoginCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, agentLoginCommand, runtimeOptions);
  const loginCmd = parent.commands.find((c) => c.name() === "login");
  if (!loginCmd) {
    throw new Error("internal: `login` command was not registered before attaching subcommands");
  }
  registerCliCommand(loginCmd, agentLoginStartCommand, runtimeOptions);
  registerCliCommand(loginCmd, agentLoginWaitCommand, runtimeOptions);
  registerCliCommand(loginCmd, agentLoginStatusCommand, runtimeOptions);
  registerCliCommand(loginCmd, agentLoginClaimCommand, runtimeOptions);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** The next step when the agent id is unknown or wrong: let the user pick it on the approval page. */
function pickAgentHint(server: string): string {
  return `Leave out --agent and run \`raft agent login start --server ${server}\`: the user picks the agent on the approval page, and the profile is saved under that agent's id.`;
}

/** `start` / `wait`: --server required; --agent optional, but checked when given. */
function validateServerOptionalAgent(options: { server: string; agent?: string }): void {
  if (!options.server?.trim()) {
    throw cliError("INVALID_ARG", "--server is required");
  }
  if (options.agent === undefined) return;
  if (!options.agent.trim()) {
    throw cliError(undefined, "--agent must not be empty.", { suggestedNextAction: pickAgentHint(options.server) });
  }
  // Catches the most common operator confusion (passing a handle / channel
  // name / URL where the server expects an agent id) before any browser step.
  const invalidShape = describeInvalidAgentIdShape(options.agent);
  if (invalidShape) {
    throw cliError(undefined, invalidShape, { suggestedNextAction: pickAgentHint(options.server) });
  }
}

/**
 * A token login and `status`: --server and --agent are both required. `status`
 * checks a login that exists, so its next step names the id, not a new login.
 */
function requireServerAgent(options: { server: string; agent?: string }, command: "login" | "status" = "login"): string {
  validateServerOptionalAgent(options);
  if (options.agent === undefined) {
    throw cliError(undefined, "--agent <agentId> is required here.", {
      suggestedNextAction: command === "status"
        ? `Pass the agent's id: \`raft agent login status --server ${options.server} --agent <id>\` (the id is on the agent's External setup card in Raft).`
        : pickAgentHint(options.server),
    });
  }
  return options.agent;
}

/**
 * `login wait` without --agent: what already holds the profile the picked
 * agent's key would be saved to, when it is not that agent on this server
 * (another agent, another server, or a file that cannot be read as a
 * profile). Null when the profile is free or already this agent's.
 */
async function profileHeldByAnother(
  credentialPath: string,
  options: { server: string; agent: string },
): Promise<{ agentName: string | null } | null> {
  if (!(await profileFileExists(credentialPath))) return null;
  let credential: { agentId?: unknown; agentName?: unknown; serverUrl?: unknown };
  try {
    credential = JSON.parse(await readFile(credentialPath, "utf-8"));
  } catch {
    return { agentName: null };
  }
  const sameServer = typeof credential?.serverUrl === "string"
    && credential.serverUrl.replace(/\/+$/, "") === options.server.replace(/\/+$/, "");
  if (typeof credential?.agentId === "string" && credential.agentId.toLowerCase() === options.agent.toLowerCase() && sameServer) return null;
  return { agentName: typeof credential?.agentName === "string" && credential.agentName ? foldAgentOneLineText(credential.agentName) : null };
}

/**
 * Never overwrite another agent's profile (#wg-device-auth:#1): the new key
 * is not saved, it revokes itself (it is the bearer, so only it can), and
 * the error asks for an explicit --profile-slug / --agent.
 */
async function refuseProfileHeldByAnother(
  ctx: CommandContext,
  options: { server: string; agent: string; profileDir?: string },
  credential: AgentKeyCredential,
  paths: ProfilePaths,
  holder: { agentName: string | null },
): Promise<never> {
  const newKey = await revokeNewKey(ctx, options.server, credential);
  const heldBy = holder.agentName ? `agent '${holder.agentName}'` : "a different agent or server";
  // A directory not named after the slug (--profile-dir, RAFT_PROFILE_DIR)
  // stays the same whatever the slug: another directory is the fix there.
  const fixedDir = options.profileDir ?? process.env.RAFT_PROFILE_DIR ?? process.env.SLOCK_PROFILE_DIR;
  const where = fixedDir ? "--profile-dir <another-dir>" : "--profile-slug <new-slug>";
  const what = fixedDir ? "a profile directory no other agent uses" : "a profile slug no other agent uses";
  throw cliError(
    undefined,
    outside`Profile '${paths.profileSlug}' already belongs to ${heldBy} (${outsidePath(paths.credentialPath)}); it was not changed. ${newKey}`,
    {
      suggestedNextAction: `Run \`raft agent login start --server ${options.server} --agent ${credential.agentId} ${where}\` with ${what}, and have the user pick '${foldAgentOneLineText(credential.agentName)}' again.`,
    },
  );
}

/** A key `wait` will not save revokes itself (only its bearer can); the sentence says what became of it. */
async function revokeNewKey(ctx: CommandContext, server: string, credential: AgentKeyCredential): Promise<string> {
  const outcome = await selfRevokeAgentKey(ctx, {
    serverUrl: server,
    agentId: credential.agentId,
    serverId: credential.serverId,
    apiKey: credential.apiKey,
  });
  const name = foldAgentOneLineText(credential.agentName);
  return outcome === "revoked" || outcome === "already_inactive"
    ? `The new key for '${name}' was revoked.`
    : `The new key for '${name}' is still active: ask the user to revoke it in the token list on the agent's External setup card.`;
}

export function resolveProfilePaths(options: BaseLoginOptions & { agent: string }): ProfilePaths {
  // Share the same resolver auth/env.ts uses so a login write at path X is
  // always read back at path X. Honors SLOCK_HOME isolation.
  const profileSlug = options.profileSlug ?? options.agent;
  const profileDir = options.profileDir ?? resolveProfileDir(profileSlug);
  const credentialPath = path.join(profileDir, "credential.json");
  return { profileSlug, profileDir, credentialPath };
}

/**
 * Idempotency gate shared by the one-shot path. Returns "handled" when the
 * caller should stop (already logged in, or a fatal mismatch/unverified was
 * thrown); returns "continue" when a replacement token is needed.
 */
async function handleExistingCredential(
  ctx: CommandContext,
  options: { server: string; agent: string; profileSlug?: string; profileDir?: string },
  paths: ProfilePaths,
): Promise<"handled" | "continue"> {
  if (!(await profileFileExists(paths.credentialPath))) {
    return "continue";
  }
  const outcome = await tryIdempotentLogin(paths.credentialPath, options);
  if (outcome === "already_logged_in") {
    writeText(ctx.io, formatAlreadyLoggedIn(paths.profileSlug));
    return "handled";
  }
  if (outcome === "mismatch") {
    throw cliError(
      undefined,
      // The path may come from RAFT_PROFILE_DIR.
      outside`Profile '${paths.profileSlug}' is already bound to a different agent or server at ${outsidePath(paths.credentialPath)}.`,
      {
        suggestedNextAction: `Use a different \`--profile-slug <slug>\` to save another agent's token.`,
      },
    );
  }
  if (outcome === "unverified") {
    throw cliError(
      undefined,
      `Could not verify the existing credential for profile '${paths.profileSlug}' because the server is unreachable.`,
      {
        suggestedNextAction: `The existing credential may still be valid. Retry when the server is reachable.`,
      },
    );
  }
  // "expired" or "invalid" → accept an explicitly supplied replacement.
  writeDiagnostic(ctx.io, formatCredentialRemintNotice(paths.profileSlug));
  return "continue";
}

/**
 * The credential id this profile already holds for the same agent + server,
 * or null. Re-login rotates it: the server revokes it in the same
 * transaction that mints the replacement, so a profile never leaves an
 * orphaned active credential behind. Credentials of other profiles/devices
 * are untouched.
 */
export async function readReplaceableCredentialId(
  credentialPath: string,
  options: { server: string; agent: string },
): Promise<string | null> {
  return (await readReplaceableCredential(credentialPath, options))?.credentialId ?? null;
}

/**
 * The credential this profile already holds for the same agent + server
 * (id, and the key `login wait` revokes it with), or null.
 */
async function readReplaceableCredential(
  credentialPath: string,
  options: { server: string; agent: string },
): Promise<{ credentialId: string; apiKey: string | null; agentId: string; serverUrl: string; serverId: string | null } | null> {
  let credential: { agentId?: unknown; serverUrl?: unknown; serverId?: unknown; credentialId?: unknown; apiKey?: unknown };
  try {
    credential = JSON.parse(await readFile(credentialPath, "utf-8"));
  } catch {
    return null;
  }
  if (!credential || typeof credential !== "object") return null;
  const sameServer = typeof credential.serverUrl === "string"
    && credential.serverUrl.replace(/\/+$/, "") === options.server.replace(/\/+$/, "");
  if (credential.agentId !== options.agent || !sameServer) return null;
  if (typeof credential.credentialId !== "string" || !credential.credentialId) return null;
  return {
    credentialId: credential.credentialId,
    apiKey: typeof credential.apiKey === "string" && credential.apiKey ? credential.apiKey : null,
    agentId: options.agent,
    serverUrl: credential.serverUrl as string,
    serverId: typeof credential.serverId === "string" && credential.serverId ? credential.serverId : null,
  };
}

/**
 * `login wait` against a server older than one-time grants: mint using the
 * device session it answered with, then save.
 * Mints with the server's least-privilege default scopes.
 */
async function mintAndPersist(
  ctx: CommandContext,
  options: { server: string; agent: string },
  accessToken: string,
  paths: ProfilePaths,
): Promise<void> {
  const replacesCredentialId = await readReplaceableCredentialId(paths.credentialPath, options);
  // No X-Server-Id header — the route derives server context from the agent
  // row (CLI resource-explicit invariant, see #proj-runtime:3d515727).
  const mintRes = await undiciFetch(
    `${options.server.replace(/\/+$/, "")}/api/agents/${encodeURIComponent(options.agent)}/credentials`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(replacesCredentialId ? { replacesCredentialId } : {}),
    },
  );
  if (!mintRes.ok) {
    const body = (await safeJson(mintRes)) as { code?: string; error?: string } | null;
    const code = body?.code ?? `mint_failed_${mintRes.status}`;
    const detail = describeMintError(code, options.server);
    throw cliError(
      serverRefusalCode(body?.code),
      detail?.message ?? body?.error ?? `Failed to mint agent credential (status ${mintRes.status}).`,
      detail?.suggestedNextAction ? { suggestedNextAction: detail.suggestedNextAction } : undefined,
    );
  }
  const minted = (await mintRes.json()) as AgentCredentialResponse;
  if (!minted.apiKey || !minted.agentId || !minted.serverId) {
    throw cliError(undefined, "Server mint response was missing apiKey / agentId / serverId.");
  }

  await persistCredential(ctx, options, minted, paths);
}

async function persistCredential(
  ctx: CommandContext,
  options: { server: string },
  minted: AgentCredentialResponse,
  paths: ProfilePaths,
): Promise<void> {
  await writeCredentialFile(options, minted, paths);
  writeAuthorizedLoginReport(ctx, options, minted, paths);
}

/** Atomically replace the profile's credential.json (mode 0600). */
export async function writeCredentialFile(
  options: { server: string },
  minted: AgentCredentialResponse,
  paths: ProfilePaths,
): Promise<void> {
  await mkdir(paths.profileDir, { recursive: true, mode: 0o700 });
  const tempDir = await mkdtemp(path.join(paths.profileDir, ".credential-"));
  try {
    await writeFile(
      path.join(tempDir, "credential.json"),
      JSON.stringify({
        schemaVersion: 1,
        serverUrl: options.server,
        agentId: minted.agentId,
        agentName: minted.agentName,
        serverId: minted.serverId,
        credentialId: minted.credentialId,
        scopes: minted.scopes,
        apiKey: minted.apiKey,
        createdAt: new Date().toISOString(),
      }, null, 2) + "\n",
      { mode: 0o600 },
    );
    await rename(path.join(tempDir, "credential.json"), paths.credentialPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function writeAuthorizedLoginReport(
  ctx: CommandContext,
  options: { server: string },
  minted: AgentCredentialResponse,
  paths: ProfilePaths,
  previousKey?: { credentialId: string; outcome: PreviousKeyOutcome },
): void {
  // Authorized report — never print the apiKey. Point the agent at the
  // running-reference guide (SHA-V0-006C / 007). The report is read by two
  // audiences (one-shot login = human at a terminal; login wait = usually an
  // agent session), so the Next lines address both explicitly (xxchan,
  // task #63) — both keep the grep-stable `Next` prefix.
  writeText(ctx.io, formatAuthorizedLoginReport({
    agentName: minted.agentName,
    server: options.server,
    credentialPath: paths.credentialPath,
    profileSlug: paths.profileSlug,
    ...(previousKey ? { previousKey } : {}),
  }));
}

function asCliError(err: unknown): Error {
  if (err instanceof DeviceCodeLoginError) {
    // The sentence may hold a code the Server sent that the CLI has no words for: one line of it.
    return cliError(listedCliErrorCode(err.code), outside`${outsideOneLine(err.message)}`, { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function safeJson(res: { json: () => Promise<unknown> }): Promise<unknown | null> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Run only when a credential file already exists. Reads the local profile,
 * checks identity match, and validates the credential against the server.
 *
 * Returns:
 * - "already_logged_in" — identity matches + server confirms credential is valid.
 * - "mismatch"          — identity mismatch (different agent/server); slug keeps its identity.
 * - "expired"           — identity matches but credential is revoked/expired on the server.
 * - "unverified"        — could not reach the server to decide (network / 5xx / unparsable 200).
 * - "invalid"           — credential file is malformed or missing key fields.
 */
async function tryIdempotentLogin(
  credentialPath: string,
  options: { server: string; agent: string },
): Promise<"already_logged_in" | "mismatch" | "expired" | "unverified" | "invalid"> {
  let credential: { agentId?: unknown; serverUrl?: unknown; serverId?: unknown; apiKey?: unknown };
  try {
    const raw = await readFile(credentialPath, "utf-8");
    credential = JSON.parse(raw);
  } catch {
    return "invalid";
  }

  const localAgentId = typeof credential.agentId === "string" ? credential.agentId : "";
  const localApiKey = typeof credential.apiKey === "string" ? credential.apiKey : "";
  const localServerUrl = typeof credential.serverUrl === "string" ? credential.serverUrl : "";
  const localServerId = typeof credential.serverId === "string" ? credential.serverId : "";
  const targetServer = options.server.replace(/\/+$/, "");

  // Identity mismatch: slug keeps its existing identity, don't silently switch.
  if (localAgentId && localAgentId !== options.agent) {
    return "mismatch";
  }
  if (localServerUrl && localServerUrl.replace(/\/+$/, "") !== targetServer) {
    return "mismatch";
  }

  // Missing key fields: can't validate, treat as invalid.
  if (!localAgentId || !localApiKey || !localServerUrl) {
    return "invalid";
  }

  // Validate this exact credential against the server. Use the agent-api
  // whoami endpoint so the server derives the bound agent/credential from
  // the bearer token — proves this specific apiKey is still valid, not
  // just that the agent has some active credential (Ray, msg=8d5e77b7).
  try {
    const whoamiRes = await undiciFetch(`${targetServer}/internal/agent-api/`, {
      headers: { authorization: `Bearer ${localApiKey}` },
    });
    if (whoamiRes.ok) {
      const body = (await safeJson(whoamiRes)) as { agentId?: string; serverId?: string } | null;
      if (!body) {
        // 200 but body unparseable → server-side issue, retryable.
        return "unverified";
      }
      if (body.agentId === localAgentId && (body.serverId === localServerId || !localServerId)) {
        // The Server took this key: a refusal another `raft` process
        // remembered for it no longer holds (#proj-o11y:#47).
        forgetCredentialRefusal(localAgentId, localApiKey);
        return "already_logged_in";
      }
      // 200 but identity mismatch — the apiKey resolves to a different
      // identity than the local file claims. Treat as conflict, not expired.
      return "mismatch";
    }
    // 401 / 403 → credential is explicitly invalid/revoked/expired.
    // refusal-ok: a 401 is the honest "this key is not taken" (agent_credential_revoked,
    // _unknown and _expired all answer 401); an older Server answered 403. Re-minting is the same for each.
    if (whoamiRes.status === 401 || whoamiRes.status === 403) {
      return "expired";
    }
    // 5xx / 404 / other non-2xx → server-side issue, not a credential
    // validity signal. Don't re-mint: a transient whoami failure must not
    // mint a new key for a still-valid profile (Ray's blocker).
    return "unverified";
  } catch {
    // Network unreachable (DNS / connect / timeout) — same reasoning:
    // don't treat a network blip as credential expiry.
    return "unverified";
  }
}

export async function profileFileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Catch obviously-wrong shapes for `--agent`. The server's agent ids are
 * opaque to the CLI, so we don't validate the format — we only reject
 * inputs that look like they belong to a different kind of identifier.
 * Returns a human-readable description of the problem when the shape is
 * obviously wrong, or `null` if the input is plausibly an agent id.
 */
export function describeInvalidAgentIdShape(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return "--agent must not be empty.";
  }
  if (trimmed.startsWith("@")) {
    return "--agent expects an agent id (an opaque server-issued identifier), not an @handle.";
  }
  if (trimmed.startsWith("#")) {
    return "--agent expects an agent id, not a #channel name.";
  }
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes("/")) {
    return "--agent expects an agent id, not a URL or path.";
  }
  return null;
}

export function describeMintError(code: string, serverUrl: string): MintErrorDetail | undefined {
  switch (code) {
    case "device_login_disabled":
      return { message: describeDeviceCodeLoginError(code) ?? code };
    case "agent_missing":
      return {
        message:
          "Agent id is not known on this server, or the user you approved with isn't a member of the agent's server.",
        suggestedNextAction: `Check the agent id on the agent's External setup card in Raft and rerun login with --agent <id>, or ${pickAgentHint(serverUrl).replace(/^L/, "l")}`,
      };
    case "insufficient_role":
      return {
        message:
          "The user you approved with has neither `issueAgentCredentials` on the agent's server nor human-creator authority for this agent, so they can't mint agent credentials.",
        suggestedNextAction:
          "Approve with the human user who created this agent, or ask a server owner or admin for access that includes `issueAgentCredentials`, then rerun login.",
      };
    case "agent_not_external":
      return {
        message:
          "This agent is managed by Raft on a connected computer; agent credentials can only be issued for external agents.",
        suggestedNextAction: "Create an External Agent in Raft and rerun login with its id.",
      };
    case "replaces_credential_invalid":
      return {
        message:
          "The credential saved in this profile does not belong to this agent on this server, so it cannot be rotated.",
        suggestedNextAction: "Rerun login with a different `--profile-slug <slug>`, or remove the stale profile first.",
      };
    case "scopes_invalid":
    case "scopes_empty":
    case "name_invalid":
      return {
        message: "Invalid request body for the agent credential mint. Re-run with default flags.",
      };
  }
  return undefined;
}
