// #triage:#712: every budgeted agent write waits on its write budget's counts
// (the agent's, then its Server's), so a Redis that never answers (a failover,
// a slow Redis) must not stall it: past AGENT_API_WRITE_COUNT_DEADLINE_MS each
// count is this server's memory.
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
    getRedis: () => { throw new Error("the write budgets must not use the unbounded client"); },
  };
});

import { __setAgentApiWriteBudgetsForTests, admitAgentApiWrite, AGENT_API_WRITE_COUNT_DEADLINE_MS } from "./agentApiWriteLimits";

test("a Redis that never answers costs a write at most the two counts' deadlines, then the counts are this server's memory", async () => {
  __setAgentApiWriteBudgetsForTests({ messages: { perAgent: 2, perServer: 10 } });
  try {
    const started = Date.now();
    assert.deepEqual(await admitAgentApiWrite("messages", { agentId: "agent-1", serverId: "server-1" }), { admitted: true });
    const waited = Date.now() - started;
    assert.ok(waited < 2 * AGENT_API_WRITE_COUNT_DEADLINE_MS + 250, `served within the deadlines, waited ${waited} ms`);
    assert.equal(neverAnswers.calls, 2, "both counts asked the bounded client");
    assert.deepEqual(await admitAgentApiWrite("messages", { agentId: "agent-1", serverId: "server-1" }), { admitted: true });
    const third = await admitAgentApiWrite("messages", { agentId: "agent-1", serverId: "server-1" });
    assert.equal(third.admitted, false, "the memory count still limits");
    assert.equal(third.admitted === false && third.scope, "agent");
  } finally {
    __setAgentApiWriteBudgetsForTests(null);
  }
});
