// Shared by the `raft secret` commands: each one is a Vault `secret-*` action
// called through the same path as `raft integration invoke --service vault
// --action secret-<name>` (invokeAppAction), and `run` is `raft integration
// exec` against `secret-env` (execWithChildEnv). Vault's actions, parameters,
// refusals and `next` commands: botiverse/vault-app worker/src/secretmanifest.ts,
// secretactions.ts and store.ts (#122, #123).

import type { Readable } from "node:stream";
import { foldAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiContractSurfaceClient } from "../../agentApiPath";
import type { CommandContext } from "../../core/context";
import { CliError, cliError } from "../../core/errors";
import { ActionNotInManifestError, AppActionAnswerError, invokeAppAction } from "../integration/invoke";
import { IntegrationV1Error } from "../integration/invokeV1";

/** Vault's service id on a Raft server. Only the platform-marked official Vault is called. */
export const VAULT_SERVICE = "vault";

/** The `raft secret` subcommands; a Vault `next` naming any other is not printed. */
export const SECRET_SUBCOMMANDS = [
  "list", "rows", "history", "run", "share", "revoke", "create", "set-value", "rename", "delete", "freeze",
] as const;
export type SecretSubcommand = typeof SECRET_SUBCOMMANDS[number];

/** Levels a share gives (secret-share; `use` cannot be given yet) and how long it lasts. */
export const SHARE_LEVELS = ["view", "share", "owner"] as const;
export const SHARE_DURATIONS = ["once", "7d", "forever"] as const;

const LEVEL_WORDS: Record<string, string> = { use: "can use", view: "can view", share: "can share", owner: "owner" };
/** Vault's own words for a level (secretactions.ts levelWords); an unknown one prints as sent. */
export function levelWord(level: unknown): string {
  return typeof level === "string" ? (LEVEL_WORDS[level] ?? foldAgentOneLineText(level)) : "no level";
}

/**
 * A secret's name as one word of a copyable command, as Vault writes it
 * (secretactions.ts `word`): double-quoted when nothing in it means something
 * inside double quotes, otherwise single-quoted (POSIX).
 */
export function shellWord(name: string): string {
  if (/^[^"\\$`!\p{Cc}]*$/u.test(name)) return `"${name}"`;
  return `'${name.replace(/'/g, `'\\''`)}'`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** A refused argument: the sentence and the command to run instead (no code: nothing acts on it). */
export function argError(message: string, next: string): CliError {
  return cliError(undefined, message, { suggestedNextAction: next });
}

/**
 * A secret's name or app:vault/<8> address as given on the command line, or
 * (`newName`) a name to give one: Vault allows 80 characters there.
 */
export function requireSecretName(raw: string | undefined, label = "<name>", newName = false): string {
  const name = raw?.trim() ?? "";
  const max = newName ? 80 : 100;
  if (!name) {
    throw argError(
      newName ? `${label} is required: the secret's new name` : `${label} is required: the secret's name (as raft secret list prints it) or its app:vault/<8> address`,
      "raft secret list prints the names of the secrets you can use.",
    );
  }
  if (name.length > max) throw argError(`${label} must be at most ${max} characters; got ${name.length}`, `Run it again with a ${label} of at most ${max} characters.`);
  return name;
}

/** The Raft server id Vault's `source` names: the agent's own server. */
export async function sourceServerId(ctx: CommandContext, nothingDone: string): Promise<string> {
  const agentContext = ctx.loadAgentContext();
  if (agentContext.serverId) return agentContext.serverId;
  const api = createAgentApiContractSurfaceClient(ctx.createApiClient(agentContext));
  const info = await api.server.info();
  if (info.ok && info.data?.runtimeContext.serverId) return info.data.runtimeContext.serverId;
  throw cliError(undefined, `Could not tell which Raft server you are on, so Vault was not called and ${nothingDone}`, {
    suggestedNextAction: "Run raft server info to check that the server answers, then run the command again.",
  });
}

/**
 * One Vault secret action: `{ source: <this server>, data }`, Vault's
 * `{ ok: true, result }` unwrapped. Every refusal is answered in Vault's own
 * sentence with a next step (vaultRefusal); `nothingDone` ends the sentences
 * the CLI writes itself ("nothing was shared").
 */
export async function callVault(
  ctx: CommandContext,
  input: {
    sub: SecretSubcommand;
    action: string;
    data: Record<string, unknown>;
    name?: string;
    nothingDone: string;
    /** For a call carrying values (create, set-value): how to pipe them in again (valuesStep). */
    valuesStep?: string;
  },
): Promise<Record<string, unknown>> {
  const source = await sourceServerId(ctx, input.nothingDone);
  let value: unknown;
  try {
    ({ value } = await invokeAppAction(ctx, {
      service: VAULT_SERVICE,
      action: input.action,
      payload: { source, data: input.data },
      requireOfficial: true,
      // No next step ever repeats the payload: for create and set-value it holds the values.
      hidePayload: { nextStep: input.valuesStep },
    }));
  } catch (error) {
    throw vaultCallError(error, input);
  }
  if (isRecord(value) && value.ok === false) throw vaultRefusal(200, value, input);
  const result = isRecord(value) && value.ok === true && "result" in value ? value.result : value;
  if (!isRecord(result)) {
    throw cliError(undefined, `Vault's ${input.action} answer is not in the expected shape; ${input.nothingDone} as far as this CLI can tell`, {
      suggestedNextAction: input.name
        ? `Check with raft secret rows ${shellWord(input.name)} before running it again.`
        : "Check with raft secret list before running it again.",
    });
  }
  return result;
}

