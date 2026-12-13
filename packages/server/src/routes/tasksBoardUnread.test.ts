import assert from "node:assert/strict";
import { test } from "vitest";

import { withBoardUnread } from "./tasksBoardUnread";

const rows = [{ id: "a" }, { id: "b" }];

test("#triage:#751: followed rows get conversationUnreadCount; others stay as they are", async () => {
  const out = await withBoardUnread(rows, async () => new Map([["a", 2]]));
  assert.deepEqual(out, [{ id: "a", conversationUnreadCount: 2 }, { id: "b" }]);
});

test("#triage:#751: a failed unread read never fails the board: logged, page sent without the field", async () => {
  const warned: unknown[] = [];
  const out = await withBoardUnread(rows, async () => { throw new Error("db down"); }, (_message, err) => warned.push(err));
  assert.deepEqual(out, rows);
  assert.equal(warned.length, 1);
});

test("#triage:#751: an empty page does not read", async () => {
  let called = false;
  const out = await withBoardUnread([], async () => { called = true; return new Map(); });
  assert.deepEqual(out, []);
  assert.equal(called, false);
});
