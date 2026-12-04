// #proj-runtime:#107: every credential-invalid hold has an end. A record not
// recorded again within CREDENTIAL_INVALID_HOLD_MAX_MS is released `expired`
// (no evidence: the hosts state `wait_ended`); the next real request decides.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CREDENTIAL_INVALID_HOLD_MAX_MS, ProviderLimitLedger, ledgerReleaseCause, type ProviderLimitChange } from "./providerLimitLedger";
import { RUNTIME_READINESS_FILE, RuntimeReadinessStore, SHARED_LOGIN_FINDING_MAX_AGE_MS } from "./runtimeReadinessStore";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function released(ledger: ProviderLimitLedger): Array<Extract<ProviderLimitChange, { kind: "invalid_released" }>> {
  const changes: Array<Extract<ProviderLimitChange, { kind: "invalid_released" }>> = [];
  ledger.subscribe((change) => { if (change.kind === "invalid_released") changes.push(change); });
  return changes;
}

test("the bound is 6 h; an expiry is no evidence: a stated hold it ends says wait_ended", () => {
  assert.equal(CREDENTIAL_INVALID_HOLD_MAX_MS, 6 * 60 * 60_000);
  assert.equal(ledgerReleaseCause("expired"), "wait_ended");
  assert.equal(ledgerReleaseCause("model_output"), "ledger");
  assert.equal(ledgerReleaseCause("trial_passed"), "ledger");
});

test("every reason expires at its recording plus the bound, announced to both hosts with who showed it", () => {
  let now = 1_000_000;
  const ledger = new ProviderLimitLedger({ now: () => now, invalidHoldMaxMs: 60_000 });
  const changes = released(ledger);
  ledger.recordInvalid("shared:claude", { invalidReason: "billing", recordedAtMs: now }, { host: "legacy", agentId: "a1" });
  ledger.recordInvalid("shared:claude", { invalidReason: "user_model_access", model: "opus", recordedAtMs: now + 10_000 }, { host: "oar", agentId: "a2" });
  ledger.recordInvalid("agent:a3", { invalidReason: "user_reauth", recordedAtMs: now + 20_000 }, { host: "legacy", agentId: "a3" });

  now += 59_999;
  assert.deepEqual(ledger.expireInvalid(), [], "not yet");
  now += 1;
  assert.deepEqual(ledger.expireInvalid().map((record) => record.invalidReason), ["billing"]);
  assert.equal(ledger.invalidFor("shared:claude", "sonnet"), undefined, "billing (the whole sign-in) is over");
  assert.equal(ledger.invalidFor("shared:claude", "opus")?.invalidReason, "user_model_access", "the plan record has its own end");
  now += 20_000;
  assert.deepEqual(ledger.expireInvalid().map((record) => record.invalidReason).sort(), ["user_model_access", "user_reauth"]);
  assert.equal(ledger.hasAnyInvalid(), false);
  assert.deepEqual(changes.map((change) => change.cause), ["expired", "expired", "expired"]);
  assert.deepEqual(changes[0]!.shown, [{ agentId: "a1", host: "legacy", reason: "billing", shownAs: "own_error" }], "the hosts tell the server for whoever showed it");
  assert.deepEqual(changes[0]!.source, { host: "daemon" });
});

test("recording it again (a failed real request, a failed trial) moves the end", () => {
  let now = 1_000_000;
  const ledger = new ProviderLimitLedger({ now: () => now, invalidHoldMaxMs: 60_000 });
  ledger.recordInvalid("shared:codex", { invalidReason: "user_reauth", recordedAtMs: now }, { host: "legacy" });
  now += 50_000;
  ledger.recordInvalid("shared:codex", { invalidReason: "user_reauth", recordedAtMs: now }, { host: "oar" });
  now += 50_000;
  assert.deepEqual(ledger.expireInvalid(), [], "the second recording's end counts");
  now += 10_000;
  assert.equal(ledger.expireInvalid().length, 1);
});

test("its own timer releases it; a release before then (model output) leaves nothing to expire", async () => {
  const ledger = new ProviderLimitLedger({ invalidHoldMaxMs: 40 });
  const changes = released(ledger);
  ledger.recordInvalid("shared:claude", { invalidReason: "billing", recordedAtMs: Date.now() }, { host: "legacy" });
  ledger.recordInvalid("agent:b", { invalidReason: "billing", recordedAtMs: Date.now() }, { host: "legacy" });
  ledger.releaseInvalid("agent:b", "model_output", { host: "legacy" });
  await sleep(120);
  assert.deepEqual(changes.map((change) => `${change.key}:${change.cause}`), ["agent:b:model_output", "shared:claude:expired"]);
  assert.equal(ledger.hasAnyInvalid(), false);
  ledger.close();
});

test("the readiness file forgets an expired finding and leaves the other runners no end (it is no evidence); the restore bound is the hold bound", () => {
  assert.equal(SHARED_LOGIN_FINDING_MAX_AGE_MS, CREDENTIAL_INVALID_HOLD_MAX_MS);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-readiness-expiry-"));
  const file = path.join(home, "machines", "machine-a", RUNTIME_READINESS_FILE);
  let now = Date.now();
  const ledger = new ProviderLimitLedger({ now: () => now });
  const store = new RuntimeReadinessStore({ file, now: () => now });
  store.load();
  store.attach(ledger);
  ledger.recordInvalid("shared:claude", { invalidReason: "user_reauth", recordedAtMs: now, code: "verification_required" }, { host: "legacy" });
  assert.ok(store.entry("shared:claude"));
  now += CREDENTIAL_INVALID_HOLD_MAX_MS;
  ledger.expireInvalid();
  assert.equal(store.entry("shared:claude"), undefined);
  const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { credentials: Record<string, unknown>; ended?: Record<string, unknown> };
  assert.deepEqual(doc.credentials, {});
  assert.equal(doc.ended, undefined, "no end for the other runners");
  store.close();
  ledger.close();
});
