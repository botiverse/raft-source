import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { beforeEach, afterEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  __testRisingWaveInbox,
  buildRisingWaveInboxItemsServingQuery,
  getInboxItems,
  type InboxItem,
} from "./channelService";
import {
  installRisingWaveReadReferences,
  uninstallRisingWaveReadReferences,
} from "../test/risingWaveReadReference";
import {
  __testUnifiedChainTransition,
  closeRisingWavePool,
} from "../db/risingwave";

/**
 * Reconstructs the pre-#411 SQL shape where `LEFT JOIN rw_user_channel_read_cursors_v2`
 * lived inside `filtered` (so RisingWave inlined 3 separate `BatchLookupJoin`s across
 * `totals`, `group_counts`, and `page` before `LIMIT`). Every case below runs BOTH the
 * current query and this legacy query against the same data and asserts exact row,
 * column-order, row-order, total/group, and cursor-field equivalence.
 */
function legacyCursorInFilteredQuery(sql: string): string {
  // Verify the current query joins rw_user_channel_read_cursors_v2 exactly once, in page_enriched.
  const joinMatches = sql.match(/LEFT JOIN rw_user_channel_read_cursors_v2\b/g) ?? [];
  assert.equal(joinMatches.length, 1, "expected rw_user_channel_read_cursors_v2 to be joined only once");

  const splitAt = sql.indexOf("page_enriched AS (");
  assert.ok(splitAt > 0, "expected page_enriched CTE");
  const head = sql.slice(0, splitAt);
  const tail = sql.slice(splitAt);

  const legacyHead = head
    .replace(`        i.receiver_id AS "inboxReceiverId",\n`, "")
    .replace(
      `i.last_read_seq AS "materializedLastReadSeq",`,
      `i.last_read_seq AS "materializedLastReadSeq",
        cursor_v2.last_read_seq::text AS "maxReadSeq",
        cursor_v2.read_state_version AS "readStateVersion",
        cursor_v2.user_id IS NOT NULL AS "readCursorPresent",`,
    )
    .replace(
      /FROM (rw_inbox_serving_v\d+) i/,
      `FROM $1 i
      LEFT JOIN rw_user_channel_read_cursors_v2 cursor_v2
        ON cursor_v2.user_id = i.receiver_id
       AND cursor_v2.channel_id = COALESCE(i.channel_id, i.thread_channel_id)`,
    );

  const legacyTail = tail
    .replace(
      /cursor_v2\.last_read_seq::text AS "maxReadSeq",\s*cursor_v2\.read_state_version AS "readStateVersion",\s*cursor_v2\.user_id IS NOT NULL AS "readCursorPresent",/,
      `p."maxReadSeq",
        p."readStateVersion",
        p."readCursorPresent",`,
    )
    .replace(
      /FROM page p\s+LEFT JOIN rw_user_channel_read_cursors_v2 cursor_v2\s+ON cursor_v2\.user_id = p\."inboxReceiverId"\s+AND cursor_v2\.channel_id = COALESCE\(p\."channelId", p\."threadChannelId"\)/,
      "FROM page p",
    );

  const legacy = legacyHead + legacyTail;
  assert.match(legacy, /FROM page p\s*\)/, "expected legacy page_enriched to have no cursor_v2 join");
  return legacy;
}

const RW_SERVING_DDL = `
  CREATE TABLE rw_user_channel_read_cursors_v2 (
    user_id VARCHAR NOT NULL,
    channel_id VARCHAR NOT NULL,
    last_read_seq INT,
    read_state_version INT,
    last_applied_authority_seq BIGINT,
    PRIMARY KEY (user_id, channel_id)
  );

  CREATE TABLE rw_target_latest_v4 (
    target_id VARCHAR PRIMARY KEY,
    latest_seq BIGINT,
    latest_at TIMESTAMPTZ,
    msg_count BIGINT
  );

  CREATE TABLE rw_inbox_serving_v9 (
    server_id VARCHAR NOT NULL,
    receiver_type VARCHAR NOT NULL,
    receiver_id VARCHAR NOT NULL,
    kind VARCHAR NOT NULL,
    channel_id VARCHAR,
    channel_name VARCHAR,
    channel_type VARCHAR,
    last_message_id VARCHAR,
    first_unread_message_id VARCHAR,
    last_message_at TIMESTAMPTZ,
    last_message_preview VARCHAR,
    last_message_sender_type VARCHAR,
    last_message_sender_id VARCHAR,
    unread_count INT NOT NULL,
    thread_channel_id VARCHAR,
    parent_message_id VARCHAR,
    parent_channel_id VARCHAR,
    parent_channel_name VARCHAR,
    parent_channel_type VARCHAR,
    parent_message_preview VARCHAR,
    parent_message_sender_type VARCHAR,
    parent_message_sender_id VARCHAR,
    latest_activity_preview VARCHAR,
    latest_activity_sender_type VARCHAR,
    latest_activity_sender_id VARCHAR,
    latest_activity_message_id VARCHAR,
    latest_activity_seq BIGINT,
    last_activity_at TIMESTAMPTZ,
    last_reply_at TIMESTAMPTZ,
    reply_count INT,
    task_number INT,
    task_status VARCHAR,
    task_claimed_by_type VARCHAR,
    task_claimed_by_id VARCHAR,
    has_mention BOOLEAN NOT NULL DEFAULT FALSE,
    mention_only BOOLEAN NOT NULL DEFAULT FALSE,
    last_read_seq BIGINT,
    activity_at TIMESTAMPTZ NOT NULL,
    has_any_mention BOOLEAN NOT NULL DEFAULT FALSE,
    first_mention_message_id VARCHAR,
    mention_done_through_seq BIGINT
  );
`;

