// An older migration starter notice (#proj-mobile:#644): three lines, English,
// Chinese, then the support ref, and no metadata. The reader sees their line
// and the ref under its label; anything not exactly that shape keeps its content.
import assert from "node:assert/strict";

import { legacyMigrationNoticeText, readLegacyMigrationNotice } from "../src/components/message/legacyMigrationNotice";

const EN = "Migration completed: Ada moved from Old Box to New Box, in 16 minutes.";
const ZH = "迁移完成：Ada 已从 Old Box 迁移到 New Box，用时16分钟。";
const SUPPORT = "Migration support ref / 迁移支持编号: mig_7Kq2";
const CONTENT = [EN, ZH, SUPPORT].join("\n");

test("the exact three-line shape reads as the reader's line and a localized support ref", () => {
  const notice = readLegacyMigrationNotice({ content: CONTENT });
  assert.deepEqual(notice, { english: EN, chinese: ZH, supportRef: "mig_7Kq2" });
  assert.equal(legacyMigrationNoticeText(notice!, "zh-cn"), `${ZH}\n迁移支持编号：mig_7Kq2`);
  // Traditional Chinese reads the Simplified line (the row has no other), its label its own.
  assert.equal(legacyMigrationNoticeText(notice!, "zh-tw"), `${ZH}\n遷移支援編號：mig_7Kq2`);
  assert.equal(legacyMigrationNoticeText(notice!, "en"), `${EN}\nMigration support ref: mig_7Kq2`);
  assert.equal(legacyMigrationNoticeText(notice!, "ja"), `${EN}\n移行サポート番号：mig_7Kq2`);
});

test("the row's own subtype, when it has one, must be a starter notice; empty metadata is no metadata", () => {
  for (const kind of ["completed", "failed", "canceled"]) {
    assert.ok(readLegacyMigrationNotice({ content: CONTENT, systemSubtype: `agent.migration_${kind}_starter_notice` }));
  }
  assert.ok(readLegacyMigrationNotice({ content: CONTENT, actionMetadata: null }));
  assert.ok(readLegacyMigrationNotice({ content: CONTENT, actionMetadata: {} }));
});

test("near misses keep their content", () => {
  const near: Array<[string, Parameters<typeof readLegacyMigrationNotice>[0]]> = [
    ["two lines", { content: [EN, SUPPORT].join("\n") }],
    ["four lines", { content: [EN, ZH, SUPPORT, "extra"].join("\n") }],
    ["trailing newline", { content: `${CONTENT}\n` }],
    ["support line not last", { content: [EN, SUPPORT, ZH].join("\n") }],
    ["another last line", { content: [EN, ZH, "Support ref: mig_7Kq2"].join("\n") }],
    ["support prefix without a ref", { content: [EN, ZH, "Migration support ref / 迁移支持编号:"].join("\n") }],
    ["empty ref", { content: [EN, ZH, "Migration support ref / 迁移支持编号: "].join("\n") }],
    ["empty English line", { content: ["", ZH, SUPPORT].join("\n") }],
    ["empty Chinese line", { content: [EN, " ", SUPPORT].join("\n") }],
    ["metadata", { content: CONTENT, actionMetadata: { kind: "system-notice", version: 1, lines: [] } }],
    ["another subtype", { content: CONTENT, systemSubtype: "agent.migration_completed_receipt" }],
    ["not text", { content: null }],
  ];
  for (const [label, message] of near) assert.equal(readLegacyMigrationNotice(message), null, label);
});
