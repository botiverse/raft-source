import { primaryJobReady } from "../db/primaryAvailability";
import { insertMessageBody } from "./messageBodyWriter";
import { kickAgentMigrationBatches } from "./agentMigrationBatchKick";
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import {
  currentDate,
  setClockInterval,
  type AgentMigrationHostedImportSummary,
  type AgentMigrationHostedSkipReason,
  type AgentMigrationIgnoreLineNotAppliedReason,
  type AgentMigrationIgnoreLineSource,
  type AgentMigrationTransferSummary,
  agentMigrationMovedTotals,
  MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
  EXTERNAL_AGENT_RUNTIME_ID,
  AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY,
  AGENT_MIGRATION_AGENT_RETRY_CAPABILITY,
  AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES,
  MAX_AGENT_MIGRATION_TRANSFER_BYTES,
  MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT,
  formatAgentMigrationDiskBytes,
  parseAgentMigrationTargetDiskShortfall,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  agentMigrationReceiptChannels,
  agentMigrationReceiptOutbox,
  agentMigrations,
  agents,
  channels,
  jointChannels,
  jointChannelServers,
  messages,
} from "../db/schema";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { notifyStarterOfAgentMigrationRetry } from "./agentMigrationRetryNotice";
import { enqueueNotificationRows } from "./notifications/enqueue";
import type { NotificationNoticePayload } from "./notifications/envelope";
import {
  broadcastSystemMessage,
  recordInboxFactsForPersistedMessages,
} from "./messageService";
import {
  classifyAgentMigrationReceiptDrain,
  createAgentMigrationWorkerObservability,
  type AgentMigrationReceiptRetryExhaustion,
  type AgentMigrationWorkerObservability,
} from "./agentMigrationWorkerObservability";

type AgentMigrationReceiptKind = (typeof agentMigrationReceiptOutbox.$inferSelect)["receiptKind"];
const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_STALE_LEASE_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
/** Rows looked at per drain; offline-computer rows are skipped, so scan past them. */
const DRAIN_SCAN_LIMIT = 500;
/** Consecutive failed delivery attempts before a receipt row is parked (~75 min with backoff). */
export const AGENT_MIGRATION_RECEIPT_MAX_ATTEMPTS = 20;
const RECEIPT_RETRY_BASE_MS = 5_000;
const RECEIPT_RETRY_MAX_MS = 5 * 60_000;

/** Wait after `attemptCount` consecutive failures: 5s, 10s, 20s, ... capped at 5 min. */
export function agentMigrationReceiptRetryDelayMs(attemptCount: number): number {
  if (attemptCount <= 0) return 0;
  return Math.min(RECEIPT_RETRY_BASE_MS * 2 ** (attemptCount - 1), RECEIPT_RETRY_MAX_MS);
}

export interface AgentMigrationReceiptEnqueueHooks {
  beforeOutboxInsert?: () => void | Promise<void>;
}

type ReceiptSurfaceResolution = {
  channel: typeof channels.$inferSelect;
};

async function hasActiveJointProjectionForReceiptServer(
  executor: DatabaseExecutor,
  channelId: string,
  serverId: string,
): Promise<boolean> {
  const [projection] = await executor.select({ channelId: jointChannelServers.localChannelId })
    .from(jointChannelServers)
    .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .where(and(
      eq(jointChannelServers.localChannelId, channelId),
      eq(jointChannelServers.serverId, serverId),
      eq(jointChannelServers.status, "active"),
      eq(jointChannels.status, "active"),
    ))
    .limit(1);
  return Boolean(projection);
}

async function resolveAgentMigrationReceiptSurface(
  executor: DatabaseExecutor,
  migration: typeof agentMigrations.$inferSelect,
): Promise<ReceiptSurfaceResolution | null> {
  if (!migration.receiptChannelId) return null;
  const receiptChannelId = migration.receiptChannelId;
  const [surface] = await executor.select({ receiptChannel: agentMigrationReceiptChannels, channel: channels })
    .from(agentMigrationReceiptChannels)
    .innerJoin(channels, eq(channels.id, agentMigrationReceiptChannels.channelId))
    .where(and(
      eq(agentMigrationReceiptChannels.channelId, receiptChannelId),
      eq(agentMigrationReceiptChannels.migrationId, migration.id),
      eq(agentMigrationReceiptChannels.serverId, migration.serverId),
      eq(agentMigrationReceiptChannels.agentId, migration.agentId),
      isNull(channels.deletedAt),
    ))
    .limit(1);
  if (!surface) return null;

  const channelInReceiptServer = surface.channel.serverId === surface.receiptChannel.serverId
    || await hasActiveJointProjectionForReceiptServer(
      executor,
      surface.channel.id,
      surface.receiptChannel.serverId,
    );
  if (!channelInReceiptServer) return null;
  return { channel: surface.channel };
}

