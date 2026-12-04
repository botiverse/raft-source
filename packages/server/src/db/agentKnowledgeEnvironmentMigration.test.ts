import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const MIGRATION = path.resolve(import.meta.dirname, "../../drizzle/0769_agent_knowledge_events_environment.sql");

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

test("0769 adds nullable Manual environment columns without backfill and bounds served_from", async () => {
  const client = new PGlite();
  try {
    await client.exec(`
      CREATE TABLE "agent_knowledge_events" ("id" text PRIMARY KEY);
      INSERT INTO "agent_knowledge_events" ("id") VALUES ('legacy');
    `);

    const migration = await readFile(MIGRATION, "utf8");
    await client.exec("BEGIN");
    for (const statement of statements(migration)) await client.exec(statement);
    await client.exec("COMMIT");

    const legacy = await client.query(`
      SELECT "client_version", "daemon_version", "runtime", "content_version", "served_variant", "served_from"
      FROM "agent_knowledge_events" WHERE "id" = 'legacy'
    `);
    assert.deepEqual(legacy.rows, [{
      client_version: null,
      daemon_version: null,
      runtime: null,
      content_version: null,
      served_variant: null,
      served_from: null,
    }]);

    for (const servedFrom of ["server", "snapshot"]) {
      await client.query(
        `INSERT INTO "agent_knowledge_events" ("id", "served_from", "content_version") VALUES ($1, $2, '1.36.0')`,
        [`valid-${servedFrom}`, servedFrom],
      );
    }
    await assert.rejects(
      client.exec(`INSERT INTO "agent_knowledge_events" ("id", "served_from") VALUES ('invalid', 'cache')`),
      /agent_knowledge_events_served_from_valid/,
    );
  } finally {
    await client.close();
  }
});
