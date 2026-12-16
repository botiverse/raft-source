import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { agentMigrationUserIgnoreAdditionsReceiptSchema } from "./agentMigrationUserIgnore";
import type { RuntimePreflightResult } from "./runtimePreflight";
import { AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ENTRIES, AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ROUNDS } from "./agentMigrationResumable";

export const AGENT_MIGRATION_STATES = [
  "provisioning",
  "prep",
  "ready",
  "in_transit",
  "arriving",
  "starting",
  "cancel_requested_pre_flip",
  "cancel_requested_post_flip",
  "canceled_pre_flip",
  "canceled_post_flip",
  "completed",
  "aborted",
  "failed",
] as const;

// Above every schema that reads it (lazySchema.test.ts builds each schema; a later const is in its TDZ).
export const AGENT_MIGRATION_PRECOPY_ABANDONED_REASONS = [
  "deadline", "upload_failed", "target_failed", "reprovisioned", "source_restart", "fs_unsupported", "error",
] as const;
export type AgentMigrationPrecopyAbandonedReason = (typeof AGENT_MIGRATION_PRECOPY_ABANDONED_REASONS)[number];
/** The transfer summary's `precopy` counts of a move that used pass 1 (PLAN-twopass PR 6): all present or none. */
export const AGENT_MIGRATION_PRECOPY_SUMMARY_COUNT_KEYS = [
  "keptFileCount", "keptBytes", "resentFileCount", "resentBytes", "deletedCount",
] as const;
/** Why a target could not stage pass 1 (POST /resumable/precopy/target-failed): the step that failed. */
export const AGENT_MIGRATION_PRECOPY_TARGET_FAILURE_REASONS = [
  "control_invalid", "download_failed", "decrypt_failed", "extract_failed", "report_failed",
] as const;
export type AgentMigrationPrecopyTargetFailureReason = (typeof AGENT_MIGRATION_PRECOPY_TARGET_FAILURE_REASONS)[number];

/**
 * #proj-raft-computer:#135: why a `completed` Computer move's agent could not
 * answer on the target (`GET /api/agents/:id/migration` `cannotRespond`; null
 * while it can, or nothing said otherwise). Not a state: `state` stays
 * `completed`, so a client that does not know this field shows the move as
 * done, as before.
 */
export const AGENT_MIGRATION_CANNOT_RESPOND_REASONS = ["needs_login", "credential_invalid", "usage_limit", "first_turn_failed", "not_ready"] as const;
export type AgentMigrationCannotRespondReason = (typeof AGENT_MIGRATION_CANNOT_RESPOND_REASONS)[number];

/**
 * #proj-raft-computer:#135 (Warden ec05ad82, Tenny cc4c7624): whether the
 * target was signed out, its sign-in rejected or its usage limit reached is
 * the target Computer's runtime account state, which only a person who may
 * see that Computer's runtime accounts sees (docs/contracts/runtime-auth.md
 * §3: its attacher, or `editMachines`). Anyone else who may move the agent is
 * told one `not_ready` instead, with no limit end: the refusal and "Move
 * anyway" work the same, and they ask the Computer's owner.
 */
export type AgentMigrationPreflightShown = RuntimePreflightResult | { kind: "not_ready" };

export function agentMigrationPreflightShown(result: RuntimePreflightResult, seesTargetAccounts: boolean): AgentMigrationPreflightShown {
  if (seesTargetAccounts) return result;
  return result.kind === "needs_login" || result.kind === "credential_invalid" || result.kind === "usage_limit" ? { kind: "not_ready" } : result;
}

/** A stored "can't respond" reason as a person is told it (first_turn_failed says nothing about the target's accounts). */
export function agentMigrationCannotRespondShown(reason: AgentMigrationCannotRespondReason, seesTargetAccounts: boolean): AgentMigrationCannotRespondReason {
  if (seesTargetAccounts) return reason;
  return reason === "needs_login" || reason === "credential_invalid" || reason === "usage_limit" ? "not_ready" : reason;
}

export const agentMigrationSupportRefSchema = lazySchema("agentMigrationSupportRefSchema", () => z.string().regex(/^mig_[A-Za-z0-9_-]{22}$/));

export const MAX_AGENT_MIGRATION_TRANSPORT_BYTES = 10 * 1024 * 1024 * 1024;
export const MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT = 1_000_000;
export const MAX_AGENT_MIGRATION_TRANSFER_BYTES = MAX_AGENT_MIGRATION_TRANSPORT_BYTES;
export const MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT = 1_000_000;
/** How many unreadable paths a transfer summary names (`skippedUnreadable.paths`); the count covers the rest. */
export const MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS = 20;
/** Most paths a transfer summary names as the largest it moved (`includedLargest`). */
export const MAX_AGENT_MIGRATION_INCLUDED_LARGEST = 10;
/**
 * Phase 0 measurement (#wg-agent-migration:#32 §00.6 (3) step 1): bounds of
 * the summary's `changeMeasure`, `classBytes` and `hashMeasure`. A count of
 * files is at most this (both listings of a workspace near the entry limit,
 * and regenerable directories, may hold more than a move carries).
 */
