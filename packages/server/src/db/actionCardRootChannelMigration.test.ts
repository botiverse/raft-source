import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";
import { DEVICE_SESSION_KEY_INDEXES } from "../../scripts/device-session-key-indexes";
import { POST_MIGRATION_INDEXES } from "./postMigrationIndexes";

// Migration action_card_root_channel (#wg-rbac:#100): a nullable
// action_cards.root_channel_id (catalog only) and the conversion freeze's three
// candidate indexes. Built in the migration only on small tables (by
// pg_relation_size); production's (action_cards ~30 MB, messages 25 GB) are
// left to db:create-device-session-key-indexes (CONCURRENTLY) and the
// post-migration index guard. That the migrated database has them valid is
// deviceSessionKeyIndexes.test.ts.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const NAMES = ["idx_action_cards_prepared_root_channel", "idx_action_cards_prepared_unknown_root", "idx_messages_action_named_channel"];

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

async function migration(): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith("_action_card_root_channel"));
  assert.ok(entry, "the migration is in the journal");
  return statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
}

test("adds the column, builds the indexes only inside the size guards, under bounded timeouts; the create script and the guard know them", async () => {
  const steps = await migration();
  assertBoundedLockTimeout(steps[0], "action card root channel", { maxMs: 2_000 });
  assert.equal(steps[1], "SET LOCAL statement_timeout = '30s';");
  assert.equal(steps[2], `ALTER TABLE "action_cards" ADD COLUMN IF NOT EXISTS "root_channel_id" uuid;`, "nullable, no default: catalog only");
  assert.match(steps[3]!, /CREATE OR REPLACE FUNCTION "action_cards_clear_roots_on_conversion"\(\)/);
  assert.equal(steps[4], `DROP TRIGGER IF EXISTS "action_cards_clear_roots_on_conversion" ON "channel_conversion_jobs";`);
  assert.match(steps[5]!, /AFTER INSERT ON "channel_conversion_jobs"/);
  assert.match(steps[5]!, /WHEN \(NEW\."status" IN \('pending', 'running', 'failed'\)\)/);
  assert.equal(steps[6], `DROP TRIGGER IF EXISTS "action_cards_clear_roots_on_conversion_change" ON "channel_conversion_jobs";`);
  assert.match(steps[7]!, /AFTER UPDATE OF "status", "conversion_epoch", "canonical_channel_id" ON "channel_conversion_jobs"/);
  assert.match(steps[7]!, /OLD\."status" IS DISTINCT FROM NEW\."status"/);
  assert.equal(steps.length, 9);
  const body = steps[8]!;
  assert.ok(!/CREATE INDEX CONCURRENTLY/i.test(body), "no CONCURRENTLY inside the migration's transaction");
  assert.match(body, /IF pg_relation_size\('public\.action_cards'::regclass\) <= 1048576 THEN/);
  assert.match(body, /IF pg_relation_size\('public\.messages'::regclass\) <= 1048576 THEN/);
  for (const name of NAMES) {
    const build = DEVICE_SESSION_KEY_INDEXES.find((spec) => spec.name === name);
    assert.ok(build && !build.unique && /CONCURRENTLY/.test(build.createSql), `${name} is built CONCURRENTLY on a large table`);
    assert.ok(POST_MIGRATION_INDEXES.some((spec) => spec.name === name && spec.table === build.table && spec.predicate === build.predicate
      && spec.columns.join(",") === build.columns.join(",") && spec.keys === build.keys), `${name} is checked after every deploy`);
    assert.match(body, new RegExp(`CREATE INDEX IF NOT EXISTS "${name}"`));
  }
});

