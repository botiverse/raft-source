import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// Agent Lounge open posting: nobody but a lounge's agent is its member. The
// migration deletes people's lounge memberships, and first has each of them
// follow the existing threads of the top-level messages they posted there.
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

const LOUNGE = "c0000000-0000-4000-8000-00000000000a";
const PLAIN = "c0000000-0000-4000-8000-00000000000b";
const ANN = "a0000000-0000-4000-8000-000000000001";
const BOB = "a0000000-0000-4000-8000-000000000002";
const AGENT = "a0000000-0000-4000-8000-0000000000ff";
// Messages: Ann's two roots in the lounge (one with a thread, one without),
// Bob's root with a thread he unfollowed, the agent's root with a thread,
// Ann's root in a plain channel with a thread.
const M_ANN_THREAD = "b0000000-0000-4000-8000-000000000001";
const M_ANN_BARE = "b0000000-0000-4000-8000-000000000002";
const M_BOB = "b0000000-0000-4000-8000-000000000003";
const M_AGENT = "b0000000-0000-4000-8000-000000000004";
const M_PLAIN = "b0000000-0000-4000-8000-000000000005";
const T_ANN = "d0000000-0000-4000-8000-000000000001";
const T_BOB = "d0000000-0000-4000-8000-000000000003";
const T_AGENT = "d0000000-0000-4000-8000-000000000004";
const T_PLAIN = "d0000000-0000-4000-8000-000000000005";

test("follows members' lounge root threads ('authored', an unfollow kept), then deletes every lounge channel_humans row, touching nothing else", async () => {
  const steps = await migration("_agent_lounge_open_posting");
  assertBoundedLockTimeout(steps[0], "agent lounge open posting", { maxMs: 5_000 });

  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "channels" ("id" uuid PRIMARY KEY, "type" text NOT NULL, "parent_message_id" uuid, "deleted_at" timestamptz);
      CREATE TABLE "agent_lounges" ("channel_id" uuid PRIMARY KEY, "agent_id" uuid);
      CREATE TABLE "channel_humans" ("channel_id" uuid NOT NULL, "user_id" uuid NOT NULL, PRIMARY KEY ("channel_id", "user_id"));
      CREATE TABLE "messages" ("id" uuid PRIMARY KEY, "channel_id" uuid NOT NULL, "sender_type" text NOT NULL, "sender_id" text NOT NULL, "message_type" text NOT NULL);
      CREATE TABLE "thread_follows" (
        "thread_channel_id" uuid NOT NULL, "follower_type" text NOT NULL, "follower_id" uuid NOT NULL,
        "parent_message_id" uuid, "reason" text NOT NULL, "unfollowed_at" timestamptz,
        PRIMARY KEY ("thread_channel_id", "follower_type", "follower_id"));
      INSERT INTO "channels" VALUES
        ('${LOUNGE}', 'channel', NULL, NULL), ('${PLAIN}', 'channel', NULL, NULL),
        ('${T_ANN}', 'thread', '${M_ANN_THREAD}', NULL), ('${T_BOB}', 'thread', '${M_BOB}', NULL),
        ('${T_AGENT}', 'thread', '${M_AGENT}', NULL), ('${T_PLAIN}', 'thread', '${M_PLAIN}', NULL);
      INSERT INTO "agent_lounges" VALUES ('${LOUNGE}', '${AGENT}');
      INSERT INTO "channel_humans" VALUES ('${LOUNGE}', '${ANN}'), ('${LOUNGE}', '${BOB}'), ('${PLAIN}', '${ANN}');
      INSERT INTO "messages" VALUES
        ('${M_ANN_THREAD}', '${LOUNGE}', 'user', '${ANN}', 'chat'),
        ('${M_ANN_BARE}', '${LOUNGE}', 'user', '${ANN}', 'chat'),
        ('${M_BOB}', '${LOUNGE}', 'user', '${BOB}', 'chat'),
        ('${M_AGENT}', '${LOUNGE}', 'agent', '${AGENT}', 'chat'),
        ('${M_PLAIN}', '${PLAIN}', 'user', '${ANN}', 'chat');
      INSERT INTO "thread_follows" VALUES ('${T_BOB}', 'user', '${BOB}', '${M_BOB}', 'replied', now());
    `);
    await db.exec("BEGIN");
    for (const step of steps) await db.exec(step);
    await db.exec("COMMIT");

    const members = (await db.query<{ channel_id: string; user_id: string }>(`SELECT channel_id, user_id FROM channel_humans ORDER BY channel_id, user_id`)).rows;
    assert.deepEqual(members, [{ channel_id: PLAIN, user_id: ANN }], "lounge memberships gone, the plain channel's kept");

    const follows = (await db.query<{ thread_channel_id: string; follower_id: string; reason: string; unfollowed: boolean }>(
      `SELECT thread_channel_id, follower_id, reason, unfollowed_at IS NOT NULL AS unfollowed FROM thread_follows ORDER BY thread_channel_id`,
    )).rows;
    assert.deepEqual(follows, [
      { thread_channel_id: T_ANN, follower_id: ANN, reason: "authored", unfollowed: false },
      { thread_channel_id: T_BOB, follower_id: BOB, reason: "replied", unfollowed: true },
    ], "Ann follows her lounge root's thread; Bob's unfollow stays; no follow for a root without a thread, the agent's root or a plain channel");

    // Run again: nothing changes (no members left, the follow exists).
    await db.exec("BEGIN");
    for (const step of steps) await db.exec(step);
    await db.exec("COMMIT");
    assert.equal((await db.query(`SELECT 1 FROM thread_follows`)).rows.length, 2);
  } finally {
    await db.close();
  }
});
