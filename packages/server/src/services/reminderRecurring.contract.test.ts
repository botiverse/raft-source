import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { getDb } from "../db/index";
import { agents, reminderEvents, reminders, servers, users } from "../db/schema";
import {
  cancelReminder,
  createReminder,
  ackAuthorizedReminderFire,
  findAuthorizedReminderFire,
  fireReminder,
  listUnseenReminderFiresForAgent,
  getReminderById,
  type TimeProvider,
} from "../apps/reminder/service";
import { and, eq, sql } from "drizzle-orm";


/**
 * Unwrap a fire that must have succeeded. Fails loudly, naming the refusal
 * reason, instead of surfacing as `undefined is not an object` three lines
 * later. (task #674)
 */
function firedOk<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const reason = (result as { reason?: string }).reason ?? "unknown";
    throw new Error(`expected a fire, got refusal: ${reason}`);
  }
  return result as Extract<T, { ok: true }>;
}

const FIXED_NOW = new Date("2026-04-20T12:00:00.000Z");
const FIXED_CLOCK: TimeProvider = { now: () => FIXED_NOW };

async function seed() {
  const db = getDb();
  const [user] = await db
    .insert(users)
    .values({
      id: "11111111-1111-1111-1111-111111111111",
      email: "owner@example.com",
      name: "Owner",
      passwordHash: "hash",
      emailVerified: true,
    })
    .returning();
  const [server] = await db
    .insert(servers)
    .values({
      id: "22222222-2222-2222-2222-222222222222",
      name: "Acme",
      slug: "acme",
      ownerId: user.id,
    })
    .returning();
  const [agent] = await db
    .insert(agents)
    .values({
      id: "33333333-3333-3333-3333-333333333333",
      serverId: server.id,
      name: "applepi",
      status: "active",
      model: "sonnet",
      runtime: "claude",
      executionMode: "byoc",
    })
    .returning();
  return { user, server, agent };
}

test("R4: recurring fire advances fireAt instead of transitioning to fired", async ({ db }) => {

  const { server, agent, user } = await seed();

  const reminder = await createReminder(
    {
      serverId: server.id,
      ownerAgentId: agent.id,
      msgId: null,
      title: "every 15m",
      fireAt: new Date("2026-04-20T11:59:00.000Z"),
      payload: null,
      recurrence: { version: 1, rule: { kind: "interval", seconds: 900 } },
      createdBy: { type: "human", id: user.id },
    },
    { clock: FIXED_CLOCK },
  );

  const result = firedOk(await fireReminder(reminder.id, reminder.version, { clock: FIXED_CLOCK }));
  assert.ok(result);
  assert.equal(result.fired, true);
  assert.equal(result.catchup, false);
  assert.ok(result.nextFireAt);

  // Recurring: stays scheduled, fireAt advanced by the recurrence rule, version bumped,
  // firedAt stamped so the UI can show "last fired at".
  assert.equal(result.row.status, "scheduled");
  assert.equal(result.row.version, 2);
  assert.equal(result.row.firedAt?.toISOString(), FIXED_NOW.toISOString());
  assert.equal(
    result.row.fireAt.toISOString(),
    new Date("2026-04-20T12:15:00.000Z").toISOString(),
  );
});

test("R4: cancel mid-series halts recurrence cleanly", async ({ db }) => {

  const { server, agent, user } = await seed();

  const reminder = await createReminder(
    {
      serverId: server.id,
      ownerAgentId: agent.id,
      msgId: null,
      title: "every 15m",
      fireAt: new Date("2026-04-20T11:59:00.000Z"),
      payload: null,
      recurrence: { version: 1, rule: { kind: "interval", seconds: 900 } },
      createdBy: { type: "human", id: user.id },
    },
    { clock: FIXED_CLOCK },
  );

  // Fire once (stays scheduled, bumps version to 2)
  const fired = firedOk(await fireReminder(reminder.id, reminder.version, { clock: FIXED_CLOCK }));
  assert.ok(fired);
  assert.equal(fired.row.status, "scheduled");
  assert.equal(fired.row.version, 2);

  // Cancel mid-series: should win cleanly, halt future fires
  const canceled = await cancelReminder(reminder.id, {
    clock: FIXED_CLOCK,
    expectedVersion: fired.row.version,
  });
  assert.ok(canceled);
  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.version, 3);

  // A delayed Computer receipt that races with cancel (uses old version=2) no-ops
  // NOT firedOk() -- the series was cancelled, so this must be refused.
  const late = await fireReminder(reminder.id, 2, { clock: FIXED_CLOCK });
  assert.equal(late.ok, false);
  // The series was cancelled, so the refusal must name that -- not an early fire.
  assert.equal(late.ok === false && late.reason, "not_scheduled");

  const persisted = await getReminderById(reminder.id);
  assert.ok(persisted);
  assert.equal(persisted.status, "canceled");
  assert.equal(persisted.version, 3);
});

