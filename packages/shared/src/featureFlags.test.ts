import { strict as assert } from "node:assert";

import {
  AGENT_FOCUS_FEATURE_FLAG_KEY,
  APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY,
  SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY,
  AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY,
  AGENT_REACTION_NOTICES_FEATURE_FLAG_KEY,
  APP_ACCESS_NOTICES_FEATURE_FLAG_KEY,
  LINK_CARD_CHANGED_HINTS_FEATURE_FLAG_KEY,
  CONTINUATIONS_PILOT_FEATURE_FLAG_KEY,
  INBOX_NOTICE_SERVER_ROWS_FEATURE_FLAG_KEY,
  isSlackBridgeProductFeatureFlagKey,
  MOBILE_FCM_PROBE_FEATURE_FLAG_KEY,
  MOBILE_INBOX_INPLACE_FEATURE_FLAG_KEY,
  DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY,
  SLACK_BRIDGE_FEATURE_FLAG_KEYS,
  SLACK_BRIDGE_INTERNAL_FEATURE_FLAG_KEYS,
  SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS,
} from "./featureFlags";
import { featureFlagDefaultOnException } from "./featureFlagDefaultPolicy";

test("Slack Bridge exposes product flags without hidden per-direction fuses", () => {
  assert.deepEqual(Object.values(SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS), [
    SLACK_BRIDGE_FEATURE_FLAG_KEYS.master,
  ]);
  assert.equal(SLACK_BRIDGE_INTERNAL_FEATURE_FLAG_KEYS.length, 0);
  assert.equal(isSlackBridgeProductFeatureFlagKey(SLACK_BRIDGE_FEATURE_FLAG_KEYS.master), true);
  assert.equal(isSlackBridgeProductFeatureFlagKey("unknown"), false);

  const all = new Set(Object.values(SLACK_BRIDGE_FEATURE_FLAG_KEYS));
  const products = Object.values(SLACK_BRIDGE_PRODUCT_FEATURE_FLAG_KEYS);
  const internal = [...SLACK_BRIDGE_INTERNAL_FEATURE_FLAG_KEYS];
  assert.equal(new Set(products).size, products.length);
  assert.equal(new Set(internal).size, internal.length);
  assert.equal(products.some((key) => (internal as readonly string[]).includes(key)), false);
  assert.equal(all.has(SLACK_BRIDGE_FEATURE_FLAG_KEYS.attachmentTransfer), true);
  assert.equal(all.has(SLACK_BRIDGE_FEATURE_FLAG_KEYS.reactionSync), true);
  assert.equal(isSlackBridgeProductFeatureFlagKey(SLACK_BRIDGE_FEATURE_FLAG_KEYS.attachmentTransfer), false);
  assert.equal(isSlackBridgeProductFeatureFlagKey(SLACK_BRIDGE_FEATURE_FLAG_KEYS.reactionSync), false);
  assert.deepEqual(internal, []);
});

test("the continuation pilot has its own server flag key", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(CONTINUATIONS_PILOT_FEATURE_FLAG_KEY, "continuations_pilot_v0");
});

test("the wake-up notice with the Server's numbers has its own server flag key", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(INBOX_NOTICE_SERVER_ROWS_FEATURE_FLAG_KEY, "inbox_notice_server_rows_v0");
});

test("link cards that update themselves have their own server flag key", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(LINK_CARD_CHANGED_HINTS_FEATURE_FLAG_KEY, "link_card_changed_hints");
});

test("Focus has its own server flag key", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(AGENT_FOCUS_FEATURE_FLAG_KEY, "agent_focus_v0");
});

test("App notification wake rules have their own server flag key", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY, "app_notification_wake_rules_v0");
});

test("History-only system messages have their own server flag key", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY, "system_messages_history_only");
});

test("RFC 081 inbox items have their own server flag key", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, "agent_inbox_items_v0");
});

test("reaction notices for agents have their own server flag key", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(AGENT_REACTION_NOTICES_FEATURE_FLAG_KEY, "agent_reaction_notices_v0");
});

test("App access notices have their own server flag key, off under staging default-on", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(APP_ACCESS_NOTICES_FEATURE_FLAG_KEY, "app_access_notices_v0");
  assert.ok(featureFlagDefaultOnException(APP_ACCESS_NOTICES_FEATURE_FLAG_KEY));
});

test("mobile inbox in place (#245) has its own flag key", () => {
  // FFA rules are stored by key, and mobile reads this one: renaming it would orphan the rollout.
  assert.equal(MOBILE_INBOX_INPLACE_FEATURE_FLAG_KEY, "mobile_inbox_inplace_v0");
  assert.equal(DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY, "desktop_server_views_v0");
});

test("Android FCM reachability probe (#proj-mobile:#379) has its own user flag key", () => {
  // FFA rules are stored by key: renaming it would silently orphan a rollout.
  assert.equal(MOBILE_FCM_PROBE_FEATURE_FLAG_KEY, "mobile_fcm_probe_v0");
});
