// The circuit breaker of an invalid sign-in (credentialTrials.ts): trials at
// growing waits, one per credential, released on a working read.
import assert from "node:assert/strict";
import { CredentialTrials, type CredentialTrialVerdict } from "./credentialTrials";
import { ProviderLimitLedger } from "./providerLimitLedger";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

function setup(verdicts: CredentialTrialVerdict[], options: { firstDelayMs?: number; maxDelayMs?: number; minGapMs?: number } = {}) {
  const ledger = new ProviderLimitLedger();
  const trials = new CredentialTrials(ledger, { firstDelayMs: 20, maxDelayMs: 60, minGapMs: 1_000, ...options });
  const runs: string[] = [];
  const traces: Array<Record<string, unknown>> = [];
  let answer: (() => void) | null = null;
  let gate: Promise<void> | null = null;
  trials.addProber((key) => ({
    host: "oar",
    agentId: "a1",
    run: async () => {
      runs.push(key);
      if (gate) await gate;
      return verdicts.shift() ?? "inconclusive";
    },
    trace: (attrs) => { traces.push(attrs); },
  }));
  const hold = (recordedAtMs = Date.now()) => ledger.recordInvalid("shared:claude", { invalidReason: "user_reauth", recordedAtMs, code: "verification_required" }, { host: "oar", agentId: "a1" });
  return {
    ledger, trials, runs, traces, hold,
    holdGate: () => { gate = new Promise<void>((resolve) => { answer = resolve; }); },
    openGate: () => { answer?.(); gate = null; },
  };
}

test("a still-refused sign-in is recorded again and tried at doubling waits, capped; a working read releases it as trial_passed", async () => {
  const { ledger, runs, traces, hold } = setup(["invalid", "inconclusive", "invalid", "valid"]);
  const released: string[] = [];
  ledger.subscribe((change) => { if (change.kind === "invalid_released") released.push(change.cause); });
  const first = hold(Date.now() - 1_000);
  await until(() => released.length === 1, "released by a trial", 3_000);
  assert.equal(runs.length, 4);
  assert.deepEqual(traces.map((each) => each.outcome), ["re_recorded", "backoff", "re_recorded", "released"]);
  assert.deepEqual(traces.slice(0, 3).map((each) => each.next_trial_in_ms), [40, 60, 60], "5 min doubling, capped at 30 min (scaled)");
  assert.deepEqual(released, ["trial_passed"]);
  assert.equal(ledger.hasInvalid("shared:claude"), false);
  assert.ok(first.recordedAtMs < Date.now());
});

test("a re-recorded finding carries the trial's time and keeps its readiness code", async () => {
  const { ledger, hold, traces } = setup(["invalid"], { firstDelayMs: 10 });
  // #proj-runtime:#107: within the hold bound (an older finding has expired).
  const foundAtMs = Date.now() - 60 * 60_000;
  hold(foundAtMs);
  await until(() => traces.length === 1, "the first trial");
  const record = ledger.invalidFor("shared:claude", null);
  assert.equal(record?.code, "verification_required");
  assert.ok((record?.recordedAtMs ?? 0) > foundAtMs, "confirmed now: it does not age out of the readiness file (nor expire)");
});

test("one trial per credential: a start asking while one runs adds none; a start within the gap adds none; none without a prober", async () => {
  const { trials, runs, hold, holdGate, openGate, traces } = setup(["inconclusive", "valid"], { firstDelayMs: 60_000 });
  holdGate();
  hold();
  trials.trialNow("shared:claude", "agent_start");
  trials.trialNow("shared:claude", "agent_start");
  trials.trialNow("shared:claude", "restored");
  assert.equal(runs.length, 1);
  openGate();
  await until(() => traces.length === 1, "the trial's end");
  trials.trialNow("shared:claude", "agent_start");
  assert.equal(runs.length, 1, "within the gap");

  const lonely = new CredentialTrials(new ProviderLimitLedger(), { firstDelayMs: 5 });
  lonely.trialNow("shared:claude", "agent_start");
  assert.equal(lonely.running("shared:claude"), false, "nothing to try without a record or a prober");
});

test("plan and billing records are not tried; a release during the trial drops its reading", async () => {
  const { ledger, trials, runs, holdGate, openGate, hold, traces } = setup(["valid"], { firstDelayMs: 60_000 });
  ledger.recordInvalid("shared:claude", { invalidReason: "billing", recordedAtMs: Date.now() }, { host: "oar" });
  trials.trialNow("shared:claude", "agent_start");
  assert.equal(runs.length, 0);
  ledger.releaseInvalid("shared:claude", "credentials_changed", { host: "legacy" });

  holdGate();
  hold();
  trials.trialNow("shared:claude", "agent_start");
  ledger.releaseInvalid("shared:claude", "credentials_changed", { host: "legacy" });
  openGate();
  await until(() => traces.length === 1, "the trial's end");
  assert.equal(traces[0]!.outcome, "already_released");
});

test("a passed trial followed by a refusal within one wait counts as failed: the waits keep doubling instead of starting over", async () => {
  const { ledger, traces, hold } = setup(["valid", "valid", "valid"], { firstDelayMs: 20, maxDelayMs: 1_000 });
  hold(Date.now() - 1_000);
  await until(() => traces.length === 1, "the first trial");
  assert.equal(traces[0]!.outcome, "released");
  // The usage read worked, the next turn is refused again at once.
  hold();
  await until(() => traces.length === 2, "the second trial");
  assert.deepEqual([traces[1]!.outcome, traces[1]!.failures], ["released", 1], "counted as a failure");
  hold();
  await until(() => traces.length === 3, "the third trial");
  assert.equal(traces[2]!.failures, 2, "the wait keeps doubling (20, 40, 80 ms scaled)");
  assert.equal(ledger.hasInvalid("shared:claude"), false);
});

test("a backoff that finds no prober looks again at the longest wait; close ends every wait, so no read runs after a shutdown", async () => {
  const ledger = new ProviderLimitLedger();
  const trials = new CredentialTrials(ledger, { firstDelayMs: 10, maxDelayMs: 40, minGapMs: 0 });
  let available = false;
  let runs = 0;
  trials.addProber(() => (available ? { host: "oar", run: async () => { runs += 1; return "inconclusive"; }, trace: () => {} } : null));
  ledger.recordInvalid("shared:claude", { invalidReason: "user_reauth", recordedAtMs: Date.now() }, { host: "oar" });
  await sleep(25);
  assert.equal(runs, 0, "no prober yet");
  available = true;
  await until(() => runs === 1, "looked again without a new record");

  trials.close();
  await sleep(120);
  assert.equal(runs, 1, "nothing after close");
  trials.trialNow("shared:claude", "agent_start");
  assert.equal(runs, 1);
});
