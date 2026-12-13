// `api.exportDiagnostics()` — one local zip of this Computer's logs and
// installer/upgrade records for a support report (#132, PR 1). Shared by the
// CLI (`raft-computer diagnostics export`), Raft Desktop and, later, the
// daemon's report-issue path; all of them get the same whitelist, redaction,
// time window and caps from here.
//
// Local only: no login, no running service, no network. It reads files under
// `<Raft home>/computer/` and the network-free status report (`status --json`;
// NOT `doctor`, which preflights every server over the network), so it still
// works when the login has dropped — the case it exists for.
//
// What goes in is a WHITELIST of names (exact names, or strict patterns: UTC
// dates, sha256 hex, UUIDs). Everything else under the Computer directory is
// ignored, including `user-session.json` and `servers/<id>/runner.state.json`
// (the sk_computer_* key). Every file is read only if it is a regular file
// reached without following a symbolic link: each path component is lstat'ed,
// the file is opened with O_NOFOLLOW where the platform has it, the opened
// descriptor must be the file that was lstat'ed, and its real path must lie
// inside the Computer directory. Agents usually run as the same OS user and can
// write into this directory; a link planted as `installer/diagnostics/x.json`
// must not smuggle `runner.state.json` into a bundle the user sends away.
//
// Redaction is the shared rule set (`redactDiagnosticText`) over the WHOLE text
// before it is split into lines (a PEM block cut by the byte cap is masked too,
// as in the daemon's boundAndRedactLogTail), after the account segment of home
// paths is replaced by `~` so the rest of a path stays readable. URLs keep
// origin and path; query and credentials are masked. JSON records are walked:
// values under keys that look like token/key/secret/password/env are replaced
// whole, every other string gets the same text rules. A file in which a Raft
// key prefix (sk_computer_, …) still appears after redaction is dropped whole.
// This is a scrubber, not a guarantee: the user decides whether to send it.
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { COMPUTER_CLI_DESKTOP_LOG_NAMES, redactDiagnosticText } from "@botiverse/raft-shared";
import { ComputerError } from "./lib/errors";
import { LOG_MAX_DAYS } from "./logRotation";
import { computerDir, isValidServerId } from "./paths";
import { buildStatusReport } from "./status";
import { COMPUTER_VERSION } from "./version";
import { buildZip, prepareZipEntry, zipEntryArchiveBytes, ZIP_END_RECORD_BYTES, type PreparedZipEntry } from "./diagnosticsZip";

const MiB = 1024 * 1024;
/** Each log file: at most its last 8 MiB are read (then filtered to the window). */
export const DIAGNOSTICS_LOG_TAIL_MAX_BYTES = 8 * MiB;
export const DIAGNOSTICS_LINE_MAX_CHARS = 2000;
/** Each JSON record: larger files are skipped (the installer's own read cap). */
export const DIAGNOSTICS_JSON_MAX_BYTES = 1 * MiB;
export const DIAGNOSTICS_BUNDLE_MAX_UNCOMPRESSED_BYTES = 64 * MiB;
/**
 * The zip's size cap: the one number to change if the Hands attachment limit
 * changes: 10 MiB matches today's Hands feedback attachment limit (#132, AndyLok). When the bundle would pass
 * either cap, the least important files are left out, oldest archives first.
 */
export const DIAGNOSTICS_BUNDLE_MAX_ZIP_BYTES = 10 * MiB;
/** Room kept under both caps for manifest.json and status.json. */
const RESERVED_BYTES = 1 * MiB;
export const DIAGNOSTICS_KEEP_BUNDLES = 5;
/** Files per bundle (ZIP32 holds 65,535 entries; a flooded record dir must not reach it). */
export const DIAGNOSTICS_MAX_FILES = 2000;
/** Newest installer receipts kept whatever the window (upgrade trouble is often days old). */
export const DIAGNOSTICS_ALWAYS_RECEIPTS = 5;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const DIAGNOSTICS_DEFAULT_WINDOW_MS = DAY_MS;
export const DIAGNOSTICS_MAX_WINDOW_MS = LOG_MAX_DAYS * DAY_MS;
export const DIAGNOSTICS_SINCE_CHOICES = { "1h": HOUR_MS, "24h": DAY_MS, "7d": 7 * DAY_MS, "14d": 14 * DAY_MS } as const;
export type DiagnosticsSince = keyof typeof DIAGNOSTICS_SINCE_CHOICES;

export interface DiagnosticsWindow {
  from: Date;
  to: Date;
}

function invalidWindow(message: string): never {
  throw new ComputerError("DIAGNOSTICS_INVALID_WINDOW", message);
}

function parseInstant(raw: string, flag: string): Date {
  // A zone is required: a bare local time names no instant.
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/.test(raw.trim())) {
    invalidWindow(`${flag} must be an ISO time with a zone, e.g. 2026-11-24T08:00:00Z (got ${JSON.stringify(raw)})`);
  }
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms)) invalidWindow(`${flag} is not a valid time: ${JSON.stringify(raw)}`);
  return new Date(ms);
}

/**
 * The export window: `since` (1h|24h|7d|14d) OR `from`/`to`; default the last
 * 24 hours; at most 14 days (dated archives are kept that long).
 */