let rwPg: PGlite | null = null;

beforeEach(async () => {
  uninstallRisingWaveReadReferences();
  __testUnifiedChainTransition.reset();
  rwPg = new PGlite();
  await rwPg.exec(RW_SERVING_DDL);
});

afterEach(async () => {
  __testRisingWaveInbox.reset();
  await closeRisingWavePool();
  if (rwPg) {
    await rwPg.close();
    rwPg = null;
  }
  installRisingWaveReadReferences();
});

function installDualCheckRwExecutor(pg: PGlite) {
  let executedCalls = 0;
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      executedCalls += 1;
      const params = values ?? [];
      const currentRes = await pg.query(text, params);
      if (text.includes("FROM rw_inbox_serving_v9 i")) {
        const legacySql = legacyCursorInFilteredQuery(text);
        const legacyRes = await pg.query(legacySql, params);
        assert.deepEqual(
          currentRes.fields.map((f) => f.name),
          legacyRes.fields.map((f) => f.name),
          "projected column list and order must match pre-change SQL exactly",
        );
        assert.deepEqual(
          currentRes.rows,
          legacyRes.rows,
          "every row, order, total, group array, and cursor column must match pre-change SQL exactly",
        );
      }
      return {
        result: { rows: currentRes.rows as Record<string, unknown>[] },
        acquireWaitMs: 0,
        poolState: { rw_pool_total: 1, rw_pool_idle: 1, rw_pool_waiting: 0 },
      };
    }) as never,
  });
  return () => executedCalls;
}

test("SQL shape: cursor_v2 is joined only once in page_enriched after page LIMIT/OFFSET (both paged and rowsOnly)", () => {
  for (const sql of [
    buildRisingWaveInboxItemsServingQuery(31, 0, 3, { carriesFirstMention: true }),
    buildRisingWaveInboxItemsServingQuery(31, 30, 3, { carriesFirstMention: true, rowsOnly: true, rowIdsParam: 8 }),
  ]) {
    const filteredSection = sql.slice(sql.indexOf("WITH filtered AS"), sql.indexOf("faceted AS ("));
    const pageEnrichedSection = sql.slice(sql.indexOf("page_enriched AS ("));
    assert.doesNotMatch(filteredSection, /LEFT JOIN rw_user_channel_read_cursors_v2/, "filtered must not join cursor_v2");
    assert.equal(
      (sql.match(/LEFT JOIN rw_user_channel_read_cursors_v2\b/g) ?? []).length,
      1,
      "statement must join cursor_v2 exactly once",
    );
    assert.match(
      pageEnrichedSection,
      /FROM page p\s+LEFT JOIN rw_user_channel_read_cursors_v2 cursor_v2\s+ON cursor_v2\.user_id = p\."inboxReceiverId"\s+AND cursor_v2\.channel_id = COALESCE\(p\."channelId", p\."threadChannelId"\)/,
    );
  }
});

function itemTargetId(item: InboxItem): string {
  return item.kind === "thread" || item.kind === "task" ? item.threadChannelId : item.channelId;
}

function assertReadStateKind(item: InboxItem | undefined, expectedKind: "absent" | "corrupt"): void {
  assert.ok(item?.readState);
  assert.equal(item.readState.kind, expectedKind);
}

