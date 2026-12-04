import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { openTestApp } from "../test/integration/app";
import { getDb } from "../db/index";
import { machines, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { recordMachineComputerVersion, recordMachineVersionRefused, registerMachine } from "../services/machineService";

// #proj-raft-computer:#148: a machine the WS `ready` refused below the Computer
// version floor is refused on the legacy-key HTTP routes too; a machine never
// refused keeps them, and a reinstalled one gets them back with its first
// accepted `ready` (which records the new version).

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function seed() {
  const db = getDb();
  const [owner] = await db
    .insert(users)
    .values({
      email: "legacy-key-version-floor@slock.test",
      name: "legacy-key-version-floor",
      displayName: "Owner",
      passwordHash: await fixturePasswordHash("password123"),
      emailVerified: true,
    })
    .returning();
  const server = await createServer("Legacy Key Version Floor", "legacy-key-version-floor", owner.id);
  const { machine, apiKey } = await registerMachine(server.id, owner.id, "legacy-machine");
  return { machineId: machine.id, legacyKey: apiKey };
}

function bearer(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

async function expectRefused(baseUrl: string, legacyKey: string): Promise<void> {
  const requests: Array<[string, string]> = [
    ["GET", `/internal/agent/${randomUUID()}/history`],
    ["GET", "/internal/machine/agents"],
    // The route-scoped machine auth ahead of the body parser.
    ["POST", "/internal/machine/scope-attestation"],
  ];
  for (const [method, path] of requests) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...bearer(legacyKey), "Content-Type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    assert.equal(res.status, 426, path);
    const body = await res.json() as { code?: string; error?: string };
    assert.equal(body.code, "computer_version_unsupported", path);
    assert.match(body.error ?? "", /re-runs the install command/, path);
  }
}

async function expectAccepted(baseUrl: string, legacyKey: string): Promise<void> {
  const res = await fetch(`${baseUrl}/internal/machine/agents`, { headers: bearer(legacyKey) });
  assert.equal(res.status, 200);
  // Past auth: an unknown agent is the route's answer, not a version refusal.
  const history = await fetch(`${baseUrl}/internal/agent/${randomUUID()}/history`, { headers: bearer(legacyKey) });
  assert.notEqual(history.status, 426);
  assert.notEqual(history.status, 401);
}

test("a legacy key whose machine was refused at ready with no version is refused over HTTP", async () => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const { machineId, legacyKey } = await seed();
    await recordMachineVersionRefused(machineId, new Date());
    await expectRefused(app.baseUrl, legacyKey);
    // The Computer-route alias (setup, detach, doctor) stays open: it is the owner's way out.
    const self = await fetch(`${app.baseUrl}/internal/computer/self`, { headers: bearer(legacyKey) });
    assert.notEqual(self.status, 426);
    assert.notEqual(self.status, 401);
  } finally {
    await app.close();
  }
});

test("a migrated legacy key keeps its own refusal when its machine was also refused for its version", async () => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const { machineId, legacyKey } = await seed();
    await recordMachineVersionRefused(machineId, new Date());
    await getDb().update(machines).set({ legacyKeyMigratedAt: new Date() }).where(eq(machines.id, machineId));
    const res = await fetch(`${app.baseUrl}/internal/machine/agents`, { headers: bearer(legacyKey) });
    assert.equal(res.status, 401);
    assert.equal((await res.json() as { code?: string }).code, "legacy_machine_key_migrated");
  } finally {
    await app.close();
  }
});

test("a legacy key whose machine was refused at ready below the floor is refused until an accepted ready records a supported version", async () => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const { machineId, legacyKey } = await seed();
    await recordMachineComputerVersion(machineId, "1.0.17");
    await recordMachineVersionRefused(machineId, new Date());
    await expectRefused(app.baseUrl, legacyKey);

    // The accepted `ready` of the reinstalled Computer persists its version.
    await recordMachineComputerVersion(machineId, "1.0.60");
    await expectAccepted(app.baseUrl, legacyKey);
  } finally {
    await app.close();
  }
});

test("a legacy key whose machine was never refused keeps working, whatever version it reported", async () => {
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const { machineId, legacyKey } = await seed();
    await expectAccepted(app.baseUrl, legacyKey);
    await recordMachineComputerVersion(machineId, "1.0.17");
    const [row] = await getDb().select({ versionRefusedAt: machines.versionRefusedAt }).from(machines).where(eq(machines.id, machineId));
    assert.equal(row?.versionRefusedAt ?? null, null);
    await expectAccepted(app.baseUrl, legacyKey);
  } finally {
    await app.close();
  }
});