test("R4: catchup=true propagates onto FireReminderResult for recurring", async ({ db }) => {

  const { server, agent, user } = await seed();

  const reminder = await createReminder(
    {
      serverId: server.id,
      ownerAgentId: agent.id,
      msgId: null,
      title: "overdue recurring",
      fireAt: new Date("2026-04-20T10:00:00.000Z"), // 2h overdue at FIXED_NOW
      payload: null,
      recurrence: { version: 1, rule: { kind: "interval", seconds: 900 } },
      createdBy: { type: "human", id: user.id },
    },
    { clock: FIXED_CLOCK },
  );

  const result = firedOk(await fireReminder(reminder.id, reminder.version, {
    clock: FIXED_CLOCK,
    catchup: true,
  }));
  assert.ok(result);
  assert.equal(result.catchup, true);
  assert.equal(result.fired, true);
  assert.equal(result.row.status, "scheduled");
  // Next fire: computed from FIXED_NOW forward, not from the overdue fireAt
  assert.equal(
    result.row.fireAt.toISOString(),
    new Date("2026-04-20T12:15:00.000Z").toISOString(),
  );
});

test("R4: forward-compat: unknown recurrence kind skips fire + advances 5min", async ({ db }) => {

  const { server, agent, user } = await seed();

  // Seed a reminder with an unknown recurrence kind. createReminder would
  // reject this, so we round-trip through a known rule then forcibly rewrite
  // the recurrence column to simulate a newer server having stored a kind
  // this older code doesn't understand.
  const reminder = await createReminder(
    {
      serverId: server.id,
      ownerAgentId: agent.id,
      msgId: null,
      title: "from-the-future",
      fireAt: new Date("2026-04-20T11:59:00.000Z"),
      payload: null,
      recurrence: { version: 1, rule: { kind: "interval", seconds: 900 } },
      createdBy: { type: "human", id: user.id },
    },
    { clock: FIXED_CLOCK },
  );

  await getDb()
    .update(reminders)
    .set({ recurrence: { version: 999, rule: { kind: "quantum", cadence: "weekly-ish" } } as any })
    .where(eq(reminders.id, reminder.id));

  const result = firedOk(await fireReminder(reminder.id, reminder.version, { clock: FIXED_CLOCK }));
  assert.ok(result);
  // Skip-unknown: fired=false (no wake delivery), but row still updates
  assert.equal(result.fired, false);
  assert.equal(result.row.status, "scheduled");
  assert.equal(result.row.version, 2);
  // fireAt advances by 5min to avoid an immediate reconnect catch-up loop
  assert.equal(
    result.row.fireAt.toISOString(),
    new Date("2026-04-20T12:05:00.000Z").toISOString(),
  );
  // firedAt NOT stamped — it didn't actually fire
  assert.equal(result.row.firedAt, null);
  assert.deepEqual(
    await findAuthorizedReminderFire(reminder.id, server.id, agent.id, reminder.version),
    { fired: false, catchup: false },
    "a lost accepted response must replay the durable non-firing terminal",
  );
});

test("replay finds the fire of the asked revision among a recurring reminder's history, and nothing for an unfired one", async ({ db }) => {
  const { server, agent, user } = await seed();
  const reminder = await createReminder(
    {
      serverId: server.id,
      ownerAgentId: agent.id,
      msgId: null,
      title: "every 1m",
      fireAt: new Date("2026-04-20T11:57:00.000Z"),
      payload: null,
      recurrence: { version: 1, rule: { kind: "interval", seconds: 60 } },
      createdBy: { type: "human", id: user.id },
    },
    { clock: FIXED_CLOCK },
  );
  // Three fires: v1 on time, v2 as a catch-up, v3 on time.
  let version = reminder.version;
  for (const [minute, catchup] of [[57, false], [58, true], [59, false]] as const) {
    const now = new Date(`2026-04-20T11:${minute}:00.000Z`);
    const fired = firedOk(await fireReminder(reminder.id, version, { clock: { now: () => now }, catchup }));
    version = fired.row.version;
  }

  assert.deepEqual(
    await findAuthorizedReminderFire(reminder.id, server.id, agent.id, reminder.version + 1),
    { fired: true, catchup: true },
    "the middle revision's own fire, not the newest one",
  );
  assert.deepEqual(
    await findAuthorizedReminderFire(reminder.id, server.id, agent.id, reminder.version),
    { fired: true, catchup: false },
  );
  assert.equal(
    await findAuthorizedReminderFire(reminder.id, server.id, agent.id, version),
    null,
    "the current revision has not fired yet",
  );
  assert.equal(
    await findAuthorizedReminderFire(reminder.id, server.id, "44444444-4444-4444-4444-444444444444", reminder.version),
    null,
    "another owner's fire never replays",
  );
  assert.deepEqual(
    await findAuthorizedReminderFire(reminder.id, server.id, agent.id, reminder.version + 2),
    { fired: true, catchup: false },
    "the newest fire is the asked revision",
  );

  // An older row without sourceVersion as the newest fire: fall back to the
  // asked revision itself.
  await getDb()
    .update(reminderEvents)
    .set({ metadata: sql`${reminderEvents.metadata} - 'sourceVersion'` })
    .where(and(
      eq(reminderEvents.reminderId, reminder.id),
      sql`${reminderEvents.metadata} @> ${JSON.stringify({ sourceVersion: reminder.version + 2 })}::jsonb`,
    ));
  assert.deepEqual(
    await findAuthorizedReminderFire(reminder.id, server.id, agent.id, reminder.version + 1),
    { fired: true, catchup: true },
    "found through the fallback",
  );
  assert.equal(
    await findAuthorizedReminderFire(reminder.id, server.id, agent.id, version),
    null,
    "the fallback finds nothing for an unfired revision",
  );
});

