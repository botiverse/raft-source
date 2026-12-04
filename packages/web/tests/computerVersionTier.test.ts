import assert from "node:assert/strict";
import {
  COMPUTER_VERSION_FLOOR,
  COMPUTER_VERSION_REFUSED_RECENTLY_MS,
  evaluateComputerVersionGate,
  getComputerVersionFloorStanding,
} from "@botiverse/raft-shared";
import type { ComputerVersionGate } from "@botiverse/raft-shared";
import { applyMachineEvent } from "../src/store/events/machineEvents";
import type { MachineDomainState } from "../src/store/events/machineEvents";
import type { Machine } from "../src/store/machineStore";
import { computerVersionTier, noticeComputerVersion } from "../src/utils/computerVersionTier";

// The Computer version floor (#proj-o11y): the server's per-machine versionGate
// when it sends one; otherwise the local 1.0.53 comparison. At or above the
// floor nothing; below it "reinstall" (the server refuses it at connect; the
// owner re-runs the install command), also without a (SemVer) version. "upgrade"
// is only for a server's raised floor, between 1.0.53 and that floor.

// An older server: no versionGate field at all.
const online = (computerVersion: string | null) => ({ isComputer: true, status: "online" as const, computerVersion });
const FALLBACK = { minVersion: "1.0.53", enforced: false, enforcedAt: null };

test("the fallback floor is 1.0.53, which is also the reinstall line", () => {
  assert.equal(COMPUTER_VERSION_FLOOR.minVersion, "1.0.53");
  assert.equal(COMPUTER_VERSION_FLOOR.enforcedAt, null);
});

test("old server, at or above 1.0.53 (release part, like the server): no notice", () => {
  for (const version of ["1.0.53", "1.0.54", "1.1.0", "2.0.0", "1.0.54-rc.1", "1.0.53-rc.1", "1.0.53+build.5"]) {
    assert.equal(getComputerVersionFloorStanding(version), "current", version);
    assert.deepEqual(computerVersionTier(online(version)), { kind: "none" }, version);
  }
});

test("old server, below 1.0.53: reinstall (no one-click tier below the floor)", () => {
  for (const version of ["1.0.52", "1.0.46", "1.0.45", "1.0.44", "1.0.30", "0.0.62", "1.0.45-rc.1", "1.0.52-staging.20261001.sha.abc"]) {
    assert.equal(getComputerVersionFloorStanding(version), "reinstall", version);
    assert.deepEqual(computerVersionTier(online(version)), { kind: "reinstall", reason: "computer_version_unsupported", ...FALLBACK }, version);
  }
  // Also offline, from the version the machine last reported (the server
  // refuses it at connect, so this is how its owner sees the notice).
  assert.equal(computerVersionTier({ ...online("1.0.30"), status: "offline" }).kind, "reinstall");
  assert.equal(computerVersionTier({ ...online("1.0.52"), status: "offline" }).kind, "reinstall");
});

test("a raised floor: upgrade between 1.0.53 and it, reinstall below 1.0.53", () => {
  assert.equal(getComputerVersionFloorStanding("1.0.55", "1.0.60"), "upgrade");
  assert.equal(getComputerVersionFloorStanding("1.0.53-rc.1", "1.0.60"), "upgrade");
  assert.equal(getComputerVersionFloorStanding("1.0.52", "1.0.60"), "reinstall");
  assert.equal(getComputerVersionFloorStanding("1.0.60", "1.0.60"), "current");
});

test("no version: unreported (unknown) while online, nothing offline", () => {
  for (const version of [null, "", "  "]) {
    assert.equal(getComputerVersionFloorStanding(version), "unreported");
    assert.deepEqual(computerVersionTier(online(version)), { kind: "unreported", reason: "computer_version_unknown", ...FALLBACK });
    assert.deepEqual(computerVersionTier({ ...online(version), status: "offline" }), { kind: "none" });
  }
});

test("a version that is not SemVer: reinstall, reason unknown (as the server gates it)", () => {
  for (const version of ["abc", "1.0", "v1.0.30", "1.0.030"]) {
    assert.equal(getComputerVersionFloorStanding(version), "unparseable", version);
    assert.deepEqual(computerVersionTier(online(version)), { kind: "reinstall", reason: "computer_version_unknown", ...FALLBACK }, version);
  }
});

test("raw daemon rows and rows without the run kind never get a notice", () => {
  assert.deepEqual(computerVersionTier({ isComputer: false, status: "online", computerVersion: null }), { kind: "none" });
  assert.deepEqual(computerVersionTier({ status: "online", computerVersion: "1.0.30" }), { kind: "none" });
});

// ── New server: versionGate decides ──

const gate = (overrides: Partial<ComputerVersionGate> = {}): ComputerVersionGate => ({
  reason: "computer_version_unsupported",
  minVersion: "1.0.60",
  enforcedAt: "2026-11-01T00:00:00.000Z",
  enforced: false,
  ...overrides,
});

