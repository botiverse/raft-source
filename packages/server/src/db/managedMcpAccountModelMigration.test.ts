import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// #wg-apps-ux:#61: the MCP account model's three tables and their triggers (migration
// *_mcp_account_model). Applied on PGlite over the columns the triggers read.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

async function migration(suffix: string): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith(suffix));
  assert.ok(entry, `${suffix} is in the journal`);
  return statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
}

const SUFFIX = "_mcp_account_model";
const u = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const s = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const g = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const a = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const c = (n: number) => `50000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function migrated(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE "users" ("id" uuid PRIMARY KEY);
    CREATE TABLE "servers" ("id" uuid PRIMARY KEY);
    CREATE TABLE "agents" ("id" uuid PRIMARY KEY, "server_id" uuid NOT NULL REFERENCES "servers"("id"));
    CREATE TABLE "managed_mcp_servers" ("id" uuid PRIMARY KEY, "server_id" uuid NOT NULL REFERENCES "servers"("id"));
    CREATE TABLE "managed_mcp_credentials" (
      "id" uuid PRIMARY KEY, "server_id" uuid NOT NULL, "mcp_server_id" uuid NOT NULL REFERENCES "managed_mcp_servers"("id") ON DELETE CASCADE,
      "owner_kind" text NOT NULL DEFAULT 'shared', "owner_user_id" uuid REFERENCES "users"("id") ON DELETE CASCADE
    );
    -- 1 Alice, 2 Bob. Server 1 has Apps 1 and 2, Server 2 has App 3.
    INSERT INTO "users" VALUES ('${u(1)}'), ('${u(2)}');
    INSERT INTO "servers" VALUES ('${s(1)}'), ('${s(2)}');
    INSERT INTO "agents" VALUES ('${g(1)}', '${s(1)}'), ('${g(2)}', '${s(1)}'), ('${g(3)}', '${s(2)}');
    INSERT INTO "managed_mcp_servers" VALUES ('${a(1)}', '${s(1)}'), ('${a(2)}', '${s(1)}'), ('${a(3)}', '${s(2)}');
    INSERT INTO "managed_mcp_credentials" VALUES
      ('${c(1)}', '${s(1)}', '${a(1)}', 'shared', NULL),
      ('${c(2)}', '${s(1)}', '${a(1)}', 'shared', NULL),
      ('${c(3)}', '${s(1)}', '${a(1)}', 'personal', '${u(1)}'),
      ('${c(4)}', '${s(1)}', '${a(1)}', 'personal', '${u(1)}'),
      ('${c(5)}', '${s(1)}', '${a(2)}', 'shared', NULL),
      ('${c(6)}', '${s(2)}', '${a(3)}', 'shared', NULL);
  `);
  for (const step of await migration(SUFFIX)) {
    // SET LOCAL outside a transaction only warns on PGlite.
    await db.exec(step);
  }
  return db;
}

async function refused(db: PGlite, sqlText: string, constraint: RegExp): Promise<void> {
  await assert.rejects(db.exec(sqlText), (error: Error) => constraint.test(`${error.message} ${(error as { constraint?: string }).constraint ?? ""}`));
}

test("a bounded lock wait first, and the keys to servers, agents and users last", async () => {
  const steps = await migration(SUFFIX);
  assertBoundedLockTimeout(steps[0], "MCP account model", { maxMs: 2_000 });
  const firstHot = steps.findIndex((step) => /REFERENCES "public"\."(users|agents|servers)"/.test(step));
  assert.ok(firstHot > 0);
  assert.ok(steps.slice(firstHot).every((step) => /REFERENCES "public"\."(users|agents|servers)"/.test(step)), "nothing after the first hot key but hot keys");
  assert.equal(steps.filter((step) => /REFERENCES "public"\."(users|agents|servers)"/.test(step)).length, 8);
});

