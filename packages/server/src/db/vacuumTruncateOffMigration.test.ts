import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";
import { PGlite } from "@electric-sql/pglite";

// 0891 turns off end-of-table truncation for read_mutations (and its TOAST
// table) and computer_outage_occurrences; 0890's outage autovacuum thresholds
// must survive, and the migration must not run VACUUM itself.
const migrationPath = new URL(
  "../../drizzle/0891_vacuum_truncate_off.sql",
  import.meta.url,
);

test("0891 sets vacuum_truncate off on both tables and keeps the outage thresholds", async () => {
  const migration = await readFile(migrationPath, "utf8");
  const executableSql = migration.replace(/^\s*--.*$/gm, "").trim();
  assert.doesNotMatch(executableSql, /\b(?:VACUUM|ANALYZE|ALTER DATABASE)\b/i);

  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE read_mutations (id int PRIMARY KEY, ack jsonb);
      CREATE TABLE computer_outage_occurrences (id int PRIMARY KEY);
      ALTER TABLE computer_outage_occurrences SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02);
    `);
    await db.exec(migration);
    const result = await db.query<{ relname: string; reloptions: string[] }>(
      `SELECT relname, reloptions FROM pg_class WHERE relname IN ('read_mutations', 'computer_outage_occurrences')`,
    );
    const options = Object.fromEntries(result.rows.map((row) => [row.relname, [...(row.reloptions ?? [])].sort()]));
    assert.deepEqual(options.read_mutations, ["vacuum_truncate=false"]);
    const toast = await db.query<{ reloptions: string[] | null }>(
      `SELECT t.reloptions FROM pg_class c JOIN pg_class t ON t.oid = c.reltoastrelid WHERE c.relname = 'read_mutations'`,
    );
    assert.deepEqual(toast.rows[0]?.reloptions, ["vacuum_truncate=false"]);
    assert.deepEqual(options.computer_outage_occurrences, [
      "autovacuum_vacuum_insert_scale_factor=0.02",
      "autovacuum_vacuum_scale_factor=0.02",
      "vacuum_truncate=false",
    ]);
  } finally {
    await db.close();
  }
});
