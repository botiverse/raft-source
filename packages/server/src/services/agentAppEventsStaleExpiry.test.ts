// #proj-apps:#141: App agent events still undelivered 7 days after creation
// are marked `expired` by the hourly sweep (expireUndeliveredAgentAppEvents):
// never delivered after, fresh and delivered events untouched, a dry run
// writes nothing, the apply mode works in bounded batches.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";

import { getDb } from "../db/index";
import { agents, thirdPartyAgentEvents } from "../db/schema";
import { appEventStaleExpiryAgentsTotal, appEventStaleExpiryEventsTotal } from "../metrics";
import {
  AGENT_APP_EVENT_UNDELIVERED_MAX_AGE_MS,
  agentAppEventStaleExpiryMode,
  expireUndeliveredAgentAppEvents,
} from "./agentAppEventsService";
import { createOAuthClient, listPendingThirdPartyAgentEventMessages, rebuildPendingThirdPartyAgentEventMessages } from "./oauthService";
import { redeliverPendingThirdPartyAgentEvents, type ThirdPartyEventRedeliverer } from "./thirdPartyAgentEventRedelivery";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Seed = ReturnType<typeof import("../test/integration/seed").createSeed>;
type Status = "queued" | "delivering" | "delivered" | "expired" | "rejected";

async function fixture(seed: Seed) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const db = getDb();
  const client = (await createOAuthClient({
    serverId: server.id,
    createdByUserId: owner.id,
    clientId: `stale-${randomUUID().slice(0, 8)}`,
    name: "Reminder service",
    allowedScopes: ["openid", "agent:event:write", "agent:notification:write"],
  })).client;
  const newAgent = async () => {
    const [agent] = await db.insert(agents).values({ serverId: server.id, name: `s-${randomUUID().slice(0, 8)}` }).returning();
    return agent!.id;
  };
  const agentId = await newAgent();
  const now = new Date();
  /**
   * An event created `createdAgoMs` ago. Its expires_at is a day ahead by
   * default: a real one is at most 7 days after creation (so already past),
   * this one shows the status alone keeps an expired event from delivery.
   */
  const event = async (opts: { agentId?: string; createdAgoMs: number; status?: Status; deliveredAt?: Date | null; updatedAgoMs?: number }) => {
    const [row] = await db.insert(thirdPartyAgentEvents).values({
      serverId: server.id,
      agentId: opts.agentId ?? agentId,
      clientId: client.id,
      kind: "notification",
      summary: "reminder fired",
      payload: {},
      payloadHash: "0".repeat(64),
      resource: `urn:raft:server:${server.id}:agent-inbound`,
      status: opts.status ?? "delivering",
      deliveredAt: opts.deliveredAt ?? null,
      expiresAt: new Date(now.getTime() + DAY),
      createdAt: new Date(now.getTime() - opts.createdAgoMs),
      updatedAt: new Date(now.getTime() - (opts.updatedAgoMs ?? opts.createdAgoMs)),
    }).returning();
    return row!;
  };
  const rowOf = async (id: string) => (await db.select().from(thirdPartyAgentEvents).where(eq(thirdPartyAgentEvents.id, id)))[0]!;
  const statuses = async (ids: string[]) => new Map((await db.select({ id: thirdPartyAgentEvents.id, status: thirdPartyAgentEvents.status })
    .from(thirdPartyAgentEvents).where(inArray(thirdPartyAgentEvents.id, ids))).map((row) => [row.id, row.status]));
  return { agentId, newAgent, now, event, rowOf, statuses };
}

const STALE = AGENT_APP_EVENT_UNDELIVERED_MAX_AGE_MS + HOUR;

async function counterValue(counter: typeof appEventStaleExpiryEventsTotal, mode: string): Promise<number> {
  return (await counter.get()).values.find((v) => v.labels.mode === mode)?.value ?? 0;
}

test("apply: undelivered events past 7 days are expired, status only; fresh, delivered and rejected events are not touched", async ({ seed }) => {
  const f = await fixture(seed);
  const otherAgent = await f.newAgent();
  const staleDelivering = await f.event({ createdAgoMs: STALE });
  const staleQueued = await f.event({ createdAgoMs: 10 * DAY, status: "queued" });
  const otherAgentStale = await f.event({ agentId: otherAgent, createdAgoMs: 14 * DAY });
  const justUnder = await f.event({ createdAgoMs: AGENT_APP_EVENT_UNDELIVERED_MAX_AGE_MS - HOUR });
  const fresh = await f.event({ createdAgoMs: HOUR });
  const delivered = await f.event({ createdAgoMs: 10 * DAY, status: "delivered", deliveredAt: new Date(f.now.getTime() - 9 * DAY) });
  const rejected = await f.event({ createdAgoMs: 10 * DAY, status: "rejected" });
  const untouched = await Promise.all([justUnder, fresh, delivered, rejected].map((row) => f.rowOf(row.id)));
  const eventsBefore = await counterValue(appEventStaleExpiryEventsTotal, "applied");
  const agentsBefore = await counterValue(appEventStaleExpiryAgentsTotal, "applied");

  const result = await expireUndeliveredAgentAppEvents({ now: f.now, mode: "apply" });

  assert.deepEqual(result, { mode: "apply", events: 3, agents: 2, capped: false });
  for (const row of [staleDelivering, staleQueued, otherAgentStale]) {
    const after = await f.rowOf(row.id);
    assert.equal(after.status, "expired");
    assert.equal(after.updatedAt.getTime(), f.now.getTime());
    assert.equal(after.deliveredAt, null);
    assert.deepEqual({ ...after, status: row.status, updatedAt: row.updatedAt }, row, "nothing but status and updated_at changes");
  }
  for (const before of untouched) assert.deepEqual(await f.rowOf(before.id), before, `${before.status} row untouched`);
  assert.equal(await counterValue(appEventStaleExpiryEventsTotal, "applied") - eventsBefore, 3);
  assert.equal(await counterValue(appEventStaleExpiryAgentsTotal, "applied") - agentsBefore, 2);

  // Idempotent: a second run finds nothing.
  assert.deepEqual(await expireUndeliveredAgentAppEvents({ now: f.now, mode: "apply" }), { mode: "apply", events: 0, agents: 0, capped: false });
});

