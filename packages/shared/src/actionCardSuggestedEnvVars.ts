/**
 * `agent:create`'s `suggestedEnvVars`: the non-secret environment variables an
 * agent proposes for the new agent. The Create agent dialog shows them open,
 * labelled as the agent's proposal, and the person edits, removes or submits
 * them through the ordinary create route; nothing on the card is applied by
 * itself. Prepare refuses (packages/server/src/services/actionCardsService.ts
 * assertSuggestedEnvVarsPreparable), each with the variable, why, and what to
 * do instead:
 *
 * - a name that is not an env name, more than 32 variables, a value longer
 *   than 2,000 characters or holding a null byte (the create route's own
 *   limits are looser; a card is a short proposal);
 * - a name that changes what code runs (agentEnvVarPolicy.ts's list, plus
 *   the names it leaves out only for existing agents' sake: NODE_PATH, ENV,
 *   pagers, editors, OPENCODE_CONFIG_CONTENT), where traffic and credentials
 *   go (proxy variables; any name containing `ENDPOINT` or ending `_URL`,
 *   `_URI`, `_API_BASE`, `_HOST`), or which servers are trusted with them
 *   (TLS verification and CA bundle variables);
 * - a name a runtime's own settings control (the caller's
 *   `isControlledName`: CONTROLLED_RUNTIME_ENV_KEYS, which the create route
 *   strips or refuses);
 * - a name that looks like a secret, or a value that looks like a credential:
 *   card contents are visible to everyone in the conversation. The person
 *   enters secrets privately in the dialog.
 *
 * A runtime config directory (CONFIG_DIRECTORY_NAMES: CODEX_HOME and the
 * like) may be proposed, but the dialog shows it unticked with a warning: the
 * MCP servers and hooks configured there start as commands, so whoever
 * controls that directory controls the new agent (Tenny, #wg-ax:#54).
 *
 * Names compare case-insensitively, as Windows reads them. A person can still
 * type any of these into the dialog by hand; the create route's own checks
 * then apply.
 */
import { isDisallowedAgentEnvVarName } from "./agentEnvVarPolicy";
import type { ActionCardActionIssue } from "./actionCards";

export const SUGGESTED_ENV_VARS_MAX_ENTRIES = 32;
export const SUGGESTED_ENV_VAR_VALUE_MAX_LENGTH = 2_000;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Code-running names beyond agentEnvVarPolicy.ts's list (which leaves these out for existing agents' sake). */
const EXTRA_CODE_NAMES: ReadonlySet<string> = new Set([
  "NODE_PATH", "ENV",
  "PAGER", "GIT_PAGER", "MANPAGER", "EDITOR", "VISUAL", "GIT_EDITOR",
  "OPENCODE_CONFIG_CONTENT",
]);
const PROXY_NAMES: ReadonlySet<string> = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);
/** Endpoint names end in one of these (or are one, without the `_`), or contain ENDPOINT anywhere (AWS_ENDPOINT_URL_S3). */
const ENDPOINT_SUFFIXES: readonly string[] = ["_URL", "_URI", "_API_BASE", "_HOST"];
/** Which servers the agent trusts with its credentials: verification off, extra or replaced CA bundles. */
const TLS_TRUST_NAMES: ReadonlySet<string> = new Set([
  "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
]);
/** Runtime config directories: allowed on a card, shown unticked with a warning in the dialog. */
const CONFIG_DIRECTORY_NAMES: ReadonlySet<string> = new Set(["CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME"]);

/**
 * Whether a proposed name points the new agent at a config directory, whose
 * configured MCP servers and hooks run as commands: the dialog leaves it
 * unticked until the person ticks it.
 */
export function isConfigDirectoryEnvVarName(name: string): boolean {
  return CONFIG_DIRECTORY_NAMES.has(name.toUpperCase());
}
/** A `_`-separated segment, or the end of the name, that says it holds a secret (plural too). */
const SECRET_WORDS: readonly string[] = ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "AUTH", "COOKIE", "SESSION"];
/** Prefixes of common credential formats: OpenAI/Anthropic/Stripe, GitHub, Slack, AWS access keys. */
const SECRET_VALUE_PREFIXES: readonly string[] = ["sk-", "sk_", "ghp_", "gho_", "ghs_", "ghu_", "github_pat_", "xox", "AKIA"];

const PRIVATE_ENTRY = "card contents are visible to everyone in the conversation. Leave it out; the person enters secret values privately in the Create agent dialog";
const BY_HAND = "Leave it out; if the agent needs it, the person sets it themselves in the Create agent dialog";

