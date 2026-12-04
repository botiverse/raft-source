// Activity Tasks filter (#proj-workspace:#444): 3-group menu, preference persistence,
// object unread isolation on non-object scopes, and empty state copy.
import assert from "node:assert/strict";
import {
  ACTIVITY_FILTER_CHOICES,
  activityFilterOf,
  inboxStateForActivityFilter,
  parseActivityFilterChoice,
  readActivityFilterChoice,
  writeActivityFilterChoice,
} from "../src/store/activityFilterPreference";
import { ACTIVITY_FILTER_ICON, ACTIVITY_FILTER_LABEL_ID, ACTIVITY_FILTER_MENU } from "../src/features/thread/activityFilterMenu";
import { objectUnreadCountForFilter } from "../src/store/inboxStore";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";

class MemoryStorage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}

Object.defineProperty(globalThis, "localStorage", { configurable: true, value: new MemoryStorage() });

test("Activity filter menu places Tasks and Artifacts in a dedicated 3rd object-type group", () => {
  assert.deepEqual(ACTIVITY_FILTER_MENU, [
    { choice: "all" },
    { choice: "unread" },
    { choice: "mentions" },
    { choice: "toAnswer", flagged: true },
    { choice: "pinned", separated: true },
    { choice: "saved" },
    { choice: "tasks", separated: true },
    { choice: "artifacts" },
  ]);
  assert.ok(ACTIVITY_FILTER_CHOICES.includes("tasks"));
  assert.ok(ACTIVITY_FILTER_ICON.tasks);
  assert.equal(ACTIVITY_FILTER_LABEL_ID.tasks, "thread.filter.tasks");
  assert.equal(en["thread.filter.tasks"], "Tasks");
  assert.equal(zhCn["thread.filter.tasks"], "任务");
  assert.equal(en["thread.empty.tasksTitle"], "No tasks here");
  assert.equal(en["thread.empty.tasksDescription"], "When a task is assigned to you or you follow it, it shows up here when there's something new.");
  assert.equal(zhCn["thread.empty.tasksTitle"], "这里没有任务");
  assert.equal(zhCn["thread.empty.tasksDescription"], "任务指派给你或你关注它后，有新动态时会显示在这里。");
});

test("Tasks filter preference round-trips and maps to scope='tasks' over filter='all'", () => {
  localStorage.clear();
  assert.equal(parseActivityFilterChoice("tasks"), "tasks");
  assert.deepEqual(inboxStateForActivityFilter("tasks"), { filter: "all", scope: "tasks" });
  assert.equal(activityFilterOf("all", "tasks"), "tasks");
  writeActivityFilterChoice("srv-1", "tasks");
  assert.equal(readActivityFilterChoice("srv-1"), "tasks");
  writeActivityFilterChoice("srv-1", "all");
  assert.equal(readActivityFilterChoice("srv-1"), "all");
});

test("objectUnreadCountForFilter excludes Artifact unread counts on non-object scopes like tasks, pinned, and saved", () => {
  const counts = { objectUnreadCount: 4, objectMentionUnreadCount: 2, objectCount: 5 };
  assert.equal(objectUnreadCountForFilter("all", { ...counts, scope: null }), 4);
  assert.equal(objectUnreadCountForFilter("all", { ...counts, scope: "artifacts" }), 4);
  assert.equal(objectUnreadCountForFilter("all", { ...counts, scope: "tasks" }), 0);
  assert.equal(objectUnreadCountForFilter("all", { ...counts, scope: "pinned" }), 0);
  assert.equal(objectUnreadCountForFilter("all", { ...counts, scope: "saved" }), 0);
});