/**
 * The errors of a Vault call in `raft secret` words: Vault missing, Vault
 * without its secret actions (switched off), and Vault's own refusals. A
 * refused sign-in (401) and anything else are thrown as they are.
 */
export function vaultCallError(
  error: unknown,
  input: { sub: SecretSubcommand; action: string; name?: string; nothingDone: string },
): unknown {
  if (!(error instanceof CliError)) return error;
  if (error.code === "INTEGRATION_NOT_FOUND") {
    return cliError(undefined, `Vault is not installed on this server, so ${input.nothingDone}`, {
      suggestedNextAction: "raft integration list shows what is installed; ask a server admin to install Vault.",
    });
  }
  // The manifest does not list the action (typed, not matched on wording):
  // Vault lists its secret actions only once they are turned on.
  if (actionNotOffered(error)) {
    return cliError(undefined, `Vault on this server does not offer secrets yet, so ${input.nothingDone}.`, {
      suggestedNextAction: "Keep the value out of chat; ask a person to share it another way until Vault offers secrets.",
    });
  }
  if (error instanceof AppActionAnswerError && error.httpStatus !== 401) {
    // Vault's refusal with its sentence; a 5xx without one (Vault's or a
    // gateway's) is "Vault refused (HTTP 5xx) without a reason", run again.
    if (isVaultRefusal(error.body)) return vaultRefusal(error.httpStatus, error.body, input);
    if (error.httpStatus >= 500) return vaultRefusal(error.httpStatus, isRecord(error.body) ? error.body : {}, input);
  }
  return error;
}

/** The App's manifest does not list the action: v0 (Vault's) or v1. */
function actionNotOffered(error: CliError): boolean {
  return error instanceof ActionNotInManifestError
    || (error instanceof IntegrationV1Error && error.envelope.code === "INTEGRATION_ACTION_UNDECLARED");
}

/** Vault's refusal shape (store.ts call): `{ ok: false, error: <one sentence>, code?, retryable?, next? }`. */
function isVaultRefusal(body: unknown): body is Record<string, unknown> & { error: string } {
  return isRecord(body) && body.ok === false && typeof body.error === "string" && body.error.trim() !== "";
}

/** A Vault `next` this CLI can run: `raft secret <one of SECRET_SUBCOMMANDS> ...`, on one line. */
function runnableNext(next: unknown): string | null {
  if (typeof next !== "string") return null;
  const line = foldAgentOneLineText(next.trim());
  const sub = /^raft secret ([a-z-]+)(?:\s|$)/.exec(line)?.[1];
  return sub && (SECRET_SUBCOMMANDS as readonly string[]).includes(sub) ? line : null;
}

/**
 * Vault's sentences minus the ones that point at a `raft secret` command this
 * CLI does not have; null when every sentence does (the caller then writes
 * its own, never one naming a missing command).
 */
function trueSentences(error: string): string | null {
  const sentences = foldAgentOneLineText(error.trim()).split(/(?<=\.)\s+/);
  const kept = sentences.filter((sentence) => [...sentence.matchAll(/\braft secret ([a-z-]+)/g)]
    .every((match) => (SECRET_SUBCOMMANDS as readonly string[]).includes(match[1]!)));
  return kept.length > 0 ? kept.join(" ") : null;
}

/** The sentence for a refusal whose own sentences all name a command this CLI does not have. */
function fallbackSentence(code: string | null, httpStatus: number, name: string | undefined): string {
  if (code === "SECRET_NOT_SHARED") {
    return name === undefined ? "Ask an owner of the secret to share it with you." : `Ask an owner of ${shellWord(name)} to share it with you.`;
  }
  return `Vault refused (HTTP ${httpStatus}) without a reason this CLI can show.`;
}

