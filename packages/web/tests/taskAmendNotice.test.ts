import assert from "node:assert/strict";
import { createIntl } from "react-intl";

import { taskAmendNoticeLine } from "../src/components/task/taskAmendNotice";
import { mergedMessages } from "../src/i18n/messages";

const intl = (locale: string) => createIntl({ locale, defaultLocale: "en", messages: mergedMessages(locale as never) });

const metadata = (changed: { title: boolean; description: boolean }) => ({
  kind: "task-amend",
  taskNumber: 1234,
  actor: { type: "agent", id: "agent-well", name: "well", displayName: "Well" },
  changed,
  title: "Anton's steps (18 Nov)",
  foldKey: "task-amend:1234:agent:agent-well",
});

test("a task-wording line reads in the reader's language from its structure", () => {
  const zh = intl("zh-cn").formatMessage;
  assert.equal(taskAmendNoticeLine(metadata({ title: true, description: false }), zh), "✏️ Well 把 #1234 改名为「Anton's steps (18 Nov)」");
  assert.equal(taskAmendNoticeLine(metadata({ title: true, description: true }), zh), "✏️ Well 把 #1234 改名为「Anton's steps (18 Nov)」，并改了描述");
  assert.equal(taskAmendNoticeLine(metadata({ title: false, description: true }), zh), "✏️ Well 改了 #1234「Anton's steps (18 Nov)」的描述");
  assert.equal(taskAmendNoticeLine(metadata({ title: true, description: false }), intl("en").formatMessage), "✏️ Well renamed #1234 to \"Anton's steps (18 Nov)\"");
});

test("a long title is shortened as the stored line shortens it", () => {
  const long = { ...metadata({ title: true, description: false }), title: "x".repeat(200) };
  const line = taskAmendNoticeLine(long, intl("en").formatMessage)!;
  assert.ok(line.endsWith(`"${"x".repeat(79)}…"`), line);
});

test("any other message keeps its text", () => {
  assert.equal(taskAmendNoticeLine(null, intl("en").formatMessage), null);
  assert.equal(taskAmendNoticeLine({ kind: "task-assignment" }, intl("en").formatMessage), null);
});
