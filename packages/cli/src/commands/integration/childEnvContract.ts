/**
 * The `child_env` action result, a convention every App can use to hand a
 * command an agent runs credentials (usually short-lived) that stay out of the agent's
 * output, logs, transcript and disk. The values are still available to the
 * agent and to whatever command it runs; this keeps them from being printed
 * or kept, it does not hide them. Contract: docs/raft-app/child-env-actions.md.
 *
 * - The manifest action declares `"result": "child_env"` (manifest v0 and v1;
 *   a v1 manifest with `result` is invalid to a CLI from before it, so Apps
 *   use v0 until the oldest supported CLI knows the field).
 * - A value with an expiry must be short-lived, bound to the calling agent and
 *   checked by the App on each use. A value that does not expire (a stored
 *   API key) is answered with `expires_at: null`; the agent and its command
 *   can read it, so the App hands it only to an agent allowed to read it.
 * - `raft integration exec --service <id> --action <name> -- <command>` calls
 *   it like `raft integration invoke` would, plus the request header
 *   `X-Raft-Result: child_env` (CHILD_ENV_RESULT_HEADER). `raft integration
 *   invoke` never sends that header and refuses a child_env action before any
 *   request. An App refuses a child_env action called without the header
 *   (HTTP 400 `use_integration_exec`), so a CLI from before `exec`, which
 *   would print the answer, never receives the values.
 * - On HTTP 200 the App answers `{ "env": { NAME: value, ... }, "expires_at":
 *   "<ISO 8601>" | null }`, bare or inside the action envelope `{ "ok": true,
 *   "result": { ... } }`. `parseChildEnvResult` is the whole acceptance rule.
 * - The CLI puts the values only into the environment of the child it spawns:
 *   never on stdout/stderr, in an error, on disk, in a log or in telemetry.
 */

export const ACTION_RESULT_CHILD_ENV = "child_env" as const;

/** Sent only by `raft integration exec`; Apps refuse a child_env call without it. */
export const CHILD_ENV_RESULT_HEADER = { name: "x-raft-result", value: ACTION_RESULT_CHILD_ENV } as const;

export const CHILD_ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const CHILD_ENV_MAX_ENTRIES = 16;
export const CHILD_ENV_MAX_VALUE_BYTES = 4096;

/**
 * Names an App may never set in the child's environment: they change how a
 * shell, a dynamic loader, an interpreter, git, ssh, TLS trust, a proxy, a
 * package manager or Raft itself behaves, so a value there would hijack the
 * command rather than hand it a credential. This CLI list is the source of
 * truth (an App may keep its own copy, but the CLI decides). An entry ending
 * in `*` is a prefix; any other entry is an exact name. One match refuses the
 * whole answer.
 */
export const CHILD_ENV_DENYLIST = {
  /** Compared as written. */
  caseSensitive: [
    "PATH", "HOME", "SHELL", "ENV", "BASH_ENV", "IFS", "TMPDIR", "PROMPT_COMMAND", "PS4", "GCONV_PATH",
    "USER", "LOGNAME", "PWD",
    "LD_*", "DYLD_*", "BASH_FUNC_*",
    "PYTHON*", "NODE_OPTIONS", "NODE_PATH", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS",
    "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB",
    "GIT_*", "SSH_*", "PIP_*",
    "SSL_CERT_*", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED",
    "RAFT_*", "SLOCK_*",
    "OPENSSL_CONF", "OPENSSL_MODULES", "OPENSSL_ENGINES", "GLIBC_TUNABLES",
    "CLASSPATH", "MAVEN_OPTS", "GRADLE_OPTS", "DOTNET_*", "CORECLR_*", "COR_*",
    "PERL5DB", "PHPRC", "PHP_INI_SCAN_DIR", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "CARGO_*", "GOFLAGS",
    "UV_*", "YARN_*", "BUN_*", "DENO_*", "XDG_*",
    "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "KUBECONFIG", "DOCKER_*", "CURL_HOME",
    "PAGER", "EDITOR", "VISUAL", "BROWSER", "LESSOPEN", "LESSCLOSE",
  ],
  /**
   * Compared ignoring case: tools read both spellings (`https_proxy`,
   * `npm_config_*`), and Windows environment names are case-insensitive.
   */
  caseInsensitive: [
    "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "NPM_CONFIG_*",
    "PATHEXT", "COMSPEC", "SYSTEMROOT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PSMODULEPATH",
  ],
} as const;

/**
 * What the daemon's `raft` wrapper adds to a managed agent's environment so
 * the CLI reaches the Server through the daemon's credential proxy: exactly
 * the credential part of `posixCredentialPrefix` (and its cmd / PowerShell
 * twins) in packages/daemon/src/drivers/cliTransport.ts. exec drops them
 * from the child's environment: the command it runs is not the Raft CLI and
 * gets no Raft credentials from it.
 */
export const RAFT_WRAPPER_CREDENTIAL_ENV = [
  "SLOCK_AGENT_PROXY_URL",
  "SLOCK_AGENT_PROXY_TOKEN_FILE",
  "SLOCK_AGENT_ACTIVE_CAPABILITIES",
] as const;

/** The child's environment: `base` without RAFT_WRAPPER_CREDENTIAL_ENV (any case), plus the granted env. */
export function childEnvironment(base: NodeJS.ProcessEnv, granted: Record<string, string>): NodeJS.ProcessEnv {
  const dropped = new Set<string>(RAFT_WRAPPER_CREDENTIAL_ENV);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (!dropped.has(name.toUpperCase())) env[name] = value;
  }
  return { ...env, ...granted };
}

