// `raft secret <list|rows|history|run|share|revoke|create|set-value|rename|delete|freeze>`:
// a thin wrapper over Vault's secret-* actions (botiverse/vault-app #122, #123).
// Each subcommand is `raft integration invoke --service vault --action secret-<x>`
// (callVault); `run` is `raft integration exec` against secret-env. The command
// forms are the ones Vault's receipts, undo and next texts print
// (secretactions.ts `commands`), so every command Vault suggests runs here.
// Vault has no secret-request action yet, so there is no `raft secret request`.

import type { Command } from "commander";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { foldAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";

import { cliError } from "../../core/errors";
import { NL, writeJson, writeText } from "../../core/renderer";
import { execWithChildEnv } from "../integration/exec";
import { formatSecretHistory, formatSecretList, formatSecretReceipt, formatSecretRows } from "./_format";
import {
  argError,
  callVault,
  granteeKind,
  isRecord,
  parseGrantee,
  readFieldValues,
  requireSecretName,
  SHARE_DURATIONS,
  SHARE_LEVELS,
  shellWord,
  sourceServerId,
  VAULT_SERVICE,
  valuesStep,
  vaultCallError,
} from "./_vault";

const repeatable = (value: string, previous: string[] = []) => {
  previous.push(value);
  return previous;
};

function oneOf<T extends string>(raw: string | undefined, allowed: readonly T[], flag: string, example: string): T {
  const value = raw?.trim() ?? "";
  if (!value) throw argError(`${flag} is required: ${allowed.join(", ")}`, `Run ${example}.`);
  if (!(allowed as readonly string[]).includes(value)) {
    throw argError(`${flag} must be one of ${allowed.join(", ")}; got ${JSON.stringify(foldAgentOneLineText(raw ?? ""))}`, `Run ${example}.`);
  }
  return value as T;
}

function writeReceipt(ctx: CommandContext, result: Record<string, unknown>): void {
  writeText(ctx.io, formatSecretReceipt(result));
}

// ── list / rows / history ───────────────────────────────────────────────────

export const secretListCommand = defineCommand(
  {
    name: "list",
    description: "List the secrets you can use or keep, with your level; never a value",
    options: [
      { flags: "--all", description: "List every secret's name and type on this server, shared with you or not" },
      { flags: "--json", description: "Print Vault's answer as JSON" },
    ],
  },
  async (ctx, opts: { all?: boolean; json?: boolean }) => {
    const result = await callVault(ctx, {
      sub: "list",
      action: "secret-list",
      data: opts.all ? { all: true } : {},
      nothingDone: "nothing was listed",
    });
    if (opts.json) return writeJson(ctx.io, result);
    writeText(ctx.io, formatSecretList({ secrets: Array.isArray(result.secrets) ? result.secrets : [], all: opts.all === true }));
  },
);

export const secretRowsCommand = defineCommand(
  {
    name: "rows",
    description: "Show a secret, your level, and who it is shared with (the shares you may see)",
    arguments: ["<name>"],
    options: [{ flags: "--json", description: "Print Vault's answer as JSON" }],
    helpAfter: [
      "",
      "Owners, server admins and the custodian see every share; a holder at share level its own and the",
      "ones it gave; anyone else its own. Shares that ended in the last 30 days are listed too.",
    ].join("\n"),
  },
  async (ctx, rawName: string | undefined, opts: { json?: boolean }) => {
    const name = requireSecretName(rawName);
    const result = await callVault(ctx, { sub: "rows", action: "secret-rows", data: { secret: name }, name, nothingDone: "nothing was shown" });
    if (opts.json) return writeJson(ctx.io, result);
    writeText(ctx.io, formatSecretRows(result));
  },
);

export const secretHistoryCommand = defineCommand(
  {
    name: "history",
    description: "Show a secret's recorded actions, newest first: who did what and when, never a value",
    arguments: ["<name>"],
    options: [
      { flags: "--before <seq>", description: "Only actions older than this one (the number history prints for the next page)" },
      { flags: "--json", description: "Print Vault's answer as JSON" },
    ],
  },
  async (ctx, rawName: string | undefined, opts: { before?: string; json?: boolean }) => {
    const name = requireSecretName(rawName);
    let before: number | undefined;
    if (opts.before !== undefined) {
      if (!/^[1-9]\d{0,15}$/.test(opts.before.trim())) {
        throw argError(
          `--before must be a positive whole number; got ${JSON.stringify(foldAgentOneLineText(opts.before))}`,
          `Run raft secret history ${shellWord(name)}, then the --before command it prints for older actions.`,
        );
      }
      before = Number(opts.before.trim());
    }
    const result = await callVault(ctx, {
      sub: "history",
      action: "secret-history",
      data: { secret: name, ...(before !== undefined ? { before } : {}) },
      name,
      nothingDone: "nothing was shown",
    });
    if (opts.json) return writeJson(ctx.io, result);
    writeText(ctx.io, formatSecretHistory({ result, name }));
  },
);

// ── run ─────────────────────────────────────────────────────────────────────

export const secretRunCommand = defineCommand(
  {
    name: "run",
    description: "Run a command with a secret's fields in its environment, keeping the values out of output and logs",
    arguments: ["<name>", "[command...]"],
    usage: "<name> -- <command> [args...]",
    helpAfter: [
      "",
      "To use a key, prefer vault proxy-env NAME: the command gets a proxy token, and the key never leaves",
      "Vault. raft secret run puts the real value in the command's environment, so it needs view or",
      "higher; use it only when the command needs the value itself.",
      "This is raft integration exec against Vault's secret-env action: Vault gives the secret's fields as",
      "environment variables (raft secret rows <name> lists their names) and <command> runs directly,",
      "without a shell, with them added. Before it starts, one stderr line names the variables and when",
      "they expire, never a value; then it exits with the command's status. A once share is used up when",
      "Vault answers, even if <command> then fails to start: check the command name first.",
      "What the command prints reaches you as usual: don't run one that prints its environment",
      "(echo $X, env, printenv, set -x). Your shell expands $VARS before raft runs, so to use one in",
      "arguments run",
      "  raft secret run \"<name>\" -- sh -c 'tool --token \"$TOKEN\"'",
    ].join("\n"),
  },
  async (ctx, rawName: string | undefined, command: string[] | undefined) => {
    const name = requireSecretName(rawName);
    const [program, ...args] = command ?? [];
    if (!program) {
      throw argError("a command to run is required after --", `Run raft secret run ${shellWord(name)} -- <command> [args...].`);
    }
    const source = await sourceServerId(ctx, "nothing was run");
    try {
      await execWithChildEnv(ctx, {
        service: VAULT_SERVICE,
        action: "secret-env",
        opts: { dataJson: JSON.stringify({ source, data: { secret: name } }) },
        program,
        args,
        requireOfficial: true,
      });
    } catch (error) {
      throw vaultCallError(error, { sub: "run", action: "secret-env", name, nothingDone: "nothing was run" });
    }
  },
);

// ── share / revoke ──────────────────────────────────────────────────────────

interface ShareOpts {
  server?: boolean;
  cascadeOf?: string;
  level?: string;
  for?: string;
}

export const secretShareCommand = defineCommand(
  {
    name: "share",
    description: "Share a secret with a person or agent of this server, or change their share",
    arguments: ["<name>", "[who]"],
    usage: "<name> <@who> --level <view|share|owner> --for <once|7d|forever> | <name> --server --level owner --for forever | <name> --cascade-of <share-id>",
    options: [
      { flags: "--level <level>", description: "view (run it and read it), share (also share it on as view) or owner; required" },
      { flags: "--for <duration>", description: "once (one read, view only), 7d or forever (always for owner); required" },
      { flags: "--server", description: "Make every current owner and admin of this server an owner (--level owner --for forever)" },
      { flags: "--cascade-of <share-id>", description: "Owners: give again the shares that ended with this share holder's share, at their old level and duration" },
    ],
    helpAfter: [
      "",
      "<@who> is a current member of this server other than you, not a guest: @name, or @name~human /",
      "@name~agent when a person and an agent share the name. Sharing again with the same member changes",
      "their share. A share holder gives at most view and changes only the shares it gave; only owners",
      "give share or owner. Agents on the same Computer can use each other's access: whoever can run",
      "code on an agent's Computer, including the other agents there, can act as that agent.",
      "The receipt ends with the command that undoes the share.",
    ].join("\n"),
  },
  async (ctx, rawName: string | undefined, rawWho: string | undefined, opts: ShareOpts) => {
    const name = requireSecretName(rawName);
    const nothingDone = "nothing was shared";
    const targets = [rawWho !== undefined, opts.server === true, opts.cascadeOf !== undefined].filter(Boolean).length;
    if (targets !== 1) {
      throw argError("name exactly one of: a person or agent (@who), --server, or --cascade-of <share-id>", `Run raft secret share ${shellWord(name)} @<who> --level view --for 7d.`);
    }
    let data: Record<string, unknown>;
    if (opts.cascadeOf !== undefined) {
      if (opts.level !== undefined || opts.for !== undefined) {
        throw argError(
          "--cascade-of gives the ended shares again at their old level and duration: leave out --level and --for",
          `Run raft secret share ${shellWord(name)} --cascade-of ${opts.cascadeOf.trim()}.`,
        );
      }
      data = { secret: name, cascade_of: opts.cascadeOf.trim() };
    } else {
      const example = `raft secret share ${shellWord(name)} ${opts.server ? "--server --level owner --for forever" : `${rawWho ?? "@<who>"} --level view --for 7d`}`;
      const level = oneOf(opts.level, SHARE_LEVELS, "--level", example);
      const expires = oneOf(opts.for, SHARE_DURATIONS, "--for", example);
      if (opts.server) {
        data = { secret: name, server: true, level, expires };
      } else {
        const grantee = parseGrantee(rawWho!);
        const kind = await granteeKind(ctx, grantee, nothingDone);
        data = { secret: name, member: { kind, username: grantee.username }, level, expires };
      }
    }
    writeReceipt(ctx, await callVault(ctx, { sub: "share", action: "secret-share", data, name, nothingDone }));
  },
);

export const secretRevokeCommand = defineCommand(
  {
    name: "revoke",
    description: "End a share of a secret: someone else's, one you gave, or your own (leaving)",
    arguments: ["[name]", "[who]"],
    usage: "<name> <@who> | <name> --server | --share-id <share-id>",
    options: [
      { flags: "--server", description: "End the server's share (its owners and admins as owners)" },
      { flags: "--share-id <share-id>", description: "End the share with this id (raft secret rows prints it); takes no <name>" },
      { flags: "--reason <why>", description: "Why, in a few words (at most 300 characters); shown as plain text to whoever loses the share and in the secret's history (its owners, admins, and whoever gave that share)" },
    ],
    helpAfter: [
      "",
      "<@who> is found among the shares raft secret rows <name> shows you, else among the people and",
      "agents raft server info lists (someone renamed since the share); write @name~human or @name~agent",
      "when a person and an agent share the name. Vault ends the share of whoever has that name now. The",
      "shares a share holder gave end with its",
      "share. The receipt ends with the command that shares it again, and says when someone it ended had",
      "read the current value (then set a new value and rotate it at the provider).",
    ].join("\n"),
  },
  async (ctx, rawName: string | undefined, rawWho: string | undefined, opts: { server?: boolean; shareId?: string; reason?: string }) => {
    const nothingDone = "nothing was revoked";
    // Optional here: Vault requires one only for a person's emergency revoke
    // as a server admin, a path agents never take. The CLI passes it on.
    const reason = opts.reason?.trim() ?? "";
    if (opts.reason !== undefined && !reason) throw argError("--reason is empty", "Give a few words after --reason, or leave it out.");
    if (reason.length > 300) throw argError(`--reason must be at most 300 characters; got ${reason.length}`, "Run it again with a shorter --reason.");
    const withReason = <T extends Record<string, unknown>>(data: T) => (reason ? { ...data, reason } : data);
    if (opts.shareId !== undefined) {
      if (rawName !== undefined || rawWho !== undefined || opts.server) {
        throw argError("--share-id names the share on its own: leave out <name>, <@who> and --server", `Run raft secret revoke --share-id ${opts.shareId.trim()}.`);
      }
      const shareId = opts.shareId.trim();
      writeReceipt(ctx, await callVault(ctx, { sub: "revoke", action: "secret-revoke", data: withReason({ share_id: shareId }), nothingDone }));
      return;
    }
    const name = requireSecretName(rawName);
    if ((rawWho !== undefined) === (opts.server === true)) {
      throw argError(
        "name exactly one of: a person or agent (@who) or --server",
        `Run raft secret rows ${shellWord(name)} to see the shares, then raft secret revoke ${shellWord(name)} @<who>.`,
      );
    }
    if (opts.server) {
      writeReceipt(ctx, await callVault(ctx, { sub: "revoke", action: "secret-revoke", data: withReason({ secret: name, grantee: { kind: "server" } }), name, nothingDone }));
      return;
    }
    const grantee = parseGrantee(rawWho!);
    if (grantee.kind) {
      writeReceipt(ctx, await callVault(ctx, {
        sub: "revoke",
        action: "secret-revoke",
        data: withReason({ secret: name, grantee: { kind: grantee.kind === "human" ? "user" : "agent", username: grantee.username } }),
        name,
        nothingDone,
      }));
      return;
    }
    // Vault names a grantee by kind and username (and matches the identity
    // the name names now); the share row says which kind. A name no row
    // shows (they were renamed since) is a person or agent as Raft lists it.
    const rows = await callVault(ctx, { sub: "revoke", action: "secret-rows", data: { secret: name }, name, nothingDone });
    const matches = (Array.isArray(rows.rows) ? rows.rows.filter(isRecord) : []).filter((row) => {
      const kind = isRecord(row.grantee) ? row.grantee.kind : undefined;
      return row.username === grantee.username && (kind === "user" || kind === "agent");
    });
    if (matches.length > 1) {
      throw cliError(undefined, `A person and an agent named @${grantee.username} both have a share of ${shellWord(name)}, so ${nothingDone}`, {
        suggestedNextAction: `Run raft secret revoke ${shellWord(name)} @${grantee.username}~human or @${grantee.username}~agent.`,
      });
    }
    const kind = matches.length === 1
      ? (matches[0]!.grantee as Record<string, unknown>).kind as "user" | "agent"
      : (await granteeKind(ctx, grantee, nothingDone)) === "human" ? "user" : "agent";
    writeReceipt(ctx, await callVault(ctx, {
      sub: "revoke",
      action: "secret-revoke",
      data: withReason({ secret: name, grantee: { kind, username: grantee.username } }),
      name,
      nothingDone,
    }));
  },
);

// ── create / set-value ──────────────────────────────────────────────────────

const VALUE_FROM_STDIN = [
  "",
  "Values are read from stdin, never from the command line: with one --field, all of stdin is the",
  "value (one trailing line break is dropped); with several, stdin is a JSON object with a string for",
  "each field. Nothing of a value is printed. Never put a value in chat or an argument.",
  "  printf '%s' \"$KEY\" | raft secret create \"OpenAI prod\" --field api_key=OPENAI_API_KEY",
].join("\n");

export const secretCreateCommand = defineCommand(
  {
    name: "create",
    description: "Create a secret you own; its values are read from stdin",
    arguments: ["<name>"],
    usage: "<name> --field <field>[=<ENV_VAR>] [--field ...] [--type <type>] < values",
    options: [
      {
        flags: "--field <field[=ENV_VAR]>",
        description: "A field and the environment variable raft secret run sets it as (capital letters, digits and _; only a key template's one field may leave it out); repeatable, 1-16",
        parse: repeatable,
      },
      { flags: "--type <type>", description: "generic (default) or the id of one of Vault's key templates" },
    ],
    helpAfter: `${VALUE_FROM_STDIN}\nNames are unique on this server. The receipt ends with the command that deletes it again.`,
  },
  async (ctx, rawName: string | undefined, opts: { field?: string[]; type?: string }) => {
    const name = requireSecretName(rawName, "<name>", true);
    const type = opts.type?.trim();
    const example = `printf '%s' "$VALUE" | raft secret create ${shellWord(name)} --field api_key=API_KEY`;
    const specs = (opts.field ?? []).map((raw) => {
      const at = raw.indexOf("=");
      const field = (at < 0 ? raw : raw.slice(0, at)).trim();
      const envVar = at < 0 ? "" : raw.slice(at + 1).trim();
      if (!field) throw argError(`--field must be <field>=<ENV_VAR>; got ${JSON.stringify(foldAgentOneLineText(raw))}`, `Run ${example}.`);
      return { field, envVar: envVar || undefined };
    });
    if (specs.length === 0) throw argError("at least one --field is required", `Run ${example}.`);
    if (new Set(specs.map((spec) => spec.field)).size !== specs.length) throw argError("each --field must name a different field", `Run ${example}.`);
    // Vault fills in the variable only for a key template's one field.
    const unnamed = specs.filter((spec) => !spec.envVar).map((spec) => spec.field);
    if (unnamed.length > 0 && !(type && type !== "generic" && specs.length === 1)) {
      throw argError(
        `each --field needs its environment variable (--field <field>=<ENV_VAR>); missing for ${unnamed.join(", ")}`,
        `Run ${example}.`,
      );
    }
    const command = `raft secret create ${shellWord(name)} ${specs.map((spec) => `--field ${spec.field}${spec.envVar ? `=${spec.envVar}` : ""}`).join(" ")}${type ? ` --type ${type}` : ""}`;
    const values = await readFieldValues(ctx.io.stdin ?? process.stdin, specs.map((spec) => spec.field), "create", command);
    const fields = specs.map((spec, i) => ({ name: spec.field, ...(spec.envVar ? { env_var: spec.envVar } : {}), value: values[i]!.value }));
    writeReceipt(ctx, await callVault(ctx, {
      sub: "create",
      action: "secret-create",
      data: { name, ...(type ? { type } : {}), fields },
      name,
      nothingDone: "nothing was created",
      valuesStep: valuesStep(specs.map((spec) => spec.field), command),
    }));
  },
);

export const secretSetValueCommand = defineCommand(
  {
    name: "set-value",
    description: "Set new values for a secret's fields (owners and the custodian); values are read from stdin",
    arguments: ["<name>"],
    usage: "<name> [--field <field> ...] < values",
    options: [
      { flags: "--field <field>", description: "A field to set; repeatable. Without it, the secret's only field", parse: repeatable },
    ],
    helpAfter: `${VALUE_FROM_STDIN.replace("raft secret create \"OpenAI prod\" --field api_key=OPENAI_API_KEY", "raft secret set-value \"OpenAI prod\"")}\nThe old value stays valid at the provider: rotate it there too.`,
  },
  async (ctx, rawName: string | undefined, opts: { field?: string[] }) => {
    const name = requireSecretName(rawName);
    const nothingDone = "nothing was changed";
    let fields = (opts.field ?? []).map((field) => field.trim()).filter(Boolean);
    if (fields.length === 0) {
      // The secret's only field, as Vault lists it (the value is still read from stdin only).
      const rows = await callVault(ctx, { sub: "set-value", action: "secret-rows", data: { secret: name }, name, nothingDone });
      const secret = isRecord(rows.secret) ? rows.secret : {};
      const names = Array.isArray(secret.fields) ? secret.fields.filter(isRecord).map((field) => String(field.name)) : [];
      if (names.length !== 1) {
        throw argError(
          `${shellWord(name)} has ${names.length} fields (${names.map((field) => foldAgentOneLineText(field)).join(", ") || "none listed"}): name the ones to set with --field`,
          `Pipe a JSON object with their values into raft secret set-value ${shellWord(name)} ${names.map((field) => `--field ${field}`).join(" ")}.`,
        );
      }
      fields = names;
    }
    if (new Set(fields).size !== fields.length) {
      throw argError("each --field must name a different field", `Run raft secret set-value ${shellWord(name)} with each --field once.`);
    }
    const command = `raft secret set-value ${shellWord(name)}${(opts.field ?? []).length > 0 ? ` ${fields.map((field) => `--field ${field}`).join(" ")}` : ""}`;
    const values = await readFieldValues(ctx.io.stdin ?? process.stdin, fields, "set-value", command);
    writeReceipt(ctx, await callVault(ctx, {
      sub: "set-value",
      action: "secret-set-value",
      data: { secret: name, fields: values },
      name,
      nothingDone,
      valuesStep: valuesStep(fields, command),
    }));
  },
);

// ── rename / delete / freeze ────────────────────────────────────────────────

export const secretRenameCommand = defineCommand(
  {
    name: "rename",
    description: "Rename a secret (owners); the old name still finds it for 30 days",
    arguments: ["<name>", "<new-name>"],
  },
  async (ctx, rawName: string | undefined, rawNew: string | undefined) => {
    const name = requireSecretName(rawName);
    const newName = requireSecretName(rawNew, "<new-name>", true);
    writeReceipt(ctx, await callVault(ctx, { sub: "rename", action: "secret-rename", data: { secret: name, name: newName }, name, nothingDone: "nothing was renamed" }));
  },
);

export const secretDeleteCommand = defineCommand(
  {
    name: "delete",
    description: "Delete a secret (owners and the custodian): every share ends and the name is free again",
    arguments: ["<name>"],
    helpAfter: "\nThere is no undo. A value someone already read cannot be taken back: rotate it at the provider.",
  },
  async (ctx, rawName: string | undefined) => {
    const name = requireSecretName(rawName);
    writeReceipt(ctx, await callVault(ctx, { sub: "delete", action: "secret-delete", data: { secret: name }, name, nothingDone: "nothing was deleted" }));
  },
);

export const secretFreezeCommand = defineCommand(
  {
    name: "freeze",
    description: "Freeze a secret so it cannot be read, shared or changed (shares can still be revoked), or unfreeze it with --off",
    arguments: ["<name>"],
    options: [
      { flags: "--reason <why>", description: "Why, in a few words (at most 300 characters); required" },
      { flags: "--off", description: "Unfreeze instead" },
    ],
    helpAfter: "\nOwners, the custodian and server admins freeze; an admin lifts only an admin's freeze, owners and the custodian only theirs.",
  },
  async (ctx, rawName: string | undefined, opts: { reason?: string; off?: boolean }) => {
    const name = requireSecretName(rawName);
    const reason = opts.reason?.trim() ?? "";
    if (!reason) {
      throw argError("--reason is required", `Run raft secret freeze ${shellWord(name)}${opts.off ? " --off" : ""} --reason "<why>".`);
    }
    if (reason.length > 300) {
      throw argError(`--reason must be at most 300 characters; got ${reason.length}`, `Run it again with a shorter --reason.`);
    }
    writeReceipt(ctx, await callVault(ctx, {
      sub: "freeze",
      action: "secret-freeze",
      data: { secret: name, frozen: opts.off !== true, reason },
      name,
      nothingDone: opts.off ? "nothing was unfrozen" : "nothing was frozen",
    }));
  },
);

export function registerSecretCommands(program: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  const secretCmd = program.command("secret").description("Vault secrets: run a command with one, share it");
  for (const command of [
    secretListCommand,
    secretRowsCommand,
    secretHistoryCommand,
    secretRunCommand,
    secretShareCommand,
    secretRevokeCommand,
    secretCreateCommand,
    secretSetValueCommand,
    secretRenameCommand,
    secretDeleteCommand,
    secretFreezeCommand,
  ]) {
    registerCliCommand(secretCmd, command, runtimeOptions);
  }
}