export const MAX_AGENT_MIGRATION_MEASURE_FILE_COUNT = 10_000_000;
/** Longest duration a Phase 0 measure reports (a migration lasts hours at most). */
export const MAX_AGENT_MIGRATION_MEASURE_MS = 7 * 24 * 60 * 60 * 1000;
/** The ctime look-back windows of `changeMeasure.lookback`, in minutes, in this order. */
export const AGENT_MIGRATION_CHANGE_LOOKBACK_MINUTES = [5, 10, 20, 30, 60] as const;
/** How many ignore-file lines a transfer summary names (`ignoreLinesNotApplied.lines`); the count covers the rest. */
export const MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_LISTED = 10;
/** Most ignore-file lines a transfer summary counts as not applied (`ignoreLinesNotApplied.count`). */
export const MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_COUNT = 1_000_000;
/** An ignore-file line named in `ignoreLinesNotApplied` is cut to this many characters. */
export const MAX_AGENT_MIGRATION_IGNORE_LINE_CHARS = 512;
/**
 * Why an ignore-file line is not applied: `pattern` a pattern the reader does
 * not support (`!`, a backslash, `**` in the middle, an unterminated or
 * nested `[...]` class; on Computers before `[...]` classes were read, any
 * class, and any pattern in `.raftmigrateignore`), `unsafe` a path outside the
 * workspace, `too_broad` a pattern of nothing but wildcards, classes and dots
 * (`*`, `**\/*`, `*\/*`, `*.*`, `[a-z]*`), `always_moved` a line
 * that can only name what always moves (MEMORY.md, notes/, the ignore files,
 * .raft/activity), `limit` past the number of pattern lines read per file.
 */
export const AGENT_MIGRATION_IGNORE_LINE_NOT_APPLIED_REASONS = ["pattern", "unsafe", "too_broad", "always_moved", "limit"] as const;
export type AgentMigrationIgnoreLineNotAppliedReason = (typeof AGENT_MIGRATION_IGNORE_LINE_NOT_APPLIED_REASONS)[number];
export const AGENT_MIGRATION_IGNORE_LINE_SOURCES = ["userFile", "agentFile", "legacyFile"] as const;
export type AgentMigrationIgnoreLineSource = (typeof AGENT_MIGRATION_IGNORE_LINE_SOURCES)[number];

const boundedTransferCountSchema = lazySchema("boundedTransferCountSchema", () => z.number().int().nonnegative().max(MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT));
const boundedExcludedCountSchema = lazySchema("boundedExcludedCountSchema", () => z.number().int().nonnegative().max(MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT));

const measureCountSchema = lazySchema("agentMigrationMeasureCountSchema", () => z.number().int().nonnegative().max(MAX_AGENT_MIGRATION_MEASURE_FILE_COUNT));
const measureBytesSchema = lazySchema("agentMigrationMeasureBytesSchema", () => z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));
const measureMsSchema = lazySchema("agentMigrationMeasureMsSchema", () => z.number().int().nonnegative().max(MAX_AGENT_MIGRATION_MEASURE_MS));
const measureMovedClassSchema = lazySchema("agentMigrationMeasureMovedClassSchema", () => z.object({
  fileCount: boundedTransferCountSchema,
  bytes: z.number().int().nonnegative().max(MAX_AGENT_MIGRATION_TRANSFER_BYTES),
}).strict());
const measureClassSchema = lazySchema("agentMigrationMeasureClassSchema", () => z.object({
  fileCount: measureCountSchema,
  bytes: measureBytesSchema,
  partial: z.literal(true).optional(),
}).strict());

const agentMigrationIgnoredSourceTotalsSchema = lazySchema("agentMigrationIgnoredSourceTotalsSchema", () => z.object({
  count: boundedExcludedCountSchema,
  fileCount: boundedExcludedCountSchema,
  bytes: z.number().int().nonnegative(),
}).strict());

/**
 * Where the `excludedIgnored` paths were listed. Each ignored path is counted
 * once, in the first source that matched in the order userFile
 * (`.raftbackupignore.user`) > agentFile (`.raftbackupignore`) > legacyFile
 * (`.raftmigrateignore`); it is additionally counted in `wildcard` when that
 * match came through a pattern line (`**`-prefixed, or with `*`, `?` or `[...]`). Only a Computer that saw the
 * Server advertise SERVER_CAPABILITY_MIGRATION_BACKUP_IGNORE_SOURCES_V1 sends it.
 */