/** The next step for a refusal whose `next` Vault does not give, or gives for a command this CLI does not have. */
function fallbackNext(code: string | null, retryable: boolean, httpStatus: number, input: { sub: SecretSubcommand; name?: string }): string {
  const name = input.name === undefined ? null : shellWord(input.name);
  // A code-less 5xx is Vault's own trouble (503: saved, a credential has not confirmed it yet).
  if (retryable || (code === null && httpStatus >= 500)) return "Run the same command again.";
  switch (code) {
    case "SECRET_NOT_SHARED":
      return name
        ? `Ask an owner of ${name} to share it with you (they run raft secret share ${name} @<your name> --level view --for 7d).`
        : "Ask an owner of the secret to share it with you.";
    case "SECRET_NOT_FOUND":
      return "Check the name with raft secret list --all.";
    case "SECRET_NAME_TAKEN":
      return "Choose another name; raft secret list --all lists the names in use.";
    case "SERVER_FROZEN":
      return "Ask a server admin to unfreeze this server in Vault; until then list, rows, history and revoke still work.";
    case "SECRET_LEVEL_NOT_ALLOWED":
      return "Choose another --level or --for; raft secret share --help says what each level may give.";
    case "member_not_found":
    case "agent_lookup_needed":
      return "If the name is right, they have not signed in to Vault yet: ask them to sign in once (an agent runs raft integration login --service vault), then run this again.";
    case "SECRET_GRANTEE_NOT_ALLOWED":
    case "agent_not_found":
    case "not_a_person":
    case "not_an_agent":
      return "Check the name with raft server info --humans or raft server info --agents; for a name a person and an agent share, write @name~human or @name~agent.";
    case "SECRET_FIELDS_INVALID":
      return `Fix the --field names (raft secret ${input.sub} --help) and run it again.`;
    case "SECRET_TYPE_UNKNOWN":
      return "Leave --type out (a generic secret), or use the id of one of Vault's key templates.";
    case "not_member":
      // An agent is a member of its own server: Vault knows it as another
      // server's, or not at all (a stale Vault sign-in).
      return "Run raft integration login --service vault to sign in to Vault again as this agent, then run the command again.";
    default:
      if (code === null) return `Check the arguments with raft secret ${input.sub} --help, then run it again.`;
      return name ? `raft secret rows ${name} shows the secret, its shares and your level.` : "raft secret list shows the secrets you can use.";
  }
}

/**
 * Vault's refusal as a CLI error: its sentence (minus any that names a
 * command this CLI does not have) first, then `(Vault: CODE)`, and its `next`
 * command as the next step when this CLI can run it, else one that it can.
 * The code is also in details.vault_code for anything that branches on it.
 */
export function vaultRefusal(
  httpStatus: number,
  body: Record<string, unknown>,
  input: { sub: SecretSubcommand; name?: string },
): CliError {
  const code = typeof body.code === "string" && body.code.trim() ? foldAgentOneLineText(body.code.trim()) : null;
  const retryable = body.retryable === true;
  const said = typeof body.error === "string" && body.error.trim() ? body.error : null;
  const sentence = code === "not_member"
    // Vault's sentence is written for a person ("ask an admin to add you").
    ? "This agent is not a member of the Vault App's server."
    : said === null
      ? `Vault refused (HTTP ${httpStatus}) without a reason.`
      : trueSentences(said) ?? fallbackSentence(code, httpStatus, input.name);
  return new CliError({
    message: code !== null ? `${sentence} (Vault: ${code})` : said === null ? sentence : `${sentence} (Vault: HTTP ${httpStatus})`,
    suggestedNextAction: runnableNext(body.next) ?? fallbackNext(code, retryable, httpStatus, input),
    ...(typeof body.retryable === "boolean" ? { retryable: body.retryable } : {}),
    details: { vault_code: code, http_status: httpStatus },
  });
}

/** A grantee on the command line: `@name`, `@name~human` or `@name~agent`. */
export interface GranteeArg {
  username: string;
  kind?: "human" | "agent";
}

export function parseGrantee(raw: string): GranteeArg {
  const match = /^@?([^\s@~]+)(?:~(human|agent))?$/.exec(raw.trim());
  if (!match) {
    throw argError(`the person or agent must be @name, @name~human or @name~agent; got ${JSON.stringify(foldAgentOneLineText(raw))}`, "Write them as @name (as raft server info --humans or --agents lists them), or @name~human / @name~agent.");
  }
  return { username: match[1]!, ...(match[2] ? { kind: match[2] as "human" | "agent" } : {}) };
}