test("⭐ at most one shared account per App and one personal account per person per App", async () => {
  const db = await migrated();
  try {
    await db.exec(`INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id")
      VALUES (gen_random_uuid(), '${s(1)}', '${a(1)}', 'shared', NULL, '${c(1)}')`);
    await refused(db, `INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id")
      VALUES (gen_random_uuid(), '${s(1)}', '${a(1)}', 'shared', NULL, '${c(2)}')`, /idx_managed_mcp_app_accounts_shared/);
    await db.exec(`INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id")
      VALUES (gen_random_uuid(), '${s(1)}', '${a(1)}', 'personal', '${u(1)}', '${c(3)}')`);
    await refused(db, `INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id")
      VALUES (gen_random_uuid(), '${s(1)}', '${a(1)}', 'personal', '${u(1)}', '${c(4)}')`, /idx_managed_mcp_app_accounts_personal/);
  } finally {
    await db.close();
  }
});

test("⭐ an account names a Connection of its own App and Server, with the same kind and owner", async () => {
  const db = await migrated();
  try {
    const insert = (kind: string, owner: string | null, connection: string, app = a(1), server = s(1)) =>
      `INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id")
        VALUES (gen_random_uuid(), '${server}', '${app}', '${kind}', ${owner ? `'${owner}'` : "NULL"}, '${connection}')`;
    await refused(db, insert("personal", u(1), c(1)), /managed_mcp_app_accounts_guard/); // a shared Connection
    await refused(db, insert("shared", null, c(3)), /managed_mcp_app_accounts_guard/); // a personal one
    await refused(db, insert("personal", u(2), c(3)), /managed_mcp_app_accounts_guard/); // Alice's, as Bob's
    await refused(db, insert("shared", null, c(5)), /managed_mcp_app_accounts_guard/); // App 2's, on App 1
    await refused(db, insert("shared", null, c(6), a(3), s(1)), /managed_mcp_app_accounts_guard/); // another Server's
    await refused(db, insert("shared", u(1), c(1)), /managed_mcp_app_accounts_(guard|kind_owner)/);
    await db.exec(insert("shared", null, c(1)));
    await refused(db, `UPDATE "managed_mcp_app_accounts" SET "connection_id" = '${c(5)}'`, /managed_mcp_app_accounts_guard/);
  } finally {
    await db.close();
  }
});

