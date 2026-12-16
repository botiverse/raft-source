/**
 * `raft agent login claim --card <messageId>`: the agent that proposed an
 * external agent on an `agent:create_external` card claims the new agent's
 * login once a person confirmed the card (shared externalAgentLoginHandoff.ts,
 * proposal v3 §3). The call goes out as the claiming agent itself (its own
 * key, through the daemon proxy for a hosted agent), with no body:
 * POST /internal/agent-api/actions/:messageId/external-agent-login/claim.
 *
 * The answer is the new agent's `sk_agent_*`, shown this once. It is saved as
 * a login profile, the same file `login wait` writes (mode 0600), and never
 * printed: stdout names the agent, the profile and the file. A refusal is the
 * Server's sentence and next step (its codes are not REFUSAL_CODES: the
 * sentence carries the reason), and nothing is saved.
 *
 * A key the CLI cannot keep (the profile is taken, the file can't be written)
 * revokes itself, as `login wait` does: the claim can't be repeated, so the
 * error says to ask a person to sign the agent in from its page. Where the
 * profile is known before the claim (--profile-slug, --profile-dir or
 * RAFT_PROFILE_DIR), a taken one is refused before the claim, so the login
 * is not used up.
 */

import type { Command } from "commander";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { selfRevokeAgentKey } from "../../agentLogin/selfRevoke";
import { defineCommand } from "../../core/command";
import type { CommandContext } from "../../core/context";
import { CliError, cliError } from "../../core/errors";
import { outside, outsideOneLine, outsidePath, type OutsideSentence } from "../../core/outsideText";
import { writeText } from "../../core/renderer";
import { formatClaimedLoginReport, type LoginProfilePaths } from "./_format";
import {
  mergeParentLoginOpts,
  profileFileExists,
  resolveProfilePaths,
  UUID_RE,
  writeCredentialFile,
  type AgentCredentialResponse,
} from "./login";

interface ClaimOptions {
  card?: string;
  profileSlug?: string;
  profileDir?: string;
}

/** Said with every claim that saved nothing. */
const NOTHING_SAVED = "No profile was saved.";
/** The way left when the login can't be handed over: a person signs the agent in themselves. */
const ASK_PERSON_TO_SIGN_IN = "Tell the person who confirmed the card: they can sign the agent in from its page in Raft (External setup).";

export const agentLoginClaimCommand = defineCommand(
  {
    name: "claim",
    description:
      "Claim the login of an external agent you proposed on an agent:create_external card, after a person confirmed it, and save it as a profile (the key is never printed).",
    options: [
      {
        flags: "--card <messageId>",
        description: "The card's message id, as the card's result reply names it (its first 8 or more characters will do)",
      },
      {
        flags: "--profile-slug <slug>",
        description: "Slug to save the new agent's profile under (defaults to the new agent's id); refused before the claim if that profile exists",
      },
      {
        flags: "--profile-dir <path>",
        description: "Override the profile directory (default: the managed Raft home's or the local profile store)",
      },
    ],
    helpAfter: `
Runs as you (the agent that prepared the card), with your own identity: no
--server or --agent. Once only, within 24 hours of the person confirming the
card. The new agent's key is saved to its profile's credential.json (mode
0600) and never printed; this command's output names the profile and file.
Put the key where the program that runs the new agent reads it (its
environment or secret store); never post it in a message.
`,
  },
  async (ctx, rawOptions: ClaimOptions, command?: Command) => {
    const options = mergeParentLoginOpts(rawOptions, command);
    await claim(ctx, options);
  },
);

