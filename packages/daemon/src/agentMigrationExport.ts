import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isPortableAbsolutePath, normalizeAgentMigrationSymlinkTarget } from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import {
  AGENT_UPLOAD_INDEX_FILE,
  agentMigrationTransferSummarySchema,
  MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
  MAX_AGENT_MIGRATION_IGNORE_LINE_CHARS,
  MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_COUNT,
  MAX_AGENT_MIGRATION_INCLUDED_LARGEST,
  MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_LISTED,
  MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS,
  MAX_AGENT_MIGRATION_TRANSFER_BYTES,
  MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT,
  type AgentMigrationIgnoreLineNotAppliedReason,
  type AgentMigrationTransferSummary,
} from "@botiverse/raft-shared";
import { WORKER_MOVED_HAND_BACK_FILE } from "./worker/workerMovedHandBack";

export type AgentMigrationBundleEntrySource = "workspace" | "runtime";
export type AgentMigrationBundleEntryKind = "file" | "symlink";

/** Entries counted past the entry limit, for the limit error. */
export interface AgentMigrationExportEntryOverflow {
  entryCount: number;
  /** Keyed by top-level workspace path, `dir/` for directories. */
  countByTopLevelPath: Map<string, number>;
}

/**
 * Cumulative source-build progress. `files`/`bytes` only grow within a phase;
 * the phases run in order scanning -> packing.
 */
export interface AgentMigrationExportProgress {
  phase: "scanning" | "packing";
  files: number;
  bytes: number;
}

export interface AgentMigrationBundleFileEntry {
  kind: AgentMigrationBundleEntryKind;
  source: AgentMigrationBundleEntrySource;
  bundlePath: string;
  workspaceRelativePath?: string;
  sizeBytes?: number;
  sha256?: string;
  mode?: number;
  mtimeMs?: number;
  linkTarget?: string;
}

export interface AgentMigrationExcludedRegenerableEntry {
  path: string;
  reason: "regenerable_default";
  regenerableHint: string;
}

/**
 * Which ignore file listed a path. When several did, the first in
 * AGENT_MIGRATION_IGNORE_SOURCE_ORDER wins, so each path has one source.
 */
export type AgentMigrationIgnoreSource = "userFile" | "agentFile" | "legacyFile";

/** A workspace path listed in an ignore file and therefore not moved. */
export interface AgentMigrationExcludedIgnoredEntry {
  path: string;
  reason: "raftmigrateignore";
  /** The ignore file that listed it. Absent counts as `legacyFile`. */
  source?: AgentMigrationIgnoreSource;
  /** Matched through a pattern line of that file (`**\/<name>`, `wt-*`, ...) rather than an exact path. */
  wildcard?: boolean;
  fileCount: number;
  sizeBytes: number;
}

export interface AgentMigrationUnreachableEntry {
  path: string;
  reason: "missing" | "read_error" | "unsupported_file_type" | "unsafe_symlink_target";
  detail?: string;
}

// Matched against every path segment, so only names that are unambiguously
// tool-generated belong here (e.g. not `build`, `out`, `coverage`, `venv`).
const THIRD_PARTY_REGENERABLE_NAMES = new Set([
  ".nox",
  ".pnpm-store",
  ".terraform",
  ".tox",
  ".venv",
  "bower_components",
  "node_modules",
  "vendor",
]);
const CACHE_REGENERABLE_NAMES = new Set([
  ".cache",
  ".dart_tool",
  ".gradle",
  ".mypy_cache",
  ".parcel-cache",
  ".pytest_cache",
  ".ruff_cache",
  ".turbo",
  "__pycache__",
]);
const BUILD_REGENERABLE_NAMES = new Set([".next", ".nuxt", ".svelte-kit", "dist", "target"]);

const REGENERABLE_DIRECTORY_NAMES = [
  ...THIRD_PARTY_REGENERABLE_NAMES,
  ...CACHE_REGENERABLE_NAMES,
  ...BUILD_REGENERABLE_NAMES,
].sort();
const REGENERABLE_DIRECTORY_NAME_SET = new Set(REGENERABLE_DIRECTORY_NAMES);

const EXCLUDED_IGNORED_SUMMARY_LARGEST = 5;

/** A read refused for lack of permission (a file or directory owned by another user, say). */
export function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

/**
 * Paths a move never leaves behind: the workspace itself, `MEMORY.md` and
 * `notes/`. Without them the agent loses its memory, so one that cannot be
 * read fails the move (AgentMigrationKeyPathUnreadableError) instead of being
 * skipped like any other unreadable path.
 */
export function isKeyWorkspacePath(workspaceRelativePath: string): boolean {
  return workspaceRelativePath === "" || workspaceRelativePath === "MEMORY.md" || isNotesPath(workspaceRelativePath);
}

/** `MEMORY.md`, `notes/` or the workspace could not be read; the message names which (URI-encoded). */
export class AgentMigrationKeyPathUnreadableError extends Error {
  constructor(readonly workspaceRelativePath: string) {
    super(`MIGRATION_WORKSPACE_KEY_PATH_UNREADABLE:path=${encodeURIComponent(workspaceRelativePath)}`);
    this.name = "AgentMigrationKeyPathUnreadableError";
  }
}

/** Whether a moved workspace path is the agent's `notes/` directory or under it. */
export function isNotesPath(workspaceRelativePath: string): boolean {
  return workspaceRelativePath === "notes" || workspaceRelativePath.startsWith("notes/");
}

