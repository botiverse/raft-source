// Agent-facing text of `raft secret`: Vault's answers (secret-list,
// secret-rows, secret-history, and the receipt + undo of every change), never
// a value (Vault sends none outside secret-env, which only `run` calls).
// Names, display names and reasons are free text: folded to one line.

import { foldAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";

import { axSurface } from "../../core/renderer";
import { isRecord, levelWord, shellWord } from "./_vault";

const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);
const one = (value: unknown, fallback = "?"): string => foldAgentOneLineText(str(value) ?? fallback);

/** ISO time to the minute, as Vault writes it (2026-12-03T02:00Z); an unparseable one prints as sent. */
function minute(value: unknown): string {
  if (typeof value === "number") return new Date(value).toISOString().replace(/:\d{2}\.\d{3}Z$/, "Z");
  const text = str(value);
  if (!text) return "?";
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace(/:\d{2}\.\d{3}Z$/, "Z") : foldAgentOneLineText(text);
}

/** Who a row or an action is: @username, else the display name (and the kind). */
function who(value: { name?: unknown; username?: unknown; kind?: unknown }): string {
  const username = str(value.username);
  const label = username ? `@${foldAgentOneLineText(username)}` : one(value.name, "someone");
  const kind = value.kind === "user" ? "person" : value.kind === "human" ? "person" : str(value.kind);
  return kind && kind !== "server" ? `${label} (${foldAgentOneLineText(kind)})` : label;
}

/** How long a row lasts: forever, once, or until its end (7d). */
function lasting(row: Record<string, unknown>): string {
  if (row.expires === "once") return "once";
  if (row.expires === "7d") return `until ${minute(row.expires_at)} (7d)`;
  if (row.expires === "forever") return "forever";
  return one(row.expires);
}

export const formatSecretList = axSurface(
  "raft secret list: the secrets you can use or keep (name, type, address, your level), or with --all every secret's name and type on the server. Never a value.",
  (input: { secrets: unknown[]; all: boolean }): string => {
    const rows = input.secrets.filter(isRecord);
    if (rows.length === 0) {
      return input.all
        ? "No secrets on this server yet.\n"
        : "No secrets are shared with you. If you need one, ask an owner to share it: raft secret list --all shows the names.\n";
    }
    const lines = [input.all ? `Secrets on this server (${rows.length}):` : `Secrets you can use or keep (${rows.length}):`];
    for (const row of rows) {
      const id = str(row.id);
      const address = id ? ` app:vault/${id.slice(0, 8)}` : "";
      const level = row.my_level === null || row.my_level === undefined
        ? input.all ? "no level" : "in your custody: you cannot read its value"
        : levelWord(row.my_level);
      lines.push(`- ${shellWord(one(row.name))} (${one(row.type)})${address}: ${level}`);
    }
    return `${lines.join("\n")}\n`;
  },
  {
    examples: [
      {
        args: [{ all: false, secrets: [
          { id: "1a2b3c4d-0000-4000-8000-000000000001", name: "OpenAI prod", type: "openai", my_level: "view", forwardable: false },
          { id: "5e6f7a8b-0000-4000-8000-000000000002", name: "Deploy key", type: "generic", my_level: null, forwardable: false },
        ] }],
      },
      { title: "none shared", args: [{ all: false, secrets: [] }] },
    ],
  },
);

function formatRow(row: Record<string, unknown>, ended: boolean): string {
  const grantee = isRecord(row.grantee) ? row.grantee : {};
  const holder = grantee.kind === "server"
    ? "this server's owners and admins (--server)"
    : who({ name: row.name, username: row.username, kind: grantee.kind });
  const sharedBy = isRecord(row.shared_by)
    ? str(row.shared_by.system) ? `Vault (${one(row.shared_by.system)})` : who({ name: row.shared_by.name, username: row.shared_by.username })
    : "?";
  const parts = [`- ${holder}: ${levelWord(row.level)}, ${lasting(row)}; shared by ${sharedBy} at ${minute(row.shared_at)}`];
  if (ended && isRecord(row.ended)) parts.push(`; ended ${minute(row.ended.at)} (${one(row.ended.reason)})`);
  else if (row.valid === false) parts.push("; not valid now");
  parts.push(`; share_id ${one(row.share_id)}`);
  return parts.join("");
}

