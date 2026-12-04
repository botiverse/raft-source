import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// Migration action_card_scope_stats: the conversion freeze's card lookup
// (actionCardScopeRows) keeps the indexes 0779 built for it. An MCV list over
// (state, root_channel_id) so open cards with no root are estimated
// as the few they are. The messages analyze runs outside the migration.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

async function migration(): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith("_action_card_scope_stats"));
  assert.ok(entry, "the migration is in the journal");
  return statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
}

test("bounded timeouts, then the statistics and the size-gated action_cards analyze, nothing else", async () => {
  const steps = await migration();
  assertBoundedLockTimeout(steps[0], "action card scope stats", { maxMs: 2_000 });
  assert.equal(steps[1], "SET LOCAL statement_timeout = '300s';");
  assert.equal(steps[2], `CREATE STATISTICS IF NOT EXISTS "action_cards_state_root_stats" (mcv) ON "state", "root_channel_id" FROM "action_cards";`);
  assert.equal(steps.length, 4);
  assert.match(steps[3]!, /^DO \$\$[\s\S]*pg_relation_size\('public\.action_cards'::regclass\) > 1048576 THEN\s+ANALYZE "action_cards";\s+END IF;\s+END\s+\$\$;$/);
  assert.doesNotMatch(steps[3]!, /messages/, "messages is analyzed outside the migration");
});

test("open cards with no root are estimated as few", async () => {
  const db = new PGlite();
  try {
    // Production's shape: most cards are executed with their root cleared;
    // nearly every open card has a root.
    await db.exec(`
      CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), action_metadata json, filler text);
      CREATE INDEX idx_messages_action_named_channel ON messages (((action_metadata -> 'action') ->> 'channel')) WHERE ((action_metadata -> 'action') ->> 'channel') IS NOT NULL;
      CREATE TABLE action_cards (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), state text NOT NULL, root_channel_id uuid, filler text);
      INSERT INTO action_cards (state, root_channel_id, filler) SELECT 'executed', NULL, repeat('x', 200) FROM generate_series(1, 20000);
      INSERT INTO action_cards (state, root_channel_id, filler) SELECT 'prepared', gen_random_uuid(), repeat('x', 200) FROM generate_series(1, 8000);
      INSERT INTO action_cards (state, root_channel_id, filler) SELECT 'prepared', NULL, repeat('x', 200) FROM generate_series(1, 6);
      INSERT INTO messages (action_metadata) SELECT json_build_object('action', json_build_object('channel', gen_random_uuid()::text)) FROM generate_series(1, 500);
      INSERT INTO messages (action_metadata, filler) SELECT NULL, repeat('x', 300) FROM generate_series(1, 5000);`);
    const unknownRootEstimate = async () => {
      const plan = await db.query<{ "QUERY PLAN": string }>(`EXPLAIN SELECT id FROM action_cards WHERE state = 'prepared' AND root_channel_id IS NULL`);
      return Number(/rows=(\d+)/.exec(plan.rows[0]!["QUERY PLAN"])![1]);
    };
    // action_cards is past 1 MB here, so the migration analyzes it.
    await db.exec(`ANALYZE action_cards`);
    assert.ok(await unknownRootEstimate() > 1_000, "independence: thousands estimated");
    await db.exec("BEGIN");
    for (const step of await migration()) await db.exec(step);
    await db.exec("COMMIT");
    const stats = await db.query<{ kinds: string }>(`SELECT array_to_string(stxkind, '') AS kinds FROM pg_statistic_ext WHERE stxname = 'action_cards_state_root_stats'`);
    assert.equal(stats.rows[0]?.kinds, "m", "an MCV list");
    assert.ok(await unknownRootEstimate() <= 20, "with the MCV list the six open cards with no root are estimated as few");
  } finally {
    await db.close();
  }
});

test("tiny tables (tests, dev) are not analyzed, so the integration template keeps its fresh-table sizes", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), action_metadata json);
      CREATE TABLE action_cards (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), state text NOT NULL, root_channel_id uuid);
      INSERT INTO action_cards (state) SELECT 'executed' FROM generate_series(1, 10);
      INSERT INTO messages (action_metadata) SELECT NULL FROM generate_series(1, 10);`);
    await db.exec("BEGIN");
    for (const step of await migration()) await db.exec(step);
    await db.exec("COMMIT");
    const tables = await db.query<{ relname: string; reltuples: number }>(`SELECT relname, reltuples FROM pg_class WHERE relname IN ('messages', 'action_cards') ORDER BY relname`);
    assert.deepEqual(tables.rows.map((row) => [row.relname, row.reltuples]), [["action_cards", -1], ["messages", -1]], "never analyzed");
    const stats = await db.query(`SELECT 1 FROM pg_statistic_ext WHERE stxname = 'action_cards_state_root_stats'`);
    assert.equal(stats.rows.length, 1, "the statistics object exists everywhere");
  } finally {
    await db.close();
  }
});