/** Receipts are read by people and agents: 1536 -> "1.5 KB" (binary units). */
export function formatReceiptBytes(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${bytes} bytes`;
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

export function formatAgentMigrationCompletedReceipt(input: {
  sourceMachineName: string;
  targetMachineName: string;
  supportRef: string;
  // Null for legacy migrations that predate transfer_summary; the receipt says
  // so instead of blocking completion on data that was never recorded.
  summary: AgentMigrationTransferSummary | null;
  /** The source copy has not been archived yet (cleanup continues in the background). */
  sourceCleanupPending?: boolean;
  /** This move used at least AGENT_MIGRATION_NEAR_CAP_PERCENT of a limit (agentMigrationNearCapUse). */
  nearCap?: AgentMigrationCapUse | null;
  /** A two-pass move's pass-1 time and downtime, for its sentence (describePrecopy). */
  times?: AgentMigrationReceiptTimes;
}): string {
  const cleanupLine = input.sourceCleanupPending
    ? `The old copy on ${input.sourceMachineName} is still being cleaned up in the background; this does not affect the agent.`
    : null;
  return [
    formatCompletedReceiptBody(input),
    ...(input.nearCap ? formatAgentMigrationNearCapReceiptLines(input.nearCap) : []),
    cleanupLine,
  ].filter((line): line is string => line !== null).join("\n");
}

/**
 * A move that completed close to a limit warns, so the workspace is trimmed
 * before the next move goes over it and fails (Kirby, 11-24: 97% of the
 * 10 GiB limit with no word, then too large two days later).
 */
export const AGENT_MIGRATION_NEAR_CAP_PERCENT = 80;

/**
 * Which limit a completed move came closest to:
 * - `bytes`: the summary's uncompressed total vs MAX_AGENT_MIGRATION_TRANSFER_BYTES (the source fails a bigger workspace as too large);
 * - `bundle_bytes`: the packed bundle (control manifest) vs the row's `transport_max_bytes`;
 * - `entries`: the archive's files and links vs `transport_max_archive_entries`;
 * - `files`: the summary's file count vs MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT (its schema bound).
 */
export type AgentMigrationCapUse = {
  kind: "bytes" | "bundle_bytes" | "entries" | "files";
  used: number;
  limit: number;
  /** Whole percent, rounded down and at most 100. */
  percent: number;
};

/**
 * The limit a completed move used the largest share of, when that share is at
 * least AGENT_MIGRATION_NEAR_CAP_PERCENT; null otherwise, and for a row
 * without a transfer summary or control manifest (only what is there counts).
 * Reads only what the row already holds, so every Computer version gets it.
 */
export function agentMigrationNearCapUse(
  migration: Pick<
    typeof agentMigrations.$inferSelect,
    "transferSummary" | "transportControlManifest" | "transportMaxBytes" | "transportMaxArchiveEntries"
  > & Partial<Pick<typeof agentMigrations.$inferSelect, "precopyControlManifest">>,
): AgentMigrationCapUse | null {
  const summary = migration.transferSummary;
  const control = migration.transportControlManifest;
  // A two-pass move's control is pass 2's delta; pass 1's bundle held the
  // workspace while the agent ran, so the bigger of the two is what a move
  // that gives pass 1 up next time would send.
  const pass1 = summary?.precopy?.used ? migration.precopyControlManifest ?? null : null;
  const candidates: Array<Omit<AgentMigrationCapUse, "percent">> = [];
  if (summary) {
    // A two-pass move's bundle is only pass 2: the workspace it moved is what the limits apply to next time.
    const moved = agentMigrationMovedTotals(summary);
    candidates.push(
      { kind: "bytes", used: moved.bytes, limit: MAX_AGENT_MIGRATION_TRANSFER_BYTES },
      { kind: "files", used: moved.fileCount, limit: MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT },
    );
  }
  if (control?.bundle && migration.transportMaxBytes) {
    candidates.push({ kind: "bundle_bytes", used: Math.max(control.bundle.totalBytes, pass1?.bundle?.totalBytes ?? 0), limit: migration.transportMaxBytes });
  }
  if (control?.archive) {
    candidates.push({
      kind: "entries",
      used: Math.max(control.archive.entryCount, pass1?.archive?.entryCount ?? 0),
      limit: migration.transportMaxArchiveEntries ?? AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES,
    });
  }
  let nearest: AgentMigrationCapUse | null = null;
  for (const candidate of candidates) {
    if (!Number.isSafeInteger(candidate.used) || !Number.isSafeInteger(candidate.limit) || candidate.limit <= 0) continue;
    // Compared in integers: 80% exactly warns, 79.99% does not.
    if (candidate.used * 100 < candidate.limit * AGENT_MIGRATION_NEAR_CAP_PERCENT) continue;
    const share = candidate.used / candidate.limit;
    if (nearest && share <= nearest.used / nearest.limit) continue;
    nearest = { ...candidate, percent: Math.min(100, Math.floor((candidate.used * 100) / candidate.limit)) };
  }
  return nearest;
}

function formatCapCount(count: number): string {
  return count.toLocaleString("en-US");
}

/** What was measured against which limit, for the receipt and the starter's notice. */
function describeCapUse(use: AgentMigrationCapUse): { en: string; zh: string; short: string } {
  switch (use.kind) {
    case "bytes":
      return {
        en: `this move was ${formatReceiptBytes(use.used)} before compression, against a ${formatReceiptBytes(use.limit)} limit`,
        zh: `这次迁移的内容压缩前有 ${formatReceiptBytes(use.used)}，上限是 ${formatReceiptBytes(use.limit)}`,
        short: `${formatReceiptBytes(use.used)} of ${formatReceiptBytes(use.limit)}`,
      };
    case "bundle_bytes":
      return {
        en: `this move's packed bundle was ${formatReceiptBytes(use.used)}, against a ${formatReceiptBytes(use.limit)} limit`,
        zh: `这次迁移打包后有 ${formatReceiptBytes(use.used)}，上限是 ${formatReceiptBytes(use.limit)}`,
        short: `${formatReceiptBytes(use.used)} of ${formatReceiptBytes(use.limit)} packed`,
      };
    case "entries":
      return {
        en: `this move had ${formatCapCount(use.used)} files and links, against a limit of ${formatCapCount(use.limit)}`,
        zh: `这次迁移有 ${formatCapCount(use.used)} 个文件和链接，上限是 ${formatCapCount(use.limit)} 个`,
        short: `${formatCapCount(use.used)} of ${formatCapCount(use.limit)} files and links`,
      };
    case "files":
      return {
        en: `this move had ${formatCapCount(use.used)} files, against a limit of ${formatCapCount(use.limit)}`,
        zh: `这次迁移有 ${formatCapCount(use.used)} 个文件，上限是 ${formatCapCount(use.limit)} 个`,
        short: `${formatCapCount(use.used)} of ${formatCapCount(use.limit)} files`,
      };
  }
}

/** The completed receipt's warning to the agent, English and Chinese. */
export function formatAgentMigrationNearCapReceiptLines(use: AgentMigrationCapUse): string[] {
  const measured = describeCapUse(use);
  return [
    `Near the migration limit: ${measured.en} (${use.percent}%). The next migration fails once the workspace goes over it, so before then delete what you no longer need (merged worktrees, old screenshots) or list it in .raftbackupignore.`,
    `接近迁移上限：${measured.zh}（${use.percent}%）。工作区一旦超过上限，下次迁移就会失败；请在那之前删掉不需要的内容（已合并的 worktree、旧截图等），或写进 .raftbackupignore。`,
  ];
}

/** The starter's notice. Plain English, like the retry notice (agentMigrationRetryNotice.ts): no localization key yet. */
export function agentMigrationNearCapNoticeText(use: AgentMigrationCapUse, input: {
  agentName: string;
  targetMachineName: string;
}): { title: string; body: string } {
  return {
    title: `${input.agentName} moved to ${input.targetMachineName} at ${use.percent}% of the migration limit`,
    body: `The move used ${describeCapUse(use).short}. ${input.agentName}'s next move will fail if its workspace grows past the limit; it was told to clean up.`,
  };
}

/**
 * Tells the person who started a move that completed near a limit, through
 * the same `system_notice` outbox as the retry notice. Nothing when the
 * starter is gone; deduped per migration.
 */
async function notifyStarterOfAgentMigrationNearCap(
  executor: DatabaseExecutor,
  migration: typeof agentMigrations.$inferSelect,
  use: AgentMigrationCapUse,
): Promise<void> {
  if (!migration.initiatedByUserId) return;
  const [row] = await executor.select({ agentName: agents.name, displayName: agents.displayName })
    .from(agents)
    .where(eq(agents.id, migration.agentId))
    .limit(1);
  if (!row) return;
  const name = row.displayName?.trim() || row.agentName;
  const text = agentMigrationNearCapNoticeText(use, { agentName: name, targetMachineName: receiptTargetName(migration) });
  const payload: NotificationNoticePayload = {
    title: text.title,
    body: text.body,
    kind: "agent",
    event: "system_notice",
    route: { type: "agent", serverId: migration.serverId, agentId: migration.agentId },
    agent: { id: migration.agentId, name },
  };
  await enqueueNotificationRows([{
    receiverId: migration.initiatedByUserId,
    serverId: migration.serverId,
    kind: null,
    sourceChannelId: null,
    messageId: null,
    messageSeq: null,
    activityAt: currentDate(),
    personalMention: true,
    eventKey: `migration:${migration.id}:near_cap`,
    category: "system_notice",
    payload: payload as unknown as Record<string, unknown>,
  }], executor);
}

const IGNORE_FILE_NAMES = [
  ["userFile", ".raftbackupignore.user"],
  ["agentFile", ".raftbackupignore"],
  ["legacyFile", ".raftmigrateignore"],
] as const;

const IGNORE_LINE_NOT_APPLIED_REASON_TEXT: Record<AgentMigrationIgnoreLineNotAppliedReason, { en: string; zh: string }> = {
  pattern: { en: "unsupported pattern", zh: "不支持的写法" },
  unsafe: { en: "not a path in the workspace", zh: "不是工作区内的路径" },
  too_broad: { en: "would match nearly everything", zh: "范围过大" },
  always_moved: { en: "names what always moves", zh: "指向总会迁移的内容" },
  limit: { en: "too many pattern lines", zh: "通配行过多" },
};

/**
 * What form would work instead of a line that is not applied, so the agent can
 * fix it without looking anything up (#wg-agent-migration:#32: Kirby's lines
 * did nothing for days). Every ignore file applies exact paths, `*` / `?` /
 * `[...]` within one segment (`work/wt-*\/`, `*.log`, `shots[0-9]*`),
 * `**\/<name>` and `**\/a/b`. Older Computers still report `[...]` anywhere,
 * and every pattern in `.raftmigrateignore`, as `pattern`; the receipt cannot
 * tell which Computer it was, so a line that is fine on a current one says to
 * update Raft Computer.
 */