function endsWithWord(upper: string, word: string): boolean {
  return upper.endsWith(word) || upper.endsWith(`${word}S`);
}

/** Whether an env name reads as holding a secret: `API_KEY`, `GITHUB_TOKEN`, `DB_PASSWORD`, `APIKEY`, `OAUTH_CLIENT`. */
export function isSecretLookingEnvVarName(name: string): boolean {
  const upper = name.toUpperCase();
  const segments = upper.split("_");
  return SECRET_WORDS.some((word) => endsWithWord(upper, word) || segments.some((segment) => segment === word || segment === `${word}S`));
}

/**
 * Whether a value reads as a credential: it starts with a well-known key
 * prefix, or it is one long token (32 characters or more, no whitespace or
 * `/`, with both letters and digits). Deliberately simple: a path or a
 * sentence passes, a random-looking id (a UUID too) is refused, and the
 * person types it in the dialog.
 */
export function isSecretLookingEnvVarValue(value: string): boolean {
  if (SECRET_VALUE_PREFIXES.some((prefix) => value.startsWith(prefix))) return true;
  return value.length >= 32 && !/[\s/]/.test(value) && /[A-Za-z]/.test(value) && /[0-9]/.test(value);
}

/** Why a name may not be proposed on a card (null when it may), after `suggestedEnvVars.<NAME>: `. */
function refusedNameReason(name: string, isControlledName: (name: string) => boolean): string | null {
  const upper = name.toUpperCase();
  if (isDisallowedAgentEnvVarName(name) || EXTRA_CODE_NAMES.has(upper)) {
    return `changes which programs run on the agent's Computer, so a card can't propose it. ${BY_HAND}`;
  }
  if (
    PROXY_NAMES.has(upper)
    || upper.includes("ENDPOINT")
    || ENDPOINT_SUFFIXES.some((suffix) => upper.endsWith(suffix) || upper === suffix.slice(1))
  ) {
    return `decides where the agent's traffic and credentials go, so a card can't propose it. ${BY_HAND}`;
  }
  if (TLS_TRUST_NAMES.has(upper)) {
    return `decides which servers the agent trusts with its credentials, so a card can't propose it. ${BY_HAND}`;
  }
  if (isSecretLookingEnvVarName(name)) return `looks like a secret; ${PRIVATE_ENTRY}`;
  if (isControlledName(name)) {
    return "is set by Raft from the runtime's own settings (its provider and model), so a card can't propose it. Leave it out; the person picks those in the Create agent dialog";
  }
  return null;
}

/**
 * Every reason `suggestedEnvVars` can't go on a card, one issue per variable
 * (path `suggestedEnvVars.<NAME>`), empty when it may. `isControlledName`
 * says whether a runtime's own settings control the name.
 */
export function suggestedEnvVarsIssues(
  envVars: Readonly<Record<string, string>>,
  isControlledName: (name: string) => boolean = () => false,
): ActionCardActionIssue[] {
  const entries = Object.entries(envVars);
  const issues: ActionCardActionIssue[] = [];
  if (entries.length > SUGGESTED_ENV_VARS_MAX_ENTRIES) {
    issues.push({
      path: "suggestedEnvVars",
      message: `has ${entries.length} variables; a card proposes at most ${SUGGESTED_ENV_VARS_MAX_ENTRIES}. Keep only the ones the person asked for`,
    });
  }
  for (const [name, value] of entries) {
    if (!ENV_NAME.test(name)) {
      const shown = JSON.stringify(name.slice(0, 60));
      issues.push({ path: "suggestedEnvVars", message: `${shown} is not an environment variable name (letters, digits and _, not starting with a digit). Fix the name or leave it out` });
      continue;
    }
    const path = `suggestedEnvVars.${name}`;
    const refused = refusedNameReason(name, isControlledName);
    if (refused) {
      issues.push({ path, message: refused });
      continue;
    }
    if (value.includes("\0")) {
      issues.push({ path, message: `the value contains a null byte; remove it` });
    } else if (value.length > SUGGESTED_ENV_VAR_VALUE_MAX_LENGTH) {
      issues.push({ path, message: `the value is ${value.length} characters; a card proposes at most ${SUGGESTED_ENV_VAR_VALUE_MAX_LENGTH}. Shorten it, or leave it out and tell the person the value in a message` });
    } else if (isSecretLookingEnvVarValue(value)) {
      issues.push({ path, message: `the value looks like a credential (an API key or token); ${PRIVATE_ENTRY}. If it is not a secret (a long id, say), still leave it out and tell the person the value in a message` });
    }
  }
  return issues;
}
