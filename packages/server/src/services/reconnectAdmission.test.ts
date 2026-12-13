import assert from "node:assert/strict";

import {
  disconnectProjectionDroppedTotal,
  reconnectAdmissionFallbackTimeoutsTotal,
  reconnectAdmissionLateAuthTotal,
  reconnectAdmissionOccupancySeconds,
  reconnectAdmissionRefusedTotal,
  reconnectAdmissionSlots,
  reconnectAdmissionSlotsInUse,
} from "../metrics";
import {
  __resetReconnectAdmissionForTests,
  admitWebHandshake,
  type AdmissionRefusal,
  configureReconnectAdmission,
  readReconnectAdmissionConfig,
  ReconnectAdmissionGate,
  setAdmissionRefusalSink,
  WEB_AUTH_CAP_MS,
  WEB_NO_RESUME_CAP_MS,
  WEB_RESUME_CEILING_MS,
  webAdmissionGate,
  webPendingHandshakeIpCount,
  WebRecoveryLease,
  withCeiling,
} from "./reconnectAdmission";

// Reconnect admission (#raft-botiverse-deployment:#304): a slot taken by an
// admitted reconnect must come back on every path, or the task refuses
// reconnects for good.

afterEach(() => {
  vi.useRealTimers();
  __resetReconnectAdmissionForTests();
});

type MetricValues = { values: Array<{ value: number; labels: Record<string, unknown>; metricName?: string }> };

/** Sum of the matching series; for a histogram, of its `_sum` (seconds). */
async function metricValue(metric: { get(): Promise<MetricValues> | MetricValues }, labels: Record<string, string>): Promise<number> {
  const { values } = await metric.get();
  return values
    .filter((v) => v.metricName === undefined || !/_(bucket|count)$/.test(v.metricName))
    .filter((v) => Object.entries(labels).every(([key, value]) => v.labels[key] === value))
    .reduce((sum, v) => sum + v.value, 0);
}

test("a gate exports its refusal series at 0 before any refusal, so increase() counts the first wave", async () => {
  reconnectAdmissionRefusedTotal.reset();
  new ReconnectAdmissionGate("computer", 2);
  new ReconnectAdmissionGate("web", 2);
  const { values } = await reconnectAdmissionRefusedTotal.get();
  const series = values.map((v) => `${v.labels.kind}/${v.labels.cause}=${v.value}`).sort();
  assert.deepEqual(series, ["computer/slots_full=0", "web/ip_pending=0", "web/slots_full=0"]);
});

test("the disconnect projection drop reasons are exported from import, at 0 until a drop", async () => {
  const { values } = await disconnectProjectionDroppedTotal.get();
  assert.deepEqual(values.map((v) => v.labels.reason).sort(), ["reconnected_local", "reowned", "superseded"]);
});

test("a disabled gate (0 slots) admits everything and holds nothing", () => {
  const gate = new ReconnectAdmissionGate("web", 0);
  assert.equal(gate.enabled, false);
  for (let i = 0; i < 100; i += 1) assert.ok(gate.tryAcquire());
  assert.equal(gate.full, false);
  assert.equal(gate.inUse, 0);
  assert.deepEqual(gate.snapshot(), { slots: 0, inUse: 0, waiting: 0, admitted: 0, refused: 0, fallbackTimeouts: 0 });
});

test("slots are taken up to the limit, the next is refused and counted, a release frees one, a second release is ignored", async () => {
  const gate = new ReconnectAdmissionGate("web", 2);
  const refusedBefore = await metricValue(reconnectAdmissionRefusedTotal, { kind: "web" });
  const a = gate.tryAcquire();
  const b = gate.tryAcquire();
  assert.ok(a && b);
  assert.equal(gate.full, true);
  assert.equal(gate.tryAcquire(), null);
  assert.equal(await metricValue(reconnectAdmissionRefusedTotal, { kind: "web" }), refusedBefore + 1);
  assert.equal(await metricValue(reconnectAdmissionSlotsInUse, { kind: "web" }), 2);
  assert.equal(await metricValue(reconnectAdmissionSlots, { kind: "web" }), 2);

  a.release("recovered");
  a.release("disconnect");
  assert.equal(gate.inUse, 1, "a lease counts once however often it is released");
  assert.ok(gate.tryAcquire());
  b.release("cap");
  assert.deepEqual(gate.snapshot(), { slots: 2, inUse: 1, waiting: 0, admitted: 3, refused: 1, fallbackTimeouts: 0 });
});

