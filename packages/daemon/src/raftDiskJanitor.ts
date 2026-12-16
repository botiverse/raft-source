import { lstat, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { currentDate, currentTimeMs } from "@botiverse/raft-shared";
import {
  AGENT_MIGRATION_WORKSPACE_BACKUP_DIRECTORY,
  type AgentMigrationWorkspaceBackupEntry,
  pruneAgentMigrationWorkspaceBackups,
} from "./agentMigrationWorkspaceArchive";
import { AGENT_MIGRATION_TRANSPORT_KEY_FILE } from "./agentMigrationTransportKey";
import { AGENT_MIGRATION_PRECOPY_STAGING_DIRECTORY, voidAgentMigrationPrecopyStaging } from "./agentMigrationPrecopyTarget";
import { fsErrorCode, removeTree } from "./removeTree";

/**
 * Raft Computer's own disk use under SLOCK_HOME: migration transfer copies,
 * archived workspaces and per-launch CLI transport. Agent workspaces are never
 * walked or touched here.
 *
 * Every walk and every sweep is bounded by an entry budget and a deadline so a
 * single pass cannot saturate disk IO; a bounded result says so explicitly
 * (`truncated` / `timeout`) instead of reporting a misleadingly small number.
 */

export const RAFT_MIGRATIONS_DIRECTORY = "migrations";
export const RAFT_CLI_TRANSPORT_DIRECTORY = "cli-transport";
export const RAFT_AGENT_PROXY_TOKENS_DIRECTORY = "agent-proxy-tokens";

/**
 * Migration deadlines are minutes to hours, so a transport generation with no
 * activity for a week belongs to a migration that has ended either way.
 */
export const RAFT_MIGRATION_GENERATION_IDLE_MS = 7 * 24 * 60 * 60 * 1_000;
/**
 * Bulk transfer data inside a generation; the JSON reports stay. The source's
 * Phase 0 listing (AGENT_MIGRATION_CHANGE_LISTING_FILE) and the pass-1
 * manifest (AGENT_MIGRATION_PRECOPY_MANIFEST_FILE) are removed when their run
 * ends; one left by a crash goes with the bulk data. So does the target's
 * pass-1 staging (AGENT_MIGRATION_PRECOPY_STAGING_DIRECTORY), which also has
 * its own, shorter idle rule below.
 */
const MIGRATION_GENERATION_BULK_ENTRY = /^(chunks|source-spool|extracting-.+|change-measure\.ndjson|precopy-manifest\.ndjson|precopy)$/u;
/**
 * The target's pass-1 staging (two-pass move, §00.6 (2)): decrypted workspace
 * files, so it is held to the target key's rule, not the week-long one for
 * bulk data: removed once idle (its newest mtime) for over a day. A run that
 * ends, a cancel and a reprovision remove it sooner; this catches a target
 * that was offline for those.
 */
const MIGRATION_PRECOPY_STAGING_DIRECTORY = AGENT_MIGRATION_PRECOPY_STAGING_DIRECTORY;
export const RAFT_MIGRATION_PRECOPY_STAGING_IDLE_MS = 24 * 60 * 60 * 1_000;
/**
 * The target's private key for an encrypted generation (agentMigrationTransportKey.ts).
 * Not bulk data, but never kept past the transfer: a migration lasts at most
 * 6 hours, so a key file older than a day belongs to one that has ended.
 */
const MIGRATION_TRANSPORT_KEY_FILE = AGENT_MIGRATION_TRANSPORT_KEY_FILE;
export const RAFT_MIGRATION_TRANSPORT_KEY_IDLE_MS = 24 * 60 * 60 * 1_000;

export const RAFT_DISK_WALK_MAX_ENTRIES = 200_000;
export const RAFT_DISK_WALK_DEADLINE_MS = 30_000;
/** Yield to the event loop (and the disk) between lstat batches. */
const WALK_BATCH_SIZE = 64;

export type RaftDiskMeasureOutcome = "complete" | "truncated" | "timeout";

export interface RaftDiskWalkBudget {
  entriesLeft: number;
  deadlineMs: number;
  outcome: RaftDiskMeasureOutcome;
}

export function createRaftDiskWalkBudget(input?: { maxEntries?: number; deadlineMs?: number; nowMs?: number }): RaftDiskWalkBudget {
  return {
    entriesLeft: input?.maxEntries ?? RAFT_DISK_WALK_MAX_ENTRIES,
    deadlineMs: (input?.nowMs ?? currentTimeMs()) + (input?.deadlineMs ?? RAFT_DISK_WALK_DEADLINE_MS),
    outcome: "complete",
  };
}

function budgetExhausted(budget: RaftDiskWalkBudget): boolean {
  if (budget.outcome !== "complete") return true;
  if (budget.entriesLeft <= 0) {
    budget.outcome = "truncated";
    return true;
  }
  if (currentTimeMs() >= budget.deadlineMs) {
    budget.outcome = "timeout";
    return true;
  }
  return false;
}

/**
 * Apparent bytes of regular files under `root`; symlinks below `root` are not
 * followed (`root` itself is read even when it is a symlink to a directory).
 */
export async function measureDirectoryBytes(root: string, budget: RaftDiskWalkBudget): Promise<number> {
  let bytes = 0;
  const pending = [root];
  while (pending.length > 0) {
    if (budgetExhausted(budget)) return bytes;
    const dir = pending.pop()!;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (let index = 0; index < names.length; index += WALK_BATCH_SIZE) {
      if (budgetExhausted(budget)) return bytes;
      const batch = names.slice(index, index + WALK_BATCH_SIZE);
      budget.entriesLeft -= batch.length;
      const infos = await Promise.all(batch.map((name) =>
        lstat(path.join(dir, name)).then((info) => ({ name, info }), () => null)));
      for (const entry of infos) {
        if (!entry) continue;
        if (entry.info.isDirectory()) pending.push(path.join(dir, entry.name));
        else if (entry.info.isFile()) bytes += entry.info.size;
      }
    }
  }
  return bytes;
}

async function listDirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

export type RaftDiskFootprint = {
  raft_migration_chunks_bytes: number;
  raft_workspace_backups_bytes: number;
  raft_launch_dirs_bytes: number;
  measure_outcome: RaftDiskMeasureOutcome;
};

export async function measureRaftDiskFootprint(
  slockHome: string,
  budget: RaftDiskWalkBudget = createRaftDiskWalkBudget(),
): Promise<RaftDiskFootprint> {
  const migrations = await measureDirectoryBytes(path.join(slockHome, RAFT_MIGRATIONS_DIRECTORY), budget);
  const backups = await measureDirectoryBytes(path.join(slockHome, AGENT_MIGRATION_WORKSPACE_BACKUP_DIRECTORY), budget);
  const launches = await measureDirectoryBytes(path.join(slockHome, RAFT_CLI_TRANSPORT_DIRECTORY), budget)
    + await measureDirectoryBytes(path.join(slockHome, RAFT_AGENT_PROXY_TOKENS_DIRECTORY), budget);
  return {
    raft_migration_chunks_bytes: migrations,
    raft_workspace_backups_bytes: backups,
    raft_launch_dirs_bytes: launches,
    measure_outcome: budget.outcome,
  };
}

/**
 * Removes the bulk transfer data of one migration transport generation and
 * keeps its JSON reports. Returns the bytes freed (bounded measurement).
 */
export async function removeMigrationGenerationBulk(
  generationRoot: string,
  budget: RaftDiskWalkBudget,
): Promise<number> {
  let freed = 0;
  let names: string[];
  try {
    names = await readdir(generationRoot);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (name === MIGRATION_TRANSPORT_KEY_FILE) {
      // Once the chunks go, nothing is left for the key to open.
      await unlink(path.join(generationRoot, name)).catch(() => undefined);
      continue;
    }
    if (!MIGRATION_GENERATION_BULK_ENTRY.test(name)) continue;
    const target = path.join(generationRoot, name);
    const info = await lstat(target).catch(() => null);
    freed += info?.isFile() ? info.size : await measureDirectoryBytes(target, budget);
    // A pass-1 staging loses its staged record before any of its files.
    if (name === MIGRATION_PRECOPY_STAGING_DIRECTORY && info?.isDirectory()) await voidAgentMigrationPrecopyStaging(target);
    // An extracted workspace can hold read-only directories (a Go module cache).
    await removeTree(target);
  }
  return freed;
}

/** Newest mtime of the generation root and its direct children. */
async function generationLastActivityMs(generationRoot: string): Promise<number | null> {
  try {
    let newest = (await lstat(generationRoot)).mtimeMs;
    for (const name of await readdir(generationRoot)) {
      const info = await lstat(path.join(generationRoot, name)).catch(() => null);
      if (info && info.mtimeMs > newest) newest = info.mtimeMs;
    }
    return newest;
  } catch {
    return null;
  }
}

export interface RaftDiskJanitorBackupRemoval {
  ownerAgentId: string;
  /** The backup directory's own name (its migration id, `preexisting-<id>`, ...); never a path. */
  backupId: string;
  backupKind: "migration" | "preexisting";
  ageDays: number;
  freedBytes: number;
}

/** A removal that failed; the pass went on without it. Only an errno code, never a path or message. */
export interface RaftDiskJanitorFailure {
  kind: "backup" | "backup_owner" | "migration_generation";
  /** For `backup` / `backup_owner`. */
  ownerAgentId?: string;
  /** For `backup`: the backup directory's own name. */
  backupId?: string;
  /** For `migration_generation`: the migration directory's name. */
  migrationId?: string;
  backupKind?: RaftDiskJanitorBackupRemoval["backupKind"];
  ageDays?: number;
  errorCode: string;
}

export interface RaftDiskJanitorResult {
  migrationGenerationsCleaned: number;
  /** Target key files over RAFT_MIGRATION_TRANSPORT_KEY_IDLE_MS old, removed. */
  migrationTransportKeysRemoved: number;
  /** Target pass-1 stagings idle over RAFT_MIGRATION_PRECOPY_STAGING_IDLE_MS, removed. */
  migrationPrecopyStagingsRemoved: number;
  migrationFreedBytes: number;
  backupsRemoved: RaftDiskJanitorBackupRemoval[];
  backupsFreedBytes: number;
  /** Each failed removal once, in the order met; none of them stopped the pass. */
  failures: RaftDiskJanitorFailure[];
  sweepOutcome: RaftDiskMeasureOutcome;
}

/**
 * One bounded janitor pass:
 * - target key files idle over a day are removed, and so are target pass-1
 *   stagings (decrypted files);
 * - idle (>7d) migration transport generations lose their bulk data;
 * - workspace backups get the existing keep-3 / 7-day rule, which until now
 *   only ran when the same agent migrated again.
 * A removal that fails (after removeTree's read-only retry) is recorded in
 * `failures` and the pass continues with the next generation / backup / agent.
 */
/** Directory names under SLOCK_HOME are ids we wrote; bound them anyway before they reach a trace. */
function boundedId(name: string): string {
  return name.length > 120 ? `${name.slice(0, 120)}…` : name;
}

export async function runRaftDiskJanitor(input: {
  slockHome: string;
  now?: Date;
  budget?: RaftDiskWalkBudget;
}): Promise<RaftDiskJanitorResult> {
  const now = input.now ?? currentDate();
  const budget = input.budget ?? createRaftDiskWalkBudget();
  const result: RaftDiskJanitorResult = {
    migrationGenerationsCleaned: 0,
    migrationTransportKeysRemoved: 0,
    migrationPrecopyStagingsRemoved: 0,
    migrationFreedBytes: 0,
    backupsRemoved: [],
    backupsFreedBytes: 0,
    failures: [],
    sweepOutcome: "complete",
  };

  const migrationsRoot = path.join(input.slockHome, RAFT_MIGRATIONS_DIRECTORY);
  const idleBeforeMs = now.getTime() - RAFT_MIGRATION_GENERATION_IDLE_MS;
  const keyIdleBeforeMs = now.getTime() - RAFT_MIGRATION_TRANSPORT_KEY_IDLE_MS;
  const precopyIdleBeforeMs = now.getTime() - RAFT_MIGRATION_PRECOPY_STAGING_IDLE_MS;
  for (const migration of await listDirectories(migrationsRoot)) {
    for (const generation of await listDirectories(path.join(migrationsRoot, migration))) {
      if (budgetExhausted(budget)) break;
      const generationRoot = path.join(migrationsRoot, migration, generation);
      const names = await readdir(generationRoot).catch(() => [] as string[]);
      if (names.includes(MIGRATION_TRANSPORT_KEY_FILE)) {
        const keyPath = path.join(generationRoot, MIGRATION_TRANSPORT_KEY_FILE);
        const keyInfo = await lstat(keyPath).catch(() => null);
        if (keyInfo && keyInfo.mtimeMs < keyIdleBeforeMs) {
          await unlink(keyPath).then(() => {
            result.migrationTransportKeysRemoved += 1;
          }, () => undefined);
        }
      }
      if (names.includes(MIGRATION_PRECOPY_STAGING_DIRECTORY)) {
        const staging = path.join(generationRoot, MIGRATION_PRECOPY_STAGING_DIRECTORY);
        const stagingActivityMs = await generationLastActivityMs(staging);
        if (stagingActivityMs !== null && stagingActivityMs < precopyIdleBeforeMs) {
          try {
            const freed = await measureDirectoryBytes(staging, budget);
            await voidAgentMigrationPrecopyStaging(staging);
            await removeTree(staging);
            result.migrationFreedBytes += freed;
            result.migrationPrecopyStagingsRemoved += 1;
          } catch (error) {
            result.failures.push({ kind: "migration_generation", migrationId: boundedId(migration), errorCode: fsErrorCode(error) });
          }
        }
      }
      if (!names.some((name) => MIGRATION_GENERATION_BULK_ENTRY.test(name))) continue;
      const lastActivityMs = await generationLastActivityMs(generationRoot);
      if (lastActivityMs === null || lastActivityMs >= idleBeforeMs) continue;
      try {
        result.migrationFreedBytes += await removeMigrationGenerationBulk(generationRoot, budget);
        result.migrationGenerationsCleaned += 1;
      } catch (error) {
        result.failures.push({ kind: "migration_generation", migrationId: boundedId(migration), errorCode: fsErrorCode(error) });
      }
    }
  }

  const backupRoot = path.join(input.slockHome, AGENT_MIGRATION_WORKSPACE_BACKUP_DIRECTORY);
  const ownerAgentIds = await listDirectories(backupRoot);
  // A backup that failed in the count / age sweep is not retried (or
  // reported again) by the size sweep of the same pass.
  const failedBackups = new Set<string>();
  const pruneOwner = async (ownerAgentId: string, measureSizes: boolean): Promise<void> => {
    const agentBackupRoot = path.join(backupRoot, ownerAgentId);
    const describe = (entry: AgentMigrationWorkspaceBackupEntry) => ({
      backupId: boundedId(entry.name),
      backupKind: entry.name.startsWith("preexisting-") ? "preexisting" as const : "migration" as const,
      ageDays: Math.floor((now.getTime() - entry.modifiedAtMs) / (24 * 60 * 60 * 1_000)),
    });
    let pendingFreedBytes = 0;
    try {
      await pruneAgentMigrationWorkspaceBackups({
        agentBackupRoot,
        now,
        measureBytes: measureSizes ? (backupPath) => measureDirectoryBytes(backupPath, budget) : undefined,
        skip: (entry) => failedBackups.has(path.join(agentBackupRoot, entry.name)),
        beforeRemove: async (entry, measuredBytes) => {
          pendingFreedBytes = measuredBytes ?? await measureDirectoryBytes(path.join(agentBackupRoot, entry.name), budget);
        },
        afterRemove: (entry) => {
          result.backupsFreedBytes += pendingFreedBytes;
          result.backupsRemoved.push({ ownerAgentId, ...describe(entry), freedBytes: pendingFreedBytes });
        },
        onRemoveFailed: (entry, error) => {
          failedBackups.add(path.join(agentBackupRoot, entry.name));
          result.failures.push({ kind: "backup", ownerAgentId, ...describe(entry), errorCode: fsErrorCode(error) });
        },
      });
    } catch (error) {
      // The agent's backup root itself could not be listed / stat'ed.
      result.failures.push({ kind: "backup_owner", ownerAgentId, errorCode: fsErrorCode(error) });
    }
  };
  // Count and age first for every agent, whatever the walk budget says: the
  // budget only bounds measuring, and an expired backup must go even when
  // measuring an earlier one (a huge tree) used it up; its freed bytes are
  // then a lower bound (sweepOutcome says so). Sizing kept backups can take
  // the whole walk budget, so the size cap only spends what is left.
  for (const ownerAgentId of ownerAgentIds) {
    await pruneOwner(ownerAgentId, false);
  }
  for (const ownerAgentId of ownerAgentIds) {
    if (budgetExhausted(budget)) break;
    await pruneOwner(ownerAgentId, true);
  }
  result.sweepOutcome = budget.outcome;
  return result;
}

/** First pass well after startup, then daily. */
export const RAFT_DISK_JANITOR_INITIAL_DELAY_MS = 10 * 60 * 1_000;
export const RAFT_DISK_JANITOR_INTERVAL_MS = 24 * 60 * 60 * 1_000;

export interface RaftDiskJanitorTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

const defaultTimers: RaftDiskJanitorTimers = {
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** Runs `pass` after the initial delay and then every interval; never overlapping. */
export function scheduleRaftDiskJanitor(input: {
  pass: () => Promise<void>;
  timers?: RaftDiskJanitorTimers;
  initialDelayMs?: number;
  intervalMs?: number;
}): { stop(): void } {
  const timers = input.timers ?? defaultTimers;
  let timer: unknown = null;
  let stopped = false;
  const arm = (delayMs: number) => {
    timer = timers.setTimeout(() => {
      timer = null;
      void input.pass().catch(() => {}).finally(() => {
        if (!stopped) arm(input.intervalMs ?? RAFT_DISK_JANITOR_INTERVAL_MS);
      });
    }, delayMs);
  };
  arm(input.initialDelayMs ?? RAFT_DISK_JANITOR_INITIAL_DELAY_MS);
  return {
    stop() {
      stopped = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
  };
}
