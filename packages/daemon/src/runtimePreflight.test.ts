import assert from "node:assert/strict";

import { runtimePreflightResultSchema, type RuntimeAuthRuntime, type RuntimeAuthStatus } from "@botiverse/raft-shared";

import { ProviderLimitLedger } from "./providerLimitLedger";
import { RuntimePreflightHost, type RuntimePreflightHostMessage } from "./runtimePreflight";

// #proj-raft-computer:#135 item 4: the migration preflight is read only (one
// status query, shared while it runs; no session, no model call, no usage
// read), answers one of six kinds and a usage limit's end, and never carries
// an account.

const NOW = 1_000_000;

function host(status: RuntimeAuthStatus | (() => Promise<RuntimeAuthStatus>), ledger?: ProviderLimitLedger) {
  const sent: RuntimePreflightHostMessage[] = [];
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const reads: RuntimeAuthRuntime[] = [];
  const preflight = new RuntimePreflightHost({
    readStatus: async (runtime) => {
      reads.push(runtime);
      return typeof status === "function" ? status() : status;
    },
    ledger: () => ledger,
    send: (message) => sent.push(message),
    recordEvent: (name, attrs) => events.push({ name, attrs }),
    now: () => NOW,
  });
  return { preflight, sent, events, reads };
}

const SIGNED_IN: RuntimeAuthStatus = { kind: "logged_in", account: { email: "someone@example.com" } } as RuntimeAuthStatus;

test("signed in with nothing recorded is usable, and the answer carries no account", async () => {
  const { preflight, sent, events, reads } = host(SIGNED_IN, new ProviderLimitLedger());
  await preflight.answer("r1", "claude", "sonnet");
  assert.deepEqual(sent, [{ type: "machine:runtime:preflight:result", requestId: "r1", result: { kind: "usable" } }]);
  assert.deepEqual(reads, ["claude"]);
  assert.equal(JSON.stringify(sent).includes("someone@example.com"), false);
  assert.deepEqual(events, [{ name: "daemon.runtime.preflight", attrs: { runtime: "claude", outcome: "usable", duration_ms: 0 } }]);
  assert.equal(runtimePreflightResultSchema.safeParse(sent[0]!.result).success, true);
});

test("signed out needs a login, even when a rejection is also recorded", async () => {
  const ledger = new ProviderLimitLedger();
  ledger.recordInvalid("shared:claude", { invalidReason: "user_reauth", recordedAtMs: NOW - 10 }, { host: "oar" });
  const { preflight, sent } = host({ kind: "logged_out" }, ledger);
  await preflight.answer("r1", "claude", undefined);
  assert.deepEqual(sent[0]!.result, { kind: "needs_login" });
});

test("a recorded rejection of the machine login is credential_invalid while the status still reads signed in (a revoked Codex token)", async () => {
  const ledger = new ProviderLimitLedger();
  ledger.recordInvalid("shared:codex", { invalidReason: "user_reauth", recordedAtMs: NOW - 10 }, { host: "legacy" });
  const { preflight, sent } = host(SIGNED_IN, ledger);
  await preflight.answer("r1", "codex", undefined);
  assert.deepEqual(sent[0]!.result, { kind: "credential_invalid" });
});

test("a model the plan does not include holds only that model", async () => {
  const ledger = new ProviderLimitLedger();
  ledger.recordInvalid("shared:claude", { invalidReason: "user_model_access", model: "opus", recordedAtMs: NOW - 10 }, { host: "oar" });
  const { preflight, sent } = host(SIGNED_IN, ledger);
  await preflight.answer("r1", "claude", "opus");
  await preflight.answer("r2", "claude", "sonnet");
  assert.deepEqual(sent.map((message) => message.result.kind), ["credential_invalid", "usable"]);
});

test("an agent's own credential (another key) does not count against the machine login", async () => {
  const ledger = new ProviderLimitLedger();
  ledger.recordInvalid("agent:a1", { invalidReason: "user_reauth", recordedAtMs: NOW - 10 }, { host: "oar" });
  const { preflight, sent } = host(SIGNED_IN, ledger);
  await preflight.answer("r1", "claude", undefined);
  assert.deepEqual(sent[0]!.result, { kind: "usable" });
});

test("a running usage limit answers usage_limit with its end; a transient rate limit or an elapsed one does not", async () => {
  const quota = new ProviderLimitLedger();
  quota.set("shared:claude", { attempts: 1, reason: "quota", untilMs: NOW + 3_600_000.5, providerLimitKind: "quota_exhausted", recordedAtMs: NOW - 10 });
  const transient = new ProviderLimitLedger();
  transient.set("shared:claude", { attempts: 1, reason: "429", untilMs: NOW + 90_000, providerLimitKind: "transient_rate_limit", recordedAtMs: NOW - 10 });
  const elapsed = new ProviderLimitLedger();
  elapsed.set("shared:claude", { attempts: 1, reason: "quota", untilMs: NOW - 1, providerLimitKind: "quota_exhausted", recordedAtMs: NOW - 10 });
  const results = [];
  for (const ledger of [quota, transient, elapsed]) {
    const { preflight, sent } = host(SIGNED_IN, ledger);
    await preflight.answer("r", "claude", undefined);
    results.push(sent[0]!.result);
  }
  assert.deepEqual(results, [{ kind: "usage_limit", untilMs: NOW + 3_600_000 }, { kind: "usable" }, { kind: "usable" }]);
  assert.equal(runtimePreflightResultSchema.safeParse(results[0]).success, true);
});