test("acquire waits first come first served; a freed slot passes straight to the oldest waiter; a wait that times out is counted and never takes a slot", async () => {
  vi.useFakeTimers();
  const gate = new ReconnectAdmissionGate("computer", 1);
  const timeoutsBefore = await metricValue(reconnectAdmissionFallbackTimeoutsTotal, { kind: "computer" });
  const holder = await gate.acquire(1_000);
  assert.ok(holder);
  const order: string[] = [];
  const first = gate.acquire(60_000).then((lease) => { order.push("first"); return lease; });
  const second = gate.acquire(60_000).then((lease) => { order.push("second"); return lease; });
  assert.equal(gate.snapshot().waiting, 2);

  holder.release("recovered");
  const firstLease = await first;
  assert.ok(firstLease);
  assert.deepEqual(order, ["first"]);
  assert.equal(gate.inUse, 1, "the slot moved to the waiter, it was not freed and taken again");

  await vi.advanceTimersByTimeAsync(60_000);
  assert.equal(await second, null, "no slot within the wait");
  assert.equal(gate.snapshot().fallbackTimeouts, 1);
  assert.equal(await metricValue(reconnectAdmissionFallbackTimeoutsTotal, { kind: "computer" }), timeoutsBefore + 1);
  assert.equal(gate.snapshot().waiting, 0);

  firstLease.release("recovered");
  assert.equal(gate.inUse, 0, "the timed-out waiter holds nothing");
});

