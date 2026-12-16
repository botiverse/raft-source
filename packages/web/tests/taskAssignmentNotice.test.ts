// A claim or unassign line (task-assignment metadata, #proj-mobile:#644) in the
// reader's language from its structure, the title from the task when this
// client has it; a hand-off (a card) and a line missing a name it needs read
// null, so the row keeps its English text.
import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { TASK_ASSIGNMENT_NOTICE_KIND } from "@botiverse/raft-shared";

import { taskAssignmentNoticeLine } from "../src/components/task/taskAssignmentNotice";
import { mergedMessages } from "../src/i18n/messages";

const intl = (locale: string) => createIntl({ locale, defaultLocale: "en", messages: mergedMessages(locale as never) });
const OTTER = { type: "agent" as const, id: "agent-otter", name: "otter", displayName: "Otter" };
const TYGG = { type: "user" as const, id: "user-tygg", name: "tygg", displayName: "Tygg" };
const line = (extra: Record<string, unknown>) => ({ kind: TASK_ASSIGNMENT_NOTICE_KIND, taskNumber: 51, actor: OTTER, ...extra });
const title = () => "Ship the chips";

test("a claim reads in the reader's language, with the title when the task is known", () => {
  const zh = intl("zh-cn").formatMessage;
  const en = intl("en").formatMessage;
  assert.equal(taskAssignmentNoticeLine(line({ assignee: OTTER, previousAssignee: null }), zh, title), "📌 Otter 认领了 #51「Ship the chips」");
  assert.equal(taskAssignmentNoticeLine(line({ assignee: OTTER, previousAssignee: null }), zh), null, "no title here: the English text names it");
  assert.equal(taskAssignmentNoticeLine(line({ assignee: OTTER, previousAssignee: null }), en, title), "📌 Otter took #51 \"Ship the chips\"");
  assert.equal(taskAssignmentNoticeLine(line({ assignee: OTTER }), zh, title), null, "written before previousAssignee: the English text");
  assert.equal(taskAssignmentNoticeLine(line({ assignee: OTTER, previousAssignee: TYGG }), zh, title), "📌 Otter 从 Tygg 那里认领了 #51「Ship the chips」");
  assert.equal(taskAssignmentNoticeLine(line({ assignee: OTTER, previousAssignee: TYGG }), en, title), "📌 Otter took #51 \"Ship the chips\" from Tygg");
});

test("a cleared assignee is a release when the actor held it, else an unassign", () => {
  const zh = intl("zh-cn").formatMessage;
  const en = intl("en").formatMessage;
  assert.equal(taskAssignmentNoticeLine(line({ assignee: null, previousAssignee: TYGG }), zh, title), "🔓 Otter 取消了 #51「Ship the chips」的指派");
  assert.equal(taskAssignmentNoticeLine(line({ assignee: null, previousAssignee: TYGG }), zh), null);
  assert.equal(taskAssignmentNoticeLine(line({ assignee: null, previousAssignee: TYGG }), en, title), "🔓 Otter unassigned #51 \"Ship the chips\"");
  assert.equal(taskAssignmentNoticeLine(line({ assignee: null }), en, title), null, "an older release line keeps its verb");
  assert.equal(taskAssignmentNoticeLine(line({ assignee: null, previousAssignee: OTTER }), zh, title), "🔓 Otter 取消认领了 #51「Ship the chips」");
  assert.equal(taskAssignmentNoticeLine(line({ assignee: null, previousAssignee: OTTER }), en, title), "🔓 Otter released #51 \"Ship the chips\"");
});

test("a hand-off, another message, or a name the line lacks keeps the English text", () => {
  const zh = intl("zh-cn").formatMessage;
  assert.equal(taskAssignmentNoticeLine(line({ assignee: TYGG }), zh, title), null);
  assert.equal(taskAssignmentNoticeLine({ kind: "task-status", version: 1 }, zh, title), null);
  assert.equal(taskAssignmentNoticeLine(null, zh, title), null);
  assert.equal(taskAssignmentNoticeLine(line({ actor: { type: "agent", id: "agent-x" }, assignee: null, previousAssignee: TYGG }), zh, title), null);
  assert.equal(taskAssignmentNoticeLine(line({ assignee: OTTER, previousAssignee: { type: "user", id: "user-y" } }), zh, title), null);
  assert.equal(taskAssignmentNoticeLine(line({ taskNumber: "51", assignee: OTTER, previousAssignee: null }), zh, title), null);
});
