import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { agentLoungeSlug } from "@botiverse/raft-shared";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// #proj-chat:#15: every lounge moves to the reserved slug the server now
// creates (agentLoungeSlug), and its old name stays an alias of the lounge.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");

async function migration(suffix: string): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith(suffix));
  assert.ok(entry, `${suffix} is in the journal`);
  return (await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"))
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

const SERVER = "10000000-0000-4000-8000-000000000001";
const AGENT_A = "a1b2c3d4-0000-4000-8000-000000000001";
const AGENT_LONG = "beefcafe-0000-4000-8000-000000000002";
const CH_A = "c0000000-0000-4000-8000-00000000000a";
const CH_LONG = "c0000000-0000-4000-8000-00000000000b";
const CH_GONE = "d00dfeed-0000-4000-8000-00000000000c";
const CH_DELETED = "c0000000-0000-4000-8000-00000000000d";
const CH_PLAIN = "c0000000-0000-4000-8000-00000000000e";

test("renames each lounge to the slug the server creates, keeps live old names as aliases, touches nothing else", async () => {
  const steps = await migration("_agent_lounge_reserved_slugs");
  assertBoundedLockTimeout(steps[0], "agent lounge reserved slugs", { maxMs: 5_000 });

  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "servers" ("id" uuid PRIMARY KEY);
      CREATE TABLE "channels" ("id" uuid PRIMARY KEY, "server_id" uuid NOT NULL, "name" text NOT NULL, "deleted_at" timestamptz);
      CREATE TABLE "agent_lounges" ("channel_id" uuid PRIMARY KEY, "server_id" uuid NOT NULL, "agent_id" uuid);
      INSERT INTO "servers" VALUES ('${SERVER}');
      INSERT INTO "channels" VALUES
        ('${CH_A}', '${SERVER}', 'kirby-lounge', NULL),
        ('${CH_LONG}', '${SERVER}', 'averyveryverylongagentname-lounge', NULL),
        ('${CH_GONE}', '${SERVER}', 'ghost-lounge', NULL),
        ('${CH_DELETED}', '${SERVER}', 'kirby-lounge', now()),
        ('${CH_PLAIN}', '${SERVER}', 'general', NULL);
      INSERT INTO "agent_lounges" VALUES
        ('${CH_A}', '${SERVER}', '${AGENT_A}'),
        ('${CH_LONG}', '${SERVER}', '${AGENT_LONG}'),
        ('${CH_GONE}', '${SERVER}', NULL),
        ('${CH_DELETED}', '${SERVER}', NULL);
    `);
    await db.exec("BEGIN");
    for (const step of steps) await db.exec(step);
    await db.exec("COMMIT");

    const names = new Map((await db.query<{ id: string; name: string }>(`SELECT id, name FROM channels`)).rows.map((row) => [row.id, row.name]));
    assert.equal(names.get(CH_A), agentLoungeSlug("kirby", AGENT_A));
    assert.equal(names.get(CH_LONG), agentLoungeSlug("averyveryverylongagentname", AGENT_LONG));
    assert.ok(names.get(CH_LONG)!.length <= 32, names.get(CH_LONG));
    assert.equal(names.get(CH_GONE), agentLoungeSlug("ghost", CH_GONE), "an agent-less lounge takes its id characters from the channel");
    assert.equal(names.get(CH_PLAIN), "general");

    const legacy = (await db.query<{ name: string; channel_id: string }>(
      `SELECT name, channel_id FROM agent_lounge_legacy_names ORDER BY name`,
    )).rows;
    assert.deepEqual(legacy.map((row) => [row.name, row.channel_id]), [
      ["averyveryverylongagentname-lounge", CH_LONG],
      ["ghost-lounge", CH_GONE],
      ["kirby-lounge", CH_A],
    ], "only live lounges keep their old name");

    // Running the data steps again changes nothing (already-slugged rows are skipped).
    const before = (await db.query(`SELECT id, name FROM channels ORDER BY id`)).rows;
    for (const step of steps.slice(-2)) await db.exec(step);
    assert.deepEqual((await db.query(`SELECT id, name FROM channels ORDER BY id`)).rows, before);
  } finally {
    await db.close();
  }
});
