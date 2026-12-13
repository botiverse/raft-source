import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { durableTasks } from "../db/schema";
import { durableTasksNeedsAttentionGauge, durableTasksOpenGauge, durableTasksTotal } from "../metrics";
import {
  DurableTaskDeferral,
  DurableTaskPermanentError,
  DurableTaskRegistry,
  claimExpiredDurableTasks,
  createDurableTask,
  durableTaskBackoffMs,
  durableTaskKind,
  enqueueDurableTask,
  finishDurableTask,
  observeDurableTasks,
  exportDurableTaskNeedsAttentionAtZero,
  pruneDurableTasks,
  runDurableTask,
  startDurableTaskRecovery,
  type DurableTaskDefinition,
} from "./durableTasks";

type EchoPayload = { value: string };

function echo(
  handle: DurableTaskDefinition<EchoPayload>["handle"] = async () => undefined,
  overrides: Partial<DurableTaskDefinition<EchoPayload>> = {},
): DurableTaskDefinition<EchoPayload> {
  return {
    kind: durableTaskKind("test.echo"),
    payloadVersion: 1,
    decode(payload, version) {
      if (version !== 1) throw new DurableTaskPermanentError("PAYLOAD_VERSION_UNSUPPORTED");
      return payload as EchoPayload;
    },
    handle,
    leaseMs: 30_000,
    maxAttempts: 3,
    ...overrides,
  };
}

async function row(id: number) {
  const [task] = await getDb().select().from(durableTasks).where(eq(durableTasks.id, id));
  return task!;
}

const t0 = new Date("2026-10-01T00:00:00.000Z");

test("a task exists iff its transaction commits, and the inline run completes it", async ({ db }) => {
  const seen: string[] = [];
  const definition = echo(async (payload) => { seen.push(payload.value); });
  const registry = new DurableTaskRegistry().register(definition);

  await assert.rejects(getDb().transaction(async (tx) => {
    await createDurableTask(tx, { definition, payload: { value: "rolled back" }, now: t0 });
    throw new Error("caller rolled back");
  }), /caller rolled back/);
  assert.equal((await getDb().select().from(durableTasks)).length, 0);

  const claim = await getDb().transaction((tx) => createDurableTask(tx, { definition, payload: { value: "a" }, now: t0 }));
  assert.equal(claim.attempt, 1);
  // Recovery leaves an inline-claimed task alone while its lease holds.
  assert.deepEqual(await claimExpiredDurableTasks({ workerId: "r", registry, now: new Date(t0.getTime() + 1_000) }), []);
  assert.equal(await runDurableTask(claim, registry, { clock: () => t0 }), "succeeded");
  assert.deepEqual(seen, ["a"]);
  assert.equal((await row(claim.task.id)).state, "succeeded");
});

test("a lost inline run is recovered after its lease expires, and the late inline writer is fenced", async ({ db }) => {
  const seen: string[] = [];
  const definition = echo(async (payload) => { seen.push(payload.value); });
  const registry = new DurableTaskRegistry().register(definition);
  const inline = await getDb().transaction((tx) => createDurableTask(tx, { definition, payload: { value: "x" }, now: t0 }));

  const expired = new Date(t0.getTime() + definition.leaseMs + 1_000);
  const [recovered] = await claimExpiredDurableTasks({ workerId: "r", registry, now: expired });
  assert.ok(recovered);
  assert.equal(recovered.attempt, 2);
  assert.deepEqual(await claimExpiredDurableTasks({ workerId: "r2", registry, now: expired }), [], "one claimer only");

  assert.equal(await finishDurableTask(inline, { ok: true }, expired), "fenced", "the slow inline run cannot overwrite");
  assert.equal(await runDurableTask(recovered, registry, { clock: () => expired }), "succeeded");
  assert.deepEqual(seen, ["x"]);
});

