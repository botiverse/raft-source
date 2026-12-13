import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// Retire oauth_clients.client_secret (#proj-stamp:#177), step 2 of 2:
// drop_oauth_client_secret. Found by name, never by number (numbers change on
// renumber).
const drizzleDir = resolve(import.meta.dirname, "../../drizzle");
const files = readdirSync(drizzleDir).filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort();
const read = (name: string) => readFileSync(resolve(drizzleDir, name), "utf8");
const statements = (source: string) => source.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
const namesColumn = (sql: string) => /(?<![a-z_])client_secret(?![a-z_])/i.test(sql);

test("drop_oauth_client_secret: one catalog-only drop, after the column stopped being declared", () => {
  const migrationName = files.find((name) => name.endsWith("_drop_oauth_client_secret.sql"));
  assert.ok(migrationName, "the drop_oauth_client_secret migration exists");
  const undeclared = files.find((name) => name.endsWith("_oauth_client_secret_undeclared.sql"));
  assert.ok(undeclared && undeclared < migrationName, "the drop comes after the column stopped being declared");
  const source = read(migrationName);
  const sql = statements(source);
  assert.match(sql, /SET LOCAL lock_timeout = '2s'/, "fail fast; the deploy runner retries a lock timeout");
  assert.match(source, /-- schema-snapshot: unchanged/);
  assert.match(sql, /ALTER TABLE "oauth_clients" DROP COLUMN IF EXISTS "client_secret";/);
  assert.doesNotMatch(sql, /CASCADE/, "nothing may depend on the column by now");
  assert.equal([...sql.matchAll(/\b(ALTER|DROP|CREATE|UPDATE|DELETE|INSERT|GRANT|REVOKE)\b/g)].length, 2, "ALTER TABLE ... DROP COLUMN and nothing else");

  // Only the migration that added the column names it in SQL: no trigger, view,
  // function, grant or constraint depends on it, so the drop needs no CASCADE.
  const earlierNaming = files.slice(0, files.indexOf(migrationName))
    .filter((name) => namesColumn(statements(read(name))));
  assert.equal(earlierNaming.length, 1, `migrations naming client_secret: ${earlierNaming.join(", ")}`);
  assert.match(statements(read(earlierNaming[0]!)), /ALTER TABLE "oauth_clients" ADD COLUMN "client_secret" text;/);
});

test("drop_oauth_client_secret: neither the schema nor the latest snapshot declares the column", () => {
  const schema = readFileSync(resolve(import.meta.dirname, "schema.ts"), "utf8");
  assert.doesNotMatch(schema, /text\("client_secret"\)/);
  const metaDir = resolve(drizzleDir, "meta");
  const newest = readdirSync(metaDir).filter((name) => /^\d+_snapshot\.json$/.test(name)).sort().at(-1);
  assert.ok(newest, "a Drizzle snapshot");
  const snapshot = JSON.parse(readFileSync(resolve(metaDir, newest), "utf8")) as {
    tables: Record<string, { columns: Record<string, unknown> }>;
  };
  const columns = snapshot.tables["public.oauth_clients"]?.columns;
  assert.ok(columns, "oauth_clients is in the snapshot");
  assert.ok("client_secret_hash" in columns);
  assert.ok(!("client_secret" in columns));
});