describe("a web session's slot comes back on every path", () => {
  /** An authenticated session's slot (its token's signature verified). */
  const leaseOn = (gate: ReconnectAdmissionGate) => {
    const lease = new WebRecoveryLease(gate.tryAcquire()!, { tailMs: 2_000 });
    lease.onAuthenticated();
    return lease;
  };

  test("a handshake that never authenticates: at the auth cap (3 s), not the 15 s cap", async () => {
    vi.useFakeTimers();
    const gate = new ReconnectAdmissionGate("web", 1);
    const before = await metricValue(reconnectAdmissionOccupancySeconds, { kind: "web", release: "auth_cap" });
    let authPhaseEnds = 0;
    const lease = new WebRecoveryLease(gate.tryAcquire()!, { tailMs: 2_000, onAuthPhaseEnd: () => { authPhaseEnds += 1; } });
    assert.ok(WEB_AUTH_CAP_MS <= 3_000);
    await vi.advanceTimersByTimeAsync(WEB_AUTH_CAP_MS - 1);
    assert.equal(gate.inUse, 1);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(gate.inUse, 0);
    assert.equal(authPhaseEnds, 1);
    assert.equal(await metricValue(reconnectAdmissionOccupancySeconds, { kind: "web", release: "auth_cap" }), before + WEB_AUTH_CAP_MS / 1000);
    lease.onAuthenticated();
    lease.onClosed();
    assert.equal(authPhaseEnds, 1, "the pending phase ends once");
    assert.equal(gate.snapshot().admitted, 1);
  });

  test("the auth middleware refuses the socket: at once, before or after the signature check", async () => {
    vi.useFakeTimers();
    const gate = new ReconnectAdmissionGate("web", 2);
    const unsigned = new WebRecoveryLease(gate.tryAcquire()!, { tailMs: 2_000 });
    const notMember = leaseOn(gate);
    unsigned.onAuthRefused();
    notMember.onAuthRefused();
    assert.equal(gate.inUse, 0);
    await vi.advanceTimersByTimeAsync(WEB_NO_RESUME_CAP_MS);
    assert.equal(gate.inUse, 0);
  });

  test("authenticating after the slot went back (a CONNECT past the auth cap, or after a refusal) is counted, holds nothing", async () => {
    vi.useFakeTimers();
    const gate = new ReconnectAdmissionGate("web", 2);
    const late = await metricValue(reconnectAdmissionLateAuthTotal, { kind: "web", after: "auth_cap" });
    const afterRefusal = await metricValue(reconnectAdmissionLateAuthTotal, { kind: "web", after: "auth_refused" });
    const capped = new WebRecoveryLease(gate.tryAcquire()!, { tailMs: 2_000 });
    const refused = new WebRecoveryLease(gate.tryAcquire()!, { tailMs: 2_000 });
    refused.onAuthRefused();
    await vi.advanceTimersByTimeAsync(WEB_AUTH_CAP_MS);
    capped.onAuthenticated();
    capped.onAuthenticated();
    refused.onAuthenticated();
    assert.equal(gate.inUse, 0);
    assert.equal(await metricValue(reconnectAdmissionLateAuthTotal, { kind: "web", after: "auth_cap" }), late + 1, "counted once");
    assert.equal(await metricValue(reconnectAdmissionLateAuthTotal, { kind: "web", after: "auth_refused" }), afterRefusal + 1);
  });

  test("authenticated: the auth cap stops applying, the no-resume cap runs from authentication", async () => {
    vi.useFakeTimers();
    const gate = new ReconnectAdmissionGate("web", 1);
    let authPhaseEnds = 0;
    const lease = new WebRecoveryLease(gate.tryAcquire()!, { tailMs: 2_000, onAuthPhaseEnd: () => { authPhaseEnds += 1; } });
    await vi.advanceTimersByTimeAsync(WEB_AUTH_CAP_MS - 1);
    lease.onAuthenticated();
    assert.equal(authPhaseEnds, 1, "the pending phase ends at authentication");
    await vi.advanceTimersByTimeAsync(WEB_NO_RESUME_CAP_MS - 1);
    assert.equal(gate.inUse, 1);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(gate.inUse, 0);
    assert.equal(authPhaseEnds, 1);
  });

  test("sync:resume settled: after the tail", async () => {
    vi.useFakeTimers();
    const gate = new ReconnectAdmissionGate("web", 1);
    const before = await metricValue(reconnectAdmissionOccupancySeconds, { kind: "web", release: "recovered" });
    const lease = leaseOn(gate);
    lease.onResumeStarted();
    await vi.advanceTimersByTimeAsync(5_000);
    assert.equal(gate.inUse, 1, "held while the resume runs");
    lease.onResumeSettled();
    await vi.advanceTimersByTimeAsync(1_999);
    assert.equal(gate.inUse, 1, "held through the tail");
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(gate.inUse, 0);
    assert.equal(lease.released, true);
    assert.equal(await metricValue(reconnectAdmissionOccupancySeconds, { kind: "web", release: "recovered" }), before + 7, "occupancy is recorded (sum of seconds)");
  });

  test("no sync:resume (a first connect): at the cap", async () => {
    vi.useFakeTimers();
    const gate = new ReconnectAdmissionGate("web", 1);
    leaseOn(gate);
    await vi.advanceTimersByTimeAsync(WEB_NO_RESUME_CAP_MS - 1);
    assert.equal(gate.inUse, 1);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(gate.inUse, 0);
  });

  test("the transport closes first: at once, and the pending tail or cap does nothing more", async () => {
    vi.useFakeTimers();
    const gate = new ReconnectAdmissionGate("web", 1);
    const lease = leaseOn(gate);
    lease.onResumeStarted();
    lease.onClosed();
    assert.equal(gate.inUse, 0);
    lease.onResumeSettled();
    const other = gate.tryAcquire();
    assert.ok(other);
    await vi.advanceTimersByTimeAsync(WEB_RESUME_CEILING_MS * 2);
    assert.equal(gate.inUse, 1, "the closed session's timers never release someone else's slot");
  });

  test("a resume that never settles: at the ceiling", async () => {
    vi.useFakeTimers();
    const gate = new ReconnectAdmissionGate("web", 1);
    const lease = leaseOn(gate);
    lease.onResumeStarted();
    await vi.advanceTimersByTimeAsync(WEB_NO_RESUME_CAP_MS);
    assert.equal(gate.inUse, 1, "the cap stops applying once a resume started");
    await vi.advanceTimersByTimeAsync(WEB_RESUME_CEILING_MS - WEB_NO_RESUME_CAP_MS);
    assert.equal(gate.inUse, 0);
  });

  test("a later resume (a hasMore page) after the slot went back changes nothing", async () => {
    vi.useFakeTimers();
    const gate = new ReconnectAdmissionGate("web", 1);
    const lease = leaseOn(gate);
    lease.onResumeStarted();
    lease.onResumeSettled();
    await vi.advanceTimersByTimeAsync(2_000);
    assert.equal(gate.inUse, 0);
    lease.onResumeStarted();
    lease.onResumeSettled();
    lease.onClosed();
    assert.equal(gate.inUse, 0);
    assert.equal(gate.snapshot().admitted, 1);
  });
});