test("#triage:#778: unseen fires are each reminder's newest unacknowledged fire in the last 7 days, one-time ones included", async ({ db }) => {
  const { server, agent, user } = await seed();
  const make = (title: string, fireAt: string, recurring: boolean) => createReminder(
    {
      serverId: server.id,
      ownerAgentId: agent.id,
      msgId: null,
      title,
      fireAt: new Date(fireAt),
      payload: null,
      recurrence: recurring ? { version: 1, rule: { kind: "interval", seconds: 60 } } : null,
      createdBy: { type: "agent", id: agent.id },
    },
    { clock: FIXED_CLOCK },
  );
  const fireAt = (iso: string) => ({ now: () => new Date(iso) });

  // One-time, fired, never read: listed although no longer scheduled.
  const once = await make("once", "2026-04-20T11:00:00.000Z", false);
  firedOk(await fireReminder(once.id, once.version, { clock: fireAt("2026-04-20T11:00:00.000Z") }));
  // Recurring, fired twice: only the newest revision.
  const every = await make("every", "2026-04-20T11:57:00.000Z", true);
  const first = firedOk(await fireReminder(every.id, every.version, { clock: fireAt("2026-04-20T11:57:00.000Z"), catchup: true }));
  firedOk(await fireReminder(every.id, first.row.version, { clock: fireAt("2026-04-20T11:58:00.000Z") }));
  // Read: not listed.
  const read = await make("read", "2026-04-20T11:30:00.000Z", false);
  firedOk(await fireReminder(read.id, read.version, { clock: fireAt("2026-04-20T11:30:00.000Z") }));
  const ack = await ackAuthorizedReminderFire({
    serverId: server.id,
    actingAgentId: agent.id,
    reminderId: read.id,
    sourceVersion: read.version,
    ackAttemptId: "55555555-5555-4555-8555-555555555555",
  });
  assert.equal(ack.ok, true);
  // Canceled after firing (its recurring next revision canceled): not listed.
  const canceled = await make("canceled", "2026-04-20T11:40:00.000Z", true);
  const canceledFire = firedOk(await fireReminder(canceled.id, canceled.version, { clock: fireAt("2026-04-20T11:40:00.000Z") }));
  assert.ok(await cancelReminder(canceled.id, { clock: FIXED_CLOCK, expectedVersion: canceledFire.row.version }));
  // Older than 7 days: not listed.
  const old = await make("old", "2026-04-10T11:00:00.000Z", false);
  firedOk(await fireReminder(old.id, old.version, { clock: fireAt("2026-04-10T11:00:00.000Z") }));

  const unseen = await listUnseenReminderFiresForAgent(agent.id, { clock: FIXED_CLOCK });
  assert.deepEqual(
    unseen.map((fire) => ({ title: fire.job.title, version: fire.job.version, fireAt: fire.job.fireAt, firedAt: fire.firedAt, catchup: fire.catchup, recurring: fire.job.recurrence !== null })),
    [
      { title: "every", version: every.version + 1, fireAt: "2026-04-20T11:58:00.000Z", firedAt: "2026-04-20T11:58:00.000Z", catchup: false, recurring: true },
      { title: "once", version: once.version, fireAt: "2026-04-20T11:00:00.000Z", firedAt: "2026-04-20T11:00:00.000Z", catchup: false, recurring: false },
    ],
  );
  assert.deepEqual(await listUnseenReminderFiresForAgent("44444444-4444-4444-4444-444444444444", { clock: FIXED_CLOCK }), []);
});
