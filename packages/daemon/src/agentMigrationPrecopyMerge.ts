import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ENTRIES, AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ROUNDS } from "@botiverse/raft-shared";
import type { AgentMigrationBundleOpener } from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import { isAgentMigrationGitMetadataPath } from "./agentMigrationPhase0Measure";
import {
  AGENT_MIGRATION_PRECOPY_DELTA_PATH,
  AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH,
  AGENT_MIGRATION_PRECOPY_FINAL_SCHEMA_VERSION,
  agentMigrationPrecopyEntryLine,
  parseAgentMigrationPrecopyDeltaMetadata,
  parseAgentMigrationPrecopyEntryLine,
  type AgentMigrationPrecopyDeltaMetadata,
  type AgentMigrationPrecopyFinalEntry,
} from "./agentMigrationPrecopyDelta";
import {
  AGENT_MIGRATION_PRECOPY_RECEIVED_FILE,
  AGENT_MIGRATION_PRECOPY_RECEIVED_SKIPPED_LINK,
  AGENT_MIGRATION_PRECOPY_STAGED_FILE,
  agentMigrationPrecopyStagingPath,
  readAgentMigrationPrecopyStagedRecord,
  type AgentMigrationPrecopyStagedRecord,
} from "./agentMigrationPrecopyTarget";
import {
  compareCodeUnits,
  extractAgentMigrationBundleInto,
  restoreAgentMigrationDirectoryModes,
  type AgentMigrationControlManifest,
  type AgentMigrationCreateSymlink,
  type AgentMigrationDirectoryMode,
  type AgentMigrationExtractedEntry,
} from "./agentMigrationResumableBundle";

/**
 * Two-pass move, target side of pass 2 (#wg-agent-migration:#32 §00.6 (1),
 * §C4, PLAN-twopass PR 5). Pass 2's bundle is a delta of the pass-1 staging
 * this target holds; nothing of it touches the final workspace path:
 *
 * 1. The staging must be the very pass 1 pass 2 names (its precopy-staged.json
 *    for `control.precopy.controlSha256`): anything else refuses the delta
 *    (MIGRATION_PRECOPY_STAGING_MISSING) and the move fails before the flip;
 *    a delta is never placed as a whole workspace. The record is then moved
 *    aside, so a restart mid-merge refuses too instead of merging twice.
 * 2. Pass 2 is extracted beside the staging, then merged into it: the
 *    deletions first, then every sent entry, delete-before-write (whatever
 *    is at its path or in the way of its parents goes), then the directory
 *    modes (empty directories included); directories the final view has no
 *    use for go.
 * 3. The merged view (the received manifest, the deletions and the sent
 *    entries) is compared with the source's final manifest line for line:
 *    path, type, size, sha256, mode / link target. Extra entries are deleted;
 *    missing or different ones are asked for again (`retransmit`), at most
 *    AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ROUNDS rounds. Still not exact:
 *    AgentMigrationPrecopyVerifyError, before any commit.
 *
 * A symlink a Windows target could not create (EPERM; pass 1, pass 2 or a
 * retransmit round) is in the view as received, marked skipped: it matches
 * its final-manifest line, and the result names it (`skippedLinks`). Any
 * other entry that is missing still mismatches.
 *
 * Only an exact match returns; the caller then commits the staging
 * (commitAgentMigrationStagedWorkspace) and flips.
 */

const MERGING_FILE = "precopy-merging.json";
const DELTA_DIRECTORY = "delta";

/** The precopy staging does not hold the pass 1 pass 2 is a delta of: the delta is refused. */
export class AgentMigrationPrecopyStagingMissingError extends Error {
  constructor() {
    super("MIGRATION_PRECOPY_STAGING_MISSING");
    this.name = "AgentMigrationPrecopyStagingMissingError";
  }
}

/** Path classes of a failed check (§00.6 (1) receipt: counts only, never a path or content). */
export interface AgentMigrationPrecopyMismatchClasses {
  /** 00.2's "only on this machine" class (the only one pass 2 moves), inside `.git` metadata. */
  onlyLocalGit: number;
  /** The same class, everything else. */
  onlyLocalPlain: number;
}

/** The merged staging still differs from the final manifest after every retransmit round. */
export class AgentMigrationPrecopyVerifyError extends Error {
  constructor(
    readonly mismatched: number,
    readonly rounds: number,
    readonly classes: AgentMigrationPrecopyMismatchClasses,
    readonly cause_: "mismatch" | "too_many",
  ) {
    super(
      `MIGRATION_PRECOPY_VERIFY_MISMATCH:mismatched=${mismatched}:rounds=${rounds}`
      + `:onlyLocalGit=${classes.onlyLocalGit}:onlyLocalPlain=${classes.onlyLocalPlain}`
      + (cause_ === "too_many" ? ":tooMany=1" : ""),
    );
    this.name = "AgentMigrationPrecopyVerifyError";
  }
}