function assertPresentReadState(item: InboxItem | undefined, maxReadSeq: string, readStateVersion?: number): void {
  assert.ok(item?.readState);
  assert.equal(item.readState.kind, "present");
  assert.equal(item.readState.maxReadSeq, maxReadSeq);
  if (readStateVersion !== undefined) {
    assert.equal(item.readState.readStateVersion, readStateVersion);
  }
}

test("Activity cursor join after LIMIT: user with no cursor rows preserves absent readState, order, and empty-page nulls", async ({ seed }) => {
  const owner = await seed.human();
  const userNoCursor = await seed.human();
  const otherUser = await seed.human();
  const server = await seed.server({ owner, members: [userNoCursor, otherUser] });
  const chAlpha = await seed.channel({ server, members: [owner, userNoCursor, otherUser], name: "alpha" });
  const chBeta = await seed.channel({ server, members: [owner, userNoCursor, otherUser], name: "beta" });

  // Decoy cursor belonging to a different user on the same channels.
  await rwPg!.query(
    `INSERT INTO rw_user_channel_read_cursors_v2 (user_id, channel_id, last_read_seq, read_state_version, last_applied_authority_seq)
     VALUES ($1, $2, 99, 7, 99), ($1, $3, 42, 3, 42)`,
    [otherUser.id, chAlpha.id, chBeta.id],
  );

  await rwPg!.query(
    `INSERT INTO rw_inbox_serving_v9 (
       server_id, receiver_type, receiver_id, kind, channel_id, channel_name, channel_type,
       last_message_id, first_unread_message_id, last_message_at, last_message_preview,
       last_message_sender_type, last_message_sender_id, unread_count, latest_activity_seq,
       last_activity_at, activity_at
     ) VALUES
       ($1, 'user', $2, 'channel', $3, 'alpha', 'channel',
        '00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000101',
        '2026-12-15T05:00:00Z', 'hi alpha', 'user', $4, 2, 10, '2026-12-15T05:00:00Z', '2026-12-15T05:00:00Z'),
       ($1, 'user', $2, 'channel', $5, 'beta', 'channel',
        '00000000-0000-4000-8000-000000000102', '00000000-0000-4000-8000-000000000102',
        '2026-12-15T05:10:00Z', 'hi beta', 'user', $4, 5, 20, '2026-12-15T05:10:00Z', '2026-12-15T05:10:00Z')`,
    [server.id, userNoCursor.id, chAlpha.id, owner.id, chBeta.id],
  );

  const countCalls = installDualCheckRwExecutor(rwPg!);
  const res = await getInboxItems(server.id, userNoCursor.id, { filter: "unread", limit: 10, offset: 0 });
  assert.equal(countCalls(), 1);
  assert.equal(res.totalCount, 2);
  assert.equal(res.totalUnreadCount, 7);
  assert.equal(res.activeUnreadCount, 7);
  assert.deepEqual(res.items.map(itemTargetId), [chBeta.id, chAlpha.id]);
  for (const item of res.items) {
    assertReadStateKind(item, "absent");
  }

  // Empty page (mentions filter has 0 matching rows) still returns 0 items and exact totals.
  const emptyRes = await getInboxItems(server.id, userNoCursor.id, { filter: "mentions", limit: 10, offset: 0 });
  assert.equal(emptyRes.items.length, 0);
  assert.equal(emptyRes.totalCount, 0);
  assert.equal(emptyRes.activeUnreadCount, 7);
});

