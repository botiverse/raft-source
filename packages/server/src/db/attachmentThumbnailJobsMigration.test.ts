import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// Migration attachment_thumbnail_jobs (#raft-architecture:#75 step 3): one new,
// empty table, its foreign key to attachment_objects and its pending index,
// behind a 2 s lock timeout; nothing touches an existing table's rows.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

test("a bounded lock timeout, then only the new table, its foreign key and its pending index", async () => {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith("_attachment_thumbnail_jobs"));
  assert.ok(entry, "the migration is in the journal");
  const steps = statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
  assertBoundedLockTimeout(steps[0], "attachment thumbnail jobs", { maxMs: 2_000 });
  assert.equal(steps.length, 4);
  assert.match(steps[1]!, /^CREATE TABLE "attachment_thumbnail_jobs" \(/);
  assert.match(steps[2]!, /^ALTER TABLE "attachment_thumbnail_jobs" ADD CONSTRAINT "attachment_thumbnail_jobs_object_id_attachment_objects_id_fk" FOREIGN KEY \("object_id"\) REFERENCES "public"\."attachment_objects"\("id"\) ON DELETE cascade/);
  assert.match(steps[3]!, /^CREATE INDEX "idx_attachment_thumbnail_jobs_pending" ON "attachment_thumbnail_jobs" .*WHERE "attachment_thumbnail_jobs"\."state" = 'pending';$/);
});