/** One retransmit round's bundle, downloaded: what the merge extracts and places. */
export interface AgentMigrationPrecopyRetransmitBundle {
  control: AgentMigrationControlManifest;
  chunksDirectory: string;
  bundleOpener?: AgentMigrationBundleOpener;
}

export interface AgentMigrationPrecopyMergeInput {
  /** Pass 2's control (validated, identity checked): `precopy.controlSha256` names the pass 1 merged into. */
  control: AgentMigrationControlManifest;
  /** Pass 2's verified chunks. */
  chunksDirectory: string;
  bundleOpener?: AgentMigrationBundleOpener;
  /** `<slockHome>/migrations/<mig>/<gen>`: the staging is its `precopy/`. */
  generationRoot: string;
  /** Asks the source for these final-manifest entries again (round 1, 2) and downloads its bundle. */
  retransmit(round: number, entries: number[], finalManifestSha256: string): Promise<AgentMigrationPrecopyRetransmitBundle>;
  /** Counts and codes only, never a path. */
  trace?(outcome: string, attrs?: Record<string, unknown>): void;
  /** Test seam; defaults to AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ROUNDS. */
  maxRounds?: number;
  /** Test seam: creates each extracted symlink (fs `symlink` by default). */
  createSymlink?: AgentMigrationCreateSymlink;
}

export interface AgentMigrationPrecopyMergeResult {
  /** The merged staging, exactly the final manifest: commit this. */
  stagingWorkspacePath: string;
  pass1ControlSha256: string;
  entries: number;
  bytes: number;
  rounds: number;
  /** Final-manifest symlinks the merged staging holds only as skipped (Windows refused them): left out, reported. */
  skippedLinks: string[];
}

/**
 * The staging record when the staging holds exactly the pass 1 `control`
 * names; null otherwise (missing, another pass 1, cut short).
 */
export async function readAgentMigrationPrecopyStagingFor(
  generationRoot: string,
  control: AgentMigrationControlManifest,
): Promise<AgentMigrationPrecopyStagedRecord | null> {
  const pass1ControlSha256 = control.precopy?.controlSha256;
  if (!pass1ControlSha256) return null;
  return await readAgentMigrationPrecopyStagedRecord(agentMigrationPrecopyStagingPath(generationRoot), {
    migrationId: control.identity.migrationId,
    migrationGeneration: control.identity.migrationGeneration,
  }, pass1ControlSha256);
}