test("an expired event is not delivered when the agent comes back; a fresh one still is", async ({ seed }) => {
  const f = await fixture(seed);
  const stale = await f.event({ createdAgoMs: STALE, updatedAgoMs: STALE });
  const fresh = await f.event({ createdAgoMs: 2 * HOUR, updatedAgoMs: HOUR });
  // Before the sweep, only the status could keep this (test-only, unexpired) row back: the pull lists it.
  const before = await listPendingThirdPartyAgentEventMessages({ agentId: f.agentId });
  assert.deepEqual(before.map((m) => m.third_party_event!.id).sort(), [stale.id, fresh.id].sort());

  await expireUndeliveredAgentAppEvents({ now: f.now, mode: "apply" });

  // The Computer reconnects after a 9-day outage: the reconnect pass sends only the fresh one.
  const sent: string[] = [];
  const deliverer = {
    async deliverMessage(_agentId: string, message: { third_party_event?: { id: string } }) {
      sent.push(message.third_party_event!.id);
      return { status: "queued", reason: "replayable_inbox" };
    },
  } as unknown as ThirdPartyEventRedeliverer;
  await redeliverPendingThirdPartyAgentEvents({
    agentIds: [f.agentId],
    deliverer,
    now: f.now,
    env: {},
    trigger: "machine_ready",
    outageStartedAt: new Date(f.now.getTime() - 9 * DAY),
  });
  assert.deepEqual(sent, [fresh.id]);
  // The pull (`raft message check`) and the inbox push sweep.
  const pending = await listPendingThirdPartyAgentEventMessages({ agentId: f.agentId });
  assert.deepEqual(pending.map((m) => m.third_party_event!.id), [fresh.id]);
  const rebuilt = await rebuildPendingThirdPartyAgentEventMessages({ agentId: f.agentId });
  assert.deepEqual(rebuilt.map((m) => m.third_party_event!.id), [fresh.id]);
  const after = await f.statuses([stale.id, fresh.id]);
  assert.equal(after.get(stale.id), "expired", "stays expired: never retried");
  assert.equal(after.get(fresh.id), "delivering");
});

test("dry run (the default) counts events and agents and writes nothing; off does nothing", async ({ seed }) => {
  const f = await fixture(seed);
  const rows = [await f.event({ createdAgoMs: STALE }), await f.event({ createdAgoMs: 9 * DAY, status: "queued" }), await f.event({ createdAgoMs: HOUR })];
  const before = await Promise.all(rows.map((row) => f.rowOf(row.id)));
  const eventsBefore = await counterValue(appEventStaleExpiryEventsTotal, "dry_run");
  const agentsBefore = await counterValue(appEventStaleExpiryAgentsTotal, "dry_run");

  const result = await expireUndeliveredAgentAppEvents({ now: f.now, mode: agentAppEventStaleExpiryMode({}) });

  assert.deepEqual(result, { mode: "dry_run", events: 2, agents: 1, capped: false });
  for (const row of before) assert.deepEqual(await f.rowOf(row.id), row);
  assert.equal(await counterValue(appEventStaleExpiryEventsTotal, "dry_run") - eventsBefore, 2);
  assert.equal(await counterValue(appEventStaleExpiryAgentsTotal, "dry_run") - agentsBefore, 1);

  assert.deepEqual(await expireUndeliveredAgentAppEvents({ now: f.now, mode: "off" }), { mode: "off", events: 0, agents: 0, capped: false });
  for (const row of before) assert.deepEqual(await f.rowOf(row.id), row);
});

test("apply works in bounded batches: past the run's limit the rest wait for the next run", async ({ seed }) => {
  const f = await fixture(seed);
  const rows = [];
  for (let i = 0; i < 5; i += 1) rows.push(await f.event({ createdAgoMs: STALE + i * MIN }));

  const first = await expireUndeliveredAgentAppEvents({ now: f.now, mode: "apply", batchSize: 2, maxBatches: 2 });
  assert.deepEqual(first, { mode: "apply", events: 4, agents: 1, capped: true });
  const second = await expireUndeliveredAgentAppEvents({ now: f.now, mode: "apply", batchSize: 2, maxBatches: 2 });
  assert.deepEqual(second, { mode: "apply", events: 1, agents: 1, capped: false });
  assert.deepEqual([...(await f.statuses(rows.map((row) => row.id))).values()], Array(5).fill("expired"));
});

test("APP_EVENT_STALE_EXPIRY_MODE: unset or unknown is a dry run; apply and off by their names", () => {
  const mode = (value?: string) => agentAppEventStaleExpiryMode(value === undefined ? {} : { APP_EVENT_STALE_EXPIRY_MODE: value });
  assert.equal(mode(), "dry_run");
  assert.equal(mode("dry_run"), "dry_run");
  assert.equal(mode("bogus"), "dry_run");
  for (const value of ["apply", " APPLY ", "on", "true", "1"]) assert.equal(mode(value), "apply", value);
  for (const value of ["off", "false", "0"]) assert.equal(mode(value), "off", value);
});