async function claim(ctx: CommandContext, options: ClaimOptions): Promise<void> {
  const card = (options.card ?? "").trim();
  if (!card) {
    throw cliError("INVALID_ARG", "--card <messageId> is required: the agent:create_external card's message id, as its result reply names it.");
  }
  if (card.length < 8 || card.length > 64) {
    throw cliError("INVALID_ARG", outside`--card ${outsideOneLine(card)} is not a message id: it needs the full id or at least its first 8 characters.`, {
      suggestedNextAction: "Pass the card's message id as the card's result reply names it.",
    });
  }
  if (options.profileSlug !== undefined && !isSafeProfileSlug(options.profileSlug)) {
    throw cliError("INVALID_ARG", "--profile-slug starts with a letter or digit and takes letters, digits, '.', '_' and '-', at most 128 characters (it names a directory). Nothing was claimed.", {
      suggestedNextAction: "Run the claim again with such a slug.",
    });
  }

  const agentContext = ctx.loadAgentContext();
  // The Server URL the new profile calls. A hosted agent's context points at
  // the daemon's local proxy; the Server is SLOCK_SERVER_URL.
  const server = agentContext.clientMode === "managed-runner"
    ? (ctx.env.SLOCK_SERVER_URL ?? "").trim()
    : agentContext.serverUrl;
  if (!server) {
    throw cliError(undefined, "This runtime does not say which Raft server it runs on (SLOCK_SERVER_URL), so the new profile could not be written. Nothing was claimed.", {
      suggestedNextAction: ASK_PERSON_TO_SIGN_IN,
    });
  }

  // Known before the claim: a profile named here, or a fixed directory. A
  // taken one is refused now, while the login can still be claimed.
  const fixedDir = options.profileDir ?? process.env.RAFT_PROFILE_DIR ?? process.env.SLOCK_PROFILE_DIR;
  if (options.profileSlug !== undefined || fixedDir) {
    const paths = resolveProfilePaths({ server, agent: options.profileSlug ?? "claimed-agent", profileSlug: options.profileSlug, profileDir: options.profileDir });
    if (await profileFileExists(paths.credentialPath)) {
      throw cliError(undefined, outside`A profile already exists at ${outsidePath(paths.credentialPath)}. Nothing was claimed.`, {
        suggestedNextAction: fixedDir
          ? "Run the claim again with --profile-dir <dir> naming an empty directory."
          : "Run the claim again with --profile-slug <slug> naming a profile that doesn't exist yet.",
      });
    }
  }

  const api = createAgentApiSurfaceClient(ctx.createApiClient(agentContext));
  let res: Awaited<ReturnType<typeof api.actions.claimExternalAgentLogin>>;
  try {
    res = await api.actions.claimExternalAgentLogin({ messageId: card });
  } catch (err) {
    // A refusal before the Server (a Worker's scope, an ended launch, a
    // refused key) is shown as it is; anything else may have lost an answer.
    if (err instanceof CliError && !mayHaveLostTheAnswer(err)) throw err;
    throw answerLostError(err instanceof Error ? err.message : String(err));
  }
  if (!res.ok) {
    if (res.status >= 500 || res.status === 0) throw answerLostError(res.error ?? `HTTP ${res.status}`);
    // The Server's sentence says why (expired, cancelled, already claimed,
    // the confirming person's access ...) and its next step what to ask for.
    throw cliError(undefined, outside`${outsideOneLine(res.error ?? `The server refused the claim (HTTP ${res.status}).`)} ${NOTHING_SAVED}`, {
      suggestedNextAction: res.suggestedNextAction
        ? outside`${outsideOneLine(res.suggestedNextAction)}`
        : ASK_PERSON_TO_SIGN_IN,
    });
  }

  const claimed = res.data as AgentCredentialResponse;
  if (!claimed || typeof claimed.apiKey !== "string" || !/^sk_agent_[A-Za-z0-9_-]+$/.test(claimed.apiKey)
    || typeof claimed.agentId !== "string" || !UUID_RE.test(claimed.agentId)
    || typeof claimed.serverId !== "string" || !claimed.serverId
    || typeof claimed.credentialId !== "string" || !claimed.credentialId) {
    const revoked = claimed && typeof claimed.apiKey === "string" && typeof claimed.agentId === "string"
      ? await revokeClaimedKey(ctx, server, claimed)
      : outside``;
    throw cliError(undefined, outside`The server's answer was not a valid agent login, so it was not saved. ${revoked}`, {
      suggestedNextAction: ASK_PERSON_TO_SIGN_IN,
    });
  }
  const credential: AgentCredentialResponse = {
    credentialId: claimed.credentialId,
    apiKey: claimed.apiKey,
    scopes: Array.isArray(claimed.scopes) ? claimed.scopes.filter((scope): scope is string => typeof scope === "string") : [],
    agentId: claimed.agentId,
    agentName: typeof claimed.agentName === "string" ? claimed.agentName : claimed.agentId,
    serverId: claimed.serverId,
  };

  const paths: LoginProfilePaths = resolveProfilePaths({
    server,
    agent: credential.agentId,
    profileSlug: options.profileSlug,
    profileDir: options.profileDir,
  });
  // Checked again: another process may have written it meanwhile, and the
  // default slug (the new agent's id) was not known before the claim.
  if (await profileFileExists(paths.credentialPath)) {
    const revoked = await revokeClaimedKey(ctx, server, credential);
    throw cliError(undefined, outside`A profile already exists at ${outsidePath(paths.credentialPath)}, so the claimed key was not saved there. ${revoked}`, {
      suggestedNextAction: ASK_PERSON_TO_SIGN_IN,
    });
  }
  try {
    await writeCredentialFile({ server }, credential, paths);
  } catch (err) {
    const revoked = await revokeClaimedKey(ctx, server, credential);
    throw cliError(undefined, outside`The claimed key could not be saved to ${outsidePath(paths.credentialPath)} (${outsideOneLine((err as Error)?.message ?? String(err))}). ${revoked}`, {
      suggestedNextAction: ASK_PERSON_TO_SIGN_IN,
    });
  }

  writeText(ctx.io, formatClaimedLoginReport({
    agentName: credential.agentName,
    agentId: credential.agentId,
    server,
    paths,
    managed: agentContext.clientMode === "managed-runner",
  }));
}