export async function mergeAgentMigrationPrecopyStaging(input: AgentMigrationPrecopyMergeInput): Promise<AgentMigrationPrecopyMergeResult> {
  const stagingPath = agentMigrationPrecopyStagingPath(input.generationRoot);
  const workspacePath = path.join(stagingPath, "workspace");
  const identity = { migrationId: input.control.identity.migrationId, migrationGeneration: input.control.identity.migrationGeneration };
  const staged = await readAgentMigrationPrecopyStagingFor(input.generationRoot, input.control);
  if (!staged) throw new AgentMigrationPrecopyStagingMissingError();
  // From here the staging is being changed: a restart must not take it for pass 1 again.
  await rename(path.join(stagingPath, AGENT_MIGRATION_PRECOPY_STAGED_FILE), path.join(stagingPath, MERGING_FILE));

  const view = await readReceivedView(path.join(stagingPath, AGENT_MIGRATION_PRECOPY_RECEIVED_FILE));
  const createSymlink = input.createSymlink;
  const deltaRoot = path.join(stagingPath, DELTA_DIRECTORY);
  await rm(deltaRoot, { recursive: true, force: true, maxRetries: 2 });
  await mkdir(deltaRoot, { recursive: true, mode: 0o700 });
  let directories: AgentMigrationDirectoryMode[] | null = null;
  const sent = await extractInto(input.control, input.chunksDirectory, input.bundleOpener, path.join(deltaRoot, "pass2"), (modes) => {
    directories = modes;
  }, createSymlink);
  const metadata = await readDeltaMetadata(path.join(deltaRoot, "pass2"), identity);
  if (metadata.pass1ControlSha256 !== staged.controlSha256 || metadata.pass1ControlSha256 !== input.control.precopy?.controlSha256) {
    throw new AgentMigrationPrecopyStagingMissingError();
  }
  const finalManifestPath = path.join(deltaRoot, "pass2", ...AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH.split("/"));
  const finalBytes = await readFile(finalManifestPath);
  if (createHash("sha256").update(finalBytes).digest("hex") !== metadata.final.manifestSha256) {
    throw new Error("MIGRATION_PRECOPY_DELTA_INVALID");
  }

  // §C4 step 2: deletions first; step 3: every sent entry, delete-before-write.
  for (const deleted of metadata.deleted) {
    await removeStagedEntry(workspacePath, deleted, view);
  }
  for (const entry of sent) {
    await placeEntry(path.join(deltaRoot, "pass2"), workspacePath, entry, view);
  }
  // Step 4: directory modes, the source's empty directories included.
  if (directories) await restoreAgentMigrationDirectoryModes(workspacePath, directories);
  input.trace?.("merged", { deleted_count: metadata.deleted.length, sent_count: sent.length });

  // Step 5, authoritative (§00.6 (1)): the merged view against the final manifest.
  const compared = await compareWithFinal(finalManifestPath, view);
  for (const extra of compared.extras) await removeStagedEntry(workspacePath, extra, view);
  if (directories) await removeUnlistedEmptyDirectories(workspacePath, directories);
  let pending = compared.mismatched;
  input.trace?.("compared", { mismatched_count: pending.size, extra_count: compared.extras.length, final_entry_count: compared.entryCount });

  const maxRounds = input.maxRounds ?? AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ROUNDS;
  let rounds = 0;
  while (pending.size > 0) {
    if (rounds >= maxRounds || pending.size > AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ENTRIES) {
      const error = new AgentMigrationPrecopyVerifyError(
        pending.size,
        rounds,
        classify(pending),
        pending.size > AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ENTRIES ? "too_many" : "mismatch",
      );
      input.trace?.("verify_failed", { mismatched_count: pending.size, rounds, only_local_git: error.classes.onlyLocalGit, only_local_plain: error.classes.onlyLocalPlain });
      throw error;
    }
    rounds += 1;
    const indexes = [...pending.keys()].sort((a, b) => a - b);
    const bundle = await input.retransmit(rounds, indexes, metadata.final.manifestSha256);
    const roundRoot = path.join(deltaRoot, `retransmit-${rounds}`);
    await rm(roundRoot, { recursive: true, force: true, maxRetries: 2 });
    const resent = await extractInto(bundle.control, bundle.chunksDirectory, bundle.bundleOpener, roundRoot, () => undefined, createSymlink);
    // The round's chunks hold workspace bytes: they go once extracted (Archer, #17756 4).
    await rm(bundle.chunksDirectory, { recursive: true, force: true, maxRetries: 2 });
    for (const entry of resent) await placeEntry(roundRoot, workspacePath, entry, view);
    await rm(roundRoot, { recursive: true, force: true, maxRetries: 2 });
    // The whole view again, not only what was asked (Archer, #17756 3): an
    // entry nobody asked for, or one that replaced a matched parent, shows
    // here as extra or mismatched.
    const recompared = await compareWithFinal(finalManifestPath, view);
    for (const extra of recompared.extras) await removeStagedEntry(workspacePath, extra, view);
    if (directories) await removeUnlistedEmptyDirectories(workspacePath, directories);
    input.trace?.("retransmit_applied", {
      round: rounds,
      asked_count: indexes.length,
      received_count: resent.length,
      extra_count: recompared.extras.length,
      still_mismatched_count: recompared.mismatched.size,
    });
    pending = recompared.mismatched;
  }
  await rm(deltaRoot, { recursive: true, force: true, maxRetries: 2 });
  // Every view entry now matches the final manifest, so these are final entries.
  const skippedLinks = [...view].filter(([, held]) => held.skipped).map(([entryPath]) => entryPath).sort(compareCodeUnits);
  if (skippedLinks.length > 0) input.trace?.("links_skipped", { skipped_link_count: skippedLinks.length });
  return {
    stagingWorkspacePath: workspacePath,
    pass1ControlSha256: staged.controlSha256,
    entries: metadata.final.entryCount,
    bytes: metadata.final.fileBytes,
    rounds,
    skippedLinks,
  };
}

/**
 * path → its received/final line, for every entry the staging holds;
 * `skipped`: a symlink a Windows target could not create, so it is not on
 * disk (AgentMigrationExtractedEntry `skipped`).
 */
type StagingView = Map<string, { line: string; skipped: boolean }>;

