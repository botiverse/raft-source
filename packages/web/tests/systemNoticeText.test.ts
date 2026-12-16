// A generic system notice (shared systemNotice.ts) in a person's timeline: the
// row's own lines in the reader's language, references by the name the reader
// knows, durations and times formatted for them; anything unreadable is left
// to the stored English (readSystemNotice returns null, MessageItem shows content).
import assert from "node:assert/strict";
import { test } from "vitest";
import { readSystemNotice, systemNoticeLine, systemNoticeMetadata } from "@botiverse/raft-shared";

import { systemNoticeText } from "../src/components/message/systemNoticeCopy";

const AGENT = { kind: "agent" as const, id: "3f2a1c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b", fallback: "Ada" };
const UTC = { timeZone: "UTC", timeFormat: "24h" as const, locale: "en" };

const NOTICE = systemNoticeMetadata([
  systemNoticeLine("systemNotice.migration.completed.toComputerIn", { agent: AGENT, source: "Old Box", target: "New Box", duration: { type: "duration", ms: 16 * 60_000 } }),
  systemNoticeLine("systemNotice.migration.supportRef", { ref: "mig_ref" }),
]);

test("each line in the reader's language, the agent by the name they know it by", () => {
  const stored = readSystemNotice(JSON.parse(JSON.stringify(NOTICE)));
  assert.ok(stored);
  assert.equal(systemNoticeText(stored, "zh-cn", UTC), "迁移完成：Ada 已从 Old Box 迁移到 New Box，用时 16分钟。\n迁移支持编号：mig_ref");
  assert.equal(systemNoticeText(stored, "en", UTC, () => "Ada Lovelace"), "Migration completed: Ada Lovelace moved from Old Box to New Box in 16 minutes.\nMigration support ref: mig_ref");
  assert.equal(systemNoticeText(stored, "ko", UTC), "이전 완료: Ada이(가) Old Box에서 New Box(으)로 이동했어요. 소요 시간: 16분.\n이전 지원 참조 번호: mig_ref");
});

test("a locale the line lacks reads English; a time is in the reader's time zone", () => {
  const notice = readSystemNotice({
    kind: "system-notice",
    version: 1,
    lines: [{ key: "systemNotice.test.time", text: { en: "Resets at {at}." }, params: { at: { type: "time", epochMs: Date.UTC(2026, 10, 24, 15, 30) } } }],
  });
  assert.ok(notice);
  assert.match(systemNoticeText(notice, "ja", { timeZone: "Asia/Shanghai", timeFormat: "24h", locale: "en" }), /^Resets at .*23:30.*\.$/);
});

test("metadata this reader cannot read is not a notice (the row shows its content)", () => {
  assert.equal(readSystemNotice({ ...NOTICE, version: 2 }), null);
  assert.equal(readSystemNotice({ ...NOTICE, lines: [{ key: "systemNotice.x", text: { en: "{missing}" } }] }), null);
  assert.equal(readSystemNotice(null), null);
  assert.equal(readSystemNotice({ kind: "delivery-hold-notice", version: 1 }), null);
});
