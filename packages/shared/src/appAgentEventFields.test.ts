// #proj-apps:#101: the limits of an App's agent-event fields and of its
// notification category declarations (design v8 §2.2, §2.7).
import assert from "node:assert/strict";
import { test } from "vitest";

import {
  APP_NOTIFICATION_CATEGORIES_MAX,
  AppNotificationCategoriesInvalidError,
  cutAppAgentEventLine,
  isAppAgentEventRelation,
  listedAppNotificationCategories,
  normalizeAppNotificationCategories,
  removedAppNotificationCategoryIds,
} from "./appAgentEventFields";

function refused(value: unknown, message: RegExp) {
  assert.throws(() => normalizeAppNotificationCategories(value), (error: unknown) => {
    assert.ok(error instanceof AppNotificationCategoriesInvalidError);
    assert.match(error.message, message);
    return true;
  });
}

const category = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `Name ${id}`, description: `About ${id}`, ...extra });

test("a line is folded and cut at the limit, never splitting a surrogate pair, and says when it was cut", () => {
  assert.deepEqual(cutAppAgentEventLine("checks\nfailed:  unit-fast ", 80), { text: "checks failed: unit-fast", truncated: false });
  assert.deepEqual(cutAppAgentEventLine("x".repeat(81), 80), { text: "x".repeat(80), truncated: true });
  const emoji = `${"x".repeat(79)}😀tail`;
  assert.deepEqual(cutAppAgentEventLine(emoji, 80), { text: "x".repeat(79), truncated: true });
});

test("relation is a fixed set", () => {
  for (const relation of ["author", "assignee", "mentioned", "review_requested"]) assert.equal(isAppAgentEventRelation(relation), true);
  for (const relation of ["owner", "Author", "", null, 1]) assert.equal(isAppAgentEventRelation(relation), false);
});

test("categories: id, name and description, inboxOnly and deprecated default to false", () => {
  assert.deepEqual(normalizeAppNotificationCategories([
    { id: "checks", name: " Checks ", description: "Check runs\nfinished" },
    { id: "merged", name: "Merged", description: "A PR merged", inboxOnly: true, deprecated: false },
  ]), [
    { id: "checks", name: "Checks", description: "Check runs finished", inboxOnly: false, deprecated: false },
    { id: "merged", name: "Merged", description: "A PR merged", inboxOnly: true, deprecated: false },
  ]);
  assert.deepEqual(normalizeAppNotificationCategories(null), []);
  assert.deepEqual(normalizeAppNotificationCategories([]), []);
});

test("categories: the limits are refused, naming the field", () => {
  refused("checks", /must be a list/);
  refused(Array.from({ length: APP_NOTIFICATION_CATEGORIES_MAX + 1 }, (_, index) => category(`c${index}`)), /at most 16/);
  assert.equal(normalizeAppNotificationCategories(Array.from({ length: APP_NOTIFICATION_CATEGORIES_MAX }, (_, index) => category(`c${index}`))).length, 16);
  refused([category("Checks")], /\[0\]\.id must be 1-32 characters/);
  refused([category("a".repeat(33))], /\[0\]\.id/);
  refused([category("has space")], /\[0\]\.id/);
  assert.equal(normalizeAppNotificationCategories([category("a".repeat(32)), category("a-b_9")]).length, 2);
  refused([category("checks"), category("checks")], /\[1\]\.id "checks" is declared twice/);
  refused([{ id: "checks", name: "x".repeat(41), description: "d" }], /\[0\]\.name is too long: at most 40/);
  refused([{ id: "checks", name: "Checks", description: "d".repeat(121) }], /\[0\]\.description is too long: at most 120/);
  refused([{ id: "checks", name: "  ", description: "d" }], /\[0\]\.name is required/);
  refused([{ id: "checks", name: "Checks" }], /\[0\]\.description is required/);
  refused([{ id: "checks", name: "Ch\u0007ecks", description: "d" }], /control characters/);
  refused([category("checks", { inboxOnly: "yes" })], /inboxOnly must be true or false/);
});

test("categories: a category can't declare that it always wakes, nor any other field", () => {
  refused([category("checks", { alwaysWake: true })], /"alwaysWake".*none can always wake/);
  refused([category("checks", { inboxOnly: false, priority: "high" })], /"priority"/);
});

test("removal: the ids a new declaration drops; deprecating keeps them, and deprecated ones are not listed", () => {
  const before = normalizeAppNotificationCategories([category("checks"), category("merged", { inboxOnly: true })]);
  assert.deepEqual(removedAppNotificationCategoryIds(before, normalizeAppNotificationCategories([category("checks")])), ["merged"]);
  const deprecated = normalizeAppNotificationCategories([category("checks"), category("merged", { deprecated: true }), category("reviews")]);
  assert.deepEqual(removedAppNotificationCategoryIds(before, deprecated), []);
  assert.deepEqual(listedAppNotificationCategories(deprecated).map((entry) => entry.id), ["checks", "reviews"]);
});
