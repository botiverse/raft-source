import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";
import { CLOSE_DUPLICATE_OPEN_UPGRADE_REQUESTS_SQL, DEVICE_SESSION_KEY_INDEXES } from "../../scripts/device-session-key-indexes";
import { POST_MIGRATION_INDEXES } from "./postMigrationIndexes";

// Migration computer_upgrade_requests_one_open (#140 upgrade dedupe): open
// duplicates are closed (the newest open request of a machine stays), then
// the partial unique index is built here on a small table, or left to
// db:create-device-session-key-indexes (which closes duplicates again, then
// builds it CONCURRENTLY) on a large one. RED proof: drop the UPDATE and the
// in-migration build fails on the seeded duplicates; build without the size
// guard and the large case gets the index under the migration's lock.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const NAME = "idx_computer_upgrade_requests_one_open";

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

async function migration(): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith("_computer_upgrade_requests_one_open"));
  assert.ok(entry, "the migration is in the journal");
  return statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
}

const squash = (text: string) => text.replace(/\s+/g, " ").replace(/;\s*$/, "").trim();

test("bounded timeouts; no CONCURRENTLY inside the transaction; the create script closes duplicates the same way and the guard knows the index", async () => {
  const steps = await migration();
  assertBoundedLockTimeout(steps[0], "computer upgrade requests one open", { maxMs: 2_000 });
  assert.equal(steps[1], "SET LOCAL statement_timeout = '30s';");
  assert.ok(!steps.some((step) => /CREATE (?:UNIQUE )?INDEX CONCURRENTLY/i.test(step)), "no CONCURRENTLY build inside the transaction");
  assert.ok(steps.some((step) => squash(step) === squash(CLOSE_DUPLICATE_OPEN_UPGRADE_REQUESTS_SQL)), "the migration's close is the script's");
  const build = DEVICE_SESSION_KEY_INDEXES.find((spec) => spec.name === NAME);
  assert.ok(build && build.unique && build.table === "computer_upgrade_requests" && build.beforeCreateSql === CLOSE_DUPLICATE_OPEN_UPGRADE_REQUESTS_SQL
    && /CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS/.test(build.createSql) && /WHERE outcome IS NULL/.test(build.createSql));
  assert.ok(POST_MIGRATION_INDEXES.some((spec) => spec.name === NAME && spec.unique && spec.columns.join(",") === "machine_id" && spec.predicate === "(outcome IS NULL)"));
});

test("closes all but the newest open request per machine, then builds the index only on a small table", async () => {
  for (const pad of [0, 4000]) {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE FUNCTION change_log_machine_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
        CREATE TABLE computer_upgrade_requests (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(), machine_id uuid NOT NULL, target_version text NOT NULL,
          requested_at timestamptz NOT NULL, deadline_at timestamptz NOT NULL DEFAULT now(), outcome text, observed_version text,
          reason text, resolved_at timestamptz, auto_retry_result text, pad text);
        CREATE TRIGGER change_log_computer_upgrade_requests AFTER INSERT OR DELETE OR UPDATE OF outcome, resolved_at, observed_version ON computer_upgrade_requests
          FOR EACH ROW EXECUTE FUNCTION change_log_machine_fn();
        INSERT INTO computer_upgrade_requests (id, machine_id, target_version, requested_at, outcome) VALUES
          ('00000000-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '1.0.1', '2026-11-01T00:00:00Z', NULL),
          ('00000000-0000-4000-8000-000000000002', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '1.0.1', '2026-11-01T00:00:16Z', NULL),
          ('00000000-0000-4000-8000-000000000003', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '1.0.0', '2026-10-01T00:00:00Z', 'done'),
          ('00000000-0000-4000-8000-000000000004', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '1.0.1', '2026-11-01T00:00:00Z', NULL);
        INSERT INTO computer_upgrade_requests (machine_id, target_version, requested_at, outcome, pad)
          SELECT gen_random_uuid(), '1.0.0', now(), 'done', repeat('x', 300) FROM generate_series(1, ${pad});`);
      await db.exec("BEGIN");
      for (const step of await migration()) await db.exec(step);
      await db.exec("COMMIT");
      const rows = await db.query<{ id: string; outcome: string | null; reason: string | null; resolved: boolean }>(
        `SELECT id, outcome, reason, resolved_at IS NOT NULL AS resolved FROM computer_upgrade_requests WHERE pad IS NULL ORDER BY id`);
      assert.deepEqual(rows.rows, [
        { id: "00000000-0000-4000-8000-000000000001", outcome: "failed", reason: "duplicate_open_request", resolved: true },
        { id: "00000000-0000-4000-8000-000000000002", outcome: null, reason: null, resolved: false },
        { id: "00000000-0000-4000-8000-000000000003", outcome: "done", reason: null, resolved: false },
        { id: "00000000-0000-4000-8000-000000000004", outcome: null, reason: null, resolved: false },
      ], `${pad} padding rows`);
      const built = await db.query<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE indexname = $1`, [NAME]);
      assert.equal(built.rows.length, pad === 0 ? 1 : 0, `${pad} padding rows`);
      if (pad === 0) {
        assert.match(built.rows[0]!.indexdef, /CREATE UNIQUE INDEX .* \(machine_id\) WHERE \(outcome IS NULL\)/);
        await assert.rejects(() => db.exec(`INSERT INTO computer_upgrade_requests (machine_id, target_version, requested_at) VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '1.0.2', now())`), /duplicate key/);
      }
      const trigger = await db.query<{ def: string }>(`SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgname = 'change_log_computer_upgrade_requests'`);
      assert.match(trigger.rows[0]!.def, /UPDATE OF outcome, resolved_at, observed_version, auto_retry_result, joined_request_id/);
    } finally {
      await db.close();
    }
  }
});