function ignoreLineFix(entry: { source: AgentMigrationIgnoreLineSource; line: string; reason: AgentMigrationIgnoreLineNotAppliedReason }): { en: string; zh: string } {
  switch (entry.reason) {
    case "pattern": {
      if (entry.line.startsWith("!")) {
        return { en: "! is not supported: delete the line and list only what should stay behind", zh: "不支持 !：删掉这一行，只列要留下不迁的路径" };
      }
      if (entry.line.includes("\\")) {
        return { en: "write / between folders, no backslashes", zh: "目录之间用 /，不要用反斜杠" };
      }
      // `**/` in front and `/**` at the end are read; anywhere else is not.
      if (entry.line.replace(/^(\.\/)?\*\*\//, "").replace(/(\/\*\*)+\/?$/, "").includes("**")) {
        return { en: "** works only at the start (**/<name>, **/a/b): write an exact path or use * within one segment", zh: "** 只能写在开头（**/<name>、**/a/b）：改成精确路径或在一段内用 *" };
      }
      if (/[[\]]/.test(entry.line)) {
        return { en: "[...] needs an up-to-date Raft Computer (update it) and a complete class within one name, such as shots[0-9]*/; or list each path", zh: "[...] 需要较新的 Raft Computer（请更新），且须是一段内完整的写法，如 shots[0-9]*/；或逐条写路径" };
      }
      if (entry.source === "legacyFile") {
        return { en: "older Raft Computers read only exact paths from .raftmigrateignore: update Raft Computer, or move the line to .raftbackupignore", zh: "旧版 Raft Computer 的 .raftmigrateignore 只认精确路径：请更新 Raft Computer，或改写到 .raftbackupignore" };
      }
      return { en: "use an exact path, * within one segment, or **/<name>", zh: "改用精确路径、一段内的 * 或 **/<name>" };
    }
    case "unsafe":
      return { en: "write a path relative to the workspace", zh: "写相对工作区的路径" };
    case "too_broad":
      return { en: "name the folders to leave out", zh: "写出具体要留下的目录" };
    case "always_moved":
      return { en: "MEMORY.md, notes/, the ignore files and .raft/activity always move; delete the line", zh: "MEMORY.md、notes/、忽略文件和 .raft/activity 总会迁移，删掉这一行" };
    case "limit":
      return { en: "a file applies at most 256 pattern lines: merge lines with *", zh: "每个文件最多 256 行通配：用 * 合并" };
  }
}

/** The receipt's sentence on ignore-file lines that were not applied (`ignoreLinesNotApplied`), English and Chinese, each with what would work. */
function describeIgnoreLinesNotApplied(notApplied: AgentMigrationTransferSummary["ignoreLinesNotApplied"]): string[] {
  if (!notApplied) return [];
  const fileName = (source: AgentMigrationIgnoreLineSource) =>
    IGNORE_FILE_NAMES.find(([key]) => key === source)?.[1] ?? source;
  const more = notApplied.count > notApplied.lines.length;
  const english = notApplied.lines
    .map((entry) => `${JSON.stringify(entry.line)} in ${fileName(entry.source)} (${IGNORE_LINE_NOT_APPLIED_REASON_TEXT[entry.reason].en}: ${ignoreLineFix(entry).en})`)
    .join("; ");
  const chinese = notApplied.lines
    .map((entry) => `${fileName(entry.source)} 中的 ${JSON.stringify(entry.line)}（${IGNORE_LINE_NOT_APPLIED_REASON_TEXT[entry.reason].zh}：${ignoreLineFix(entry).zh}）`)
    .join("；");
  return [
    `${countNoun(notApplied.count, "ignore-file line")} ${notApplied.count === 1 ? "was" : "were"} not applied, so what ${notApplied.count === 1 ? "it names" : "they name"} moved anyway: ${english}${more ? "; …" : ""}.`,
    `有 ${notApplied.count} 行忽略规则没有生效，${notApplied.count === 1 ? "它" : "它们"}指向的内容照常迁移了：${chinese}${more ? "；…" : ""}。`,
  ];
}

/**
 * The receipt's sentence on the largest paths that moved (`includedLargest`),
 * so the agent sees what it carries and can trim it before the next move.
 * The paths inside the largest top-level directory follow its name.
 */
function describeIncludedLargest(largest: AgentMigrationTransferSummary["includedLargest"], afterStop = false): string[] {
  if (!largest || largest.length === 0) return [];
  const size = (entry: { bytes: number; fileCount: number }) => `${formatReceiptBytes(entry.bytes)}, ${countNoun(entry.fileCount, "file")}`;
  const chineseSize = (entry: { bytes: number; fileCount: number }) => `${formatReceiptBytes(entry.bytes)}，${entry.fileCount} 个文件`;
  const parent = largest[0]!.path;
  const isInside = (entry: { path: string }) => parent.endsWith("/") && entry.path !== parent && entry.path.startsWith(parent);
  const top = largest.filter((entry) => !isInside(entry));
  const inside = largest.filter(isInside);
  // A file name can hold a newline, `*` or `_`: quoted like the ignore lines above, it stays one line and is not read as markdown.
  const quoted = (path: string) => JSON.stringify(path);
  const english = `${top.map((entry) => `${quoted(entry.path)} (${size(entry)})`).join(", ")}${inside.length > 0 ? `; inside ${quoted(parent)}: ${inside.map((entry) => `${quoted(entry.path)} (${size(entry)})`).join(", ")}` : ""}`;
  const chinese = `${top.map((entry) => `${quoted(entry.path)}（${chineseSize(entry)}）`).join("、")}${inside.length > 0 ? `；${quoted(parent)} 里：${inside.map((entry) => `${quoted(entry.path)}（${chineseSize(entry)}）`).join("、")}` : ""}`;
  return [
    `${afterStop ? "Largest sent after the agent stopped" : "Largest that moved"}: ${english}. What can be regenerated or re-downloaded can go in .raftbackupignore; never keys, notes, drafts or unpushed work.`,
    `${afterStop ? "agent 停下后补传的内容中最大的" : "迁移内容中最大的"}：${chinese}。可以重新生成或重新下载的内容可以写进 .raftbackupignore；密钥、笔记、草稿和未推送的工作不要写。`,
  ];
}

/**
 * Which ignore files the excluded paths came from. A summary without
 * `excludedIgnoredBySource` is from a Computer that reads only
 * `.raftmigrateignore`.
 */
function describeIgnoredSources(bySource: AgentMigrationTransferSummary["excludedIgnoredBySource"]): {
  files: string;
  chineseFiles: string;
  breakdown: string;
  chineseBreakdown: string;
} {
  if (!bySource) return { files: ".raftmigrateignore", chineseFiles: ".raftmigrateignore", breakdown: "", chineseBreakdown: "" };
  const used = IGNORE_FILE_NAMES.filter(([key]) => bySource[key].count > 0);
  const names = used.map(([, name]) => name);
  // Sources sum to excludedIgnored, so at least one is used; the fallback only
  // keeps the sentence whole if a summary ever says otherwise.
  const files = names.length > 0 ? joinWithAnd(names, ", ", " and ") : "the ignore files";
  const chineseFiles = names.length > 0 ? joinWithAnd(names, "、", " 和 ") : "忽略文件";
  const perFile = used.length > 1 ? used.map(([key, name]) => `${name} ${bySource[key].count}`) : [];
  const wildcard = bySource.wildcard.count;
  // Wildcard matches are a subset of the per-file paths, not another bucket.
  const breakdown = [
    perFile.length > 0 ? perFile.join(", ") : null,
    wildcard > 0 ? `${perFile.length > 0 ? "of which " : ""}${wildcard} through pattern lines` : null,
  ].filter((part): part is string => part !== null);
  const chineseBreakdown = [
    perFile.length > 0 ? perFile.join("，") : null,
    wildcard > 0 ? `其中 ${wildcard} 个来自通配行` : null,
  ].filter((part): part is string => part !== null);
  return {
    files,
    chineseFiles,
    breakdown: breakdown.length > 0 ? ` (${breakdown.join("; ")})` : "",
    chineseBreakdown: chineseBreakdown.length > 0 ? `（${chineseBreakdown.join("；")}）` : "",
  };
}

/** How long a step of the move took, for the receipt: "under a minute", "about 16 minutes". */
function formatReceiptDuration(ms: number): { en: string; zh: string } {
  if (ms < 60_000) return { en: "under a minute", zh: "不到 1 分钟" };
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) return { en: `about ${countNoun(minutes, "minute")}`, zh: `约 ${minutes} 分钟` };
  const hours = Math.round(minutes / 6) / 10;
  return { en: `about ${hours} hours`, zh: `约 ${hours} 小时` };
}