test("new server, versionGate null: no notice, even for a version the local floor would flag", () => {
  assert.deepEqual(computerVersionTier({ ...online("1.0.30"), versionGate: null }), { kind: "none" });
  assert.deepEqual(computerVersionTier({ ...online(null), versionGate: null }), { kind: "none" });
});

test("new server, versionGate set: its reason, floor and enforcement, whatever the local floor says", () => {
  assert.deepEqual(computerVersionTier({ ...online("1.0.55"), versionGate: gate({ enforced: true }) }), {
    kind: "upgrade",
    reason: "computer_version_unsupported",
    minVersion: "1.0.60",
    enforced: true,
    enforcedAt: "2026-11-01T00:00:00.000Z",
  });
  assert.equal(computerVersionTier({ ...online("1.0.52"), versionGate: gate() }).kind, "reinstall");
  // Offline with the stored version: the same notice.
  assert.equal(computerVersionTier({ ...online("1.0.52"), status: "offline", versionGate: gate({ minVersion: "1.0.53", enforcedAt: null, enforced: true }) }).kind, "reinstall");
  assert.deepEqual(
    computerVersionTier({ ...online("weird"), versionGate: gate({ reason: "computer_version_unknown" }) }),
    { kind: "reinstall", reason: "computer_version_unknown", minVersion: "1.0.60", enforced: false, enforcedAt: "2026-11-01T00:00:00.000Z" },
  );
  assert.equal(computerVersionTier({ ...online(null), versionGate: gate({ reason: "computer_version_unknown" }) }).kind, "unreported");
  // The server gates offline rows as unknown (it sends no version for them): no verdict.
  assert.deepEqual(
    computerVersionTier({ ...online(null), status: "offline", versionGate: gate({ reason: "computer_version_unknown" }) }),
    { kind: "none" },
  );
});

// A Computer that never reports a version is refused at every ready, so it is
// never online and the machine list sends no version for it: the refusal time
// (versionRefusedAt, within the Notification Center's 7 days) is the signal.
test("offline, no version, refused at ready recently: reinstall (unknown); refused 8 days ago: none", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  const serverGate = evaluateComputerVersionGate(null, { minVersion: "1.0.53", enforceAt: null, enforcementEnabled: false, alwaysEnforcedMinVersion: "1.0.53" }, now);
  assert.equal(serverGate?.reason, "computer_version_unknown", "what the server sends for a row without a version");
  const offline = (versionRefusedAt: string | null, versionGate?: ComputerVersionGate | null) => ({
    ...online(null), status: "offline" as const, versionRefusedAt, ...(versionGate !== undefined ? { versionGate } : {}),
  });
  const recent = new Date(now - 60_000).toISOString();
  const sixDays = new Date(now - 6 * 24 * 60 * 60 * 1000).toISOString();
  const eightDays = new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString();
  assert.equal(COMPUTER_VERSION_REFUSED_RECENTLY_MS, 7 * 24 * 60 * 60 * 1000);
  for (const at of [recent, sixDays]) {
    assert.deepEqual(computerVersionTier(offline(at, serverGate), now), {
      kind: "reinstall", reason: "computer_version_unknown", minVersion: "1.0.53", enforced: true, enforcedAt: null,
    }, at);
    // An older server (no versionGate): the client fallback, same verdict.
    assert.deepEqual(computerVersionTier(offline(at), now), { kind: "reinstall", reason: "computer_version_unknown", ...FALLBACK }, at);
  }
  for (const at of [eightDays, null, "not a date"]) {
    assert.deepEqual(computerVersionTier(offline(at, serverGate), now), { kind: "none" }, String(at));
    assert.deepEqual(computerVersionTier(offline(at), now), { kind: "none" }, String(at));
  }
  // The server says the machine is not gated: no notice, refused or not.
  assert.deepEqual(computerVersionTier(offline(recent, null), now), { kind: "none" });
});

test("after a supported version reaches ready: no reinstall, even with versionRefusedAt still set", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  const refusedAt = new Date(now - 60_000).toISOString();
  // Online with the recorded version (the server sends versionGate null for it).
  assert.deepEqual(computerVersionTier({ ...online("1.0.60"), versionGate: null, versionRefusedAt: refusedAt }, now), { kind: "none" });
  // An older server: the client fallback on the version.
  assert.deepEqual(computerVersionTier({ ...online("1.0.60"), versionRefusedAt: refusedAt }, now), { kind: "none" });
  // Online, version not in yet: the usual short "unreported" wait, not reinstall.
  assert.equal(computerVersionTier({ ...online(null), versionRefusedAt: refusedAt }, now).kind, "unreported");
  // Offline again later, the store still holding the version it reported.
  assert.deepEqual(computerVersionTier({ ...online("1.0.60"), status: "offline", versionRefusedAt: refusedAt }, now), { kind: "none" });
  // Offline on a fresh load (no version sent): the accepted ready cleared versionRefusedAt on the server.
  assert.deepEqual(
    computerVersionTier({ ...online(null), status: "offline", versionGate: gate({ reason: "computer_version_unknown" }), versionRefusedAt: null }, now),
    { kind: "none" },
  );
});

