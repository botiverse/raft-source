import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  recordCrash,
  readCrashHistory,
  isDegraded,
  resetHealth,
  markFatalConfig,
  readFatalConfig,
  markTerminalUnlinked,
  readTerminalUnlinked,
  clearTerminalUnlinkedForNewCredential,
  apiKeyFingerprint,
  readCrashHistory as readCrashes,
  classifyTerminalHandshakeRejection,
  isDeletedServerMarker,
  CRASH_WINDOW_MS,
  DEGRADED_THRESHOLD,
} from "./health";
import { serverAttachmentPath, serverHealthPath, serviceLogPath } from "./paths";

// PR-H §3.3 regression guard — per-server crash history + degraded detection.

const SERVER_A = "11111111-1111-4111-8111-111111111111";
const SERVER_MACHINE_A = `cm-${SERVER_A}`;

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "slock-pr-h-health-"));
  const old = process.env.SLOCK_HOME;
  process.env.SLOCK_HOME = home;
  try {
    // Need a per-server dir to anchor health.json into
    await mkdir(join(home, "computer", "servers", SERVER_A), { recursive: true });
    return await fn(home);
  } finally {
    if (old === undefined) delete process.env.SLOCK_HOME;
    else process.env.SLOCK_HOME = old;
    await rm(home, { recursive: true, force: true });
  }
}

test("recordCrash + readCrashHistory: appends entry; entries persist within window", async () => {
  await withHome(async (home) => {
    const now = Date.now();
    await recordCrash(home, SERVER_A, 1, null, now);
    const recent = await readCrashHistory(home, SERVER_A, now + 1000);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].exitCode, 1);
  });
});

test("readCrashHistory: prunes entries older than crash-window", async () => {
  await withHome(async (home) => {
    const now = Date.now();
    // 90s ago — outside the 60s window
    await recordCrash(home, SERVER_A, 1, null, now - 90_000);
    // Within window
    await recordCrash(home, SERVER_A, 2, null, now - 30_000);
    const recent = await readCrashHistory(home, SERVER_A, now);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].exitCode, 2);
  });
});

test("isDegraded: < threshold → false", async () => {
  await withHome(async (home) => {
    const now = Date.now();
    await recordCrash(home, SERVER_A, 1, null, now);
    await recordCrash(home, SERVER_A, 1, null, now);
    assert.equal(await isDegraded(home, SERVER_A, now + 1000), false);
  });
});

test("isDegraded: at threshold → true", async () => {
  await withHome(async (home) => {
    const now = Date.now();
    for (let i = 0; i < DEGRADED_THRESHOLD; i++) {
      await recordCrash(home, SERVER_A, 1, null, now);
    }
    assert.equal(await isDegraded(home, SERVER_A, now + 1000), true);
  });
});

test("isDegraded: above-threshold crashes but all older than window → false", async () => {
  await withHome(async (home) => {
    const now = Date.now();
    for (let i = 0; i < DEGRADED_THRESHOLD + 2; i++) {
      await recordCrash(home, SERVER_A, 1, null, now - CRASH_WINDOW_MS - 1000);
    }
    assert.equal(await isDegraded(home, SERVER_A, now), false);
  });
});

test("resetHealth: deletes the health.json — degraded state cleared", async () => {
  await withHome(async (home) => {
    const now = Date.now();
    for (let i = 0; i < DEGRADED_THRESHOLD; i++) {
      await recordCrash(home, SERVER_A, 1, null, now);
    }
    assert.equal(await isDegraded(home, SERVER_A, now + 1000), true);
    await resetHealth(home, SERVER_A);
    assert.equal(await isDegraded(home, SERVER_A, now + 1000), false);
    // Re-resetting is a no-op
    await resetHealth(home, SERVER_A);
  });
});

test("recordCrash: invalid serverId → no-op (does not write)", async () => {
  await withHome(async (home) => {
    await recordCrash(home, "not-a-uuid", 1, null);
    // No crash history readable for invalid id
    const recent = await readCrashHistory(home, "not-a-uuid");
    assert.deepEqual(recent, []);
  });
});

void serverAttachmentPath;
void serverHealthPath;

