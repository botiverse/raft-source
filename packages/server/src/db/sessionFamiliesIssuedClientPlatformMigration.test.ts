import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

// 0833 adds the immutable `session_families.issued_client_platform` column;
// 0834 backfills only currently live `full` families whose display
// `client_platform` is already `desktop_app`, leaving mobile, web, `device`,
// revoked/retired, and NULL rows untouched (all stay NULL -> 15m).
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const ADD_COLUMN_MIGRATION = "0833_session_families_issued_client_platform";
const BACKFILL_MIGRATION = "0834_session_families_issued_client_platform_backfill";

function statements(sqlText: string): string[] {
  return sqlText.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
}

async function applyBefore(client: PGlite, tag: string): Promise<void> {
  const journal = JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  const target = journal.entries.find((entry) => entry.tag === tag);
  assert.ok(target, `${tag} is in the journal`);
  await client.exec("BEGIN");
  try {
    for (const entry of journal.entries.filter((candidate) => candidate.idx < target.idx)) {
      for (const statement of statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"))) {
        await client.exec(statement);
      }
    }
    await client.exec("COMMIT");
  } catch (error) {
    await client.exec("ROLLBACK");
    throw error;
  }
}

async function applyMigration(client: PGlite, tag: string): Promise<void> {
  await client.exec("BEGIN");
  try {
    for (const statement of statements(await readFile(path.join(DRIZZLE_DIR, `${tag}.sql`), "utf8"))) {
      await client.exec(statement);
    }
    await client.exec("COMMIT");
  } catch (error) {
    await client.exec("ROLLBACK");
    throw error;
  }
}

const U1 = "00000000-0000-4000-8000-0000000000b1";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("0833 + 0834 backfill issued_client_platform only for live full desktop_app families and are idempotent", async () => {
  const client = new PGlite();
  try {
    await applyBefore(client, ADD_COLUMN_MIGRATION);
    await client.exec(`
      INSERT INTO "users" ("id", "email", "name", "password_hash") VALUES
        ('${U1}', 'desktop-ttl-backfill@slock.test', 'desktop-ttl-backfill', 'test');
    `);

    const seedFamily = async (row: {
      id: string;
      scope: "full" | "device";
      clientPlatform: string | null;
      revoked?: boolean;
      retired?: boolean;
    }) => {
      await client.query(
        `INSERT INTO "session_families" ("id", "user_id", "scope", "client_platform", "revoked_at", "retired_at")
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          row.id,
          U1,
          row.scope,
          row.clientPlatform,
          row.revoked ? "2026-11-27T00:00:00.000Z" : null,
          row.retired ? "2026-11-27T00:00:00.000Z" : null,
        ],
      );
    };

    // F1: live full desktop_app -> backfilled to desktop_app.
    await seedFamily({ id: id(101), scope: "full", clientPlatform: "desktop_app" });
    // F2..F6: live full non-desktop / NULL -> remain NULL.
    await seedFamily({ id: id(102), scope: "full", clientPlatform: "ios" });
    await seedFamily({ id: id(103), scope: "full", clientPlatform: "android" });
    await seedFamily({ id: id(104), scope: "full", clientPlatform: "browser" });
    await seedFamily({ id: id(105), scope: "full", clientPlatform: "pwa" });
    await seedFamily({ id: id(106), scope: "full", clientPlatform: null });
    // F7: live device family even with desktop_app display claim -> remains NULL.
    await seedFamily({ id: id(107), scope: "device", clientPlatform: "desktop_app" });
    // F8..F9: revoked / retired full desktop_app -> remain NULL.
    await seedFamily({ id: id(108), scope: "full", clientPlatform: "desktop_app", revoked: true });
    await seedFamily({ id: id(109), scope: "full", clientPlatform: "desktop_app", retired: true });

    await applyMigration(client, ADD_COLUMN_MIGRATION);
    await applyMigration(client, BACKFILL_MIGRATION);

    const readState = async () =>
      (await client.query<{ id: string; issued: string | null }>(
        `SELECT "id", "issued_client_platform" AS issued FROM "session_families" ORDER BY "id"`,
      )).rows.map((row) => `${row.id.slice(-3)}:${row.issued ?? "null"}`);

    const expected = [
      "101:desktop_app",
      "102:null",
      "103:null",
      "104:null",
      "105:null",
      "106:null",
      "107:null",
      "108:null",
      "109:null",
    ];
    assert.deepEqual(await readState(), expected);

    // Re-running 0834 changes nothing.
    await applyMigration(client, BACKFILL_MIGRATION);
    assert.deepEqual(await readState(), expected);
  } finally {
    await client.close();
  }
});
