import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { ServerId } from "@botiverse/raft-shared";
import { dbTest as test } from "../test/integration/dbTest";
import { getDb } from "./index";
import { MENTION_DELIVERY_AGENT_INDEX } from "./mentionDeliveryAgentIndexContract";
import { POST_MIGRATION_INDEXES } from "./postMigrationIndexes";
import { closedServerPurgeRowDeletes } from "../services/closedServerPurgeClassification";
import { closedServerPurgeRowScope } from "../services/closedServerPurgeFinish";

// The closed-server purge scopes mention_delivery_occurrences by the server's
// agents (task #55). The table is large and hot in production, so migration
// mention_delivery_occurrences_agent_index is SELECT 1 and db:migrate:deploy
// builds the index CONCURRENTLY before the post-migration index guard checks it.
const SERVER_ROOT = path.resolve(import.meta.dirname, "../..");
const DRIZZLE_DIR = path.join(SERVER_ROOT, "drizzle");
const spec = MENTION_DELIVERY_AGENT_INDEX;

function executableStatements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

test("the migration builds nothing under the migrator's transaction", async () => {
  const files = (await readdir(DRIZZLE_DIR)).filter((file) => file.endsWith("_mention_delivery_occurrences_agent_index.sql"));
  assert.equal(files.length, 1, files.join(", "));
  const sqlText = await readFile(path.join(DRIZZLE_DIR, files[0]!), "utf8");
  assert.deepEqual(executableStatements(sqlText), ["SELECT 1;"]);
  for (const file of (await readdir(DRIZZLE_DIR)).filter((name) => name.endsWith(".sql"))) {
    const statements = executableStatements(await readFile(path.join(DRIZZLE_DIR, file), "utf8")).join("\n");
    assert.doesNotMatch(statements, new RegExp(`"${spec.name}"`), file);
  }
});

test("the create script, the post-migration catalog and db:migrate:deploy describe the same index", async () => {
  assert.match(spec.createSql, new RegExp(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${spec.name}"`));
  assert.deepEqual(POST_MIGRATION_INDEXES.find((entry) => entry.name === spec.name), {
    name: spec.name,
    table: spec.table,
    columns: spec.columns,
    unique: spec.unique,
    predicate: spec.predicate,
    createScript: "db:create-mention-delivery-agent-index",
  });
  const pkg = JSON.parse(await readFile(path.join(SERVER_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts["db:create-mention-delivery-agent-index"]!, /scripts\/create-mention-delivery-agent-index\.ts$/);
  const deploy = pkg.scripts["db:migrate:deploy"]!;
  const migrate = deploy.indexOf("scripts/migrate-deploy.ts");
  const create = deploy.indexOf("scripts/create-mention-delivery-agent-index.ts");
  const verify = deploy.indexOf("scripts/verify-post-migration-indexes.ts");
  assert.ok(migrate >= 0 && create > migrate && verify > create, deploy);
});

test("the purge's row scope for mention_delivery_occurrences looks rows up through the agent index", async ({ db }) => {
  void db;
  const entry = closedServerPurgeRowDeletes().find((candidate) => candidate.table === spec.table);
  assert.ok(entry?.agentKey, "mention_delivery_occurrences is scoped by the server's agents");
  await getDb().execute(sql.raw(spec.createSql.replace(" CONCURRENTLY", "")));
  const query = getDb().select({ one: sql`1` }).from(sql`${sql.identifier(spec.table)} t`)
    .where(closedServerPurgeRowScope(entry, randomUUID() as ServerId, [])).toSQL();
  const client = (getDb() as unknown as { $client: { query: (q: string, p?: unknown[]) => Promise<{ rows: Array<Record<string, string>> }> } }).$client;
  await client.query("SET enable_seqscan = off");
  try {
    const plan = await client.query(`EXPLAIN ${query.sql}`, query.params);
    const text = plan.rows.map((row) => Object.values(row)[0]).join("\n");
    assert.match(text, new RegExp(spec.name), text);
  } finally {
    await client.query("RESET enable_seqscan");
  }
});
