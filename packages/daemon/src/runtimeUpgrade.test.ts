import assert from "node:assert/strict";

import { DEFAULT_UPDATE_CHECK_TIMEOUT_MS, DEFAULT_UPGRADE_TIMEOUT_MS, type InstallationSnapshot, type Runtime, type UpgradeResult } from "@botiverse/oar";
import { RUNTIME_UPGRADE_RELAY_BUDGET_MS, type RuntimeAuthRuntime, type RuntimeUpgradeResult } from "@botiverse/raft-shared";

import { DAEMON_CORE_TRACE_ATTR_CONTRACTS } from "./core";
import { RuntimeAuthHost } from "./runtimeAuth/runtimeAuthHost";
import { RuntimeUpgradeHost, upgradeResultForServer } from "./runtimeUpgrade";

const SECRET_OUTPUT = "installing to /home/someone/.local/bin with token=abc123";

function host(
  runtime: Partial<Runtime> | (() => Promise<Runtime>),
  options: { serverReadsBroken?: () => boolean; serverReadsFailedReason?: () => boolean; target?: string; timeoutMs?: number } = {},
) {
  const sent: Array<{ requestId: string; result: RuntimeUpgradeResult }> = [];
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const forgotten: RuntimeAuthRuntime[] = [];
  let rescans = 0;
  const upgradeHost = new RuntimeUpgradeHost({
    loadRuntime: typeof runtime === "function" ? runtime : async () => runtime as Runtime,
    send: (message) => sent.push({ requestId: message.requestId, result: message.result }),
    rescan: () => { rescans += 1; },
    forgetUpdateCheck: (id) => { forgotten.push(id); },
    ...(options.serverReadsBroken ? { serverReadsBroken: options.serverReadsBroken } : {}),
    ...(options.serverReadsFailedReason ? { serverReadsFailedReason: options.serverReadsFailedReason } : {}),
    ...(options.target ? { target: options.target } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    recordEvent: (name, attrs) => events.push({ name, attrs }),
    now: () => 1_000,
  });
  return { upgradeHost, sent, events, forgotten, rescans: () => rescans };
}

const available = async () => ({ kind: "available" as const, via: "executable" as const, command: "/usr/bin/claude", version: "2.0.1" });

test("an upgrade answers its versions only, rescans, and traces the output's length, never the output", async () => {
  const t = host({ installation: available, upgrade: async () => ({ kind: "upgraded", from: "2.0.1", to: "2.0.5", output: SECRET_OUTPUT }) });
  await t.upgradeHost.upgrade("req-1", "claude");
  assert.deepEqual(t.sent, [{ requestId: "req-1", result: { kind: "upgraded", from: "2.0.1", to: "2.0.5" } }]);
  assert.equal(t.rescans(), 1);
  assert.equal(t.events[0]!.name, "daemon.runtime.upgrade");
  assert.equal(t.events[0]!.attrs.output_length, SECRET_OUTPUT.length);
  assert.ok(!JSON.stringify([t.sent, t.events]).includes("token=abc123"));
  assert.ok(!JSON.stringify([t.sent, t.events]).includes("/home/someone"));
});

test("current, unchanged and failed rescan; failed and unsupported carry no output or detail", async () => {
  const cases: Array<[UpgradeResult, RuntimeUpgradeResult, number]> = [
    [{ kind: "current", version: "2.0.5", check: { kind: "ok", installed: "2.0.5", latest: "2.0.5", updateAvailable: false, source: "/usr/bin/claude" } }, { kind: "current", version: "2.0.5" }, 1],
    [{ kind: "unchanged", version: "2.0.5", output: SECRET_OUTPUT }, { kind: "unchanged", version: "2.0.5" }, 1],
    [{ kind: "failed", exitCode: 1, output: SECRET_OUTPUT }, { kind: "failed", exitCode: 1 }, 1],
    [{ kind: "unsupported", reason: "requires_terminal", detail: "/opt/homebrew/bin/claude" }, { kind: "unsupported", reason: "requires_terminal" }, 0],
  ];
  for (const [outcome, expected, rescans] of cases) {
    const t = host({ installation: available, upgrade: async () => outcome });
    await t.upgradeHost.upgrade("req", "claude");
    assert.deepEqual(t.sent[0]!.result, expected);
    assert.equal(t.rescans(), rescans, outcome.kind);
  }
});

test("after a failed or timed-out upgrade, re-probing an unrunnable binary reports broken, rescans, and forgets update checks", async () => {
  const brokenSnapshots: Array<{ label: string; after: () => Promise<InstallationSnapshot>; exitCode: number | null }> = [
    { label: "not_found after timeout", after: async () => ({ kind: "not_found" }), exitCode: null },
    {
      label: "readiness_failed after exit 1",
      after: async () => ({ kind: "unsupported", code: "readiness_failed", via: "executable", command: "/usr/bin/claude", reason: "EACCES" }),
      exitCode: 1,
    },
    { label: "probe throws after timeout", after: async () => { throw new Error("spawn EACCES"); }, exitCode: null },
  ];
  for (const scenario of brokenSnapshots) {
    let calls = 0;
    const t = host(
      {
        installation: async () => {
          calls += 1;
          return calls === 1 ? available() : scenario.after();
        },
        upgrade: async () => ({ kind: "failed", exitCode: scenario.exitCode, output: SECRET_OUTPUT }),
      },
      { target: "darwin-arm64" },
    );
    await t.upgradeHost.upgrade("req", "claude");
    assert.equal(calls, 2, `${scenario.label}: re-probes installation after failure`);
    assert.deepEqual(t.sent[0]!.result, { kind: "broken", exitCode: scenario.exitCode }, scenario.label);
    assert.equal(t.rescans(), 1, scenario.label);
    assert.deepEqual(t.forgotten, ["claude"], scenario.label);
    assert.equal(t.events[0]!.attrs.outcome, "broken");
    assert.equal(t.events[0]!.attrs.post_check, "broken");
    assert.equal(t.events[0]!.attrs.target, "darwin-arm64");
    assert.equal(t.events[0]!.attrs.exit_code, scenario.exitCode ?? "none");
    assert.ok(!JSON.stringify([t.sent, t.events]).includes("token=abc123"));
  }
});

test("after a failed upgrade where the binary still runs (or remains version_unsupported or falls back to another runnable copy), reports failed", async () => {
  const tooOld: InstallationSnapshot = { kind: "unsupported", code: "version_unsupported", via: "executable", command: "/usr/local/bin/agy", reason: "needs 1.5.0", installedVersion: "1.4.9", requiredVersion: "1.5.0" };
  let tooOldCalls = 0;
  const stillTooOld = host({
    installation: async () => { tooOldCalls += 1; return tooOld; },
    upgrade: async () => ({ kind: "failed", exitCode: null, output: SECRET_OUTPUT }),
  });
  await stillTooOld.upgradeHost.upgrade("old-fail", "antigravity");
  assert.equal(tooOldCalls, 2);
  assert.deepEqual(stillTooOld.sent[0]!.result, { kind: "failed", exitCode: null });
  assert.equal(stillTooOld.events[0]!.attrs.post_check, "ok");
  assert.equal(stillTooOld.rescans(), 1);
  assert.deepEqual(stillTooOld.forgotten, ["antigravity"]);

  let fbCalls = 0;
  const fallback = host({
    installation: async () => {
      fbCalls += 1;
      return fbCalls === 1
        ? { kind: "available", via: "executable", command: "/Users/x/.local/bin/claude", version: "2.0.1" }
        : { kind: "available", via: "executable", command: "/usr/local/bin/claude", version: "2.0.1" };
    },
    upgrade: async () => ({ kind: "failed", exitCode: null, output: SECRET_OUTPUT }),
  });
  await fallback.upgradeHost.upgrade("fb-fail", "claude");
  assert.deepEqual(fallback.sent[0]!.result, { kind: "failed", exitCode: null });
  assert.equal(fallback.events[0]!.attrs.post_check, "fallback");
  assert.equal(fallback.rescans(), 1);
});

test("when runtime.upgrade throws, re-probing detects a broken install; an intact install stays error internal", async () => {
  let brokenCalls = 0;
  const broken = host({
    installation: async () => {
      brokenCalls += 1;
      return brokenCalls === 1 ? available() : { kind: "not_found" };
    },
    upgrade: async () => { throw new Error("spawn EACCES"); },
  });
  await broken.upgradeHost.upgrade("throw-broken", "claude");
  assert.deepEqual(broken.sent[0]!.result, { kind: "broken", exitCode: null });
  assert.equal(broken.rescans(), 1);
  assert.deepEqual(broken.forgotten, ["claude"]);

  const intact = host({
    installation: available,
    upgrade: async () => { throw new Error("unexpected"); },
  });
  await intact.upgradeHost.upgrade("throw-ok", "claude");
  assert.deepEqual(intact.sent[0]!.result, { kind: "error", code: "internal" });
  assert.equal(intact.events[0]!.attrs.post_check, "ok");
  assert.equal(intact.rescans(), 0);

  let fbCalls = 0;
  const threwFallback = host({
    installation: async () => {
      fbCalls += 1;
      return fbCalls === 1
        ? { kind: "available", via: "executable", command: "/Users/x/.local/bin/claude", version: "2.0.1" }
        : { kind: "available", via: "executable", command: "/usr/local/bin/claude", version: "2.0.1" };
    },
    upgrade: async () => { throw new Error("spawn error"); },
  });
  await threwFallback.upgradeHost.upgrade("throw-fallback", "claude");
  assert.deepEqual(threwFallback.sent[0]!.result, { kind: "error", code: "internal" });
  assert.equal(threwFallback.events[0]!.attrs.post_check, "fallback");
  assert.equal(threwFallback.rescans(), 1);
  assert.deepEqual(threwFallback.forgotten, ["claude"]);
});

test("for an older server without SERVER_CAPABILITY_RUNTIME_UPGRADE_BROKEN_V1, broken downgrades to failed while still rescanning", async () => {
  let calls = 0;
  const older = host(
    {
      installation: async () => {
        calls += 1;
        return calls === 1 ? available() : { kind: "not_found" };
      },
      upgrade: async () => ({ kind: "failed", exitCode: null, output: SECRET_OUTPUT }),
    },
    { serverReadsBroken: () => false },
  );
  await older.upgradeHost.upgrade("old-srv", "claude");
  assert.deepEqual(older.sent[0]!.result, { kind: "failed", exitCode: null });
  assert.equal(older.rescans(), 1);
  assert.deepEqual(older.forgotten, ["claude"]);
  assert.equal(older.events[0]!.attrs.outcome, "failed");
  assert.equal(older.events[0]!.attrs.post_check, "broken");
  assert.equal(older.events[0]!.attrs.broken_downgraded, true);
});

test("failed carries OAR's reason for a server that reads it (an unknown word as unknown, none as none); an older server gets none, the trace still has it", async () => {
  const failed = (reason?: string): UpgradeResult => ({ kind: "failed", exitCode: null, output: SECRET_OUTPUT, ...(reason === undefined ? {} : { reason }) } as UpgradeResult);
  const cases: Array<[string | undefined, RuntimeUpgradeResult]> = [
    ["timed_out", { kind: "failed", exitCode: null, reason: "timed_out" }],
    ["permission_denied", { kind: "failed", exitCode: null, reason: "permission_denied" }],
    ["unknown", { kind: "failed", exitCode: null, reason: "unknown" }],
    ["some_future_reason", { kind: "failed", exitCode: null, reason: "unknown" }],
    [undefined, { kind: "failed", exitCode: null }],
  ];
  for (const [reason, expected] of cases) {
    assert.deepEqual(upgradeResultForServer(failed(reason)), expected, String(reason));
    const reads = host({ installation: available, upgrade: async () => failed(reason) }, { serverReadsFailedReason: () => true });
    await reads.upgradeHost.upgrade("reads", "claude");
    assert.deepEqual(reads.sent[0]!.result, expected, String(reason));
    assert.equal(reads.events[0]!.attrs.reason, "reason" in expected ? expected.reason : undefined, String(reason));

    const older = host({ installation: available, upgrade: async () => failed(reason) }, { serverReadsFailedReason: () => false });
    await older.upgradeHost.upgrade("older", "claude");
    assert.deepEqual(older.sent[0]!.result, { kind: "failed", exitCode: null }, String(reason));
    assert.equal(older.events[0]!.attrs.reason, "reason" in expected ? expected.reason : undefined, String(reason));
  }
});

test("upgrade sends its result before rescanning and every traced attribute is in DAEMON_CORE_TRACE_ATTR_CONTRACTS", async () => {
  const order: string[] = [];
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  let calls = 0;
  const upgradeHost = new RuntimeUpgradeHost({
    loadRuntime: async () => ({
      installation: async () => {
        calls += 1;
        return calls === 1 ? available() : { kind: "not_found" as const };
      },
      upgrade: async () => ({ kind: "failed" as const, exitCode: null, output: SECRET_OUTPUT }),
    }) as unknown as Runtime,
    send: () => { order.push("send"); },
    rescan: () => { order.push("rescan"); },
    forgetUpdateCheck: () => { order.push("forget"); },
    serverReadsBroken: () => false,
    target: "darwin-arm64",
    recordEvent: (name, attrs) => events.push({ name, attrs }),
    now: () => 1_000,
  });
  await upgradeHost.upgrade("order-1", "claude");
  assert.deepEqual(order, ["send", "forget", "rescan"]);
  const allowed = DAEMON_CORE_TRACE_ATTR_CONTRACTS["daemon.runtime.upgrade"].spanAttrs as readonly string[];
  for (const event of events) {
    assert.equal(event.name, "daemon.runtime.upgrade");
    for (const key of Object.keys(event.attrs)) {
      assert.ok(allowed.includes(key), `missing ${key} from DAEMON_CORE_TRACE_ATTR_CONTRACTS["daemon.runtime.upgrade"]`);
    }
  }
});

test("a runtime without an updater, a missing CLI, Kimi Code and a throw each answer without running anything", async () => {
  const noUpgrade = host({ installation: available });
  await noUpgrade.upgradeHost.upgrade("a", "qoder");
  assert.deepEqual(noUpgrade.sent[0]!.result, { kind: "unsupported", reason: "unsupported_installation" });

  const missing = host({ installation: async () => ({ kind: "not_found" as const }), upgrade: async () => assert.fail("must not run") });
  await missing.upgradeHost.upgrade("b", "codex");
  assert.deepEqual(missing.sent[0]!.result, { kind: "not_installed" });

  const kimi = host(async () => assert.fail("Kimi Code is the bundled SDK: nothing to load"));
  await kimi.upgradeHost.upgrade("c", "kimi");
  assert.deepEqual(kimi.sent[0]!.result, { kind: "unsupported", reason: "unsupported_installation" });

  const threw = host(async () => { throw new Error("load failed at /secret/path"); });
  await threw.upgradeHost.upgrade("d", "claude");
  assert.deepEqual(threw.sent[0]!.result, { kind: "error", code: "internal" });
  assert.equal(threw.rescans(), 0);
});

test("a CLI OAR finds too old is upgraded as it is (the web's update notice, #oar-raft:#21); another unusable install is not", async () => {
  const tooOld = { kind: "unsupported" as const, code: "version_unsupported" as const, via: "executable" as const, command: "/usr/local/bin/agy", reason: "needs agy 1.5.0", installedVersion: "1.4.9", requiredVersion: "1.5.0" };
  const given: unknown[] = [];
  const old = host({
    installation: async () => tooOld,
    upgrade: async (installation) => { given.push(installation); return { kind: "upgraded", from: "1.4.9", to: "1.5.9", output: SECRET_OUTPUT }; },
  });
  await old.upgradeHost.upgrade("old", "antigravity");
  assert.deepEqual(given, [tooOld], "OAR's updater gets the too-old installation itself");
  assert.deepEqual(old.sent[0]!.result, { kind: "upgraded", from: "1.4.9", to: "1.5.9" });
  assert.equal(old.rescans(), 1);

  // OAR 0.126's setup refusals: an update does not fix them, so OAR's updater never runs.
  const setupProblems: InstallationSnapshot[] = [
    { kind: "unsupported", code: "unrecognized_executable", via: "executable", command: "/usr/local/bin/agy", reason: "not Antigravity's CLI" },
    { kind: "unsupported", code: "readiness_failed", via: "executable", command: "/usr/local/bin/agy", reason: "readiness check failed" },
    { kind: "unsupported", code: "unsupported_platform", reason: "not on this platform" },
    { kind: "unsupported", code: "dependency_missing", reason: "a required package is missing" },
  ];
  for (const snapshot of setupProblems) {
    const other = host({ installation: async () => snapshot, upgrade: async () => assert.fail("must not run") });
    await other.upgradeHost.upgrade("other", "antigravity");
    assert.deepEqual(other.sent[0]!.result, { kind: "unsupported", reason: "unsupported_installation" }, JSON.stringify(snapshot));
  }
});

test("one upgrade per runtime at a time: a second request while one runs answers in_progress", async () => {
  let finish!: (result: UpgradeResult) => void;
  const t = host({ installation: available, upgrade: () => new Promise<UpgradeResult>((resolve) => { finish = resolve; }) });
  const first = t.upgradeHost.upgrade("first", "claude");
  await new Promise((resolve) => setImmediate(resolve));
  await t.upgradeHost.upgrade("second", "claude");
  assert.deepEqual(t.sent, [{ requestId: "second", result: { kind: "error", code: "in_progress" } }]);
  finish({ kind: "current", version: "2.0.5", check: { kind: "unavailable", reason: "lookup_failed" } });
  await first;
  assert.deepEqual(t.sent[1], { requestId: "first", result: { kind: "current", version: "2.0.5" } });

  const runtime: RuntimeAuthRuntime = "claude";
  const third = t.upgradeHost.upgrade("third", runtime);
  await new Promise((resolve) => setImmediate(resolve));
  finish({ kind: "failed", exitCode: 2, output: SECRET_OUTPUT });
  await third;
  assert.deepEqual(t.sent[2], { requestId: "third", result: { kind: "failed", exitCode: 2 } }, "the runtime is free again once the first ended");
});

test("a version that is not a plain release version is left out", () => {
  assert.deepEqual(upgradeResultForServer({ kind: "upgraded", from: "/usr/local/bin/x 1.0", to: "1.0.1", output: "" }), { kind: "upgraded", to: "1.0.1" });
});

test("the per-runtime guard is released after a throw: the next request runs", async () => {
  let calls = 0;
  const t = host(async () => {
    calls += 1;
    if (calls === 1) throw new Error("load failed");
    return { installation: available, upgrade: async () => ({ kind: "upgraded", from: "2.0.1", to: "2.0.5", output: "" }) } as unknown as Runtime;
  });
  await t.upgradeHost.upgrade("first", "claude");
  await t.upgradeHost.upgrade("second", "claude");
  assert.deepEqual(t.sent.map((message) => message.result.kind), ["error", "upgraded"]);
});

function authHost(serverReadsUpgradable: boolean) {
  const loads: string[] = [];
  const runtimes: Record<string, Partial<Runtime>> = {
    claude: { installation: available, authStatus: async () => ({ kind: "logged_out", source: "x" }), upgrade: async () => assert.fail("never run by a report") },
    codex: { installation: available, authStatus: async () => ({ kind: "logged_out", source: "x" }) },
    grok: { installation: available, authStatus: async () => ({ kind: "logged_out", source: "x" }), upgrade: async () => assert.fail("never run by a report") },
    pi: { installation: available, upgrade: async () => assert.fail("never run by a report") },
  };
  const authHostInstance = new RuntimeAuthHost({
    loadRuntime: async (id) => { loads.push(id); return (runtimes[id] ?? {}) as Runtime; },
    loadProviderAuth: async () => null,
    kimiStatus: async () => ({ kind: "logged_out" }),
    loadKimiAuth: async () => assert.fail("no Kimi sign-in here"),
    loadPiAuth: async () => ({ loginProviders: () => [], listProviders: async () => [] }) as unknown as import("@botiverse/oar").ProviderAuthFacade,
    send: () => {},
    recordEvent: () => {},
    now: () => 1_000,
    serverReads: () => ["claude", "codex", "kimi", "grok", "pi"],
    serverReadsUpgradable: () => serverReadsUpgradable,
    platform: "linux",
  });
  return { authHostInstance, loads };
}

test("a status report names the installed runtimes whose updater runs from the web, only for a server that reads it", async () => {
  const reading = authHost(true);
  const report = await reading.authHostInstance.collectStatus(["claude", "codex", "kimi", "grok", "pi"], ["claude", "codex", "kimi-sdk", "pi"]);
  assert.deepEqual(report.upgradable, ["claude", "pi"], "codex has no updater, Kimi Code is the bundled SDK, grok is not installed, pi external CLI is upgradable");
  assert.ok(!reading.loads.includes("kimi"), "Kimi Code is never loaded as a CLI");

  const older = authHost(false);
  const plain = await older.authHostInstance.collectStatus(["claude", "codex"], ["claude", "codex"]);
  assert.equal("upgradable" in plain, false, "an older server's strict schema would refuse the field");
});

test("by default runtime.upgrade is called without overriding timeoutMs so OAR keeps its 20s check and 10m updater bounds; explicit timeoutMs is forwarded", async () => {
  const defaultOptions: unknown[] = [];
  const defaultHost = host({
    installation: available,
    upgrade: async (_installation, options) => {
      defaultOptions.push(options);
      return { kind: "upgraded", from: "1.5.25", to: "1.5.27", output: "" };
    },
  });
  await defaultHost.upgradeHost.upgrade("req-default", "antigravity");
  assert.deepEqual(defaultOptions, [undefined]);

  const overrideOptions: unknown[] = [];
  const overrideHost = host(
    {
      installation: available,
      upgrade: async (_installation, options) => {
        overrideOptions.push(options);
        return { kind: "upgraded", from: "1.5.25", to: "1.5.27", output: "" };
      },
    },
    { timeoutMs: 42_000 },
  );
  await overrideHost.upgradeHost.upgrade("req-override", "antigravity");
  assert.deepEqual(overrideOptions, [{ timeoutMs: 42_000 }]);
});

test("#proj-runtime:#160 / oar#1445: RUNTIME_UPGRADE_RELAY_BUDGET_MS covers OAR's default update-check + upgrade timeouts with headroom", () => {
  const oarCombinedMs = DEFAULT_UPDATE_CHECK_TIMEOUT_MS + DEFAULT_UPGRADE_TIMEOUT_MS;
  assert.ok(
    RUNTIME_UPGRADE_RELAY_BUDGET_MS >= oarCombinedMs + 60_000,
    `RUNTIME_UPGRADE_RELAY_BUDGET_MS (${RUNTIME_UPGRADE_RELAY_BUDGET_MS}) must cover DEFAULT_UPDATE_CHECK_TIMEOUT_MS (${DEFAULT_UPDATE_CHECK_TIMEOUT_MS}) + DEFAULT_UPGRADE_TIMEOUT_MS (${DEFAULT_UPGRADE_TIMEOUT_MS}) plus >= 60s headroom for installation probe, post-upgrade rescan, and relay overhead`,
  );
});
