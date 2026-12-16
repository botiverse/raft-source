import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { executeSearchSql as executeSearchSqlFromDb, type Database } from "../db/index";
import { agents, channels, messages, serverMembers, servers, users } from "../db/schema";
import {
  __resetSearchServiceDepsForTests,
  __setSearchServiceDepsForTests,
  MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT,
  MessageSearchCursorError,
  parseMessageSearchWalkCursor,
  searchMessagesForAgent,
  type MessageSearchPage,
  type MessageSearchWalkCursor,
} from "./searchService";

// A timeline walk whose window runs out continues
// from the window's boundary, the budget row of the whole server's timeline.
// That row can be a message in a channel the searcher cannot read, and its
// cursor was base64url(JSON {t, i}): the hidden message's id and exact time.
// Both walks (the text-free channel walk and text search's
// server_timeline_walk) now hand such a boundary out sealed, and
// searchedThrough only to the minute. Pinned here: no cursor or
// searchedThrough ever names a hidden row; paging through windows with hidden
// rows returns every visible row exactly once, in order; a window with no
// visible row still moves the walk on; a tampered sealed cursor is refused.

const BUDGET = 3;
// Newest first, one second apart, off the whole minute (so the boundary's
// exact time differs from its minute): V visible (public), H hidden (private,
// the agent is not in it). Windows of BUDGET rows:
//   [V1 H H] [H H H] [H V2 V3] [H H H] [V4]
const LAYOUT = ["V", "H", "H", "H", "H", "H", "H", "V", "V", "H", "H", "H", "V"] as const;

async function seed(db: Database, slug: string, word: string) {
  const [owner] = await db.insert(users).values({ email: `${slug}-owner@test.com`, name: `${slug}Owner`, passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: slug, slug, ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: `${slug}-agent`, status: "active" }).returning();
  const [pub, priv] = await db.insert(channels).values([
    { serverId: server.id, name: `${slug}-pub`, type: "channel" },
    { serverId: server.id, name: `${slug}-priv`, type: "private" },
  ]).returning();
  const newest = Date.parse("2026-12-03T10:30:00.500Z");
  const rows = await db.insert(messages).values(LAYOUT.map((kind, index) => ({
    channelId: kind === "V" ? pub.id : priv.id,
    senderType: "user" as const,
    senderId: owner.id,
    content: `${word} ${kind}${index}`,
    searchText: `${word} ${kind}${index}`,
    createdAt: new Date(newest - index * 1000),
  }))).returning();
  const byIndex = LAYOUT.map((_, index) => rows.find((row) => row.content === `${word} ${LAYOUT[index]}${index}`)!);
  const visible = byIndex.filter((_, index) => LAYOUT[index] === "V");
  const hidden = byIndex.filter((_, index) => LAYOUT[index] === "H");
  return { server, agent, pub, visible, hidden };
}

/** Neither the cursor nor what it decodes to names a hidden row; a plain one names a visible row. */
function assertCursorNamesNoHiddenRow(
  cursor: string,
  hidden: ReadonlyArray<{ id: string; createdAt: Date }>,
  visibleIds: ReadonlySet<string>,
) {
  const decoded = cursor.startsWith("s1.") ? "" : Buffer.from(cursor, "base64url").toString("utf8");
  for (const row of hidden) {
    const second = row.createdAt.toISOString().slice(0, 19);
    assert.ok(!cursor.includes(row.id) && !decoded.includes(row.id), "the cursor never carries a hidden message's id");
    assert.ok(!decoded.includes(second), "the cursor never carries a hidden message's time");
  }
  if (decoded) {
    const { i } = JSON.parse(decoded) as { i: string };
    assert.ok(visibleIds.has(i), "a readable cursor is at a row the page returned");
  }
}

function assertSearchedThroughNamesNoHiddenRow(page: MessageSearchPage, hidden: ReadonlyArray<{ createdAt: Date }>) {
  if (!page.searchedThrough) return;
  assert.match(page.searchedThrough, /:00\.000Z$/, "searchedThrough to the whole minute");
  for (const row of hidden) assert.notEqual(page.searchedThrough, row.createdAt.toISOString());
}

async function pageThrough(
  search: (cursor?: MessageSearchWalkCursor) => Promise<MessageSearchPage>,
  fixture: { visible: ReadonlyArray<{ id: string }>; hidden: ReadonlyArray<{ id: string; createdAt: Date }> },
) {
  const visibleIds = new Set(fixture.visible.map((row) => row.id));
  const seen: string[] = [];
  const cursors: MessageSearchWalkCursor[] = [];
  let emptyIncompletePages = 0;
  let cursor: MessageSearchWalkCursor | undefined;
  for (let pages = 0; pages < 20; pages += 1) {
    const page = await search(cursor);
    seen.push(...page.results.map((row) => row.id));
    if (page.nextCursor) assertCursorNamesNoHiddenRow(page.nextCursor, fixture.hidden, visibleIds);
    assertSearchedThroughNamesNoHiddenRow(page, fixture.hidden);
    if (page.results.length === 0 && page.incomplete) {
      assert.ok(page.nextCursor, "a window with no visible row still continues");
      emptyIncompletePages += 1;
    }
    if (!page.nextCursor) {
      cursor = undefined;
      break;
    }
    assert.notEqual(page.nextCursor, cursor, "the walk moves on");
    assert.equal(parseMessageSearchWalkCursor(page.nextCursor), page.nextCursor, "the routes accept it back");
    cursors.push(page.nextCursor);
    cursor = page.nextCursor;
  }
  assert.equal(cursor, undefined, "the walk reaches the end");
  assert.deepEqual(seen, fixture.visible.map((row) => row.id), "every visible row once, newest first");
  assert.ok(emptyIncompletePages >= 2, "fixture: two windows hold no visible row");
  return cursors;
}

