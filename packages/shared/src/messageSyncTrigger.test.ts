import assert from "node:assert/strict";
import { describe, test } from "vitest";

import { MESSAGE_SYNC_TRIGGERS, normalizeMessageSyncTrigger } from "./messageSyncTrigger";

describe("normalizeMessageSyncTrigger", () => {
  test("accepts every closed-enum trigger verbatim", () => {
    for (const trigger of MESSAGE_SYNC_TRIGGERS) {
      assert.equal(normalizeMessageSyncTrigger(trigger), trigger);
    }
  });

  test("maps absent, non-string, and arbitrary values to unknown so trace cardinality stays bounded", () => {
    assert.equal(normalizeMessageSyncTrigger(undefined), "unknown");
    assert.equal(normalizeMessageSyncTrigger(null), "unknown");
    assert.equal(normalizeMessageSyncTrigger(""), "unknown");
    assert.equal(normalizeMessageSyncTrigger("custom-user-input"), "unknown");
    assert.equal(normalizeMessageSyncTrigger(["heartbeat"]), "unknown");
    assert.equal(normalizeMessageSyncTrigger(123), "unknown");
  });
});