test("failures back off, then need attention; permanent errors skip the retries", async ({ db }) => {
  const definition = echo(async (payload) => {
    if (payload.value === "permanent") throw new DurableTaskPermanentError("NOT_RECOVERABLE");
    throw new Error("transient");
  });
  const registry = new DurableTaskRegistry().register(definition);
  let now = t0;
  let claim = await getDb().transaction((tx) => createDurableTask(tx, { definition, payload: { value: "t" }, now }));

  assert.equal(await runDurableTask(claim, registry, { clock: () => now }), "retry");
  let task = await row(claim.task.id);
  assert.equal(task.state, "open");
  assert.equal(task.claimedBy, null);
  assert.equal(task.lastError, "ERROR_Error");
  assert.equal(task.leaseUntil.getTime(), now.getTime() + durableTaskBackoffMs(1));
  assert.deepEqual(await claimExpiredDurableTasks({ workerId: "r", registry, now }), [], "not due during backoff");

  now = new Date(task.leaseUntil.getTime() + 1);
  [claim] = await claimExpiredDurableTasks({ workerId: "r", registry, now });
  assert.equal(claim!.attempt, 2);
  assert.equal(await runDurableTask(claim!, registry, { clock: () => now }), "retry");
  now = new Date((await row(claim!.task.id)).leaseUntil.getTime() + 1);
  [claim] = await claimExpiredDurableTasks({ workerId: "r", registry, now });
  assert.equal(claim!.attempt, 3);
  assert.equal(await runDurableTask(claim!, registry, { clock: () => now }), "needs_attention");
  task = await row(claim!.task.id);
  assert.equal(task.state, "needs_attention");
  assert.deepEqual(await claimExpiredDurableTasks({ workerId: "r", registry, now: new Date(now.getTime() + 86_400_000) }), []);

  const permanent = await getDb().transaction((tx) => createDurableTask(tx, { definition, payload: { value: "permanent" }, now }));
  assert.equal(await runDurableTask(permanent, registry, { clock: () => now }), "needs_attention");
  assert.equal((await row(permanent.task.id)).lastError, "NOT_RECOVERABLE");
});

test("a deferral hands the task back after its delay without spending an attempt, however often it happens", async ({ db }) => {
  let busy = true;
  const definition = echo(async () => { if (busy) throw new DurableTaskDeferral(5_000, "BUSY"); }, { maxAttempts: 2 });
  const registry = new DurableTaskRegistry().register(definition);
  let now = t0;
  let claim = await getDb().transaction((tx) => createDurableTask(tx, { definition, payload: { value: "d" }, now }));
  // Many more deferrals than the attempt budget: still open, never needs_attention.
  for (let i = 0; i < 5; i += 1) {
    assert.equal(await runDurableTask(claim, registry, { clock: () => now }), "deferred");
    const task = await row(claim.task.id);
    assert.deepEqual([task.state, task.claimedBy, task.lastError], ["open", null, "BUSY"]);
    assert.equal(task.maxAttempts - task.attempts, 2, "the whole budget is still left");
    assert.equal(task.leaseUntil.getTime(), now.getTime() + 5_000);
    assert.deepEqual(await claimExpiredDurableTasks({ workerId: "r", registry, now }), [], "not due before the delay");
    now = new Date(now.getTime() + 5_001);
    [claim] = (await claimExpiredDurableTasks({ workerId: "r", registry, now })) as [typeof claim];
    assert.equal(claim.attempt, i + 2);
  }
  busy = false;
  assert.equal(await runDurableTask(claim, registry, { clock: () => now }), "succeeded");
});

test("deferrals don't count toward the backoff: a task that deferred many times and then fails waits the first failure's backoff", async ({ db }) => {
  let deferring = true;
  const definition = echo(async () => {
    if (deferring) throw new DurableTaskDeferral(0, "SLICE");
    throw new Error("transient");
  }, { maxAttempts: 3 });
  const registry = new DurableTaskRegistry().register(definition);
  let now = t0;
  let claim = await getDb().transaction((tx) => createDurableTask(tx, { definition, payload: { value: "s" }, now }));
  for (let i = 0; i < 20; i += 1) {
    assert.equal(await runDurableTask(claim, registry, { clock: () => now }), "deferred");
    // Due at once: a 0 ms deferral is claimable in the same millisecond.
    [claim] = (await claimExpiredDurableTasks({ workerId: "r", registry, now })) as [typeof claim];
    assert.ok(claim, `slice ${i} claimed at once`);
  }
  assert.equal(claim.attempt, 21);
  deferring = false;
  assert.equal(await runDurableTask(claim, registry, { clock: () => now }), "retry");
  let task = await row(claim.task.id);
  assert.equal(task.leaseUntil.getTime(), now.getTime() + durableTaskBackoffMs(1), "the first failure's backoff, not exp(min(21, 10)) s");
  now = new Date(task.leaseUntil.getTime() + 1);
  [claim] = (await claimExpiredDurableTasks({ workerId: "r", registry, now })) as [typeof claim];
  assert.equal(await runDurableTask(claim, registry, { clock: () => now }), "retry");
  task = await row(claim.task.id);
  assert.equal(task.leaseUntil.getTime(), now.getTime() + durableTaskBackoffMs(2), "the second failure's");
});

