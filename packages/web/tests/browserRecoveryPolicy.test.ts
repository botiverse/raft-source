import assert from "node:assert/strict";
import {
  getLiveSessionRecoveryPlan,
  planStatusReconcile,
  shouldRecoverAuthOnBrowserSignal,
  shouldRereadWithSocketDown,
  SOCKET_DOWN_REREAD_AFTER_MS,
} from "../src/utils/browserRecoveryPolicy";

test("foreground + online retries auth restore when a stored session is still restorable", () => {
  assert.equal(
    shouldRecoverAuthOnBrowserSignal({
      visible: true,
      online: true,
      initialized: true,
      restoreState: "restoring_auth",
      hasStoredSession: true,
    }),
    true,
  );
});

test("offline foreground does not eagerly retry auth restore", () => {
  assert.equal(
    shouldRecoverAuthOnBrowserSignal({
      visible: true,
      online: false,
      initialized: true,
      restoreState: "restoring_auth",
      hasStoredSession: true,
    }),
    false,
  );
});

test("live session recovery reconnects socket and reloads data when returning visible online", () => {
  assert.deepEqual(
    getLiveSessionRecoveryPlan({
      visible: true,
      online: true,
      hasStoredSession: true,
      socketConnected: false,
      socketDownForMs: null,
    }),
    {
      reconnectSocket: true,
      reloadLiveData: true,
    },
  );
});

test("live session recovery avoids reconnect churn while still offline", () => {
  assert.deepEqual(
    getLiveSessionRecoveryPlan({
      visible: true,
      online: false,
      hasStoredSession: true,
      socketConnected: false,
      socketDownForMs: null,
    }),
    {
      reconnectSocket: false,
      reloadLiveData: false,
    },
  );
});

test("visible online session still reloads data even when the socket already looks connected", () => {
  assert.deepEqual(
    getLiveSessionRecoveryPlan({
      visible: true,
      online: true,
      hasStoredSession: true,
      socketConnected: true,
      socketDownForMs: null,
    }),
    {
      reconnectSocket: false,
      reloadLiveData: true,
    },
  );
});

// planStatusReconcile — CC-006 client-side defense-in-depth periodic status
// reconcile. Only the "active tab + live socket + latched status" gap (the case
// focus-refetch and the heartbeat breaker do not cover).

test("planStatusReconcile reconciles a visible, online, session-backed tab with a live socket", () => {
  assert.deepEqual(
    planStatusReconcile({ visible: true, online: true, hasStoredSession: true, socketConnected: true }),
    { reconcile: true },
  );
});

test("planStatusReconcile skips a hidden tab (visibility-regain already reconciles)", () => {
  assert.deepEqual(
    planStatusReconcile({ visible: false, online: true, hasStoredSession: true, socketConnected: true }),
    { reconcile: false },
  );
});

test("planStatusReconcile skips when offline", () => {
  assert.deepEqual(
    planStatusReconcile({ visible: true, online: false, hasStoredSession: true, socketConnected: true }),
    { reconcile: false },
  );
});

test("planStatusReconcile skips without a stored session", () => {
  assert.deepEqual(
    planStatusReconcile({ visible: true, online: true, hasStoredSession: false, socketConnected: true }),
    { reconcile: false },
  );
});

test("planStatusReconcile skips when the socket is down (reconnect path owns that case)", () => {
  assert.deepEqual(
    planStatusReconcile({ visible: true, online: true, hasStoredSession: true, socketConnected: false }),
    { reconcile: false },
  );
});

// Reconnect admission (#raft-botiverse-deployment:#304): while the socket is
// down (possibly refused 503 server_busy by a task recovering other sessions)
// a page coming back only reconnects; the reconnect's rooms:joined re-reads.
// Past SOCKET_DOWN_REREAD_AFTER_MS down it reads as it did before the gate.
test("socket down for less than the safety valve: reconnect only, no rereads", () => {
  assert.equal(SOCKET_DOWN_REREAD_AFTER_MS, 180_000);
  assert.deepEqual(
    getLiveSessionRecoveryPlan({ visible: true, online: true, hasStoredSession: true, socketConnected: false, socketDownForMs: SOCKET_DOWN_REREAD_AFTER_MS - 1 }),
    { reconnectSocket: true, reloadLiveData: false },
  );
});

test("socket down past the safety valve: reconnect and reread, as before the gate", () => {
  assert.deepEqual(
    getLiveSessionRecoveryPlan({ visible: true, online: true, hasStoredSession: true, socketConnected: false, socketDownForMs: SOCKET_DOWN_REREAD_AFTER_MS }),
    { reconnectSocket: true, reloadLiveData: true },
  );
});

test("socket connected: rereads whatever socketDownForMs says", () => {
  assert.deepEqual(
    getLiveSessionRecoveryPlan({ visible: true, online: true, hasStoredSession: true, socketConnected: true, socketDownForMs: 0 }),
    { reconnectSocket: false, reloadLiveData: true },
  );
});

test("shouldRereadWithSocketDown: null (connected / never connecting) and past the valve read; a short outage does not", () => {
  assert.equal(shouldRereadWithSocketDown(null), true);
  assert.equal(shouldRereadWithSocketDown(0), false);
  assert.equal(shouldRereadWithSocketDown(SOCKET_DOWN_REREAD_AFTER_MS - 1), false);
  assert.equal(shouldRereadWithSocketDown(SOCKET_DOWN_REREAD_AFTER_MS), true);
});
