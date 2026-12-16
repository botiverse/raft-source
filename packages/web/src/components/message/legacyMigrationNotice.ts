// A migration starter notice written before the system-notice contract
// (#proj-mobile:#644): kinds agent.migration_{completed,failed,canceled}_starter_notice
// stored their text in two languages and no metadata, always as exactly three
// lines: the English line, the Chinese line, then
// "Migration support ref / 迁移支持编号: <ref>". A reader sees the line in
// their language and the ref under its label from the system-notice copy
// table, instead of both languages at once.
//
// This is a check of that fixed shape, not a reading of its words: anything
// that is not exactly that shape (another line count, another last line, a
// row with metadata, another subtype) reads null and shows its content.
// Newer notices carry system-notice metadata (SystemNoticeText) instead.

import { systemNoticeLine, systemNoticeLineText } from "@botiverse/raft-shared";

const SUPPORT_LINE_PREFIX = "Migration support ref / ";
const REF_SEPARATOR = ": ";
const LEGACY_SUBTYPES: ReadonlySet<string> = new Set([
  "agent.migration_completed_starter_notice",
  "agent.migration_failed_starter_notice",
  "agent.migration_canceled_starter_notice",
]);

export interface LegacyMigrationNotice {
  english: string;
  chinese: string;
  supportRef: string;
}

/** The row's lines when it is a legacy bilingual migration notice; null for anything else. */
export function readLegacyMigrationNotice(message: { content: unknown; actionMetadata?: unknown; systemSubtype?: unknown }): LegacyMigrationNotice | null {
  const { content, actionMetadata, systemSubtype } = message;
  if (typeof content !== "string") return null;
  // Those rows were written with no metadata (an empty object at most).
  if (actionMetadata != null && (typeof actionMetadata !== "object" || Object.keys(actionMetadata).length > 0)) return null;
  // When the row says what wrote it, it must be one of the three.
  if (typeof systemSubtype === "string" && !LEGACY_SUBTYPES.has(systemSubtype)) return null;
  const lines = content.split("\n");
  if (lines.length !== 3) return null;
  const [english, chinese, support] = lines as [string, string, string];
  if (!english.trim() || !chinese.trim() || !support.startsWith(SUPPORT_LINE_PREFIX)) return null;
  const at = support.lastIndexOf(REF_SEPARATOR);
  if (at < SUPPORT_LINE_PREFIX.length) return null;
  const supportRef = support.slice(at + REF_SEPARATOR.length).trim();
  if (!supportRef) return null;
  return { english, chinese, supportRef };
}

/**
 * The notice in `locale`: the Chinese line for a Chinese reader (Simplified
 * and Traditional alike: the row has only Simplified), else the English
 * line; then the support ref under its label in the reader's language.
 */
export function legacyMigrationNoticeText(notice: LegacyMigrationNotice, locale: string): string {
  const line = locale.toLowerCase().startsWith("zh") ? notice.chinese : notice.english;
  const ref = systemNoticeLineText(systemNoticeLine("systemNotice.migration.supportRef", { ref: notice.supportRef }), locale);
  return [line, ref].join("\n");
}