/** The transfer summary from running totals, for a bundle that never lists its files in memory. */
export function summarizeAgentMigrationTransfer(input: {
  includedFileCount: number;
  includedBytes: number;
  memoryMdPresent: boolean;
  notesPresent: boolean;
  excludedRegenerable: AgentMigrationExcludedRegenerableEntry[];
  excludedIgnored?: AgentMigrationExcludedIgnoredEntry[];
  /**
   * The Server advertised SERVER_CAPABILITY_MIGRATION_BACKUP_IGNORE_SOURCES_V1:
   * add `excludedIgnoredBySource`. An older Server's strict schema rejects it.
   */
  reportIgnoredBySource?: boolean;
  /**
   * The ignored totals are a lower bound (sizing stopped early) and both ends
   * accept SERVER_CAPABILITY_MIGRATION_IGNORED_PARTIAL_V1: add
   * `excludedIgnoredPartial`. An older Server's strict schema rejects it.
   */
  ignoredPartial?: boolean;
  /**
   * Workspace paths left behind because they could not be read (EACCES/EPERM),
   * sorted, and how many there were in all. Added as
   * `skippedUnreadable` only when both ends accept it
   * (SERVER_CAPABILITY_MIGRATION_SKIPPED_UNREADABLE_V1); an older Server's
   * strict schema rejects it.
   */
  skippedUnreadable?: { count: number; paths: string[] };
  /**
   * Ignore-file lines that were not applied, in source then file order. Added
   * as `ignoreLinesNotApplied` (the first few and the count) only when both
   * ends accept it (SERVER_CAPABILITY_MIGRATION_IGNORE_LINES_NOT_APPLIED_V1);
   * an older Server's strict schema rejects it.
   */
  ignoreLinesNotApplied?: AgentMigrationIgnoreLineNotApplied[];
  /**
   * The largest paths that moved (AgentMigrationIncludedPathTally.largest).
   * Added as `includedLargest` only when both ends accept it
   * (SERVER_CAPABILITY_MIGRATION_INCLUDED_LARGEST_V1); an older Server's
   * strict schema rejects it.
   */
  includedLargest?: Array<{ path: string; bytes: number; fileCount: number }>;
  /**
   * The Phase 0 measures (agentMigrationPhase0Measure.ts), added as they are
   * only when both ends accept them
   * (SERVER_CAPABILITY_MIGRATION_PHASE0_MEASURE_V1); an older Server's strict
   * schema rejects them.
   */
  phase0Measure?: Pick<AgentMigrationTransferSummary, "changeMeasure" | "classBytes" | "hashMeasure">;
  /**
   * Two-pass move (#wg-agent-migration:#32 §C9): whether the bundle builds on
   * a pass 1, or why pass 1 was given up. Added only when both ends accept it
   * (the lease's `precopy` and SERVER_CAPABILITY_MIGRATION_PRECOPY_V1).
   */
  precopy?: AgentMigrationTransferSummary["precopy"];
}): AgentMigrationTransferSummary {
  const excludedRegenerableByCategory = {
    thirdPartyDependencies: 0,
    caches: 0,
    buildArtifacts: 0,
    otherRegenerable: 0,
  };
  for (const entry of input.excludedRegenerable) {
    const names = entry.path.replaceAll("\\", "/").split("/").filter(Boolean);
    if (names.some((name) => THIRD_PARTY_REGENERABLE_NAMES.has(name))) {
      excludedRegenerableByCategory.thirdPartyDependencies += 1;
    } else if (names.some((name) => CACHE_REGENERABLE_NAMES.has(name))) {
      excludedRegenerableByCategory.caches += 1;
    } else if (names.some((name) => BUILD_REGENERABLE_NAMES.has(name))) {
      excludedRegenerableByCategory.buildArtifacts += 1;
    } else {
      excludedRegenerableByCategory.otherRegenerable += 1;
    }
  }
  return agentMigrationTransferSummarySchema.parse({
    includedFileCount: input.includedFileCount,
    includedBytes: input.includedBytes,
    excludedRegenerableCount: input.excludedRegenerable.length,
    excludedRegenerableByCategory,
    keyWorkspaceEntries: {
      memoryMdPresent: input.memoryMdPresent,
      notesPresent: input.notesPresent,
    },
    // Only present when something was ignored, so a summary without ignores
    // stays readable by servers that predate the field.
    ...(input.excludedIgnored && input.excludedIgnored.length > 0
      ? {
        ...summarizeExcludedIgnored(input.excludedIgnored, input.reportIgnoredBySource === true),
        ...(input.ignoredPartial === true ? { excludedIgnoredPartial: true as const } : {}),
      }
      : {}),
    ...(input.skippedUnreadable && input.skippedUnreadable.count > 0
      ? {
        skippedUnreadable: {
          count: Math.min(input.skippedUnreadable.count, MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT),
          paths: input.skippedUnreadable.paths.slice(0, MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS),
        },
      }
      : {}),
    ...(input.ignoreLinesNotApplied && input.ignoreLinesNotApplied.length > 0
      ? {
        ignoreLinesNotApplied: {
          count: Math.min(input.ignoreLinesNotApplied.length, MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_COUNT),
          lines: input.ignoreLinesNotApplied
            .slice(0, MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_LISTED)
            .map(({ source, line, reason }) => ({ source, line, reason })),
        },
      }
      : {}),
    ...(input.includedLargest && input.includedLargest.length > 0
      ? {
        includedLargest: input.includedLargest.slice(0, MAX_AGENT_MIGRATION_INCLUDED_LARGEST).map((entry) => ({
          path: entry.path,
          bytes: Math.min(entry.bytes, MAX_AGENT_MIGRATION_TRANSFER_BYTES),
          fileCount: Math.min(entry.fileCount, MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT),
        })),
      }
      : {}),
    ...(input.phase0Measure?.changeMeasure ? { changeMeasure: input.phase0Measure.changeMeasure } : {}),
    ...(input.phase0Measure?.classBytes ? { classBytes: input.phase0Measure.classBytes } : {}),
    ...(input.phase0Measure?.hashMeasure ? { hashMeasure: input.phase0Measure.hashMeasure } : {}),
    ...(input.precopy ? { precopy: input.precopy } : {}),
  });
}

type IgnoredTotals = NonNullable<AgentMigrationTransferSummary["excludedIgnoredBySource"]>["wildcard"];
const IGNORED_TOTAL_KEYS = ["count", "fileCount", "bytes"] as const;

function summarizeExcludedIgnored(
  entries: AgentMigrationExcludedIgnoredEntry[],
  bySource: boolean,
): Pick<AgentMigrationTransferSummary, "excludedIgnored" | "excludedIgnoredBySource"> {
  const excludedIgnored = {
    // A wildcard can match any number of directories; the summary's bound
    // reads "at least this many".
    count: Math.min(entries.length, MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT),
    // Measuring stops at the bound (excludeIgnoredPath), so this never exceeds
    // it; the min keeps the strict summary valid whatever the entries say.
    fileCount: Math.min(
      entries.reduce((total, entry) => total + entry.fileCount, 0),
      MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
    ),
    bytes: entries.reduce((total, entry) => total + entry.sizeBytes, 0),
    largest: [...entries]
      .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path))
      .slice(0, EXCLUDED_IGNORED_SUMMARY_LARGEST)
      .map((entry) => ({ path: entry.path, bytes: entry.sizeBytes })),
  };
  if (!bySource) return { excludedIgnored };
  return { excludedIgnored, excludedIgnoredBySource: summarizeIgnoredBySource(entries, excludedIgnored) };
}

/**
 * Per-source totals of the ignored paths. Each path has one source, so the
 * sources add up to the totals; `wildcard` is the part of them matched by a
 * `**\/<name>` line. Where a total was clamped to its bound, the sources are
 * clamped in AGENT_MIGRATION_IGNORE_SOURCE_ORDER so they never add up to more.
 */
function summarizeIgnoredBySource(
  entries: AgentMigrationExcludedIgnoredEntry[],
  totals: IgnoredTotals,
): NonNullable<AgentMigrationTransferSummary["excludedIgnoredBySource"]> {
  const zero = (): IgnoredTotals => ({ count: 0, fileCount: 0, bytes: 0 });
  const add = (target: IgnoredTotals, entry: AgentMigrationExcludedIgnoredEntry) => {
    target.count += 1;
    target.fileCount += entry.fileCount;
    target.bytes += entry.sizeBytes;
  };
  const raw = { userFile: zero(), agentFile: zero(), legacyFile: zero() };
  // Wildcard matches per source, so a clamped source clamps its wildcard part too.
  const rawWildcard = { userFile: zero(), agentFile: zero(), legacyFile: zero() };
  for (const entry of entries) {
    const source = entry.source ?? "legacyFile";
    add(raw[source], entry);
    if (entry.wildcard) add(rawWildcard[source], entry);
  }
  const result = { userFile: zero(), agentFile: zero(), legacyFile: zero(), wildcard: zero() };
  for (const key of IGNORED_TOTAL_KEYS) {
    let remaining = totals[key];
    for (const source of AGENT_MIGRATION_IGNORE_SOURCE_ORDER) {
      result[source][key] = Math.min(raw[source][key], remaining);
      remaining -= result[source][key];
      result.wildcard[key] += Math.min(rawWildcard[source][key], result[source][key]);
    }
  }
  return result;
}

/** Workspace-root file the agent keeps: paths that are regenerable and need not move. */
export const AGENT_MIGRATION_BACKUP_IGNORE_FILE = ".raftbackupignore";
/** The same file under its earlier name; still read, together with the new one. */
export const AGENT_MIGRATION_IGNORE_FILE = ".raftmigrateignore";
/** Written only by Raft (the user's choices), never by the agent; same format. */
export const AGENT_MIGRATION_USER_IGNORE_FILE = ".raftbackupignore.user";
/**
 * Every ignore file is read and their lines are united. A path listed by more
 * than one is attributed to the first here, as the shared summary schema
 * documents (`excludedIgnoredBySource`).
 */
export const AGENT_MIGRATION_IGNORE_SOURCE_ORDER: readonly AgentMigrationIgnoreSource[] = ["userFile", "agentFile", "legacyFile"];
const IGNORE_SOURCE_FILES: Record<AgentMigrationIgnoreSource, string> = {
  userFile: AGENT_MIGRATION_USER_IGNORE_FILE,
  agentFile: AGENT_MIGRATION_BACKUP_IGNORE_FILE,
  legacyFile: AGENT_MIGRATION_IGNORE_FILE,
};
// Every file reads pattern lines (`**/<name>`, `**/a/b`, `wt-*/`, `shots[0-9]*`)
// by the same rule. `.raftmigrateignore` read exact paths only until an agent
// wrote patterns there that silently did nothing (about 2 GB of screenshots
// moved); older Computers still skip its pattern lines and report them as not
// applied (`pattern`).

