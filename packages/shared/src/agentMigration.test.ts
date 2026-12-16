import assert from "node:assert/strict";
import {
  MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
  MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS,
  MAX_AGENT_MIGRATION_IGNORE_LINE_CHARS,
  MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_LISTED,
  MAX_AGENT_MIGRATION_INCLUDED_LARGEST,
  MAX_AGENT_MIGRATION_MEASURE_FILE_COUNT,
  MAX_AGENT_MIGRATION_MEASURE_MS,
  MAX_AGENT_MIGRATION_TRANSPORT_BYTES,
  MAX_AGENT_MIGRATION_TRANSFER_BYTES,
  MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT,
  agentMigrationTransferSummarySchema,
  agentMigrationSkippedLinksSchema,
  agentMigrationMovedTotals,
} from "./agentMigration";

const VALID_SUMMARY = {
  includedFileCount: 2,
  includedBytes: 128,
  excludedRegenerableCount: 4,
  excludedRegenerableByCategory: {
    thirdPartyDependencies: 1,
    caches: 1,
    buildArtifacts: 1,
    otherRegenerable: 1,
  },
  keyWorkspaceEntries: {
    memoryMdPresent: true,
    notesPresent: false,
  },
} as const;

test("migration transfer summary accepts bounded pathless counts", () => {
  assert.equal(MAX_AGENT_MIGRATION_TRANSPORT_BYTES, 10 * 1024 * 1024 * 1024);
  assert.equal(MAX_AGENT_MIGRATION_TRANSFER_BYTES, MAX_AGENT_MIGRATION_TRANSPORT_BYTES);
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(VALID_SUMMARY), VALID_SUMMARY);
  assert.equal(agentMigrationTransferSummarySchema.parse({
    ...VALID_SUMMARY,
    includedFileCount: MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT,
    includedBytes: MAX_AGENT_MIGRATION_TRANSFER_BYTES,
    excludedRegenerableCount: MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
    excludedRegenerableByCategory: {
      thirdPartyDependencies: MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
      caches: 0,
      buildArtifacts: 0,
      otherRegenerable: 0,
    },
  }).includedBytes, MAX_AGENT_MIGRATION_TRANSFER_BYTES);
});

test("migration transfer summary rejects paths, hints, secrets, invalid sums, and out-of-range values", () => {
  for (const candidate of [
    { ...VALID_SUMMARY, sourcePath: "/Users/alice/.slock/agents/secret" },
    { ...VALID_SUMMARY, hints: ["workspace/private"] },
    { ...VALID_SUMMARY, apiKey: "sk_agent_secret" },
    { ...VALID_SUMMARY, includedFileCount: -1 },
    { ...VALID_SUMMARY, includedFileCount: MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT + 1 },
    { ...VALID_SUMMARY, includedBytes: MAX_AGENT_MIGRATION_TRANSFER_BYTES + 1 },
    { ...VALID_SUMMARY, excludedRegenerableCount: 3 },
    {
      ...VALID_SUMMARY,
      excludedRegenerableByCategory: {
        ...VALID_SUMMARY.excludedRegenerableByCategory,
        path: "node_modules",
      },
    },
  ]) {
    assert.equal(agentMigrationTransferSummarySchema.safeParse(candidate).success, false);
  }
});

const IGNORED = {
  count: 5,
  fileCount: 40,
  bytes: 9_000,
  largest: [{ path: "datasets", bytes: 8_000 }],
};
const BY_SOURCE = {
  userFile: { count: 1, fileCount: 10, bytes: 1_000 },
  agentFile: { count: 3, fileCount: 25, bytes: 7_500 },
  legacyFile: { count: 1, fileCount: 5, bytes: 500 },
  wildcard: { count: 2, fileCount: 12, bytes: 300 },
};

test("migration transfer summary: excludedIgnoredBySource stays optional for older Computers", () => {
  const legacy = { ...VALID_SUMMARY, excludedIgnored: IGNORED };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(legacy), legacy);
  const withSources = { ...legacy, excludedIgnoredBySource: BY_SOURCE };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(withSources), withSources);
  const zero = { count: 0, fileCount: 0, bytes: 0 };
  assert.equal(agentMigrationTransferSummarySchema.safeParse({
    ...VALID_SUMMARY,
    excludedIgnored: { count: 0, fileCount: 0, bytes: 0, largest: [] },
    excludedIgnoredBySource: { userFile: zero, agentFile: zero, legacyFile: zero, wildcard: zero },
  }).success, true);
});

