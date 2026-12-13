import assert from "node:assert/strict";

import type { RuntimeAccountUsageSnapshot } from "@botiverse/raft-shared";
import { RuntimeAccountUsageClient } from "../src/utils/runtimeAccountUsageClient";

function validSnapshot(): RuntimeAccountUsageSnapshot {
  return {
    protocolVersion: 2,
    provider: "codex",
    collectedAt: "2026-11-02T03:00:00.000Z",
    staleAfter: "2026-11-02T03:25:00.000Z",
    collectorVersion: "1.6.2",
    accounts: [{
      accountKey: "d".repeat(64),
      maskedLabel: "man****email@company.com",
      planLabel: "Pro",
      health: "ok",
      windows: [{ id: "primary", label: "7 days", status: "ok", usedRatio: 0.42, resetsAt: "2026-11-09T03:00:00.000Z" }],
    }],
  };
}

test("dedupes cache reads and keeps a 60-second client cache", async () => {
  let now = 1_000;
  let calls = 0;
  let resolveRead!: (value: any) => void;
  const client = new RuntimeAccountUsageClient(
    async () => {
      calls += 1;
      return new Promise((resolve) => { resolveRead = resolve; });
    },
    async () => ({ accepted: true, state: "requested" }),
    () => now,
  );
  const first = client.read("server", "machine", "codex");
  const duplicate = client.read("server", "machine", "codex");
  assert.equal(calls, 1);
  resolveRead({ state: "missing", snapshot: null });
  assert.equal(await first, await duplicate);
  assert.equal((await client.read("server", "machine", "codex")).state, "missing");
  assert.equal(calls, 1);
  now += 60_001;
  void client.read("server", "machine", "codex");
  assert.equal(calls, 2);
});

test("dedupes refreshes and enforces a two-minute client cooldown", async () => {
  let now = 1_000;
  let calls = 0;
  const client = new RuntimeAccountUsageClient(
    async () => ({ state: "missing", snapshot: null }),
    async () => {
      calls += 1;
      return { accepted: true, state: "requested" };
    },
    () => now,
  );
  assert.deepEqual(await client.refresh("server", "machine", "claude", "stale_or_missing"), {
    accepted: true,
    state: "requested",
  });
  assert.deepEqual(await client.refresh("server", "machine", "claude", "manual"), {
    accepted: false,
    state: "cooldown",
  });
  assert.equal(calls, 1);
  now += 120_001;
  await client.refresh("server", "machine", "claude", "manual");
  assert.equal(calls, 2);
});

test("a fresh refresh result is written into the read cache in the read-path shape", async () => {
  let now = 1_000;
  let reads = 0;
  const freshSnapshot = validSnapshot();
  const client = new RuntimeAccountUsageClient(
    async () => {
      reads += 1;
      return { state: "missing", snapshot: null };
    },
    async () => ({ accepted: true, state: "fresh" as const, snapshot: freshSnapshot }),
    () => now,
  );
  const result = await client.refresh("server", "machine", "codex", "manual");
  assert.equal(result.state, "fresh");
  assert.deepEqual(await client.read("server", "machine", "codex"), {
    state: "fresh",
    snapshot: freshSnapshot,
  });
  assert.equal(reads, 0);
});

test("a refresh whose snapshot is outside the schema is neither returned nor cached", async () => {
  // The Computers page crashed on `windows.find` when a computer reported an
  // account whose `windows` was not an array (#triage:#151).
  const snapshot = validSnapshot();
  const malformed = { ...snapshot, accounts: [{ ...snapshot.accounts[0]!, windows: { primary: snapshot.accounts[0]!.windows[0] } }] };
  const client = new RuntimeAccountUsageClient(
    async () => ({ state: "missing", snapshot: null }),
    async () => ({ accepted: true, state: "fresh" as const, snapshot: malformed as never }),
  );
  assert.deepEqual(await client.refresh("server", "machine", "codex", "manual"), {
    accepted: true,
    state: "fresh",
    snapshot: null,
  });
  assert.deepEqual(await client.read("server", "machine", "codex"), { state: "missing", snapshot: null });
});