// ---------- markFatalConfig (task #48 #3 — config-error degraded path) ----------
//
// EX_CONFIG_EXIT_CODE from runResident (e.g. source-run without daemon
// dist build) must drive `degraded` immediately, bypassing the
// crash-count threshold. The service calls markFatalConfig instead
// of recordCrash for these exits so the crash budget stays semantically
// clean (no actual crash occurred) while doctor/status still surface
// the actionable cause.

test("markFatalConfig: writes a single fatalConfig marker", async () => {
  await withHome(async (home) => {
    await markFatalConfig(home, SERVER_A, 78, null);
    const marker = await readFatalConfig(home, SERVER_A);
    assert.equal(marker?.reason, "ex_config");
    assert.equal(marker?.exitCode, 78);
    assert.equal(marker?.signal, null);
    assert.ok(typeof marker?.at === "string");
  });
});

test("markFatalConfig: forces isDegraded=true with zero crashes recorded", async () => {
  await withHome(async (home) => {
    assert.equal(await isDegraded(home, SERVER_A), false);
    await markFatalConfig(home, SERVER_A, 78, null);
    assert.equal(await isDegraded(home, SERVER_A), true);
    // Crash count is still empty: fatalConfig is NOT recorded as a crash.
    const crashes = await readCrashHistory(home, SERVER_A);
    assert.deepEqual(crashes, []);
  });
});

test("markFatalConfig: overwrites prior fatalConfig (only newest cause shown)", async () => {
  await withHome(async (home) => {
    await markFatalConfig(home, SERVER_A, 78, null);
    const first = await readFatalConfig(home, SERVER_A);
    await new Promise((r) => setTimeout(r, 5));
    await markFatalConfig(home, SERVER_A, 78, null);
    const second = await readFatalConfig(home, SERVER_A);
    assert.ok(second);
    assert.ok(second.at >= (first?.at ?? ""));
  });
});

test("resetHealth: clears fatalConfig marker for explicit retry", async () => {
  await withHome(async (home) => {
    await markFatalConfig(home, SERVER_A, 78, null);
    assert.equal(await isDegraded(home, SERVER_A), true);
    await resetHealth(home, SERVER_A);
    assert.equal(await isDegraded(home, SERVER_A), false);
    assert.equal(await readFatalConfig(home, SERVER_A), null);
  });
});

test("markFatalConfig: invalid serverId → no-op", async () => {
  await withHome(async (home) => {
    await markFatalConfig(home, "not-a-uuid", 78, null);
    assert.equal(await readFatalConfig(home, "not-a-uuid"), null);
  });
});

test("markFatalConfig + recordCrash coexist: fatalConfig + 1 real crash → still degraded", async () => {
  await withHome(async (home) => {
    await recordCrash(home, SERVER_A, 1, null);
    assert.equal(await isDegraded(home, SERVER_A), false); // 1 crash < 3 threshold
    await markFatalConfig(home, SERVER_A, 78, null);
    assert.equal(await isDegraded(home, SERVER_A), true); // fatalConfig forces it
    // Crash budget unchanged
    const crashes = await readCrashHistory(home, SERVER_A);
    assert.equal(crashes.length, 1);
  });
});

test("markTerminalUnlinked: persists terminal unlink marker without marking crash-degraded", async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "computer_machine_unlinked", 1_234);
    const marker = await readTerminalUnlinked(home, SERVER_A);
    assert.equal(marker?.reason, "computer_machine_unlinked");
    assert.equal(marker?.serverMachineId, SERVER_MACHINE_A);
    assert.equal(marker?.statusCode, 401);
    assert.equal(marker?.at, new Date(1_234).toISOString());
    assert.equal(await isDegraded(home, SERVER_A), false);
    assert.deepEqual(await readCrashHistory(home, SERVER_A), []);
  });
});

// ---------- classifyTerminalHandshakeRejection (#4816 gate half b) ----------
// A revoked/unlinked credential can NEVER authenticate again (revokedAt is
// set-once; unlink deletes the row), so both reasons must be terminal.
// Every other rejection keeps the reconnect loop — a transiently wrong key
// must not kill a healthy runner.

