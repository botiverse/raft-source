// #proj-o11y:#47: a profile's agent key (`raft agent login`, sent straight to
// the Server) that the Server refused for good is remembered across `raft`
// processes, so a caller that runs `raft` in a loop stops sending it. The rule
// is the daemon's for the keys it holds (packages/daemon runnerCredentialRenewal.ts):
// answered locally until `untilMs` (now + 10 minutes, or the Server's
// Retry-After if longer); then one request goes to the Server to check again,
// and the next check is set before it is sent so concurrent processes stay
// local. An accepted key forgets the record.
//
// One small file per agent, next to its CLI state (resolveStateDbPath:
// `<raft home>/agent-state/<agentId>/`). It names the key only by a sha256
// prefix, never the key. Anything unreadable or malformed is ignored: the
// request is sent as if nothing were remembered.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveStateDbPath } from "./agentLedger";

/** How long a refused key is answered locally before one request checks it again (daemon: AGENT_CREDENTIAL_REFUSED_RECHECK_MS). */
export const CREDENTIAL_REFUSAL_RECHECK_MS = 10 * 60_000;

/** Longest a record may lie ahead: the Server bounds its Retry-After at one day. */
const MAX_RECORD_AHEAD_MS = 24 * 60 * 60_000;

const FILENAME = "credential-refusal.json";

export interface CredentialRefusalRecord {
  /** sha256 of the key, hex, first 16 characters. */
  keyHash: string;
  status: number;
  code: string;
  untilMs: number;
}

export function credentialKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function recordPath(agentId: string, env: NodeJS.ProcessEnv): string {
  return path.join(path.dirname(resolveStateDbPath(agentId, env)), FILENAME);
}

function readRecord(agentId: string, env: NodeJS.ProcessEnv): CredentialRefusalRecord | null {
  try {
    const value = JSON.parse(fs.readFileSync(recordPath(agentId, env), "utf8")) as Partial<CredentialRefusalRecord> | null;
    if (
      !value
      || typeof value.keyHash !== "string"
      || typeof value.code !== "string"
      || typeof value.status !== "number"
      || typeof value.untilMs !== "number"
      || !Number.isFinite(value.untilMs)
    ) return null;
    return { keyHash: value.keyHash, status: value.status, code: value.code, untilMs: value.untilMs };
  } catch {
    return null;
  }
}

function writeRecord(agentId: string, record: CredentialRefusalRecord, env: NodeJS.ProcessEnv): void {
  try {
    const filePath = recordPath(agentId, env);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(record), { encoding: "utf8", flag: "wx", mode: 0o600 });
      fs.renameSync(temporary, filePath);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  } catch {
    // Best effort: without the record the next process sends once more.
  }
}

/**
 * The remembered refusal of `key` while it is still answered locally, else
 * null. When its time to check again has come, null is returned once and the
 * next check is set CREDENTIAL_REFUSAL_RECHECK_MS ahead, so only this request
 * goes to the Server.
 */
export function rememberedCredentialRefusal(
  agentId: string,
  key: string,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): { status: number; code: string; retryAfterSeconds: number } | null {
  const record = readRecord(agentId, env);
  if (!record || record.keyHash !== credentialKeyHash(key)) return null;
  // A record further ahead than any Server Retry-After (at most a day) was
  // written under a wrong clock: check again now rather than block for longer.
  if (nowMs >= record.untilMs || record.untilMs - nowMs > MAX_RECORD_AHEAD_MS) {
    writeRecord(agentId, { ...record, untilMs: nowMs + CREDENTIAL_REFUSAL_RECHECK_MS }, env);
    return null;
  }
  return {
    status: record.status,
    code: record.code,
    retryAfterSeconds: Math.max(1, Math.ceil((record.untilMs - nowMs) / 1000)),
  };
}

/** Remember that the Server refused `key` for good (`code`), for 10 minutes or its Retry-After if longer. */
export function rememberCredentialRefusal(
  agentId: string,
  key: string,
  refusal: { status: number; code: string; retryAfterSeconds?: number | null },
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  const retryAfterMs = refusal.retryAfterSeconds && Number.isFinite(refusal.retryAfterSeconds) && refusal.retryAfterSeconds > 0
    ? refusal.retryAfterSeconds * 1000
    : 0;
  writeRecord(agentId, {
    keyHash: credentialKeyHash(key),
    status: refusal.status,
    code: refusal.code,
    untilMs: nowMs + Math.max(CREDENTIAL_REFUSAL_RECHECK_MS, retryAfterMs),
  }, env);
}

/** The Server took `key`: forget a remembered refusal of it (a record of another key is left alone). */
export function forgetCredentialRefusal(agentId: string, key: string, env: NodeJS.ProcessEnv = process.env): void {
  const record = readRecord(agentId, env);
  if (!record || record.keyHash !== credentialKeyHash(key)) return;
  try {
    fs.rmSync(recordPath(agentId, env), { force: true });
  } catch {
    // Best effort.
  }
}