export const agentMigrationIgnoredBySourceSchema = lazySchema("agentMigrationIgnoredBySourceSchema", () => z.object({
  agentFile: agentMigrationIgnoredSourceTotalsSchema,
  legacyFile: agentMigrationIgnoredSourceTotalsSchema,
  userFile: agentMigrationIgnoredSourceTotalsSchema,
  wildcard: agentMigrationIgnoredSourceTotalsSchema,
}).strict());

const IGNORED_SOURCE_TOTAL_KEYS = ["count", "fileCount", "bytes"] as const;

/**
 * The symlinks a Windows target left out (`transferSummary.skippedLinks`, and
 * the `/arrived` body's `skippedLinks`): how many, and the first few
 * workspace-relative paths.
 */
export const agentMigrationSkippedLinksSchema = lazySchema("agentMigrationSkippedLinksSchema", () => z.object({
  count: z.number().int().min(1).max(MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT),
  paths: z.array(z.string().min(1).max(4096)).min(1).max(MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS),
}).strict().refine((links) => links.paths.length <= links.count, {
  message: "skippedLinks.paths must not exceed skippedLinks.count",
  path: ["paths"],
}));

export const agentMigrationTransferSummarySchema = lazySchema("agentMigrationTransferSummarySchema", () => z.object({
  includedFileCount: boundedTransferCountSchema,
  includedBytes: z.number().int().nonnegative().max(MAX_AGENT_MIGRATION_TRANSFER_BYTES),
  excludedRegenerableCount: boundedExcludedCountSchema,
  excludedRegenerableByCategory: z.object({
    thirdPartyDependencies: boundedExcludedCountSchema,
    caches: boundedExcludedCountSchema,
    buildArtifacts: boundedExcludedCountSchema,
    otherRegenerable: boundedExcludedCountSchema,
  }).strict(),
  keyWorkspaceEntries: z.object({
    memoryMdPresent: z.boolean(),
    notesPresent: z.boolean(),
  }).strict(),
  // Paths listed in `.raftmigrateignore` / `.raftbackupignore` /
  // `.raftbackupignore.user` (absent when none were).
  excludedIgnored: z.object({
    count: boundedExcludedCountSchema,
    fileCount: boundedExcludedCountSchema,
    bytes: z.number().int().nonnegative(),
    largest: z.array(z.object({
      path: z.string().min(1).max(4096),
      bytes: z.number().int().nonnegative(),
    }).strict()).max(5),
  }).strict().optional(),
  excludedIgnoredBySource: agentMigrationIgnoredBySourceSchema.optional(),
  // The source stopped sizing the ignored paths before it was done (out of
  // time or at the count bound): `excludedIgnored` (and its by-source split)
  // is then a lower bound. Only a Computer that saw the Server advertise
  // SERVER_CAPABILITY_MIGRATION_IGNORED_PARTIAL_V1, for a target that
  // advertises AGENT_MIGRATION_TARGET_IGNORED_PARTIAL_CAPABILITY, sends it.
  excludedIgnoredPartial: z.literal(true).optional(),
  // Workspace files and directories the source had no permission to read
  // (EACCES/EPERM), so they were left behind; `paths` names the first few
  // (a directory ends in `/`). `MEMORY.md` and `notes/` are never skipped: an
  // unreadable one fails the move. Only a Computer that saw the Server
  // advertise SERVER_CAPABILITY_MIGRATION_SKIPPED_UNREADABLE_V1, for a target
  // that advertises AGENT_MIGRATION_TARGET_SKIPPED_UNREADABLE_CAPABILITY,
  // sends it.
  skippedUnreadable: z.object({
    count: z.number().int().min(1).max(MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT),
    paths: z.array(z.string().min(1).max(4096)).min(1).max(MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS),
  }).strict().optional(),
  // Symlinks a Windows target could not create (EPERM: Developer Mode off and
  // Raft Computer not run as administrator), so they were left out of the
  // moved workspace; `paths` names the first few (workspace-relative, in
  // order), capped like `skippedUnreadable`. Never in a control manifest: the
  // target reports it on `/arrived` (agentMigrationSkippedLinksSchema), only
  // when the Server advertises SERVER_CAPABILITY_MIGRATION_SKIPPED_LINKS_V1,
  // and the Server adds it to the stored summary.
  skippedLinks: agentMigrationSkippedLinksSchema.optional(),
  // Lines of the ignore files that were not applied (blank lines and comments
  // aside), so a path they meant to leave out moved anyway; `lines` names the
  // first few, in file order (userFile, agentFile, legacyFile). Only a
  // Computer that saw the Server advertise
  // SERVER_CAPABILITY_MIGRATION_IGNORE_LINES_NOT_APPLIED_V1, for a target that
  // advertises AGENT_MIGRATION_TARGET_IGNORE_LINES_NOT_APPLIED_CAPABILITY,
  // sends it.
  ignoreLinesNotApplied: z.object({
    count: z.number().int().min(1).max(MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_COUNT),
    lines: z.array(z.object({
      source: z.enum(AGENT_MIGRATION_IGNORE_LINE_SOURCES),
      line: z.string().min(1).max(MAX_AGENT_MIGRATION_IGNORE_LINE_CHARS),
      reason: z.enum(AGENT_MIGRATION_IGNORE_LINE_NOT_APPLIED_REASONS),
    }).strict()).min(1).max(MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_LISTED),
  }).strict().optional(),
  // The largest paths that moved, so the agent sees what it carries: the
  // largest top-level paths, then the largest paths one level inside the
  // largest top-level directory (`work/x/`), by uncompressed bytes. A
  // directory ends in `/`; a name that looks like a secret reads `other/`.
  // Only a Computer that saw the Server advertise
  // SERVER_CAPABILITY_MIGRATION_INCLUDED_LARGEST_V1, for a target that
  // advertises AGENT_MIGRATION_TARGET_INCLUDED_LARGEST_CAPABILITY, sends it.
  includedLargest: z.array(z.object({
    path: z.string().min(1).max(4096),
    bytes: z.number().int().nonnegative().max(MAX_AGENT_MIGRATION_TRANSFER_BYTES),
    fileCount: boundedTransferCountSchema,
  }).strict()).min(1).max(MAX_AGENT_MIGRATION_INCLUDED_LARGEST).optional(),
  // Phase 0 measurement only (#wg-agent-migration:#32 §00.6 (3) step 1): what
  // moves, when the agent stops and what the target receives are unchanged.
  // Only a Computer that saw the Server advertise
  // SERVER_CAPABILITY_MIGRATION_PHASE0_MEASURE_V1, for a target that
  // advertises AGENT_MIGRATION_TARGET_PHASE0_MEASURE_CAPABILITY, sends them.
  //
  // `changeMeasure`: how much the workspace changed between the listing of the
  // size check before the agent stopped and the packing listing after it
  // (path, type, size, mtime, ctime, inode compared). `windowMs` is the time
  // between the end of the first listing and the start of packing.
  // `renamedLikely*` are new paths whose inode was a deleted path's (counted
  // in new and deleted too). `changedLargest` folds changed and new bytes like
  // `includedLargest`. `lookback` counts the moved entries whose ctime is within
  // each window before packing started. `finishMs`: how long the compare took
  // to finish once packing ended (the rest of the first listing read for
  // deletions, the renames matched); that step is inside the downtime.
  changeMeasure: z.object({
    windowMs: measureMsSchema,
    finishMs: measureMsSchema.optional(),
    changedFileCount: measureCountSchema,
    changedBytes: measureBytesSchema,
    newFileCount: measureCountSchema,
    newBytes: measureBytesSchema,
    deletedFileCount: measureCountSchema,
    renamedLikelyFileCount: measureCountSchema,
    renamedLikelyBytes: measureBytesSchema,
    changedLargest: z.array(z.object({
      path: z.string().min(1).max(4096),
      bytes: measureBytesSchema,
      fileCount: measureCountSchema,
    }).strict()).max(MAX_AGENT_MIGRATION_INCLUDED_LARGEST),
    lookback: z.array(z.object({
      minutes: z.literal(AGENT_MIGRATION_CHANGE_LOOKBACK_MINUTES),
      fileCount: measureCountSchema,
      bytes: measureBytesSchema,
    }).strict()).length(AGENT_MIGRATION_CHANGE_LOOKBACK_MINUTES.length),
  }).strict().optional(),
  // Bytes and files per class (§00.2): `regenerable` and `ignored` were left
  // behind (`partial`: sizing stopped before it was done, so a lower bound);
  // `gitMetadata` (inside any `.git` directory, or a worktree's `.git` file)
  // and `unique` (everything else) moved and add up to the included totals.
  classBytes: z.object({
    regenerable: measureClassSchema,
    ignored: measureClassSchema,
    gitMetadata: measureMovedClassSchema,
    unique: measureMovedClassSchema,
  }).strict().optional(),
  // sha256 of every moved regular file's bytes, taken inline while packing
  // read them (no second read): how many bytes and files, and the time spent
  // in hashing (ms, summed over files).
  hashMeasure: z.object({
    bytes: measureBytesSchema,
    fileCount: measureCountSchema,
    ms: measureMsSchema,
  }).strict().optional(),
  // Two-pass move (#wg-agent-migration:#32 §C9): whether this move's bundle
  // builds on a pass 1 (`used`), or the source gave pass 1 up and moved the
  // workspace in one pass (`used: false` and why). Only a source whose lease
  // carried `precopy` (so its target advertises
  // AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY), seeing the Server advertise
  // SERVER_CAPABILITY_MIGRATION_PRECOPY_V1, sends it.
  //
  // With `used: true`, what pass 2 came to (PLAN-twopass PR 6; all five or
  // none, and never with `used: false`): `keptFileCount` / `keptBytes` are
  // the files and symlinks the target already had from pass 1 and kept
  // unchanged (copied ahead while the agent ran); `resentFileCount` /
  // `resentBytes` are the ones sent again after the stop (changed or new);
  // `deletedCount` the pass-1 paths the target removed. Kept plus resent is
  // the workspace that moved; `includedFileCount` / `includedBytes` stay the
  // bundle's own entries (pass 2 only), which the Server checks against the
  // control's archive. A target that advertises
  // AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY has these keys in its strict
  // schema from the first released Computer that advertises it.
  precopy: z.object({
    used: z.boolean(),
    abandonedReason: z.enum(AGENT_MIGRATION_PRECOPY_ABANDONED_REASONS).optional(),
    keptFileCount: measureCountSchema.optional(),
    keptBytes: measureBytesSchema.optional(),
    resentFileCount: measureCountSchema.optional(),
    resentBytes: measureBytesSchema.optional(),
    deletedCount: measureCountSchema.optional(),
  }).strict().refine((precopy) => precopy.used === (precopy.abandonedReason === undefined), {
    message: "abandonedReason is required when pass 1 was given up, and only then",
  }).refine((precopy) => {
    const counts = AGENT_MIGRATION_PRECOPY_SUMMARY_COUNT_KEYS.filter((key) => precopy[key] !== undefined).length;
    return counts === 0 || (precopy.used && counts === AGENT_MIGRATION_PRECOPY_SUMMARY_COUNT_KEYS.length);
  }, {
    message: "pass 2's counts come all together, and only when pass 1 was used",
  }).optional(),
}).strict().superRefine((summary, ctx) => {
  const categorized = Object.values(summary.excludedRegenerableByCategory)
    .reduce((total, count) => total + count, 0);
  if (categorized !== summary.excludedRegenerableCount) {
    ctx.addIssue({
      code: "custom",
      path: ["excludedRegenerableByCategory"],
      message: "excluded regenerable category counts must sum to excludedRegenerableCount",
    });
  }
  if (summary.skippedUnreadable && summary.skippedUnreadable.paths.length > summary.skippedUnreadable.count) {
    ctx.addIssue({
      code: "custom",
      path: ["skippedUnreadable", "paths"],
      message: "skippedUnreadable.paths must not exceed skippedUnreadable.count",
    });
  }
  if (summary.ignoreLinesNotApplied && summary.ignoreLinesNotApplied.lines.length > summary.ignoreLinesNotApplied.count) {
    ctx.addIssue({
      code: "custom",
      path: ["ignoreLinesNotApplied", "lines"],
      message: "ignoreLinesNotApplied.lines must not exceed ignoreLinesNotApplied.count",
    });
  }
  if (summary.excludedIgnoredPartial && !summary.excludedIgnored) {
    ctx.addIssue({
      code: "custom",
      path: ["excludedIgnoredPartial"],
      message: "excludedIgnoredPartial requires excludedIgnored",
    });
  }
  const lookback = summary.changeMeasure?.lookback;
  if (lookback && lookback.some((window, index) => window.minutes !== AGENT_MIGRATION_CHANGE_LOOKBACK_MINUTES[index])) {
    ctx.addIssue({
      code: "custom",
      path: ["changeMeasure", "lookback"],
      message: "changeMeasure.lookback must list each window once, in order",
    });
  }
  const classBytes = summary.classBytes;
  if (
    classBytes
    && (classBytes.gitMetadata.bytes + classBytes.unique.bytes !== summary.includedBytes
      || classBytes.gitMetadata.fileCount + classBytes.unique.fileCount !== summary.includedFileCount)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["classBytes"],
      message: "classBytes.gitMetadata and classBytes.unique must add up to the included totals",
    });
  }
  const bySource = summary.excludedIgnoredBySource;
  if (bySource) {
    const ignored = summary.excludedIgnored;
    if (!ignored) {
      ctx.addIssue({
        code: "custom",
        path: ["excludedIgnoredBySource"],
        message: "excludedIgnoredBySource requires excludedIgnored",
      });
      return;
    }
    for (const key of IGNORED_SOURCE_TOTAL_KEYS) {
      // Sources partition the ignored paths, so they never exceed the total.
      const sourced = bySource.userFile[key] + bySource.agentFile[key] + bySource.legacyFile[key];
      if (sourced > ignored[key]) {
        ctx.addIssue({
          code: "custom",
          path: ["excludedIgnoredBySource", key],
          message: `ignore-file ${key} must not exceed excludedIgnored.${key}`,
        });
      }
      // Wildcard is a subset of those same paths, not a further source.
      if (bySource.wildcard[key] > sourced) {
        ctx.addIssue({
          code: "custom",
          path: ["excludedIgnoredBySource", "wildcard", key],
          message: `wildcard ${key} must not exceed the ignore-file ${key} total`,
        });
      }
    }
  }
}));

