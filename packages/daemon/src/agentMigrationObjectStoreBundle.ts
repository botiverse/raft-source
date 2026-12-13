import {
  agentMigrationTopLevelPath,
  type AgentMigrationBundleFileEntry,
  type AgentMigrationExportEntryOverflow,
} from "./agentMigrationExport";
import { normalizeAgentMigrationWorkspaceRelativePath } from "./agentMigrationWorkspacePath";

const MAX_OBJECT_STORE_BUNDLE_ENTRIES = 250_000;
const MAX_BUNDLE_TOO_LARGE_ACCOUNTING_ENTRIES = 3;
const MAX_ENCODED_ACCOUNTING_PATH_LENGTH = 96;

export interface AgentMigrationObjectStoreTopPathCount {
  path: string;
  entryCount: number;
}

export class AgentMigrationObjectStoreEntryCountLimitError extends Error {
  readonly code = "MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED";

  constructor(
    readonly entryCount: number,
    readonly maxEntries: number,
    readonly topPathCounts: AgentMigrationObjectStoreTopPathCount[] = [],
  ) {
    super(entryCountLimitWireMessage(entryCount, maxEntries, topPathCounts));
    this.name = "AgentMigrationObjectStoreEntryCountLimitError";
  }
}

function entryCountLimitWireMessage(
  entryCount: number,
  maxEntries: number,
  topPathCounts: AgentMigrationObjectStoreTopPathCount[],
): string {
  const encodedPaths = topPathCounts
    .slice(0, MAX_BUNDLE_TOO_LARGE_ACCOUNTING_ENTRIES)
    .map((entry) => `${encodeAccountingPath(entry.path)},${entry.entryCount}`)
    .filter((entry) => entry.length > 0);
  return `MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED:entryCount=${entryCount}`
    + `:maxEntries=${maxEntries}:topPathCounts=${encodedPaths.join(";")}`;
}

/**
 * Throws when the walk found more entries than the limit. `overflow` carries
 * the entries the export walk only counted after it passed the limit, keyed by
 * top-level workspace path, so the error reports the real total.
 */
export function assertAgentMigrationObjectStoreEntryLimit(
  entries: readonly AgentMigrationBundleFileEntry[],
  maxEntries = MAX_OBJECT_STORE_BUNDLE_ENTRIES,
  overflow?: AgentMigrationExportEntryOverflow,
): void {
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
    throw new Error("MIGRATION_OBJECT_STORE_MAX_ENTRIES_INVALID");
  }
  const overflowCount = overflow?.entryCount ?? 0;
  if (entries.length + overflowCount <= maxEntries) return;
  throw new AgentMigrationObjectStoreEntryCountLimitError(
    entries.length + overflowCount,
    maxEntries,
    largestWorkspaceEntryCounts({ files: entries }, MAX_BUNDLE_TOO_LARGE_ACCOUNTING_ENTRIES, overflow?.countByTopLevelPath),
  );
}

export function largestWorkspaceEntryCounts(
  manifest: { files: readonly AgentMigrationBundleFileEntry[] },
  limit = MAX_BUNDLE_TOO_LARGE_ACCOUNTING_ENTRIES,
  extraCountByTopLevelPath?: ReadonlyMap<string, number>,
): AgentMigrationObjectStoreTopPathCount[] {
  if (!Number.isSafeInteger(limit) || limit <= 0) return [];
  const countByTopLevelPath = new Map<string, number>();
  const add = (unredactedAccountingPath: string, count: number) => {
    const accountingPath = isSensitiveAccountingPath(unredactedAccountingPath)
      ? "other/"
      : unredactedAccountingPath;
    countByTopLevelPath.set(accountingPath, (countByTopLevelPath.get(accountingPath) ?? 0) + count);
  };
  for (const entry of manifest.files) {
    if (entry.source !== "workspace" || !entry.workspaceRelativePath) continue;
    add(agentMigrationTopLevelPath(normalizeObjectStoreWorkspaceRelativePath(entry.workspaceRelativePath)), 1);
  }
  for (const [topLevelPath, count] of extraCountByTopLevelPath ?? []) add(topLevelPath, count);
  return [...countByTopLevelPath]
    .map(([accountingPath, entryCount]) => ({ path: accountingPath, entryCount }))
    .sort((left, right) => right.entryCount - left.entryCount || left.path.localeCompare(right.path))
    .slice(0, limit);
}

/**
 * Wire suffix for MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE: the largest
 * top-level workspace paths by bytes, so the agent knows what to remove.
 */
export function bundleTooLargeTopEntries(bytesByTopLevelPath: ReadonlyMap<string, number>): string {
  const bytesByAccountingPath = new Map<string, number>();
  for (const [topLevelPath, bytes] of bytesByTopLevelPath) {
    const accountingPath = isSensitiveAccountingPath(topLevelPath) ? "other/" : topLevelPath;
    bytesByAccountingPath.set(accountingPath, (bytesByAccountingPath.get(accountingPath) ?? 0) + bytes);
  }
  return [...bytesByAccountingPath]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, MAX_BUNDLE_TOO_LARGE_ACCOUNTING_ENTRIES)
    .map(([accountingPath, bytes]) => `${encodeAccountingPath(accountingPath)},${bytes}`)
    .join(";");
}