test("offline, refused with 1.0.40 (refusedComputerVersion): reinstall, too old, the notice names v1.0.40", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  // What the list sends: no computerVersion offline, the gate judged on none.
  const machine = {
    ...online(null), status: "offline" as const,
    versionGate: gate({ reason: "computer_version_unknown", minVersion: "1.0.53", enforcedAt: null, enforced: true }),
    versionRefusedAt: new Date(now - 60_000).toISOString(),
    refusedComputerVersion: "1.0.40",
  };
  const tier = computerVersionTier(machine, now);
  assert.deepEqual(tier, { kind: "reinstall", reason: "computer_version_unsupported", minVersion: "1.0.53", enforced: true, enforcedAt: null });
  assert.equal(noticeComputerVersion(machine, tier), "1.0.40");
  // Not SemVer: unknown, as the server gates it.
  const unparseable = computerVersionTier({ ...machine, refusedComputerVersion: "abc" }, now);
  assert.equal(unparseable.kind === "reinstall" ? unparseable.reason : null, "computer_version_unknown");
  // The server only sends it with a recent refusal; a stale one alone shows nothing.
  const stale = { ...machine, versionRefusedAt: new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString() };
  assert.deepEqual(computerVersionTier(stale, now), { kind: "none" });
  assert.equal(noticeComputerVersion(stale, computerVersionTier(stale, now)), null);
  // Nothing else reads it: a running version always wins.
  assert.equal(noticeComputerVersion({ computerVersion: "1.0.52", refusedComputerVersion: "1.0.40" }, tier), "1.0.52");
});

// refused -> reinstall -> accepted, all in one page: the accepted ready pushes
// machine:capabilities with the version and its gate (agentOrchestrator), and
// every status change reloads the list, which by then has versionRefusedAt
// cleared. No page reload is needed.
test("after the reinstall the notice goes on the pushed updates, before any list reload", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  const refused: Machine = {
    id: "m-1", name: "box", description: null, status: "offline", statusVersion: 5, apiKeyPrefix: null, runtimes: [],
    hostname: null, os: null, daemonVersion: null, lastHeartbeat: null, createdAt: "2026-06-05T00:00:00.000Z",
    isComputer: true, computerVersion: null,
    versionGate: gate({ reason: "computer_version_unknown", minVersion: "1.0.53", enforcedAt: null, enforced: true }),
    versionRefusedAt: new Date(now - 60_000).toISOString(),
    refusedComputerVersion: "1.0.40",
  };
  let state: MachineDomainState = { machines: [refused], latestComputerVersion: null, computerOperationProgress: {} };
  const tierNow = () => computerVersionTier(state.machines[0]!, now);
  assert.equal(tierNow().kind, "reinstall");

  // The reinstalled Computer connects: machine:status online (a list reload is requested too).
  const online = applyMachineEvent(state, { kind: "status", machineId: "m-1", status: "online", statusVersion: 6 });
  assert.equal(online.transition.recoveryAction, "reload-machines-and-agents");
  state = online.state;
  assert.equal(tierNow().kind, "unreported", "the cards' short wait, not reinstall");
  // Its accepted ready: machine:capabilities with the version and versionGate null.
  state = applyMachineEvent(state, { kind: "capabilities", machineId: "m-1", runtimes: [], computerVersion: "1.0.60", versionGate: null }).state;
  assert.deepEqual(tierNow(), { kind: "none" });
  // Offline again before the reload lands: the store keeps 1.0.60, no notice.
  state = applyMachineEvent(state, { kind: "status", machineId: "m-1", status: "offline", statusVersion: 7 }).state;
  assert.deepEqual(tierNow(), { kind: "none" });
  // The reloaded list: offline, no version, versionRefusedAt cleared by the accepted ready.
  assert.deepEqual(computerVersionTier({ ...refused, versionRefusedAt: null, refusedComputerVersion: null }, now), { kind: "none" });
});

test("the client fallback agrees with the server's evaluateComputerVersionGate at the 1.0.53 floor", () => {
  const policy = { minVersion: "1.0.53", enforceAt: null, enforcementEnabled: true };
  for (const version of ["1.0.53", "1.0.53-rc.1", "1.0.54", "1.0.52", "1.0.46", "1.0.30", "abc", null]) {
    const server = evaluateComputerVersionGate(version, policy, 0);
    const client = computerVersionTier(online(version));
    assert.equal(server === null, client.kind === "none", String(version));
    if (server && client.kind !== "none") assert.equal(client.reason, server.reason, String(version));
  }
});