export const formatSecretRows = axSurface(
  "raft secret rows: one secret (name, address, type, fields and their variables, revision, frozen), your level, and the shares you may see, with recently ended ones. Never a value.",
  (result: Record<string, unknown>): string => {
    const secret = isRecord(result.secret) ? result.secret : {};
    const fields = Array.isArray(secret.fields)
      ? secret.fields.filter(isRecord).map((field) => `${one(field.name)} as ${one(field.env_var)}`).join(", ")
      : "";
    const ref = str(secret.ref) ? ` ${one(secret.ref)}` : "";
    const revision = typeof secret.revision === "number" ? secret.revision : "?";
    const level = result.my_level === null || result.my_level === undefined ? "none (you see it as a server admin or its custodian)" : levelWord(result.my_level);
    const lines = [
      `${shellWord(one(secret.name))}${ref} (${one(secret.type)}, revision ${revision}): your level ${level}`,
      `Fields: ${fields || "none listed"}`,
    ];
    if (isRecord(secret.frozen)) {
      lines.push(`Frozen by ${one(secret.frozen.by)} at ${minute(secret.frozen.at)}: ${one(secret.frozen.reason, "no reason given")}`);
    }
    const active = Array.isArray(result.rows) ? result.rows.filter(isRecord) : [];
    const ended = Array.isArray(result.recently_ended) ? result.recently_ended.filter(isRecord) : [];
    lines.push(`Shares (${active.length}):`, ...active.map((row) => formatRow(row, false)));
    if (ended.length > 0) lines.push(`Ended in the last 30 days (${ended.length}):`, ...ended.map((row) => formatRow(row, true)));
    return `${lines.join("\n")}\n${formatRenamedNote(result) ?? ""}`;
  },
  {
    examples: [
      {
        args: [{
          secret: { id: "1a2b3c4d-0000-4000-8000-000000000001", ref: "app:vault/1a2b3c4d", name: "OpenAI prod", type: "openai", fields: [{ name: "api_key", env_var: "OPENAI_API_KEY" }], revision: 3, frozen: null },
          my_level: "owner",
          rows: [
            { share_id: "9f8e7d6c-0000-4000-8000-000000000001", grantee: { kind: "user", id: "u1" }, name: "Alice", username: "alice", level: "owner", expires: "forever", expires_at: null, shared_by: { kind: "human", id: "u1", name: "Alice", username: "alice" }, shared_at: "2026-11-20T10:00:00.000Z", parent_id: null, state: "active", valid: true },
            { share_id: "9f8e7d6c-0000-4000-8000-000000000002", grantee: { kind: "agent", id: "a1" }, name: "Atlas", username: "atlas", level: "view", expires: "7d", expires_at: "2026-12-03T02:00:00.000Z", shared_by: { kind: "human", id: "u1", name: "Alice", username: "alice" }, shared_at: "2026-11-26T02:00:00.000Z", parent_id: null, state: "active", valid: true },
          ],
          recently_ended: [],
        }],
      },
    ],
  },
);

/** Record ids (secret, row, item) and identity ids are not for agents: identities print as their kind. */
const HISTORY_HIDDEN_KEYS = ["seq", "at", "action", "actor", "secretId", "itemId", "rowId", "parentId"];
function historyValue(value: unknown): string {
  if (typeof value === "string") return foldAgentOneLineText(value);
  if (isRecord(value) && typeof value.kind === "string" && ("id" in value || "username" in value)) {
    return str(value.username) ? `@${foldAgentOneLineText(String(value.username))}` : foldAgentOneLineText(value.kind === "user" ? "person" : value.kind);
  }
  if (isRecord(value)) {
    return foldAgentOneLineText(JSON.stringify(Object.fromEntries(Object.entries(value).filter(([key]) => key !== "id"))));
  }
  return foldAgentOneLineText(JSON.stringify(value) ?? String(value));
}