// Never excluded by any ignore line (exact or wildcard): the agent's memory
// (MEMORY.md here, notes/ below), its Workers' handed-back messages, and the ignore files themselves so the next migration applies the same lists
// (and the user's choices travel with the agent), and the CLI's upload index
// (`.raft/attachments-sent.jsonl`, a hint for which files are already on Raft;
// design part 2 §B2, Q9). Everything else is the
// agent's call; the source keeps an archived copy for up to 7 days.
const ALWAYS_MOVED_ROOT_PATHS = [
  "MEMORY.md",
  // What the agent's Workers handed back and it has not taken yet, packed by the move's stop (workerMovedHandBack.ts).
  WORKER_MOVED_HAND_BACK_FILE,
  AGENT_MIGRATION_BACKUP_IGNORE_FILE,
  AGENT_MIGRATION_IGNORE_FILE,
  AGENT_MIGRATION_USER_IGNORE_FILE,
  AGENT_UPLOAD_INDEX_FILE,
];
// Directories that always move: the agent's `notes/` (its memory, with
// MEMORY.md) and daemon-written activity detail (RFC 069 §5.5). An ignore line
// naming one of these, anything inside it, or any parent is dropped; a
// `**/<name>` line still matches a same-named directory deeper down.
const ALWAYS_MOVED_DIRECTORIES = ["notes", ".raft/activity"];
// Every always-moved path and each of its parents, as segments (what an anchored `?` line is checked against).
const ALWAYS_MOVED_PATTERN_TARGETS: ReadonlyArray<readonly string[]> = [
  ...new Set([...ALWAYS_MOVED_ROOT_PATHS, ...ALWAYS_MOVED_DIRECTORIES].flatMap((entry) => {
    const segments = entry.split("/");
    return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  })),
].map((entry) => entry.split("/"));
const ALWAYS_MOVED_DIRECTORY_SEGMENTS = ALWAYS_MOVED_DIRECTORIES.map((directory) => directory.split("/"));
// Any of these makes a line a pattern rather than an exact path.
const IGNORE_PATTERN_CHARS = /[*?[\]!]/;
// Pattern syntax the reader does not support anywhere: escapes. (`!` and `]`
// outside a `[...]` class are refused per segment, in tokenizeSegmentGlob.)
const IGNORE_UNSUPPORTED_PATTERN_CHARS = /\\/;
// A segment with any of these is a glob (`*`, `?`, a `[...]` class); otherwise a literal name.
const IGNORE_GLOB_CHARS = /[*?[]/;
/** Longest pattern segment applied (a file name's usual limit); longer is `pattern`. */
export const AGENT_MIGRATION_IGNORE_MAX_SEGMENT_CHARS = 255;
/** Most `*` runs in one pattern segment; more is `pattern`. */
export const AGENT_MIGRATION_IGNORE_MAX_SEGMENT_STARS = 8;
// Before a pattern: the rest matches the last segments of a path, at any depth.
const WILDCARD_DIRECTORY_PREFIX = "**/";
/** Distinct pattern lines (other than exact paths and `**\/<name>`) applied per ignore file; the rest are not (`limit`). */
export const AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES = 256;

const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:/;

/** What a listing-only walk excluded; `onEntry` saw everything else. */
export interface AgentMigrationWorkspaceListing {
  excludedRegenerable: AgentMigrationExcludedRegenerableEntry[];
  excludedIgnored: AgentMigrationExcludedIgnoredEntry[];
  unreachable: AgentMigrationUnreachableEntry[];
  /** Lines of the ignore files that were not applied (readAgentMigrationIgnoreFile), in source then file order. */
  ignoreLinesNotApplied: AgentMigrationIgnoreLineNotApplied[];
}

/**
 * Walks the workspace with the same exclusions as an export (built-in
 * regenerable directories, the ignore files) and hands each file or
 * symlink path to `onEntry` in a fixed order, without reading anything or
 * keeping a per-file list. `measureIgnored: false` records ignored paths
 * without sizing them (startMeasuringAgentMigrationIgnoredEntries does that apart).
 */
export async function listAgentMigrationWorkspace(input: {
  workspacePath: string;
  onEntry: (workspaceRelativePath: string) => Promise<void> | void;
  /**
   * Called for each directory below the root once it has been listed, before
   * its entries. Ignored, regenerable and unreadable directories are not walked
   * into, so they are not reported.
   */
  onDirectory?: (workspaceRelativePath: string) => Promise<void> | void;
  measureIgnored?: boolean;
  onProgress?: (progress: AgentMigrationExportProgress) => void;
  /** Tests only: a smaller bound than the summary's for measuring ignored files. */
  ignoredFileMeasureLimit?: number;
}): Promise<AgentMigrationWorkspaceListing> {
  const workspace = path.resolve(input.workspacePath);
  const state: BuildState = {
    workspace,
    excludedRegenerable: [],
    excludedIgnored: [],
    unreachable: [],
    ignoreRules: await readAgentMigrationIgnoreRules(workspace),
    progress: { files: 0, bytes: 0 },
    onProgress: input.onProgress,
    onEntry: input.onEntry,
    onDirectory: input.onDirectory,
    measureIgnored: input.measureIgnored ?? true,
    ignoredMeasure: { measured: 0, limit: ignoredFileMeasureLimit(input.ignoredFileMeasureLimit) },
  };
  await walkWorkspace(workspace, "", state);
  return {
    excludedRegenerable: sortByPath(state.excludedRegenerable),
    excludedIgnored: sortByPath(state.excludedIgnored),
    unreachable: sortByPath(state.unreachable),
    ignoreLinesNotApplied: state.ignoreRules.notApplied,
  };
}

interface BuildState {
  workspace: string;
  excludedRegenerable: AgentMigrationExcludedRegenerableEntry[];
  excludedIgnored: AgentMigrationExcludedIgnoredEntry[];
  unreachable: AgentMigrationUnreachableEntry[];
  ignoreRules: AgentMigrationIgnoreRules;
  progress: { files: number; bytes: number };
  onProgress?: (progress: AgentMigrationExportProgress) => void;
  onEntry: (relativePath: string) => Promise<void> | void;
  onDirectory?: (relativePath: string) => Promise<void> | void;
  /** Count and size ignored paths during the walk; false records them at zero. */
  measureIgnored?: boolean;
  ignoredMeasure: IgnoredMeasureBudget;
}

/** Top-level workspace path an entry is accounted under: `name` or `dir/`. */
export function agentMigrationTopLevelPath(relativePath: string): string {
  const slashIndex = relativePath.indexOf("/");
  return slashIndex === -1 ? relativePath : `${relativePath.slice(0, slashIndex)}/`;
}

async function walkWorkspace(
  root: string,
  relativeDir: string,
  state: BuildState,
): Promise<void> {
  const absoluteDir = path.join(root, relativeDir);
  let entries;
  try {
    entries = await readdir(absoluteDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // Gone, or no longer a directory, since it was listed: skipped like a
    // file that vanished. The workspace itself must exist.
    if ((code === "ENOENT" || code === "ENOTDIR") && relativeDir !== "") return;
    if (isPermissionError(error)) {
      // The agent's memory must not be left behind: the move fails instead.
      if (isKeyWorkspacePath(relativeDir)) throw new AgentMigrationKeyPathUnreadableError(relativeDir || ".");
      state.unreachable.push({ path: relativeDir, reason: "read_error", detail: code });
      return;
    }
    // Anything else (EMFILE, EIO, ...) fails the move: a later try may well
    // read it, while a silently dropped directory would not come back.
    throw error;
  }
  if (relativeDir !== "") await state.onDirectory?.(relativeDir);

  entries.sort((a, b) => compareAgentMigrationWalkNames(a.name, b.name));
  for (const entry of entries) {
    const relativePath = toPosixPath(path.join(relativeDir, entry.name));
    const ignored = matchIgnoreRules(state.ignoreRules, relativePath, entry.name, entry.isDirectory());
    if (ignored) {
      await excludeIgnoredPath(relativePath, entry.isDirectory(), ignored, state);
      continue;
    }
    if (entry.isDirectory()) {
      if (isRegenerablePath(relativePath)) {
        state.excludedRegenerable.push({
          path: relativePath,
          reason: "regenerable_default",
          regenerableHint: `${entry.name} is treated as rebuildable/installable state and is not bundled by default`,
        });
        continue;
      }
      await walkWorkspace(root, relativePath, state);
      continue;
    }

    await state.onEntry(relativePath);
  }
}

/**
 * The walk's order of one directory's names: localeCompare, with names it
 * calls equal (NFC and NFD forms of one name can coexist on Linux) ordered by
 * code unit, so the order never follows readdir. Pass 2 merges against pass
 * 1's manifest in this order (compareAgentMigrationWalkOrder); a tie left to
 * readdir could read one path as new and deleted (Archer, #17755 2).
 */
export function compareAgentMigrationWalkNames(left: string, right: string): number {
  if (left === right) return 0;
  const order = left.localeCompare(right);
  if (order !== 0) return order;
  return left < right ? -1 : 1;
}

function reportScanProgress(state: BuildState, files: number, bytes: number): void {
  state.progress.files += files;
  state.progress.bytes += bytes;
  state.onProgress?.({ phase: "scanning", files: state.progress.files, bytes: state.progress.bytes });
}

interface AgentMigrationIgnoreMatch {
  source: AgentMigrationIgnoreSource;
  wildcard: boolean;
}

/** An ignore-file line that is not applied, as the transfer summary and the Cleaner name it. */
export interface AgentMigrationIgnoreLineNotApplied {
  source: AgentMigrationIgnoreSource;
  /** The line, trimmed, control characters replaced, at most MAX_AGENT_MIGRATION_IGNORE_LINE_CHARS. */
  line: string;
  reason: AgentMigrationIgnoreLineNotAppliedReason;
}

/**
 * One glob segment, compiled once: `*` any run of characters (consecutive `*`
 * collapsed), `?` one character, `[...]` one character of a class, never
 * across `/`. Matched by matchSegmentGlob in linear time, no RegExp: a line
 * such as `*a*a*a*b` must not backtrack for seconds on a long name, as the
 * walk is synchronous.
 */
interface SegmentGlob {
  /** The segment as written, `*` runs collapsed: the key patterns sharing it are grouped by. */
  glob: string;
  tokens: GlobToken[];
  /** The literal text before the first wildcard and after the last one, and its longest literal run (cheap rejects). */
  head: string;
  tail: string;
  longest: string;
}

/**
 * A `[...]` class: one character (code point) in, or with `negated` not in,
 * any of `ranges` (inclusive code point pairs, flattened: lo, hi, lo, hi, ...).
 */
interface GlobClass {
  negated: boolean;
  ranges: number[];
}

/** A literal UTF-16 code unit (>= 0), GLOB_TOKEN_STAR, GLOB_TOKEN_ANY, or a class. */
type GlobToken = number | GlobClass;

const GLOB_TOKEN_STAR = -1;
const GLOB_TOKEN_ANY = -2;

type CompiledIgnoreSegment = string | SegmentGlob;

/** A pattern line compiled for the walk: each segment a literal name or a glob for one name. */
interface CompiledIgnorePattern {
  source: AgentMigrationIgnoreSource;
  anchored: boolean;
  directoryOnly: boolean;
  segments: CompiledIgnoreSegment[];
}

/** Patterns sharing one glob segment (first for anchored, last for suffix): the glob is tested once per entry. */
interface GlobPatternGroup {
  glob: SegmentGlob;
  patterns: CompiledIgnorePattern[];
}

/** Anchored patterns of one depth, by their first segment: literal, or glob. */
interface AnchoredPatternBucket {
  byFirstSegment: Map<string, CompiledIgnorePattern[]>;
  byFirstGlob: Map<string, GlobPatternGroup>;
}

/**
 * The united lines of every ignore file, each keyed to the first file listing
 * it. Patterns are indexed so a walked entry is compared only with those that
 * can match it: anchored ones by depth (and literal first segment), suffix ones
 * by literal last segment. Each segment glob is compiled once, here.
 */
interface AgentMigrationIgnoreRules {
  /** Exact workspace-relative paths. */
  paths: Map<string, AgentMigrationIgnoreSource>;
  /** `**\/<name>` lines: directory basenames matched at any depth. */
  directoryNames: Map<string, AgentMigrationIgnoreSource>;
  /** Anchored pattern lines (`wt-*`, `work/x/*`), by depth (segment count). */
  anchored: Map<number, AnchoredPatternBucket>;
  /** Suffix pattern lines (`**\/a/b`, `**\/build-*`) whose last segment is a literal, by it. */
  suffixByLastSegment: Map<string, CompiledIgnorePattern[]>;
  /** Suffix pattern lines whose last segment is a glob, by that glob. */
  suffixByLastGlob: Map<string, GlobPatternGroup>;
  patternCount: number;
  /** Lines not applied, in source order then file order. */
  notApplied: AgentMigrationIgnoreLineNotApplied[];
}

async function readAgentMigrationIgnoreRules(workspace: string, maxBytes?: number): Promise<AgentMigrationIgnoreRules> {
  const rules: AgentMigrationIgnoreRules = {
    paths: new Map(),
    directoryNames: new Map(),
    anchored: new Map(),
    suffixByLastSegment: new Map(),
    suffixByLastGlob: new Map(),
    patternCount: 0,
    notApplied: [],
  };
  for (const source of AGENT_MIGRATION_IGNORE_SOURCE_ORDER) {
    const file = await readAgentMigrationIgnoreFile(workspace, IGNORE_SOURCE_FILES[source], maxBytes);
    for (const entry of file.paths) if (!rules.paths.has(entry)) rules.paths.set(entry, source);
    for (const name of file.directoryNames) if (!rules.directoryNames.has(name)) rules.directoryNames.set(name, source);
    for (const pattern of file.patterns) addIgnorePattern(rules, compileIgnorePattern(pattern, source));
    for (const notApplied of file.notApplied) rules.notApplied.push({ source, ...notApplied });
  }
  return rules;
}

function addIgnorePattern(rules: AgentMigrationIgnoreRules, pattern: CompiledIgnorePattern): void {
  rules.patternCount += 1;
  if (pattern.anchored) {
    const depth = pattern.segments.length;
    let bucket = rules.anchored.get(depth);
    if (!bucket) {
      bucket = { byFirstSegment: new Map(), byFirstGlob: new Map() };
      rules.anchored.set(depth, bucket);
    }
    const first = pattern.segments[0]!;
    if (typeof first === "string") pushToMap(bucket.byFirstSegment, first, pattern);
    else pushToGlobGroup(bucket.byFirstGlob, first, pattern);
    return;
  }
  const last = pattern.segments[pattern.segments.length - 1]!;
  if (typeof last === "string") pushToMap(rules.suffixByLastSegment, last, pattern);
  else pushToGlobGroup(rules.suffixByLastGlob, last, pattern);
}

function pushToGlobGroup(map: Map<string, GlobPatternGroup>, glob: SegmentGlob, pattern: CompiledIgnorePattern): void {
  const group = map.get(glob.glob);
  if (group) group.patterns.push(pattern);
  else map.set(glob.glob, { glob, patterns: [pattern] });
}

function pushToMap<V>(map: Map<string, V[]>, key: string, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function compileIgnorePattern(pattern: AgentMigrationIgnorePattern, source: AgentMigrationIgnoreSource): CompiledIgnorePattern {
  return {
    source,
    anchored: pattern.anchored,
    directoryOnly: pattern.directoryOnly,
    segments: pattern.segments.map((segment) => (IGNORE_GLOB_CHARS.test(segment) ? compileSegmentGlob(segment) : segment)),
  };
}

function compileSegmentGlob(segment: string): SegmentGlob {
  const tokens = tokenizeSegmentGlob(segment);
  // The line parser accepts only segments that tokenize.
  if (!tokens) throw new Error(`unsupported ignore pattern segment: ${segment}`);
  const isLiteral = (token: GlobToken) => typeof token === "number" && token >= 0;
  const literalText = (from: number, to: number) => String.fromCharCode(...(tokens.slice(from, to) as number[]));
  let first = tokens.findIndex((token) => !isLiteral(token));
  if (first === -1) first = tokens.length;
  let last = tokens.length - 1;
  while (last >= 0 && isLiteral(tokens[last]!)) last -= 1;
  let longest = "";
  for (let index = 0; index < tokens.length;) {
    if (!isLiteral(tokens[index]!)) {
      index += 1;
      continue;
    }
    let runEnd = index;
    while (runEnd < tokens.length && isLiteral(tokens[runEnd]!)) runEnd += 1;
    if (runEnd - index > longest.length) longest = literalText(index, runEnd);
    index = runEnd;
  }
  return {
    glob: segment.replace(/\*{2,}/g, "*"),
    tokens,
    head: literalText(0, first),
    tail: literalText(last + 1, tokens.length),
    longest,
  };
}

/**
 * One pattern segment as glob tokens, or null when the reader does not
 * support it: `!` or `]` outside a class, a backslash, or a class that is
 * unterminated, holds `[` (`[[:alpha:]]` and the like are not read), or has
 * a range from high to low (`[z-a]`). A class is `[` then optionally `!` or
 * `^` (negation), then members up to the next `]`; a `]` first is a member
 * (`[]x]`, `[!]x]`); `a-z` is a range of code points, a `-` first or last a
 * member. Segments never hold `/`, so a class never matches one.
 */
function tokenizeSegmentGlob(segment: string): GlobToken[] | null {
  const tokens: GlobToken[] = [];
  let index = 0;
  while (index < segment.length) {
    const char = segment[index]!;
    if (char === "*") {
      if (tokens[tokens.length - 1] !== GLOB_TOKEN_STAR) tokens.push(GLOB_TOKEN_STAR);
      index += 1;
    } else if (char === "?") {
      tokens.push(GLOB_TOKEN_ANY);
      index += 1;
    } else if (char === "[") {
      const parsed = tokenizeGlobClass(segment, index + 1);
      if (!parsed) return null;
      tokens.push(parsed.glob);
      index = parsed.end;
    } else if (char === "]" || char === "!" || char === "\\") {
      return null;
    } else {
      tokens.push(segment.charCodeAt(index));
      index += 1;
    }
  }
  return tokens;
}

/** The class whose members start at `index` (just past its `[`), and the index past its `]`. */
function tokenizeGlobClass(segment: string, start: number): { glob: GlobClass; end: number } | null {
  let index = start;
  const negated = segment[index] === "!" || segment[index] === "^";
  if (negated) index += 1;
  const ranges: number[] = [];
  let first = true;
  while (index < segment.length) {
    const low = segment.codePointAt(index)!;
    if (low === 0x5d /* ] */ && !first) return { glob: { negated, ranges }, end: index + 1 };
    if (low === 0x5b /* [ */ || low === 0x5c /* \ */) return null;
    first = false;
    index += low > 0xffff ? 2 : 1;
    if (segment[index] === "-" && index + 1 < segment.length && segment[index + 1] !== "]") {
      const high = segment.codePointAt(index + 1)!;
      if (high === 0x5b || high === 0x5c || high < low) return null;
      ranges.push(low, high);
      index += 1 + (high > 0xffff ? 2 : 1);
    } else {
      ranges.push(low, low);
    }
  }
  return null;
}

function globClassMatches(glob: GlobClass, codePoint: number): boolean {
  let member = false;
  for (let index = 0; index < glob.ranges.length; index += 2) {
    if (codePoint >= glob.ranges[index]! && codePoint <= glob.ranges[index + 1]!) {
      member = true;
      break;
    }
  }
  return member !== glob.negated;
}

/**
 * Whether one name matches a segment glob. The classic two-pointer match:
 * on a mismatch, retry from the last `*` with it taking one more character.
 * O(name × glob) at worst (a class costs its length), no backtracking past
 * the last `*`. `?`, a class and a `*` retry step over a whole surrogate pair
 * (one character), as `u` RegExps did.
 */
function matchSegmentGlob(segmentGlob: SegmentGlob, name: string): boolean {
  const { tokens, head, tail, longest } = segmentGlob;
  if (!name.startsWith(head) || !name.endsWith(tail) || !name.includes(longest)) return false;
  let g = 0;
  let n = 0;
  let starG = -1;
  let starN = 0;
  while (n < name.length) {
    if (g < tokens.length) {
      const token = tokens[g]!;
      if (token === GLOB_TOKEN_STAR) {
        starG = g;
        g += 1;
        starN = n;
        continue;
      }
      if (token === GLOB_TOKEN_ANY) {
        g += 1;
        n += characterWidth(name, n);
        continue;
      }
      if (typeof token === "number" ? token === name.charCodeAt(n) : globClassMatches(token, name.codePointAt(n)!)) {
        g += 1;
        n += typeof token === "number" ? 1 : characterWidth(name, n);
        continue;
      }
    }
    if (starG === -1) return false;
    g = starG + 1;
    starN += characterWidth(name, starN);
    n = starN;
  }
  while (g < tokens.length && tokens[g] === GLOB_TOKEN_STAR) g += 1;
  return g === tokens.length;
}

/** UTF-16 units of the character at `index`: 2 for a surrogate pair, else 1. */
function characterWidth(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
    const next = value.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return 2;
  }
  return 1;
}

function matchCompiledSegment(segment: CompiledIgnoreSegment, name: string): boolean {
  return typeof segment === "string" ? segment === name : matchSegmentGlob(segment, name);
}

/** The Cleaner reads at most this much of each ignore file; past it, the lines read so far. */
export const AGENT_MIGRATION_TOP_LEVEL_SKIP_MAX_BYTES = 64 * 1024;

/**
 * Whether a migration already leaves out a top-level workspace directory of
 * this name without the agent adding a line for it: a built-in regenerable
 * name, or a line of any ignore file that matches it there (an exact path,
 * `**\/<name>`, or a pattern such as `wt-*\/`). Reads only the ignore files
 * themselves, each up to AGENT_MIGRATION_TOP_LEVEL_SKIP_MAX_BYTES (for the
 * Cleaner's reminder).
 */
export async function readAgentMigrationTopLevelSkip(workspacePath: string): Promise<(name: string) => boolean> {
  const rules = await readAgentMigrationIgnoreRules(path.resolve(workspacePath), AGENT_MIGRATION_TOP_LEVEL_SKIP_MAX_BYTES);
  return (name) => REGENERABLE_DIRECTORY_NAME_SET.has(name)
    || matchIgnoreRules(rules, name, name, true) !== null;
}

/**
 * Whether a migration leaves out the entry at this workspace-relative path
 * (`/`-separated), by the walk's own rules: an ignore line that matches it, or
 * (a directory) a built-in regenerable name. For a walk that, like the export,
 * never descends into what it left out. Reads the ignore files as
 * readAgentMigrationTopLevelSkip does (for the Cleaner's size estimate).
 */
export async function readAgentMigrationWalkSkip(
  workspacePath: string,
): Promise<(relativePath: string, isDirectory: boolean) => boolean> {
  const rules = await readAgentMigrationIgnoreRules(path.resolve(workspacePath), AGENT_MIGRATION_TOP_LEVEL_SKIP_MAX_BYTES);
  return (relativePath, isDirectory) => {
    const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
    return matchIgnoreRules(rules, relativePath, name, isDirectory) !== null
      || (isDirectory && REGENERABLE_DIRECTORY_NAME_SET.has(name));
  };
}

/**
 * The lines of the agent's own ignore files (`.raftbackupignore`,
 * `.raftmigrateignore`) that a migration does not apply, each file read up to
 * AGENT_MIGRATION_TOP_LEVEL_SKIP_MAX_BYTES (for the Cleaner's reminder).
 * `.raftbackupignore.user` is left out: Raft writes it, and checks each line
 * before it does.
 */
export async function readAgentMigrationAgentIgnoreLinesNotApplied(
  workspacePath: string,
): Promise<AgentMigrationIgnoreLineNotApplied[]> {
  const rules = await readAgentMigrationIgnoreRules(path.resolve(workspacePath), AGENT_MIGRATION_TOP_LEVEL_SKIP_MAX_BYTES);
  return rules.notApplied.filter((entry) => entry.source !== "userFile");
}

interface AgentMigrationIgnoreFileLines {
  paths: string[];
  directoryNames: string[];
  patterns: AgentMigrationIgnorePattern[];
  notApplied: Array<Omit<AgentMigrationIgnoreLineNotApplied, "source">>;
}

/**
 * Reads one ignore file at the workspace root, line by line as
 * parseAgentMigrationIgnoreLine reads each: workspace-relative paths, `#`
 * comments, and pattern lines. Only regenerable or
 * re-downloadable content belongs there; exact paths that must always move
 * are not applied here (a pattern match is checked when it matches, in
 * matchIgnoreRules). A `**\/<name>` line naming a built-in regenerable
 * directory (`**\/node_modules`) is dropped too: those directories are already
 * skipped as regenerable, and stay reported that way rather than as ignored.
 * At most AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES distinct pattern lines are
 * applied; the rest are not (`limit`). Every line not applied, blank lines and
 * comments aside, is returned in `notApplied` once.
 */
async function readAgentMigrationIgnoreFile(
  workspace: string,
  fileName: string,
  maxBytes?: number,
): Promise<AgentMigrationIgnoreFileLines> {
  const result: AgentMigrationIgnoreFileLines = { paths: [], directoryNames: [], patterns: [], notApplied: [] };
  let text: string;
  try {
    const ignorePath = path.join(workspace, fileName);
    if (!(await lstat(ignorePath)).isFile()) return result;
    text = maxBytes === undefined ? await readFile(ignorePath, "utf8") : await readFileHead(ignorePath, maxBytes);
  } catch {
    return result;
  }
  const paths = new Set<string>();
  const directoryNames = new Set<string>();
  const patterns = new Map<string, AgentMigrationIgnorePattern>();
  const notApplied = new Map<string, AgentMigrationIgnoreLineNotAppliedReason>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = parseAgentMigrationIgnoreLine(rawLine, workspace);
    switch (line.kind) {
      case "path":
        paths.add(line.path);
        break;
      case "directoryName":
        directoryNames.add(line.name);
        break;
      case "pattern":
        if (patterns.has(line.pattern.text)) break;
        if (patterns.size >= AGENT_MIGRATION_IGNORE_MAX_PATTERN_LINES) {
          noteNotApplied(notApplied, rawLine, "limit");
          break;
        }
        patterns.set(line.pattern.text, line.pattern);
        break;
      case "forcedKeep":
        noteNotApplied(notApplied, rawLine, "always_moved");
        break;
      case "unsupported":
        noteNotApplied(notApplied, rawLine, line.reason);
        break;
      case "skipped":
        break;
    }
  }
  result.paths = [...paths];
  result.directoryNames = [...directoryNames];
  result.patterns = [...patterns.values()];
  result.notApplied = [...notApplied].map(([line, reason]) => ({ line, reason }));
  return result;
}

// C0/C1 controls, the Unicode line/paragraph separators and bidi embedding/override/isolate controls: shown as U+FFFD.
const IGNORE_LINE_UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

function noteNotApplied(
  notApplied: Map<string, AgentMigrationIgnoreLineNotAppliedReason>,
  rawLine: string,
  reason: AgentMigrationIgnoreLineNotAppliedReason,
): void {
  let line = "";
  // Cut by UTF-16 length (the summary's bound) without splitting a surrogate pair.
  for (const char of rawLine.trim().replace(IGNORE_LINE_UNSAFE_CHARS, "\uFFFD")) {
    if (line.length + char.length > MAX_AGENT_MIGRATION_IGNORE_LINE_CHARS) break;
    line += char;
  }
  if (line && !notApplied.has(line)) notApplied.set(line, reason);
}

/** The first `maxBytes` of a file; when cut there, without the line the cut split. */
export async function readFileHead(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    if (read <= maxBytes) return buffer.subarray(0, read).toString("utf8");
    const head = buffer.subarray(0, maxBytes);
    const lastBreak = head.lastIndexOf(0x0a);
    return lastBreak === -1 ? "" : head.subarray(0, lastBreak).toString("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * A pattern line as the reader applies it. Each segment is one path segment:
 * a literal name, or a glob in which `*` matches any run of characters, `?`
 * one character and `[...]` one character of a class (`[0-9]`, `[!x]`),
 * never across `/`.
 */
export interface AgentMigrationIgnorePattern {
  /** The line in the form the reader applies (what a writer puts in the file). */
  text: string;
  /**
   * From the workspace root (`wt-*`, `work/x/*`): matches only entries at
   * exactly this depth. Otherwise (`**\/a/b`, `**\/build-*`) the entry's last
   * segments match, at any depth.
   */
  anchored: boolean;
  segments: string[];
  /** Written with a trailing `/` (or as `x/**`): matches directories only. */
  directoryOnly: boolean;
}

/** One ignore-file line as readAgentMigrationIgnoreFile applies it. */
export type AgentMigrationIgnoreLine =
  /** An exact workspace-relative path, normalized. */
  | { kind: "path"; path: string }
  /** A `**\/<name>` line: directories named <name> at any depth. */
  | { kind: "directoryName"; name: string }
  /** Any other supported pattern line. */
  | { kind: "pattern"; pattern: AgentMigrationIgnorePattern }
  /** Nothing to apply: blank, a comment, or `**\/<name>` naming a built-in regenerable directory (skipped anyway). */
  | { kind: "skipped" }
  /** Not applied: a line that can only name what always moves. */
  | { kind: "forcedKeep" }
  /** Not applied: a pattern the reader does not support, an unsafe path, or a pattern of wildcards and dots only. */
  | { kind: "unsupported"; reason: "pattern" | "unsafe" | "too_broad" };

/**
 * The per-line rule of readAgentMigrationIgnoreFile, for one line (no line
 * breaks). Also what Raft checks before it appends a line to
 * `.raftbackupignore.user` (agentMigrationUserIgnore.ts), so a written line
 * means exactly what the reader will apply. Every ignore file, the legacy
 * `.raftmigrateignore` included, reads lines by this one rule.
 */
export function parseAgentMigrationIgnoreLine(rawLine: string, workspace: string): AgentMigrationIgnoreLine {
  const line = rawLine.trim();
  if (!line || line.startsWith("#")) return { kind: "skipped" };
  const entry = line.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!entry.startsWith(WILDCARD_DIRECTORY_PREFIX) && !IGNORE_PATTERN_CHARS.test(entry)) return parseExactPathLine(entry, workspace);
  return parseIgnorePatternLine(line, workspace);
}

function parseExactPathLine(entry: string, workspace: string): AgentMigrationIgnoreLine {
  const normalized = normalizeIgnorePath(entry, workspace);
  if (normalized === null) return { kind: "unsupported", reason: "unsafe" };
  return isAlwaysMovedPath(normalized) ? { kind: "forcedKeep" } : { kind: "path", path: normalized };
}

function parseIgnorePatternLine(line: string, workspace: string): AgentMigrationIgnoreLine {
  let body = line.replace(/^\.\//, "");
  if (IGNORE_UNSUPPORTED_PATTERN_CHARS.test(body)) return { kind: "unsupported", reason: "pattern" };
  if (body.includes("\0") || body.startsWith("/") || WINDOWS_DRIVE_PATH_PATTERN.test(body)) {
    return { kind: "unsupported", reason: "unsafe" };
  }
  let directoryOnly = /\/$/.test(body);
  body = body.replace(/\/+$/, "");
  // `x/**` is everything under x: the same as leaving out the directory x.
  while (body.endsWith("/**")) {
    body = body.slice(0, -3).replace(/\/+$/, "");
    directoryOnly = true;
  }
  let anchored = true;
  if (body.startsWith(WILDCARD_DIRECTORY_PREFIX)) {
    anchored = false;
    body = body.slice(WILDCARD_DIRECTORY_PREFIX.length);
  }
  const segments = body.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || body === "**") return { kind: "unsupported", reason: "too_broad" };
  if (segments.includes("..")) return { kind: "unsupported", reason: "unsafe" };
  // `!` or `]` outside a class, an unterminated or unsupported class (`[ab`, `[[:alpha:]]`, `[z-a]`).
  const tokenized = segments.map(tokenizeSegmentGlob);
  if (tokenized.some((tokens) => tokens === null)) return { kind: "unsupported", reason: "pattern" };
  // Every segment matches nearly any name (`*`, `***`, `**\/*.*`, `*\/?*.*`, `[a-z]*`).
  if (tokenized.every((tokens) => isOnlyWildcards(tokens!))) return { kind: "unsupported", reason: "too_broad" };
  // `**` anywhere else (`a/**/b`, `a**`) is not supported.
  if (segments.some((segment) => segment.includes("**"))) return { kind: "unsupported", reason: "pattern" };
  const hasGlob = segments.some((segment) => IGNORE_GLOB_CHARS.test(segment));
  if (hasGlob && segments.some((segment) => IGNORE_GLOB_CHARS.test(segment) && (
    segment.length > AGENT_MIGRATION_IGNORE_MAX_SEGMENT_CHARS
    || (segment.match(/\*/g)?.length ?? 0) > AGENT_MIGRATION_IGNORE_MAX_SEGMENT_STARS
  ))) {
    return { kind: "unsupported", reason: "pattern" };
  }
  if (!hasGlob) {
    // `x/**` alone: the exact path x.
    if (anchored) return parseExactPathLine(segments.join("/"), workspace);
    // `**/<name>`: as before, directories only, never a built-in regenerable name.
    if (segments.length === 1) {
      const name = segments[0]!;
      return isWildcardDirectoryName(name) && !REGENERABLE_DIRECTORY_NAME_SET.has(name)
        ? { kind: "directoryName", name }
        : { kind: "skipped" };
    }
  }
  if (anchored && anchoredPatternOnlyNamesAlwaysMoved(segments)) return { kind: "forcedKeep" };
  const text = `${anchored ? "" : WILDCARD_DIRECTORY_PREFIX}${segments.join("/")}${directoryOnly ? "/" : ""}`;
  return { kind: "pattern", pattern: { text, anchored, segments, directoryOnly } };
}

/**
 * A segment of wildcards and dots only (`*`, `*.*`, `?*.*`), which matches
 * nearly any name. A class counts as a wildcard here, whatever it holds:
 * `[a-z]*` matches nearly every name too, and telling a narrow class from a
 * broad one is guesswork, so `[0-9]*` or `*.[ch]` alone is too broad as well
 * (with a literal segment, `work/[0-9]*`, or a literal in the segment,
 * `shots[0-9]*`, it applies).
 */
function isOnlyWildcards(tokens: readonly GlobToken[]): boolean {
  const DOT = 0x2e;
  return tokens.some((token) => token === GLOB_TOKEN_STAR || token === GLOB_TOKEN_ANY || typeof token !== "number")
    && tokens.every((token) => typeof token !== "number" || token < 0 || token === DOT);
}

/**
 * Whether an anchored pattern can only name what always moves, so applying it
 * would do nothing: its literal leading segments already name an always-moved
 * directory or a path in it (`notes/*`, `.raft/activity/*`), or it has no `*`
 * where it is compared and matches an always-moved path, a parent of one, or
 * a path in an always-moved directory (`MEMORY.m?`, `MEMORY.[m]d`,
 * `.raftbackupignor?`, `.raft/activit?`, `.raf?`, `note?/*`, `[n]otes/*`).
 * Its `?` or class could also match a name that does not always move; a line
 * that close to a protected name is reported rather than half applied.
 */
function anchoredPatternOnlyNamesAlwaysMoved(segments: readonly string[]): boolean {
  const literal: string[] = [];
  for (const segment of segments) {
    if (IGNORE_GLOB_CHARS.test(segment)) break;
    literal.push(segment);
  }
  const prefix = literal.join("/");
  if (prefix !== "" && ALWAYS_MOVED_DIRECTORIES.some((directory) =>
    prefix === directory || prefix.startsWith(`${directory}/`))) {
    return true;
  }
  // The segments compared with a protected name have no `*`, and each matches it.
  const matchesLeading = (target: readonly string[]) =>
    target.every((name, index) => !segments[index]!.includes("*")
      && matchSegmentGlob(compileSegmentGlob(segments[index]!), name));
  return ALWAYS_MOVED_PATTERN_TARGETS.some((target) => target.length === segments.length && matchesLeading(target))
    || ALWAYS_MOVED_DIRECTORY_SEGMENTS.some((directory) => directory.length < segments.length && matchesLeading(directory));
}

function isWildcardDirectoryName(name: string): boolean {
  return name !== ""
    && name !== "."
    && name !== ".."
    && !name.includes("/")
    && !name.includes("\\")
    && !name.includes("\0")
    && !IGNORE_PATTERN_CHARS.test(name);
}

/**
 * The ignore line that excludes this walked entry, if any. An exact path and a
 * pattern from the same file count as the exact path; otherwise the earlier
 * source wins. `**\/<name>` matches directories only, as does a pattern
 * written with a trailing `/`; no pattern matches a path that must always
 * move, nor a directory with a built-in regenerable name (reported as
 * regenerable instead).
 *
 * Precedence decides between lines that name the same entry only. The walk
 * stops at the first excluded directory, so a path inside it is never matched
 * on its own: everything under a directory a `.raftbackupignore` pattern
 * excludes is attributed to `.raftbackupignore`, even where a
 * `.raftbackupignore.user` line (the earlier source) names a deeper path.
 */
function matchIgnoreRules(
  rules: AgentMigrationIgnoreRules,
  relativePath: string,
  name: string,
  isDirectory: boolean,
): AgentMigrationIgnoreMatch | null {
  const exact = rules.paths.get(relativePath);
  let wildcard = isDirectory && rules.directoryNames.size > 0 ? rules.directoryNames.get(name) : undefined;
  if (rules.patternCount > 0 && !(isDirectory && REGENERABLE_DIRECTORY_NAME_SET.has(name))) {
    const pattern = matchIgnorePatterns(rules, relativePath, name, isDirectory);
    if (pattern && (!wildcard || ignoreSourceRank(pattern) < ignoreSourceRank(wildcard))) wildcard = pattern;
  }
  // Checked only once something matched: most entries match nothing.
  if (wildcard && isAlwaysMovedPath(relativePath)) wildcard = undefined;
  if (exact && (!wildcard || ignoreSourceRank(exact) <= ignoreSourceRank(wildcard))) {
    return { source: exact, wildcard: false };
  }
  return wildcard ? { source: wildcard, wildcard: true } : null;
}

/** The earliest source with a pattern line matching this entry, comparing only the indexed candidates. */
function matchIgnorePatterns(
  rules: AgentMigrationIgnoreRules,
  relativePath: string,
  name: string,
  isDirectory: boolean,
): AgentMigrationIgnoreSource | undefined {
  const segments = relativePath.split("/");
  let best: AgentMigrationIgnoreSource | undefined;
  const consider = (patterns: readonly CompiledIgnorePattern[] | undefined) => {
    if (!patterns) return;
    for (const pattern of patterns) {
      if (best !== undefined && ignoreSourceRank(pattern.source) >= ignoreSourceRank(best)) continue;
      if (pattern.directoryOnly && !isDirectory) continue;
      if (patternMatchesSegments(pattern, segments)) best = pattern.source;
    }
  };
  const considerGlobs = (groups: Map<string, GlobPatternGroup> | undefined, segment: string) => {
    if (!groups) return;
    for (const group of groups.values()) if (matchSegmentGlob(group.glob, segment)) consider(group.patterns);
  };
  const bucket = rules.anchored.get(segments.length);
  if (bucket) {
    consider(bucket.byFirstSegment.get(segments[0]!));
    if (bucket.byFirstGlob.size > 0) considerGlobs(bucket.byFirstGlob, segments[0]!);
  }
  consider(rules.suffixByLastSegment.get(name));
  if (rules.suffixByLastGlob.size > 0) considerGlobs(rules.suffixByLastGlob, name);
  return best;
}

/** Whether a parsed pattern line matches this workspace-relative entry, as the walk compares it (for tests). */
export function agentMigrationIgnorePatternMatches(
  pattern: AgentMigrationIgnorePattern,
  relativePath: string,
  isDirectory: boolean,
): boolean {
  const compiled = compileIgnorePattern(pattern, "agentFile");
  return (isDirectory || !compiled.directoryOnly) && patternMatchesSegments(compiled, relativePath.split("/"));
}

function patternMatchesSegments(pattern: CompiledIgnorePattern, segments: readonly string[]): boolean {
  const offset = segments.length - pattern.segments.length;
  if (offset < 0 || (pattern.anchored && offset !== 0)) return false;
  for (let index = 0; index < pattern.segments.length; index += 1) {
    const expected = pattern.segments[index]!;
    const actual = segments[offset + index]!;
    if (!matchCompiledSegment(expected, actual)) return false;
  }
  return true;
}

function ignoreSourceRank(source: AgentMigrationIgnoreSource): number {
  return AGENT_MIGRATION_IGNORE_SOURCE_ORDER.indexOf(source);
}

function isAlwaysMovedPath(relativePath: string): boolean {
  // An always-moved file, or a directory it is in (`.raft` for the upload index).
  if (ALWAYS_MOVED_ROOT_PATHS.some((entry) => entry === relativePath || entry.startsWith(`${relativePath}/`))) return true;
  return ALWAYS_MOVED_DIRECTORIES.some((directory) =>
    directory === relativePath
    || directory.startsWith(`${relativePath}/`)
    || relativePath.startsWith(`${directory}/`));
}

/**
 * Records an ignored path, with its size and file count when this walk
 * measures them (lstat only, symlinks are not followed). A walk that does not
 * measure records it at zero; startMeasuringAgentMigrationIgnoredEntries sizes
 * it later, off the walk.
 */
async function excludeIgnoredPath(
  relativePath: string,
  isDirectory: boolean,
  match: AgentMigrationIgnoreMatch,
  state: BuildState,
): Promise<void> {
  const totals = state.measureIgnored === false
    ? { fileCount: 0, sizeBytes: 0 }
    : await measureIgnoredPath(state.workspace, relativePath, isDirectory, state.ignoredMeasure, {
      onFile: () => reportScanProgress(state, 1, 0),
      onUnreachable: (entryPath) => state.unreachable.push({ path: entryPath, reason: "read_error" }),
    });
  state.excludedIgnored.push({
    path: relativePath,
    reason: "raftmigrateignore",
    source: match.source,
    wildcard: match.wildcard,
    ...totals,
  });
}

/**
 * Files counted so far across every ignored path. Measuring stops at the
 * summary's bound (MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT), one total
 * for all paths: a count equal to the bound reads "at least this many". Only
 * the measuring stops; the paths stay excluded whole.
 */
interface IgnoredMeasureBudget {
  measured: number;
  limit: number;
  /** Set when a file went uncounted because the bound was reached. */
  cut?: boolean;
  signal?: AbortSignal;
}

async function measureIgnoredPath(
  workspace: string,
  relativePath: string,
  isDirectory: boolean,
  budget: IgnoredMeasureBudget,
  hooks: { onFile?: () => void; onUnreachable?: (entryPath: string) => void } = {},
  // Updated as it goes, so a caller that stops waiting reads what is counted.
  totals: { fileCount: number; sizeBytes: number } = { fileCount: 0, sizeBytes: 0 },
): Promise<{ fileCount: number; sizeBytes: number }> {
  const visit = async (entryPath: string, directory: boolean): Promise<void> => {
    // The bound is reached, or the caller stopped waiting: stop measuring (a
    // huge ignored node_modules would otherwise be lstat'ed file by file only
    // to overflow the summary).
    if (budget.measured >= budget.limit) {
      budget.cut = true;
      return;
    }
    if (budget.signal?.aborted) return;
    if (!directory) {
      try {
        const entryStat = await lstat(path.join(workspace, entryPath));
        if (budget.signal?.aborted) return;
        totals.fileCount += 1;
        budget.measured += 1;
        totals.sizeBytes += entryStat.isFile() ? entryStat.size : 0;
      } catch {
        // Vanished while walking: nothing to move or count.
      }
      hooks.onFile?.();
      return;
    }
    let children;
    try {
      children = await readdir(path.join(workspace, entryPath), { withFileTypes: true });
    } catch {
      hooks.onUnreachable?.(entryPath);
      return;
    }
    for (const child of children) {
      await visit(toPosixPath(path.join(entryPath, child.name)), child.isDirectory());
    }
  };
  await visit(relativePath, isDirectory);
  return totals;
}

/** Ignored paths being sized apart from the walk (startMeasuringAgentMigrationIgnoredEntries). */
export interface AgentMigrationIgnoredMeasurement {
  /** What is counted so far: every ignored path, in the walk's order, each a lower bound until `complete`. */
  snapshot(): { entries: AgentMigrationExcludedIgnoredEntry[]; complete: boolean };
  /** Settles when measuring ends: every path sized, the bound reached, or stopped. Never rejects. */
  readonly finished: Promise<void>;
}

/**
 * Starts sizing the ignored paths a walk with `measureIgnored: false` recorded
 * at zero, in the walk's order and under the same one bound. Totals grow in
 * place, so `snapshot()` can be read at any time without waiting on the file
 * system; once `signal` aborts, nothing more is counted, even from a call that
 * was already under way. Nothing under an ignored path is read or moved; this
 * only counts.
 */
export function startMeasuringAgentMigrationIgnoredEntries(input: {
  workspacePath: string;
  excludedIgnored: AgentMigrationExcludedIgnoredEntry[];
  signal?: AbortSignal;
  /** Tests only: a smaller bound than the summary's. */
  ignoredFileMeasureLimit?: number;
}): AgentMigrationIgnoredMeasurement {
  const workspace = path.resolve(input.workspacePath);
  const budget: IgnoredMeasureBudget = {
    measured: 0,
    limit: ignoredFileMeasureLimit(input.ignoredFileMeasureLimit),
    signal: input.signal,
  };
  const entries = input.excludedIgnored.map((entry) => ({ ...entry, fileCount: 0, sizeBytes: 0 }));
  let done = false;
  const finished = (async () => {
    for (const entry of entries) {
      if (input.signal?.aborted) return;
      const isDirectory = await lstat(path.join(workspace, entry.path))
        .then((entryStat) => entryStat.isDirectory())
        .catch(() => false);
      await measureIgnoredPath(workspace, entry.path, isDirectory, budget, {}, entry);
    }
    done = !input.signal?.aborted;
  })().catch(() => undefined);
  return {
    snapshot: () => ({
      entries: entries.map((entry) => ({ ...entry })),
      complete: done && !budget.cut,
    }),
    finished,
  };
}

function ignoredFileMeasureLimit(requested: number | undefined): number {
  return Math.min(
    requested ?? MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
    MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
  );
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

/** A workspace-relative path for an ignore line (an absolute one inside the workspace is made relative), or null when unsafe. */
function normalizeIgnorePath(value: string, workspace: string): string | null {
  const workspacePathApi = path.posix.isAbsolute(workspace) ? path.posix : path.win32;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let relative = trimmed;
  if (isPortableAbsolutePath(trimmed)) {
    if (!workspacePathApi.isAbsolute(trimmed)) return null;
    relative = workspacePathApi.relative(workspace, trimmed);
    if (isOutsideWorkspaceRelativePath(relative)) return null;
  }
  try {
    return normalizeRelativePath(relative);
  } catch {
    return null;
  }
}

function normalizeRelativePath(value: string): string {
  const portable = value.replaceAll("\\", "/");
  if (
    value.includes("\0")
    || isPortableAbsolutePath(value)
    || WINDOWS_DRIVE_PATH_PATTERN.test(value)
  ) {
    throw new Error(`unsafe migration export path: ${value}`);
  }
  const normalized = path.posix.normalize(portable);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`unsafe migration export path: ${value}`);
  }
  return normalized;
}


function isOutsideWorkspaceRelativePath(value: string): boolean {
  const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
  return normalized === ".."
    || normalized.startsWith("../")
    || isPortableAbsolutePath(value)
    || WINDOWS_DRIVE_PATH_PATTERN.test(value);
}

function isRegenerablePath(relativePath: string): boolean {
  return normalizeRelativePath(relativePath)
    .split("/")
    .some((segment) => REGENERABLE_DIRECTORY_NAME_SET.has(segment));
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

function sortByPath<T extends { path: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => a.path.localeCompare(b.path));
}

export { normalizeAgentMigrationSymlinkTarget };
