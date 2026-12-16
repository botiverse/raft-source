import assert from "node:assert/strict";
import {
  NOTIFICATION_COPY,
  NOTIFICATION_KEY_SET_LATEST,
  formatNotificationCopy,
  isNotificationCopyKey,
  notificationCopyKeyInSet,
  parseNotificationLocalization,
  type NotificationCopyKey,
} from "./notificationCopy";
import { notificationPreviewCopy, notificationSurfaceCopy } from "./notificationDisplay";

const KEYS = Object.keys(NOTIFICATION_COPY) as NotificationCopyKey[];

test("notification copy: keys are push.* snake_case ids, args are positional and dense", () => {
  for (const key of KEYS) {
    assert.match(key, /^push\.(preview|title|subtitle|body)\.[a-z_]+(\.[a-z_]+)?$/, key);
    const indexes = [...NOTIFICATION_COPY[key].en.matchAll(/\{(\d+)\}/g)].map((match) => Number(match[1]));
    const distinct = [...new Set(indexes)].sort();
    assert.deepEqual(distinct, distinct.map((_, index) => index), `${key}: {0}..{n} without gaps`);
    // An ASCII apostrophe is the ICU escape character in the web catalogs that reuse these templates.
    assert.equal(NOTIFICATION_COPY[key].en.includes("'"), false, key);
  }
});

test("notification copy: key sets 1 and 2 are the redacted-preview keys, as before set 3", () => {
  const inSet = (set: number) => KEYS.filter((key) => notificationCopyKeyInSet(key, set)).sort();
  assert.deepEqual(inSet(1), [
    "push.preview.hidden.mention",
    "push.preview.hidden.message",
    "push.preview.hidden.title",
    "push.preview.sender_only.mention",
    "push.preview.sender_only.message",
  ]);
  assert.deepEqual(inSet(2), KEYS.filter((key) => key.startsWith("push.preview.")).sort());
  assert.deepEqual(inSet(NOTIFICATION_KEY_SET_LATEST), [...KEYS].sort());
  const lounge = KEYS.filter((key) => key.includes("lounge")).sort();
  const mcpRevoked = KEYS.filter((key) => key.includes(".mcp_agent_") || key.includes(".mcp_account_request_")).sort();
  const removedByMaker = KEYS.filter((key) => key.includes(".app_removed_by_maker")).sort();
  const signInAgain = KEYS.filter((key) => key.includes("sign_in_again")).sort();
  const migrationCompleted = KEYS.filter((key) => key.includes(".agent_migration_completed")).sort();
  // Set 4 (the App permission update notice) is new: an app that ships set 3 gets those parts as English.
  assert.deepEqual(KEYS.filter((key) => !notificationCopyKeyInSet(key, 3)).sort(), KEYS.filter((key) => key.includes(".app_permission_update") || lounge.includes(key) || mcpRevoked.includes(key) || removedByMaker.includes(key) || signInAgain.includes(key) || migrationCompleted.includes(key)).sort());
  assert.equal(notificationCopyKeyInSet("push.title.app_permission_update", 3), false);
  // Set 5 (the Agent Lounge labels) is new: an app that ships set 4 gets those parts as English.
  assert.deepEqual(KEYS.filter((key) => !notificationCopyKeyInSet(key, 4)).sort(), [...lounge, ...mcpRevoked, ...removedByMaker, ...signInAgain, ...migrationCompleted].sort());
  // Set 6 (an Agent's MCP App or account revoked) is new: an app that ships set 5 gets those parts as English.
  assert.deepEqual(KEYS.filter((key) => !notificationCopyKeyInSet(key, 5)).sort(), [...mcpRevoked, ...removedByMaker, ...signInAgain, ...migrationCompleted].sort());
  assert.deepEqual(mcpRevoked, [
    "push.body.mcp_account_request_declined",
    "push.body.mcp_agent_account_removed",
    "push.body.mcp_agent_account_revoked",
    "push.body.mcp_agent_app_revoked",
    "push.title.mcp_account_request_declined",
    "push.title.mcp_agent_account_revoked",
    "push.title.mcp_agent_app_revoked",
  ]);
  // Set 7 (the App removed-by-its-maker notice) is new: an app that ships set 6 gets those parts as English.
  assert.deepEqual(KEYS.filter((key) => !notificationCopyKeyInSet(key, 6)).sort(), [...removedByMaker, ...signInAgain, ...migrationCompleted].sort());
  assert.deepEqual(removedByMaker, ["push.body.app_removed_by_maker", "push.title.app_removed_by_maker"]);
  // Set 8 (a shared MCP App connection needs signing in again) is new: an app that ships set 7 gets those parts as English.
  assert.deepEqual(KEYS.filter((key) => !notificationCopyKeyInSet(key, 7)).sort(), [...signInAgain, ...migrationCompleted].sort());
  assert.deepEqual(signInAgain, ["push.body.mcp_shared_sign_in_again", "push.title.mcp_sign_in_again"]);
  // Set 9 (a completed migration's title) is new: an app that ships set 8 gets it as English.
  assert.deepEqual(KEYS.filter((key) => !notificationCopyKeyInSet(key, 8)).sort(), migrationCompleted);
  assert.deepEqual(migrationCompleted, ["push.title.agent_migration_completed"]);
  assert.deepEqual(lounge, ["push.subtitle.lounge", "push.subtitle.lounge_server", "push.title.lounge", "push.title.task_in_lounge", "push.title.thread_in_lounge"]);
  assert.equal(notificationCopyKeyInSet("push.title.unknown", 99), false);
  assert.equal(isNotificationCopyKey("push.title.thread"), true);
  assert.equal(isNotificationCopyKey("toString"), false);
});

