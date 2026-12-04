import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { handleConfusableKeys } from "@botiverse/raft-shared";
import { planHandleKeys, runBackfill, type HandleRow, type Queryable } from "./backfill-handle-confusable-keys";

const row = (id: string, name: string, extra: Partial<HandleRow> = {}): HandleRow => ({
  id, scope: "people", name, holdsKeys: false, derived: false, ...extra,
});

test("planHandleKeys: the oldest row of a confusable group holds the keys, later ones are exempt", () => {
  const planned = planHandleKeys([
    row("1", "ian"),
    row("2", "Ian"), // key A collides with 1
    row("3", "lan"), // key B collides with 2, which is exempt and holds nothing; key A is its own
    row("4", "ring0"),
    row("5", "ringo"),
    row("6", "alice"),
  ]);
  assert.deepEqual(planned.map((p) => [p.id, p.exempt]), [
    ["1", false], ["2", true], ["3", false], ["4", false], ["5", true], ["6", false],
  ]);
  assert.deepEqual(planned[1], { id: "2", a: "ian", b: "lan", exempt: true });
});

test("planHandleKeys: scopes are separate; rows keyed since the deploy hold first; derived handles are exempt", () => {
  const planned = planHandleKeys([
    row("a1", "helper", { scope: "server-1" }),
    row("a2", "Helper", { scope: "server-2" }),
    row("a3", "HELPER", { scope: "server-2", holdsKeys: true }),
    row("a4", "ivy-assistant", { scope: "server-1", derived: true }),
  ]);
  assert.deepEqual(planned.map((p) => [p.id, p.exempt]), [["a1", false], ["a2", true], ["a4", true]]);
});

const migrationPaths = ["0830_agent_handle_confusable_keys.sql", "0831_user_handle_confusable_keys.sql"]
  .map((file) => path.resolve(import.meta.dirname, "../drizzle", file));

async function setUp(): Promise<PGlite> {
  const client = new PGlite();
  await client.exec(`
    CREATE TABLE "users" (
      "id" uuid PRIMARY KEY NOT NULL, "name" text NOT NULL,
      "profile_setup_completed_at" timestamptz, "created_at" timestamptz NOT NULL,
      "retired_at" timestamptz
    );
    CREATE TABLE "agents" (
      "id" uuid PRIMARY KEY NOT NULL, "server_id" uuid NOT NULL, "name" text NOT NULL,
      "assistant_owner_user_id" uuid, "managed_by_app_install_id" uuid,
      "deleted_at" timestamptz, "created_at" timestamptz NOT NULL
    );
  `);
  // The migration's lock settings are for a transaction; the statements are what is tested.
  const sql = (await Promise.all(migrationPaths.map((file) => readFile(file, "utf8"))))
    .flatMap((text) => text.split("--> statement-breakpoint")).filter((s) => !/SET LOCAL/.test(s));
  for (const statement of sql) await client.exec(statement);
  return client;
}

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const SERVER = id(0x900);

test("runBackfill keys existing rows, marks later colliders exempt, and the indexes then refuse a new collision", async () => {
  const client = await setUp();
  await client.exec(`
    INSERT INTO users VALUES
      ('${id(1)}', 'ianfoo', now(), '2026-01-01'),
      ('${id(2)}', 'Ianfoo', now(), '2026-01-02'),
      ('${id(3)}', 'pending_abc', NULL, '2026-01-03'),
      ('${id(4)}', 'bobby', now(), '2026-01-04');
    INSERT INTO agents VALUES
      ('${id(11)}', '${SERVER}', 'helper', NULL, NULL, NULL, '2026-01-01'),
      ('${id(12)}', '${SERVER}', 'HELPER', NULL, NULL, NULL, '2026-01-02'),
      ('${id(13)}', '${SERVER}', 'gone', NULL, NULL, now(), '2026-01-03');
  `);
  const db = client as unknown as Queryable;

  assert.deepEqual(await runBackfill(db, { apply: false, batch: 2 }), { people: 0, agents: 0 }, "dry-run writes nothing");
  assert.deepEqual(await runBackfill(db, { apply: true, batch: 2 }), { people: 3, agents: 2 });
  assert.deepEqual(await runBackfill(db, { apply: true, batch: 2 }), { people: 0, agents: 0 }, "re-running is a no-op");

  const people = await client.query<{ id: string; handle_key_a: string | null; handle_keys_exempt: boolean }>(
    "SELECT id, handle_key_a, handle_keys_exempt FROM users ORDER BY id",
  );
  assert.deepEqual(people.rows.map((r) => [r.handle_key_a, r.handle_keys_exempt]), [
    ["ianfoo", false], ["ianfoo", true], [null, false], ["bobby", false],
  ]);
  const agents = await client.query<{ handle_key_a: string | null; handle_keys_exempt: boolean }>(
    "SELECT handle_key_a, handle_keys_exempt FROM agents ORDER BY id",
  );
  assert.deepEqual(agents.rows.map((r) => [r.handle_key_a, r.handle_keys_exempt]), [
    ["helper", false], ["helper", true], [null, false],
  ]);

  await assert.rejects(
    client.query(`INSERT INTO users (id, name, created_at, handle_key_a, handle_key_b) VALUES ('${id(5)}', 'IANFOO', now(), 'ianfoo', 'lANFOO')`),
    /idx_users_handle_key_a/,
  );
  await assert.rejects(
    client.query(`INSERT INTO agents (id, server_id, name, created_at, handle_key_a, handle_key_b) VALUES ('${id(14)}', '${SERVER}', 'Helper', now(), 'helper', 'Helper')`),
    /idx_agents_server_handle_key_a/,
  );
  await client.query(`INSERT INTO agents (id, server_id, name, created_at, handle_key_a, handle_key_b) VALUES ('${id(15)}', '${id(0x901)}', 'Helper', now(), 'helper', 'Helper')`);
  await client.close();
});

