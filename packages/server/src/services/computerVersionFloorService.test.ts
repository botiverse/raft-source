import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { COMPUTER_VERSION_ENFORCEMENT_FEATURE_FLAG_KEY, COMPUTER_VERSION_REFUSED_RECENTLY_MS } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { featureFlagRules, featureFlags } from "../db/schema";
import { closeTestDatabase, openTestDatabase } from "../test/integration/database";
import { dbTest } from "../test/integration/dbTest";
import { BUILT_IN_COMPUTER_VERSION_FLOOR, ComputerVersionFloor, readComputerVersionFloorEnv, refusedComputerVersionOf } from "./computerVersionFloorService";

test("version floor env: no floor without a valid minimum; no deadline means hint only", () => {
  assert.equal(readComputerVersionFloorEnv({}), null);
  assert.equal(readComputerVersionFloorEnv({ COMPUTER_MIN_SUPPORTED_VERSION: "latest" }), null);
  assert.deepEqual(readComputerVersionFloorEnv({ COMPUTER_MIN_SUPPORTED_VERSION: " 1.0.47 " }), { minVersion: "1.0.47", enforceAt: null });
  assert.deepEqual(
    readComputerVersionFloorEnv({ COMPUTER_MIN_SUPPORTED_VERSION: "1.0.47", COMPUTER_MIN_VERSION_ENFORCE_AT: "2026-11-10T00:00:00Z" }),
    { minVersion: "1.0.47", enforceAt: "2026-11-10T00:00:00.000Z" },
  );
  assert.deepEqual(
    readComputerVersionFloorEnv({ COMPUTER_MIN_SUPPORTED_VERSION: "1.0.47", COMPUTER_MIN_VERSION_ENFORCE_AT: "soon" }),
    { minVersion: "1.0.47", enforceAt: null },
  );
});

test("built-in floor: with no env and no flag a 1.0.52 Computer is held and 1.0.53 passes (release part only)", async () => {
  const flagReads: string[] = [];
  const floor = new ComputerVersionFloor(() => null, async (serverId) => {
    flagReads.push(serverId);
    return false;
  });
  const now = Date.parse("2026-11-23T00:00:00Z");
  assert.equal(BUILT_IN_COMPUTER_VERSION_FLOOR, "1.0.53");
  assert.deepEqual(await floor.gate("1.0.52", now, "s1"), {
    reason: "computer_version_unsupported", minVersion: "1.0.53", enforcedAt: null, enforced: true,
  });
  assert.deepEqual(await floor.gate(null, now, "s1"), {
    reason: "computer_version_unknown", minVersion: "1.0.53", enforcedAt: null, enforced: true,
  });
  for (const version of ["1.0.53", "1.0.53-rc.1", "1.0.54", "2.0.0"]) {
    assert.equal(await floor.gate(version, now, "s1"), null, version);
  }
  assert.deepEqual(flagReads, [], "the flag plays no part in the built-in floor");
});

test("built-in floor: an env floor below it does not lower it; one equal to it keeps its deadline for display", async () => {
  const now = Date.parse("2026-11-23T00:00:00Z");
  const lower = new ComputerVersionFloor(() => ({ minVersion: "1.0.40", enforceAt: null }), async () => false);
  assert.equal((await lower.policy(now, "s1")).minVersion, "1.0.53");
  assert.equal((await lower.gate("1.0.45", now, "s1"))?.enforced, true);
  assert.equal((await lower.gate("1.0.40", now, "s1"))?.enforced, true);

  const equal = new ComputerVersionFloor(() => ({ minVersion: "1.0.53", enforceAt: "2026-11-10T00:00:00.000Z" }), async () => false);
  assert.deepEqual(await equal.gate("1.0.50", now, "s1"), {
    reason: "computer_version_unsupported", minVersion: "1.0.53", enforcedAt: "2026-11-10T00:00:00.000Z", enforced: true,
  });
});