test("migration transfer summary: excludedIgnoredBySource is strict and bounded by excludedIgnored", () => {
  const base = { ...VALID_SUMMARY, excludedIgnored: IGNORED };
  for (const candidate of [
    { ...VALID_SUMMARY, excludedIgnoredBySource: BY_SOURCE },
    { ...base, excludedIgnoredBySource: { ...BY_SOURCE, extra: { count: 0, fileCount: 0, bytes: 0 } } },
    { ...base, excludedIgnoredBySource: { ...BY_SOURCE, userFile: { ...BY_SOURCE.userFile, path: "x" } } },
    { ...base, excludedIgnoredBySource: { agentFile: BY_SOURCE.agentFile, legacyFile: BY_SOURCE.legacyFile, userFile: BY_SOURCE.userFile } },
    { ...base, excludedIgnoredBySource: { ...BY_SOURCE, userFile: { ...BY_SOURCE.userFile, bytes: -1 } } },
    { ...base, excludedIgnoredBySource: { ...BY_SOURCE, userFile: { ...BY_SOURCE.userFile, count: 1.5 } } },
    { ...base, excludedIgnoredBySource: { ...BY_SOURCE, agentFile: { ...BY_SOURCE.agentFile, count: MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT + 1 } } },
    // Sources partition the ignored paths: never more than the total.
    { ...base, excludedIgnoredBySource: { ...BY_SOURCE, agentFile: { ...BY_SOURCE.agentFile, count: 4 } } },
    { ...base, excludedIgnoredBySource: { ...BY_SOURCE, agentFile: { ...BY_SOURCE.agentFile, fileCount: 26 } } },
    { ...base, excludedIgnoredBySource: { ...BY_SOURCE, agentFile: { ...BY_SOURCE.agentFile, bytes: 7_501 } } },
    // Wildcard matches are a subset of the sourced paths.
    { ...base, excludedIgnoredBySource: { ...BY_SOURCE, wildcard: { ...BY_SOURCE.wildcard, count: 6 } } },
  ]) {
    assert.equal(agentMigrationTransferSummarySchema.safeParse(candidate).success, false, JSON.stringify(candidate.excludedIgnoredBySource));
  }
});

test("migration transfer summary: excludedIgnoredPartial is only `true`, and only with excludedIgnored", () => {
  const withIgnored = { ...VALID_SUMMARY, excludedIgnored: IGNORED, excludedIgnoredPartial: true };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(withIgnored), withIgnored);
  assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...withIgnored, excludedIgnoredPartial: false }).success, false);
  assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...VALID_SUMMARY, excludedIgnoredPartial: true }).success, false);
});

test("migration transfer summary: skippedUnreadable is bounded and names no more paths than it counts", () => {
  const withSkipped = { ...VALID_SUMMARY, skippedUnreadable: { count: 3, paths: ["a.log", "cache/"] } };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(withSkipped), withSkipped);
  for (const skippedUnreadable of [
    { count: 0, paths: [] },
    { count: 1, paths: [] },
    { count: 1, paths: ["a", "b"] },
    { count: 30, paths: Array.from({ length: MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS + 1 }, (_, i) => `f${i}`) },
    { count: 1, paths: ["a"], extra: true },
  ]) {
    assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...VALID_SUMMARY, skippedUnreadable }).success, false, JSON.stringify(skippedUnreadable));
  }
});

test("migration transfer summary: skippedLinks (a Windows target's, from /arrived) is bounded like skippedUnreadable", () => {
  const skippedLinks = { count: 3, paths: ["tools/venv/bin/python3", "memory-link"] };
  assert.deepEqual(agentMigrationSkippedLinksSchema.parse(skippedLinks), skippedLinks);
  assert.deepEqual(agentMigrationTransferSummarySchema.parse({ ...VALID_SUMMARY, skippedLinks }), { ...VALID_SUMMARY, skippedLinks });
  for (const invalid of [
    { count: 0, paths: [] },
    { count: 1, paths: [] },
    { count: 1, paths: ["a", "b"] },
    { count: MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT + 1, paths: ["a"] },
    { count: 30, paths: Array.from({ length: MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS + 1 }, (_, i) => `f${i}`) },
    { count: 1, paths: [""] },
    { count: 1, paths: ["a"], extra: true },
  ]) {
    assert.equal(agentMigrationSkippedLinksSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
    assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...VALID_SUMMARY, skippedLinks: invalid }).success, false, JSON.stringify(invalid));
  }
});

