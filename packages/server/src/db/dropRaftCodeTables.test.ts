import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { getDb } from "./index";
import { openTestApp } from "../test/integration/app";
import { getFeatureFlag } from "../services/featureFlagService";

// Retire Raft Code, step 2 of 2: three foreign-key drops, then the table drop. Found by name, never by number.
const drizzleDir = resolve(import.meta.dirname, "../../drizzle");
const files = readdirSync(drizzleDir).filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort();
const statements = (source: string) => source.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
const find = (suffix: string) => {
  const name = files.find((file) => file.endsWith(suffix));
  assert.ok(name, `the ${suffix} migration exists`);
  return name;
};

test("raft_code_*_fks_drop: each drops only the foreign keys to one table", () => {
  const created = find("_raft_code_sessions.sql");
  const expected: Record<string, string[]> = {
    servers: ["code_handoffs_server_id_servers_id_fk", "code_sessions_server_id_servers_id_fk"],
    daemons: ["code_sessions_machine_id_daemons_id_fk"],
    users: ["code_handoffs_owner_id_users_id_fk", "code_session_seen_user_id_users_id_fk", "code_sessions_owner_id_users_id_fk"],
  };
  for (const [parent, constraints] of Object.entries(expected)) {
    const name = find(`_raft_code_${parent}_fks_drop.sql`);
    assert.ok(created < name, `${name} comes after the tables were created`);
    const sqlText = statements(readFileSync(resolve(drizzleDir, name), "utf8"));
    assert.match(sqlText, /SET LOCAL lock_timeout = '2s'/);
    const dropped = [...sqlText.matchAll(/DROP CONSTRAINT IF EXISTS "(\w+)";/g)].map((match) => match[1]);
    assert.deepEqual(dropped, constraints, `${name} drops exactly the foreign keys to ${parent}`);
    assert.equal([...sqlText.matchAll(/\b(ALTER|DROP|CREATE|UPDATE|DELETE|INSERT)\b/g)].length, constraints.length * 2);
  }
});

test("raft_code_tables_drop: after every foreign-key drop, children first, nothing cascades, and the flag goes too", () => {
  const name = find("_raft_code_tables_drop.sql");
  for (const parent of ["servers", "daemons", "users"]) assert.ok(find(`_raft_code_${parent}_fks_drop.sql`) < name);
  const sqlText = statements(readFileSync(resolve(drizzleDir, name), "utf8"));
  assert.match(sqlText, /SET LOCAL lock_timeout = '2s'/);
  assert.doesNotMatch(sqlText, /CASCADE/, "nothing may depend on these tables");
  assert.match(sqlText, /RAISE EXCEPTION/, "a foreign key the earlier files missed fails the migration");
  const drops = [...sqlText.matchAll(/DROP TABLE IF EXISTS "(\w+)";/g)].map((match) => match[1]);
  assert.deepEqual(drops, ["code_handoffs", "code_session_seen", "code_sessions"]);
  assert.match(sqlText, /DELETE FROM "feature_flags" WHERE "key" = 'raft_code_v0'/);
});

test("a freshly migrated database has no Raft Code tables and no raft_code_v0 flag", async () => {
  const { close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    assert.equal(await getFeatureFlag("raft_code_v0"), null);
    const { rows } = await getDb().execute<{ table_name: string }>(sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ('code_sessions', 'code_session_seen', 'code_handoffs')
    `);
    assert.deepEqual(rows, [], "the code_* tables are dropped");
  } finally {
    await close();
  }
});
