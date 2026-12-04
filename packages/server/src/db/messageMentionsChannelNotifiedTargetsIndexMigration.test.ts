import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";
import { DEVICE_SESSION_KEY_INDEXES } from "../../scripts/device-session-key-indexes";
import { POST_MIGRATION_INDEXES } from "./postMigrationIndexes";

// Migration message_mentions_channel_notified_targets_index (#wg-rbac:#114):
// a channel's notified mentions with their target, so retiring outsiders'
// mentions when it goes private tests membership on the index alone. Built
// in the migration only on a small table (by pg_relation_size);
// a large one (production: ~7.3M notified rows, roughly 550 MB) is left to
// db:create-device-session-key-indexes (CONCURRENTLY; an invalid copy from an
// interrupted build is dropped and built again) and the post-migration index
// guard (indisvalid), never a plain CREATE INDEX under the migration's
// transaction. That the migrated database has it valid is deviceSessionKeyIndexes.test.ts.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const NAME = "idx_message_mentions_channel_notified_targets";

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

async function migration(): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith("_message_mentions_channel_notified_targets_index"));
  assert.ok(entry, "the migration is in the journal");
  return statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
}

test("builds the index only inside the size guard, under bounded timeouts; the create script and the guard know it", async () => {
  const steps = await migration();
  assertBoundedLockTimeout(steps[0], "message mentions channel notified targets index", { maxMs: 2_000 });
  assert.equal(steps[1], "SET LOCAL statement_timeout = '30s';");
  assert.equal(steps.length, 3);
  const body = steps[2]!;
  assert.ok(!/CREATE INDEX CONCURRENTLY/i.test(body), "no CONCURRENTLY inside the migration's transaction");
  assert.match(body, new RegExp(`IF pg_relation_size\\('public\\.message_mentions'::regclass\\) <= 1048576 THEN\\s+CREATE INDEX IF NOT EXISTS "${NAME}" ON "message_mentions" USING btree \\("channel_id","target_type","target_id","id"\\) WHERE notified_at IS NOT NULL;`));
  const build = DEVICE_SESSION_KEY_INDEXES.find((spec) => spec.name === NAME);
  assert.ok(build && build.table === "message_mentions" && !build.unique && /CONCURRENTLY/.test(build.createSql) && /WHERE notified_at IS NOT NULL/.test(build.createSql), "built CONCURRENTLY on a large table, with its predicate");
  assert.ok(POST_MIGRATION_INDEXES.some((spec) => spec.name === NAME && spec.table === "message_mentions"
    && spec.columns.join(",") === "channel_id,target_type,target_id,id" && spec.predicate === "(notified_at IS NOT NULL)"), "checked after every deploy, predicate and all");
});

test("a small table gets the index here (a lookup of notified rows uses it); a large one is left to the concurrent build", async () => {
  for (const rows of [0, 6000]) {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE TABLE message_mentions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), channel_id uuid NOT NULL, target_type text NOT NULL DEFAULT 'user', target_id uuid NOT NULL DEFAULT gen_random_uuid(), notified_at timestamptz, pad text);
        INSERT INTO message_mentions (channel_id, notified_at, pad)
          SELECT gen_random_uuid(), CASE WHEN g % 2 = 0 THEN now() END, repeat('x', 200) FROM generate_series(1, ${rows}) g;`);
      await db.exec("BEGIN");
      for (const step of await migration()) await db.exec(step);
      await db.exec("COMMIT");
      const built = await db.query<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE indexname = $1`, [NAME]);
      assert.equal(built.rows.length, rows === 0 ? 1 : 0, `${rows} rows`);
      if (rows === 0) assert.match(built.rows[0]!.indexdef, /\(channel_id, target_type, target_id, id\) WHERE \(notified_at IS NOT NULL\)/);
    } finally {
      await db.close();
    }
  }
});
