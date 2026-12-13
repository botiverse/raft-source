import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import type { Database } from "../db/index";
import { createApiTest } from "../test/integration/apiTest";
import { createMessage } from "../services/messageService";
import { READ_MODEL_SNAPSHOT_RETRY_MS, writeReadModelHeartbeat } from "../services/readModelHeartbeat";
import { parseSyncChangesCursor } from "../services/syncChanges";

// GET /api/channels/inbox's `syncCursor` (inbox_row.v2, #raft-architecture:#67
// §1, server #raft-architecture:#70): the first window of All carries the
// read model's heartbeat, read with its rows and totals (here: the Postgres
// stand-in for RisingWave, which reads the newest heartbeat before the rows),
// so the cursor is never newer than the content. None, or one older than
// 15 s: null with retryAfterMs. With `since`: the older of the two, part by part.

const test = createApiTest();

type Client = { get(path: string): Promise<Response> };
type Body = Record<string, unknown> & { syncCursor?: string | null; retryAfterMs?: number };

async function inbox(client: Client, query = ""): Promise<Body> {
  const res = await client.get(`/api/channels/inbox${query}`);
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as Body;
}

/** The newest heartbeat's cursor, as a pull without `since` mints one (log seq, horizon, message seq, the same horizon). */
async function latestHeartbeatCursor(db: Database): Promise<string> {
  const result = await db.execute(sql`SELECT log_seq::text AS l, message_seq::text AS m, horizon::text AS h FROM read_model_heartbeats ORDER BY id DESC LIMIT 1`);
  const row = result.rows[0] as { l: string; m: string; h: string };
  return `c1.${row.l}.${row.h}.m${row.m}.${row.h}`;
}

test("first window of All: the heartbeat's cursor; none or a stale one: null with retryAfterMs; never on later pages, filters, scopes or ids", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const channel = await seed.channel({ server, members: [owner, peer] });
  await createMessage(channel.id, "user", peer.id, "hello");
  const client = http.as(owner, server);

  await db.execute(sql`DELETE FROM read_model_heartbeats`);
  const none = await inbox(client);
  assert.equal(none.syncCursor, null, "no heartbeat: no cursor");
  assert.equal(none.retryAfterMs, READ_MODEL_SNAPSHOT_RETRY_MS);
  assert.ok(Array.isArray(none.items) && none.items.length > 0, "control: the rows still come");

  assert.equal(await writeReadModelHeartbeat({ minGapMs: 0 }), true);
  const expected = await latestHeartbeatCursor(db);
  const fresh = await inbox(client);
  assert.equal(fresh.syncCursor, expected);
  assert.equal("retryAfterMs" in fresh, false);
  assert.equal("readModelHeartbeat" in fresh, false, "the heartbeat itself stays on the server");
  assert.ok(parseSyncChangesCursor(fresh.syncCursor), "a cursor GET /api/sync/changes takes");
  assert.equal((await http.as(owner, server).get(`/api/sync/changes?since=${encodeURIComponent(expected)}`)).status, 200);

  for (const query of ["?offset=1", "?filter=unread", `?channelId=${channel.id}`, "?scope=dms", `?ids=${channel.id}`]) {
    const other = await inbox(client, query);
    assert.equal("syncCursor" in other, false, `${query}: no cursor`);
  }

  await db.execute(sql`UPDATE read_model_heartbeats SET created_at = now() - interval '16 seconds'`);
  const stale = await inbox(client);
  assert.equal(stale.syncCursor, null, "a heartbeat older than 15 s: no cursor");
  assert.equal(stale.retryAfterMs, READ_MODEL_SNAPSHOT_RETRY_MS);
});

test("since: the older of the held cursor and the heartbeat's, part by part; one it cannot read: null with retryAfterMs", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const client = http.as(owner, server);
  await writeReadModelHeartbeat({ minGapMs: 0 });
  const own = parseSyncChangesCursor(await latestHeartbeatCursor(db))!;
  const h = BigInt(own.horizon);

  // Older in every part: the held cursor, as it is.
  const older = `c1.0.${h - 1n}.m0.${h - 1n}`;
  assert.equal((await inbox(client, `?since=${older}`)).syncCursor, older);
  // Newer in every part: the heartbeat's.
  const newer = `c1.${own.seq + 5n}.${h + 5n}.m${own.messages!.seq + 5n}.${h + 5n}`;
  assert.equal((await inbox(client, `?since=${newer}`)).syncCursor, `c1.${own.seq}.${h}.m${own.messages!.seq}.${h}`);
  // Mixed: each part the older; a later-page mark is dropped.
  const mixed = `c1.0.${h + 5n}.m${own.messages!.seq + 5n}.${h - 1n}.k`;
  assert.equal((await inbox(client, `?since=${mixed}`)).syncCursor, `c1.0.${h}.m${own.messages!.seq}.${h - 1n}`);
  // No message part: the heartbeat's.
  assert.equal((await inbox(client, `?since=c1.0.${h - 1n}`)).syncCursor, `c1.0.${h - 1n}.m${own.messages!.seq}.${h}`);

  const unreadable = await inbox(client, "?since=c9.nope");
  assert.equal(unreadable.syncCursor, null, "never the heartbeat's alone for a since it cannot read");
  assert.equal(unreadable.retryAfterMs, READ_MODEL_SNAPSHOT_RETRY_MS);
});