test("an enqueued task is due at once, unclaimed, and its first claim keeps the whole budget", async ({ db }) => {
  const seen: string[] = [];
  const definition = echo(async (payload) => { seen.push(payload.value); });
  const registry = new DurableTaskRegistry().register(definition);
  const task = await getDb().transaction((tx) => enqueueDurableTask(tx, { definition, payload: { value: "q" }, now: t0 }));
  assert.deepEqual([task.state, task.claimedBy, task.leaseUntil.getTime()], ["open", null, t0.getTime()]);
  const [claim] = await claimExpiredDurableTasks({ workerId: "r", registry, now: t0 });
  assert.ok(claim);
  assert.equal(claim.task.maxAttempts - claim.attempt, definition.maxAttempts - 1);
  assert.equal(await runDurableTask(claim, registry, { clock: () => t0 }), "succeeded");
  assert.deepEqual(seen, ["q"]);
});

test("an enqueued task with a due time is not claimable before it", async ({ db }) => {
  const definition = echo(async () => undefined);
  const registry = new DurableTaskRegistry().register(definition);
  const dueAt = new Date(t0.getTime() + 60_000);
  const task = await getDb().transaction((tx) => enqueueDurableTask(tx, { definition, payload: { value: "later" }, now: t0, dueAt }));
  assert.equal(task.leaseUntil.getTime(), dueAt.getTime());
  assert.deepEqual(await claimExpiredDurableTasks({ workerId: "r", registry, now: new Date(dueAt.getTime() - 1) }), []);
  const [claim] = await claimExpiredDurableTasks({ workerId: "r", registry, now: dueAt });
  assert.equal(claim?.task.id, task.id);
  // A due time in the past is clamped to now.
  const past = await getDb().transaction((tx) => enqueueDurableTask(tx, { definition, payload: { value: "past" }, now: t0, dueAt: new Date(0) }));
  assert.equal(past.leaseUntil.getTime(), t0.getTime());
});

test("an attempt that crashed on its last try is moved to needs_attention, not retried", async ({ db }) => {
  const definition = echo(async () => undefined, { maxAttempts: 1 });
  const registry = new DurableTaskRegistry().register(definition);
  const claim = await getDb().transaction((tx) => createDurableTask(tx, { definition, payload: { value: "x" }, now: t0 }));
  const expired = new Date(t0.getTime() + definition.leaseMs + 1_000);
  assert.deepEqual(await claimExpiredDurableTasks({ workerId: "r", registry, now: expired }), []);
  const task = await row(claim.task.id);
  assert.equal(task.state, "needs_attention");
  assert.equal(task.lastError, "LEASE_EXPIRED");
});

/** A metric's value for these labels; 0 when the series doesn't exist. */
async function metricValue(metric: { get(): Promise<{ values: Array<{ labels: Record<string, unknown>; value: number }> }> }, labels: Record<string, string>) {
  const { values } = await metric.get();
  return values.find((entry) => Object.entries(labels).every(([key, value]) => entry.labels[key] === value))?.value ?? 0;
}

test("a task the recovery claim moves to needs_attention is counted, and observe reports it per kind until handled", async ({ db }) => {
  const stuck = echo(async () => undefined, { kind: durableTaskKind("test.stuck"), maxAttempts: 1 });
  const open = echo(async () => undefined, { kind: durableTaskKind("test.open") });
  const counted = await metricValue(durableTasksTotal, { kind: "test.stuck", outcome: "needs_attention" });
  const claim = await getDb().transaction((tx) => createDurableTask(tx, { definition: stuck, payload: { value: "x" }, now: t0 }));
  await getDb().transaction((tx) => createDurableTask(tx, { definition: open, payload: { value: "y" }, now: t0 }));
  // Its run never recorded a finish; once the lease runs out the budget is spent.
  const expired = new Date(t0.getTime() + stuck.leaseMs + 1_000);
  await claimExpiredDurableTasks({ workerId: "r", registry: new DurableTaskRegistry().register(stuck), now: expired });
  assert.equal((await row(claim.task.id)).state, "needs_attention");
  assert.equal(await metricValue(durableTasksTotal, { kind: "test.stuck", outcome: "needs_attention" }), counted + 1);

  await observeDurableTasks(expired);
  assert.equal(await metricValue(durableTasksNeedsAttentionGauge, { kind: "test.stuck" }), 1);
  assert.equal(await metricValue(durableTasksNeedsAttentionGauge, { kind: "test.open" }), 0, "no series for a kind with none");
  assert.equal(await metricValue(durableTasksOpenGauge, { kind: "test.open", lease: "overdue" }), 1);
  assert.ok(!(await durableTasksOpenGauge.get()).values.some((entry) => entry.labels.kind === "test.stuck"), "no open series for a kind with only needs_attention rows");

  // Handled (here: deleted): the series goes at the next observe.
  await getDb().delete(durableTasks).where(eq(durableTasks.id, claim.task.id));
  await observeDurableTasks(expired);
  assert.ok(!(await durableTasksNeedsAttentionGauge.get()).values.some((entry) => entry.labels.kind === "test.stuck"));
});