test("migration transfer summary: ignoreLinesNotApplied is bounded, strict, and names no more lines than it counts", () => {
  const line = { source: "agentFile", line: "data/[ab]", reason: "pattern" };
  const withLines = { ...VALID_SUMMARY, ignoreLinesNotApplied: { count: 12, lines: [line, { ...line, source: "legacyFile", line: "**/x" }] } };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(withLines), withLines);
  for (const ignoreLinesNotApplied of [
    { count: 0, lines: [] },
    { count: 1, lines: [] },
    { count: 1, lines: [line, line] },
    { count: 30, lines: Array.from({ length: MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_LISTED + 1 }, () => line) },
    { count: 1, lines: [{ ...line, line: "x".repeat(MAX_AGENT_MIGRATION_IGNORE_LINE_CHARS + 1) }] },
    { count: 1, lines: [{ ...line, line: "" }] },
    { count: 1, lines: [{ ...line, reason: "other" }] },
    { count: 1, lines: [{ ...line, source: "otherFile" }] },
    { count: 1, lines: [{ ...line, extra: true }] },
    { count: 1, lines: [line], extra: true },
  ]) {
    assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...VALID_SUMMARY, ignoreLinesNotApplied }).success, false, JSON.stringify(ignoreLinesNotApplied));
  }
});

test("migration transfer summary: includedLargest is optional, bounded and strict", () => {
  const entry = { path: "work/", bytes: 8 * 1024 ** 3, fileCount: 120_000 };
  const withLargest = { ...VALID_SUMMARY, includedLargest: [entry, { path: "work/kirby-repo/", bytes: 5 * 1024 ** 3, fileCount: 90_000 }] };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(withLargest), withLargest);
  assert.equal("includedLargest" in agentMigrationTransferSummarySchema.parse(VALID_SUMMARY), false, "an old daemon omits it");
  for (const includedLargest of [
    [],
    Array.from({ length: MAX_AGENT_MIGRATION_INCLUDED_LARGEST + 1 }, () => entry),
    [{ ...entry, path: "" }],
    [{ ...entry, bytes: -1 }],
    [{ ...entry, bytes: MAX_AGENT_MIGRATION_TRANSFER_BYTES + 1 }],
    [{ ...entry, fileCount: MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT + 1 }],
    [{ path: "work/", bytes: 1 }],
    [{ ...entry, extra: true }],
  ]) {
    assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...VALID_SUMMARY, includedLargest }).success, false, JSON.stringify(includedLargest).slice(0, 200));
  }
});

test("migration transfer summary: the Phase 0 measures are optional, bounded and strict", () => {
  const lookback = [5, 10, 20, 30, 60].map((minutes) => ({ minutes, fileCount: minutes, bytes: minutes * 100 }));
  const changeMeasure = {
    windowMs: 12_000,
    changedFileCount: 3,
    changedBytes: 300,
    newFileCount: 1,
    newBytes: 10,
    deletedFileCount: 2,
    renamedLikelyFileCount: 1,
    renamedLikelyBytes: 10,
    changedLargest: [{ path: "work/", bytes: 310, fileCount: 4 }],
    lookback,
  };
  const classBytes = {
    regenerable: { fileCount: 90_000, bytes: 12 * 1024 ** 3, partial: true },
    ignored: { fileCount: 0, bytes: 0 },
    gitMetadata: { fileCount: 1, bytes: 100 },
    unique: { fileCount: 1, bytes: 28 },
  };
  const hashMeasure = { bytes: 128, fileCount: 2, ms: 3 };
  const measured = { ...VALID_SUMMARY, changeMeasure, classBytes, hashMeasure };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(measured), measured);
  const parsedOld = agentMigrationTransferSummarySchema.parse(VALID_SUMMARY);
  for (const key of ["changeMeasure", "classBytes", "hashMeasure"]) assert.equal(key in parsedOld, false, `an old daemon omits ${key}`);
  assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...VALID_SUMMARY, changeMeasure: { ...changeMeasure, changedLargest: [] } }).success, true, "nothing changed");
  const withFinish = { ...VALID_SUMMARY, changeMeasure: { ...changeMeasure, finishMs: 37 } };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(withFinish), withFinish, "finishMs is optional");

  for (const bad of [
    { changeMeasure: { ...changeMeasure, extra: 1 } },
    { changeMeasure: { ...changeMeasure, windowMs: -1 } },
    { changeMeasure: { ...changeMeasure, windowMs: MAX_AGENT_MIGRATION_MEASURE_MS + 1 } },
    { changeMeasure: { ...changeMeasure, finishMs: -1 } },
    { changeMeasure: { ...changeMeasure, finishMs: 1.5 } },
    { changeMeasure: { ...changeMeasure, finishMs: MAX_AGENT_MIGRATION_MEASURE_MS + 1 } },
    { changeMeasure: { ...changeMeasure, newFileCount: MAX_AGENT_MIGRATION_MEASURE_FILE_COUNT + 1 } },
    { changeMeasure: { ...changeMeasure, changedBytes: 1.5 } },
    { changeMeasure: { ...changeMeasure, changedLargest: Array.from({ length: MAX_AGENT_MIGRATION_INCLUDED_LARGEST + 1 }, () => changeMeasure.changedLargest[0]) } },
    { changeMeasure: { ...changeMeasure, changedLargest: [{ path: "", bytes: 1, fileCount: 1 }] } },
    { changeMeasure: { ...changeMeasure, lookback: lookback.slice(1) } },
    { changeMeasure: { ...changeMeasure, lookback: [...lookback].reverse() } },
    { changeMeasure: { ...changeMeasure, lookback: lookback.map((window) => ({ ...window, minutes: 15 })) } },
    { changeMeasure: { ...changeMeasure, lookback: [{ ...lookback[0], extra: true }, ...lookback.slice(1)] } },
    { classBytes: { ...classBytes, attachments: { fileCount: 0, bytes: 0 } } },
    { classBytes: { ...classBytes, unique: { fileCount: 1, bytes: 29 } } },
    { classBytes: { ...classBytes, unique: { fileCount: 2, bytes: 28 } } },
    { classBytes: { ...classBytes, gitMetadata: { fileCount: 1, bytes: 100, partial: true } } },
    { classBytes: { ...classBytes, ignored: { fileCount: 0, bytes: 0, partial: false } } },
    { hashMeasure: { ...hashMeasure, extra: 1 } },
    { hashMeasure: { ...hashMeasure, ms: -1 } },
    { hashMeasure: { bytes: 1, fileCount: 1 } },
  ]) {
    assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...VALID_SUMMARY, ...bad }).success, false, JSON.stringify(bad).slice(0, 200));
  }
});

