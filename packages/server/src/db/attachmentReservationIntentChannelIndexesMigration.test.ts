import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";
import { DEVICE_SESSION_KEY_INDEXES } from "../../scripts/device-session-key-indexes";
import { POST_MIGRATION_INDEXES } from "./postMigrationIndexes";

// Migration attachment_reservation_intent_channel_indexes: a channel's upload
// reservations and transfer intents by channel_id, for the online move's
// mover. Built in the migration only on small tables (by pg_relation_size); a
// large one (production: about 520k rows each) is left to
// db:create-device-session-key-indexes (CONCURRENTLY) and the post-migration
// index guard, never a plain CREATE INDEX under the migration's transaction.
// That the migrated database has them valid and the lookup uses them is
// deviceSessionKeyIndexes.test.ts.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const INDEXES = [
  { name: "idx_attachment_upload_reservations_channel", table: "attachment_upload_reservations" },
  { name: "idx_attachment_transfer_intents_channel", table: "attachment_transfer_intents" },
];

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

async function migration(): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith("_attachment_reservation_intent_channel_indexes"));
  assert.ok(entry, "the migration is in the journal");
  return statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
}

test("builds the indexes only inside the size guards, under bounded timeouts; the create script and the guard know them", async () => {
  const steps = await migration();
  assertBoundedLockTimeout(steps[0], "attachment reservation and intent channel indexes", { maxMs: 2_000 });
  assert.equal(steps[1], "SET LOCAL statement_timeout = '30s';");
  assert.equal(steps.length, 3);
  const body = steps[2]!;
  assert.ok(!/CREATE INDEX CONCURRENTLY/i.test(body), "no CONCURRENTLY inside the migration's transaction");
  assert.equal(body.match(/CREATE INDEX/g)?.length, INDEXES.length);
  for (const { name, table } of INDEXES) {
    assert.match(body, new RegExp(`IF pg_relation_size\\('public\\.${table}'::regclass\\) <= 1048576 THEN\\s+CREATE INDEX IF NOT EXISTS "${name}" ON "${table}"`));
    assert.ok(DEVICE_SESSION_KEY_INDEXES.some((spec) => spec.name === name && spec.table === table && !spec.unique && /CONCURRENTLY/.test(spec.createSql)), `${name} is built CONCURRENTLY on a large table`);
    assert.ok(POST_MIGRATION_INDEXES.some((spec) => spec.name === name && spec.table === table && spec.columns.join(",") === "channel_id"), `${name} is checked after every deploy`);
  }
});

test("small tables get the indexes here; large ones are left to the concurrent build", async () => {
  for (const rows of [0, 6000]) {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE TABLE attachment_upload_reservations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), channel_id uuid NOT NULL, pad text);
        CREATE TABLE attachment_transfer_intents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), channel_id uuid NOT NULL, pad text);
        INSERT INTO attachment_upload_reservations (channel_id, pad) SELECT gen_random_uuid(), repeat('x', 200) FROM generate_series(1, ${rows});
        INSERT INTO attachment_transfer_intents (channel_id, pad) SELECT gen_random_uuid(), repeat('x', 200) FROM generate_series(1, ${rows});`);
      await db.exec("BEGIN");
      for (const step of await migration()) await db.exec(step);
      await db.exec("COMMIT");
      for (const { name } of INDEXES) {
        const built = await db.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE indexname = $1`, [name]);
        assert.equal(built.rows.length, rows === 0 ? 1 : 0, `${name}, ${rows} rows`);
      }
    } finally {
      await db.close();
    }
  }
});
