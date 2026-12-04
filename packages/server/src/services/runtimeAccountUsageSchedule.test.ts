import assert from "node:assert/strict";
import { DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY } from "@botiverse/raft-shared";

import {
  runtimeAccountUsageIntervalMs,
  runtimeAccountUsageProvidersForRuntimes,
  runtimeAccountUsageProvidersForScheduledRefresh,
} from "./agentOrchestrator";

test("scheduled usage collection selects only installed supported providers and dedupes Kimi aliases", () => {
  assert.deepEqual(
    runtimeAccountUsageProvidersForRuntimes(["claude", "codex", "kimi", "kimi-sdk", "pi", "claude", "grok", "antigravity"], [DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY]),
    ["claude", "codex", "kimi", "grok", "antigravity"],
  );
  assert.deepEqual(runtimeAccountUsageProvidersForRuntimes(["pi", "cursor"], []), []);
});

test("Antigravity's usage is read only on a Computer whose daemon advertises it reads it", () => {
  assert.deepEqual(runtimeAccountUsageProvidersForRuntimes(["claude", "antigravity"], []), ["claude"], "an older Computer: never asked");
  assert.deepEqual(runtimeAccountUsageProvidersForRuntimes(["antigravity"], new Set([DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY])), ["antigravity"]);
});

test("scheduled usage collection skips detected runtimes no agent on the Computer uses (#proj-runtime:#120)", () => {
  const caps = new Set([DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY]);
  assert.deepEqual(
    runtimeAccountUsageProvidersForScheduledRefresh(["claude", "codex", "antigravity"], ["codex"], caps),
    ["codex"],
    "installed but unused runtimes (antigravity, claude) are never polled in the background",
  );
  assert.deepEqual(
    runtimeAccountUsageProvidersForScheduledRefresh(["claude", "codex", "antigravity"], [], caps),
    [],
    "no agents on this Computer: no background polling",
  );
  assert.deepEqual(
    runtimeAccountUsageProvidersForScheduledRefresh(["kimi-sdk"], ["kimi"], caps),
    ["kimi"],
    "Kimi CLI agent matches kimi-sdk detected runtime",
  );
  assert.deepEqual(
    runtimeAccountUsageProvidersForScheduledRefresh(["kimi"], ["kimi-sdk"], caps),
    ["kimi"],
    "kimi-sdk alias matches detected kimi runtime",
  );
  assert.deepEqual(
    runtimeAccountUsageProvidersForScheduledRefresh(["codex"], ["claude", "codex"], caps),
    ["codex"],
    "undetected runtime is not polled even if an agent is configured with it",
  );
  assert.deepEqual(
    runtimeAccountUsageProvidersForScheduledRefresh(["codex", "antigravity"], ["codex", "antigravity"], []),
    ["codex"],
    "Antigravity still requires daemon capability even when an agent uses it",
  );
  assert.deepEqual(
    runtimeAccountUsageProvidersForScheduledRefresh(["codex", "antigravity"], ["codex", "antigravity"], caps),
    ["codex"],
    "Antigravity is excluded from periodic background polling while usage reads go through agy -p (#oar-raft:d4df26f6)",
  );
  assert.deepEqual(
    runtimeAccountUsageProvidersForScheduledRefresh(["antigravity"], ["antigravity"], caps),
    [],
    "Antigravity-only Computer runs no scheduled usage polling",
  );
});

test("scheduled usage collection uses stable 15-17 minute machine jitter", () => {
  const first = runtimeAccountUsageIntervalMs("machine-a");
  assert.equal(first, runtimeAccountUsageIntervalMs("machine-a"));
  assert.ok(first >= 15 * 60_000);
  assert.ok(first < 17 * 60_000);
});