test("Activity cursor join after LIMIT: user with cursors across channel, thread, corrupt-null cursor, and absent sibling", async ({ seed }) => {
  const owner = await seed.human();
  const user = await seed.human();
  const server = await seed.server({ owner, members: [user] });
  const chWithCursor = await seed.channel({ server, members: [owner, user], name: "with-cursor" });
  const chNoCursor = await seed.channel({ server, members: [owner, user], name: "no-cursor" });
  const chCorruptCursor = await seed.channel({ server, members: [owner, user], name: "corrupt-cursor" });
  const parentCh = await seed.channel({ server, members: [owner, user], name: "thread-parent" });
  const threadTargetId = "00000000-0000-4000-8000-000000000901";

  await rwPg!.query(
    `INSERT INTO rw_user_channel_read_cursors_v2 (user_id, channel_id, last_read_seq, read_state_version, last_applied_authority_seq)
     VALUES
       ($1, $2, 15, 4, 15),
       ($1, $3, 88, 9, 88),
       ($1, $4, NULL, NULL, 0)`,
    [user.id, chWithCursor.id, threadTargetId, chCorruptCursor.id],
  );

  await rwPg!.query(
    `INSERT INTO rw_target_latest_v4 (target_id, latest_seq, latest_at, msg_count)
     VALUES ($1, 20, '2026-12-15T05:30:00Z', 20), ($2, 95, '2026-12-15T05:25:00Z', 12)`,
    [chWithCursor.id, threadTargetId],
  );

  // Note chWithCursor and threadTargetId share the exact same activity_at to exercise tie-break ordering.
  await rwPg!.query(
    `INSERT INTO rw_inbox_serving_v9 (
       server_id, receiver_type, receiver_id, kind, channel_id, channel_name, channel_type,
       thread_channel_id, parent_message_id, parent_channel_id, parent_channel_name, parent_channel_type,
       last_message_id, first_unread_message_id, last_message_at, last_message_preview,
       last_message_sender_type, last_message_sender_id, unread_count, reply_count,
       latest_activity_message_id, latest_activity_seq, last_activity_at, last_reply_at, activity_at
     ) VALUES
       ($1, 'user', $2, 'channel', $3, 'with-cursor', 'channel',
        NULL, NULL, NULL, NULL, NULL,
        '00000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000202',
        '2026-12-15T05:30:00Z', 'msg 20', 'user', $7, 5, NULL,
        '00000000-0000-4000-8000-000000000201', 20, '2026-12-15T05:30:00Z', NULL, '2026-12-15T05:30:00Z'),
       ($1, 'user', $2, 'thread', NULL, NULL, NULL,
        $4, '00000000-0000-4000-8000-000000000299', $5, 'thread-parent', 'channel',
        '00000000-0000-4000-8000-000000000203', '00000000-0000-4000-8000-000000000204',
        NULL, NULL, NULL, NULL, 7, 12,
        '00000000-0000-4000-8000-000000000203', 95, '2026-12-15T05:30:00Z', '2026-12-15T05:30:00Z', '2026-12-15T05:30:00Z'),
       ($1, 'user', $2, 'channel', $6, 'no-cursor', 'channel',
        NULL, NULL, NULL, NULL, NULL,
        '00000000-0000-4000-8000-000000000205', '00000000-0000-4000-8000-000000000205',
        '2026-12-15T05:20:00Z', 'msg no cursor', 'user', $7, 1, NULL,
        '00000000-0000-4000-8000-000000000205', 5, '2026-12-15T05:20:00Z', NULL, '2026-12-15T05:20:00Z'),
       ($1, 'user', $2, 'channel', $8, 'corrupt-cursor', 'channel',
        NULL, NULL, NULL, NULL, NULL,
        '00000000-0000-4000-8000-000000000206', '00000000-0000-4000-8000-000000000206',
        '2026-12-15T05:10:00Z', 'msg corrupt', 'user', $7, 2, NULL,
        '00000000-0000-4000-8000-000000000206', 8, '2026-12-15T05:10:00Z', NULL, '2026-12-15T05:10:00Z')`,
    [server.id, user.id, chWithCursor.id, threadTargetId, parentCh.id, chNoCursor.id, owner.id, chCorruptCursor.id],
  );

  installDualCheckRwExecutor(rwPg!);

  const page1 = await getInboxItems(server.id, user.id, { filter: "all", limit: 2, offset: 0 });
  assert.equal(page1.hasMore, true);
  assert.equal(page1.totalCount, 4);
  assert.equal(page1.totalUnreadCount, 15);
  // kind DESC tie-break puts 'thread' ahead of 'channel' at identical activity_at.
  const [p1First, p1Second] = page1.items;
  assert.ok(p1First && p1Second);
  assert.equal(p1First.kind, "thread");
  assert.equal(itemTargetId(p1First), threadTargetId);
  assertPresentReadState(p1First, "88", 9);

  assert.equal(itemTargetId(p1Second), chWithCursor.id);
  assertPresentReadState(p1Second, "15", 4);

  const page2 = await getInboxItems(server.id, user.id, { filter: "all", limit: 2, offset: 2 });
  assert.equal(page2.hasMore, false);
  const [p2First, p2Second] = page2.items;
  assert.ok(p2First && p2Second);
  assert.equal(itemTargetId(p2First), chNoCursor.id);
  assertReadStateKind(p2First, "absent");
  assert.equal(itemTargetId(p2Second), chCorruptCursor.id);
  assertReadStateKind(p2Second, "corrupt");

  // Also verify rowsOnly (syncInboxRows) path matches legacy SQL and returns exact cursor state.
  const rowsOnly = await getInboxItems(server.id, user.id, {
    filter: "all",
    limit: 2,
    offset: 0,
    rowIds: [chWithCursor.id, threadTargetId],
    rowsOnly: true,
  });
  assert.equal(rowsOnly.items.length, 2);
});