/** When the steps of a completed move happened (agentMigrationMoveTimes): only what its row records. */
export interface AgentMigrationReceiptTimes {
  /** Pass 1, begin to end (a two-pass move). */
  pass1Ms: number | null;
  /** From when messages to the agent started queuing to when it started on the target. */
  downtimeMs: number | null;
}

/**
 * The receipt's sentence on a two-pass move (§C9): what was copied ahead
 * while the agent ran, what was sent after it stopped, and how long it was
 * stopped. Only with pass 2's counts; a move that gave pass 1 up reads like
 * any single-pass move.
 */
function describePrecopy(summary: AgentMigrationTransferSummary, times: AgentMigrationReceiptTimes | undefined): string[] {
  const precopy = summary.precopy;
  if (!precopy?.used || precopy.keptFileCount === undefined || precopy.keptBytes === undefined
    || precopy.resentFileCount === undefined || precopy.resentBytes === undefined || precopy.deletedCount === undefined) return [];
  const pass1 = times?.pass1Ms != null ? formatReceiptDuration(times.pass1Ms) : null;
  const downtime = times?.downtimeMs != null ? formatReceiptDuration(times.downtimeMs) : null;
  const deleted = precopy.deletedCount;
  const resent = precopy.resentFileCount === 0
    ? { en: "nothing had changed, so no file was sent again", zh: "没有变化，没有补传文件" }
    : {
      en: `only ${countNoun(precopy.resentFileCount, "changed or new file")} (${formatReceiptBytes(precopy.resentBytes)}) ${precopy.resentFileCount === 1 ? "was" : "were"} sent`,
      zh: `只补传了 ${precopy.resentFileCount} 个变化或新增的文件（${formatReceiptBytes(precopy.resentBytes)}）`,
    };
  return [
    `Copied ahead while the agent kept working: ${countNoun(precopy.keptFileCount, "file")} (${formatReceiptBytes(precopy.keptBytes)})${pass1 ? `, in ${pass1.en}` : ""}. After it stopped, ${resent.en}${deleted > 0 ? `, and ${countNoun(deleted, "path")} that no longer existed ${deleted === 1 ? "was" : "were"} removed` : ""}.${downtime ? ` The agent was stopped for ${downtime.en}.` : ""}`,
    `agent 运行期间已预先复制：${precopy.keptFileCount} 个文件（${formatReceiptBytes(precopy.keptBytes)}）${pass1 ? `，用时${pass1.zh}` : ""}。停下后${resent.zh}${deleted > 0 ? `，删除了 ${deleted} 个已不存在的路径` : ""}。${downtime ? `agent 停了${downtime.zh}。` : ""}`,
  ];
}

function joinWithAnd(items: readonly string[], separator: string, lastSeparator: string): string {
  return items.length > 1 ? `${items.slice(0, -1).join(separator)}${lastSeparator}${items[items.length - 1]}` : items.join("");
}