test("a timed-out refresh result passes through unchanged", async () => {
  const client = new RuntimeAccountUsageClient(
    async () => ({ state: "missing", snapshot: null }),
    async () => ({ accepted: true, state: "timeout" as const }),
  );
  assert.deepEqual(await client.refresh("server", "machine", "claude", "manual"), {
    accepted: true,
    state: "timeout",
  });
});

test("a read's answer without a snapshot holding its accounts is `missing`, never a crash for the views that read `snapshot.accounts`", async () => {
  const answers: unknown[] = [
    undefined,
    {},
    { state: "missing" },
    { state: "fresh" },
    { state: "stale", snapshot: { accounts: "not a list" } },
    { state: "later-state", snapshot: null },
  ];
  for (const answer of answers) {
    const client = new RuntimeAccountUsageClient(async () => answer as never, async () => ({ accepted: false, state: "cooldown" }));
    assert.deepEqual(await client.read("server-1", "machine-1", "codex"), { state: "missing", snapshot: null }, JSON.stringify(answer));
  }
  const unsupported = new RuntimeAccountUsageClient(async () => ({ state: "unsupported", snapshot: null }), async () => ({ accepted: false, state: "unsupported" }));
  assert.deepEqual(await unsupported.read("server-1", "machine-1", "antigravity"), { state: "unsupported", snapshot: null });
  const fresh = new RuntimeAccountUsageClient(async () => ({ state: "fresh", snapshot: validSnapshot() }), async () => ({ accepted: false, state: "cooldown" }));
  assert.deepEqual(await fresh.read("server-1", "machine-1", "codex"), { state: "fresh", snapshot: validSnapshot() });
});

test("a refresh that brought back no reading gives its two-minute window back, so Retry asks again", async () => {
  // #587 site 6: the server gives back its cooldown lock on a timeout, an
  // offline Computer or a refresh it could not send; the client's own window
  // follows, or Retry would be answered "cooldown" without asking.
  const replies: Array<() => Promise<{ accepted: boolean; state: "timeout" | "computer_offline" | "unsupported" | "requested" }>> = [
    async () => ({ accepted: true, state: "timeout" }),
    async () => ({ accepted: false, state: "computer_offline" }),
    async () => ({ accepted: false, state: "unsupported" }),
    async () => { throw new Error("network"); },
    async () => ({ accepted: true, state: "requested" }),
  ];
  let calls = 0;
  const client = new RuntimeAccountUsageClient(
    async () => ({ state: "missing", snapshot: null }),
    async () => replies[calls++]!(),
    () => 1_000,
  );
  assert.equal((await client.refresh("server", "machine", "claude", "manual")).state, "timeout");
  assert.equal((await client.refresh("server", "machine", "claude", "manual")).state, "computer_offline");
  assert.equal((await client.refresh("server", "machine", "claude", "stale_or_missing")).state, "unsupported");
  await assert.rejects(client.refresh("server", "machine", "claude", "manual"));
  assert.equal((await client.refresh("server", "machine", "claude", "stale_or_missing")).state, "requested");
  assert.equal(calls, 5);
  // One the Computer took keeps the window.
  assert.deepEqual(await client.refresh("server", "machine", "claude", "manual"), { accepted: false, state: "cooldown" });
  assert.equal(calls, 5);
});

test("peek reads non-expired cache synchronously and subscribe delivers targeted cache change metadata", async () => {
  let now = 1_000;
  const fresh = validSnapshot();
  const client = new RuntimeAccountUsageClient(
    async () => ({ state: "fresh", snapshot: fresh }),
    async () => ({ accepted: true, state: "fresh", snapshot: fresh }),
    () => now,
  );
  const events: Array<{ serverId: string; machineId: string; provider: string; state: string }> = [];
  const unsubscribe = client.subscribe((change) => {
    events.push({ serverId: change.serverId, machineId: change.machineId, provider: change.provider, state: change.value.state });
  });

  assert.equal(client.peek("s1", "m1", "codex"), null);
  await client.read("s1", "m1", "codex");
  assert.deepEqual(client.peek("s1", "m1", "codex"), { state: "fresh", snapshot: fresh });
  assert.deepEqual(events, [{ serverId: "s1", machineId: "m1", provider: "codex", state: "fresh" }]);

  now += 60_001;
  assert.equal(client.peek("s1", "m1", "codex"), null);
  unsubscribe();
});
