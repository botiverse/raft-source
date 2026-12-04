import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { inArray } from "drizzle-orm";
import { getDb } from "../db/index";
import { computerOutageOccurrences, computers, machines } from "../db/schema";
import { dbTest } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import { setDefaultTraceTracer } from "../tracing/semanticTrace";
import { pruneClosedComputerOutageOccurrences } from "./computerOutageRetention";

const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date("2026-11-20T09:00:00Z");

type Fixture = { serverId: string; userId: string };
type State = "pending" | "notified" | "recovered" | "suppressed";

async function fixture(seed: ReturnType<typeof createSeed>): Promise<Fixture> {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  return { serverId: server.id, userId: owner.id };
}

/** A machine with its Computer: one open occurrence per machine at most. */
async function computer(f: Fixture) {
  const [machine] = await getDb().insert(machines).values({
    serverId: f.serverId, userId: f.userId, name: `outage-${randomUUID().slice(0, 8)}`, apiKeyHash: "machine-hash",
  }).returning({ id: machines.id });
  const [row] = await getDb().insert(computers).values({
    serverId: f.serverId,
    name: `outage-${randomUUID().slice(0, 8)}`,
    apiKeyHash: "computer-hash",
    apiKeyPrefix: `sk_computer_${randomUUID().slice(0, 8)}`,
    attachedByUserId: f.userId,
    machineId: machine!.id,
  }).returning({ id: computers.id });
  return { machineId: machine!.id, computerId: row!.id };
}

/** `notifyDaysAgo`: how long ago its `notify_after` was. */
async function occurrence(f: Fixture, on: { machineId: string; computerId: string }, state: State, notifyDaysAgo: number) {
  const notifyAfter = new Date(now.getTime() - notifyDaysAgo * DAY_MS);
  const [row] = await getDb().insert(computerOutageOccurrences).values({
    serverId: f.serverId,
    computerId: on.computerId,
    machineId: on.machineId,
    connectionEpochId: randomUUID(),
    state,
    firstOfflineAt: new Date(notifyAfter.getTime() - 60_000),
    notifyAfter,
  }).returning({ id: computerOutageOccurrences.id });
  return row!.id;
}

async function remaining(ids: string[]): Promise<string[]> {
  const rows = await getDb().select({ id: computerOutageOccurrences.id }).from(computerOutageOccurrences)
    .where(inArray(computerOutageOccurrences.id, ids));
  return rows.map((row) => row.id).sort();
}

dbTest("retention deletes only closed occurrences past 30 days, never an open one", async ({ seed }) => {
  const f = await fixture(seed);
  const on = await computer(f);
  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
  try {
    const oldRecovered = [await occurrence(f, on, "recovered", 45), await occurrence(f, on, "recovered", 31), await occurrence(f, on, "recovered", 90)];
    const oldSuppressed = [await occurrence(f, on, "suppressed", 40), await occurrence(f, on, "suppressed", 120)];
    const recent = [await occurrence(f, on, "recovered", 29), await occurrence(f, on, "suppressed", 1)];
    // Open ones, however old (one per machine).
    const oldPending = await occurrence(f, await computer(f), "pending", 200);
    const oldNotified = await occurrence(f, await computer(f), "notified", 200);
    const kept = [...recent, oldPending, oldNotified];

    const result = await pruneClosedComputerOutageOccurrences({ now, batchSize: 2, pauseMs: 0 });

    assert.equal(result.deletedRecovered, 3);
    assert.equal(result.deletedSuppressed, 2);
    // recovered (2, full), suppressed (2, full), recovered (1, done), suppressed (0, done).
    assert.equal(result.batches, 4);
    assert.equal(result.yielded, false);
    assert.deepEqual(await remaining([...oldRecovered, ...oldSuppressed, ...kept]), [...kept].sort());
    const events = sink.getAllLogEvents().filter((event) => event.name === "computer_outage_occurrences.retention");
    assert.equal(events.length, 1);
    assert.equal(events[0]!.attrs?.deleted_recovered, 3);
    assert.equal(events[0]!.attrs?.deleted_suppressed, 2);
    assert.equal(events[0]!.attrs?.batches, 4);

    const again = await pruneClosedComputerOutageOccurrences({ now, batchSize: 2, pauseMs: 0 });
    assert.deepEqual([again.deletedRecovered, again.deletedSuppressed, again.batches], [0, 0, 2]);
  } finally {
    setDefaultTraceTracer(null);
  }
});

dbTest("retention takes turns between the states and resumes on the next tick when the time budget runs out", async ({ seed }) => {
  const f = await fixture(seed);
  const on = await computer(f);
  const recovered = [await occurrence(f, on, "recovered", 40), await occurrence(f, on, "recovered", 50), await occurrence(f, on, "recovered", 60)];
  const suppressed = [await occurrence(f, on, "suppressed", 40), await occurrence(f, on, "suppressed", 50), await occurrence(f, on, "suppressed", 60)];

  // No budget: one batch, then the tick stops.
  const first = await pruneClosedComputerOutageOccurrences({ now, batchSize: 2, pauseMs: 0, budgetMs: 0 });
  assert.deepEqual([first.deletedRecovered, first.deletedSuppressed, first.batches], [2, 0, 1]);
  // The oldest recovered ones went first.
  assert.deepEqual(await remaining(recovered), [recovered[0]!]);

  // A full budget: recovered (1, done), suppressed (2, full), suppressed (1, done).
  const second = await pruneClosedComputerOutageOccurrences({ now, batchSize: 2, pauseMs: 0 });
  assert.deepEqual([second.deletedRecovered, second.deletedSuppressed, second.batches], [1, 3, 3]);
  assert.deepEqual(await remaining([...recovered, ...suppressed]), []);
});
