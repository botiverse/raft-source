// The batch executor (#wg-agent-migration:#31 contract §5, §6, §9): strictly
// one move at a time, each started for the person who confirmed it, done only
// when the target reports the agent up, stop on the first failure, and resumed
// from the rows after a restart or a lease taken over. Migrations end here the
// way they end in production (their state and their receipt in one
// transaction); the target's readiness signal is called as the orchestrator
// event would call it.
import assert from "node:assert/strict";
import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "../db/index";
import { agentMigrationBatchItems, agentMigrationBatches, agentMigrations, agentOperatorEvents, agents, channels, machines, messages } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { AgentMigrationBatchItemNotClaimableError, startComputerMigrationForActor } from "../routes/agentMigrationStart";
import { disableBatchFlag, seedBatchWorld, type BatchWorld } from "../test/agentMigrationBatchFixture";
import { tokenForHuman } from "../test/integration/credentials";
import { enqueueAgentMigrationCompletedReceipt, enqueueAgentMigrationFailedReceipt } from "./agentMigrationReceiptService";
import { createAgentMigrationBatchExecutor, AGENT_MIGRATION_BATCH_RETRYABLE_START_MS, BATCH_ITEM_ACTIVE_TIMEOUT } from "./agentMigrationBatchExecutor";
import { getAgentMigrationBatchItems, type AgentMigrationBatchRow } from "./agentMigrationBatch";
import { threadReplyBatchReporter } from "./agentMigrationBatchReports";
import { MIGRATION_CANNOT_RESPOND_STAGE, MIGRATION_RESPONDING_CODE } from "./agentMigrationLanding";
import type { AgentOrchestrator } from "./agentOrchestrator";
import type { Server as SocketServer } from "socket.io";

const test = createApiTest();
const GIB = 1024 ** 3;

