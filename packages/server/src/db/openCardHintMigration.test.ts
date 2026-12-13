import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";
import { DEVICE_SESSION_KEY_INDEXES } from "../../scripts/device-session-key-indexes";
import { POST_MIGRATION_INDEXES } from "./postMigrationIndexes";

// Migration open_card_hint (flag open_card_hint_v0): a nullable
// action_cards.open_card_hint_at (catalog only), the partial index the send
// path probes, and the flag's row, default off. The index is built in the
// migration only on a small table (by pg_relation_size); production's is left
// to db:create-device-session-key-indexes (CONCURRENTLY) and the
// post-migration index guard. That the migrated database has it valid and that
// a probe by the person asked uses it is deviceSessionKeyIndexes.test.ts.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const NAME = "idx_action_cards_open_question_unhinted";

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

test("adds the column, builds the index only inside the size guard, under bounded timeouts; the flag row is default off", async () => {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith("_open_card_hint"));
  assert.ok(entry, "the migration is in the journal");
  const steps = statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
  assert.equal(steps.length, 5);
  assertBoundedLockTimeout(steps[0], "open card hint", { maxMs: 2_000 });
  assert.equal(steps[1], "SET LOCAL statement_timeout = '30s';");
  assert.equal(steps[2], `ALTER TABLE "action_cards" ADD COLUMN IF NOT EXISTS "open_card_hint_at" timestamp with time zone;`, "nullable, no default: catalog only");
  const body = steps[3]!;
  assert.ok(!/CREATE INDEX CONCURRENTLY/i.test(body), "no CONCURRENTLY inside the migration's transaction");
  assert.match(body, /IF pg_relation_size\('public\.action_cards'::regclass\) <= 1048576 THEN/);
  assert.match(body, new RegExp(`CREATE INDEX IF NOT EXISTS "${NAME}"`));
  // Only open question cards not hinted yet are in it.
  assert.match(body, /WHERE state = 'prepared' AND action_type = 'question:ask' AND open_card_hint_at IS NULL;/);
  const build = DEVICE_SESSION_KEY_INDEXES.find((spec) => spec.name === NAME);
  assert.ok(build && !build.unique && /CONCURRENTLY/.test(build.createSql), "built CONCURRENTLY on a large table");
  assert.equal(build.requiredColumn, "open_card_hint_at", "nothing to build on a database without the column");
  assert.ok(POST_MIGRATION_INDEXES.some((spec) => spec.name === NAME && spec.predicate === build.predicate && spec.keys === build.keys), "checked after every deploy");
  // The flag: server-scoped, off unless a rule turns it on.
  const flag = steps[4]!.replace(/\s+/g, " ");
  assert.match(flag, /INSERT INTO "feature_flags" .* VALUES \( 'open_card_hint_v0', '.*', true, false, 'server', false, NULL, 'open_card_hint_v0' \) ON CONFLICT \("key"\) DO NOTHING;/);
});