async function readReceivedView(receivedPath: string): Promise<StagingView> {
  const view: StagingView = new Map();
  const lines = createInterface({ input: createReadStream(receivedPath, { encoding: "utf8" }), crlfDelay: Infinity });
  let first = true;
  for await (const line of lines) {
    if (first) {
      first = false;
      continue;
    }
    if (line.length === 0 || line.startsWith("{")) continue;
    const { line: entryLine, skipped } = receivedLinkSkipped(line);
    const entry = parseAgentMigrationPrecopyEntryLine(entryLine, "MIGRATION_PRECOPY_RECEIVED_INVALID");
    view.set(entry.path, { line: agentMigrationPrecopyEntryLine(entry), skipped });
  }
  return view;
}

/** A received line `[path, "l", linkTarget, "skipped"]` (a link left out) read as its plain line, and whether it was marked. */
function receivedLinkSkipped(line: string): { line: string; skipped: boolean } {
  // Only a line that ends with the mark is parsed twice.
  if (!line.endsWith(`,${JSON.stringify(AGENT_MIGRATION_PRECOPY_RECEIVED_SKIPPED_LINK)}]`)) return { line, skipped: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { line, skipped: false };
  }
  if (Array.isArray(parsed) && parsed.length === 4 && parsed[1] === "l" && parsed[3] === AGENT_MIGRATION_PRECOPY_RECEIVED_SKIPPED_LINK) {
    return { line: JSON.stringify(parsed.slice(0, 3)), skipped: true };
  }
  return { line, skipped: false };
}

async function extractInto(
  control: AgentMigrationControlManifest,
  chunksDirectory: string,
  bundleOpener: AgentMigrationBundleOpener | undefined,
  into: string,
  onDirectoryModes: (directories: AgentMigrationDirectoryMode[] | null) => void,
  createSymlink: AgentMigrationCreateSymlink | undefined,
): Promise<AgentMigrationExtractedEntry[]> {
  await mkdir(into, { recursive: true, mode: 0o700 });
  const entries: AgentMigrationExtractedEntry[] = [];
  await extractAgentMigrationBundleInto({
    control,
    chunksDirectory,
    workspacePath: into,
    ...(bundleOpener ? { bundleOpener } : {}),
    ...(createSymlink ? { createSymlink } : {}),
    onDirectoryModes,
    onEntry: (entry) => {
      if (entry.relativePath === AGENT_MIGRATION_PRECOPY_DELTA_PATH || entry.relativePath === AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH) return;
      entries.push(entry);
    },
  });
  return entries;
}

async function readDeltaMetadata(
  extractedRoot: string,
  identity: { migrationId: string; migrationGeneration: string },
): Promise<AgentMigrationPrecopyDeltaMetadata> {
  const bytes = await readFile(path.join(extractedRoot, ...AGENT_MIGRATION_PRECOPY_DELTA_PATH.split("/"))).catch(() => {
    throw new Error("MIGRATION_PRECOPY_DELTA_INVALID");
  });
  return parseAgentMigrationPrecopyDeltaMetadata(bytes, identity);
}

function lineOf(entry: AgentMigrationExtractedEntry): string {
  const final: AgentMigrationPrecopyFinalEntry = entry.type === "file"
    ? { path: entry.relativePath, type: "f", size: entry.sizeBytes, sha256: entry.sha256, mode: entry.mode }
    : { path: entry.relativePath, type: "l", linkTarget: entry.linkTarget };
  return agentMigrationPrecopyEntryLine(final);
}

/**
 * Makes every ancestor of `relativePath` under `workspacePath` a real
 * directory: whatever else is in the way (a file, a symlink) goes, with what
 * the view says it held. Nothing is followed through a symlink.
 */
async function ensureRealParents(workspacePath: string, relativePath: string, view: StagingView): Promise<void> {
  const segments = relativePath.split("/");
  let current = workspacePath;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]!);
    const existing = await lstat(current).catch(() => null);
    if (existing?.isDirectory()) continue;
    if (existing) await rm(current, { force: true });
    // Also a link the view holds as skipped: nothing on disk, and it is a directory now.
    view.delete(segments.slice(0, index + 1).join("/"));
    await mkdir(current, { mode: 0o700 });
  }
}

/** Removes one entry (whatever it is now) without following a symlink in its parents. */
async function removeStagedEntry(workspacePath: string, relativePath: string, view: StagingView): Promise<void> {
  view.delete(relativePath);
  const segments = relativePath.split("/");
  let current = workspacePath;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]!);
    const existing = await lstat(current).catch(() => null);
    // A parent that is not a real directory: the path cannot be in the staging.
    if (!existing?.isDirectory()) return;
  }
  const target = path.join(workspacePath, ...segments);
  const existing = await lstat(target).catch(() => null);
  if (!existing) return;
  if (existing.isDirectory()) dropViewUnder(view, relativePath);
  await rm(target, { recursive: true, force: true, maxRetries: 2 });
}