test("classifyTerminalHandshakeRejection: 401 computer_machine_unlinked → terminal", () => {
  assert.equal(
    classifyTerminalHandshakeRejection(401, "computer_machine_unlinked"),
    "computer_machine_unlinked",
  );
});

test("classifyTerminalHandshakeRejection: 401 computer_revoked → terminal (setup-reset orphan runner must stop, not retry forever)", () => {
  assert.equal(classifyTerminalHandshakeRejection(401, "computer_revoked"), "computer_revoked");
});

test("classifyTerminalHandshakeRejection: 401 server_not_found → terminal (deleted server; no undelete, retrying never recovers)", () => {
  assert.equal(classifyTerminalHandshakeRejection(401, "server_not_found"), "server_not_found");
  // Only the 401 handshake answer is terminal: any other status keeps reconnecting.
  assert.equal(classifyTerminalHandshakeRejection(403, "server_not_found"), null);
  assert.equal(classifyTerminalHandshakeRejection(404, "server_not_found"), null);
  assert.equal(classifyTerminalHandshakeRejection(503, "server_not_found"), null);
});

test("classifyTerminalHandshakeRejection: the listed server_deleted code (Slock-Refusal-Code) → the deleted-server terminal, whatever the reason", () => {
  assert.equal(classifyTerminalHandshakeRejection(401, "server_not_found", "server_deleted"), "server_not_found");
  assert.equal(classifyTerminalHandshakeRejection(401, "some_newer_reason", "server_deleted"), "server_not_found");
  assert.equal(classifyTerminalHandshakeRejection(401, null, "server_deleted"), "server_not_found");
  assert.equal(classifyTerminalHandshakeRejection(403, "server_not_found", "server_deleted"), null, "only the 401");
  assert.equal(classifyTerminalHandshakeRejection(401, "computer_key_invalid", "something_else"), null, "another code adds nothing");
});

test("classifyTerminalHandshakeRejection: non-member reasons and non-401 statuses keep reconnect", () => {
  assert.equal(classifyTerminalHandshakeRejection(401, "computer_key_invalid"), null);
  assert.equal(classifyTerminalHandshakeRejection(401, "legacy_machine_key_migrated"), null);
  assert.equal(classifyTerminalHandshakeRejection(401, null), null);
  assert.equal(classifyTerminalHandshakeRejection(403, "computer_revoked"), null);
  assert.equal(classifyTerminalHandshakeRejection(0, "computer_machine_unlinked"), null);
  // A busy or draining task's 503 (reconnect admission, #raft-botiverse-deployment:#304) is never terminal.
  assert.equal(classifyTerminalHandshakeRejection(503, "server_busy"), null);
  assert.equal(classifyTerminalHandshakeRejection(503, "server_draining"), null);
});

test("markTerminalUnlinked: records computer_revoked reason distinctly (setup-reset orphan attribution)", async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "computer_revoked", 5_678);
    const marker = await readTerminalUnlinked(home, SERVER_A);
    assert.equal(marker?.reason, "computer_revoked");
    assert.equal(marker?.serverMachineId, SERVER_MACHINE_A);
    assert.equal(marker?.statusCode, 401);
    assert.equal(marker?.at, new Date(5_678).toISOString());
    assert.equal(await isDegraded(home, SERVER_A), false);
  });
});

// task #432: a Server may refuse a Computer below its version floor as
// computer_revoked. Upgrading keeps the key and the marker, so the marker
// records the rejected version and another version gets one new handshake.
async function writeRawMarker(home: string, marker: Record<string, unknown>): Promise<void> {
  await writeFile(serverHealthPath(home, SERVER_A), JSON.stringify({ crashes: [], terminalUnlinked: marker }));
}

async function readServiceLogEvents(home: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(serviceLogPath(home), "utf8").catch(() => "");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("markTerminalUnlinked: records the rejected Computer version (task #432)", async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "computer_revoked", 1, null, "1.54.0");
    const raw = JSON.parse(await readFile(serverHealthPath(home, SERVER_A), "utf8")) as { terminalUnlinked: Record<string, unknown> };
    assert.equal(raw.terminalUnlinked.computerVersion, "1.54.0");
    // Unknown version: the field is left out.
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "computer_revoked", 2, null, null);
    const unknown = JSON.parse(await readFile(serverHealthPath(home, SERVER_A), "utf8")) as { terminalUnlinked: Record<string, unknown> };
    assert.equal("computerVersion" in unknown.terminalUnlinked, false);
  });
});

