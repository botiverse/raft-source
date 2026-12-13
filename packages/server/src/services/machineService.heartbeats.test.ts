import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { dbTest as test } from "../test/integration/dbTest";
import { machines, servers, users } from "../db/schema";
import { updateHeartbeats } from "./machineService";

test("updateHeartbeats writes last_heartbeat for a batch in one call and returns the ids written", async ({ db }) => {
  const [user] = await db.insert(users).values({
    email: "machine-heartbeats@example.com",
    name: "machine-heartbeats",
    passwordHash: "test",
  }).returning();
  const [server] = await db.insert(servers).values({
    name: "machine-heartbeats",
    slug: "machine-heartbeats",
    ownerId: user!.id,
  }).returning();
  const rows = await db.insert(machines).values(["a", "b", "c"].map((name) => ({
    serverId: server!.id,
    userId: user!.id,
    name: `heartbeat-${name}`,
    apiKeyHash: "test",
  }))).returning();
  const [a, b, untouched] = rows;
  const gone = randomUUID();

  assert.deepEqual(await updateHeartbeats([]), []);
  const written = await updateHeartbeats([a!.id, b!.id, gone]);
  assert.deepEqual([...written].sort(), [a!.id, b!.id].sort(), "a deleted machine's id is not reported as written");

  const after = await db.select({ id: machines.id, lastHeartbeat: machines.lastHeartbeat })
    .from(machines).where(inArray(machines.id, rows.map((row) => row.id)));
  const byId = new Map(after.map((row) => [row.id, row.lastHeartbeat]));
  assert.ok(byId.get(a!.id) instanceof Date);
  assert.ok(byId.get(b!.id) instanceof Date);
  assert.equal(byId.get(untouched!.id), null);
});
