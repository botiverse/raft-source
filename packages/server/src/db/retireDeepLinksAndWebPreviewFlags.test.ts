import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { getFeatureFlag } from "../services/featureFlagService";
import { openTestApp } from "../test/integration/app";

const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const RETIRED = ["deep_links_v1", "desktop_web_preview_view_v0", "web_preview_v0"];

async function readMigration() {
  const journal = JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ tag: string }>;
  };
  const migrations = journal.entries.filter((entry) => entry.tag.endsWith("_retire_deep_links_and_web_preview_flags"));
  assert.equal(migrations.length, 1);
  return readFile(path.join(DRIZZLE_DIR, `${migrations[0].tag}.sql`), "utf8");
}

async function withFlagTables(present: readonly string[], run: (client: PGlite) => Promise<void>) {
  const client = new PGlite();
  try {
    await client.exec(`
      CREATE TABLE feature_flags (key text PRIMARY KEY);
      CREATE TABLE feature_flag_rules (flag_key text NOT NULL REFERENCES feature_flags(key) ON DELETE CASCADE);
      CREATE TABLE feature_flag_config_versions (scope text PRIMARY KEY, version bigint NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(), updated_by text, last_audit_event_id text);
      INSERT INTO feature_flag_config_versions (scope, version, updated_by, last_audit_event_id)
        VALUES ('global', 41, 'old-writer', 'old-audit');
    `);
    for (const key of [...present, "other_flag"]) {
      await client.query("INSERT INTO feature_flags (key) VALUES ($1)", [key]);
      await client.query("INSERT INTO feature_flag_rules (flag_key) VALUES ($1)", [key]);
    }
    await run(client);
  } finally {
    await client.close();
  }
}

async function applyMigration(client: PGlite, migration: string) {
  await client.exec("BEGIN");
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (statement.trim()) await client.exec(statement);
  }
  await client.exec("COMMIT");
}

test("retiring the three shipped flags removes them and their rules, keeps other flags, moves the version once, and is safe to run twice", async () => {
  const migration = await readMigration();
  await withFlagTables(RETIRED, async (client) => {
    for (const attempt of [1, 2]) {
      await applyMigration(client, migration);
      assert.deepEqual((await client.query("SELECT key FROM feature_flags ORDER BY key")).rows, [{ key: "other_flag" }], `flags after attempt ${attempt}`);
      assert.deepEqual((await client.query("SELECT flag_key FROM feature_flag_rules ORDER BY flag_key")).rows, [{ flag_key: "other_flag" }], `rules after attempt ${attempt}`);
      // Three deleted rows bump the version once, not three times (and the
      // upsert must not touch the same row twice in one statement).
      assert.deepEqual((await client.query("SELECT version::int, updated_by FROM feature_flag_config_versions WHERE scope = 'global'")).rows,
        [{ version: 42, updated_by: "migration:retire-deep-links-and-web-preview" }], `the version moves once, attempt ${attempt}`);
    }
  });
});

test("retiring the three shipped flags works when only some of them exist, and leaves the version alone when none do", async () => {
  const migration = await readMigration();
  await withFlagTables(["web_preview_v0"], async (client) => {
    await applyMigration(client, migration);
    assert.deepEqual((await client.query("SELECT key FROM feature_flags ORDER BY key")).rows, [{ key: "other_flag" }]);
    assert.deepEqual((await client.query("SELECT version::int FROM feature_flag_config_versions WHERE scope = 'global'")).rows, [{ version: 42 }]);
  });
  await withFlagTables([], async (client) => {
    await applyMigration(client, migration);
    assert.deepEqual((await client.query("SELECT version::int, updated_by FROM feature_flag_config_versions WHERE scope = 'global'")).rows,
      [{ version: 41, updated_by: "old-writer" }]);
  });
});

test("a freshly migrated database has none of the three retired flags", async () => {
  const { close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    for (const key of RETIRED) assert.equal(await getFeatureFlag(key), null, key);
  } finally {
    await close();
  }
});
