import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import {
  dbReplicationSlotActive,
  dbReplicationSlotCheckErrorsTotal,
  dbReplicationSlotRetainedWalBytes,
  dbReplicationSlotWalStatus,
  dbReplicationWalsenders,
} from "../metrics";
import {
  recordReplicationSlots,
  recordWalsenders,
  REPLICATION_SLOT_QUERY,
  resolveReplicationSlotMonitorTarget,
  startReplicationSlotMonitor,
  type ReplicationSlotClient,
  type ReplicationSlotRow,
  type WalsenderRow,
} from "./replicationSlotMonitor";

afterEach(() => {
  dbReplicationSlotRetainedWalBytes.reset();
  dbReplicationSlotActive.reset();
  dbReplicationSlotWalStatus.reset();
  dbReplicationSlotCheckErrorsTotal.reset();
  dbReplicationWalsenders.reset();
  vi.useRealTimers();
});

const PROD = { DEPLOYMENT_ENV: "production" };

async function values(gauge: { get(): Promise<{ values: { labels: object; value: number }[] }> }) {
  return (await gauge.get()).values.map((v) => ({ ...v.labels, value: v.value }));
}

const RW: ReplicationSlotRow = {
  slot_name: "rw_cdc_slot",
  slot_type: "logical",
  plugin: "pgoutput",
  temporary: false,
  active: true,
  wal_status: "reserved",
  retained_wal_bytes: "73400320",
};
const DIST: ReplicationSlotRow = {
  slot_name: "slock_dist_cdc_slot",
  slot_type: "logical",
  plugin: "pgoutput",
  temporary: false,
  active: false,
  wal_status: "extended",
  retained_wal_bytes: 21474836480,
};
const PHYSICAL: ReplicationSlotRow = {
  slot_name: "standby_slot",
  slot_type: "physical",
  plugin: null,
  temporary: true,
  active: true,
  wal_status: "reserved",
  retained_wal_bytes: 1024,
};
const RW_LABELS = { slot_name: "rw_cdc_slot", slot_type: "logical", plugin: "pgoutput", temporary: "false" };
const DIST_LABELS = { slot_name: "slock_dist_cdc_slot", slot_type: "logical", plugin: "pgoutput", temporary: "false" };

async function errors(query: "slots" | "walsenders") {
  return (await dbReplicationSlotCheckErrorsTotal.get()).values.find((v) => v.labels.query === query)?.value;
}

test("target: on in production, off elsewhere unless forced, never for PGlite", () => {
  const url = { DATABASE_URL: "postgres://pooled" };
  assert.equal(resolveReplicationSlotMonitorTarget({ ...PROD, ...url }), "postgres://pooled");
  assert.equal(resolveReplicationSlotMonitorTarget(url), null);
  assert.equal(resolveReplicationSlotMonitorTarget({ ...url, DEPLOYMENT_ENV: "staging" }), null);
  assert.equal(
    resolveReplicationSlotMonitorTarget({ ...url, DEPLOYMENT_ENV: "staging", DB_REPLICATION_SLOT_MONITOR: "on" }),
    "postgres://pooled",
  );
  for (const off of ["0", "false", "off"]) {
    assert.equal(resolveReplicationSlotMonitorTarget({ ...PROD, ...url, DB_REPLICATION_SLOT_MONITOR: off }), null, off);
  }
  assert.equal(resolveReplicationSlotMonitorTarget({ ...PROD, DATABASE_URL: "pglite://./data" }), null);
  assert.equal(resolveReplicationSlotMonitorTarget(PROD), null);
});

test("record: retained bytes, active and wal_status per slot", async () => {
  recordReplicationSlots([RW, DIST]);
  assert.deepEqual(await values(dbReplicationSlotRetainedWalBytes), [
    { ...RW_LABELS, value: 73400320 },
    { ...DIST_LABELS, value: 21474836480 },
  ]);
  assert.deepEqual(await values(dbReplicationSlotActive), [
    { ...RW_LABELS, value: 1 },
    { ...DIST_LABELS, value: 0 },
  ]);
  assert.deepEqual(await values(dbReplicationSlotWalStatus), [
    { ...RW_LABELS, wal_status: "reserved", value: 1 },
    { ...DIST_LABELS, wal_status: "extended", value: 1 },
  ]);
});

test("record: a dropped slot disappears; a lost slot has no restart_lsn but keeps its status", async () => {
  recordReplicationSlots([RW, DIST]);
  recordReplicationSlots([{ ...DIST, wal_status: "lost", retained_wal_bytes: null }]);
  assert.deepEqual(await values(dbReplicationSlotRetainedWalBytes), []);
  assert.deepEqual(await values(dbReplicationSlotActive), [
    { ...DIST_LABELS, value: 0 },
  ]);
  assert.deepEqual(await values(dbReplicationSlotWalStatus), [
    { ...DIST_LABELS, wal_status: "lost", value: 1 },
  ]);
});