function countNoun(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function formatCompletedReceiptBody(input: {
  sourceMachineName: string;
  targetMachineName: string;
  supportRef: string;
  summary: AgentMigrationTransferSummary | null;
  times?: AgentMigrationReceiptTimes;
}): string {
  const { summary } = input;
  if (!summary) {
    return [
      `Migration completed. Moved from ${input.sourceMachineName} to ${input.targetMachineName}.`,
      `Migration support ref: ${input.supportRef}.`,
      "Transfer details are unavailable for this legacy migration.",
      "The workspace moved successfully.",
      "工作区已迁移；该历史迁移没有记录传输明细。",
    ].join("\n");
  }
  const excluded = summary.excludedRegenerableByCategory;
  const moved = agentMigrationMovedTotals(summary);
  const keyEntries = [
    summary.keyWorkspaceEntries.memoryMdPresent ? "MEMORY.md" : null,
    summary.keyWorkspaceEntries.notesPresent ? "notes" : null,
  ].filter((entry): entry is string => entry !== null);
  const keyEntrySentence = keyEntries.length > 0
    ? ` ${keyEntries.join(" and ")} existed in the workspace and moved with it.`
    : "";
  const chineseKeyEntrySentence = keyEntries.length > 0
    ? `；其中原本存在的 ${keyEntries.join(" 和 ")} 已随工作区迁移。`
    : "。";

  const ignored = summary.excludedIgnored;
  const ignoredLargest = ignored?.largest.map((entry) => `${entry.path} (${formatReceiptBytes(entry.bytes)})`).join(", ");
  const ignoredSources = ignored ? describeIgnoredSources(summary.excludedIgnoredBySource) : null;
  // The source stops counting at the schema bound, so a count at the bound
  // (and the bytes counted with it) is a lower bound; so is one it marks
  // partial (it stopped sizing before it was done).
  const ignoredAtBound = ignored
    ? ignored.fileCount >= MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT || summary.excludedIgnoredPartial === true
    : false;
  const ignoredLines = ignored && ignoredSources
    ? [
      `Not moved, as listed in ${ignoredSources.files}: ${countNoun(ignored.count, "path")}${ignoredSources.breakdown}, ${ignoredAtBound ? "at least " : ""}${countNoun(ignored.fileCount, "file")} (${formatReceiptBytes(ignored.bytes)}${ignoredAtBound ? " or more" : ""})${ignoredLargest ? `; largest: ${ignoredLargest}` : ""}. The old workspace is archived on ${input.sourceMachineName} and kept for up to 7 days, so anything missing can be recovered from there.`,
      `按 ${ignoredSources.chineseFiles} 未迁移：${ignored.count} 个路径${ignoredSources.chineseBreakdown}，${ignoredAtBound ? "至少 " : ""}${ignored.fileCount} 个文件（${formatReceiptBytes(ignored.bytes)}${ignoredAtBound ? " 以上" : ""}）。旧工作区归档在 ${input.sourceMachineName} 上，最多保留 7 天，缺了可以从那里找回。`,
    ]
    : [];
  const unreadable = summary.skippedUnreadable;
  const unreadableNamed = unreadable ? `${unreadable.paths.join(", ")}${unreadable.count > unreadable.paths.length ? ", …" : ""}` : "";
  const unreadableLines = unreadable
    ? [
      `Not moved, because the source had no permission to read them: ${countNoun(unreadable.count, "path")} (${unreadableNamed}). They are still in the old workspace archived on ${input.sourceMachineName} for up to 7 days.`,
      `没有读取权限、未迁移：${unreadable.count} 个路径（${unreadableNamed}）。它们还在 ${input.sourceMachineName} 上归档的旧工作区里，最多保留 7 天。`,
    ]
    : [];

  return [
    `Migration completed. Moved from ${input.sourceMachineName} to ${input.targetMachineName}.`,
    `Migration support ref: ${input.supportRef}.`,
    `Moved ${moved.fileCount} files (${formatReceiptBytes(moved.bytes)}). Filtered ${summary.excludedRegenerableCount} regenerable entries: third-party dependencies ${excluded.thirdPartyDependencies}, caches ${excluded.caches}, build outputs ${excluded.buildArtifacts}, other regenerable files ${excluded.otherRegenerable}.`,
    ...describePrecopy(summary, input.times),
    ...ignoredLines,
    ...unreadableLines,
    // A two-pass bundle is pass 2 only: its largest paths are what was sent after the stop.
    ...describeIncludedLargest(summary.includedLargest, summary.precopy?.used === true),
    ...describeIgnoreLinesNotApplied(summary.ignoreLinesNotApplied),
    `The workspace moved successfully.${keyEntrySentence}`,
    `迁移过程中会过滤部分第三方依赖、缓存、构建产物等可重新生成的非关键文件；工作区已迁移${chineseKeyEntrySentence}`,
  ].join("\n");
}

/** One `key=value` field of a daemon wire message (`CODE:key=value:key=value`). */
export function wireValue(rawMessage: string, key: string): string | null {
  return rawMessage.match(new RegExp(`(?:^|:)${key}=([^:]*)`))?.[1] ?? null;
}

/** "path,n;path,n" with URI-encoded paths, as the source daemon reports them. */
export function parseWirePathList(encoded: string | null): Array<{ path: string; value: number }> {
  if (!encoded) return [];
  const entries: Array<{ path: string; value: number }> = [];
  for (const item of encoded.split(";").slice(0, 3)) {
    const separator = item.lastIndexOf(",");
    if (separator <= 0) continue;
    let path: string;
    try {
      path = decodeURIComponent(item.slice(0, separator));
    } catch {
      continue;
    }
    const value = Number(item.slice(separator + 1));
    if (path.length > 128 || /[\u0000-\u001f\u007f]/.test(path) || !Number.isSafeInteger(value) || value < 0) continue;
    entries.push({ path, value });
  }
  return entries;
}

/** The failed receipt's line when the failed migration was the agent's one retry. */
export const AGENT_MIGRATION_RETRY_ALSO_FAILED_LINE = "The automatic retry also failed; a person needs to start the next migration.";

/**
 * A workspace too big to move is the one failure the agent itself can act on.
 * State only what the source already measured while packing (no extra scan),
 * then the next step; which paths to remove is the agent's call.
 *
 * `sourceCapabilities` are the source Computer's migration capabilities when
 * known. A source advertising AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY
 * (1.0.63+) reads `.raftbackupignore` (1.0.62+), whose lines can also skip a
 * folder name at any depth, so that file is named; otherwise (older, or
 * unknown) the `.raftmigrateignore` every version reads.
 *
 * A source advertising AGENT_MIGRATION_AGENT_RETRY_CAPABILITY lets the
 * agent retry the migration itself, once (`raft migration retry`), so the
 * step ends with that, unless this failed migration already was that retry
 * (`retry.isRetry`): then a person starts the next one. Missing capabilities
 * keep the wording every version supports.
 */
export function formatAgentMigrationWorkspaceSizeLines(
  rawMessage: string | null | undefined,
  sourceCapabilities?: readonly string[] | null,
  retry?: { isRetry: boolean; targetMachineName: string } | null,
): string[] {
  if (!rawMessage) return [];
  let measured: string;
  let largest: string;
  let largestLabel = "Largest";
  if (rawMessage.startsWith("MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED:")) {
    const entryCount = Number(wireValue(rawMessage, "entryCount"));
    const maxEntries = Number(wireValue(rawMessage, "maxEntries"));
    if (!Number.isSafeInteger(entryCount) || !Number.isSafeInteger(maxEntries) || maxEntries <= 0) return [];
    measured = `The workspace has ${entryCount} files and folders; the limit is ${maxEntries}.`;
    largest = parseWirePathList(wireValue(rawMessage, "topPathCounts"))
      .map((entry) => `${entry.path} (${entry.value})`)
      .join(", ");
  } else if (rawMessage.startsWith("MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:")) {
    const actualBytes = Number(wireValue(rawMessage, "actualBytes"));
    const maxBytes = Number(wireValue(rawMessage, "maxBytes"));
    if (!Number.isSafeInteger(actualBytes) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return [];
    // The source stops packing at the limit, so actualBytes is a lower bound.
    measured = `The workspace is over the ${formatReceiptBytes(maxBytes)} limit.`;
    // Path sizes are uncompressed; the limit applies to the compressed bundle.
    largestLabel = "Largest, before compression";
    largest = parseWirePathList(wireValue(rawMessage, "topEntries"))
      .map((entry) => `${entry.path} (${formatReceiptBytes(entry.value)})`)
      .join(", ");
  } else {
    return [];
  }
  const trim = sourceCapabilities?.includes(AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY)
    ? "To move it, delete what you no longer need or list it in .raftbackupignore (listed paths are not moved; a `**/<name>` line skips every folder with that name)"
    : "To move it, delete what you no longer need or list it in .raftmigrateignore (listed paths are not moved)";
  const nextStep = retry?.isRetry
    ? `${trim}. ${AGENT_MIGRATION_RETRY_ALSO_FAILED_LINE}`
    : retry && sourceCapabilities?.includes(AGENT_MIGRATION_AGENT_RETRY_CAPABILITY)
      ? `${trim}, then run \`raft migration retry\` (once; it moves you to ${retry.targetMachineName} again).`
      : `${trim}, then ask for the migration to be retried.`;
  return [
    largest ? `${measured} ${largestLabel}: ${largest}.` : measured,
    nextStep,
  ];
}

/**
 * The source had no permission to read MEMORY.md, notes/ or the workspace
 * (MIGRATION_WORKSPACE_KEY_PATH_UNREADABLE:path=<URI-encoded>). Retrying
 * without fixing the permission fails the same way, so say which path.
 */
export function formatAgentMigrationKeyPathUnreadableLines(rawMessage: string | null | undefined): string[] {
  if (!rawMessage?.startsWith("MIGRATION_WORKSPACE_KEY_PATH_UNREADABLE:")) return [];
  let unreadable: string;
  try {
    unreadable = decodeURIComponent(wireValue(rawMessage, "path") ?? "");
  } catch {
    return [];
  }
  if (!unreadable || unreadable.length > 256 || /[\u0000-\u001f\u007f]/.test(unreadable)) return [];
  const shown = unreadable === "." ? "the workspace folder" : unreadable;
  const chineseShown = unreadable === "." ? "工作区目录" : unreadable;
  return [
    `The source had no permission to read ${shown}. MEMORY.md and notes/ always move with the agent, so the migration stopped instead of leaving it behind. Make it readable by the agent's user (for example with chown or chmod), then start the migration again.`,
    `源电脑没有权限读取 ${chineseShown}。MEMORY.md 和 notes/ 必须随 agent 一起迁移，所以迁移停止了，没有把它留下。请让 agent 的用户能读取它（比如用 chown 或 chmod），再重新开始迁移。`,
  ];
}

/**
 * The target Computer had too little free disk for the workspace plus the
 * headroom (MIGRATION_TARGET_DISK_FULL, #wg-agent-migration:#30). The source
 * checked before it stopped the agent; a person frees space or picks another target.
 */
export function formatAgentMigrationTargetDiskFullLines(
  rawMessage: string | null | undefined,
  targetMachineName: string,
): string[] {
  const shortfall = parseAgentMigrationTargetDiskShortfall({ rawMessage });
  if (!shortfall) return [];
  const available = formatAgentMigrationDiskBytes(shortfall.availableBytes);
  const required = formatAgentMigrationDiskBytes(shortfall.requiredBytes);
  return [
    `${targetMachineName} has ${available} free; this move needs at least ${required} (the workspace plus room to work there), so it stopped before you were stopped. Ask a person to free disk space there or to move you to another computer.`,
    `${targetMachineName} 只有 ${available} 可用空间，这次迁移至少需要 ${required}（工作区加上在那里工作所需的空间），所以在你被停止之前就终止了。请让人在那台电脑上释放磁盘空间，或者把你迁移到另一台电脑。`,
  ];
}

export function formatAgentMigrationTerminalReceipt(input: {
  kind: Exclude<AgentMigrationReceiptKind, "completed">;
  sourceMachineName: string;
  targetMachineName: string;
  supportRef: string;
  reason?: string | null;
  /** Raw daemon error message; only workspace-size failures add lines from it. */
  detail?: string | null;
  /** The source Computer's migration capabilities, when known (whether a size failure offers the agent's own retry). */
  sourceCapabilities?: readonly string[] | null;
  /** The failed migration was the agent's own retry (retry_of_migration_id set): there is no retry left. */
  isRetry?: boolean;
  needsAttention?: boolean;
  /** Whether the agent had already been moved to the target when the migration ended. */
  flipped?: boolean;
}): string {
  const direction = `from ${input.sourceMachineName} to ${input.targetMachineName}`;
  const reason = input.reason ? ` Reason: ${input.reason}.` : "";
  // The agent will most likely be asked what happened, so say where it is now.
  const placement = input.flipped
    ? `Your workspace is now on ${input.targetMachineName}.`
    : `You are still on ${input.sourceMachineName}; your workspace there was not changed.`;
  if (input.kind === "canceled") {
    const cleanup = input.needsAttention
      ? " Background cleanup still needs attention, but this canceled migration no longer blocks new work."
      : " Background cleanup will continue independently if any cleanup acknowledgement is still missing.";
    return [
      `Migration canceled. The migration ${direction} has been stopped.`,
      `Migration support ref: ${input.supportRef}.${reason}${cleanup}`,
      "You can continue once the next task reaches this agent; this canceled migration is no longer the active gate.",
    ].join("\n");
  }
  if (input.kind === "aborted") {
    return [
      `Migration aborted. The migration ${direction} ran out of time and was stopped.`,
      placement,
      `Migration support ref: ${input.supportRef}.${reason}`,
      "This migration is no longer the active gate; messages held during it are delivered normally again.",
    ].join("\n");
  }
  const sizeLines = formatAgentMigrationWorkspaceSizeLines(input.detail, input.sourceCapabilities, {
    isRetry: input.isRetry === true,
    targetMachineName: input.targetMachineName,
  });
  const keyPathLines = formatAgentMigrationKeyPathUnreadableLines(input.detail);
  const targetDiskLines = formatAgentMigrationTargetDiskFullLines(input.detail, input.targetMachineName);
  return [
    `Migration failed. The migration ${direction} did not complete.`,
    placement,
    `Migration support ref: ${input.supportRef}.${reason}`,
    ...keyPathLines,
    ...targetDiskLines,
    ...(sizeLines.length > 0 ? sizeLines : input.isRetry ? [AGENT_MIGRATION_RETRY_ALSO_FAILED_LINE] : []),
    "This migration has ended; a new migration can be started separately.",
  ].join("\n");
}

async function enqueueAgentMigrationReceipt(
  executor: DatabaseExecutor,
  migration: typeof agentMigrations.$inferSelect,
  receiptKind: AgentMigrationReceiptKind,
  content: string,
  now: Date,
  hooks: AgentMigrationReceiptEnqueueHooks = {},
): Promise<typeof messages.$inferSelect> {
  // A batch's move ended (every terminal state writes its receipt here): its executor moves on (#wg-agent-migration:#31).
  if (migration.batchId) kickAgentMigrationBatches();
  // A hosted target has no machine name; the receipt text already names it.
  if (
    !migration.receiptChannelId
    || !migration.sourceMachineNameSnapshot
    || (migration.targetKind === "computer" && !migration.targetMachineNameSnapshot)
  ) {
    throw new Error("MIGRATION_RECEIPT_CONTEXT_MISSING");
  }

  const surface = await resolveAgentMigrationReceiptSurface(executor, migration);
  const channel = surface?.channel;
  if (!channel || channel.type !== "dm") {
    throw new Error("MIGRATION_RECEIPT_SURFACE_INVALID");
  }

  const [surfaceShape] = await executor.select({
    agentCount: sql<number>`(SELECT count(*)::int FROM channel_agents WHERE channel_id = ${channel.id})`,
    exactAgentCount: sql<number>`(SELECT count(*)::int FROM channel_agents WHERE channel_id = ${channel.id} AND agent_id = ${migration.agentId})`,
    humanCount: sql<number>`(SELECT count(*)::int FROM channel_humans WHERE channel_id = ${channel.id})`,
  })
    .from(channels)
    .where(eq(channels.id, channel.id))
    .limit(1);
  if (
    !surfaceShape
    || surfaceShape.agentCount !== 1
    || surfaceShape.exactAgentCount !== 1
    || surfaceShape.humanCount !== 0
  ) {
    throw new Error("MIGRATION_RECEIPT_SURFACE_AUDIENCE_INVALID");
  }

  const [existing] = await executor.select()
    .from(agentMigrationReceiptOutbox)
    .where(and(
      eq(agentMigrationReceiptOutbox.migrationId, migration.id),
      eq(agentMigrationReceiptOutbox.receiptKind, receiptKind),
    ))
    .limit(1);
  if (existing) {
    const [existingMessage] = await executor.select().from(messages).where(eq(messages.id, existing.messageId)).limit(1);
    if (!existingMessage) throw new Error("MIGRATION_RECEIPT_MESSAGE_MISSING");
    return existingMessage;
  }

  const [message] = await insertMessageBody(executor, {
    id: randomUUID(),
    channelId: channel.id,
    senderType: "user",
    senderId: "system",
    messageType: "system",
    content,
    searchText: content,
    // notify-exclude: the migrated agent IS the intended reader and must see
    // this unread, so no causalActor (writing it would born-read-exclude them).
    systemSubtype: `agent.migration_${receiptKind}_receipt`,
    createdAt: now,
    updatedAt: now,
  }).returning();

  await recordInboxFactsForPersistedMessages([message], {
    inboxFactPolicy: {
      mode: "record",
      producer: `agent.migration_${receiptKind}_receipt`,
      reason: `Authoritative migration ${receiptKind} state is durable agent-visible activity`,
    },
    executor,
    channel,
  });
  await hooks.beforeOutboxInsert?.();
  await executor.insert(agentMigrationReceiptOutbox).values({
    migrationId: migration.id,
    receiptKind,
    serverId: migration.serverId,
    agentId: migration.agentId,
    channelId: channel.id,
    messageId: message.id,
    status: "pending",
    createdAt: now,
    updatedAt: now,
  });
  return message;
}

// A hosted target has no machine name; receipts name the destination instead.
const HOSTED_TARGET_RECEIPT_NAME = "the cloud";

/**
 * The failure reason of a hosted migration undone after the switch because the
 * provider never created the agent: the agent is back on its Computer, so its
 * receipt must not say the workspace moved.
 */
export const HOSTED_MIGRATION_NOT_CREATED_REASON = "HOSTED_AGENT_NOT_CREATED";

const HOSTED_SKIP_REASON_LABELS: Record<AgentMigrationHostedSkipReason, string> = {
  symlink: "symbolic links",
  git: "git data",
  raft_state: "Raft state files",
  path_rule: "excluded paths",
  reserved: "reserved names",
  file_too_large: "files over the per-file limit",
  not_text: "non-text files",
  over_budget: "files past the size budget",
  provider_rejected: "files the cloud refused (e.g. credential-like)",
};

export function formatHostedMigrationCompletedReceipt(input: {
  sourceMachineName: string;
  supportRef: string;
  summary: AgentMigrationHostedImportSummary | null;
  /** The source copy has not been archived yet (cleanup continues in the background). */
  sourceCleanupPending?: boolean;
}): string {
  const { summary } = input;
  const skipped = summary?.skipped.filter((group) => group.count > 0) ?? [];
  const skippedLines = skipped.length > 0
    ? [
      `Not brought over: ${skipped.map((group) => {
        // A file name can hold a newline, `*` or `_`: quoted like the paths of the other receipt (describeIncludedLargest), it stays one line and is not read as markdown.
        const examples = group.largestPaths.length > 0 ? ` (e.g. ${group.largestPaths.slice(0, 3).map((path) => JSON.stringify(path)).join(", ")})` : "";
        return `${group.count} ${HOSTED_SKIP_REASON_LABELS[group.reason]}, ${formatReceiptBytes(group.bytes)}${examples}`;
      }).join("; ")}.`,
      `The old workspace is archived on ${input.sourceMachineName} and kept for up to 7 days, so anything missing can be recovered from there.`,
    ]
    : [];
  const cleanupLine = input.sourceCleanupPending
    ? `The old copy on ${input.sourceMachineName} is still being cleaned up in the background; this does not affect the agent.`
    : null;
  return [
    `Migration completed. Moved from ${input.sourceMachineName} to the cloud; you now run as a cloud agent.`,
    `Migration support ref: ${input.supportRef}.`,
    summary
      ? `Brought over ${summary.importedFileCount} files (${formatReceiptBytes(summary.importedBytes)}).`
      : "The workspace files were brought over.",
    ...skippedLines,
    `Your session context from ${input.sourceMachineName} did not come over; pick up from MEMORY.md and notes/.`,
    "GitHub needs to be reconnected once for this agent. MCP connections are unchanged.",
    cleanupLine,
    "已迁移到云端：会话上下文没有带过来，请从 MEMORY.md 和 notes/ 继续；GitHub 需要重新连接一次。",
  ].filter((line): line is string => line !== null).join("\n");
}

function receiptTargetName(migration: typeof agentMigrations.$inferSelect): string {
  return migration.targetMachineNameSnapshot ?? HOSTED_TARGET_RECEIPT_NAME;
}

export async function enqueueAgentMigrationCompletedReceipt(
  executor: DatabaseExecutor,
  migration: typeof agentMigrations.$inferSelect,
  now: Date,
  hooks: AgentMigrationReceiptEnqueueHooks = {},
  /** agentMigrationMoveTimes(migration), from the caller (agentMigrationService imports this module). */
  times?: AgentMigrationReceiptTimes,
): Promise<typeof messages.$inferSelect> {
  if (migration.state !== "completed") throw new Error("MIGRATION_RECEIPT_NOT_COMPLETED");
  if (migration.targetKind === "hosted") throw new Error("MIGRATION_RECEIPT_HOSTED_NEEDS_SUMMARY");
  const nearCap = agentMigrationNearCapUse(migration);
  const content = formatAgentMigrationCompletedReceipt({
    sourceMachineName: migration.sourceMachineNameSnapshot,
    targetMachineName: receiptTargetName(migration),
    supportRef: migration.supportRef,
    summary: migration.transferSummary,
    sourceCleanupPending: !migration.sourceWorkspaceArchivedAt,
    nearCap,
    ...(times ? { times } : {}),
  });
  const message = await enqueueAgentMigrationReceipt(executor, migration, "completed", content, now, hooks);
  // Only when the stored receipt carries the warning: a receipt written
  // earlier without it (a replay) gets no notice the agent was never told about.
  if (nearCap && message.content === content) {
    await notifyStarterOfAgentMigrationNearCap(executor, migration, nearCap);
  }
  return message;
}

/** The completed receipt of a hosted migration: what came over, what did not, and what to redo. */
export async function enqueueHostedAgentMigrationCompletedReceipt(
  executor: DatabaseExecutor,
  migration: typeof agentMigrations.$inferSelect,
  summary: AgentMigrationHostedImportSummary | null,
  now: Date,
  hooks: AgentMigrationReceiptEnqueueHooks = {},
): Promise<typeof messages.$inferSelect> {
  if (migration.state !== "completed" || migration.targetKind !== "hosted") throw new Error("MIGRATION_RECEIPT_NOT_COMPLETED");
  return enqueueAgentMigrationReceipt(
    executor,
    migration,
    "completed",
    formatHostedMigrationCompletedReceipt({
      sourceMachineName: migration.sourceMachineNameSnapshot,
      supportRef: migration.supportRef,
      summary,
      sourceCleanupPending: !migration.sourceWorkspaceArchivedAt,
    }),
    now,
    hooks,
  );
}

export async function enqueueAgentMigrationCanceledReceipt(
  executor: DatabaseExecutor,
  migration: typeof agentMigrations.$inferSelect,
  now: Date,
  hooks: AgentMigrationReceiptEnqueueHooks = {},
): Promise<typeof messages.$inferSelect> {
  if (migration.state !== "canceled_pre_flip" && migration.state !== "canceled_post_flip") {
    throw new Error("MIGRATION_RECEIPT_NOT_CANCELED");
  }
  return enqueueAgentMigrationReceipt(
    executor,
    migration,
    "canceled",
    formatAgentMigrationTerminalReceipt({
      kind: "canceled",
      sourceMachineName: migration.sourceMachineNameSnapshot,
      targetMachineName: receiptTargetName(migration),
      supportRef: migration.supportRef,
      reason: migration.cancelReason,
      needsAttention: Boolean(migration.cancelNeedsAttentionAt),
    }),
    now,
    hooks,
  );
}

export async function enqueueAgentMigrationFailedReceipt(
  executor: DatabaseExecutor,
  migration: typeof agentMigrations.$inferSelect,
  now: Date,
  hooks: AgentMigrationReceiptEnqueueHooks = {},
  /** The source Computer's migration capabilities, when the caller has them; missing keeps the wording every version supports. */
  sourceCapabilities?: readonly string[] | null,
): Promise<typeof messages.$inferSelect> {
  if (migration.state !== "failed") throw new Error("MIGRATION_RECEIPT_NOT_FAILED");
  // The agent's own retry failed too: its starter hears it (the receipt is the agent's).
  if (migration.retryOfMigrationId) await notifyStarterOfAgentMigrationRetry(migration, "failed", executor);
  return enqueueAgentMigrationReceipt(
    executor,
    migration,
    "failed",
    formatAgentMigrationTerminalReceipt({
      kind: "failed",
      sourceMachineName: migration.sourceMachineNameSnapshot,
      targetMachineName: receiptTargetName(migration),
      supportRef: migration.supportRef,
      reason: migration.failureReason ?? migration.transportErrorCode,
      detail: migration.transportErrorMessage,
      sourceCapabilities,
      isRetry: migration.retryOfMigrationId !== null,
      // A hosted switch undone because the provider never created the agent
      // leaves it on its Computer, as before the switch.
      flipped: migration.flippedAt !== null && migration.failureReason !== HOSTED_MIGRATION_NOT_CREATED_REASON,
    }),
    now,
    hooks,
  );
}

/**
 * Deadline aborts used to end silently: the agent never learned its migration
 * stopped. Unlike the other terminal receipts this one is not a DB-enforced
 * precondition of the state change (callers enqueue it best-effort), so an
 * abort can never be blocked by a missing receipt surface.
 */
export async function enqueueAgentMigrationAbortedReceipt(
  executor: DatabaseExecutor,
  migration: typeof agentMigrations.$inferSelect,
  now: Date,
  hooks: AgentMigrationReceiptEnqueueHooks = {},
): Promise<typeof messages.$inferSelect> {
  if (migration.state !== "aborted") throw new Error("MIGRATION_RECEIPT_NOT_ABORTED");
  return enqueueAgentMigrationReceipt(
    executor,
    migration,
    "aborted",
    formatAgentMigrationTerminalReceipt({
      kind: "aborted",
      sourceMachineName: migration.sourceMachineNameSnapshot,
      targetMachineName: receiptTargetName(migration),
      supportRef: migration.supportRef,
      reason: migration.abortReason,
      flipped: migration.flippedAt !== null,
    }),
    now,
    hooks,
  );
}

/**
 * Deliver pending receipt rows. The receipt message is already persisted
 * (unread for the agent), so delivery is only a nudge:
 * - rows whose agent's computer is offline are skipped without spending an
 *   attempt; seeing the computer offline also resets earlier failures, so a
 *   backed-off or parked row gets a fresh budget once the computer is back;
 * - a failed attempt backs off exponentially (agentMigrationReceiptRetryDelayMs,
 *   from updated_at and attempt_count, no schedule column);
 * - after AGENT_MIGRATION_RECEIPT_MAX_ATTEMPTS failures the row stays pending
 *   but parked (not attempted) and onRetryExhausted reports it once.
 */
export async function drainAgentMigrationReceiptOutbox(input: {
  io: SocketServer;
  orchestrator: AgentOrchestrator;
  batchSize?: number;
  now?: Date;
  staleLeaseMs?: number;
  afterBroadcast?: (messageId: string) => void | Promise<void>;
  onRetryExhausted?: (row: AgentMigrationReceiptRetryExhaustion) => void;
}): Promise<{ attempted: number; sent: number; failed: number }> {
  const db = getDb();
  const now = input.now ?? currentDate();
  const staleLockedAt = new Date(now.getTime() - (input.staleLeaseMs ?? DEFAULT_STALE_LEASE_MS));
  const batchSize = input.batchSize ?? DEFAULT_BATCH_SIZE;
  const scanned = await db.select({ row: agentMigrationReceiptOutbox, machineId: agents.machineId, runtime: agents.runtime })
    .from(agentMigrationReceiptOutbox)
    .leftJoin(agents, eq(agents.id, agentMigrationReceiptOutbox.agentId))
    .where(or(
      eq(agentMigrationReceiptOutbox.status, "pending"),
      and(
        eq(agentMigrationReceiptOutbox.status, "processing"),
        lt(agentMigrationReceiptOutbox.lockedAt, staleLockedAt),
      ),
    ))
    .orderBy(asc(agentMigrationReceiptOutbox.createdAt))
    .limit(DRAIN_SCAN_LIMIT);

  const machineStatus = new Map<string, Promise<"online" | "offline" | "unknown">>();
  const statusOf = (machineId: string | null) => {
    if (!machineId) return Promise.resolve("offline" as const);
    let status = machineStatus.get(machineId);
    if (!status) {
      status = input.orchestrator.getMachineStatus(machineId).catch(() => "unknown" as const);
      machineStatus.set(machineId, status);
    }
    return status;
  };

  const candidates: Array<typeof agentMigrationReceiptOutbox.$inferSelect> = [];
  // An agent that moved to Raft hosted has no Computer: the provider receives
  // its messages (and holds them until its workspace import lands).
  const hostedAgentIds = new Set<string>();
  for (const { row, machineId, runtime } of scanned) {
    const hosted = !machineId && runtime === EXTERNAL_AGENT_RUNTIME_ID;
    if (hosted) hostedAgentIds.add(row.agentId);
    const status = hosted ? "online" : await statusOf(machineId);
    if (status === "offline") {
      if (row.attemptCount > 0) {
        // Failures while the computer is gone say nothing about delivery once
        // it is back: start the budget over (one write, then the row is idle).
        await db.update(agentMigrationReceiptOutbox)
          .set({ status: "pending", attemptCount: 0, lockedAt: null, updatedAt: now })
          .where(and(
            eq(agentMigrationReceiptOutbox.id, row.id),
            eq(agentMigrationReceiptOutbox.status, row.status),
            eq(agentMigrationReceiptOutbox.attemptCount, row.attemptCount),
          ));
      }
      continue;
    }
    if (status !== "online") continue;
    if (row.attemptCount >= AGENT_MIGRATION_RECEIPT_MAX_ATTEMPTS) continue;
    if (
      row.status === "pending"
      && now.getTime() < row.updatedAt.getTime() + agentMigrationReceiptRetryDelayMs(row.attemptCount)
    ) {
      continue;
    }
    candidates.push(row);
    if (candidates.length >= batchSize) break;
  }

  let attempted = 0;
  let sent = 0;
  let failed = 0;
  for (const candidate of candidates) {
    const [claimed] = await db.update(agentMigrationReceiptOutbox)
      .set({
        status: "processing",
        lockedAt: now,
        attemptCount: sql`${agentMigrationReceiptOutbox.attemptCount} + 1`,
        updatedAt: now,
      })
      .where(and(
        eq(agentMigrationReceiptOutbox.id, candidate.id),
        // Unchanged since the scan: no other drainer attempted it meanwhile.
        eq(agentMigrationReceiptOutbox.attemptCount, candidate.attemptCount),
        or(
          eq(agentMigrationReceiptOutbox.status, "pending"),
          and(
            eq(agentMigrationReceiptOutbox.status, "processing"),
            lt(agentMigrationReceiptOutbox.lockedAt, staleLockedAt),
          ),
        ),
      ))
      .returning();
    if (!claimed) continue;
    attempted += 1;

    try {
      const [message] = await db.select().from(messages).where(eq(messages.id, claimed.messageId)).limit(1);
      if (!message) throw new Error("MIGRATION_RECEIPT_MESSAGE_MISSING");
      await broadcastSystemMessage(input.io, input.orchestrator, claimed.channelId, message.content, {
        inboxFactPolicy: {
          mode: "record",
          producer: `agent.migration_${claimed.receiptKind}_receipt`,
          reason: "Durable facts were committed with the migration completion transaction",
        },
        persistedMessage: message,
        targetAgentIds: [claimed.agentId],
        // A daemon acknowledges its queue; the hosted provider is reached by
        // its own push outbox, so there is no queue receipt to wait for.
        awaitAgentDelivery: !hostedAgentIds.has(claimed.agentId),
        bypassAgentMute: true,
        agentDeliveryOptions: {
          intrinsic: true,
          requireQueueReceipt: !hostedAgentIds.has(claimed.agentId),
        },
      });
      await input.afterBroadcast?.(message.id);
      await db.update(agentMigrationReceiptOutbox)
        .set({ status: "sent", sentAt: now, lockedAt: null, lastError: null, updatedAt: now })
        .where(and(
          eq(agentMigrationReceiptOutbox.id, claimed.id),
          eq(agentMigrationReceiptOutbox.status, "processing"),
        ));
      sent += 1;
    } catch (error) {
      const lastError = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      const [released] = await db.update(agentMigrationReceiptOutbox)
        .set({
          status: "pending",
          lockedAt: null,
          lastError,
          updatedAt: now,
        })
        .where(and(
          eq(agentMigrationReceiptOutbox.id, claimed.id),
          eq(agentMigrationReceiptOutbox.status, "processing"),
        ))
        .returning();
      failed += 1;
      if (released && released.attemptCount >= AGENT_MIGRATION_RECEIPT_MAX_ATTEMPTS) {
        input.onRetryExhausted?.({
          outboxId: released.id,
          migrationId: released.migrationId,
          receiptKind: released.receiptKind,
          attemptCount: released.attemptCount,
          lastError,
        });
      }
    }
  }
  return { attempted, sent, failed };
}

export function startAgentMigrationReceiptOutboxWorker(input: {
  io: SocketServer;
  orchestrator: AgentOrchestrator;
  intervalMs?: number;
  batchSize?: number;
  observability?: AgentMigrationWorkerObservability;
  drainOutbox?: typeof drainAgentMigrationReceiptOutbox;
}): { stop(): void } {
  let stopped = false;
  let running = false;
  const observability = input.observability ?? createAgentMigrationWorkerObservability({
    worker: "receipt_outbox",
  });
  const drainOutbox = input.drainOutbox ?? drainAgentMigrationReceiptOutbox;
  observability.startup();
  const ready = primaryJobReady();
  const drain = async () => {
    if (!ready()) return;
    if (stopped || running) return;
    running = true;
    try {
      const result = await drainOutbox({
        io: input.io,
        orchestrator: input.orchestrator,
        batchSize: input.batchSize,
        onRetryExhausted: (row) => observability.receiptRetryExhausted?.(row),
      });
      observability.drain(classifyAgentMigrationReceiptDrain(result));
    } catch (error) {
      observability.drain("failed", error);
      console.error("[AgentMigrationReceipt] Failed to drain outbox:", error);
    } finally {
      running = false;
    }
  };
  const timer = setClockInterval(() => void drain(), input.intervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  if (typeof timer === "object" && timer && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
  void drain();
  return {
    stop() {
      stopped = true;
      clearInterval(timer as ReturnType<typeof setInterval>);
    },
  };
}