test("a pool's usage limit holds only agents in that pool (Antigravity: Claude models vs Gemini)", async () => {
  const ledger = new ProviderLimitLedger();
  ledger.set("shared:antigravity", { attempts: 1, reason: "quota", untilMs: NOW + 60_000, providerLimitKind: "quota_exhausted", pool: "gemini", recordedAtMs: NOW - 10 });
  const { preflight, sent } = host(SIGNED_IN, ledger);
  await preflight.answer("r1", "antigravity", "gemini-3-pro");
  await preflight.answer("r2", "antigravity", "claude-sonnet-4-5");
  assert.deepEqual(sent.map((message) => message.result.kind), ["usage_limit", "usable"]);
});

test("a status the query cannot decide, a runtime not here, an unknown runtime or a failing read is unverified", async () => {
  const outcomes = [];
  for (const [status, runtime] of [
    [{ kind: "unknown" }, "claude"],
    [{ kind: "unavailable", reason: "not_installed" }, "claude"],
    [SIGNED_IN, "not-a-runtime"],
    [() => Promise.reject(new Error("boom")), "claude"],
  ] as const) {
    const { preflight, sent, reads } = host(status as RuntimeAuthStatus, new ProviderLimitLedger());
    await preflight.answer("r", runtime, undefined);
    outcomes.push([sent[0]!.result.kind, reads.length]);
  }
  assert.deepEqual(outcomes, [["unverified", 1], ["unverified", 1], ["unverified", 0], ["unverified", 1]]);
});

test("a runtime with no sign-in on the Computer (dsh, bottega) answers no_sign_in, not unverified; a recorded rejection still wins", async () => {
  const outcomes = [];
  for (const runtime of ["dsh", "bottega"]) {
    const { preflight, sent, reads } = host({ kind: "unknown" } as RuntimeAuthStatus, new ProviderLimitLedger());
    await preflight.answer("r", runtime, undefined);
    outcomes.push([sent[0]!.result.kind, reads[0]]);
    assert.equal(runtimePreflightResultSchema.safeParse(sent[0]!.result).success, true);
  }
  assert.deepEqual(outcomes, [["no_sign_in", "dsh"], ["no_sign_in", "bottega"]]);
  const ledger = new ProviderLimitLedger();
  ledger.recordInvalid("shared:dsh", { invalidReason: "user_reauth", recordedAtMs: NOW - 10 }, { host: "oar" });
  const { preflight, sent } = host({ kind: "unknown" } as RuntimeAuthStatus, ledger);
  await preflight.answer("r", "dsh", undefined);
  assert.deepEqual(sent[0]!.result, { kind: "credential_invalid" });
  const failing = host(() => Promise.reject(new Error("boom")));
  await failing.preflight.answer("r", "dsh", undefined);
  assert.deepEqual(failing.sent[0]!.result, { kind: "unverified" });
  const missing = host({ kind: "unavailable", reason: "not_installed" } as RuntimeAuthStatus, new ProviderLimitLedger());
  await missing.preflight.answer("r", "dsh", undefined);
  assert.deepEqual(missing.sent[0]!.result, { kind: "unverified" });
});

test("requests for one runtime during a status query share it: one query, every request answered", async () => {
  let resolve!: (status: RuntimeAuthStatus) => void;
  const { preflight, sent, reads } = host(() => new Promise((done) => { resolve = done; }));
  const first = preflight.answer("r1", "claude", undefined);
  const second = preflight.answer("r2", "claude", undefined);
  await Promise.resolve();
  resolve(SIGNED_IN);
  await Promise.all([first, second]);
  assert.equal(reads.length, 1);
  assert.deepEqual(sent.map((message) => [message.requestId, message.result.kind]), [["r1", "usable"], ["r2", "usable"]]);
  // The next request reads again.
  const third = preflight.answer("r3", "claude", undefined);
  await Promise.resolve();
  resolve({ kind: "logged_out" });
  await third;
  assert.equal(reads.length, 2);
  assert.deepEqual(sent[2]!.result, { kind: "needs_login" });
});

test("the shared schema refuses anything beyond the six kinds and a limit's end", () => {
  assert.equal(runtimePreflightResultSchema.safeParse({ kind: "usable", account: "x" }).success, false);
  assert.equal(runtimePreflightResultSchema.safeParse({ kind: "credential_invalid", reason: "billing" }).success, false);
  assert.equal(runtimePreflightResultSchema.safeParse({ kind: "maybe" }).success, false);
  assert.equal(runtimePreflightResultSchema.safeParse({ kind: "usage_limit" }).success, true);
});
