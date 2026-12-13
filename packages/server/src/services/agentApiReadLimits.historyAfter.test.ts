// #proj-deploy:#43: a history read with an `after` cursor, at most
// AGENT_API_HISTORY_AFTER_LIMIT per credential and conversation per
// AGENT_API_HISTORY_AFTER_WINDOW_SECONDS, the window running from its first admitted read.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

vi.mock("../redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../redis")>();
  return { ...actual, isRedisAvailable: () => false };
});

import {
  __setAgentApiHistoryAfterIntervalForTests,
  admitAgentApiHistoryAfterRead,
  checkAgentApiHistoryAfterCredentialRead,
  recordAgentApiHistoryAfterEmptyRead,
  AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT,
  AGENT_API_HISTORY_AFTER_LIMIT,
  AGENT_API_HISTORY_AFTER_WINDOW_SECONDS,
} from "./agentApiReadLimits";

afterEach(() => __setAgentApiHistoryAfterIntervalForTests(null));

test("five reads per credential and conversation per 10 s (paging a thread fits); the sixth waits for the window", async () => {
  __setAgentApiHistoryAfterIntervalForTests(true);
  assert.equal(AGENT_API_HISTORY_AFTER_LIMIT, 5);
  assert.equal(AGENT_API_HISTORY_AFTER_WINDOW_SECONDS, 10);
  const t0 = 1_000_000;
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(await admitAgentApiHistoryAfterRead("cred-1", "#general", t0 + i * 100), { admitted: true }, `page ${i + 1} in a burst`);
  }
  const refused = await admitAgentApiHistoryAfterRead("cred-1", "#general", t0 + 600);
  assert.equal(refused.admitted, false);
  assert.ok(!refused.admitted && refused.limit === 5 && refused.retryAfterSeconds >= 1 && refused.retryAfterSeconds <= 10, JSON.stringify(refused));
  // A refused read does not push the window out.
  assert.equal((await admitAgentApiHistoryAfterRead("cred-1", "#general", t0 + 9_900)).admitted, false);
  assert.deepEqual(await admitAgentApiHistoryAfterRead("cred-1", "#general", t0 + 10_000), { admitted: true });
});

test("another conversation and another credential keep their own count", async () => {
  __setAgentApiHistoryAfterIntervalForTests(true);
  const t0 = 2_000_000;
  for (let i = 0; i < 5; i += 1) assert.deepEqual(await admitAgentApiHistoryAfterRead("cred-1", "#general", t0 + i), { admitted: true });
  assert.deepEqual(await admitAgentApiHistoryAfterRead("cred-1", "#general:abcd1234", t0 + 10), { admitted: true });
  assert.deepEqual(await admitAgentApiHistoryAfterRead("cred-2", "#general", t0 + 10), { admitted: true });
  assert.equal((await admitAgentApiHistoryAfterRead("cred-1", " #general ", t0 + 20)).admitted, false, "the same conversation, spaces trimmed");
});

// The route (internalAgentApi.ts agentHistoryAfterReadInterval) checks the
// credential's empty reads before each `after` read and records one after it
// when it came back empty.
async function emptyRead(credentialId: string, nowMs: number): Promise<boolean> {
  const check = await checkAgentApiHistoryAfterCredentialRead(credentialId, nowMs);
  if (check.admitted) await recordAgentApiHistoryAfterEmptyRead(credentialId, nowMs);
  return check.admitted;
}

test("ten empty `after` reads per credential per 10 s across conversations; the eleventh is refused", async () => {
  __setAgentApiHistoryAfterIntervalForTests(true);
  assert.equal(AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT, 10);
  const t0 = 4_000_000;
  for (let i = 0; i < 10; i += 1) assert.equal(await emptyRead("cred-1", t0 + i * 100), true, `empty read ${i + 1}`);
  const refused = await checkAgentApiHistoryAfterCredentialRead("cred-1", t0 + 1_100);
  assert.ok(!refused.admitted && refused.limit === 10 && refused.emptyReads === 10 && refused.retryAfterSeconds >= 1 && refused.retryAfterSeconds <= 10, JSON.stringify(refused));
  // Refused reads spend nothing: retried all window long, the count stays at ten and the window ends on time.
  for (let i = 0; i < 20; i += 1) assert.equal(await emptyRead("cred-1", t0 + 1_200 + i * 400), false);
  assert.equal((await checkAgentApiHistoryAfterCredentialRead("cred-1", t0 + 9_900)).emptyReads, 10);
  // Another credential keeps its own count; the window ends 10 s after its first empty read.
  assert.equal(await emptyRead("cred-2", t0 + 1_300), true);
  assert.deepEqual(await checkAgentApiHistoryAfterCredentialRead("cred-1", t0 + 10_000), { admitted: true, emptyReads: 0 });
});

test("reads that return messages never spend the credential's budget", async () => {
  __setAgentApiHistoryAfterIntervalForTests(true);
  const t0 = 6_000_000;
  // Catching up: 200 reads in 10 s, each finding messages (so none is recorded).
  for (let i = 0; i < 200; i += 1) {
    assert.deepEqual(await checkAgentApiHistoryAfterCredentialRead("cred-1", t0 + i * 50), { admitted: true, emptyReads: 0 }, `read ${i + 1}`);
  }
  // Mixed: nine empty among many full reads still leaves room for the tenth.
  for (let i = 0; i < 9; i += 1) assert.equal(await emptyRead("cred-1", t0 + 10_000 + i), true);
  assert.deepEqual(await checkAgentApiHistoryAfterCredentialRead("cred-1", t0 + 10_100), { admitted: true, emptyReads: 9 });
});

test("the per-conversation budget counts every `after` read, empty or not", async () => {
  __setAgentApiHistoryAfterIntervalForTests(true);
  const t0 = 5_000_000;
  for (let i = 0; i < 5; i += 1) assert.deepEqual(await admitAgentApiHistoryAfterRead("cred-1", "#general", t0 + i), { admitted: true });
  assert.equal((await admitAgentApiHistoryAfterRead("cred-1", "#general", t0 + 10)).admitted, false);
  assert.equal((await checkAgentApiHistoryAfterCredentialRead("cred-1", t0 + 10)).admitted, true, "no empty read recorded: the credential is not over");
});

test("off in the pglite harness unless a test turns it on", async () => {
  const before = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "pglite://";
  try {
    __setAgentApiHistoryAfterIntervalForTests(null);
    for (let i = 0; i < 12; i += 1) {
      assert.deepEqual(await admitAgentApiHistoryAfterRead("cred-1", "#general", 3_000_000 + i), { admitted: true });
      assert.equal(await emptyRead("cred-1", 3_000_000 + i), true);
    }
  } finally {
    if (before === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = before;
  }
});