test("readTerminalUnlinked: a computer_revoked marker from the same Computer version is kept (task #432)", async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "computer_revoked", 1, null, "1.54.0");
    const marker = await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, null, { currentComputerVersion: "1.54.0" });
    assert.equal(marker?.reason, "computer_revoked");
    assert.equal(marker?.computerVersion, "1.54.0");
    assert.deepEqual(await readServiceLogEvents(home), []);
  });
});

test("readTerminalUnlinked: a computer_revoked marker from another Computer version is stale, cleared and logged (task #432)", async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "computer_revoked", 1, null, "1.54.0");
    assert.equal(await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, null, { currentComputerVersion: "1.55.0" }), null);
    // Cleared on disk: the same version now reads nothing either.
    assert.equal(await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, null, { currentComputerVersion: "1.54.0" }), null);
    const events = await readServiceLogEvents(home);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "terminal_unlinked_cleared_for_version_change");
    assert.equal(events[0].serverId, SERVER_A);
    assert.equal(events[0].markerComputerVersion, "1.54.0");
    assert.equal(events[0].computerVersion, "1.55.0");
  });
});

test("readTerminalUnlinked: a computer_revoked marker without a version (Computer < 1.54.0) is stale (task #432)", async () => {
  await withHome(async (home) => {
    // The shape Computer 1.0.4-1.0.52 writes.
    await writeRawMarker(home, { at: new Date(1).toISOString(), reason: "computer_revoked", serverMachineId: SERVER_MACHINE_A, statusCode: 401 });
    assert.equal(await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, null, { currentComputerVersion: "1.54.0" }), null);
    await assert.rejects(stat(serverHealthPath(home, SERVER_A)), { code: "ENOENT" });
    const events = await readServiceLogEvents(home);
    assert.equal(events[0]?.event, "terminal_unlinked_cleared_for_version_change");
    assert.equal(events[0]?.markerComputerVersion, null);
  });
});

test("readTerminalUnlinked: an unknown current Computer version keeps a computer_revoked marker (task #432)", async () => {
  await withHome(async (home) => {
    await writeRawMarker(home, { at: new Date(1).toISOString(), reason: "computer_revoked", serverMachineId: SERVER_MACHINE_A, statusCode: 401 });
    const marker = await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, null, { currentComputerVersion: null });
    assert.equal(marker?.reason, "computer_revoked");
  });
});

test("readTerminalUnlinked: computer_machine_unlinked and deleted-server markers do not depend on the Computer version (task #432)", async () => {
  await withHome(async (home) => {
    for (const reason of ["computer_machine_unlinked", "server_not_found"] as const) {
      // Without a version (older Computer) and with another version.
      await writeRawMarker(home, { at: new Date(1).toISOString(), reason, serverMachineId: SERVER_MACHINE_A, statusCode: 401 });
      assert.equal((await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, null, { currentComputerVersion: "1.54.0" }))?.reason, reason);
      await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, reason, 1, null, "1.53.0");
      assert.equal((await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, null, { currentComputerVersion: "1.54.0" }))?.reason, reason);
    }
    assert.deepEqual(await readServiceLogEvents(home), []);
  });
});

test("markTerminalUnlinked: records server_not_found reason (deleted server)", async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "server_not_found", 9_012);
    const marker = await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A);
    assert.equal(marker?.reason, "server_not_found");
    assert.equal(marker?.statusCode, 401);
    assert.equal(isDeletedServerMarker(marker), true);
    assert.equal(isDeletedServerMarker({ reason: "computer_machine_unlinked" }), false);
    assert.equal(isDeletedServerMarker(null), false);
  });
});