test("raised floor: the rollout flag is read per server only after the deadline, cached a minute, an unreadable flag never starts enforcing, and none of it lifts the built-in floor", async () => {
  const deadline = Date.parse("2026-11-10T00:00:00Z");
  const reads: string[] = [];
  let flag: boolean | Error = true;
  const floor = new ComputerVersionFloor(
    () => ({ minVersion: "1.0.60", enforceAt: "2026-11-10T00:00:00.000Z" }),
    async (serverId) => {
      reads.push(serverId);
      if (flag instanceof Error) throw flag;
      return flag;
    },
  );
  assert.equal((await floor.policy(deadline - 1, "s1")).enforcementEnabled, false);
  assert.equal((await floor.gate("1.0.55", deadline - 1, "s1"))?.enforced, false, "before the deadline: hint only");
  assert.equal((await floor.gate("1.0.52", deadline - 1, "s1"))?.enforced, true, "below the built-in floor: held anyway");
  assert.deepEqual(reads, [], "no flag read before the deadline");
  assert.equal((await floor.gate("1.0.55", deadline, "s1"))?.enforced, true);
  flag = false;
  assert.equal((await floor.gate("1.0.55", deadline + 30_000, "s1"))?.enforced, true, "cached for s1");
  assert.equal((await floor.gate("1.0.55", deadline + 30_000, "s2"))?.enforced, false, "s2 has its own answer");
  assert.equal((await floor.gate("1.0.55", deadline + 60_000, "s1"))?.enforced, false, "the flag switched off lifts the raised floor");
  assert.deepEqual(await floor.gate("1.0.52", deadline + 60_000, "s1"), {
    reason: "computer_version_unsupported", minVersion: "1.0.60", enforcedAt: "2026-11-10T00:00:00.000Z", enforced: true,
  }, "but never the built-in one");
  assert.deepEqual(reads, ["s1", "s2", "s1"]);

  const broken = new ComputerVersionFloor(
    () => ({ minVersion: "1.0.60", enforceAt: "2026-11-10T00:00:00.000Z" }),
    async () => { throw new Error("db down"); },
  );
  assert.equal((await broken.gate("1.0.55", deadline, "s1"))?.enforced, false);
  assert.equal((await broken.gate("1.0.40", deadline, "s1"))?.enforced, true);
});

dbTest("raised floor through the real flag: enforced for an allowed server past the deadline, a hint for any other", async () => {
  await openTestDatabase("pglite://:memory:");
  try {
    const allowed = randomUUID();
    await getDb().insert(featureFlags).values({
      key: COMPUTER_VERSION_ENFORCEMENT_FEATURE_FLAG_KEY,
      description: "test",
      enabled: true,
      killSwitch: false,
      randomizationUnit: "server",
      defaultEnabled: false,
      salt: "computer-version-enforcement-test",
    });
    await getDb().insert(featureFlagRules).values({
      id: randomUUID(),
      flagKey: COMPUTER_VERSION_ENFORCEMENT_FEATURE_FLAG_KEY,
      stage: "server",
      priority: 0,
      decision: "allow",
      values: [allowed],
    });
    const floor = new ComputerVersionFloor(() => ({ minVersion: "1.0.60", enforceAt: "2026-01-01T00:00:00.000Z" }));
    const now = Date.parse("2026-02-01T00:00:00Z");
    assert.equal((await floor.gate("1.0.55", now, allowed))?.enforced, true);
    assert.equal((await floor.gate("1.0.55", now, randomUUID()))?.enforced, false, "not allowed: hint only");
    assert.equal((await floor.gate("1.0.40", now, randomUUID()))?.enforced, true, "below the built-in floor: held for every server");
    assert.equal((await floor.gate("1.0.60", now, allowed)), null);
  } finally {
    await closeTestDatabase();
  }
});

test("refused at connect: below the built-in floor or no (SemVer) version; a raised floor never refuses", () => {
  const floor = new ComputerVersionFloor(() => ({ minVersion: "1.0.60", enforceAt: "2026-01-01T00:00:00.000Z" }), async () => true);
  for (const version of [null, undefined, "", "  ", "abc", "1.0.52", "1.0.52-rc.1", "1.0.17", "0.9.99"]) {
    assert.equal(floor.refusesAtConnect(version), true, String(version));
  }
  for (const version of ["1.0.53", "1.0.53-rc.1", "1.0.55", "1.0.60", "2.0.0"]) {
    assert.equal(floor.refusesAtConnect(version), false, version);
  }
});

// The machine list's refusedComputerVersion: what the web's reinstall notice
// names for an offline machine refused at ready within the web's 7 days.
test("refusedComputerVersionOf: offline and refused within 7 days, with a stored version that is itself refused", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  assert.equal(COMPUTER_VERSION_REFUSED_RECENTLY_MS, 7 * DAY, "the window the web's Notification Center uses");
  const row = (computerVersion: string | null, refusedDaysAgo: number | null) => ({
    computerVersion,
    versionRefusedAt: refusedDaysAgo === null ? null : new Date(now - refusedDaysAgo * DAY),
  });
  assert.equal(refusedComputerVersionOf("offline", row("1.0.40", 0.001), now), "1.0.40");
  assert.equal(refusedComputerVersionOf("offline", row(" 1.0.52 ", 6.9), now), "1.0.52");
  assert.equal(refusedComputerVersionOf("offline", row("abc", 1), now), "abc", "not SemVer: refused too");
  assert.equal(refusedComputerVersionOf("offline", row("1.0.40", 8), now), null, "refused 8 days ago");
  assert.equal(refusedComputerVersionOf("offline", row("1.0.40", null), now), null, "never refused");
  assert.equal(refusedComputerVersionOf("online", row("1.0.40", 0.001), now), null, "online: computerVersion says it");
  assert.equal(refusedComputerVersionOf("offline", row("1.0.60", 0.001), now), null, "a supported stored version is not what was refused");
  assert.equal(refusedComputerVersionOf("offline", row(null, 0.001), now), null, "refused with no version");
});
