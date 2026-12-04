// RFC 081 §15.3 (#proj-apps:#101, D23): the data an App item's row, push and
// read get from the event columns. The row itself is the shared formatter's
// (packages/shared/src/agentInboxItemRow.test.ts).
import assert from "node:assert/strict";
import { test } from "vitest";

import { appEventPushedRow, appEventReadContent, appItemRowFields, type AppEventRowColumns } from "./appEventInboxRow";

function event(fields: Partial<AppEventRowColumns> = {}): AppEventRowColumns {
  return {
    clientId: "client-row-id",
    summary: "3 of 120 tests failed in auth/redirect.test.ts",
    title: "checks failed: unit-fast",
    titleTruncated: false,
    objectRef: "pr-123",
    objectTitle: "PR-123 fix login redirect",
    objectTitleTruncated: false,
    objectState: null,
    wakeFollow: null,
    ...fields,
  };
}

test("[D23] a row takes the latest event's title and state, and the newest Topic name given", () => {
  assert.deepEqual(appItemRowFields([
    event({ title: "merged into staging", objectState: "closed", objectTitle: null }),
    event({ objectTitle: "PR-123 fix login redirect (renamed)", objectTitleTruncated: true }),
    event({ objectTitle: "PR-123 old name" }),
  ]), {
    latestTitle: "merged into staging",
    latestTitleTruncated: false,
    objectTitle: "PR-123 fix login redirect (renamed)",
    objectTitleTruncated: true,
    objectState: "closed",
  });
  // An earlier closed event, then a later one without it: reopened (Raft keeps no ended state, §15.7).
  assert.equal(appItemRowFields([event(), event({ objectState: "closed" })]).objectState, undefined);
  assert.equal(appItemRowFields([event(), event({ wakeFollow: "refollow" })]).followedAgain, true);
  assert.equal(appItemRowFields([event({ wakeFollow: "auto" })]).followedAgain, undefined);
});

test("[D23] no title on the latest event (stored before titles, or a Raft system app's): the row as before", () => {
  assert.deepEqual(appItemRowFields([event({ title: null }), event()]), {});
  assert.deepEqual(appItemRowFields([]), {});
  assert.deepEqual(appEventPushedRow(event({ title: null }), true), null);
});

test("[D7] the catch-all item has no Topic: only its title", () => {
  assert.deepEqual(appItemRowFields([event({ objectRef: null, objectTitle: "ignored", objectState: "closed", wakeFollow: "refollow" })]), {
    latestTitle: "checks failed: unit-fast",
    latestTitleTruncated: false,
  });
});

test("an external App's titles are inert and one line; a Raft system app's are as written", () => {
  const fields = appItemRowFields([event({ title: "ping @alice\nin #general", objectTitle: "PR #123" })]);
  assert.equal(fields.latestTitle!.includes("\n"), false);
  assert.equal(fields.latestTitle!.includes("@alice"), false, fields.latestTitle);
  assert.equal(fields.objectTitle!.includes(" "), false);
  assert.equal(appItemRowFields([event({ clientId: null, title: "ping @alice" })]).latestTitle, "ping @alice");
});

test("[D26] a push names the follow and mute commands only for a CLI that has them", () => {
  assert.deepEqual(appEventPushedRow(event({ wakeFollow: "refollow", objectState: "closed", titleTruncated: true }), false), {
    title: "checks failed: unit-fast",
    title_truncated: true,
    object_title: "PR-123 fix login redirect",
    object_title_truncated: false,
    object_state: "closed",
    followed_again: true,
  });
  assert.equal(appEventPushedRow(event(), true)!.choice_commands, true);
  assert.equal(appEventPushedRow(event(), false)!.choice_commands, undefined);
});

test("[D23] a read shows each event's title above its full text; a title that is only the text's start reads as before", () => {
  const line = "Third-party notification: 3 of 120 tests failed in auth/redirect.test.ts";
  assert.equal(appEventReadContent(line, event()), "Third-party notification: checks failed: unit-fast\n  3 of 120 tests failed in auth/redirect.test.ts");
  assert.equal(appEventReadContent(line, event({ titleTruncated: true, title: "checks failed: unit-fast tests and" })),
    "Third-party notification: checks failed: unit-fast tests and…\n  3 of 120 tests failed in auth/redirect.test.ts");
  // summary only: the title is its cut start.
  const long = "x".repeat(100);
  assert.equal(appEventReadContent(`Third-party notification: ${long}`, event({ summary: long, title: long.slice(0, 80), titleTruncated: true })), `Third-party notification: ${long}`);
  // title only: the text is the title.
  assert.equal(appEventReadContent("Third-party notification: weekly summary generated", event({ summary: "weekly summary generated", title: "weekly summary generated" })),
    "Third-party notification: weekly summary generated");
  assert.equal(appEventReadContent(line, event({ title: null })), line);
});