/**
 * The workspace a move put on the target. For a two-pass move with pass 2's
 * counts (PLAN-twopass PR 6) that is what the target kept from pass 1 plus
 * what was sent again: `includedFileCount` / `includedBytes` are only pass
 * 2's bundle there. Every reader that means "how big is this workspace"
 * (receipt, near-limit check, readiness, migration log, retry comparison)
 * goes through this.
 */
export function agentMigrationMovedTotals(
  summary: Pick<AgentMigrationTransferSummary, "includedFileCount" | "includedBytes" | "precopy">,
): { fileCount: number; bytes: number } {
  const precopy = summary.precopy;
  if (precopy?.used && precopy.keptFileCount !== undefined && precopy.resentFileCount !== undefined
    && precopy.keptBytes !== undefined && precopy.resentBytes !== undefined) {
    return { fileCount: precopy.keptFileCount + precopy.resentFileCount, bytes: precopy.keptBytes + precopy.resentBytes };
  }
  return { fileCount: summary.includedFileCount, bytes: summary.includedBytes };
}

export type AgentMigrationTransferSummary = z.infer<typeof agentMigrationTransferSummarySchema>;

export const AGENT_MIGRATION_SOURCE_BUILD_PHASES = ["scanning", "packing", "hashing"] as const;

/** Bundle-build progress a source daemon reports between quiesce and control registration. */
export const agentMigrationSourceBuildProgressReportSchema = lazySchema("agentMigrationSourceBuildProgressReportSchema", () => z.object({
  migrationGeneration: z.string().min(1).max(512),
  phase: z.enum(AGENT_MIGRATION_SOURCE_BUILD_PHASES),
  files: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  /**
   * What the source did with the lease's `userIgnoreAdditions`, on its first
   * report after writing them. Sent only to a Server that advertises
   * SERVER_CAPABILITY_MIGRATION_USER_IGNORE_RECEIPT_V1: this schema is strict,
   * so an older Server rejects the field.
   */
  userIgnoreAdditions: agentMigrationUserIgnoreAdditionsReceiptSchema.optional(),
}).strict());