function tamper(cursor: MessageSearchWalkCursor): MessageSearchWalkCursor {
  const at = cursor.length - 5;
  const flipped = cursor[at] === "A" ? "B" : "A";
  return `${cursor.slice(0, at)}${flipped}${cursor.slice(at + 1)}` as MessageSearchWalkCursor;
}

test("text-free channel walk: window boundaries are sealed, never a hidden row; paging covers every visible row once and moves past all-hidden windows", async ({ db }) => {
  const fixture = await seed(db, "seal857c", "c857");
  // Scope 1 over a heads limit of 0: the channel walk, BUDGET rows a window.
  __setSearchServiceDepsForTests({ channelHeadsScopeLimit: 0, channelWalkTimelineRowBudget: BUDGET });
  try {
    const search = (cursor?: MessageSearchWalkCursor) => searchMessagesForAgent({
      serverId: fixture.server.id, agentId: fixture.agent.id, query: "", channelId: fixture.pub.id, historyCutoff: undefined, limit: 20,
      ...(cursor ? { cursor } : {}),
    });
    const first = await search();
    assert.deepEqual(first.results.map((row) => row.id), [fixture.visible[0]!.id]);
    assert.equal(first.incomplete, true);
    assert.ok(first.nextCursor?.startsWith("s1."), "the first window ends at a hidden row: sealed");

    const cursors = await pageThrough(search, fixture);
    // A tampered sealed cursor is no cursor: the routes refuse it (400), and so does the service.
    const sealed = cursors.find((cursor) => cursor.startsWith("s1."))!;
    assert.equal(parseMessageSearchWalkCursor(tamper(sealed)), null);
    await assert.rejects(search(tamper(sealed)), (error: unknown) => error instanceof MessageSearchCursorError && error.status === 400);
    // A plain cursor at a row the client read keeps working (older clients, filled pages).
    const plain = Buffer.from(JSON.stringify({ t: "2026-12-03T10:30:00.500000Z", i: fixture.visible[0]!.id })).toString("base64url");
    assert.equal(parseMessageSearchWalkCursor(plain), plain);
    const fromPlain = await search(plain as MessageSearchWalkCursor);
    assert.deepEqual(fromPlain.results, [], "the next window below V1 holds no visible row");
    assert.ok(fromPlain.nextCursor?.startsWith("s1."));
  } finally {
    __resetSearchServiceDepsForTests();
  }
});

test("text search server_timeline_walk: window boundaries are sealed, never a hidden row; paging covers every visible row once and moves past all-hidden windows", async ({ db }) => {
  const fixture = await seed(db, "seal857t", "t857word");
  const dialect = new PgDialect();
  // The text-match estimate over the collect-first limit: the recent sort walks the server timeline.
  __setSearchServiceDepsForTests({
    walkTimelineRowBudget: BUDGET,
    isJointConversationWalkEnabled: async () => false,
    executeSearchSql: (async (statement: SQL, execOptions?: { signal?: AbortSignal }) => {
      const rendered = dialect.sqlToQuery(statement).sql.trim();
      if (rendered.startsWith("EXPLAIN (FORMAT JSON)")) {
        return { rows: [{ "QUERY PLAN": [{ Plan: { "Node Type": "Bitmap Heap Scan", "Plan Rows": MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT + 1 } }] }] };
      }
      return executeSearchSqlFromDb(statement, execOptions);
    }) as typeof executeSearchSqlFromDb,
  } as never);
  try {
    const search = (cursor?: MessageSearchWalkCursor) => searchMessagesForAgent({
      serverId: fixture.server.id, agentId: fixture.agent.id, query: "t857word", sort: "recent", historyCutoff: undefined, limit: 20,
      ...(cursor ? { cursor } : {}),
    });
    const first = await search();
    assert.deepEqual(first.results.map((row) => row.id), [fixture.visible[0]!.id]);
    assert.equal(first.incomplete, true);
    assert.ok(first.nextCursor?.startsWith("s1."), "the first window ends at a hidden row: sealed");

    const cursors = await pageThrough(search, fixture);
    const sealed = cursors.find((cursor) => cursor.startsWith("s1."))!;
    assert.equal(parseMessageSearchWalkCursor(tamper(sealed)), null);
    await assert.rejects(search(tamper(sealed)), (error: unknown) => error instanceof MessageSearchCursorError && error.status === 400);
  } finally {
    __resetSearchServiceDepsForTests();
  }
});
