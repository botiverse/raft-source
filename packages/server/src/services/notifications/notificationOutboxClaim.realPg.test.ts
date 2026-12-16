// Real PostgreSQL teeth for the notification outbox claim's cap
// (#o11y-alerts:#8). On 2026-12-11 08:52Z one periodic claim asked for at
// most 100 rows and claimed 2,300: the candidate read (`LIMIT n FOR UPDATE
// SKIP LOCKED`) sat inside `id IN (...)`, the planner put it on the inner side
// of a nested-loop semi join and re-ran it per outer row, and every re-run
// skipped the rows the same statement had already updated and locked the next
// n. With another worker holding part of the backlog, every re-run also walked
// past those locked rows, so concurrent claims ran quadratic into
// statement_timeout. PGlite has one connection and never shows either.
//
// The plan only goes wrong when the planner believes few rows are claimable,
// as in production (a large table of finished rows, analyzed while no backlog
// existed). The fixture builds that state before adding the backlog. Its
// raw inserts set `id` themselves: the column's default is Drizzle's, not the
// database's.
//
// Default-skipped. Run it with a server you can create databases in:
//   NOTIFICATION_CLAIM_REAL_PG_URL=postgresql://postgres@127.0.0.1:5432/postgres \
//     pnpm --filter @botiverse/raft-server test:notification-claim-real-pg
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";

import { closeDatabase, getDb, initDatabase } from "../../db/index";
import { servers, users } from "../../db/schema";
import { migrateRealPgTestDatabase } from "../../test/integration/realPgMigrate";
import { claimNotificationOutboxRows } from "./dispatcher";

const REAL_PG_URL_ENV = "NOTIFICATION_CLAIM_REAL_PG_URL";
const REAL_PG_URL = process.env[REAL_PG_URL_ENV];
const REAL_PG_REQUIRED = process.env.NOTIFICATION_CLAIM_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../../drizzle", import.meta.url));
const REAL_PG_TEST = { skip: !(REAL_PG_URL || REAL_PG_REQUIRED), timeout: 180_000 };

const FINISHED_ROWS = 200_000;
const BACKLOG = 2_000;
const LIMIT = 100;
const HELD = 600;

function quoteIdentifier(identifier: string): string {
  assert.match(identifier, /^[a-z0-9_]+$/);
  return `"${identifier}"`;
}

function databaseUrlFor(adminUrl: string, databaseName: string, applicationName: string): string {
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${databaseName}`;
  parsed.searchParams.set("application_name", applicationName);
  return parsed.toString();
}

type World = { url: string; ownerId: string; serverId: string };

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  assert.ok(REAL_PG_URL, `${REAL_PG_URL_ENV} is required`);
  const databaseName = `notification_claim_${process.pid}_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: REAL_PG_URL, application_name: "notification-claim-admin" });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
    const migrationPool = new pg.Pool({ connectionString: databaseUrlFor(REAL_PG_URL, databaseName, "notification-claim-migrator"), max: 1 });
    await migrateRealPgTestDatabase(migrationPool, MIGRATIONS_FOLDER);
    await migrationPool.end();

    const url = databaseUrlFor(REAL_PG_URL, databaseName, "notification-claim-service");
    await initDatabase(url);
    const ownerId = randomUUID();
    const serverId = randomUUID();
    const db = getDb();
    await db.insert(users).values({ id: ownerId, email: `${ownerId}@claim.test`, name: `owner-${ownerId}`, passwordHash: "hash", emailVerified: true });
    await db.insert(servers).values({ id: serverId, name: "Claim", slug: `claim-${serverId}`, ownerId });

    // Production's shape: many finished rows, statistics taken with no backlog.
    const setup = new pg.Client({ connectionString: url });
    await setup.connect();
    try {
      await setup.query(
        `INSERT INTO notification_outbox (id, receiver_type, receiver_id, server_id, activity_at, status, created_at)
         SELECT gen_random_uuid(), 'user', $1, $2, now(), 'delivered', now() - interval '30 days' + g * interval '1 second'
         FROM generate_series(1, $3::int) g`,
        [ownerId, serverId, FINISHED_ROWS],
      );
      await setup.query("ANALYZE notification_outbox");
      // The fan-out lands after the statistics were taken.
      await setup.query(
        `INSERT INTO notification_outbox (id, receiver_type, receiver_id, server_id, activity_at, status, created_at)
         SELECT gen_random_uuid(), 'user', $1, $2, now(), 'pending', now() + g * interval '1 millisecond'
         FROM generate_series(1, $3::int) g`,
        [ownerId, serverId, BACKLOG],
      );
    } finally {
      await setup.end();
    }
    await run({ url, ownerId, serverId });
  } finally {
    await closeDatabase().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)} WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}

test("one periodic claim over a backlog takes at most its limit", REAL_PG_TEST, async () => {
  await withWorld(async () => {
    const rows = await claimNotificationOutboxRows(null, LIMIT);
    assert.equal(rows.length, LIMIT);
    assert.ok(rows.every((row) => row.status === "processing" && row.attemptCount === 1));
  });
});

test("a claim while another worker holds part of the backlog takes at most its limit, none of the held rows, and returns quickly", REAL_PG_TEST, async () => {
  await withWorld(async ({ url }) => {
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      const held = await holder.query<{ id: string }>(
        `SELECT id FROM notification_outbox WHERE status = 'pending' ORDER BY created_at LIMIT $1 FOR UPDATE`,
        [HELD],
      );
      const heldIds = new Set(held.rows.map((row) => row.id));
      const started = Date.now();
      const rows = await claimNotificationOutboxRows(null, LIMIT);
      const elapsedMs = Date.now() - started;
      assert.equal(rows.length, LIMIT);
      assert.ok(rows.every((row) => !heldIds.has(row.id)), "a claim must skip rows another worker holds");
      // The old statement took seconds here (a re-run per outer row, each
      // walking past the held rows); one run is milliseconds.
      assert.ok(elapsedMs < 2_000, `claim took ${elapsedMs} ms`);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await holder.end();
    }
  });
});

test("concurrent claimers drain a backlog with every claim at most its limit and no row claimed twice", REAL_PG_TEST, async () => {
  await withWorld(async () => {
    const claimed = new Map<string, number>();
    const sizes: number[] = [];
    const claimer = async () => {
      for (;;) {
        const rows = await claimNotificationOutboxRows(null, LIMIT);
        sizes.push(rows.length);
        for (const row of rows) claimed.set(row.id, (claimed.get(row.id) ?? 0) + 1);
        if (rows.length === 0) return;
      }
    };
    await Promise.all(Array.from({ length: 6 }, claimer));
    assert.ok(Math.max(...sizes) <= LIMIT, `largest claim ${Math.max(...sizes)}`);
    assert.equal(claimed.size, BACKLOG);
    assert.ok([...claimed.values()].every((count) => count === 1), "no row may be claimed twice");
  });
});

test("a by-ids claim takes only those ids, at most their number", REAL_PG_TEST, async () => {
  await withWorld(async ({ url }) => {
    const reader = new pg.Client({ connectionString: url });
    await reader.connect();
    let ids: string[];
    try {
      const result = await reader.query<{ id: string }>(
        `SELECT id FROM notification_outbox WHERE status = 'pending' ORDER BY created_at DESC LIMIT $1`,
        [LIMIT],
      );
      ids = result.rows.map((row) => row.id);
    } finally {
      await reader.end();
    }
    const rows = await claimNotificationOutboxRows(ids, ids.length);
    assert.deepEqual(new Set(rows.map((row) => row.id)), new Set(ids));
  });
});