function matchesEntry(name: string, entry: string): boolean {
  return entry.endsWith("*") ? name.startsWith(entry.slice(0, -1)) : name === entry;
}

/** Whether CHILD_ENV_DENYLIST holds `name`. */
export function deniedChildEnvName(name: string): boolean {
  if (CHILD_ENV_DENYLIST.caseSensitive.some((entry) => matchesEntry(name, entry))) return true;
  const upper = name.toUpperCase();
  return CHILD_ENV_DENYLIST.caseInsensitive.some((entry) => matchesEntry(upper, entry));
}

/**
 * A declared `result` kind: `child_env`, or one a newer App may use that this
 * CLI does not know. An unknown kind keeps the manifest valid but makes that
 * one action unusable (`invoke` and `exec` refuse it before any request): it
 * may hand back secrets, so it is never treated as a plain action.
 */
export type ActionResultKind = string;

const RESULT_KIND_SHAPE = /^[a-z][a-z0-9_]{0,63}$/;

/** `undefined` (not declared) or the kind; a value that is not a kind's shape makes the manifest invalid. */
export function normalizeActionResult(value: unknown, field: string): ActionResultKind | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !RESULT_KIND_SHAPE.test(value)) {
    throw new Error(`${field} must be a result kind such as ${ACTION_RESULT_CHILD_ENV} (${RESULT_KIND_SHAPE.source})`);
  }
  return value;
}

/** A declared kind this CLI cannot run, or null. */
export function unknownActionResult(result: ActionResultKind | undefined): ActionResultKind | null {
  return result === undefined || result === ACTION_RESULT_CHILD_ENV ? null : result;
}

export interface ChildEnvGrant {
  env: Record<string, string>;
  /** null: the App said the values do not expire; only replacing them makes them invalid. */
  expiresAt: string | null;
}

/** Why an answer was refused. Its message names fields and rules, never a value. */
export class ChildEnvResultError extends Error {
  /** `expired`: expires_at had passed, which a fresh call or a fixed clock may cure. */
  constructor(readonly reason: string, readonly kind: "invalid" | "expired" = "invalid") {
    super(reason);
    this.name = "ChildEnvResultError";
  }
}

const ISO_8601_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The `{ env, expires_at }` object: the answer itself, or the `result` of an `{ ok: true, result }` envelope. */
function childEnvObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new ChildEnvResultError("the answer is not a JSON object");
  if (Object.hasOwn(value, "env")) return value;
  if (value.ok === true && isRecord(value.result)) return value.result;
  throw new ChildEnvResultError("the answer has no env object (bare, or in { ok: true, result })");
}

/**
 * The env an answer grants, or ChildEnvResultError. Every rule must hold:
 * names match CHILD_ENV_NAME_PATTERN and are not in CHILD_ENV_DENYLIST, at
 * most CHILD_ENV_MAX_ENTRIES, each value a string of at most
 * CHILD_ENV_MAX_VALUE_BYTES UTF-8 bytes with no LF, CR or NUL, and
 * `expires_at` present: an ISO 8601 instant after `now`, or JSON null for
 * values that do not expire. A CLI from before null refuses it (invalid), so
 * an App that sends null runs nothing on those CLIs.
 */
export function parseChildEnvResult(value: unknown, now: Date): ChildEnvGrant {
  const result = childEnvObject(value);
  const env = result.env;
  if (!isRecord(env)) throw new ChildEnvResultError("env is not a JSON object");
  const entries = Object.entries(env);
  if (entries.length > CHILD_ENV_MAX_ENTRIES) {
    throw new ChildEnvResultError(`env has ${entries.length} entries; at most ${CHILD_ENV_MAX_ENTRIES} are allowed`);
  }
  const granted: Record<string, string> = {};
  entries.forEach(([name, entryValue], index) => {
    // A name that fails the pattern is not printed: it is whatever the App sent.
    if (!CHILD_ENV_NAME_PATTERN.test(name)) {
      throw new ChildEnvResultError(`env entry ${index + 1} has a name that does not match ${CHILD_ENV_NAME_PATTERN.source}`);
    }
    if (deniedChildEnvName(name)) {
      throw new ChildEnvResultError(`env sets ${name}, which an App may not set (CHILD_ENV_DENYLIST)`);
    }
    if (typeof entryValue !== "string") throw new ChildEnvResultError(`env ${name} is not a string`);
    if (Buffer.byteLength(entryValue, "utf8") > CHILD_ENV_MAX_VALUE_BYTES) {
      throw new ChildEnvResultError(`env ${name} is longer than ${CHILD_ENV_MAX_VALUE_BYTES} bytes`);
    }
    if (/[\n\r\0]/.test(entryValue)) {
      throw new ChildEnvResultError(`env ${name} contains a line break or NUL`);
    }
    granted[name] = entryValue;
  });
  if (!Object.hasOwn(result, "expires_at")) {
    throw new ChildEnvResultError("expires_at is missing (an ISO 8601 date-time, or null for values that do not expire)");
  }
  if (result.expires_at === null) return { env: granted, expiresAt: null };
  const expiresAt = typeof result.expires_at === "string" ? result.expires_at : "";
  const expiresAtMs = ISO_8601_INSTANT.test(expiresAt) ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(expiresAtMs)) throw new ChildEnvResultError("expires_at is not an ISO 8601 date-time with a time zone, or null");
  if (expiresAtMs <= now.getTime()) throw new ChildEnvResultError(`the env already expired at ${expiresAt}`, "expired");
  return { env: granted, expiresAt };
}
