import assert from "node:assert/strict";
import { describe, test } from "vitest";

import { HEARTBEAT_SCOPES_MAX_IDS, parseHeartbeatScopeChannelIds } from "./heartbeatScopes";

describe("parseHeartbeatScopeChannelIds", () => {
  test("deduplicates, trims, drops invalid entries, and enforces HEARTBEAT_SCOPES_MAX_IDS", () => {
    assert.deepEqual(parseHeartbeatScopeChannelIds(null), []);
    assert.deepEqual(parseHeartbeatScopeChannelIds({}), []);
    assert.deepEqual(parseHeartbeatScopeChannelIds({ channelIds: "ch-1" }), []);
    assert.deepEqual(
      parseHeartbeatScopeChannelIds({ channelIds: [" ch-1 ", "", "   ", 42, "ch-1", "ch-2", "x".repeat(129)] }),
      ["ch-1", "ch-2"],
    );

    const many = Array.from({ length: HEARTBEAT_SCOPES_MAX_IDS + 5 }, (_, i) => `ch-${i}`);
    const parsed = parseHeartbeatScopeChannelIds({ channelIds: many });
    assert.equal(parsed.length, HEARTBEAT_SCOPES_MAX_IDS);
    assert.equal(parsed[0], "ch-0");
    assert.equal(parsed[HEARTBEAT_SCOPES_MAX_IDS - 1], `ch-${HEARTBEAT_SCOPES_MAX_IDS - 1}`);
  });
});
