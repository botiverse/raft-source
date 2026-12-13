import assert from "node:assert/strict";
import type { AgentStateReadLogEntry } from "@botiverse/raft-shared";
import { describe, it } from "vitest";
import { appendStateReads, canSeeServerStateReads, stateHistoryLoadFailure } from "../stateHistory/stateHistoryAccess";

function read(id: string): AgentStateReadLogEntry {
  return {
    id,
    reader: { id: "a", name: "a" },
    target: { id: "b", name: "b" },
    from: "2026-12-02T10:00:00.000Z",
    to: "2026-12-03T10:00:00.000Z",
    eventCount: 3,
    readAt: "2026-12-03T10:00:00.000Z",
  };
}

describe("server-wide read log", () => {
  it("is for owners and admins only", () => {
    assert.equal(canSeeServerStateReads("owner"), true);
    assert.equal(canSeeServerStateReads("admin"), true);
    assert.equal(canSeeServerStateReads("member"), false);
    assert.equal(canSeeServerStateReads("guest"), false);
    assert.equal(canSeeServerStateReads(null), false);
  });

  it("appends the next page of reads without repeating one", () => {
    assert.deepEqual(appendStateReads([read("r1"), read("r2")], [read("r2"), read("r3")]).map((r) => r.id), ["r1", "r2", "r3"]);
  });
});

describe("refusals", () => {
  const httpError = (status: number, code?: string) => ({ response: { status, data: code ? { code } : {} } });

  it("treats a 403 load as no longer allowed and anything else as retryable", () => {
    assert.equal(stateHistoryLoadFailure(httpError(403, "state_history_forbidden")), "forbidden");
    assert.equal(stateHistoryLoadFailure(httpError(500)), "failed");
    assert.equal(stateHistoryLoadFailure(new Error("network")), "failed");
  });
});
