import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

import { installFakeRedis } from "../test/fakeRedis";
import { AGENT_SCREEN_REDIS_TIMEOUT_MS, deleteAgentScreen, readAgentScreen, writeAgentScreen } from "./agentScreenService";

// docs/contracts/agent-screen.md: every Redis call for a screen is bounded by
// 1 s; a Redis that never answers is Redis unavailable (the write dropped, the
// read none, the delete skipped), and nothing waits longer than the bound.

let fake: ReturnType<typeof installFakeRedis> | null = null;
afterEach(() => {
  fake?.restore();
  fake = null;
  vi.useRealTimers();
});

const screen = {
  step: 2, budget: 64_000, promptTokens: 9_000, capturedAt: "2026-11-30T10:00:00.000Z",
  windows: [{ id: "w1", app: "notes", title: "Plan", holding: "", onScreen: true, focused: true, changedAt: 2, tokens: 5, lines: ["a screen"] }],
};
const input = { agentId: "agent-1", serverId: "server-1", machineId: "machine-1", sessionId: "session-1", screen };

/** `work` while the fake clock moves: whether it was still pending just before the bound, and whether (and with what) it ended at it. Never waits on `work` itself. */
async function atTheBound<T>(work: Promise<T>): Promise<{ pendingBefore: boolean; endedAtBound: boolean; value: T | undefined }> {
  let ended = false;
  let value: T | undefined;
  void work.then((result) => { ended = true; value = result; });
  await vi.advanceTimersByTimeAsync(AGENT_SCREEN_REDIS_TIMEOUT_MS - 1);
  const pendingBefore = !ended;
  await vi.advanceTimersByTimeAsync(1);
  await vi.advanceTimersByTimeAsync(0);
  return { pendingBefore, endedAtBound: ended, value };
}

test("a Redis that never answers: the write, the read and the delete each end at 1 s, as Redis unavailable", async () => {
  vi.useFakeTimers();
  fake = installFakeRedis({ hanging: true });
  assert.equal(AGENT_SCREEN_REDIS_TIMEOUT_MS, 1_000);
  const write = await atTheBound(writeAgentScreen(input));
  assert.deepEqual(write, { pendingBefore: true, endedAtBound: true, value: "unavailable" });
  const read = await atTheBound(readAgentScreen("agent-1", { machineId: "machine-1", sessionId: "session-1" }));
  assert.deepEqual(read, { pendingBefore: true, endedAtBound: true, value: { status: "none" } });
  const del = await atTheBound(deleteAgentScreen("agent-1"));
  assert.deepEqual([del.pendingBefore, del.endedAtBound], [true, true]);
});

test("a Redis that answers: stored and read back for the same Computer and session, none for another session or none", async () => {
  fake = installFakeRedis();
  assert.equal(await writeAgentScreen(input), "stored");
  const known = await readAgentScreen("agent-1", { machineId: "machine-1", sessionId: "session-1" });
  assert.deepEqual(known.status === "known" ? known.screen : null, screen);
  assert.equal((await readAgentScreen("agent-1", { machineId: "machine-1", sessionId: "session-2" })).status, "none");
  assert.equal((await readAgentScreen("agent-1", { machineId: "machine-1", sessionId: null })).status, "none");
  assert.equal((await readAgentScreen("agent-1", { machineId: "machine-2", sessionId: "session-1" })).status, "none");
  await deleteAgentScreen("agent-1");
  assert.equal(fake.strings.size, 0);
});

test("a kept screen without a session (written before frames said theirs) is never served, not even to an agent with no session", async () => {
  fake = installFakeRedis();
  fake.strings.set("slock:agent-screen:v2:agent-1", { value: JSON.stringify({ screen, machineId: "machine-1", serverId: "server-1", sessionId: null, receivedAt: "2026-11-30T10:00:01.000Z" }), expiresAtMs: Number.MAX_SAFE_INTEGER });
  assert.equal((await readAgentScreen("agent-1", { machineId: "machine-1", sessionId: null })).status, "none");
  assert.equal((await readAgentScreen("agent-1", { machineId: "machine-1", sessionId: "session-1" })).status, "none");
});
