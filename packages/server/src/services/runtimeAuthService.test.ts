import assert from "node:assert/strict";

import {
  RuntimeAuthService,
  STATUS_TTL_KEEPALIVE_INTERVAL_MS,
  STATUS_TTL_SECONDS,
  type RuntimeAuthStoreBackend,
} from "./runtimeAuthService";

function memoryBackend(options: {
  failSessionWrite?: boolean;
  failExpire?: boolean;
  now?: () => number;
} = {}): RuntimeAuthStoreBackend & {
  keys: Map<string, { value: string; expiresAtMs: number }>;
  expireCalls: Array<{ keys: readonly string[]; ttlSeconds: number }>;
} {
  const clock = options.now ?? (() => Date.now());
  const keys = new Map<string, { value: string; expiresAtMs: number }>();
  const expireCalls: Array<{ keys: readonly string[]; ttlSeconds: number }> = [];
  const readLive = (key: string): string | null => {
    const entry = keys.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= clock()) {
      keys.delete(key);
      return null;
    }
    return entry.value;
  };
  return {
    keys,
    expireCalls,
    get: async (key) => readLive(key),
    set: async (key, value, ttlSeconds) => {
      if (options.failSessionWrite && key.startsWith("slock:runtime-auth-login:")) throw new Error("store unavailable");
      keys.set(key, { value, expiresAtMs: clock() + ttlSeconds * 1_000 });
    },
    setIfAbsent: async (key, value, ttlSeconds) => {
      if (readLive(key) !== null) return false;
      keys.set(key, { value, expiresAtMs: clock() + ttlSeconds * 1_000 });
      return true;
    },
    del: async (key) => {
      keys.delete(key);
    },
    delIfEquals: async (key, value) => {
      if (readLive(key) === value) keys.delete(key);
    },
    incrementWindow: async (key, ttlSeconds) => {
      const current = readLive(key);
      const next = Number(current ?? 0) + 1;
      const expiresAtMs = current === null ? clock() + ttlSeconds * 1_000 : keys.get(key)!.expiresAtMs;
      keys.set(key, { value: String(next), expiresAtMs });
      return next;
    },
    expireMany: async (targetKeys, ttlSeconds) => {
      if (options.failExpire) throw new Error("redis unavailable");
      expireCalls.push({ keys: [...targetKeys], ttlSeconds });
      const expiresAtMs = clock() + ttlSeconds * 1_000;
      for (const key of targetKeys) {
        if (readLive(key) === null) continue;
        keys.get(key)!.expiresAtMs = expiresAtMs;
      }
    },
  };
}

// Tenny (#10487 review): the lock is taken before the session record is written.
test("task #17: a login whose record cannot be written frees its runtime at once", async () => {
  const options = { failSessionWrite: true };
  const backend = memoryBackend(options);
  const service = new RuntimeAuthService(backend);
  const input = { serverId: "server-1", machineId: "computer-1", runtime: "claude" as const, userId: "user-1" };
  await assert.rejects(service.startLogin(input), /store unavailable/);
  assert.ok(![...backend.keys.keys()].some((key) => key.startsWith("slock:runtime-auth-login-active:")), "no lock left behind");
  options.failSessionWrite = false;
  assert.equal((await service.startLogin(input)).kind, "started", "the next start is not refused as already running");
});

