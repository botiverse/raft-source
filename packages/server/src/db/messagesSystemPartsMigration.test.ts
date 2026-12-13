import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// messages.system_parts (message format slice 2): a nullable column with no default on a hot table,
// so the ADD COLUMN is a catalog change (no rewrite, no scan) under a 2 s lock wait. Nothing else:
// no backfill, no index, no constraint, and no change to slock_rw_publication, whose column list for
// messages does not get the column (RisingWave's tables stay as they are).
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");

test("one catalog-only ADD COLUMN under a bounded lock wait; no backfill and no publication change", async () => {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith("_messages_system_parts"));
  assert.ok(entry, "the migration is in the journal");
  const sqlText = await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8");
  const steps = sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
  assert.equal(steps.length, 2);
  assertBoundedLockTimeout(steps[0], "messages.system_parts", { maxMs: 2_000 });
  assert.equal(steps[1], `ALTER TABLE "messages" ADD COLUMN "system_parts" jsonb;`);
  assert.doesNotMatch(steps.join("\n"), /\b(?:UPDATE|PUBLICATION|DEFAULT|NOT NULL|INDEX|CONSTRAINT)\b/i);
});
