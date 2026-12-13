import assert from "node:assert/strict";

import { eq } from "drizzle-orm";
import { COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { featureFlags, machines, users } from "../db/schema";
import { clearFlagReadCache } from "../services/featureFlagReadCache";
import { registerMachine } from "../services/machineService";
import { createServer } from "../services/serverService";

// #432: a machine stopped at the handshake (computerHandshakeStop.ts) never
// connects again, so its stored refusal time stops moving. The machine list
// keeps listing the refusal as current while it is stopped and the stop flag
// is on, so the web's reinstall notice (refusals within 7 days) stays up.

const test = createApiTest();
const DAY_MS = 24 * 60 * 60 * 1000;

async function setStopFlag(on: boolean): Promise<void> {
  await getDb().insert(featureFlags)
    .values({ key: COMPUTER_VERSION_STOP_REFUSED_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "t432-list", defaultEnabled: on })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on, enabled: true, killSwitch: false } });
  clearFlagReadCache();
}

async function seed(label: string, row: { versionRefusedAt: Date | null; lastHeartbeat: Date | null }) {
  const [owner] = await getDb().insert(users).values({
    email: `stop-list-${label}@slock.test`,
    name: `stop-list-${label}`,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer(`Stop list ${label}`, `stop-list-${label}`, owner!.id);
  const { machine } = await registerMachine(server.id, owner!.id, `stop-list-${label}-m`);
  await getDb().update(machines).set({
    computerVersion: "1.0.40",
    versionRefusedAt: row.versionRefusedAt,
    lastHeartbeat: row.lastHeartbeat,
    createdAt: new Date(Date.now() - 60 * DAY_MS),
  }).where(eq(machines.id, machine.id));
  return { token: await tokenForHuman(owner!.email), serverId: server.id, machineId: machine.id };
}

async function listed(baseUrl: string, fixture: { token: string; serverId: string; machineId: string }) {
  const res = await fetch(`${baseUrl}/api/servers/${fixture.serverId}/machines`, {
    headers: { Authorization: `Bearer ${fixture.token}`, "X-Server-Id": fixture.serverId },
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { machines: Array<{ id: string; status: string; versionRefusedAt: string | null; refusedComputerVersion?: string | null }> };
  const machine = body.machines.find((m) => m.id === fixture.machineId);
  assert.ok(machine);
  return machine;
}

test("flag on: a stopped machine refused 30 days ago is listed as refused now, with its refused version", async ({ app }) => {
  await setStopFlag(true);
  const refusedAt = new Date(Date.now() - 30 * DAY_MS);
  const fixture = await seed("on", { versionRefusedAt: refusedAt, lastHeartbeat: new Date(Date.now() - 40 * DAY_MS) });
  const before = Date.now();
  const machine = await listed(app.baseUrl, fixture);
  assert.equal(machine.status, "offline");
  assert.equal(machine.refusedComputerVersion, "1.0.40");
  assert.ok(machine.versionRefusedAt && Date.parse(machine.versionRefusedAt) >= before - 1_000, "listed as current");
  const [row] = await getDb().select({ at: machines.versionRefusedAt }).from(machines).where(eq(machines.id, fixture.machineId));
  assert.equal(row?.at?.getTime(), refusedAt.getTime(), "a projection only: the row is not written");
});

test("flag off: the stored refusal is listed as is (the notice ends 7 days after it)", async ({ app }) => {
  await setStopFlag(false);
  const refusedAt = new Date(Date.now() - 30 * DAY_MS);
  const fixture = await seed("off", { versionRefusedAt: refusedAt, lastHeartbeat: new Date(Date.now() - 40 * DAY_MS) });
  const machine = await listed(app.baseUrl, fixture);
  assert.equal(machine.refusedComputerVersion, null);
  assert.equal(machine.versionRefusedAt && Date.parse(machine.versionRefusedAt), refusedAt.getTime());
});

test("flag on, not stopped (accepted within N): the stored refusal is listed as is", async ({ app }) => {
  await setStopFlag(true);
  const refusedAt = new Date(Date.now() - 30 * DAY_MS);
  const fixture = await seed("not-stopped", { versionRefusedAt: refusedAt, lastHeartbeat: new Date(Date.now() - DAY_MS) });
  const machine = await listed(app.baseUrl, fixture);
  assert.equal(machine.refusedComputerVersion, null);
  assert.equal(machine.versionRefusedAt && Date.parse(machine.versionRefusedAt), refusedAt.getTime());
});

test("flag on, never refused: nothing is projected", async ({ app }) => {
  await setStopFlag(true);
  const fixture = await seed("never", { versionRefusedAt: null, lastHeartbeat: new Date(Date.now() - 40 * DAY_MS) });
  const machine = await listed(app.baseUrl, fixture);
  assert.equal(machine.versionRefusedAt, null);
  assert.equal(machine.refusedComputerVersion, null);
});