test("⭐ an account and its Connection go together: deleting either deletes both", async () => {
  const db = await migrated();
  try {
    await db.exec(`INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id") VALUES
      (gen_random_uuid(), '${s(1)}', '${a(1)}', 'shared', NULL, '${c(1)}'),
      (gen_random_uuid(), '${s(1)}', '${a(1)}', 'personal', '${u(1)}', '${c(3)}')`);
    const credentials = async () => (await db.query<{ id: string }>(`SELECT "id" FROM "managed_mcp_credentials" ORDER BY "id"`)).rows.map((row) => row.id);
    const accounts = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM "managed_mcp_app_accounts"`)).rows[0]!.n;

    // Removing (or replacing) the shared account: its secret goes in the same statement.
    await db.exec(`DELETE FROM "managed_mcp_app_accounts" WHERE "kind" = 'shared'`);
    assert.deepEqual(await credentials(), [c(2), c(3), c(4), c(5), c(6)]);
    // Deleting the person: the account and its Connection go.
    await db.exec(`DELETE FROM "users" WHERE "id" = '${u(1)}'`);
    assert.equal(await accounts(), 0);
    assert.deepEqual(await credentials(), [c(2), c(5), c(6)]);
    // Deleting a Connection an account names cascades to the account.
    await db.exec(`INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id")
      VALUES (gen_random_uuid(), '${s(1)}', '${a(2)}', 'shared', NULL, '${c(5)}')`);
    await db.exec(`DELETE FROM "managed_mcp_credentials" WHERE "id" = '${c(5)}'`);
    assert.equal(await accounts(), 0);
    // Only a transaction that says it unlinks (the backfill, the old writes' mirror) keeps the Connection.
    await db.exec(`INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id")
      VALUES (gen_random_uuid(), '${s(1)}', '${a(1)}', 'shared', NULL, '${c(2)}')`);
    await db.exec(`BEGIN; SET LOCAL raft.mcp_account_unlink_only = 'on'; DELETE FROM "managed_mcp_app_accounts"; COMMIT;`);
    assert.equal(await accounts(), 0);
    assert.deepEqual(await credentials(), [c(2), c(6)]);
  } finally {
    await db.close();
  }
});

test("⭐ a Connection an account or a legacy pin names can't move to another App or Server", async () => {
  const db = await migrated();
  try {
    await db.exec(`INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id")
      VALUES (gen_random_uuid(), '${s(1)}', '${a(1)}', 'shared', NULL, '${c(1)}')`);
    await db.exec(`INSERT INTO "managed_mcp_legacy_shared_pins" ("server_id", "agent_id", "mcp_server_id", "connection_id")
      VALUES ('${s(1)}', '${g(1)}', '${a(1)}', '${c(2)}')`);
    await refused(db, `UPDATE "managed_mcp_credentials" SET "mcp_server_id" = '${a(2)}' WHERE "id" = '${c(1)}'`, /managed_mcp_credentials_account_fence/);
    await refused(db, `UPDATE "managed_mcp_credentials" SET "mcp_server_id" = '${a(2)}' WHERE "id" = '${c(2)}'`, /managed_mcp_credentials_account_fence/);
    await refused(db, `UPDATE "managed_mcp_credentials" SET "server_id" = '${s(2)}' WHERE "id" = '${c(1)}'`, /managed_mcp_credentials_account_fence/);
    // A Connection nothing names is untouched by the fence.
    await db.exec(`UPDATE "managed_mcp_credentials" SET "mcp_server_id" = '${a(2)}' WHERE "id" = '${c(4)}'`);
  } finally {
    await db.close();
  }
});

test("⭐ exclusions and legacy pins stay on one Server; a legacy pin names a shared Connection of its App", async () => {
  const db = await migrated();
  try {
    await db.exec(`INSERT INTO "managed_mcp_app_exclusions" ("server_id", "mcp_server_id", "agent_id", "source") VALUES ('${s(1)}', '${a(1)}', '${g(1)}', 'admin')`);
    await refused(db, `INSERT INTO "managed_mcp_app_exclusions" ("server_id", "mcp_server_id", "agent_id", "source") VALUES ('${s(1)}', '${a(1)}', '${g(3)}', 'admin')`, /managed_mcp_app_exclusions_guard/);
    await refused(db, `INSERT INTO "managed_mcp_app_exclusions" ("server_id", "mcp_server_id", "agent_id", "source") VALUES ('${s(2)}', '${a(1)}', '${g(3)}', 'admin')`, /managed_mcp_app_exclusions_guard/);
    await refused(db, `INSERT INTO "managed_mcp_app_exclusions" ("server_id", "mcp_server_id", "agent_id", "source") VALUES ('${s(1)}', '${a(2)}', '${g(1)}', 'someone')`, /managed_mcp_app_exclusions_source_valid/);
    await refused(db, `INSERT INTO "managed_mcp_legacy_shared_pins" ("server_id", "agent_id", "mcp_server_id", "connection_id") VALUES ('${s(1)}', '${g(1)}', '${a(1)}', '${c(3)}')`, /managed_mcp_legacy_shared_pins_guard/);
    await refused(db, `INSERT INTO "managed_mcp_legacy_shared_pins" ("server_id", "agent_id", "mcp_server_id", "connection_id") VALUES ('${s(1)}', '${g(1)}', '${a(1)}', '${c(5)}')`, /managed_mcp_legacy_shared_pins_guard/);
    await refused(db, `INSERT INTO "managed_mcp_legacy_shared_pins" ("server_id", "agent_id", "mcp_server_id", "connection_id") VALUES ('${s(1)}', '${g(3)}', '${a(1)}', '${c(2)}')`, /managed_mcp_legacy_shared_pins_guard/);
  } finally {
    await db.close();
  }
});

test("⭐ *_mcp_exclusion_setter: a bounded lock wait; the creator's old switch keeps creator_excluded; 'creator' is a source", async () => {
  const steps = await migration("_mcp_exclusion_setter");
  assertBoundedLockTimeout(steps[0], "MCP exclusion setter", { maxMs: 2_000 });
  const db = await migrated();
  try {
    await db.exec(`INSERT INTO "managed_mcp_app_exclusions" ("server_id", "mcp_server_id", "agent_id", "source") VALUES
      ('${s(1)}', '${a(1)}', '${g(1)}', 'migrated_disabled'), ('${s(1)}', '${a(1)}', '${g(2)}', 'admin')`);
    for (const step of steps) await db.exec(step);
    const rows = await db.query<{ agent_id: string; creator_excluded: boolean }>(`SELECT "agent_id", "creator_excluded" FROM "managed_mcp_app_exclusions" ORDER BY "agent_id"`);
    assert.deepEqual(rows.rows.map((row) => [row.agent_id, row.creator_excluded]), [[g(1), true], [g(2), false]]);
    await db.exec(`INSERT INTO "managed_mcp_app_exclusions" ("server_id", "mcp_server_id", "agent_id", "source", "creator_excluded") VALUES ('${s(1)}', '${a(2)}', '${g(1)}', 'creator', true)`);
    await refused(db, `INSERT INTO "managed_mcp_app_exclusions" ("server_id", "mcp_server_id", "agent_id", "source") VALUES ('${s(1)}', '${a(2)}', '${g(2)}', 'someone')`, /managed_mcp_app_exclusions_source_valid/);
  } finally {
    await db.close();
  }
});

/** 0879, then *_mcp_exclusion_setter, then *_mcp_shared_accounts_default (#61 round 2). */
async function migratedRound2(before?: (db: PGlite) => Promise<void>): Promise<PGlite> {
  const db = await migrated();
  for (const step of await migration("_mcp_exclusion_setter")) await db.exec(step);
  await before?.(db);
  for (const step of await migration("_mcp_shared_accounts_default")) await db.exec(step);
  return db;
}

const accountInsert = (id: string, kind: string, owner: string | null, connection: string, app = a(1), server = s(1)) =>
  `INSERT INTO "managed_mcp_app_accounts" ("id", "server_id", "mcp_server_id", "kind", "owner_user_id", "connection_id")
    VALUES ('${id}', '${server}', '${app}', '${kind}', ${owner ? `'${owner}'` : "NULL"}, '${connection}')`;
const acc = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("*_mcp_shared_accounts_default: a bounded lock wait, the default index before the old one goes, hot keys last", async () => {
  const steps = await migration("_mcp_shared_accounts_default");
  assertBoundedLockTimeout(steps[0], "MCP shared accounts default", { maxMs: 2_000 });
  const created = steps.findIndex((step) => step.includes(`CREATE UNIQUE INDEX "idx_managed_mcp_app_accounts_default"`));
  const dropped = steps.findIndex((step) => step.includes(`DROP INDEX "idx_managed_mcp_app_accounts_shared"`));
  const backfilled = steps.findIndex((step) => step.startsWith(`UPDATE "managed_mcp_app_accounts" SET "is_default" = true`));
  assert.ok(backfilled > 0 && backfilled < created && created < dropped, "add, backfill, new index, then drop the old one");
  const firstHot = steps.findIndex((step) => /REFERENCES "public"\."(users|agents|servers)"/.test(step));
  assert.ok(firstHot > dropped);
  assert.ok(steps.slice(firstHot).every((step) => /REFERENCES "public"\."(users|agents|servers)"/.test(step)), "nothing after the first hot key but hot keys");
});

test("⭐ *_mcp_shared_accounts_default: today's shared account becomes the default; several shared accounts, at most one default", async () => {
  const db = await migratedRound2(async (before) => {
    await before.exec(accountInsert(acc(1), "shared", null, c(1)));
    await before.exec(accountInsert(acc(3), "personal", u(1), c(3)));
  });
  try {
    const rows = await db.query<{ id: string; is_default: boolean }>(`SELECT "id", "is_default" FROM "managed_mcp_app_accounts" ORDER BY "id"`);
    assert.deepEqual(rows.rows.map((row) => [row.id, row.is_default]), [[acc(1), true], [acc(3), false]]);
    // A second shared account on the same App: allowed now, not as a second default.
    await db.exec(accountInsert(acc(2), "shared", null, c(2)));
    await refused(db, `UPDATE "managed_mcp_app_accounts" SET "is_default" = true WHERE "id" = '${acc(2)}'`, /idx_managed_mcp_app_accounts_default/);
    await refused(db, `UPDATE "managed_mcp_app_accounts" SET "is_default" = true WHERE "id" = '${acc(3)}'`, /managed_mcp_app_accounts_default_shared|idx_managed_mcp_app_accounts_default/);
    // No default at all is allowed; then another one may become it.
    await db.exec(`UPDATE "managed_mcp_app_accounts" SET "is_default" = false WHERE "id" = '${acc(1)}'`);
    await db.exec(`UPDATE "managed_mcp_app_accounts" SET "is_default" = true WHERE "id" = '${acc(2)}'`);
    // Still one personal account per person per App.
    await refused(db, accountInsert(acc(4), "personal", u(1), c(4)), /idx_managed_mcp_app_accounts_personal/);
  } finally {
    await db.close();
  }
});

test("⭐ *_mcp_shared_accounts_default: an Agent is named on one non-default shared account of its App and Server", async () => {
  const db = await migratedRound2();
  try {
    await db.exec(`UPDATE "managed_mcp_credentials" SET "owner_kind" = 'shared' WHERE "id" = '${c(5)}'`);
    await db.exec(accountInsert(acc(1), "shared", null, c(1)));
    await db.exec(`UPDATE "managed_mcp_app_accounts" SET "is_default" = true WHERE "id" = '${acc(1)}'`);
    await db.exec(accountInsert(acc(2), "shared", null, c(2)));
    await db.exec(accountInsert(acc(3), "personal", u(1), c(3)));
    await db.exec(accountInsert(acc(5), "shared", null, c(5), a(2)));
    const name = (agent: string, account: string, app = a(1), server = s(1)) =>
      `INSERT INTO "managed_mcp_shared_account_agents" ("server_id", "mcp_server_id", "agent_id", "account_id") VALUES ('${server}', '${app}', '${agent}', '${account}')`;
    await db.exec(name(g(1), acc(2)));
    await refused(db, name(g(2), acc(1)), /managed_mcp_shared_account_agents_guard/); // the default has no list
    await refused(db, name(g(2), acc(3)), /managed_mcp_shared_account_agents_guard/); // a personal account
    await refused(db, name(g(2), acc(5)), /managed_mcp_shared_account_agents_guard/); // App 2's, on App 1
    await refused(db, name(g(3), acc(2)), /managed_mcp_shared_account_agents_guard/); // an Agent of Server 2
    await refused(db, name(g(1), acc(2)), /managed_mcp_shared_account_agents_mcp_server_id_agent_id_pk|duplicate key/); // one per App
    // An account with named Agents can't become the default until its list is cleared.
    await db.exec(`UPDATE "managed_mcp_app_accounts" SET "is_default" = false WHERE "id" = '${acc(1)}'`);
    await refused(db, `UPDATE "managed_mcp_app_accounts" SET "is_default" = true WHERE "id" = '${acc(2)}'`, /managed_mcp_app_accounts_default_guard/);
    // Deleting the account (or its Connection) deletes its named rows; so does deleting the Agent.
    await db.exec(name(g(2), acc(2)));
    await db.exec(`DELETE FROM "agents" WHERE "id" = '${g(2)}'`);
    const count = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM "managed_mcp_shared_account_agents"`)).rows[0]!.n;
    assert.equal(await count(), 1);
    await db.exec(`DELETE FROM "managed_mcp_credentials" WHERE "id" = '${c(2)}'`);
    assert.equal(await count(), 0);
  } finally {
    await db.close();
  }
});