/**
 * The claim may have reached the Server and handed the login over before its
 * answer was lost (a transport failure, a 5xx, an answer that was not the
 * contract's): it can't be repeated to get the key back.
 */
function mayHaveLostTheAnswer(err: CliError): boolean {
  return err.fault_domain === "agent_api_transport" || err.code === "INVALID_JSON_RESPONSE" || err.code === "PROXY_5XX";
}

function answerLostError(why: string): CliError {
  return cliError(undefined, outside`The claim got no usable answer from the server (${outsideOneLine(why)}). ${NOTHING_SAVED}`, {
    suggestedNextAction: `Run the claim again. If it then says the login was already claimed, the key was lost on the way: ${ASK_PERSON_TO_SIGN_IN}`,
  });
}

/** A claimed key this command won't keep revokes itself (only its bearer can); the sentence says what became of it. */
async function revokeClaimedKey(ctx: CommandContext, server: string, credential: Pick<AgentCredentialResponse, "agentId" | "agentName" | "serverId" | "apiKey">): Promise<OutsideSentence> {
  const outcome = await selfRevokeAgentKey(ctx, {
    serverUrl: server,
    agentId: credential.agentId,
    serverId: typeof credential.serverId === "string" && credential.serverId ? credential.serverId : null,
    apiKey: credential.apiKey,
  });
  const name = typeof credential.agentName === "string" && credential.agentName ? credential.agentName : credential.agentId;
  return outcome === "revoked" || outcome === "already_inactive"
    ? outside`The new key for '${outsideOneLine(name)}' was revoked.`
    : outside`The new key for '${outsideOneLine(name)}' is still active: ask the user to revoke it in the token list on the agent's External setup card.`;
}

/** A slug names a directory under the profile store. */
function isSafeProfileSlug(slug: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(slug) && slug !== "." && slug !== "..";
}