test("notification copy: English from the template; an arg is never read as a placeholder", () => {
  assert.equal(formatNotificationCopy("push.title.thread_in_channel", ["general"]), "Thread in #general");
  assert.equal(formatNotificationCopy("push.body.sender_attachments", ["{1}", "3"]), "{1}: Sent 3 attachments");
  assert.equal(formatNotificationCopy("push.preview.sender_only.message", ["$&"]), "$& sent a message");
  assert.equal(formatNotificationCopy("push.preview.hidden.title"), "Raft");
});

test("notification copy: surface and preview keys match the English the display helpers render", () => {
  assert.deepEqual(notificationSurfaceCopy({ kind: "dm" }), { key: "push.title.dm", args: [] });
  assert.equal(notificationSurfaceCopy({ kind: "channel", channelName: "eng" }), null);
  assert.deepEqual(notificationSurfaceCopy({ kind: "thread", parentKind: "channel", parentChannelName: "eng" }), { key: "push.title.thread_in_channel", args: ["eng"] });
  assert.deepEqual(notificationSurfaceCopy({ kind: "thread", parentKind: "dm" }), { key: "push.title.thread_in_dm", args: [] });
  assert.deepEqual(notificationSurfaceCopy({ kind: "thread", parentKind: "channel", parentChannelName: null }), { key: "push.title.thread", args: [] });

  assert.equal(notificationPreviewCopy("hello", 2), null);
  assert.deepEqual(notificationPreviewCopy(" ", 1), { key: "push.body.attachment", args: [] });
  assert.deepEqual(notificationPreviewCopy("", 4), { key: "push.body.attachments", args: ["4"] });
  assert.deepEqual(notificationPreviewCopy("", 0), { key: "push.body.no_text", args: [] });
  assert.deepEqual(notificationPreviewCopy("", 1, "Alice"), { key: "push.body.sender_attachment", args: ["Alice"] });
  assert.deepEqual(notificationPreviewCopy("", 4, "Alice"), { key: "push.body.sender_attachments", args: ["Alice", "4"] });
  assert.deepEqual(notificationPreviewCopy("", 0, "Alice"), { key: "push.body.sender_no_text", args: ["Alice"] });
});

test("notification copy: parseNotificationLocalization keeps well-formed parts only", () => {
  assert.equal(parseNotificationLocalization(undefined), null);
  assert.equal(parseNotificationLocalization({ titleArgs: ["x"] }), null);
  assert.deepEqual(
    parseNotificationLocalization({ titleKey: "push.title.thread_in_channel", titleArgs: ["eng"], subtitleKey: 3, bodyKey: "push.body.no_text", bodyArgs: [1] }),
    { titleKey: "push.title.thread_in_channel", titleArgs: ["eng"], bodyKey: "push.body.no_text", bodyArgs: [] },
  );
});
