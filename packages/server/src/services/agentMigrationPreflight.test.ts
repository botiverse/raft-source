import assert from "node:assert/strict";
import { test } from "vitest";
import type { RuntimeAuthStatusReport } from "@botiverse/raft-shared";
import { runMigrationTargetPreflight, type MigrationPreflightDeps } from "./agentMigrationPreflight";

// #proj-raft-computer:#135: who is asked, and what stands in when the target
// does not answer. Over the rate limit nothing is sent to the Computer.

function deps(options: { allow?: boolean; stored?: RuntimeAuthStatusReport | null } = {}): MigrationPreflightDeps & { allowed: number } {
  const state = {
    allowed: 0,
    allow: async () => { state.allowed += 1; return options.allow ?? true; },
    storedStatus: async () => options.stored ?? null,
  };
  return state;
}

const AGENT = { runtime: "claude", model: "sonnet" };
const report = (kind: "logged_in" | "logged_out"): RuntimeAuthStatusReport => ({ collectedAt: new Date(0).toISOString(), runtimes: { claude: { kind } } }) as RuntimeAuthStatusReport;

test("the target's answer, checked by the shared schema", async () => {
  const calls: unknown[] = [];
  const result = await runMigrationTargetPreflight({
    orchestrator: { runtimePreflight: async (...args) => { calls.push(args); return { kind: "usage_limit", untilMs: 5 }; } },
    userId: "u", targetMachineId: "m", agent: AGENT, deps: deps(),
  });
  assert.deepEqual(result, { result: { kind: "usage_limit", untilMs: 5 }, source: "computer" });
  assert.deepEqual(calls, [["m", "claude", "sonnet"]]);
});

test("no answer, an old daemon or an unreadable answer falls back to the stored status: signed out needs a login, anything else is unverified", async () => {
  for (const [answer, stored, expected, storedSignedIn] of [
    [async () => null, report("logged_out"), "needs_login", undefined],
    [async () => null, report("logged_in"), "unverified", true],
    [async () => null, null, "unverified", undefined],
    [async () => ({ kind: "usable", account: "x" }), null, "unverified", undefined],
    [async () => { throw new Error("computer_timeout"); }, report("logged_out"), "needs_login", undefined],
  ] as const) {
    const result = await runMigrationTargetPreflight({
      orchestrator: { runtimePreflight: answer },
      userId: "u", targetMachineId: "m", agent: AGENT, deps: deps({ stored }),
    });
    assert.deepEqual(result, {
      result: { kind: expected },
      source: "stored_status",
      ...(storedSignedIn ? { storedSignedIn } : {}),
    });
  }
});

test("a failing rate-limit store never fails the start: nothing is sent, the stored status answers", async () => {
  let sent = 0;
  const result = await runMigrationTargetPreflight({
    orchestrator: { runtimePreflight: async () => { sent += 1; return { kind: "usable" }; } },
    userId: "u", targetMachineId: "m", agent: AGENT,
    deps: { allow: async () => { throw new Error("redis down"); }, storedStatus: async () => report("logged_out") },
  });
  assert.deepEqual(result, { result: { kind: "needs_login" }, source: "stored_status" });
  assert.equal(sent, 0);
});

test("over the rate limit nothing is sent; an agent on its own credentials is not asked at all", async () => {
  let sent = 0;
  const orchestrator = { runtimePreflight: async () => { sent += 1; return { kind: "usable" }; } };
  const limited = await runMigrationTargetPreflight({ orchestrator, userId: "u", targetMachineId: "m", agent: AGENT, deps: deps({ allow: false, stored: report("logged_out") }) });
  assert.deepEqual(limited, { result: { kind: "needs_login" }, source: "stored_status" });
  const ownDeps = deps();
  const own = await runMigrationTargetPreflight({ orchestrator, userId: "u", targetMachineId: "m", agent: { ...AGENT, envVars: { CLAUDE_CONFIG_DIR: "/own" } }, deps: ownDeps });
  assert.deepEqual(own, { result: { kind: "unverified" }, source: "not_asked" });
  assert.equal(ownDeps.allowed, 0, "not counted against the limit either");
  assert.equal(sent, 0);
});
