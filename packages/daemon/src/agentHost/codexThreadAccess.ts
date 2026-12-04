// Task #113: which Codex access mode each agent's Codex thread was created
// under, and whether a launch may resume it.
//
// Codex keeps a thread's sandbox with the thread: `thread/resume` reports and
// applies the saved one, whatever `-c sandbox_mode` the resuming app-server
// got (codex 0.172.0: a thread that ran a turn under danger-full-access
// resumes as dangerFullAccess under `-c sandbox_mode="workspace-write"`, and
// the reverse). OAR sends no per-thread sandbox on resume today. So a launch
// whose codexAccess differs from its thread's starts a fresh thread.
//
// This guard stays even once OAR sends per-thread sandbox overrides on resume
// and fork: it is the layer Raft owns, and it is what keeps a thread whose
// mode Raft cannot prove from being resumed.
//
// Fail closed: a launch in Auto or Inherit resumes only a thread the record
// proves was created in that mode (Inherit: under the same config.toml
// bytes), and only when the record can be rewritten. An unknown thread (no
// record, another thread's record, an unreadable record) counts as All
// Access, as every thread before this feature was: an All Access launch
// resumes it as today.
//
// The record is the daemon's own (`<agents dir>/.agent-state/<agentId>/`),
// outside every workspace and writable root. It keeps the agent's last
// threads (All Access ones too), so a thread recorded under another mode is a
// mismatch in both directions, also for a recycled session's fallback.
//
// Inherit: the hash covers the files Codex 0.172 layers its sandbox and
// approval settings from (`codexInheritConfigDirs`), so a change to any of
// them starts a fresh thread instead of resuming one made under other rules.
// Not covered: macOS managed preferences (MDM), a cloud `config_server`, and
// on Windows Codex's own system folder (only `/etc/codex` is probed).

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentConfig, CodexAccess } from "@botiverse/raft-shared";
import { resolveCodexHomeRootFromConfig } from "../drivers/codexHome";
import { agentStateFile, readPlainSmallFile, writeAgentStateText } from "../agentStateFiles";

const FILE_NAME = "codex-thread-access.json";
const MAX_BYTES = 8 * 1024;

/** A thread's mode: All Access (`full`, absent codexAccess) or a codexAccess choice. */
export type CodexThreadMode = "full" | CodexAccess;

export interface CodexThreadAccessRecord {
  threadId: string;
  mode: CodexThreadMode;
  /** Inherit only: sha256 of the effective config.toml at launch (`codexInheritConfigHash`). */
  configHash?: string;
}

export type CodexThreadAccessRead =
  | { kind: "record"; record: CodexThreadAccessRecord }
  | { kind: "none" }
  | { kind: "unreadable" };

/** What a launch runs under: its mode and, for Inherit, its config hash (null: the config could not be read). */
export interface CodexLaunchMode {
  mode: CodexThreadMode;
  configHash?: string | null;
}

export interface CodexThreadAccessStoreLike {
  /** The record of `threadId` (`none`: not recorded). */
  read(agentId: string, threadId: string): CodexThreadAccessRead;
  /** False when the record could not be written. */
  write(agentId: string, record: CodexThreadAccessRecord): boolean;
}

function isMode(value: unknown): value is CodexThreadMode {
  return value === "full" || value === "auto" || value === "inherit";
}

/** How many of an agent's threads the record keeps (newest first): enough for a recycled session's fallback to the one before. */
export const CODEX_THREAD_ACCESS_MAX_THREADS = 16;

function parseRecord(value: unknown): CodexThreadAccessRecord | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.threadId !== "string" || !item.threadId || !isMode(item.mode)) return null;
  return { threadId: item.threadId, mode: item.mode, ...(typeof item.configHash === "string" ? { configHash: item.configHash } : {}) };
}

export class CodexThreadAccessStore implements CodexThreadAccessStoreLike {
  constructor(private readonly agentsDir: string) {}

  /** Every recorded thread, newest first; null when the file exists but can't be read as a record. */
  private readAll(agentId: string): CodexThreadAccessRecord[] | null {
    let file: string;
    try {
      file = agentStateFile(this.agentsDir, agentId, FILE_NAME);
    } catch {
      return null;
    }
    try {
      lstatSync(file);
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? [] : null;
    }
    const raw = readPlainSmallFile(file, MAX_BYTES);
    // The file exists: anything but a plain small JSON record is unreadable.
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!Array.isArray(parsed.threads)) return null;
      const threads = parsed.threads.map(parseRecord);
      return threads.every((thread): thread is CodexThreadAccessRecord => thread !== null) ? threads : null;
    } catch {
      return null;
    }
  }

  read(agentId: string, threadId: string): CodexThreadAccessRead {
    const threads = this.readAll(agentId);
    if (threads === null) return { kind: "unreadable" };
    const record = threads.find((thread) => thread.threadId === threadId);
    return record ? { kind: "record", record } : { kind: "none" };
  }

  write(agentId: string, record: CodexThreadAccessRecord): boolean {
    // An unreadable file is replaced: the threads it held become unknown (All Access), which fails closed.
    const threads = [record, ...(this.readAll(agentId) ?? []).filter((thread) => thread.threadId !== record.threadId)]
      .slice(0, CODEX_THREAD_ACCESS_MAX_THREADS);
    try {
      writeAgentStateText(agentStateFile(this.agentsDir, agentId, FILE_NAME), `${JSON.stringify({ threads })}\n`);
      return true;
    } catch {
      return false;
    }
  }
}