test("#proj-runtime:#126: online machine heartbeat keepalive refreshes 24h TTL on status/installable/upgradable/updates/last-accounts, throttled to 6h, while offline machines still expire after 24h", async () => {
  let nowMs = 1_700_000_000_000;
  const options = { now: () => nowMs, failExpire: false };
  const backend = memoryBackend(options);
  const service = new RuntimeAuthService(backend, () => nowMs);
  const onlineId = "computer-online";
  const offlineId = "computer-offline";

  const statusReport = {
    collectedAt: new Date(nowMs).toISOString(),
    runtimes: { claude: { kind: "logged_in" as const } },
  };
  const updatesReport = {
    claude: {
      kind: "ok" as const,
      installed: "1.0.0",
      latest: "1.0.0",
      updateAvailable: false,
      checkedAt: statusReport.collectedAt,
    },
  };
  const lastAccounts = {
    collectedAt: statusReport.collectedAt,
    runtimes: { codex: { maskedLabel: "u***@example.com" } },
  };

  for (const id of [onlineId, offlineId]) {
    await service.recordStatus(id, statusReport);
    await service.recordUpgradable(id, ["claude"]);
    await service.recordInstallable(id, ["codex", "grok"]);
    await service.recordUpdates(id, updatesReport);
    await service.recordLastAccounts(id, lastAccounts);
  }

  // Immediately after recordStatus, keepalive is throttled for 6h.
  assert.equal(await service.touchOnlineMachineStatus(onlineId), false);
  assert.equal(backend.expireCalls.length, 0);

  // Advance 6h: first keepalive runs and extends all 6 keys by 24h.
  nowMs += STATUS_TTL_KEEPALIVE_INTERVAL_MS;
  assert.equal(await service.touchOnlineMachineStatus(onlineId), true);
  assert.equal(backend.expireCalls.length, 1);
  assert.equal(backend.expireCalls[0]!.ttlSeconds, STATUS_TTL_SECONDS);
  assert.equal(backend.expireCalls[0]!.keys.length, 6);

  // Calls within the next 6h window are throttled (no extra Redis calls).
  nowMs += 30_000;
  assert.equal(await service.touchOnlineMachineStatus(onlineId), false);
  assert.equal(backend.expireCalls.length, 1);

  // Simulate transient Redis failure at +6h: throttle must NOT advance, so next tick retries cleanly.
  nowMs += STATUS_TTL_KEEPALIVE_INTERVAL_MS;
  options.failExpire = true;
  await assert.rejects(service.touchOnlineMachineStatus(onlineId), /redis unavailable/);
  options.failExpire = false;
  assert.equal(await service.touchOnlineMachineStatus(onlineId), true);
  assert.equal(backend.expireCalls.length, 2);

  // Advance past 30h total (with another 6h keepalive on onlineId, none on offlineId):
  // onlineId retains all 5 records; offlineId expired cleanly after 24h.
  nowMs += 18 * 60 * 60 * 1000;
  assert.deepEqual(await service.getInstallable(onlineId), ["codex", "grok"]);
  assert.deepEqual(await service.getUpgradable(onlineId), ["claude"]);
  assert.ok((await service.getStatus(onlineId)) !== null);
  assert.deepEqual(await service.getUpdates(onlineId), updatesReport);
  assert.deepEqual(await service.getLastAccounts(onlineId), lastAccounts);

  assert.deepEqual(await service.getInstallable(offlineId), []);
  assert.deepEqual(await service.getUpgradable(offlineId), []);
  assert.equal(await service.getStatus(offlineId), null);
  assert.deepEqual(await service.getUpdates(offlineId), {});
  assert.equal(await service.getLastAccounts(offlineId), null);

  // Reconnect / cold replica (throttle map cleared via forgetMachineKeepalive) refreshes on the first tick.
  service.forgetMachineKeepalive(onlineId);
  assert.equal(await service.touchOnlineMachineStatus(onlineId), true);
  assert.equal(backend.expireCalls.length, 3);

  // Touching an already-expired machine never resurrects its keys.
  service.forgetMachineKeepalive(offlineId);
  assert.equal(await service.touchOnlineMachineStatus(offlineId), true);
  assert.deepEqual(await service.getInstallable(offlineId), []);
  assert.equal(await service.getStatus(offlineId), null);
});

test("#proj-runtime:#155: recordDefiniteStatusAndDetectSignInRecovery preserves last definite status across unknown probes", async () => {
  const backend = memoryBackend({ now: () => 1_700_000_000_000 });
  const service = new RuntimeAuthService(backend, () => 1_700_000_000_000);
  const id = "machine-def";
  const report = (runtimes: Record<string, { kind: "logged_in" | "logged_out" | "unknown" | "unavailable" }>) => ({
    collectedAt: "2026-12-09T07:00:00.000Z",
    runtimes,
  });

  // (none) -> unknown -> logged_in: not a recovery.
  assert.deepEqual(await service.recordDefiniteStatusAndDetectSignInRecovery(id, report({ claude: { kind: "unknown" } })), []);
  assert.deepEqual(await service.recordDefiniteStatusAndDetectSignInRecovery(id, report({ claude: { kind: "logged_in" } })), []);

  // logged_in -> unknown -> logged_in: not a recovery.
  assert.deepEqual(await service.recordDefiniteStatusAndDetectSignInRecovery(id, report({ claude: { kind: "unknown" } })), []);
  assert.deepEqual(await service.recordDefiniteStatusAndDetectSignInRecovery(id, report({ claude: { kind: "logged_in" } })), []);

  // logged_out -> unknown -> logged_in: recovery detected once, then cleared.
  assert.deepEqual(await service.recordDefiniteStatusAndDetectSignInRecovery(id, report({ antigravity: { kind: "logged_out" } })), []);
  assert.deepEqual(await service.recordDefiniteStatusAndDetectSignInRecovery(id, report({ antigravity: { kind: "unknown" } })), []);
  assert.deepEqual(await service.recordDefiniteStatusAndDetectSignInRecovery(id, report({ antigravity: { kind: "logged_in" } })), ["antigravity"]);
  assert.deepEqual(await service.recordDefiniteStatusAndDetectSignInRecovery(id, report({ antigravity: { kind: "logged_in" } })), []);
});
