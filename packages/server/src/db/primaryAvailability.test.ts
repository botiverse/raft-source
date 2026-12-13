import assert from "node:assert/strict";
import { primaryAvailabilityEnforced, withPrimaryRequestGuard, isPrimaryUnavailableError, observePrimaryError, PrimaryAvailability, primaryJobReady, registerPrimaryAdmissionCheck, primaryAdmissionOpen, primaryAvailability, primaryCheckoutBlocked, withPrimaryProbe } from "./primaryAvailability";
import * as semanticTrace from "../tracing/semanticTrace";

test.each([false, true])("traces availability transitions once with enforcing=%s", (enforcing) => {
  vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", String(enforcing));
  const trace = vi.spyOn(semanticTrace, "recordTraceEvent").mockImplementation(() => {});
  const original = { ...primaryAvailability };
  const disconnect = primaryDisconnect();
  try {
    for (let i = 0; i < 4; i++) primaryAvailability.recordProbe(false, disconnect);
    for (let i = 0; i < 3; i++) primaryAvailability.recordProbe(true);
    for (let i = 0; i < 3; i++) primaryAvailability.recordFailure();
    primaryAvailability.recordProbe(false, disconnect);
    const event = "server.db.primary_availability.changed";
    assert.deepEqual(trace.mock.calls, [
      [event, { available: false, enforcing, reason: "consecutive_probe_failures" }],
      [event, { available: true, enforcing, reason: "healthy_probes" }],
      [event, { available: false, enforcing, reason: "request_burst_confirmed" }],
    ]);
  } finally {
    trace.mockRestore();
    Object.assign(primaryAvailability, original);
  }
});

function primaryDisconnect() {
  const err = Object.assign(new Error("server shut down"), { code: "57P01" });
  observePrimaryError(err);
  return new Error("query failed", { cause: err });
}

test("only consecutive transport-failed probes count, recovery needs two healthy probes", () => {
  vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", "true");
  const changes: boolean[] = [];
  const state = new PrimaryAvailability((up) => changes.push(up));
  const disconnected = primaryDisconnect();
  const ready = primaryJobReady(state, 3000);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(10000);
    state.recordFailure(); // request signal, excluded from the probe snapshot
    state.recordProbe(false, disconnected);
    state.recordProbe(false, new Error("timeout exceeded when trying to connect"));
    assert.equal(state.snapshot().consecutiveProbeFailures, 1);
    for (let i = 0; i < 2; i++) state.recordProbe(false, disconnected);
    assert.deepEqual(state.snapshot(), { admissionEpoch: 1, consecutiveProbeFailures: 3, firstFailedProbeAtMs: 10000, lastProbeAtMs: 10000, fastFail: true });
    assert.equal(ready(), false);
    state.recordProbe(true);
    assert.equal(state.available, false);
    state.recordProbe(true);
    assert.deepEqual(changes, [false, true]);
    assert.equal(ready(), false);
    vi.setSystemTime(13000);
    assert.equal(ready(), true);
  } finally { vi.useRealTimers(); }
});

test("only primary-attributed transport errors (including wrapped ones) map to unavailability", () => {
  assert.equal(isPrimaryUnavailableError(primaryDisconnect()), true);
  assert.equal(isPrimaryUnavailableError(Object.assign(new Error("other upstream"), { code: "ECONNRESET" })), false);
  for (const error of [new Error("timeout exceeded when trying to connect"), new Error("Connection timed out while waiting for a connect permit"), Object.assign(new Error(), {code: "57014"})]) {
    observePrimaryError(error);
    assert.equal(isPrimaryUnavailableError(error), false);
  }
});

test("startup and recovery require a healthy vote for this outage epoch; refresh misses do not close admitted writes", () => {
  vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", "true");
  let acknowledged: number | null = null;
  const remove = registerPrimaryAdmissionCheck((epoch) => epoch === acknowledged);
  const original = { ...primaryAvailability };
  try {
    assert.equal(primaryAdmissionOpen(), false);
    assert.equal(primaryCheckoutBlocked(), true);
    assert.equal(primaryJobReady()(), false);
    assert.equal(withPrimaryProbe(primaryCheckoutBlocked), false);
    acknowledged = primaryAvailability.admissionEpoch;
    assert.equal(primaryAdmissionOpen(), true);
    acknowledged = null;
    assert.equal(primaryCheckoutBlocked(), false);
    const disconnect = primaryDisconnect();
    for (let i = 0; i < 3; i++) primaryAvailability.recordProbe(false, disconnect);
    assert.equal(primaryCheckoutBlocked(), true);
    primaryAvailability.recordProbe(true);
    primaryAvailability.recordProbe(true);
    assert.equal(primaryCheckoutBlocked(), true);
    acknowledged = primaryAvailability.admissionEpoch;
    assert.equal(primaryCheckoutBlocked(), false);
  } finally {
    remove();
    Object.assign(primaryAvailability, original);
  }
});

afterEach(() => vi.unstubAllEnvs());

test("request bursts share one confirmation and a queue timeout preserves the evidence", () => {
  const state = new PrimaryAvailability();
  state.requestProbe = vi.fn();
  const failBurst = () => { for (let i = 0; i < 10; i++) state.recordFailure(); };
  failBurst();
  assert.equal(state.available, true);
  assert.equal(vi.mocked(state.requestProbe).mock.calls.length, 1);
  state.recordProbe(true);
  state.recordProbe(false, primaryDisconnect());
  assert.equal(state.available, true);
  failBurst();
  assert.equal(vi.mocked(state.requestProbe).mock.calls.length, 2);
  state.recordProbe(false, new Error("timeout exceeded when trying to connect"));
  assert.equal(state.available, true);
  state.recordProbe(false, primaryDisconnect());
  assert.equal(state.available, false);
});

test("production observes trips while requests, admission and jobs continue normally", () => {
  vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", undefined);
  vi.stubEnv("DEPLOYMENT_ENV", "staging");
  assert.equal(primaryAvailabilityEnforced(), true);
  vi.stubEnv("DEPLOYMENT_ENV", "production");
  assert.equal(primaryAvailabilityEnforced(), false);
  const original = { ...primaryAvailability };
  const remove = registerPrimaryAdmissionCheck(() => false);
  try {
    for (let i = 0; i < 3; i++) primaryAvailability.recordProbe(false, primaryDisconnect());
    assert.equal(primaryAvailability.available, false);
    assert.equal(primaryAvailability.snapshot().fastFail, false);
    assert.equal(primaryAdmissionOpen(), true);
    assert.equal(withPrimaryRequestGuard(primaryCheckoutBlocked), false);
    assert.equal(primaryJobReady()(), true);
  } finally { remove(); Object.assign(primaryAvailability, original); }
});