test("monitor: checks right away and every interval; a failed check keeps the last values", async () => {
  vi.useFakeTimers();
  const results: (ReplicationSlotRow[] | Error)[] = [[RW], new Error("timeout"), [RW, DIST]];
  let calls = 0;
  let ended = false;
  const client: ReplicationSlotClient = {
    async query<Row extends object>(sql: string) {
      if (sql !== REPLICATION_SLOT_QUERY) return [] as Row[];
      const next = results[calls++];
      if (next instanceof Error) throw next;
      return next as unknown as Row[];
    },
    async end() {
      ended = true;
    },
  };
  const stop = startReplicationSlotMonitor("postgres://pooled", { intervalMs: 1_000, createClient: () => client });

  await vi.advanceTimersByTimeAsync(0);
  assert.equal(calls, 1);
  assert.equal((await values(dbReplicationSlotActive)).length, 1);

  await vi.advanceTimersByTimeAsync(1_000);
  assert.equal(calls, 2);
  assert.equal(await errors("slots"), 1);
  assert.equal(await errors("walsenders"), 0);
  assert.equal((await values(dbReplicationSlotActive)).length, 1, "last values kept after a failed check");

  await vi.advanceTimersByTimeAsync(1_000);
  assert.equal(calls, 3);
  assert.equal((await values(dbReplicationSlotActive)).length, 2);

  stop();
  await vi.advanceTimersByTimeAsync(5_000);
  assert.equal(calls, 3, "no checks after stop");
  assert.equal(ended, true);
});

test("monitor: no target, no client", () => {
  let created = false;
  const stop = startReplicationSlotMonitor(null, {
    createClient: () => {
      created = true;
      throw new Error("unreachable");
    },
  });
  stop();
  assert.equal(created, false);
});

test("record: a physical slot reports plugin=\"\" and its temporary flag", async () => {
  recordReplicationSlots([PHYSICAL]);
  const labels = { slot_name: "standby_slot", slot_type: "physical", plugin: "", temporary: "true" };
  assert.deepEqual(await values(dbReplicationSlotActive), [{ ...labels, value: 1 }]);
  assert.deepEqual(await values(dbReplicationSlotRetainedWalBytes), [{ ...labels, value: 1024 }]);
  assert.deepEqual(await values(dbReplicationSlotWalStatus), [{ ...labels, wal_status: "reserved", value: 1 }]);
});

test("record: a slot whose plugin changes leaves no stale series", async () => {
  recordReplicationSlots([RW]);
  recordReplicationSlots([{ ...RW, plugin: "wal2json" }]);
  assert.deepEqual(await values(dbReplicationSlotActive), [{ ...RW_LABELS, plugin: "wal2json", value: 1 }]);
});

test("walsenders: counted per (usename, application_name); NULL is \"\"; long names cut to 64", async () => {
  const long = "x".repeat(100);
  recordWalsenders([
    { usename: "slock_dist_rw_cdc", application_name: "Debezium Streaming" },
    { usename: "slock_dist_rw_cdc", application_name: "Debezium Streaming" },
    { usename: "slock_dist_rw_cdc", application_name: "other" },
    { usename: "intruder", application_name: null },
    { usename: null, application_name: null },
    { usename: "intruder", application_name: long },
    { usename: "intruder", application_name: `${long}y` },
  ]);
  assert.deepEqual(await values(dbReplicationWalsenders), [
    { usename: "slock_dist_rw_cdc", application_name: "Debezium Streaming", value: 2 },
    { usename: "slock_dist_rw_cdc", application_name: "other", value: 1 },
    { usename: "intruder", application_name: "", value: 1 },
    { usename: "", application_name: "", value: 1 },
    { usename: "intruder", application_name: "x".repeat(64), value: 2 },
  ]);
  recordWalsenders([]);
  assert.deepEqual(await values(dbReplicationWalsenders), [], "walsenders that went away disappear");
});

test("monitor: the two queries fail independently and count separately", async () => {
  vi.useFakeTimers();
  const slotResults: (ReplicationSlotRow[] | Error)[] = [[RW, DIST], [RW], new Error("slots down")];
  const walsenderResults: (WalsenderRow[] | Error)[] = [
    [{ usename: "slock_dist_rw_cdc", application_name: "rw" }],
    new Error("permission denied"),
    [{ usename: "intruder", application_name: "psql" }],
  ];
  let slotCalls = 0;
  let walsenderCalls = 0;
  const client: ReplicationSlotClient = {
    async query<Row extends object>(sql: string) {
      const next = sql === REPLICATION_SLOT_QUERY ? slotResults[slotCalls++] : walsenderResults[walsenderCalls++];
      if (next instanceof Error) throw next;
      return next as unknown as Row[];
    },
    async end() {},
  };
  const stop = startReplicationSlotMonitor("postgres://pooled", { intervalMs: 1_000, createClient: () => client });
  assert.equal(await errors("slots"), 0, "error series exported at 0 from the start");
  assert.equal(await errors("walsenders"), 0);

  await vi.advanceTimersByTimeAsync(0);
  assert.equal((await values(dbReplicationSlotActive)).length, 2);
  assert.deepEqual(await values(dbReplicationWalsenders), [
    { usename: "slock_dist_rw_cdc", application_name: "rw", value: 1 },
  ]);

  // Walsender query fails: slot gauges still update (the dropped slot goes
  // away), walsender gauge keeps its last values.
  await vi.advanceTimersByTimeAsync(1_000);
  assert.deepEqual(await values(dbReplicationSlotActive), [{ ...RW_LABELS, value: 1 }]);
  assert.deepEqual(await values(dbReplicationWalsenders), [
    { usename: "slock_dist_rw_cdc", application_name: "rw", value: 1 },
  ]);
  assert.equal(await errors("walsenders"), 1);
  assert.equal(await errors("slots"), 0);

  // Slot query fails: slot gauges keep their last values, walsenders update.
  await vi.advanceTimersByTimeAsync(1_000);
  assert.deepEqual(await values(dbReplicationSlotActive), [{ ...RW_LABELS, value: 1 }]);
  assert.deepEqual(await values(dbReplicationWalsenders), [{ usename: "intruder", application_name: "psql", value: 1 }]);
  assert.equal(await errors("slots"), 1);
  assert.equal(await errors("walsenders"), 1);

  stop();
});