/** The hash recorded when none of the config files exists (a valid state). */
export const CODEX_CONFIG_ABSENT_HASH = "absent";

/** Codex's system config folder (Unix; Codex reads the same names there on macOS). */
export const CODEX_SYSTEM_CONFIG_DIR = "/etc/codex";

/** The files each Codex config folder may hold that set sandbox or approval rules. */
const CODEX_LAYER_FILES = ["config.toml", "managed_config.toml", "requirements.toml"] as const;

/**
 * The folders Codex 0.172 layers its config from, probed with `config/read`
 * (`includeLayers`): the system folder, the agent's CODEX_HOME (its env vars,
 * else the daemon's, resolved against the workspace as drivers/codexHome.ts
 * does, else ~/.codex), and a project `.codex` folder in the working folder
 * and each folder above it. Codex loads a project folder only when the
 * project is trusted (recorded in the user config.toml, so covered too) and
 * stops at the project root; every ancestor is listed anyway, which can only
 * start a fresh thread more often, never resume one under other rules.
 */
export function codexInheritConfigDirs(
  config: AgentConfig,
  workingDirectory: string,
  opts: { homeDir?: string; baseEnv?: Record<string, string | undefined>; systemDir?: string } = {},
): string[] {
  const dirs = [opts.systemDir ?? CODEX_SYSTEM_CONFIG_DIR];
  dirs.push(resolveCodexHomeRootFromConfig(config, opts.homeDir ?? os.homedir(), workingDirectory, opts.baseEnv ?? process.env));
  let current = path.resolve(workingDirectory);
  for (;;) {
    dirs.push(path.join(current, ".codex"));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return [...new Set(dirs)];
}

/**
 * Inherit: one sha256 over every file Codex reads its sandbox and approval
 * rules from: in each folder of `codexInheritConfigDirs`, `config.toml`,
 * `managed_config.toml`, `requirements.toml` and the exec-policy files
 * `rules/*.rules`, each by path and bytes. None of them existing is
 * `CODEX_CONFIG_ABSENT_HASH`; any read failure other than a missing file is
 * null (unprovable, so Inherit starts fresh).
 */
export function codexInheritConfigHash(
  config: AgentConfig,
  workingDirectory: string,
  opts: {
    homeDir?: string;
    baseEnv?: Record<string, string | undefined>;
    systemDir?: string;
    readFile?: (file: string) => Buffer;
    readDir?: (dir: string) => string[];
  } = {},
): string | null {
  const readFile = opts.readFile ?? ((target: string) => readFileSync(target));
  const readDir = opts.readDir ?? ((target: string) => readdirSync(target));
  const missing = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  };
  const hash = createHash("sha256");
  let found = false;
  const addFile = (file: string): boolean => {
    try {
      const bytes = readFile(file);
      hash.update(`${file}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
      found = true;
      return true;
    } catch (error) {
      return missing(error);
    }
  };
  for (const dir of codexInheritConfigDirs(config, workingDirectory, opts)) {
    for (const name of CODEX_LAYER_FILES) {
      if (!addFile(path.join(dir, name))) return null;
    }
    const rulesDir = path.join(dir, "rules");
    let entries: string[];
    try {
      entries = readDir(rulesDir);
    } catch (error) {
      if (missing(error)) continue;
      return null;
    }
    for (const name of [...entries].filter((entry) => entry.endsWith(".rules")).sort()) {
      if (!addFile(path.join(rulesDir, name))) return null;
    }
  }
  return found ? hash.digest("hex") : CODEX_CONFIG_ABSENT_HASH;
}

export type CodexResumeDecision =
  | { resume: true }
  | { resume: false; reason: "mode_changed" | "mode_unproven" | "config_changed" | "record_unwritable" };

/**
 * Whether a launch under `launch` may resume `threadId`, given the record.
 * Resuming in Auto or Inherit also rewrites the record (a record that can't
 * be written can't prove the next launch either): a failed write starts fresh.
 */
export function codexResumeDecision(
  agentId: string,
  threadId: string,
  launch: CodexLaunchMode,
  store: CodexThreadAccessStoreLike,
): CodexResumeDecision {
  const read = store.read(agentId, threadId);
  const known = read.kind === "record" && read.record.threadId === threadId ? read.record : null;
  // An unknown thread was created under All Access (every thread before task #113).
  const threadMode: CodexThreadMode = known?.mode ?? "full";
  if (launch.mode === "full") {
    return threadMode === "full" ? { resume: true } : { resume: false, reason: "mode_changed" };
  }
  if (!known) return { resume: false, reason: "mode_unproven" };
  if (known.mode !== launch.mode) return { resume: false, reason: "mode_changed" };
  if (launch.mode === "inherit" && (launch.configHash == null || known.configHash !== launch.configHash)) {
    return { resume: false, reason: "config_changed" };
  }
  if (!store.write(agentId, known)) return { resume: false, reason: "record_unwritable" };
  return { resume: true };
}

/** The record for a thread a launch opened (fresh or resumed) under `launch`; null when there is nothing provable to record. */
export function codexThreadRecord(threadId: string, launch: CodexLaunchMode): CodexThreadAccessRecord | null {
  if (launch.mode === "inherit") {
    // An unreadable config proves nothing: the next Inherit launch starts fresh.
    if (launch.configHash == null) return null;
    return { threadId, mode: "inherit", configHash: launch.configHash };
  }
  return { threadId, mode: launch.mode };
}