function isSensitiveAccountingPath(value: string): boolean {
  const basename = value.endsWith("/") ? value.slice(0, -1) : value;
  return /^\.env(?:\.|$)/i.test(basename)
    || /(?:secret|token|credential|api[-_]?key)/i.test(basename);
}

function encodeAccountingPath(value: string): string {
  let encoded = "";
  for (const character of value) {
    const next = encodeURIComponent(character);
    if (encoded.length + next.length > MAX_ENCODED_ACCOUNTING_PATH_LENGTH) break;
    encoded += next;
  }
  return encoded;
}

function normalizeObjectStoreWorkspaceRelativePath(relativePath: unknown): string {
  return normalizeAgentMigrationWorkspaceRelativePath(
    relativePath,
    "MIGRATION_OBJECT_STORE_UNSAFE_PATH",
  );
}

/** One path in the summary's `includedLargest`. */
export interface AgentMigrationIncludedPathSize {
  path: string;
  bytes: number;
  fileCount: number;
}

/** Top-level paths `includedLargest` names at most; the rest of its room goes one level inside the largest. */
const INCLUDED_LARGEST_TOP_LEVEL = 5;
/** Distinct second-level paths counted at most (a flat folder of many files cannot grow the map without bound). */
const INCLUDED_SECOND_LEVEL_MAX_KEYS = 50_000;
const ACCOUNTING_OTHER = "other/";

/**
 * Bytes and files that moved, per top-level path and per path one level
 * deeper (`work/x/`, `work/file`), for the summary's `includedLargest`: the
 * agent learns what a move carried (Kirby, #wg-agent-migration:#32: 10 GB
 * moved for days and nobody knew what). Fed once per packed file.
 */
export class AgentMigrationIncludedPathTally {
  private readonly topLevel = new Map<string, { bytes: number; fileCount: number }>();
  private readonly secondLevel = new Map<string, { bytes: number; fileCount: number }>();

  add(relativePath: string, bytes: number): void {
    const topLevelPath = agentMigrationTopLevelPath(relativePath);
    addSize(this.topLevel, topLevelPath, bytes);
    if (!topLevelPath.endsWith("/")) return;
    const rest = relativePath.slice(topLevelPath.length);
    const slashIndex = rest.indexOf("/");
    const secondLevelPath = `${topLevelPath}${slashIndex === -1 ? rest : rest.slice(0, slashIndex + 1)}`;
    if (!rest || (!this.secondLevel.has(secondLevelPath) && this.secondLevel.size >= INCLUDED_SECOND_LEVEL_MAX_KEYS)) return;
    addSize(this.secondLevel, secondLevelPath, bytes);
  }

  /**
   * The largest top-level paths (at most INCLUDED_LARGEST_TOP_LEVEL), then
   * the largest paths inside the largest top-level directory, up to `limit`
   * in all, by bytes. A name that looks like a secret (.env, *token*, ...)
   * is counted under `other/` (`work/other/` one level down), as in the
   * too-large error's names.
   */
  largest(limit: number): AgentMigrationIncludedPathSize[] {
    const top = rankSizes(maskSensitive(this.topLevel, ""), Math.min(limit, INCLUDED_LARGEST_TOP_LEVEL));
    const biggest = top[0];
    if (!biggest || !biggest.path.endsWith("/") || biggest.path === ACCOUNTING_OTHER) return top;
    const inside = new Map<string, { bytes: number; fileCount: number }>();
    for (const [secondLevelPath, size] of this.secondLevel) {
      if (secondLevelPath.startsWith(biggest.path)) inside.set(secondLevelPath, size);
    }
    return [...top, ...rankSizes(maskSensitive(inside, biggest.path), limit - top.length)];
  }
}

function addSize(sizes: Map<string, { bytes: number; fileCount: number }>, key: string, bytes: number): void {
  const size = sizes.get(key);
  if (size) {
    size.bytes += bytes;
    size.fileCount += 1;
  } else {
    sizes.set(key, { bytes, fileCount: 1 });
  }
}

function maskSensitive(
  sizes: ReadonlyMap<string, { bytes: number; fileCount: number }>,
  parent: string,
): Map<string, { bytes: number; fileCount: number }> {
  const masked = new Map<string, { bytes: number; fileCount: number }>();
  for (const [key, size] of sizes) {
    const name = key.slice(parent.length);
    const shown = isSensitiveAccountingPath(name) ? `${parent}${ACCOUNTING_OTHER}` : key;
    const total = masked.get(shown) ?? { bytes: 0, fileCount: 0 };
    masked.set(shown, { bytes: total.bytes + size.bytes, fileCount: total.fileCount + size.fileCount });
  }
  return masked;
}

function rankSizes(
  sizes: ReadonlyMap<string, { bytes: number; fileCount: number }>,
  limit: number,
): AgentMigrationIncludedPathSize[] {
  if (limit <= 0) return [];
  return [...sizes]
    .sort((left, right) => right[1].bytes - left[1].bytes || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([accountingPath, size]) => ({ path: accountingPath, bytes: size.bytes, fileCount: size.fileCount }));
}
