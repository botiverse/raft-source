// A system message's `content` is one English body (#proj-mobile:#644,
// docs/contracts/system-notice.md): agents, notifications and older clients
// read it, and a client shows a person their own language from the row's
// structure (the system-notice metadata), never from a second language in the
// body. This drives the producers that used to write bilingual bodies through
// every branch with ASCII inputs and fails on any CJK character they write.
// (Names someone else chose may be CJK; that is data, not Raft's words.) The
// generic system notice's copy table is checked the same way in shared
// systemNotice.test.ts: its English is every such row's content.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  AGENT_MIGRATION_AGENT_RETRY_CAPABILITY,
  AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY,
  MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
} from "@botiverse/raft-shared";
import {
  agentMigrationNearCapNoticeText,
  formatAgentMigrationCompletedReceipt,
  formatAgentMigrationNearCapReceiptLines,
  formatAgentMigrationTerminalReceipt,
  formatHostedMigrationCompletedReceipt,
} from "./agentMigrationReceiptService";
import { agentMigrationStarterNotice, type AgentMigrationStarterNoticeKind } from "./agentMigrationStarterNotice";

/** Han, kana, Hangul and the CJK and full-width punctuation blocks. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿＀-￯]/u;

function assertNoCjk(label: string, content: string): void {
  const hit = content.match(CJK);
  assert.equal(hit, null, `${label}: system message content must be English only, found ${JSON.stringify(hit?.[0])} in:\n${content}`);
}

const FAILURE_CODES = [
  "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE",
  "MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED:entryCount=2500000:maxEntries=2000000",
  "MIGRATION_OBJECT_STORE_MANIFEST_TOO_LARGE",
  "MIGRATION_CONTROL_MANIFEST_TOO_LARGE",
  "MIGRATION_TARGET_DISK_FULL",
  "MIGRATION_OBJECT_STORE_INSUFFICIENT_DISK",
  "MIGRATION_TRANSPORT_LOST",
  "MIGRATION_OBJECT_STORE_UNREACHABLE",
  "MIGRATION_WORKSPACE_KEY_PATH_UNREADABLE",
  "MIGRATION_CHUNK_DIGEST_MISMATCH",
  "MIGRATION_WHOLE_BUNDLE_DIGEST_MISMATCH",
  "MIGRATION_LEASE_EXPIRED",
  "MIGRATION_COMPUTER_OWNER_DELETED",
  "MIGRATION_TARGET_COMPUTER_DETACHED",
  "auto_start_failed",
  "HOSTED_AGENT_NOT_CREATED",
  "SOMETHING_NEW",
  null,
];

test("migration starter notices: English-only content in every branch, and each line has the table's translations", () => {
  type Migration = Parameters<typeof agentMigrationStarterNotice>[0]["migration"];
  const base: Omit<Migration, "targetMachineNameSnapshot"> = {
    sourceMachineNameSnapshot: "Old Box",
    supportRef: "mig_ref",
    createdAt: new Date("2026-07-20T12:00:00.000Z"),
    completedAt: null,
    canceledAt: null,
    failureReason: null,
    transportErrorCode: null,
    flippedAt: null,
    retryOfMigrationId: null,
  };
  const agent = { id: randomUUID(), name: "Ada" };
  let count = 0;
  for (const target of ["New Box", null]) {
    const migration: Migration = { ...base, targetMachineNameSnapshot: target };
    const variants: Array<{ kind: AgentMigrationStarterNoticeKind; migration: Migration }> = [
      { kind: "completed", migration },
      { kind: "completed", migration: { ...migration, completedAt: new Date("2026-07-20T12:00:20.000Z") } },
      { kind: "completed", migration: { ...migration, completedAt: new Date("2026-07-20T14:30:00.000Z") } },
      { kind: "canceled", migration },
      { kind: "canceled", migration: { ...migration, canceledAt: new Date("2026-07-20T12:16:00.000Z") } },
      ...FAILURE_CODES.flatMap((code) => [false, true].flatMap((flipped) => [false, true].map((isRetry) => ({
        kind: "failed" as const,
        migration: { ...migration, failureReason: code, flippedAt: flipped ? new Date() : null, retryOfMigrationId: isRetry ? randomUUID() : null },
      })))),
      { kind: "failed", migration: { ...migration, transportErrorCode: "MIGRATION_TRANSPORT_LOST" } },
    ];
    for (const variant of variants) {
      const { content, actionMetadata } = agentMigrationStarterNotice({ kind: variant.kind, agent, migration: variant.migration });
      assertNoCjk(`starter notice ${variant.kind} ${JSON.stringify(variant.migration)}`, content);
      assert.equal(actionMetadata.lines.length, content.split("\n").length, "one line per content line");
      for (const line of actionMetadata.lines) assert.ok(line.text["zh-cn"] && line.text.ja, `${line.key}: translated`);
      count++;
    }
  }
  assert.ok(count > 100);
});

test("migration receipts to the agent: English-only content", () => {
  const GiB = 1024 ** 3;
  const none = { count: 0, fileCount: 0, bytes: 0 };
  const full = {
    includedFileCount: 315,
    includedBytes: 180 * 1024 ** 2,
    excludedRegenerableCount: 4,
    excludedRegenerableByCategory: { thirdPartyDependencies: 1, caches: 1, buildArtifacts: 1, otherRegenerable: 1 },
    keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: true },
    includedLargest: [
      { path: "work/", bytes: 8 * GiB, fileCount: 120_000 },
      { path: "downloads/", bytes: GiB, fileCount: 1 },
      { path: "work/repo-a/", bytes: 5 * GiB, fileCount: 90_000 },
    ],
    precopy: { used: true, keptFileCount: 453_688, keptBytes: 9 * GiB, resentFileCount: 312, resentBytes: 180 * 1024 ** 2, deletedCount: 41 },
    excludedIgnored: { count: 4, fileCount: MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT, bytes: 3 * GiB, largest: [{ path: "data/", bytes: GiB }] },
    excludedIgnoredBySource: {
      userFile: { count: 1, fileCount: 1, bytes: 1 },
      agentFile: { count: 2, fileCount: 8, bytes: 2_000 },
      legacyFile: { count: 1, fileCount: 1, bytes: 48 },
      wildcard: { count: 2, fileCount: 6, bytes: 1_500 },
    },
    skippedUnreadable: { count: 3, paths: ["docker-data/", "gradle/daemon.out.log"] },
    skippedLinks: { count: 2, paths: [".venv-tools/bin/python3"] },
    ignoreLinesNotApplied: {
      count: 9,
      lines: [
        { source: "agentFile" as const, line: "work/**/dist", reason: "pattern" as const },
        { source: "agentFile" as const, line: "!keep.txt", reason: "pattern" as const },
        { source: "agentFile" as const, line: "work\\tmp", reason: "pattern" as const },
        { source: "agentFile" as const, line: "data/[ab]*", reason: "pattern" as const },
        { source: "legacyFile" as const, line: "logs/x*", reason: "pattern" as const },
        { source: "agentFile" as const, line: "../outside", reason: "unsafe" as const },
        { source: "userFile" as const, line: "*", reason: "too_broad" as const },
        { source: "agentFile" as const, line: "MEMORY.m?", reason: "always_moved" as const },
        { source: "agentFile" as const, line: "a*", reason: "limit" as const },
      ],
    },
  };
  const completed = (summary: typeof full | null, extra: Partial<Parameters<typeof formatAgentMigrationCompletedReceipt>[0]> = {}) => formatAgentMigrationCompletedReceipt({
    sourceMachineName: "Source",
    targetMachineName: "Target",
    supportRef: "mig_ref",
    summary,
    ...extra,
  });
  const nearCap = { kind: "bytes" as const, used: 97, limit: 100, percent: 97 };
  assertNoCjk("completed, every section", completed(full, { times: { pass1Ms: 16 * 60_000, downtimeMs: 70_000 }, nearCap, sourceCleanupPending: true }));
  assertNoCjk("completed, legacy without a summary", completed(null));
  assertNoCjk("completed, a plain summary", completed({ ...full, keyWorkspaceEntries: { memoryMdPresent: false, notesPresent: false }, precopy: { ...full.precopy, resentFileCount: 0, deletedCount: 0 }, excludedIgnoredBySource: { ...full.excludedIgnoredBySource, userFile: none, legacyFile: none, wildcard: none } }));
  for (const kind of ["bytes", "bundle_bytes", "entries", "files"] as const) {
    const use = { kind, used: 1_700_000, limit: 2_000_000, percent: 85 };
    for (const line of formatAgentMigrationNearCapReceiptLines(use)) assertNoCjk(`near cap ${kind}`, line);
    const notice = agentMigrationNearCapNoticeText(use, { agentName: "Ada", targetMachineName: "Target" });
    assertNoCjk(`near cap notice ${kind}`, `${notice.title}\n${notice.body}`);
  }
  assertNoCjk("hosted completed", formatHostedMigrationCompletedReceipt({
    sourceMachineName: "Source",
    supportRef: "mig_ref",
    summary: { importedFileCount: 3, importedBytes: 300, skipped: [{ reason: "file_too_large", count: 1, bytes: 2_048, largestPaths: ["video.mp4"] }] },
    sourceCleanupPending: true,
  }));
  assertNoCjk("hosted completed, no summary", formatHostedMigrationCompletedReceipt({ sourceMachineName: "Source", supportRef: "mig_ref", summary: null }));

  const details = [
    null,
    "MIGRATION_TRANSPORT_LOST",
    `MIGRATION_TARGET_DISK_FULL:availableBytes=${2 * GiB}:requiredBytes=${13 * GiB}:workspaceBytes=${GiB}:totalBytes=${228 * GiB}`,
    `MIGRATION_WORKSPACE_KEY_PATH_UNREADABLE:path=${encodeURIComponent("notes/a b.md")}`,
    "MIGRATION_WORKSPACE_KEY_PATH_UNREADABLE:path=.",
    "MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED:entryCount=1060088:maxEntries=250000:topPathCounts=worktrees%2F,565351",
    `MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:bytes=${12 * GiB}:maxBytes=${10 * GiB}:topPathBytes=work%2F,${8 * GiB}`,
  ];
  for (const kind of ["failed", "canceled", "aborted"] as const) {
    for (const detail of details) {
      for (const flipped of [false, true]) {
        for (const isRetry of [false, true]) {
          const text = formatAgentMigrationTerminalReceipt({
            kind,
            sourceMachineName: "Source",
            targetMachineName: "Target",
            supportRef: "mig_ref",
            reason: detail?.split(":", 1)[0] ?? "prep-deadline",
            detail,
            flipped,
            isRetry,
            needsAttention: true,
            sourceCapabilities: [AGENT_MIGRATION_AGENT_RETRY_CAPABILITY, AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY],
          });
          assertNoCjk(`${kind} receipt ${detail} flipped=${flipped} retry=${isRetry}`, text);
        }
      }
    }
  }
});
