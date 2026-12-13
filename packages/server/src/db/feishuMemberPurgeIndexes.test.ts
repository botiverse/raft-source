import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";

import { dbTest as test } from "../test/integration/dbTest";
import { getDb } from "./index";
import { evaluatePostMigrationIndexes, POST_MIGRATION_INDEXES, readObservedIndexes } from "./postMigrationIndexes";
import { DEVICE_SESSION_KEY_INDEXES } from "../../scripts/device-session-key-indexes";

// Migration feishu_member_purge_indexes (design "飞书 bridge MVP" 6.4, #botiverse-raft-IM-bridge:#72):
// the indexes behind the four RESTRICT keys a Feishu member's delete checks in
// the closed-server purge; without them each check scans its whole fact table.
// Built in the migration only on a small table (by pg_relation_size); a large
// one is left to db:create-device-session-key-indexes (CONCURRENTLY).
const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NAMES = [
  "idx_external_mention_fact_projection",
  "idx_external_reaction_state_projection",
  "idx_external_reaction_fact_projection",
  "idx_external_attachment_source_actor",
];
const SPECS = DEVICE_SESSION_KEY_INDEXES.filter((spec) => NAMES.includes(spec.name));

test("the migration, the create script, the post-migration catalog and db:migrate:deploy describe the same indexes", async () => {
  assert.equal(SPECS.length, NAMES.length);
  const entries = (JSON.parse(await readFile(path.join(SERVER_ROOT, "drizzle", "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const tag = entries.find((entry) => entry.tag.endsWith("_feishu_member_purge_indexes"))?.tag;
  assert.ok(tag, "the migration is in the journal");
  const migration = await readFile(path.join(SERVER_ROOT, "drizzle", `${tag}.sql`), "utf8");
  assert.match(migration, /SET LOCAL lock_timeout = '2s'/u);
  assert.match(migration, /SET LOCAL statement_timeout = '30s'/u);
  for (const spec of SPECS) {
    assert.match(spec.createSql, new RegExp(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${spec.name}"`));
    // Only behind the physical-size check: a large table is never indexed without CONCURRENTLY.
    assert.match(migration, new RegExp(`IF pg_relation_size\\('public\\.${spec.table}'::regclass\\) <= 1048576 THEN\\s+CREATE INDEX IF NOT EXISTS "${spec.name}"`, "u"));
    assert.deepEqual(POST_MIGRATION_INDEXES.find((entry) => entry.name === spec.name), {
      name: spec.name,
      table: spec.table,
      columns: spec.columns,
      unique: spec.unique,
      predicate: spec.predicate,
      createScript: "db:create-device-session-key-indexes",
    });
  }
  const pkg = JSON.parse(await readFile(path.join(SERVER_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const deploy = pkg.scripts["db:migrate:deploy"]!;
  const migrate = deploy.indexOf("scripts/migrate-deploy.ts");
  const create = deploy.indexOf("scripts/create-device-session-key-indexes.ts");
  const verify = deploy.indexOf("scripts/verify-post-migration-indexes.ts");
  assert.ok(migrate >= 0 && create > migrate && verify > create, deploy);
});

test("on a migrated (small) database the migration built them, and the delete's key checks can use them", async ({ db: _db }) => {
  // The test database speaks drizzle, not pg.Pool: inline the one array parameter.
  const query = async (text: string, values?: unknown[]) => {
    const tables = (values?.[0] ?? []) as string[];
    const inlined = text.replace("$1::text[]", `ARRAY[${tables.map((table) => `'${table}'`).join(",")}]::text[]`);
    const result = await getDb().execute(sql.raw(inlined));
    return { rows: result.rows as Record<string, unknown>[] };
  };
  const catalog = POST_MIGRATION_INDEXES.filter((entry) => NAMES.includes(entry.name));
  assert.equal(catalog.length, NAMES.length);
  for (const state of evaluatePostMigrationIndexes(await readObservedIndexes(query, catalog), catalog)) {
    assert.equal(state.state, "ok", `${state.spec.name} is built and valid`);
  }
  // A RESTRICT check runs `... WHERE <col> = $1`; with seq scans priced out, the plan must pick the index.
  const projectionId = randomUUID();
  for (const spec of SPECS) {
    const text = await getDb().transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL enable_seqscan = off"));
      const plan = await tx.execute(sql.raw(`EXPLAIN SELECT 1 FROM "${spec.table}" WHERE "${spec.columns[0]}" = '${projectionId}'`));
      return plan.rows.map((row) => Object.values(row as Record<string, unknown>)[0]).join("\n");
    });
    assert.match(text, new RegExp(spec.name), text);
  }
});