export function resolveDiagnosticsWindow(
  input: { since?: string; from?: string; to?: string },
  now: Date = new Date(),
): DiagnosticsWindow {
  if (input.since !== undefined && (input.from !== undefined || input.to !== undefined)) {
    invalidWindow("use either --since or --from/--to, not both");
  }
  if (input.since !== undefined) {
    const span = (DIAGNOSTICS_SINCE_CHOICES as Record<string, number>)[input.since];
    if (span === undefined) invalidWindow(`--since must be one of ${Object.keys(DIAGNOSTICS_SINCE_CHOICES).join(", ")} (got ${JSON.stringify(input.since)})`);
    return { from: new Date(now.getTime() - span), to: now };
  }
  const to = input.to !== undefined ? parseInstant(input.to, "--to") : now;
  const from = input.from !== undefined ? parseInstant(input.from, "--from") : new Date(to.getTime() - DIAGNOSTICS_DEFAULT_WINDOW_MS);
  if (from.getTime() >= to.getTime()) invalidWindow("--from must be before --to");
  if (to.getTime() - from.getTime() > DIAGNOSTICS_MAX_WINDOW_MS) {
    invalidWindow(`the window can be at most ${LOG_MAX_DAYS} days (older logs are not kept)`);
  }
  return { from, to };
}

// --- redaction --------------------------------------------------------------

const MASK = "***REDACTED***";
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
/** A Raft credential prefix still present after redaction drops the whole file. */
// Real keys: `sk_{computer,machine,agent}_<hex>` (server), `sap_<base64url>`
// (daemon credential proxy). No left boundary (a glued `xsk_computer_…` is
// exactly what slips past the shared rule); the tail must hold a digit within
// its first 64 characters, as the shared rule asks, so identifiers such as
// `task_agent_identifier` do not drop a whole log.
export const RAFT_KEY_SURVIVOR = /(?:sk_(?:computer|machine|agent|daemon)|sap)_(?=[A-Za-z0-9_-]{0,63}[0-9])[A-Za-z0-9_-]{8,}/;
/** Single-use attach tokens (`dvat_<uuid>`) the shared rules do not know; masked here. */
const ATTACH_TOKEN = /dvat_[0-9A-Fa-f-]{8,}/g;

/**
 * The account segment of a home path becomes `~` (`/home/bob/x` → `~/x`,
 * `C:\Users\Bob Smith\x` → `~\x`), so the shared rule set's whole-path mask
 * does not fire and the rest of the path stays readable. Windows account
 * names may hold spaces, so there the name runs to the next separator.
 */
export function maskHomeAccounts(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9_.~-])\/(?:Users|home)\/[^/\s"'`;,)<>:]+/g, "~")
    .replace(/(?<![A-Za-z0-9])[A-Za-z]:(\\{1,4}|\/)Users\1[^\\/"'`\r\n<>|:*?]+/gi, "~");
}

/** Home accounts, then the shared rules over the whole text, then orphan PEM halves. */
export function redactDiagnosticsText(text: string): string {
  let out = redactDiagnosticText(maskHomeAccounts(text), { urls: "query" }).replace(ATTACH_TOKEN, MASK);
  const end = PEM_END.exec(out);
  if (end && !PEM_BEGIN.test(out.slice(0, end.index))) {
    out = `${MASK}${out.slice(end.index + end[0].length)}`;
  }
  const begin = PEM_BEGIN.exec(out);
  if (begin && !PEM_END.test(out.slice(begin.index))) {
    out = `${out.slice(0, begin.index)}${MASK}`;
  }
  return out;
}

const SENSITIVE_KEY = /token|key|secret|passw|env|credential|authori[sz]ation|cookie|signature/i;

/** A JSON value with sensitive-looking keys masked whole and every string redacted. */
export function redactDiagnosticsJson(value: unknown): unknown {
  if (typeof value === "string") return redactDiagnosticsText(value);
  if (Array.isArray(value)) return value.map(redactDiagnosticsJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      const safeKey = redactDiagnosticsText(key);
      out[safeKey] = SENSITIVE_KEY.test(key) && inner !== null && typeof inner !== "boolean"
        ? MASK
        : redactDiagnosticsJson(inner);
    }
    return out;
  }
  return value;
}

function countRedactions(text: string): number {
  let n = 0;
  for (const marker of [MASK, "[REDACTED_QUERY]", "[REDACTED_USER]", "[REDACTED_PASSWORD]"]) {
    for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + marker.length)) n += 1;
  }
  return n;
}

// --- window filtering of log lines ------------------------------------------