describe("admitWebHandshake: a bounded number of handshakes not yet authenticated per client IP", () => {
  test("default: 4 pending per IP, the 5th is refused", () => {
    configureReconnectAdmission({ webSlots: 10, daemonSlots: 0, webTailMs: 0 });
    const pending = [1, 2, 3, 4].map(() => admitWebHandshake("203.0.113.7"));
    assert.ok(pending.every(Boolean));
    assert.equal(admitWebHandshake("203.0.113.7"), null);
    pending[0]!.onAuthenticated();
    assert.ok(admitWebHandshake("203.0.113.7"), "one authenticated: room for one more");
  });

  test("limit 1: a second handshake from the same IP is refused (ip_pending) until the first authenticates; other IPs are not", async () => {
    configureReconnectAdmission({ webSlots: 4, daemonSlots: 0, webTailMs: 0, webPendingPerIp: 1 });
    const seen: AdmissionRefusal[] = [];
    setAdmissionRefusalSink((refusal) => { seen.push(refusal); });
    const before = await metricValue(reconnectAdmissionRefusedTotal, { kind: "web", cause: "ip_pending" });
    const first = admitWebHandshake("203.0.113.7");
    assert.ok(first);
    assert.equal(admitWebHandshake("203.0.113.7"), null);
    assert.ok(admitWebHandshake("198.51.100.2"), "another IP is admitted");
    assert.equal(webAdmissionGate().inUse, 2, "the refused handshake took no slot");
    assert.equal(webPendingHandshakeIpCount(), 2);
    first.onAuthenticated();
    assert.equal(webPendingHandshakeIpCount(), 1);
    assert.ok(admitWebHandshake("203.0.113.7"), "admitted once the first authenticated");
    assert.deepEqual(seen, [{ reason: "server_busy", source: "web", cause: "ip_pending", slotsInUse: 1, slots: 4 }]);
    assert.equal(await metricValue(reconnectAdmissionRefusedTotal, { kind: "web", cause: "ip_pending" }), before + 1);
  });

  test("the IP is free again when the pending handshake is refused by auth, capped or closed", async () => {
    vi.useFakeTimers();
    configureReconnectAdmission({ webSlots: 4, daemonSlots: 0, webTailMs: 0, webPendingPerIp: 1 });
    admitWebHandshake("203.0.113.7")!.onAuthRefused();
    const capped = admitWebHandshake("203.0.113.7");
    assert.ok(capped, "free after an auth refusal");
    await vi.advanceTimersByTimeAsync(WEB_AUTH_CAP_MS);
    assert.equal(capped.released, true);
    const closed = admitWebHandshake("203.0.113.7");
    assert.ok(closed, "free after the auth cap");
    closed.onClosed();
    assert.ok(admitWebHandshake("203.0.113.7"), "free after a close");
  });

  test("an unknown client address (null: a shared edge) skips the per-IP limit", () => {
    configureReconnectAdmission({ webSlots: 3, daemonSlots: 0, webTailMs: 0, webPendingPerIp: 1 });
    assert.ok(admitWebHandshake(null));
    assert.ok(admitWebHandshake(null));
    assert.equal(webAdmissionGate().inUse, 2);
    assert.equal(webPendingHandshakeIpCount(), 0);
  });

  test("every slot taken: refused as slots_full, whatever the IP", () => {
    configureReconnectAdmission({ webSlots: 1, daemonSlots: 0, webTailMs: 0 });
    const seen: AdmissionRefusal[] = [];
    setAdmissionRefusalSink((refusal) => { seen.push(refusal); });
    admitWebHandshake("203.0.113.7");
    assert.equal(admitWebHandshake("203.0.113.7"), null);
    assert.equal(admitWebHandshake("198.51.100.2"), null);
    assert.deepEqual(seen.map((refusal) => refusal.cause), ["slots_full", "slots_full"]);
  });
});