export const formatSecretHistory = axSurface(
  "raft secret history: a secret's recorded actions, newest first (when, what, who, and the identities and levels involved), never a value; the command for the next page when there is one.",
  (input: { result: Record<string, unknown>; name: string }): string => {
    const events = Array.isArray(input.result.events) ? input.result.events.filter(isRecord) : [];
    const lines = events.length === 0 ? ["No recorded actions you may see."] : [];
    for (const event of events) {
      const actor = isRecord(event.actor) ? who({ name: event.actor.name, username: event.actor.username }) : "?";
      const details = Object.entries(event)
        .filter(([key]) => !HISTORY_HIDDEN_KEYS.includes(key))
        .map(([key, value]) => `${foldAgentOneLineText(key)}=${historyValue(value)}`);
      lines.push(`- ${minute(event.at)} ${one(event.action)} by ${actor}${details.length > 0 ? `: ${details.join(" ")}` : ""}`);
    }
    const before = input.result.next_before;
    if (typeof before === "number") lines.push(`Older: raft secret history ${shellWord(input.name)} --before ${before}`);
    return `${lines.join("\n")}\n${formatRenamedNote(input.result) ?? ""}`;
  },
  {
    examples: [
      {
        args: [{
          name: "OpenAI prod",
          result: {
            secret: { id: "1a2b3c4d-0000-4000-8000-000000000001", ref: "app:vault/1a2b3c4d", name: "OpenAI prod" },
            events: [
              { seq: 41, action: "secret-share", at: 1795658400000, actor: { kind: "human", id: "u1", name: "Alice", username: "alice" }, secretId: "1a2b3c4d-0000-4000-8000-000000000001", rowId: "9f8e7d6c-0000-4000-8000-000000000002", grantee: { kind: "agent", id: "a1" }, level: "view", expires: "7d" },
            ],
            next_before: null,
          },
        }],
      },
    ],
  },
);

/** Vault found the secret by a name it had before a rename: say the name to use now. */
function formatRenamedNote(result: Record<string, unknown>): string | null {
  if (!isRecord(result.renamed) || result.receipt !== undefined) return null;
  return `${shellWord(one(result.renamed.from))} is now named ${shellWord(one(result.renamed.to))}: use the new name.\n`;
}

export const formatSecretReceipt = axSurface(
  "raft secret share/revoke/create/set-value/rename/delete/freeze: Vault's one-line receipt of what changed, the command that undoes it when there is one, the command that shares ended shares again, and the new name when an old one was used. Never a value.",
  (result: Record<string, unknown>): string => {
    const lines = [one(result.receipt, "Done.")];
    // An undo is one command, or (sharing ended shares again) one per share.
    const undo = Array.isArray(result.undo) ? result.undo.map(str).filter((cmd): cmd is string => cmd !== null) : [str(result.undo)].filter((cmd): cmd is string => cmd !== null);
    for (const command of undo) lines.push(`Undo: ${foldAgentOneLineText(command)}`);
    const again = str(result.again);
    if (again) lines.push(`Share the ended shares again: ${foldAgentOneLineText(again)}`);
    return `${lines.join("\n")}\n`;
  },
  {
    examples: [
      {
        args: [{ share_id: "9f8e7d6c-0000-4000-8000-000000000002", receipt: "Shared \"OpenAI prod\" with @atlas: can view, until 2026-12-03T02:00Z (7d). Anyone who can run code on this agent's Computer, including its other agents, can act as it.", undo: "raft secret revoke \"OpenAI prod\" @atlas" }],
      },
      { title: "shared again: one undo per share", args: [{ receipt: "Shared \"OpenAI prod\" again with 2 holders.", undo: ["raft secret revoke \"OpenAI prod\" @atlas", "raft secret revoke \"OpenAI prod\" @bob"] }] },
      { title: "no undo", args: [{ receipt: "Deleted \"OpenAI prod\"; its 2 shares ended. A value someone already read cannot be taken back: rotate it at the provider.", undo: null }] },
    ],
  },
);