test("small tables get the indexes here and the freeze's candidate reads use them; large ones are left to the concurrent build", async () => {
  for (const rows of [0, 6000]) {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE TABLE action_cards (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), message_id uuid NOT NULL DEFAULT gen_random_uuid(), state text NOT NULL DEFAULT 'prepared', action_type text NOT NULL DEFAULT 'x', pad text);
        CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), channel_id uuid NOT NULL DEFAULT gen_random_uuid(), action_metadata json, pad text);
        CREATE TABLE channel_conversion_jobs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_channel_id uuid NOT NULL, canonical_channel_id uuid, conversion_epoch uuid, status text NOT NULL);
        INSERT INTO action_cards (pad) SELECT repeat('x', 200) FROM generate_series(1, ${rows});
        INSERT INTO messages (action_metadata, pad)
          SELECT CASE WHEN g % 100 = 0 THEN json_build_object('action', json_build_object('channel', gen_random_uuid()::text)) END, repeat('x', 200)
            FROM generate_series(1, ${rows}) g;`);
      await db.exec("BEGIN");
      for (const step of await migration()) await db.exec(step);
      await db.exec("COMMIT");
      const column = await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'action_cards' AND column_name = 'root_channel_id' AND is_nullable = 'YES'`);
      assert.equal(column.rows.length, 1, `${rows} rows: the column is there either way`);
      const built = await db.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE indexname = ANY($1::text[]) ORDER BY 1`, [NAMES]);
      assert.equal(built.rows.length, rows === 0 ? 3 : 0, `${rows} rows`);
      // The trigger: an active job row clears the roots of its source and
      // canonical channels (any server image writes these rows); a finished one does not.
      const [source, canonical, other] = [randomUUID(), randomUUID(), randomUUID()];
      await db.query(`INSERT INTO action_cards (root_channel_id) VALUES ($1), ($2), ($3)`, [source, canonical, other]);
      await db.query(`INSERT INTO channel_conversion_jobs (source_channel_id, status) VALUES ($1, 'done')`, [source]);
      assert.equal((await db.query(`SELECT 1 FROM action_cards WHERE root_channel_id = $1`, [source])).rows.length, 1, "a done job clears nothing");
      const job = await db.query<{ id: string }>(`INSERT INTO channel_conversion_jobs (source_channel_id, status) VALUES ($1, 'pending') RETURNING id`, [source]);
      assert.equal((await db.query(`SELECT 1 FROM action_cards WHERE root_channel_id = $1`, [source])).rows.length, 0, "a start clears its source's roots");
      await db.query(`UPDATE channel_conversion_jobs SET canonical_channel_id = $1 WHERE id = $2`, [canonical, job.rows[0]!.id]);
      assert.equal((await db.query(`SELECT 1 FROM action_cards WHERE root_channel_id = $1`, [canonical])).rows.length, 0, "and its canonical channel's");
      // A write that repeats the same status/epoch/canonical does not fire (no
      // scan per progress tick): a root put back meanwhile stays.
      await db.query(`INSERT INTO action_cards (root_channel_id) VALUES ($1)`, [source]);
      await db.query(`UPDATE channel_conversion_jobs SET status = status, canonical_channel_id = canonical_channel_id WHERE id = $1`, [job.rows[0]!.id]);
      assert.equal((await db.query(`SELECT 1 FROM action_cards WHERE root_channel_id = $1`, [source])).rows.length, 1, "an unchanged status write clears nothing");
      await db.query(`UPDATE channel_conversion_jobs SET status = 'running' WHERE id = $1`, [job.rows[0]!.id]);
      assert.equal((await db.query(`SELECT 1 FROM action_cards WHERE root_channel_id = $1`, [source])).rows.length, 0, "a status change clears");
      assert.equal((await db.query(`SELECT 1 FROM action_cards WHERE root_channel_id = $1`, [other])).rows.length, 1, "no one else's");
      await db.query(`DELETE FROM action_cards WHERE root_channel_id IS NULL OR root_channel_id = $1`, [other]);
      if (rows === 0) {
        await db.exec("SET enable_seqscan = off");
        const plans = await Promise.all([
          `SELECT id FROM action_cards WHERE state = 'prepared' AND root_channel_id = gen_random_uuid()`,
          `SELECT id FROM action_cards WHERE state = 'prepared' AND root_channel_id IS NULL`,
          `SELECT id FROM messages WHERE ((action_metadata -> 'action') ->> 'channel') = 'x'`,
        ].map(async (query) => (await db.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query}`)).rows.map((row) => row["QUERY PLAN"]).join("\n")));
        for (const [i, name] of NAMES.entries()) assert.match(plans[i]!, new RegExp(name), `${name} serves its read`);
      }
    } finally {
      await db.close();
    }
  }
});