/**
 * Whether @name is a person or an agent, from the people and agents Raft
 * lists to this agent (`raft server info`): Vault names a share's member by
 * {kind, username}. A name both a person and an agent have is refused, never
 * guessed. `~human` / `~agent` on the name decides it without asking.
 */
export async function granteeKind(ctx: CommandContext, grantee: GranteeArg, nothingDone: string): Promise<"human" | "agent"> {
  if (grantee.kind) return grantee.kind;
  const agentContext = ctx.loadAgentContext();
  const api = createAgentApiContractSurfaceClient(ctx.createApiClient(agentContext));
  const info = await api.server.info();
  const who = `@${grantee.username}`;
  if (!info.ok) {
    throw argError(
      `Could not tell whether ${who} is a person or an agent (Raft answered HTTP ${info.status}), so ${nothingDone}`,
      `Write ${who}~human or ${who}~agent and run it again.`,
    );
  }
  const agent = info.data.agents.some((candidate) => candidate.name === grantee.username);
  const human = info.data.humans.some((candidate) => candidate.name === grantee.username);
  if (agent && human) {
    throw argError(`A person and an agent are both named ${who}, so ${nothingDone}`, `Write ${who}~human or ${who}~agent and run it again.`);
  }
  if (agent) return "agent";
  if (human) return "human";
  throw argError(
    `No one named ${who} is listed to you on this server, so ${nothingDone}`,
    `Check the name with raft server info --humans or raft server info --agents; if this server hides its member list from you, write ${who}~human.`,
  );
}

const STDIN_MAX_BYTES = 64 * 1024;

/** How to pipe a secret's value(s) into `command` (one line): the next step for anything that needs them again. */
export function valuesStep(fields: readonly string[], command: string): string {
  return fields.length === 1
    ? `Run printf '%s' "$VALUE" | ${command}`
    : `Pipe a JSON object {${fields.map((field) => `"${field}": …`).join(", ")}} into ${command}, built from variables or a file, never typed into chat.`;
}

/**
 * A secret's value(s) from stdin, never from the command line: one --field
 * takes all of stdin (one trailing line break dropped); several take a JSON
 * object with a string for each. Nothing read is ever printed.
 */
export async function readFieldValues(
  input: NodeJS.ReadableStream | undefined,
  fields: readonly string[],
  sub: SecretSubcommand,
  /** The command, as one line, that the value is piped into. */
  command: string,
): Promise<{ name: string; value: string }[]> {
  const stream = input as (Readable & { isTTY?: boolean }) | undefined;
  const how = fields.length === 1
    ? "pipe the value in"
    : `pipe a JSON object with a value for each of ${fields.join(", ")}`;
  const next = valuesStep(fields, command);
  if (!stream || stream.isTTY) {
    throw argError(`raft secret ${sub} reads the value from stdin, never from the command line, but stdin is a terminal: ${how}`, next);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    bytes += buf.length;
    if (bytes > STDIN_MAX_BYTES) {
      stream.destroy();
      throw argError(`stdin had more than ${STDIN_MAX_BYTES} bytes; nothing was sent to Vault`, next);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (fields.length === 1) {
    const value = text.replace(/\r?\n$/, "");
    if (!value) throw argError(`stdin was empty: ${how}; nothing was sent to Vault`, next);
    return [{ name: fields[0]!, value }];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The text is not echoed: it is the secret's values.
    throw argError(`stdin is not JSON: with several --field, ${how}; nothing was sent to Vault`, next);
  }
  if (!isRecord(parsed)) throw argError(`stdin must be a JSON object: ${how}; nothing was sent to Vault`, next);
  const values = parsed;
  const keys = Object.keys(values);
  const extra = keys.filter((key) => !fields.includes(key));
  const missing = fields.filter((field) => typeof values[field] !== "string" || values[field] === "");
  if (extra.length > 0 || missing.length > 0) {
    // Names only, never a value.
    const problems = [
      ...(missing.length > 0 ? [`no non-empty string for ${missing.join(", ")}`] : []),
      ...(extra.length > 0 ? [`keys not named by --field: ${extra.map((key) => JSON.stringify(foldAgentOneLineText(key))).join(", ")}`] : []),
    ];
    throw argError(`stdin's JSON object has ${problems.join("; ")}; nothing was sent to Vault`, next);
  }
  return fields.map((name) => ({ name, value: values[name] as string }));
}