export type AgentMigrationSourceBuildProgress = {
  phase: (typeof AGENT_MIGRATION_SOURCE_BUILD_PHASES)[number];
  files: number;
  bytes: number;
  reportedAt: string;
};

/** What a draining source waits for before it stops the agent. A value outside this set is stored as `other`. */
export const AGENT_MIGRATION_SOURCE_DRAIN_WAITING_FOR = ["turn", "background_tasks", "queued_input", "other"] as const;
export type AgentMigrationSourceDrainWaitingFor = (typeof AGENT_MIGRATION_SOURCE_DRAIN_WAITING_FOR)[number];

/** Folds a reported `waitingFor` into the fixed set: missing stays missing, anything unknown is `other`. */
export function normalizeAgentMigrationSourceDrainWaitingFor(value: unknown): AgentMigrationSourceDrainWaitingFor | null {
  if (value === undefined || value === null) return null;
  return (AGENT_MIGRATION_SOURCE_DRAIN_WAITING_FOR as readonly unknown[]).includes(value)
    ? value as AgentMigrationSourceDrainWaitingFor
    : "other";
}

/**
 * The source's report while it waits (before quiesce, up to the lease's
 * `sourceDrainUntil`) for the agent to finish its current work. Sent to the
 * same source-progress endpoint, only to a Server that advertises
 * SERVER_CAPABILITY_MIGRATION_SOURCE_DRAIN_PROGRESS_V1 (an older Server's
 * strict build-progress schema rejects it). `drainUntil` is the source's own
 * estimate; the Server clamps it to [now, the lease's sourceDrainUntil] and
 * reads an unparseable one as that cap. `waitingFor` is bounded but not
 * enumerated on the wire: the Server folds it into
 * AGENT_MIGRATION_SOURCE_DRAIN_WAITING_FOR.
 */