test("resetHealth: preserves terminal unlink marker while clearing retry recovery", async () => {
  await withHome(async (home) => {
    const now = Date.now();
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "computer_machine_unlinked", now);
    await markFatalConfig(home, SERVER_A, 78, null, now);
    assert.equal(await isDegraded(home, SERVER_A), true);

    await resetHealth(home, SERVER_A);

    assert.equal(await isDegraded(home, SERVER_A), false);
    assert.equal(await readFatalConfig(home, SERVER_A), null);
    const marker = await readTerminalUnlinked(home, SERVER_A);
    assert.equal(marker?.reason, "computer_machine_unlinked");
    assert.equal(marker?.serverMachineId, SERVER_MACHINE_A);
    assert.equal(marker?.statusCode, 401);
  });
});

test("readTerminalUnlinked: clears marker when current attachment identity changed", async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, "cm-stale", 401, "computer_machine_unlinked", 1_234);

    assert.equal(await readTerminalUnlinked(home, SERVER_A, "cm-fresh"), null);
    assert.equal(await readTerminalUnlinked(home, SERVER_A, "cm-fresh"), null);
  });
});

const SERVER_B = "22222222-2222-4222-8222-222222222222";

test("clearTerminalUnlinkedForNewCredential: drops the same-machine marker, keeps crashes + fatalConfig, other servers untouched", async () => {
  await withHome(async (home) => {
    const now = Date.now();
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "computer_machine_unlinked", now);
    await recordCrash(home, SERVER_A, 1, null, now);
    await markFatalConfig(home, SERVER_A, 78, null, now);
    await markTerminalUnlinked(home, SERVER_B, `cm-${SERVER_B}`, 401, "computer_machine_unlinked", now);

    assert.equal(await clearTerminalUnlinkedForNewCredential(home, SERVER_A), true);

    assert.equal(await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A), null);
    assert.equal((await readCrashes(home, SERVER_A, now + 1)).length, 1);
    assert.equal((await readFatalConfig(home, SERVER_A))?.exitCode, 78);
    assert.equal((await readTerminalUnlinked(home, SERVER_B, `cm-${SERVER_B}`))?.serverMachineId, `cm-${SERVER_B}`);
  });
});

test("clearTerminalUnlinkedForNewCredential: removes a marker-only health.json; no marker is a no-op", async () => {
  await withHome(async (home) => {
    assert.equal(await clearTerminalUnlinkedForNewCredential(home, SERVER_A), false);
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401);
    assert.equal(await clearTerminalUnlinkedForNewCredential(home, SERVER_A), true);
    await assert.rejects(() => stat(serverHealthPath(home, SERVER_A)), { code: "ENOENT" });
    assert.equal(await clearTerminalUnlinkedForNewCredential(home, SERVER_A), false);
  });
});

test("readTerminalUnlinked: a marker for the old key's fingerprint is stale once the attachment holds a new key", async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401, "computer_machine_unlinked", 1_234, "sk_computer_old_key");
    const raw = await readFile(serverHealthPath(home, SERVER_A), "utf8");
    assert.doesNotMatch(raw, /sk_computer/, "only the fingerprint is stored");
    assert.match(raw, new RegExp(apiKeyFingerprint("sk_computer_old_key")));

    // Same key: still parks.
    assert.equal(
      (await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, "sk_computer_old_key"))?.reason,
      "computer_machine_unlinked",
    );
    // A new key on the same Computer id: stale, cleared.
    assert.equal(await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, "sk_computer_new_key"), null);
    assert.equal(await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A), null);
  });
});

test("readTerminalUnlinked: a marker without a fingerprint keeps today's same-machine behaviour", async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401);
    assert.notEqual(await readTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, "sk_computer_any_key"), null);
  });
});

test("clearTerminalUnlinkedForNewCredential: a failing clear never throws and is logged", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await withHome(async (home) => {
    await markTerminalUnlinked(home, SERVER_A, SERVER_MACHINE_A, 401);
    await recordCrash(home, SERVER_A, 1, null); // forces a rewrite instead of an unlink
    await chmod(serverHealthPath(home, SERVER_A), 0o400);
    try {
      assert.equal(await clearTerminalUnlinkedForNewCredential(home, SERVER_A), false);
    } finally {
      await chmod(serverHealthPath(home, SERVER_A), 0o600);
    }
    assert.match(await readFile(serviceLogPath(home), "utf8"), /terminal_unlinked_clear_failed/);
  });
});

void CRASH_WINDOW_MS;
void DEGRADED_THRESHOLD;
