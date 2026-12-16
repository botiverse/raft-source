import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import type { Database } from "./index";
import {
  CHANGE_LOG_MESSAGE_INDEX,
  CHANGE_LOG_PARTITIONS_WITHOUT_MESSAGE_INDEX_SQL,
  ensureChangeLogMessageIndex,
} from "./changeLogMessageIndex";
import { evaluatePostMigrationIndexes, readObservedIndexes, POST_MIGRATION_INDEXES } from "./postMigrationIndexes";

// change_log_message_xid_idx on the partitioned change_log (#triage:#853;
// src/db/changeLogMessageIndex.ts): the migration builds it on small
// partitions; the create script builds the rest CONCURRENTLY and attaches
// them; partitions change_log_maintain attaches later get it from the ATTACH.

type Db = { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Record<string, unknown>[] }> };

const query = (db: Db) => (text: string) => db.execute(sql.raw(text));

async function parentValid(db: Db): Promise<boolean> {
  const rows = (await db.execute(sql`
    SELECT x.indisvalid AS valid FROM pg_index x WHERE x.indexrelid = ${`public.${CHANGE_LOG_MESSAGE_INDEX.name}`}::regclass`)).rows;
  return rows[0]?.valid === true;
}

async function missing(db: Db): Promise<string[]> {
  return (await query(db)(CHANGE_LOG_PARTITIONS_WITHOUT_MESSAGE_INDEX_SQL)).rows.map((row) => String(row.partition));
}

async function postMigrationState(db: Database) {
  const spec = POST_MIGRATION_INDEXES.find((entry) => entry.name === CHANGE_LOG_MESSAGE_INDEX.name)!;
  // readObservedIndexes binds the table list as $1.
  const observed = await readObservedIndexes((text, values) => {
    const [before, after] = text.split("$1");
    return db.execute(sql.join([sql.raw(before!), sql`${`{${(values![0] as string[]).join(",")}}`}`, sql.raw(after!)]));
  }, [spec]);
  return evaluatePostMigrationIndexes(observed, [spec])[0]!.state;
}

test("after the migrations every change_log partition has its index attached, and the parent is valid", async ({ db }) => {
  assert.deepEqual(await missing(db), []);
  assert.equal(await parentValid(db), true);
  assert.equal(await postMigrationState(db), "ok");
});

test("from a parent made ON ONLY (production after the migration), the create script builds and attaches every partition's index", async ({ db }) => {
  await db.execute(sql.raw(`DROP INDEX public.${CHANGE_LOG_MESSAGE_INDEX.name}`));
  await db.execute(sql.raw(`CREATE INDEX ${CHANGE_LOG_MESSAGE_INDEX.name} ON ONLY public.change_log (entity_id, xid) WHERE entity = 'message'`));
  const before = await missing(db);
  assert.ok(before.length > 0);
  assert.equal(await parentValid(db), false, "ON ONLY: invalid until every partition's index is attached");
  assert.equal(await postMigrationState(db), "invalid", "the post-migration guard reports it");

  const outcome = await ensureChangeLogMessageIndex(query(db));
  assert.deepEqual(outcome.built.sort(), before.sort());
  assert.deepEqual(outcome.skipped, []);
  assert.equal(outcome.valid, true);
  assert.deepEqual(await missing(db), []);
  assert.equal(await postMigrationState(db), "ok");

  const again = await ensureChangeLogMessageIndex(query(db));
  assert.deepEqual(again, { built: [], skipped: [], valid: true }, "a rerun has nothing to do");
});

test("a partition change_log_maintain creates ahead gets the index attached by its ATTACH", async ({ db }) => {
  // The last day created ahead is empty: drop it, and the next run creates it again (CREATE TABLE ... LIKE, then ATTACH).
  const last = String((await db.execute(sql`
    SELECT max(c.relname) AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.change_log'::regclass AND c.relname ~ '^change_log_p[0-9]{8}$'`)).rows[0]!.name);
  await db.execute(sql.raw(`DROP TABLE public.${last}`));
  const created = (await db.execute(sql`SELECT action, partition_name FROM public.change_log_maintain(14, 8, false)`)).rows
    .filter((row) => row.action === "created").map((row) => String(row.partition_name));
  assert.deepEqual(created, [last], "the dropped day was created again");
  assert.deepEqual(await missing(db), []);
  assert.equal(await parentValid(db), true);
  // The ATTACH built a real index on the new partition, usable for the arm's probe.
  const definitions = (await db.execute(sql`
    SELECT pg_get_indexdef(ii.inhrelid) AS def FROM pg_inherits ii
    JOIN pg_index x ON x.indexrelid = ii.inhrelid
    WHERE ii.inhparent = ${`public.${CHANGE_LOG_MESSAGE_INDEX.name}`}::regclass AND x.indrelid = ${`public.${created.at(-1)}`}::regclass`)).rows;
  assert.equal(definitions.length, 1);
  assert.match(String(definitions[0]!.def), /\(entity_id, xid\) WHERE \(entity = 'message'::text\)/);
});

test("db:migrate:deploy runs the create script after the migrations and before the post-migration guard", async () => {
  const pkg = JSON.parse(await readFile(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts["db:create-change-log-message-index"]!, /scripts\/create-change-log-message-index\.ts$/);
  const deploy = pkg.scripts["db:migrate:deploy"]!;
  const migrate = deploy.indexOf("scripts/migrate-deploy.ts");
  const create = deploy.indexOf("scripts/create-change-log-message-index.ts");
  const verify = deploy.indexOf("scripts/verify-post-migration-indexes.ts");
  assert.ok(migrate >= 0 && create > migrate && verify > create, deploy);
});
