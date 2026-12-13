// #triage:#707: every agent API read waits on its read budget's count, so a
// Redis that never answers (a failover, a slow Redis) must not stall it: past
// AGENT_API_READ_COUNT_DEADLINE_MS the count is this server's memory.
import assert from "node:assert/strict";
import { test, vi } from "vitest";

const neverAnswers = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../redis")>();
  const hanging = { eval: () => { neverAnswers.calls += 1; return new Promise(() => undefined); } };
  return {
    ...actual,
    isRedisAvailable: () => true,
    getBoundedRedis: () => hanging,
    getRedis: () => { throw new Error("the read budgets must not use the unbounded client"); },
  };
});

import { __setAgentApiReadBudgetsForTests, admitAgentApiRead, AGENT_API_READ_COUNT_DEADLINE_MS } from "./agentApiReadLimits";

test("a Redis that never answers costs a read at most the deadline, then the count is this server's memory", async () => {
  __setAgentApiReadBudgetsForTests({ channelMembers: 2 });
  try {
    const started = Date.now();
    assert.deepEqual(await admitAgentApiRead("channelMembers", "agent-1"), { admitted: true });
    const waited = Date.now() - started;
    assert.ok(waited < AGENT_API_READ_COUNT_DEADLINE_MS + 250, `served within the deadline, waited ${waited} ms`);
    assert.equal(neverAnswers.calls, 1, "it asked the bounded client");
    assert.deepEqual(await admitAgentApiRead("channelMembers", "agent-1"), { admitted: true });
    const third = await admitAgentApiRead("channelMembers", "agent-1");
    assert.equal(third.admitted, false, "the memory count still limits");
  } finally {
    __setAgentApiReadBudgetsForTests(null);
  }
});