// The daemon logger's "2026-09-15 11:50:00Z", ISO "…T…(.sss)Z/+hh:mm", and the
// compact upgrade-log form "20260915T115000Z". A zone is required.
const LINE_TIMESTAMP = /^\[?(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/;
const COMPACT_TIMESTAMP = /^\[?(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/;

// Raft Desktop's shell log writes JSON lines that start with the instant.
const JSON_TS = /^\{"ts":"(\d{4}-\d{2}-\d{2}T[^"]*(?:Z|[+-]\d{2}:?\d{2}))"/;

function lineInstant(line: string): number | null {
  const json = JSON_TS.exec(line);
  if (json) {
    const ms = Date.parse(json[1]!);
    return Number.isFinite(ms) ? ms : null;
  }
  const iso = LINE_TIMESTAMP.exec(line);
  if (iso) {
    const ms = Date.parse(`${iso[1]}T${iso[2]}`);
    return Number.isFinite(ms) ? ms : null;
  }
  const c = COMPACT_TIMESTAMP.exec(line);
  if (c) {
    const ms = Date.parse(`${c[1]}-${c[2]}-${c[3]}T${c[4]}:${c[5]}:${c[6]}Z`);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export interface FilteredLog {
  text: string;
  linesKept: number;
  linesOutsideWindow: number;
  undatedLines: number;
  linesCut: number;
}

/**
 * Lines with a leading timestamp are kept when it lies within the window; a
 * line without one continues the previous dated line (stack traces). Lines
 * before the first dated one are dropped and counted. A file with no dated
 * line at all (installer launch output) is kept whole when it was written
 * during or after the window's start.
 */
export function filterLogToWindow(redacted: string, window: DiagnosticsWindow, mtime: Date): FilteredLog {
  const all = redacted.split(/\r?\n/).filter((line) => line.length > 0);
  const fromMs = window.from.getTime();
  const toMs = window.to.getTime();
  const kept: string[] = [];
  let linesOutsideWindow = 0;
  let undatedLines = 0;
  let inherited: boolean | null = null;
  let dated = 0;
  for (const line of all) {
    const ms = lineInstant(line);
    if (ms !== null) {
      dated += 1;
      inherited = ms >= fromMs && ms <= toMs;
    } else if (inherited === null) {
      undatedLines += 1;
      continue;
    }
    if (inherited) kept.push(line);
    else linesOutsideWindow += 1;
  }
  let lines = kept;
  if (dated === 0) {
    const fresh = mtime.getTime() >= fromMs;
    lines = fresh ? all : [];
    undatedLines = fresh ? 0 : all.length;
  }
  let linesCut = 0;
  const bounded = lines.map((line) => {
    if (line.length <= DIAGNOSTICS_LINE_MAX_CHARS) return line;
    linesCut += 1;
    return `${line.slice(0, DIAGNOSTICS_LINE_MAX_CHARS)}...[truncated]`;
  });
  return {
    text: bounded.length > 0 ? `${bounded.join("\n")}\n` : "",
    linesKept: bounded.length,
    linesOutsideWindow,
    undatedLines,
    linesCut,
  };
}

// --- the whitelist ----------------------------------------------------------

type CandidateKind = "log" | "json" | "jsonl";

interface Candidate {
  /** Path segments under the Computer directory. */
  rel: string[];
  kind: CandidateKind;
  /** Kept whatever the window (current state, newest receipts). */
  always: boolean;
  /** Log archives are picked by their UTC date instead of mtime. */
  archiveDate?: string;
  /** Same-day archives: `.N` is newer than the bare name (-1). */
  archiveIndex?: number;
  /** Read from this root instead of the Computer directory (a --desktop-logs dir). */
  source?: Collector;
  /** Path in the zip and manifest when not `computer/<rel>`. */
  label?: string[];
}

/**
 * Raft Desktop's own logs, read only by these names from the directories the
 * caller passes (`--desktop-logs <dir>`, repeatable: the logs folder and, on
 * macOS, the ShipIt updater's cache folder). No desktop path is hard-coded.
 */
export const DIAGNOSTICS_DESKTOP_LOG_NAMES = COMPUTER_CLI_DESKTOP_LOG_NAMES;
export const DIAGNOSTICS_MAX_DESKTOP_LOG_DIRS = 4;

function zipPathOf(cand: Candidate): string {
  return cand.label ? cand.label.join("/") : `computer/${cand.rel.join("/")}`;
}

function manifestPathOf(cand: Candidate): string {
  return (cand.label ?? cand.rel).join("/");
}

/** Each given directory must itself be a real directory (not a link); files in it get the usual checks. */
async function desktopCandidates(dirs: readonly string[], top: Collector): Promise<Candidate[]> {
  if (dirs.length > DIAGNOSTICS_MAX_DESKTOP_LOG_DIRS) {
    throw new ComputerError("DIAGNOSTICS_INVALID_DESKTOP_LOGS", `at most ${DIAGNOSTICS_MAX_DESKTOP_LOG_DIRS} --desktop-logs directories`);
  }
  const out: Candidate[] = [];
  for (const [index, raw] of dirs.entries()) {
    const dir = path.resolve(raw);
    const label = ["desktop", String(index)];
    const info = await lstat(dir).catch(() => null);
    if (!info) {
      top.skip(label, "missing");
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      top.skip(label, info.isSymbolicLink() ? "symlink" : "not_regular_file");
      continue;
    }
    const source = new Collector(dir, await realpath(dir).catch(() => null));
    for (const name of DIAGNOSTICS_DESKTOP_LOG_NAMES) {
      out.push({ rel: [name], kind: "log", always: false, source, label: [...label, name] });
    }
  }
  return out;
}

const HEX64 = String.raw`[0-9a-f]{64}`;
const UUID = String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
const RECEIPT_RE = new RegExp(`^${HEX64}\\.json$`);
const OPERATION_DIR_RE = new RegExp(`^${HEX64}$`);
const INSTALLER_DIAGNOSTIC_RE = new RegExp(`^(?:cli-)?${UUID}\\.json$`, "i");
const UPGRADE_TRACE_RE = new RegExp(`^${HEX64}\\.jsonl$`);
const LAUNCH_LOG_RE = new RegExp(`^${HEX64}\\.log$`);
const SERVICE_ARCHIVE_RE = /^service\.(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/;
const RUNNER_ARCHIVE_RE = /^(?:runner|server-runner)\.(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/;

const INSTALLER_STATE_FILES = ["active.json", "last-remote-upgrade.json", "product-state.json", "metadata-damage.json"];
/** Installer state that names a server (the one that asked for the last upgrade): left out of one server's bundle. */
const MACHINE_WIDE_STATE_FILES = new Set(["last-remote-upgrade.json"]);
const SERVER_STATE_FILES = ["health.json", "runner-version.json", "lifecycle-operations.json", "runner.lock-conflict.json", "runner.lock-conflict.report.json"];
const SERVER_LOG_FILES = ["runner.log", "server-runner.log"];

export type DiagnosticsSkipReason =
  | "missing"
  | "symlink"
  | "not_regular_file"
  | "outside_computer_dir"
  | "changed_while_reading"
  | "hard_link"
  | "too_large"
  | "outside_window"
  | "raft_key_survived_redaction"
  | "read_error"
  | "size_cap";

export interface DiagnosticsManifestFile {
  path: string;
  kind: CandidateKind;
  sizeBytes: number;
  bytesRead: number;
  /** The file was larger than what was read, or lines were cut. */
  truncated: boolean;
  modifiedAt: string;
  bytesInBundle: number;
  redactions: number;
  linesKept?: number;
  linesOutsideWindow?: number;
  undatedLines?: number;
  linesCut?: number;
  unparseableJson?: boolean;
}

export interface DiagnosticsManifest {
  schemaVersion: 1;
  kind: "raft-computer-diagnostics";
  createdAt: string;
  computerVersion: string;
  platform: string;
  osRelease: string;
  arch: string;
  window: { from: string; to: string };
  servers: "all" | string[];
  /**
   * With one server: the machine-wide logs and installer records
   * (`run/service*.log`, `upgrade.log`, `installer/last-remote-upgrade.json`,
   * receipts, operations, installer diagnostics, upgrade traces, launches) were
   * left out, as they name the machine's other servers. Absent with all servers.
   */
  machineWideLeftOut?: true;
  /** `desktop/<index>/…` in the zip is from the directory at that index (home account masked). */
  desktopLogDirs: string[];
  limits: {
    logTailMaxBytes: number;
    lineMaxChars: number;
    jsonMaxBytes: number;
    bundleMaxUncompressedBytes: number;
    bundleMaxZipBytes: number;
  };
  redaction: string;
  files: DiagnosticsManifestFile[];
  skipped: Array<{ path: string; reason: DiagnosticsSkipReason }>;
  totals: { files: number; uncompressedBytes: number };
}

export interface ExportDiagnosticsOptions {
  window: DiagnosticsWindow;
  /**
   * Only this server's directory, and none of the machine-wide logs and
   * installer records (they name the other servers); all servers when absent.
   */
  serverId?: string;
  /** A file path, or an existing directory to put the default name in. */
  outPath?: string;
  now?: Date;
  /** Injectable status snapshot (tests); defaults to the network-free status report. */
  statusSnapshot?: (slockHome: string) => Promise<unknown>;
  /** Raft Desktop log directories (`--desktop-logs`); only DIAGNOSTICS_DESKTOP_LOG_NAMES are read there. */
  desktopLogDirs?: readonly string[];
  /** Tests only: smaller bundle caps. */
  caps?: { maxZipBytes?: number; maxUncompressedBytes?: number; reservedBytes?: number };
}

export interface ExportDiagnosticsResult {
  path: string;
  zipBytes: number;
  manifest: DiagnosticsManifest;
  /** Older bundles removed from the default directory. */
  pruned: string[];
}

class Collector {
  readonly files: DiagnosticsManifestFile[] = [];
  readonly skipped: Array<{ path: string; reason: DiagnosticsSkipReason }> = [];
  constructor(readonly computerRoot: string, readonly realRoot: string | null) {}

  skip(rel: string[], reason: DiagnosticsSkipReason): void {
    this.skipped.push({ path: rel.join("/"), reason });
  }

  private readonly recordedDirs = new Set<string>();

  /** A directory under the root reached without links, or null (a link or non-directory on the way is recorded once). */
  async listDir(rel: string[]): Promise<string[] | null> {
    if (!(await this.dirChainOk(rel))) return null;
    return readdir(path.join(this.computerRoot, ...rel)).catch(() => null);
  }

  /** Every component of `rel` is a real directory (not a link); false when one is missing or unusable. */
  private async dirChainOk(rel: string[]): Promise<boolean> {
    for (let i = 1; i <= rel.length; i += 1) {
      const info = await lstat(path.join(this.computerRoot, ...rel.slice(0, i))).catch(() => null);
      if (!info) return false;
      if (info.isSymbolicLink() || !info.isDirectory()) {
        const key = rel.slice(0, i).join("/");
        if (!this.recordedDirs.has(key)) {
          this.recordedDirs.add(key);
          this.skip(rel.slice(0, i), info.isSymbolicLink() ? "symlink" : "not_regular_file");
        }
        return false;
      }
    }
    return true;
  }

  async lstatFile(rel: string[]): Promise<{ ok: true; mtime: Date; size: number } | { ok: false; reason: DiagnosticsSkipReason }> {
    if (!(await this.dirChainOk(rel.slice(0, -1)))) return { ok: false, reason: "missing" };
    const info = await lstat(path.join(this.computerRoot, ...rel)).catch(() => null);
    if (!info) return { ok: false, reason: "missing" };
    if (info.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!info.isFile()) return { ok: false, reason: "not_regular_file" };
    return { ok: true, mtime: info.mtime, size: info.size };
  }

  /**
   * Read a regular file under the root without following links: lstat, real
   * path inside the root, O_NOFOLLOW open, and the opened descriptor must be
   * the lstat'ed file. `tailBytes` reads only the end (dropping the partial
   * first line); otherwise files over `maxBytes` are refused.
   */
  async readSafe(rel: string[], opts: { tailBytes?: number; maxBytes?: number }): Promise<
    | { ok: true; buf: Buffer; size: number; mtime: Date; truncated: boolean }
    | { ok: false; reason: DiagnosticsSkipReason }
  > {
    if (!(await this.dirChainOk(rel.slice(0, -1)))) return { ok: false, reason: "missing" };
    const filePath = path.join(this.computerRoot, ...rel);
    const info = await lstat(filePath).catch(() => null);
    if (!info) return { ok: false, reason: "missing" };
    if (info.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!info.isFile()) return { ok: false, reason: "not_regular_file" };
    if (!this.realRoot) return { ok: false, reason: "outside_computer_dir" };
    if (opts.maxBytes !== undefined && info.size > opts.maxBytes) return { ok: false, reason: "too_large" };
    let fd;
    try {
      fd = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (err) {
      return { ok: false, reason: (err as NodeJS.ErrnoException).code === "ELOOP" ? "symlink" : "read_error" };
    }
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.dev !== info.dev || st.ino !== info.ino) return { ok: false, reason: "changed_while_reading" };
      // The checks above ran before open, and O_NOFOLLOW covers only the last
      // component: a parent swapped for a link in between would be followed.
      // So prove it again with the descriptor in hand: the chain is still real
      // directories, the path still names this very file, and its real path
      // is inside the root.
      if (!(await this.dirChainOk(rel.slice(0, -1)))) return { ok: false, reason: "changed_while_reading" };
      const again = await lstat(filePath).catch(() => null);
      if (!again || again.isSymbolicLink() || again.dev !== st.dev || again.ino !== st.ino) return { ok: false, reason: "changed_while_reading" };
      const real = await realpath(filePath).catch(() => null);
      if (!real || !real.startsWith(this.realRoot + path.sep)) return { ok: false, reason: "outside_computer_dir" };
      // A second name for a file (`ln runner.state.json installer/diagnostics/<uuid>.json`)
      // passes every path check; none of the whitelisted files is written that way.
      if (st.nlink > 1) return { ok: false, reason: "hard_link" };
      const size = st.size;
      if (opts.maxBytes !== undefined && size > opts.maxBytes) return { ok: false, reason: "too_large" };
      const start = opts.tailBytes !== undefined ? Math.max(0, size - opts.tailBytes) : 0;
      const buf = Buffer.alloc(size - start);
      let read = 0;
      while (read < buf.length) {
        const r = await fd.read(buf, read, buf.length - read, start + read);
        if (r.bytesRead === 0) break;
        read += r.bytesRead;
      }
      let body = buf.subarray(0, read);
      if (start > 0) {
        const nl = body.indexOf(0x0a);
        body = nl === -1 ? Buffer.alloc(0) : body.subarray(nl + 1);
      }
      return { ok: true, buf: body, size, mtime: st.mtime, truncated: start > 0 };
    } catch {
      return { ok: false, reason: "read_error" };
    } finally {
      await fd.close().catch(() => undefined);
    }
  }
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

interface CandidateTiers {
  state: Candidate[];
  /** The newest receipts: small and kept whatever the window. */
  keptRecords: Candidate[];
  activeLogs: Candidate[];
  records: Candidate[];
  archives: Candidate[];
}

async function enumerateCandidates(c: Collector, window: DiagnosticsWindow, serverId: string | undefined): Promise<CandidateTiers> {
  const state: Candidate[] = [];
  const activeLogs: Candidate[] = [];
  const records: Array<Candidate & { mtimeMs: number }> = [];
  const archives: Candidate[] = [];
  const fromDay = utcDay(window.from);

  state.push({ rel: ["run", "service.state.json"], kind: "json", always: true });
  state.push({ rel: ["service-version.json"], kind: "json", always: true });
  for (const name of INSTALLER_STATE_FILES) {
    if (serverId && MACHINE_WIDE_STATE_FILES.has(name)) continue;
    state.push({ rel: ["installer", name], kind: "json", always: true });
  }
  // One server's bundle (a server asked for it, or `--server`) leaves out the
  // machine-wide logs and installer records: they name the machine's other
  // servers and when each upgraded or was unlinked (S-7), and they cannot be
  // cut to one server reliably.
  if (!serverId) {
    activeLogs.push({ rel: ["run", "service.log"], kind: "log", always: false });
    activeLogs.push({ rel: ["upgrade.log"], kind: "log", always: false });
    for (const name of (await c.listDir(["run"])) ?? []) {
      const m = SERVICE_ARCHIVE_RE.exec(name);
      if (m && m[1]! >= fromDay) archives.push({ rel: ["run", name], kind: "log", always: false, archiveDate: m[1], archiveIndex: Number(m[2] ?? -1) });
    }
  }

  const serverIds = serverId
    ? [serverId]
    : ((await c.listDir(["servers"])) ?? []).filter((name) => isValidServerId(name)).sort();
  for (const id of serverIds) {
    for (const name of SERVER_STATE_FILES) state.push({ rel: ["servers", id, name], kind: "json", always: true });
    for (const name of SERVER_LOG_FILES) activeLogs.push({ rel: ["servers", id, name], kind: "log", always: false });
    for (const name of (await c.listDir(["servers", id])) ?? []) {
      const m = RUNNER_ARCHIVE_RE.exec(name);
      if (m && m[1]! >= fromDay) archives.push({ rel: ["servers", id, name], kind: "log", always: false, archiveDate: m[1], archiveIndex: Number(m[2] ?? -1) });
    }
  }

  const addRecords = async (dir: string[], re: RegExp, kind: CandidateKind) => {
    for (const name of (await c.listDir(dir)) ?? []) {
      if (!re.test(name)) continue;
      const rel = [...dir, name];
      const info = await c.lstatFile(rel);
      if (!info.ok) {
        if (info.reason !== "missing") c.skip(rel, info.reason);
        continue;
      }
      records.push({ rel, kind, always: false, mtimeMs: info.mtime.getTime() });
    }
  };
  if (serverId) {
    return { state, keptRecords: [], activeLogs, records: [], archives: sortArchives(archives) };
  }
  await addRecords(["installer", "receipts"], RECEIPT_RE, "json");
  // Newest receipts are kept whatever the window.
  records
    .slice()
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, DIAGNOSTICS_ALWAYS_RECEIPTS)
    .forEach((r) => { r.always = true; });
  for (const op of (await c.listDir(["installer", "operations"])) ?? []) {
    if (!OPERATION_DIR_RE.test(op)) continue;
    const rel = ["installer", "operations", op, "plan.json"];
    const info = await c.lstatFile(rel);
    if (!info.ok) {
      if (info.reason !== "missing") c.skip(rel, info.reason);
      continue;
    }
    records.push({ rel, kind: "json", always: false, mtimeMs: info.mtime.getTime() });
  }
  await addRecords(["installer", "diagnostics"], INSTALLER_DIAGNOSTIC_RE, "json");
  await addRecords(["installer", "upgrade-trace"], UPGRADE_TRACE_RE, "jsonl");
  await addRecords(["installer", "launches"], LAUNCH_LOG_RE, "log");
  records.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const strip = ({ mtimeMs: _m, ...rest }: Candidate & { mtimeMs: number }): Candidate => rest;
  return {
    state,
    keptRecords: records.filter((r) => r.always).map(strip),
    activeLogs,
    records: records.filter((r) => !r.always).map(strip),
    archives: sortArchives(archives),
  };
}

/** Newest archives first, so the size cap drops the oldest. */
function sortArchives(archives: Candidate[]): Candidate[] {
  return archives.sort((a, b) => (a.archiveDate! !== b.archiveDate!
    ? (a.archiveDate! < b.archiveDate! ? 1 : -1)
    : (b.archiveIndex ?? -1) - (a.archiveIndex ?? -1)));
}

interface Rendered {
  data: Buffer;
  file: Omit<DiagnosticsManifestFile, "bytesInBundle">;
}

async function renderCandidate(c: Collector, cand: Candidate, window: DiagnosticsWindow): Promise<Rendered | DiagnosticsSkipReason> {
  const read = await (cand.source ?? c).readSafe(cand.rel, cand.kind === "log"
    ? { tailBytes: DIAGNOSTICS_LOG_TAIL_MAX_BYTES }
    : { maxBytes: DIAGNOSTICS_JSON_MAX_BYTES });
  if (!read.ok) return read.reason;
  const inWindow = read.mtime.getTime() >= window.from.getTime() && read.mtime.getTime() <= window.to.getTime();
  if (!cand.always && cand.kind !== "log" && !inWindow) return "outside_window";

  const base = {
    path: manifestPathOf(cand),
    kind: cand.kind,
    sizeBytes: read.size,
    bytesRead: read.buf.length,
    modifiedAt: read.mtime.toISOString(),
  };
  const raw = read.buf.toString("utf8");
  let text: string;
  let extra: Partial<DiagnosticsManifestFile> = {};
  let truncated = read.truncated;
  if (cand.kind === "log") {
    const filtered = filterLogToWindow(redactDiagnosticsText(raw), window, read.mtime);
    if (filtered.linesKept === 0) return "outside_window";
    text = filtered.text;
    truncated ||= filtered.linesCut > 0;
    extra = {
      linesKept: filtered.linesKept,
      linesOutsideWindow: filtered.linesOutsideWindow,
      undatedLines: filtered.undatedLines,
      linesCut: filtered.linesCut,
    };
  } else if (cand.kind === "jsonl") {
    let unparseable = false;
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0).map((line) => {
      try {
        return JSON.stringify(redactDiagnosticsJson(JSON.parse(line)));
      } catch {
        unparseable = true;
        return redactDiagnosticsText(line);
      }
    });
    text = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    if (unparseable) extra = { unparseableJson: true };
  } else {
    try {
      text = `${JSON.stringify(redactDiagnosticsJson(JSON.parse(raw)), null, 2)}\n`;
    } catch {
      text = redactDiagnosticsText(raw);
      extra = { unparseableJson: true };
    }
  }
  if (RAFT_KEY_SURVIVOR.test(text)) return "raft_key_survived_redaction";
  return {
    data: Buffer.from(text, "utf8"),
    file: { ...base, truncated, redactions: countRedactions(text), ...extra },
  };
}

const USER_IDENTITY_FIELDS = new Set(["userName", "userDisplayName", "userEmail"]);

async function defaultStatusSnapshot(slockHome: string): Promise<unknown> {
  const report = await buildStatusReport(slockHome);
  return Object.fromEntries(Object.entries(report).filter(([key]) => !USER_IDENTITY_FIELDS.has(key)));
}

const BUNDLE_NAME_RE = /^raft-computer-diagnostics-(\d{8}T\d{6}Z)(?:-(\d+))?\.zip$/;

export function diagnosticsBundleName(now: Date, suffix?: number): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `raft-computer-diagnostics-${stamp}${suffix ? `-${suffix}` : ""}.zip`;
}

export function diagnosticsDefaultDir(slockHome: string): string {
  return path.join(computerDir(slockHome), "diagnostics");
}

async function writeNewFile(filePath: string, data: Buffer): Promise<void> {
  const fd = await open(filePath, "wx", 0o600);
  try {
    await fd.writeFile(data);
    // The umask cannot widen 0600; set it on the descriptor anyway, never via a path that could be swapped.
    await fd.chmod(0o600).catch(() => undefined);
  } catch (err) {
    await fd.close().catch(() => undefined);
    await unlink(filePath).catch(() => undefined);
    throw err;
  }
  await fd.close();
}

/** Keep the newest DIAGNOSTICS_KEEP_BUNDLES of our own bundles in `dir`; nothing else there is touched. */
export async function pruneDiagnosticsBundles(dir: string, keep = DIAGNOSTICS_KEEP_BUNDLES, justWritten?: string): Promise<string[]> {
  // The bundle just written always counts as one of the kept ones, even when
  // others carry later timestamps (a clock that was ahead).
  const protectedName = justWritten ? path.basename(justWritten) : undefined;
  const slots = protectedName ? keep - 1 : keep;
  const names = (await readdir(dir).catch(() => [] as string[]))
    .filter((name) => name !== protectedName)
    .map((name) => ({ name, m: BUNDLE_NAME_RE.exec(name) }))
    .filter((e): e is { name: string; m: RegExpExecArray } => e.m !== null)
    .sort((a, b) => {
      if (a.m[1] !== b.m[1]) return a.m[1]! < b.m[1]! ? 1 : -1;
      return Number(b.m[2] ?? 0) - Number(a.m[2] ?? 0);
    });
  const removed: string[] = [];
  for (const { name } of names.slice(Math.max(0, slots))) {
    const filePath = path.join(dir, name);
    const info = await lstat(filePath).catch(() => null);
    if (!info || !info.isFile()) continue;
    await unlink(filePath).then(() => removed.push(filePath), () => undefined);
  }
  return removed;
}

async function resolveOutput(slockHome: string, outPath: string | undefined): Promise<{ dir: string; isDefaultDir: boolean; fixedName?: string }> {
  try {
    return await resolveOutputUnchecked(slockHome, outPath);
  } catch (err) {
    if (err instanceof ComputerError) throw err;
    throw new ComputerError("DIAGNOSTICS_OUT_INVALID", `cannot write the bundle there: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function resolveOutputUnchecked(slockHome: string, outPath: string | undefined): Promise<{ dir: string; isDefaultDir: boolean; fixedName?: string }> {
  if (outPath === undefined) {
    const dir = diagnosticsDefaultDir(slockHome);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new ComputerError("DIAGNOSTICS_OUT_INVALID", `${dir} is not a plain directory; pass a path to write the bundle to.`);
    }
    return { dir, isDefaultDir: true };
  }
  const resolved = path.resolve(outPath);
  // The user named this path: a link to a directory is that directory.
  const info = await stat(resolved).catch(() => null);
  if (info?.isDirectory()) return { dir: resolved, isDefaultDir: false };
  if (info || (await lstat(resolved).catch(() => null))) {
    throw new ComputerError("DIAGNOSTICS_OUT_EXISTS", `${resolved} already exists; choose a new file name or a directory.`);
  }
  const parent = await stat(path.dirname(resolved)).catch(() => null);
  if (!parent?.isDirectory()) throw new ComputerError("DIAGNOSTICS_OUT_INVALID", `${path.dirname(resolved)} is not a directory.`);
  return { dir: path.dirname(resolved), isDefaultDir: false, fixedName: path.basename(resolved) };
}

/** `status.servers` cut to one server's row; anything else in the snapshot is kept. */
export function statusForServer(status: unknown, serverId: string): unknown {
  if (!status || typeof status !== "object" || Array.isArray(status)) return status;
  const servers = (status as { servers?: unknown }).servers;
  if (!Array.isArray(servers)) return status;
  return {
    ...status,
    servers: servers.filter((row) => !!row && typeof row === "object" && (row as { serverId?: unknown }).serverId === serverId),
  };
}

export async function exportDiagnostics(slockHome: string, opts: ExportDiagnosticsOptions): Promise<ExportDiagnosticsResult> {
  const now = opts.now ?? new Date();
  if (opts.serverId !== undefined && !isValidServerId(opts.serverId)) {
    throw new ComputerError("DIAGNOSTICS_INVALID_SERVER", `invalid server id: ${JSON.stringify(opts.serverId)}`);
  }
  const fromMs = opts.window.from.getTime();
  const toMs = opts.window.to.getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs || toMs - fromMs > DIAGNOSTICS_MAX_WINDOW_MS) {
    invalidWindow(`the window must have from before to and span at most ${LOG_MAX_DAYS} days`);
  }
  // Before any reading: a bad --out fails at once.
  const out = await resolveOutput(slockHome, opts.outPath);
  const root = computerDir(slockHome);
  const realRoot = await realpath(root).catch(() => null);
  const collector = new Collector(root, realRoot);
  const tiers = realRoot
    ? await enumerateCandidates(collector, opts.window, opts.serverId)
    : { state: [], keptRecords: [], activeLogs: [], records: [], archives: [] };
  const desktop = await desktopCandidates(opts.desktopLogDirs ?? [], collector);
  // Priority order for the size caps: state and newest receipts, active logs
  // (Computer, then Desktop), other records newest first, archives newest
  // first. A file that does not fit is left out and the next one is tried.
  const candidates = [...tiers.state, ...tiers.keptRecords, ...tiers.activeLogs, ...desktop, ...tiers.records, ...tiers.archives];

  const entries: PreparedZipEntry[] = [];
  let uncompressed = 0;
  let zipBytes = ZIP_END_RECORD_BYTES;
  const reserved = opts.caps?.reservedBytes ?? RESERVED_BYTES;
  const maxUncompressed = (opts.caps?.maxUncompressedBytes ?? DIAGNOSTICS_BUNDLE_MAX_UNCOMPRESSED_BYTES) - reserved;
  const maxZip = (opts.caps?.maxZipBytes ?? DIAGNOSTICS_BUNDLE_MAX_ZIP_BYTES) - reserved;
  for (const cand of candidates) {
    const label = cand.label ?? cand.rel;
    if (entries.length >= DIAGNOSTICS_MAX_FILES) {
      collector.skip(label, "size_cap");
      continue;
    }
    const rendered = await renderCandidate(collector, cand, opts.window);
    if (typeof rendered === "string") {
      if (rendered !== "missing") collector.skip(label, rendered);
      continue;
    }
    const entry = prepareZipEntry({ name: zipPathOf(cand), data: rendered.data, modifiedAt: new Date(rendered.file.modifiedAt) });
    const entryBytes = zipEntryArchiveBytes(entry);
    if (uncompressed + rendered.data.length > maxUncompressed || zipBytes + entryBytes > maxZip) {
      collector.skip(label, "size_cap");
      continue;
    }
    entries.push(entry);
    uncompressed += rendered.data.length;
    zipBytes += entryBytes;
    collector.files.push({ ...rendered.file, bytesInBundle: rendered.data.length });
  }

  let status: unknown;
  try {
    status = await (opts.statusSnapshot ?? defaultStatusSnapshot)(slockHome);
  } catch (err) {
    status = { error: err instanceof Error ? err.message : String(err) };
  }
  // With a server, the status snapshot names only that server too (#132 PR 3:
  // a report from one server must not list the machine's other servers).
  if (opts.serverId !== undefined) status = statusForServer(status, opts.serverId);
  const statusText = `${JSON.stringify(redactDiagnosticsJson(status), null, 2)}\n`;
  const statusData = Buffer.from(RAFT_KEY_SURVIVOR.test(statusText) ? `${JSON.stringify({ error: "status dropped: a Raft key survived redaction" })}\n` : statusText, "utf8");

  const manifest: DiagnosticsManifest = {
    schemaVersion: 1,
    kind: "raft-computer-diagnostics",
    createdAt: now.toISOString(),
    computerVersion: COMPUTER_VERSION,
    platform: process.platform,
    osRelease: os.release(),
    arch: process.arch,
    window: { from: opts.window.from.toISOString(), to: opts.window.to.toISOString() },
    servers: opts.serverId ? [opts.serverId] : "all",
    ...(opts.serverId ? { machineWideLeftOut: true as const } : {}),
    desktopLogDirs: (opts.desktopLogDirs ?? []).map((dir) => maskHomeAccounts(path.resolve(dir))),
    limits: {
      logTailMaxBytes: DIAGNOSTICS_LOG_TAIL_MAX_BYTES,
      lineMaxChars: DIAGNOSTICS_LINE_MAX_CHARS,
      jsonMaxBytes: DIAGNOSTICS_JSON_MAX_BYTES,
      bundleMaxUncompressedBytes: DIAGNOSTICS_BUNDLE_MAX_UNCOMPRESSED_BYTES,
      bundleMaxZipBytes: DIAGNOSTICS_BUNDLE_MAX_ZIP_BYTES,
    },
    redaction:
      "Best effort, not a guarantee: shared diagnostic rules (tokens, keys, JWTs, auth headers, private keys, cloud keys, emails); "
      + "home-directory account names replaced by ~; URL query and credentials masked; JSON values under token/key/secret/password/env-like keys masked; "
      + "a file still holding a Raft key prefix after redaction is left out. "
      + (opts.serverId ? "Only this server's logs are included; the machine-wide logs and installer records are left out." : "Log lines from every agent on this machine are included."),
    files: collector.files,
    skipped: collector.skipped,
    totals: { files: collector.files.length, uncompressedBytes: uncompressed + statusData.length },
  };
  const manifestEntry = prepareZipEntry({ name: "manifest.json", data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"), modifiedAt: now });
  const statusEntry = prepareZipEntry({ name: "status.json", data: statusData, modifiedAt: now });
  const zip = buildZip([manifestEntry, statusEntry, ...entries]);

  let target = "";
  for (let suffix = 0; ; suffix += 1) {
    target = path.join(out.dir, out.fixedName ?? diagnosticsBundleName(now, suffix || undefined));
    try {
      await writeNewFile(target, zip);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST" && !out.fixedName && suffix < 100) continue;
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ComputerError("DIAGNOSTICS_OUT_EXISTS", `${target} already exists; choose a new file name or a directory.`);
      }
      throw err;
    }
  }
  const pruned = out.isDefaultDir ? await pruneDiagnosticsBundles(out.dir, DIAGNOSTICS_KEEP_BUNDLES, target) : [];
  return { path: target, zipBytes: zip.length, manifest, pruned };
}