// Two-pass move (#wg-agent-migration:#32 §C9, PLAN-twopass PR 3): a source
// that gave pass 1 up says so, with a reason from the fixed list.
test("migration transfer summary carries a strict precopy outcome", () => {
  const abandoned = { ...VALID_SUMMARY, precopy: { used: false, abandonedReason: "fs_unsupported" } };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(abandoned), abandoned);
  const used = { ...VALID_SUMMARY, precopy: { used: true } };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(used), used);
  for (const precopy of [
    { used: false },
    { used: true, abandonedReason: "deadline" },
    { used: false, abandonedReason: "because" },
    { used: false, abandonedReason: "error", path: "notes/x" },
  ]) {
    assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...VALID_SUMMARY, precopy }).success, false, JSON.stringify(precopy));
  }
});

// PLAN-twopass PR 6: a move that used pass 1 also says what pass 2 came to,
// all five counts or none, and never on a pass 1 that was given up.
test("migration transfer summary carries pass 2's counts only with a used pass 1, all together", () => {
  const counts = { keptFileCount: 454_000, keptBytes: 10_000_000_000, resentFileCount: 312, resentBytes: 180_000_000, deletedCount: 41 };
  const used = { ...VALID_SUMMARY, precopy: { used: true, ...counts } };
  assert.deepEqual(agentMigrationTransferSummarySchema.parse(used), used);
  for (const precopy of [
    { used: true, keptFileCount: 1 },
    { used: true, ...counts, deletedCount: undefined },
    { used: false, abandonedReason: "deadline", ...counts },
    { used: true, ...counts, keptBytes: -1 },
    { used: true, ...counts, resentFileCount: 1.5 },
  ]) {
    assert.equal(agentMigrationTransferSummarySchema.safeParse({ ...VALID_SUMMARY, precopy }).success, false, JSON.stringify(precopy));
  }
  // The workspace that moved: kept plus resent, not pass 2's bundle; else the bundle's own totals.
  assert.deepEqual(agentMigrationMovedTotals(used), { fileCount: 454_312, bytes: 10_180_000_000 });
  assert.deepEqual(agentMigrationMovedTotals({ ...VALID_SUMMARY, precopy: { used: true } }), { fileCount: VALID_SUMMARY.includedFileCount, bytes: VALID_SUMMARY.includedBytes });
  assert.deepEqual(agentMigrationMovedTotals(VALID_SUMMARY), { fileCount: VALID_SUMMARY.includedFileCount, bytes: VALID_SUMMARY.includedBytes });
});