test("a kind with a needs_attention alert is exported at 0 when it has none, and at its count when it has some", async ({ db }) => {
  const alerted = echo(async () => undefined, { kind: durableTaskKind("test.alerted"), maxAttempts: 1 });
  exportDurableTaskNeedsAttentionAtZero("test.alerted");
  await observeDurableTasks(t0);
  const zero = (await durableTasksNeedsAttentionGauge.get()).values.find((entry) => entry.labels.kind === "test.alerted");
  assert.equal(zero?.value, 0, "the series exists at 0, so a missing series means the exporter stopped");

  const claim = await getDb().transaction((tx) => createDurableTask(tx, { definition: alerted, payload: { value: "x" }, now: t0 }));
  const expired = new Date(t0.getTime() + alerted.leaseMs + 1_000);
  await claimExpiredDurableTasks({ workerId: "r", registry: new DurableTaskRegistry().register(alerted), now: expired });
  assert.equal((await row(claim.task.id)).state, "needs_attention");
  await observeDurableTasks(expired);
  assert.equal(await metricValue(durableTasksNeedsAttentionGauge, { kind: "test.alerted" }), 1);
});

test("tasks of kinds this replica does not know are left for one that does", async ({ db }) => {
  const known = echo();
  const unknown = echo(async () => undefined, { kind: durableTaskKind("test.other") });
  await getDb().transaction((tx) => createDurableTask(tx, { definition: unknown, payload: { value: "x" }, now: t0 }));
  const registry = new DurableTaskRegistry().register(known);
  const expired = new Date(t0.getTime() + 60_000);
  assert.deepEqual(await claimExpiredDurableTasks({ workerId: "r", registry, now: expired }), []);
});

test("succeeded tasks are pruned after retention; tasks needing attention are kept", async ({ db }) => {
  const definition = echo(async (payload) => {
    if (payload.value === "bad") throw new DurableTaskPermanentError("BAD");
  });
  const registry = new DurableTaskRegistry().register(definition);
  for (const value of ["good", "bad"]) {
    const claim = await getDb().transaction((tx) => createDurableTask(tx, { definition, payload: { value }, now: t0 }));
    await runDurableTask(claim, registry, { clock: () => t0 });
  }
  assert.equal(await pruneDurableTasks(new Date(t0.getTime() + 8 * 86_400_000)), 1);
  const remaining = await getDb().select().from(durableTasks);
  assert.deepEqual(remaining.map((task) => task.state), ["needs_attention"]);
});

test("a task that keeps deferring by 0 doesn't starve maintenance: prune runs on its interval inside the busy loop", async ({ db }) => {
  // An old succeeded task, due for pruning.
  const done = echo();
  const doneRegistry = new DurableTaskRegistry().register(done);
  const old = await getDb().transaction((tx) => createDurableTask(tx, { definition: done, payload: { value: "old" }, now: t0 }));
  await runDurableTask(old, doneRegistry, { clock: () => t0 });
  // A task that is always due again at once (a conversion slice): the loop never runs out of claims.
  let runs = 0;
  // It yields a timer turn as real I/O would (the in-process test database answers in microtasks only).
  const busy = echo(async () => {
    runs += 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
    throw new DurableTaskDeferral(0, "SLICE");
  }, { kind: durableTaskKind("test.busy") });
  await getDb().transaction((tx) => enqueueDurableTask(tx, { definition: busy, payload: { value: "busy" } }));
  const lane = startDurableTaskRecovery({
    registry: new DurableTaskRegistry().register(busy), enabled: true, intervalMs: 60_000, maintenanceIntervalMs: 20,
  });
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (await getDb().select().from(durableTasks).where(eq(durableTasks.id, old.task.id))).length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(await getDb().select().from(durableTasks).where(eq(durableTasks.id, old.task.id)), [], "pruned while the loop was busy");
    const before = runs;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(runs > before, "the busy task was still being run (the loop never left)");
  } finally {
    lane.stop();
  }
});