export const agentMigrationSourceDrainProgressReportSchema = lazySchema("agentMigrationSourceDrainProgressReportSchema", () => z.object({
  migrationGeneration: z.string().min(1).max(512),
  phase: z.literal("draining"),
  drainUntil: z.string().max(64),
  waitingFor: z.string().max(64).optional(),
}).strict());

/**
 * Body of POST /resumable/precopy/begin and /resumable/precopy/end (source
 * only, #wg-agent-migration:#32 §C2): the source starts pass 1 (begin), and
 * is done with it (end) before it drains and stops the agent. `outcome` on
 * end: `staged` (the target has pass 1) or `abandoned` (the move goes single
 * pass; `abandonedReason` says why). Sent only for a migration whose lease
 * carries `precopy`.
 */
export const agentMigrationPrecopyBeginSchema = lazySchema("agentMigrationPrecopyBeginSchema", () => z.object({
  migrationGeneration: z.string().min(1).max(512),
}).strict());

export const agentMigrationPrecopyEndSchema = lazySchema("agentMigrationPrecopyEndSchema", () => z.object({
  migrationGeneration: z.string().min(1).max(512),
  outcome: z.enum(["staged", "abandoned"]),
  abandonedReason: z.enum(AGENT_MIGRATION_PRECOPY_ABANDONED_REASONS).optional(),
}).strict().refine((body) => (body.outcome === "abandoned") === (body.abandonedReason !== undefined), {
  message: "abandonedReason is required for an abandoned pass 1 and only then",
}));