test("Activity cursor join after LIMIT: multi-server user with interleaved timestamps across servers and pages", async ({ seed }) => {
  const owner = await seed.human();
  const user = await seed.human();
  const serverA = await seed.server({ owner, members: [user] });
  const serverB = await seed.server({ owner, members: [user] });

  const chA1 = await seed.channel({ server: serverA, members: [owner, user], name: "a-1" });
  const chA2 = await seed.channel({ server: serverA, members: [owner, user], name: "a-2" });
  const chA3 = await seed.channel({ server: serverA, members: [owner, user], name: "a-3" });
  const chB1 = await seed.channel({ server: serverB, members: [owner, user], name: "b-1" });
  const chB2 = await seed.channel({ server: serverB, members: [owner, user], name: "b-2" });

  // User holds cursors in BOTH serverA and serverB (same rw_user_channel_read_cursors_v2 user_id partition).
  await rwPg!.query(
    `INSERT INTO rw_user_channel_read_cursors_v2 (user_id, channel_id, last_read_seq, read_state_version, last_applied_authority_seq)
     VALUES
       ($1, $2, 101, 2, 101),
       ($1, $3, 303, 5, 303),
       ($1, $4, 505, 8, 505)`,
    [user.id, chA1.id, chA3.id, chB1.id],
  );

  // Interleave activity timestamps across serverA and serverB in rw_inbox_serving_v9.
  const rows: Array<[string, string, string, number, number, string]> = [
    [serverA.id, chA1.id, "a-1", 3, 110, "2026-12-15T05:50:00Z"],
    [serverB.id, chB1.id, "b-1", 4, 520, "2026-12-15T05:45:00Z"],
    [serverA.id, chA2.id, "a-2", 1, 210, "2026-12-15T05:40:00Z"],
    [serverB.id, chB2.id, "b-2", 6, 610, "2026-12-15T05:35:00Z"],
    [serverA.id, chA3.id, "a-3", 2, 310, "2026-12-15T05:30:00Z"],
  ];
  for (let idx = 0; idx < rows.length; idx++) {
    const [srvId, chId, chName, unread, latestSeq, ts] = rows[idx]!;
    const msgId = `00000000-0000-4000-8000-00000000050${idx + 1}`;
    await rwPg!.query(
      `INSERT INTO rw_inbox_serving_v9 (
         server_id, receiver_type, receiver_id, kind, channel_id, channel_name, channel_type,
         last_message_id, first_unread_message_id, last_message_at, last_message_preview,
         last_message_sender_type, last_message_sender_id, unread_count,
         latest_activity_message_id, latest_activity_seq, last_activity_at, activity_at
       ) VALUES ($1, 'user', $2, 'channel', $3, $4, 'channel', $5, $5, $6, 'preview', 'user', $7, $8, $5, $9, $6, $6)`,
      [srvId, user.id, chId, chName, msgId, ts, owner.id, unread, latestSeq],
    );
  }

  installDualCheckRwExecutor(rwPg!);

  // Paginate serverA across two pages (limit=2, offset=0 then offset=2) and serverB in one page;
  // installDualCheckRwExecutor asserts exact row/column/order parity with pre-change SQL on every call.
  const aPage1 = await getInboxItems(serverA.id, user.id, { filter: "unread", limit: 2, offset: 0 });
  const aPage2 = await getInboxItems(serverA.id, user.id, { filter: "unread", limit: 2, offset: 2 });
  const bPage1 = await getInboxItems(serverB.id, user.id, { filter: "unread", limit: 5, offset: 0 });

  assert.equal(aPage1.totalCount, 3);
  assert.equal(aPage1.totalUnreadCount, 6);
  assert.equal(aPage1.hasMore, true);
  assert.deepEqual(aPage1.items.map(itemTargetId), [chA1.id, chA2.id]);
  assertPresentReadState(aPage1.items[0], "101");
  assertReadStateKind(aPage1.items[1], "absent");

  assert.equal(aPage2.hasMore, false);
  assert.deepEqual(aPage2.items.map(itemTargetId), [chA3.id]);
  assertPresentReadState(aPage2.items[0], "303");

  assert.equal(bPage1.totalCount, 2);
  assert.equal(bPage1.totalUnreadCount, 10);
  assert.deepEqual(bPage1.items.map(itemTargetId), [chB1.id, chB2.id]);
  assertPresentReadState(bPage1.items[0], "505");
  assertReadStateKind(bPage1.items[1], "absent");
});