/** A confirmed batch of `count` agents on A moving to X (through the real confirm route). */
async function confirmedBatch(app: { baseUrl: string }, w: BatchWorld, count: number): Promise<{ batch: AgentMigrationBatchRow; agentIds: string[] }> {
  const list = [];
  for (let i = 0; i < count; i += 1) list.push(await w.agent(`run${i}`, w.A.id));
  w.state.scans.set(w.A.id, new Map(list.map((agent) => [agent.id, GIB])));
  const batch = await w.prepare(list.map((agent) => ({ agent: agent.name, from: w.A.name, to: w.X.name })));
  const response = await fetch(`${app.baseUrl}/api/agent-migration-batches/${batch.id}/confirm`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await tokenForHuman(w.owner.email)}`, "X-Server-Id": w.server.id, "Content-Type": "application/json" },
    body: JSON.stringify({ manifestSha256: batch.manifestSha256 }),
  });
  assert.equal(response.status, 202, await response.text());
  return { batch, agentIds: list.map((agent) => agent.id) };
}

function executorFor(w: BatchWorld, clock: { now: Date }, workerId = "worker-1") {
  return createAgentMigrationBatchExecutor({
    io: undefined,
    orchestrator: w.orchestrator,
    provisioner: () => w.provisioner,
    reporter: w.recorded.reporter,
    workerId,
    now: () => clock.now,
  });
}

const items = (batchId: string) => getAgentMigrationBatchItems(batchId);
const batchRow = async (batchId: string) => (await getDb().select().from(agentMigrationBatches).where(eq(agentMigrationBatches.id, batchId)))[0]!;
const migrationsOf = (agentId: string) => getDb().select().from(agentMigrations).where(eq(agentMigrations.agentId, agentId));

/** Ends a migration as production does: the state and its receipt in one transaction. */
async function endMigration(migrationId: string, end: "completed" | { failed: string; message: string }, at = new Date()) {
  await getDb().transaction(async (tx) => {
    const [row] = await tx.update(agentMigrations)
      .set(end === "completed"
        ? { state: "completed", completedAt: at, updatedAt: at }
        : { state: "failed", transportErrorCode: end.failed, transportErrorMessage: end.message, failureReason: end.failed, updatedAt: at })
      .where(eq(agentMigrations.id, migrationId)).returning();
    if (end === "completed") await enqueueAgentMigrationCompletedReceipt(tx, row!, at);
    else await enqueueAgentMigrationFailedReceipt(tx, row!, at);
  });
}

test("runs one move at a time for the confirmer, done when the target reports the agent up; a failure stops the batch and skips the rest", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const { batch, agentIds } = await confirmedBatch(app, w, 3);
  const clock = { now: new Date() };
  const executor = executorFor(w, clock);

  await executor.tick();
  let rows = await items(batch.id);
  assert.deepEqual(rows.map((item) => item.state), ["running", "pending", "pending"]);
  const [first] = await migrationsOf(agentIds[0]!);
  assert.equal(rows[0]!.migrationId, first!.id);
  // §9.1 audit: the confirmer started it, the preparer asked for it, the batch named on the row and the event.
  assert.equal(first!.initiatedByUserId, w.owner.id);
  assert.equal(first!.triggeredByAgentId, w.ops.id);
  assert.equal(first!.batchId, batch.id);
  assert.equal(first!.targetMachineId, w.X.id);
  const [event] = await getDb().select().from(agentOperatorEvents).where(and(eq(agentOperatorEvents.agentId, agentIds[0]!), eq(agentOperatorEvents.kind, "migration_started")));
  assert.equal(event?.actorUserId, w.owner.id);
  assert.deepEqual({ batchId: (event?.details as any)?.batchId, preparedByAgentId: (event?.details as any)?.preparedByAgentId }, { batchId: batch.id, preparedByAgentId: w.ops.id });

  // Strictly serial: while the first runs, and once it completed but the agent is not up yet, nothing else starts.
  await executor.tick();
  await endMigration(first!.id, "completed");
  await executor.tick();
  assert.equal((await migrationsOf(agentIds[1]!)).length, 0);
  assert.equal((await items(batch.id))[0]!.state, "running");

  // The agent's runtime is up on another Computer: not this move's signal.
  await executor.onAgentRuntimeReady(agentIds[0]!, w.Y.id);
  assert.equal((await items(batch.id))[0]!.state, "running");
  await executor.onAgentRuntimeReady(agentIds[0]!, w.X.id);
  await executor.tick();
  rows = await items(batch.id);
  assert.deepEqual(rows.map((item) => item.state), ["succeeded", "running", "pending"]);

  // §9.4: the second fails; the first stays where it went, the third never starts.
  const [second] = await migrationsOf(agentIds[1]!);
  await endMigration(second!.id, { failed: "MIGRATION_TRANSPORT_LOST", message: "connection reset" });
  await executor.tick();
  rows = await items(batch.id);
  assert.deepEqual(rows.map((item) => item.state), ["succeeded", "failed", "skipped"]);
  assert.equal(rows[1]!.failureCode, "MIGRATION_TRANSPORT_LOST");
  assert.equal(rows[1]!.migrationId, second!.id);
  assert.equal((await migrationsOf(agentIds[2]!)).length, 0);
  const ended = await batchRow(batch.id);
  assert.equal(ended.state, "stopped_on_failure");
  assert.equal(ended.leaseId, null);
  assert.ok(ended.finishedAt);

  // §6: one line per move that ran, then one summary (each once).
  const reported = w.recorded.events.filter((e) => e.batchId === batch.id);
  assert.deepEqual(reported.map((e) => e.kind === "item" ? `${e.kind}:${e.idx}:${e.state}` : e.kind), ["item:0:succeeded", "item:1:failed", "finished"]);
  const finished = reported.at(-1) as Extract<typeof reported[number], { kind: "finished" }>;
  assert.equal(finished.state, "stopped_on_failure");
  assert.deepEqual(finished.items.map((item) => item.state), ["succeeded", "failed", "skipped"]);

  await executor.tick();
  assert.equal(w.recorded.events.filter((e) => e.batchId === batch.id).length, 3, "an ended batch reports nothing more");
});

test("a completed move whose agent the target never reports up fails after the wait (BATCH_ITEM_ACTIVE_TIMEOUT) and stops the batch", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const { batch, agentIds } = await confirmedBatch(app, w, 2);
  const clock = { now: new Date() };
  const executor = executorFor(w, clock);
  await executor.tick();
  const [first] = await migrationsOf(agentIds[0]!);
  await endMigration(first!.id, "completed", clock.now);
  clock.now = new Date(clock.now.getTime() + 9 * 60_000);
  await executor.tick();
  assert.equal((await items(batch.id))[0]!.state, "running");
  clock.now = new Date(clock.now.getTime() + 2 * 60_000);
  await executor.tick();
  const rows = await items(batch.id);
  assert.deepEqual(rows.map((item) => item.state), ["failed", "skipped"]);
  assert.equal(rows[0]!.failureCode, BATCH_ITEM_ACTIVE_TIMEOUT);
  assert.equal((await batchRow(batch.id)).state, "stopped_on_failure");
  // A late signal changes nothing.
  await executor.onAgentRuntimeReady(agentIds[0]!, w.X.id);
  assert.equal((await items(batch.id))[0]!.state, "failed");
});

test("the readiness signal lost (its replica restarted): at the wait's end the move's landing mark shows a first turn on the target, so the move succeeded and the next starts", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const { batch, agentIds } = await confirmedBatch(app, w, 2);
  const clock = { now: new Date() };
  const executor = executorFor(w, clock);
  await executor.tick();
  const [first] = await migrationsOf(agentIds[0]!);
  await endMigration(first!.id, "completed", clock.now);
  // On the target and its first turn there seen by the landing watch (on whichever replica held it); no ready signal here.
  await getDb().update(agents).set({ machineId: w.X.id, status: "active" }).where(eq(agents.id, agentIds[0]!));
  await getDb().update(agentMigrations).set({ autoStartFailureStage: MIGRATION_CANNOT_RESPOND_STAGE, autoStartFailureCode: MIGRATION_RESPONDING_CODE }).where(eq(agentMigrations.id, first!.id));
  clock.now = new Date(clock.now.getTime() + 9 * 60_000);
  await executor.tick();
  assert.equal((await items(batch.id))[0]!.state, "running", "still waiting for the signal within the wait");
  clock.now = new Date(clock.now.getTime() + 2 * 60_000);
  // The Computers kept beating meanwhile (the next move's start checks they are online at the clock's now).
  await getDb().update(machines).set({ lastHeartbeat: clock.now }).where(inArray(machines.id, [w.A.id, w.X.id]));
  await executor.tick();
  const rows = await items(batch.id);
  assert.deepEqual(rows.map((item) => item.state), ["succeeded", "running"], JSON.stringify(rows.map((item) => [item.failureCode, item.failureMessage])));
  assert.equal(rows[0]!.failureCode, null);
  assert.equal((await batchRow(batch.id)).state, "running");
  assert.equal((await migrationsOf(agentIds[1]!)).length, 1, "the next move started");
  assert.deepEqual(w.recorded.events.filter((e) => e.batchId === batch.id).map((e) => e.kind === "item" ? `${e.kind}:${e.idx}:${e.state}` : e.kind), ["item:0:succeeded"]);
});

test("the wait's fallback is the landing mark only: active on the target (a stale active left from the source), active elsewhere, or can't respond there all time out; a first turn there counts even asleep, but not off the target", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const clock = { now: new Date() };
  const executor = executorFor(w, clock);
  const completedMove = async (agentRow: { machineId: string; status: "active" | "inactive" }, landing?: string) => {
    const { batch, agentIds } = await confirmedBatch(app, w, 1);
    await executor.tick();
    const [migration] = await migrationsOf(agentIds[0]!);
    await endMigration(migration!.id, "completed", clock.now);
    if (landing) await getDb().update(agentMigrations).set({ autoStartFailureStage: MIGRATION_CANNOT_RESPOND_STAGE, autoStartFailureCode: landing }).where(eq(agentMigrations.id, migration!.id));
    await getDb().update(agents).set(agentRow).where(eq(agents.id, agentIds[0]!));
    return batch;
  };
  const elsewhere = await completedMove({ machineId: w.A.id, status: "active" });
  const cannotRespond = await completedMove({ machineId: w.X.id, status: "active" }, "cannot_respond:needs_login");
  const respondedAsleep = await completedMove({ machineId: w.X.id, status: "inactive" }, MIGRATION_RESPONDING_CODE);
  const inactive = await completedMove({ machineId: w.X.id, status: "inactive" });
  // Tenny 7663e9c2: the flip does not reset the status, so an `active` with no landing mark proves nothing.
  const staleActive = await completedMove({ machineId: w.X.id, status: "active" });
  const respondedElsewhere = await completedMove({ machineId: w.A.id, status: "active" }, MIGRATION_RESPONDING_CODE);
  clock.now = new Date(clock.now.getTime() + 11 * 60_000);
  await executor.tick();
  for (const batch of [elsewhere, cannotRespond, inactive, staleActive, respondedElsewhere]) {
    const [item] = await items(batch.id);
    assert.deepEqual([item!.state, item!.failureCode], ["failed", BATCH_ITEM_ACTIVE_TIMEOUT]);
    assert.equal((await batchRow(batch.id)).state, "stopped_on_failure");
  }
  assert.equal((await items(respondedAsleep.id))[0]!.state, "succeeded");
  assert.equal((await batchRow(respondedAsleep.id)).state, "completed");
});

test("§9.7 restart and lease takeover: ended moves never run again, the running move goes back to its own migration", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const { batch, agentIds } = await confirmedBatch(app, w, 2);
  const clock = { now: new Date() };
  const before = executorFor(w, clock, "replica-a");
  await before.tick();
  const [started] = await migrationsOf(agentIds[0]!);
  assert.ok(started);

  // "replica-a" is gone (a restart): its lease holds the batch until it lapses.
  const after = executorFor(w, clock, "replica-b");
  await after.tick();
  assert.equal((await batchRow(batch.id)).leaseId, "replica-a");
  clock.now = new Date(clock.now.getTime() + 61_000);
  await after.tick();
  assert.equal((await batchRow(batch.id)).leaseId, "replica-b");
  assert.equal((await migrationsOf(agentIds[0]!)).length, 1, "the running move is not started again");
  assert.equal((await items(batch.id))[0]!.migrationId, started.id);

  // A crash between the start's commit and anything reading it: the item lost track of its migration.
  await getDb().update(agentMigrationBatchItems).set({ migrationId: null }).where(and(eq(agentMigrationBatchItems.batchId, batch.id), eq(agentMigrationBatchItems.idx, 0)));
  await after.tick();
  assert.equal((await items(batch.id))[0]!.migrationId, started.id, "found again by its batch_id");
  assert.equal((await migrationsOf(agentIds[0]!)).length, 1);

  await endMigration(started.id, "completed", clock.now);
  await after.onAgentRuntimeReady(agentIds[0]!, w.X.id);
  await after.tick();
  assert.deepEqual((await items(batch.id)).map((item) => item.state), ["succeeded", "running"]);
  // Another restart: the succeeded move is not run again, the second goes on.
  clock.now = new Date(clock.now.getTime() + 61_000);
  await executorFor(w, clock, "replica-c").tick();
  assert.equal((await migrationsOf(agentIds[0]!)).length, 1);
  assert.equal((await migrationsOf(agentIds[1]!)).length, 1);
});

/** Moves the clock on, the Computers beating meanwhile (a start checks they are online at the clock's now). */
async function advance(w: BatchWorld, clock: { now: Date }, ms: number) {
  clock.now = new Date(clock.now.getTime() + ms);
  await getDb().update(machines).set({ lastHeartbeat: clock.now }).where(inArray(machines.id, [w.A.id, w.X.id]));
}

test("B1: back-to-back moves to one target while it re-detects its runtimes (TARGET_RUNTIME_DETECTION_PENDING, retryable) wait and go on; the batch does not stop", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const { batch, agentIds } = await confirmedBatch(app, w, 2);
  const clock = { now: new Date() };
  const executor = executorFor(w, clock);

  // The target is detecting when the first move starts: refused three times, every check re-run each time.
  w.state.detection.set(w.X.id, { status: "pending" });
  await executor.tick();
  // A pass before the backoff's time (a poll, a kick) does not try again.
  const reads = w.state.detectionReads;
  await executor.tick();
  assert.equal(w.state.detectionReads, reads, "no attempt inside the backoff");
  await advance(w, clock, 5_000);
  for (let i = 0; i < 2; i += 1) {
    await executor.tick();
    await advance(w, clock, 5_000);
  }
  let rows = await items(batch.id);
  assert.deepEqual(rows.map((item) => [item.state, item.migrationId, item.failureCode]), [["running", null, null], ["pending", null, null]]);
  assert.equal((await batchRow(batch.id)).state, "running");
  assert.equal((await migrationsOf(agentIds[0]!)).length, 0);
  w.state.detection.delete(w.X.id);
  await executor.tick();
  const [first] = await migrationsOf(agentIds[0]!);
  assert.ok(first, "started once the target finished detecting");
  await endMigration(first.id, "completed", clock.now);
  await executor.onAgentRuntimeReady(agentIds[0]!, w.X.id);

  // The first move's lease cleared: the target re-detects right when the second move starts (the E2E failure).
  w.state.detection.set(w.X.id, { status: "pending" });
  await executor.tick();
  rows = await items(batch.id);
  assert.deepEqual(rows.map((item) => item.state), ["succeeded", "running"]);
  assert.equal(rows[1]!.migrationId, null);
  await advance(w, clock, 2_000);
  w.state.detection.delete(w.X.id);
  await executor.tick();
  const [second] = await migrationsOf(agentIds[1]!);
  assert.ok(second);
  await endMigration(second.id, "completed", clock.now);
  await executor.onAgentRuntimeReady(agentIds[1]!, w.X.id);
  await executor.tick();
  assert.deepEqual((await items(batch.id)).map((item) => item.state), ["succeeded", "succeeded"]);
  assert.equal((await batchRow(batch.id)).state, "completed");
});

test("B1: a target that keeps refusing as retryable fails the move with the refusal's own code after the bound, counted from the row (a replica taking over keeps the clock)", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const { batch, agentIds } = await confirmedBatch(app, w, 2);
  const clock = { now: new Date() };
  w.state.detection.set(w.X.id, { status: "pending" });
  await executorFor(w, clock, "replica-a").tick();
  await advance(w, clock, AGENT_MIGRATION_BATCH_RETRYABLE_START_MS - 5_000);
  await executorFor(w, clock, "replica-a").tick();
  assert.deepEqual((await items(batch.id)).map((item) => item.state), ["running", "pending"], "within the bound it still waits");

  // replica-a is gone; its lease lapses and replica-b, with no memory of the retries, takes over past the bound.
  await advance(w, clock, 61_000);
  await executorFor(w, clock, "replica-b").tick();
  const rows = await items(batch.id);
  assert.deepEqual(rows.map((item) => item.state), ["failed", "skipped"]);
  assert.equal(rows[0]!.failureCode, "TARGET_RUNTIME_DETECTION_PENDING");
  assert.match(rows[0]!.failureMessage ?? "", /still detecting its runtimes/);
  assert.equal((await batchRow(batch.id)).state, "stopped_on_failure");
  assert.equal((await migrationsOf(agentIds[0]!)).length, 0);
});

test("B1: a stop while a move waits out a retryable refusal takes effect at once: that move is skipped, never started, and the batch is cancelled", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const { batch, agentIds } = await confirmedBatch(app, w, 2);
  const clock = { now: new Date() };
  const executor = executorFor(w, clock);
  w.state.detection.set(w.X.id, { status: "pending" });
  await executor.tick();
  assert.deepEqual((await items(batch.id)).map((item) => item.state), ["running", "pending"]);
  const stopped = await fetch(`${app.baseUrl}/api/agent-migration-batches/${batch.id}/stop`, {
    method: "POST", headers: { Authorization: `Bearer ${w.ownerToken}`, "X-Server-Id": w.server.id },
  });
  assert.equal(stopped.status, 202);
  // The target is ready now. A start of the item from another replica (its lease lapsed mid-wait) claims nothing in a stopped batch.
  w.state.detection.delete(w.X.id);
  const [running] = await items(batch.id);
  await assert.rejects(startComputerMigrationForActor({
    serverId: w.server.id,
    initiatedByUserId: w.owner.id,
    actorFence: { serverId: w.server.id, userId: w.owner.id, capability: "migrateAgents" },
    batchItem: { batchId: batch.id, idx: 0, triggeredByAgentId: w.ops.id },
    agentId: running!.agentId,
    targetComputer: running!.targetMachineId,
    orchestrator: w.orchestrator,
    io: undefined,
    provisioner: w.provisioner,
    now: clock.now,
  }), AgentMigrationBatchItemNotClaimableError);
  assert.equal((await migrationsOf(agentIds[0]!)).length, 0, "the refused claim rolled the start back");
  // And the executor's next pass skips the stopped move.
  await executor.tick();
  assert.deepEqual((await items(batch.id)).map((item) => item.state), ["skipped", "skipped"]);
  assert.equal((await batchRow(batch.id)).state, "cancelled");
  assert.equal((await migrationsOf(agentIds[0]!)).length, 0);
  assert.equal((await migrationsOf(agentIds[1]!)).length, 0);
});

test("stop: nothing more starts, the running move goes on to its end, then the batch is cancelled", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const { batch, agentIds } = await confirmedBatch(app, w, 3);
  const clock = { now: new Date() };
  const executor = executorFor(w, clock);
  await executor.tick();
  const stop = (token: string) => fetch(`${app.baseUrl}/api/agent-migration-batches/${batch.id}/stop`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "X-Server-Id": w.server.id },
  });
  assert.equal((await stop(w.memberToken)).status, 403, "a member who may not move these agents");
  assert.equal((await stop(w.ownerToken)).status, 202);
  assert.deepEqual((await items(batch.id)).map((item) => item.state), ["running", "skipped", "skipped"]);
  assert.equal((await batchRow(batch.id)).state, "running");
  const [first] = await migrationsOf(agentIds[0]!);
  await endMigration(first!.id, "completed", clock.now);
  await executor.onAgentRuntimeReady(agentIds[0]!, w.X.id);
  await executor.tick();
  assert.equal((await batchRow(batch.id)).state, "cancelled");
  assert.equal((await migrationsOf(agentIds[1]!)).length, 0);
  const finished = w.recorded.events.find((e) => e.kind === "finished" && e.batchId === batch.id);
  assert.equal(finished?.kind === "finished" ? finished.state : null, "cancelled");
});

test("expiry: a card nobody confirmed ends as expired once, its agents freed, the preparer told; with the flag off nothing runs", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const agent = await w.agent("late", w.A.id);
  const late = await w.prepare([{ agent: agent.name, from: w.A.name, to: w.X.name }], { expiresInMinutes: 10, now: new Date(Date.now() - 11 * 60_000) });
  const clock = { now: new Date() };
  const executor = executorFor(w, clock);
  await executor.tick();
  await executor.tick();
  assert.equal((await batchRow(late.id)).state, "expired");
  assert.deepEqual((await items(late.id)).map((item) => item.state), ["skipped"]);
  assert.deepEqual(w.recorded.events.filter((e) => e.batchId === late.id).map((e) => e.kind), ["expired"]);

  const { batch, agentIds } = await confirmedBatch(app, w, 1);
  await disableBatchFlag();
  await executor.tick();
  assert.equal((await batchRow(batch.id)).state, "running");
  assert.equal((await migrationsOf(agentIds[0]!)).length, 0, "a running batch waits while the flag is off");
});

test("reports reply in the card's thread: move lines mention nobody, the summary and the expiry @mention the preparer, with the rest to prepare again", async ({ app }) => {
  const w = await seedBatchWorld(app);
  const { batch } = await confirmedBatch(app, w, 2);
  const reporter = threadReplyBatchReporter({
    io: app.app.get("io") as SocketServer,
    orchestrator: app.app.get("agentOrchestrator") as AgentOrchestrator,
  });
  await getDb().update(agentMigrationBatchItems).set({ state: "failed", failureCode: "MIGRATION_TRANSPORT_LOST", failureMessage: "connection reset" })
    .where(and(eq(agentMigrationBatchItems.batchId, batch.id), eq(agentMigrationBatchItems.idx, 0)));
  await getDb().update(agentMigrationBatchItems).set({ state: "skipped" })
    .where(and(eq(agentMigrationBatchItems.batchId, batch.id), eq(agentMigrationBatchItems.idx, 1)));
  const rows = await items(batch.id);
  const ended = { ...batch, state: "stopped_on_failure" as const, confirmedByUserId: w.owner.id };
  await reporter.itemFinished(ended, rows[0]!);
  await reporter.batchFinished(ended, rows);

  const [thread] = await getDb().select().from(channels).where(eq(channels.parentMessageId, batch.cardMessageId));
  assert.ok(thread, "the card's own thread");
  const posted = await getDb().select().from(messages).where(eq(messages.channelId, thread.id)).orderBy(messages.seq);
  const contents = posted.map((message) => message.content);
  assert.equal(contents.length, 2);
  assert.match(contents[0]!, /^1\/2 @run0-\S+ {2}hz-a-\S+ → hz-x-\S+ {2}✗ failed · MIGRATION_TRANSPORT_LOST: connection reset$/);
  assert.doesNotMatch(contents[0]!, new RegExp(`@${w.ops.name}`));
  assert.ok(contents[1]!.startsWith(`@${w.ops.name} Batch migration stopped on a failure: 0 succeeded, 1 failed, 1 skipped.`), contents[1]);
  const json = JSON.parse(contents[1]!.split("```json\n")[1]!.split("\n```")[0]!);
  assert.equal(json.type, "agent:migrate_batch");
  assert.deepEqual(json.items.map((item: { agent: string }) => item.agent.replace(/-[^-]+$/, "")), ["@run0", "@run1"]);
  assert.equal(json.items.length, 2);
  assert.equal(json.items[0].from, w.A.name);
  assert.equal(json.items[0].to, w.X.name);

  await reporter.batchExpired({ ...batch, state: "expired" });
  const after = await getDb().select().from(messages).where(eq(messages.channelId, thread.id)).orderBy(messages.seq);
  assert.ok(after.at(-1)!.content.startsWith(`@${w.ops.name} This batch migration card expired`));
});