export type AgentMigrationPrecopyEnd = z.infer<typeof agentMigrationPrecopyEndSchema>;

/**
 * Body of POST /resumable/precopy/target-staged (target only): the target
 * downloaded pass 1 and extracted it into its precopy staging; names the
 * pass-1 control it staged (the sha256 /precopy/control returned).
 */
export const agentMigrationPrecopyTargetStagedSchema = lazySchema("agentMigrationPrecopyTargetStagedSchema", () => z.object({
  migrationGeneration: z.string().min(1).max(512),
  controlSha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict());

/**
 * Body of POST /resumable/precopy/target-failed (target only): the target
 * could not stage pass 1 (`reason`: the step that failed). The Server ends
 * pass 1 as /precopy/end abandoned would (trace reason `target_failed`), so
 * the source, polling for target-staged, moves the workspace in one pass now
 * instead of at its wait's end. A target that staged it already is not undone.
 */
export const agentMigrationPrecopyTargetFailedSchema = lazySchema("agentMigrationPrecopyTargetFailedSchema", () => z.object({
  migrationGeneration: z.string().min(1).max(512),
  reason: z.enum(AGENT_MIGRATION_PRECOPY_TARGET_FAILURE_REASONS),
}).strict());

/**
 * Body of POST /resumable/precopy/retransmit-request (target only,
 * PLAN-twopass PR 5): the final-manifest entries (by index) the target's
 * merged staging does not match, for round `round`.
 */
export const agentMigrationPrecopyRetransmitRequestSchema = lazySchema("agentMigrationPrecopyRetransmitRequestSchema", () => z.object({
  migrationGeneration: z.string().min(1).max(512),
  round: z.number().int().min(1).max(AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ROUNDS),
  finalManifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  entries: z.array(z.number().int().min(0).max(2 ** 31 - 1)).min(1).max(AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ENTRIES),
}).strict().refine((body) => body.entries.every((entry, index) => index === 0 || entry > body.entries[index - 1]!), {
  message: "entries must be strictly increasing",
}));

export type AgentMigrationPrecopyRetransmitRequest = z.infer<typeof agentMigrationPrecopyRetransmitRequestSchema>;

/** What the Server stores for a draining source (`agent_migrations.source_build_progress`, until quiesce or the first build report). */
export type AgentMigrationSourceDrainRecord = {
  phase: "draining";
  drainUntil: string;
  waitingFor: AgentMigrationSourceDrainWaitingFor | null;
  reportedAt: string;
};

/** Owner status (`GET /agents/:id/migration`) `sourceDrain`: the source waits until `until` for the agent; null otherwise. */
export type AgentMigrationSourceDrain = {
  until: string;
  waitingFor: AgentMigrationSourceDrainWaitingFor | null;
  reportedAt: string;
};

/** Bytes and chunks of the bundle the target Computer has downloaded; owner status only, not the realtime payload. */
export type AgentMigrationTransferProgress = {
  receivedBytes: number;
  totalBytes: number;
  receivedChunks: number;
  totalChunks: number;
};

/** Where a migration moves the agent: another Computer, or Raft hosted (antiproton). */
export const AGENT_MIGRATION_TARGET_KINDS = ["computer", "hosted"] as const;
export type AgentMigrationTargetKind = (typeof AGENT_MIGRATION_TARGET_KINDS)[number];

/** The workspace-size codes a migration source reports when the workspace is too big to move. */
export const AGENT_MIGRATION_WORKSPACE_SIZE_ERROR_CODES = [
  "MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED",
  "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE",
] as const;
export type AgentMigrationWorkspaceSizeErrorCode = (typeof AGENT_MIGRATION_WORKSPACE_SIZE_ERROR_CODES)[number];

/** The size code a failed migration's `transport_error_code` / `transport_error_message` carries, if any. */
export function agentMigrationWorkspaceSizeErrorCode(failure: {
  transportErrorCode: string | null;
  transportErrorMessage: string | null;
}): AgentMigrationWorkspaceSizeErrorCode | null {
  for (const code of AGENT_MIGRATION_WORKSPACE_SIZE_ERROR_CODES) {
    if (failure.transportErrorMessage?.startsWith(code) || failure.transportErrorCode?.startsWith(code)) return code;
  }
  return null;
}

/**
 * How close the agent's workspace is to the limits of a migration to another
 * Computer, sent in `AgentConfig.migrationReadiness` so the daemon can remind
 * the agent to keep `.raftbackupignore` current before a move fails for size.
 */
export type AgentMigrationReadiness = {
  /** The limits a migration from a Computer faces today. */
  limits: { maxBytes: number; maxEntries: number };
  /**
   * The latest measurement of the workspace. `packed`: the files and
   * (uncompressed) bytes the last successful move carried, `at` its arrival on
   * the target (written once, before the agent starts there). `failed`: what the
   * last size failure measured, newer than any successful move; the value the
   * failure did not measure is carried over from the older `packed` one (0 if
   * none), and `bytes` from a too-large failure is a lower bound.
   */
  lastMeasured?: { files: number; bytes: number; at: string; source: "packed" | "failed" };
  /**
   * The last size failure newer than any successful move. `migrationId` (the
   * migration's id) identifies it; `at` is when it failed, written once, so
   * both stay the same on every later start. `topPaths` (at most 3) are
   * top-level paths with their entry counts or bytes.
   */
  lastSizeFailure?: {
    migrationId: string;
    at: string;
    code: AgentMigrationWorkspaceSizeErrorCode;
    topPaths: Array<{ path: string; value: number }>;
  };
};

/** antiproton `GET /provision/import-limits`, fixed on the migration at preflight. */
export type AgentMigrationHostedImportLimits = {
  maxTotalBytes: number;
  maxFiles: number;
  maxFileBytes: number;
};

export const AGENT_MIGRATION_HOSTED_SKIP_REASONS = [
  "symlink",
  "git",
  "raft_state",
  "path_rule",
  "reserved",
  "file_too_large",
  "not_text",
  "over_budget",
  "provider_rejected",
] as const;
export type AgentMigrationHostedSkipReason = (typeof AGENT_MIGRATION_HOSTED_SKIP_REASONS)[number];

/** What a hosted import brings over and what it leaves behind, shown before the switch and in the receipt. */
export type AgentMigrationHostedImportSummary = {
  importedFileCount: number;
  importedBytes: number;
  skipped: Array<{
    reason: AgentMigrationHostedSkipReason;
    count: number;
    bytes: number;
    /** The largest skipped paths for this reason, bounded. */
    largestPaths: string[];
  }>;
};

export const agentMigrationUpdatedPayloadSchema = lazySchema("agentMigrationUpdatedPayloadSchema", () => z.object({
  agentId: z.string().uuid(),
  migrationRef: agentMigrationSupportRefSchema,
  state: z.enum(AGENT_MIGRATION_STATES),
  revision: z.number().int().positive(),
  authority: z.enum(["source", "target"]),
  disposition: z.enum(["pre_flip_source_authoritative", "post_flip_target_authoritative"]).nullable(),
  needsAttention: z.boolean(),
  dispatchAttempts: z.number().int().nonnegative(),
  attentionDeadlineAt: z.string().datetime().nullable(),
  sourceAcknowledgedAt: z.string().datetime().nullable(),
  targetAcknowledgedAt: z.string().datetime().nullable(),
  targetOutcome: z.enum(["cleaned", "stopped"]).nullable(),
  canceledAt: z.string().datetime().nullable(),
  updatedAt: z.string().datetime(),
}).strict());

export type AgentMigrationUpdatedPayload = z.infer<typeof agentMigrationUpdatedPayloadSchema>;
