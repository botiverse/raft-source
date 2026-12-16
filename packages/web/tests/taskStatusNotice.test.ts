import assert from "node:assert/strict";
import { createIntl } from "react-intl";

import { taskStatusNoticeLine } from "../src/components/task/taskStatusNotice";
import { mergedMessages } from "../src/i18n/messages";

const intl = (locale: string) => createIntl({ locale, defaultLocale: "en", messages: mergedMessages(locale as never) });

const actor = { kind: "agent", id: "3f2a1c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b", fallback: "Well" };
const metadata = (status: string, extra: Record<string, unknown> = {}) => ({
  kind: "task-status",
  version: 1,
  taskNumber: 1234,
  actor,
  status,
  title: "Anton's steps (18 Nov)",
  ...extra,
});

test("a status line reads in the reader's language from its structure, the record's glyph first", () => {
  const zh = intl("zh-cn").formatMessage;
  assert.equal(taskStatusNoticeLine(metadata("done"), zh), "✅ Well 把 #1234「Anton's steps (18 Nov)」的状态改为完成");
  assert.equal(taskStatusNoticeLine(metadata("in_progress"), zh), "🔄 Well 把 #1234「Anton's steps (18 Nov)」的状态改为进行中");
  assert.equal(taskStatusNoticeLine(metadata("backlog"), zh), "Well 把 #1234 的状态改为暂缓");
  assert.equal(taskStatusNoticeLine(metadata("backlog", { backlogReason: "等服务端记录" }), zh), "Well 把 #1234 的状态改为暂缓：等服务端记录");
  const en = intl("en").formatMessage;
  assert.equal(taskStatusNoticeLine(metadata("closed"), en), "🚫 Well moved #1234 \"Anton's steps (18 Nov)\" to Closed");
  assert.equal(taskStatusNoticeLine(metadata("backlog", { backlogReason: "waits for the record" }), en), "Well moved #1234 to Backlog: waits for the record");
  assert.equal(taskStatusNoticeLine(metadata("in_review"), intl("ja").formatMessage), "👀 Well が #1234「Anton's steps (18 Nov)」をレビュー中に移動しました");
});

test("the actor is named as the reader knows them when the caller can say, else by the name the line was written with", () => {
  const en = intl("en").formatMessage;
  assert.equal(taskStatusNoticeLine(metadata("todo"), en, (ref) => (ref.id === actor.id ? "Well Renamed" : ref.fallback)), "📝 Well Renamed moved #1234 \"Anton's steps (18 Nov)\" to Todo");
});

test("anything the reader cannot read keeps its English text", () => {
  const en = intl("en").formatMessage;
  assert.equal(taskStatusNoticeLine(null, en), null);
  assert.equal(taskStatusNoticeLine({ kind: "task-amend" }, en), null);
  assert.equal(taskStatusNoticeLine(metadata("cancelled"), en), null, "a status this version does not name");
  assert.equal(taskStatusNoticeLine({ ...metadata("done"), version: 2 }, en), null, "another version");
  assert.equal(taskStatusNoticeLine({ ...metadata("done"), actor: "Well" }, en), null, "a bare name");
});