test("config: unset, 0, negative or garbage slots mean off; the tail defaults to 2000 ms and is clamped to 3000 ms", () => {
  assert.deepEqual(readReconnectAdmissionConfig({}), { webSlots: 0, daemonSlots: 0, webTailMs: 2_000, webPendingPerIp: 4 });
  assert.deepEqual(
    readReconnectAdmissionConfig({ SLOCK_RECONNECT_ADMISSION_WEB_SLOTS: "-3", SLOCK_RECONNECT_ADMISSION_DAEMON_SLOTS: "many", SLOCK_RECONNECT_ADMISSION_WEB_TAIL_MS: "x" }),
    { webSlots: 0, daemonSlots: 0, webTailMs: 2_000, webPendingPerIp: 4 },
  );
  assert.deepEqual(
    readReconnectAdmissionConfig({ SLOCK_RECONNECT_ADMISSION_WEB_SLOTS: "7", SLOCK_RECONNECT_ADMISSION_DAEMON_SLOTS: "3.9", SLOCK_RECONNECT_ADMISSION_WEB_TAIL_MS: "9000" }),
    { webSlots: 7, daemonSlots: 3, webTailMs: 3_000, webPendingPerIp: 4 },
  );
  assert.equal(readReconnectAdmissionConfig({ SLOCK_RECONNECT_ADMISSION_WEB_PENDING_PER_IP: "1" }).webPendingPerIp, 1);
  assert.equal(readReconnectAdmissionConfig({ SLOCK_RECONNECT_ADMISSION_WEB_PENDING_PER_IP: "0" }).webPendingPerIp, 4, "0 or garbage: the default");
  assert.equal(readReconnectAdmissionConfig({ SLOCK_RECONNECT_ADMISSION_WEB_TAIL_MS: "0" }).webTailMs, 0);
});

test("each refusal and each fallback timeout reaches the sink with its reason, source and slot counts; a throwing sink never escapes", async () => {
  vi.useFakeTimers();
  const seen: AdmissionRefusal[] = [];
  setAdmissionRefusalSink((refusal) => { seen.push(refusal); });
  const web = new ReconnectAdmissionGate("web", 1);
  web.tryAcquire();
  web.tryAcquire();
  const computer = new ReconnectAdmissionGate("computer", 1);
  await computer.acquire(10);
  computer.recordRefusal("slots_full");
  const waited = computer.acquire(10);
  await vi.advanceTimersByTimeAsync(10);
  assert.equal(await waited, null);
  assert.deepEqual(seen, [
    { reason: "server_busy", source: "web", cause: "slots_full", slotsInUse: 1, slots: 1 },
    { reason: "server_busy", source: "computer", cause: "slots_full", slotsInUse: 1, slots: 1 },
    { reason: "admission_wait_timeout", source: "computer", slotsInUse: 1, slots: 1 },
  ]);

  setAdmissionRefusalSink(() => { throw new Error("telemetry down"); });
  assert.equal(web.tryAcquire(), null, "still refused");
});

test("a computer lease past its ceiling goes back by itself; released first, the ceiling does nothing", async () => {
  vi.useFakeTimers();
  const gate = new ReconnectAdmissionGate("computer", 2);
  const stuck = withCeiling(gate.tryAcquire()!, 120_000);
  const done = withCeiling(gate.tryAcquire()!, 120_000);
  done.release("recovered");
  assert.equal(gate.inUse, 1);
  await vi.advanceTimersByTimeAsync(120_000);
  assert.equal(stuck.released, true);
  assert.equal(gate.inUse, 0);
  assert.equal(gate.snapshot().admitted, 2);
});