function dropViewUnder(view: StagingView, directory: string): void {
  const prefix = `${directory}/`;
  for (const key of view.keys()) if (key.startsWith(prefix)) view.delete(key);
}

/** Moves one extracted entry from `fromRoot` into the staging, delete-before-write. */
async function placeEntry(fromRoot: string, workspacePath: string, entry: AgentMigrationExtractedEntry, view: StagingView): Promise<void> {
  await ensureRealParents(workspacePath, entry.relativePath, view);
  const target = path.join(workspacePath, ...entry.relativePath.split("/"));
  const existing = await lstat(target).catch(() => null);
  if (existing) {
    if (existing.isDirectory()) dropViewUnder(view, entry.relativePath);
    await rm(target, { recursive: true, force: true, maxRetries: 2 });
  }
  const skipped = entry.type === "symlink" && entry.skipped === true;
  // Skipped: Windows refused it in this extraction too, nothing to move; the link stays left out.
  if (!skipped) await rename(path.join(fromRoot, ...entry.relativePath.split("/")), target);
  view.set(entry.relativePath, { line: lineOf(entry), skipped });
}

/**
 * Streams the final manifest against the view: each final entry the view
 * lacks or holds otherwise is mismatched (by its index); each view entry the
 * final manifest lacks is extra.
 */
async function compareWithFinal(
  finalManifestPath: string,
  view: StagingView,
): Promise<{ mismatched: Map<number, { path: string; line: string }>; extras: string[]; entryCount: number }> {
  const mismatched = new Map<number, { path: string; line: string }>();
  const seen = new Set<string>();
  const lines = createInterface({ input: createReadStream(finalManifestPath, { encoding: "utf8" }), crlfDelay: Infinity });
  let index = -1;
  let headerChecked = false;
  let footer = null as { end?: unknown; entries?: unknown } | null;
  for await (const line of lines) {
    if (!headerChecked) {
      headerChecked = true;
      const header = JSON.parse(line) as { schemaVersion?: unknown };
      if (header.schemaVersion !== AGENT_MIGRATION_PRECOPY_FINAL_SCHEMA_VERSION) throw new Error("MIGRATION_PRECOPY_DELTA_INVALID");
      continue;
    }
    if (line.length === 0) continue;
    if (line.startsWith("{")) {
      footer = JSON.parse(line) as { end?: unknown; entries?: unknown };
      continue;
    }
    index += 1;
    const entry = parseAgentMigrationPrecopyEntryLine(line, "MIGRATION_PRECOPY_DELTA_INVALID");
    const expected = agentMigrationPrecopyEntryLine(entry);
    if (seen.has(entry.path)) throw new Error("MIGRATION_PRECOPY_DELTA_INVALID");
    seen.add(entry.path);
    if (view.get(entry.path)?.line !== expected) mismatched.set(index, { path: entry.path, line: expected });
  }
  if (footer?.end !== true || footer.entries !== index + 1) throw new Error("MIGRATION_PRECOPY_DELTA_INVALID");
  const extras = [...view.keys()].filter((entryPath) => !seen.has(entryPath));
  return { mismatched, extras, entryCount: index + 1 };
}

/**
 * Removes the staging's directories the source does not have (pass 1's, since
 * deleted or now ignored), deepest first, when they are empty; the listed
 * ones, empty or not, stay.
 */
async function removeUnlistedEmptyDirectories(workspacePath: string, directories: readonly AgentMigrationDirectoryMode[]): Promise<void> {
  const listed = new Set(directories.map((directory) => directory.path));
  const visit = async (relativePath: string): Promise<boolean> => {
    const absolutePath = relativePath ? path.join(workspacePath, ...relativePath.split("/")) : workspacePath;
    for (const child of await readdir(absolutePath, { withFileTypes: true })) {
      if (child.isDirectory()) await visit(relativePath ? `${relativePath}/${child.name}` : child.name);
    }
    if (!relativePath || listed.has(relativePath)) return false;
    const remaining = await readdir(absolutePath);
    if (remaining.length > 0) return false;
    await rmdir(absolutePath);
    return true;
  };
  await visit("");
}

function classify(pending: Map<number, { path: string }>): AgentMigrationPrecopyMismatchClasses {
  const classes: AgentMigrationPrecopyMismatchClasses = { onlyLocalGit: 0, onlyLocalPlain: 0 };
  for (const { path: entryPath } of pending.values()) {
    if (isAgentMigrationGitMetadataPath(entryPath)) classes.onlyLocalGit += 1;
    else classes.onlyLocalPlain += 1;
  }
  return classes;
}