test("runBackfill: a key a concurrent new handle took is written exempt", async () => {
  const client = await setUp();
  await client.exec(`INSERT INTO users VALUES ('${id(1)}', 'oldname', now(), '2026-01-01');`);
  const db = client as unknown as Queryable;
  // A sign-up that commits after the backfill read the rows and before it writes them.
  const original = db.query.bind(db);
  const taken = handleConfusableKeys("0ldname");
  assert.equal(taken.a, handleConfusableKeys("oldname").a);
  let inserted = false;
  const racing: Queryable = {
    async query(sql, params) {
      // Committed before the backfill's first write transaction opens.
      if (!inserted && sql === "BEGIN") {
        inserted = true;
        await original(`INSERT INTO users (id, name, created_at, profile_setup_completed_at, handle_key_a, handle_key_b) VALUES ('${id(2)}', '0ldname', now(), now(), $1, $2)`, [taken.a, taken.b]);
      }
      return original(sql, params);
    },
  };
  assert.deepEqual(await runBackfill(racing, { apply: true, batch: 10 }), { people: 1, agents: 0 });
  const { rows } = await client.query<{ handle_keys_exempt: boolean }>(`SELECT handle_keys_exempt FROM users WHERE id = '${id(1)}'`);
  assert.equal(rows[0]!.handle_keys_exempt, true);
  await client.close();
});

test("runBackfill skips retired accounts and pending placeholders: no keys, and they do not make a live handle exempt", async () => {
  const client = await setUp();
  const tombstone = `deleted_${id(1).replaceAll("-", "")}`;
  await client.exec(`
    INSERT INTO users (id, name, profile_setup_completed_at, created_at, retired_at) VALUES
      ('${id(1)}', '${tombstone}', now(), '2026-01-01', now()),
      ('${id(2)}', 'carolfoo', now(), '2026-01-02', now()),
      ('${id(3)}', 'pending_carolfoo', NULL, '2026-01-03', NULL),
      ('${id(4)}', 'Carolfoo', now(), '2026-01-04', NULL);
  `);
  const db = client as unknown as Queryable;
  assert.deepEqual(await runBackfill(db, { apply: true, batch: 10 }), { people: 1, agents: 0 });
  const { rows } = await client.query<{ handle_key_a: string | null; handle_key_b: string | null; handle_keys_exempt: boolean }>(
    "SELECT handle_key_a, handle_key_b, handle_keys_exempt FROM users ORDER BY id",
  );
  assert.deepEqual(rows.map((r) => [r.handle_key_a, r.handle_key_b, r.handle_keys_exempt]), [
    [null, null, false],
    [null, null, false],
    [null, null, false],
    // The older, retired carolfoo is not counted: the live Carolfoo holds the keys.
    ["carolfoo", handleConfusableKeys("Carolfoo").b, false],
  ]);
  assert.deepEqual(await runBackfill(db, { apply: false, batch: 10 }), { people: 0, agents: 0 });
  await client.close();
});
