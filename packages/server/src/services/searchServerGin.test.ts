import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { eq, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { executeSearchSql as executeSearchSqlFromDb, SEARCH_DEADLINE_GATED_MS, SEARCH_DEADLINE_MS, SearchStatementTimeoutError } from "../db/index";
import { channels, messageServerTimeline, messages } from "../db/schema";
import { createSeed } from "../test/integration/seed";
import { acceptJointChannelInvite, addHuman, createJointChannel, getOrCreateThreadForChannel } from "./channelService";
import { createMessage } from "./messageService";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import {
  __resetSearchServiceDepsForTests,
  __setSearchServiceDepsForTests,
  MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT,
  MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS,
  MESSAGE_SEARCH_RELEVANCE_TEXT_MATCH_COUNT_CAP,
  searchMessagesForUser,
} from "./searchService";
import type { MessageSearchSort, MessageSearchWalkCursor } from "./searchService";

// #raft-architecture:#29: the text match reads the searched server's
// message_server_timeline rows (0658 search_vector) instead of every server's
// messages. A viewer gets the matching messages of what they can see, joint
// conversations included, and a timeline copy that disagrees with its message
// must never show the message.
// PGlite has no btree_gin, so these run without the GIN: they pin the rows,
// not the plan.

async function seedHostAndJoint() {
  const seed = createSeed((await import("../db")).getDb());
  const hostOwner = await seed.human();
  const hostMember = await seed.human();
  const peerAdmin = await seed.human();
  const peerMember = await seed.human();
  const host = await seed.server({ owner: hostOwner, members: [hostMember] });
  const peer = await seed.server({ owner: peerAdmin, members: [peerMember] });
  const local = await seed.channel({ server: host, members: [hostOwner, hostMember] });
  const elsewhere = await seed.channel({ server: peer, members: [peerAdmin, peerMember] });
  const made = await createJointChannel({
    hostServerId: host.id,
    createdByUserId: hostOwner.id,
    name: `gin-${host.slug}`.slice(0, 40),
    targetServerSlug: peer.slug,
    invitedPeople: [`@${peerAdmin.name}`],
    userIds: [hostMember.id],
  });
  const entry = await acceptJointChannelInvite({
    inviteId: made.invites[0]!.id,
    targetServerId: peer.id,
    acceptedByUserId: peerAdmin.id,
  });
  await addHuman(entry.id, peerMember.id);
  return { host, peer, hostOwner, hostMember, peerMember, local, elsewhere, jointLocalId: made.channel.id, canonicalId: made.jointChannel.canonicalChannelId };
}

async function search(params: { userId: string; serverId: string; query: string; sort: MessageSearchSort }) {
  const page = await searchMessagesForUser({ ...params, historyCutoff: undefined, limit: 20 });
  return page.results.map((row) => row.id).sort();
}

test("server GIN text match: joint conversations included, other servers excluded", async ({ db }) => {
  const f = await seedHostAndJoint();
  const localHit = await createMessage(f.local.id, "user", f.hostMember.id, "ginsentinel deploy notes");
  const localMiss = await createMessage(f.local.id, "user", f.hostMember.id, "nothing to see");
  const jointHit = await createMessage(f.canonicalId, "user", f.peerMember.id, "ginsentinel from the peer");
  // Same term in a channel of the peer server the host member cannot see.
  await createMessage(f.elsewhere.id, "user", f.peerMember.id, "ginsentinel private to the peer");
  void localMiss;

  // The insert trigger copied the vector (0658).
  const [copied] = await db.select({ v: messageServerTimeline.searchVector }).from(messageServerTimeline).where(eq(messageServerTimeline.messageId, localHit.id));
  assert.ok(copied?.v?.includes("ginsentinel"), "the timeline row carries the message's search_vector");

  for (const sort of ["relevance", "recent"] as const) {
    const params = { userId: f.hostMember.id, serverId: f.host.id, query: "ginsentinel", sort };
    const server = await search(params);
    assert.deepEqual(server, [localHit.id, jointHit.id].sort(), `${sort}: the local and the joint message, nothing from the peer's own channel`);
  }
});

test("server GIN text match: a timeline copy that disagrees with its message never shows the message", async ({ db }) => {
  const f = await seedHostAndJoint();
  const edited = await createMessage(f.local.id, "user", f.hostMember.id, "ghostword before the edit");
  const unfilled = await createMessage(f.local.id, "user", f.hostMember.id, "ghostword not backfilled yet");

  // A stale copy: the timeline still says ghostword, the message no longer does.
  await db.execute(sql`ALTER TABLE messages DISABLE TRIGGER messages_server_timeline_update`);
  await db.update(messages).set({ content: "rewritten", searchText: "rewritten" }).where(eq(messages.id, edited.id));
  await db.execute(sql`ALTER TABLE messages ENABLE TRIGGER messages_server_timeline_update`);
  // A timeline row without a vector: dropped (the 0658 verify found none before the switch).
  await db.update(messageServerTimeline).set({ searchVector: null }).where(eq(messageServerTimeline.messageId, unfilled.id));

  for (const sort of ["relevance", "recent"] as const) {
    const params = { userId: f.hostMember.id, serverId: f.host.id, query: "ghostword", sort };
    assert.deepEqual(await search(params), [], `${sort}: the server match reads the timeline, and re-checks the message`);
  }

  // An edit through the trigger keeps the copy current.
  await db.update(messages).set({ content: "ghostword again", searchText: "ghostword again" }).where(eq(messages.id, edited.id));
  assert.deepEqual(await search({ userId: f.hostMember.id, serverId: f.host.id, query: "ghostword", sort: "recent" }), [edited.id]);
});

test("server GIN any-term fallback: skipped over the cap, counting matches before visibility", async ({ db }) => {
  const f = await seedHostAndJoint();
  const seed = createSeed(db);
  // A channel on the same server the searching member cannot see.
  const ownerOnly = await seed.channel({ server: f.host, members: [f.hostOwner], visibility: "private" });
  const visible = await createMessage(f.local.id, "user", f.hostMember.id, "capalpha release notes");
  await createMessage(ownerOnly.id, "user", f.hostOwner.id, "capalpha hidden one");
  await createMessage(ownerOnly.id, "user", f.hostOwner.id, "capbeta hidden two");
  const run = async (relaxedTextMatchCap: number, sort: MessageSearchSort = "relevance") => {
    __setSearchServiceDepsForTests({ relaxedTextMatchCap });
    try {
      // No message has both words, so only the any-term fallback can match.
      return await searchMessagesForUser({ userId: f.hostMember.id, serverId: f.host.id, query: "capalpha capbeta", sort, historyCutoff: undefined, limit: 20 });
    } finally {
      __resetSearchServiceDepsForTests();
    }
  };

  const within = await run(3);
  assert.deepEqual(within.results.map((row) => row.id), [visible.id], "3 matches, cap 3: the fallback runs");
  assert.equal(within.relaxedSkipped, undefined);

  // 3 matches on the server, 1 of them visible: the cap counts all 3.
  const over = await run(2);
  assert.deepEqual(over.results, [], "over the cap the fallback is not run, though only 1 match is visible");
  assert.equal(over.relaxedSkipped, "too_broad");
  assert.equal(over.hasMore, false);

  // Recent sort is bounded by its own plans, not by this cap.
  const recent = await run(2, "recent");
  assert.deepEqual(recent.results.map((row) => row.id), [visible.id]);
  assert.equal(recent.relaxedSkipped, undefined);
});

test("server GIN any-term fallback: a count past its own 2 s deadline is skipped as too broad", async ({ db: _db }) => {
  const f = await seedHostAndJoint();
  const visible = await createMessage(f.local.id, "user", f.hostMember.id, "slowalpha release notes");
  const dialect = new PgDialect();
  const run = async (countOutcome: "timeout" | "real") => {
    const countDeadlines: Array<number | undefined> = [];
    const startedAt = Date.now();
    __setSearchServiceDepsForTests({
      executeSearchSql: (async (statement: SQL, execOptions?: { signal?: AbortSignal; deadlineAt?: number }) => {
        const rendered = dialect.sqlToQuery(statement).sql;
        // The any-term count only (its tsquery ORs the terms); the all-terms
        // relevance count (search_text_match_count_gate_v0) is not under test.
        if (rendered.includes(") capped") && rendered.includes("||")) {
          countDeadlines.push(execOptions?.deadlineAt);
          // What executeCancellablePgPoolSql throws when the deadline cancels the count.
          if (countOutcome === "timeout") throw new SearchStatementTimeoutError();
        }
        return executeSearchSqlFromDb(statement, execOptions);
      }) as typeof executeSearchSqlFromDb,
    });
    try {
      const page = await searchMessagesForUser({ userId: f.hostMember.id, serverId: f.host.id, query: "slowalpha slowbeta", sort: "relevance", historyCutoff: undefined, limit: 20 });
      return { page, countDeadlines, startedAt, finishedAt: Date.now() };
    } finally {
      __resetSearchServiceDepsForTests();
    }
  };

  const timedOut = await run("timeout");
  assert.equal(timedOut.countDeadlines.length, 1, "the any-term count ran once");
  const deadlineAt = timedOut.countDeadlines[0]!;
  assert.ok(deadlineAt <= timedOut.finishedAt + MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS, "the count gets its own 2 s deadline");
  assert.ok(deadlineAt < timedOut.startedAt + SEARCH_DEADLINE_MS, "tighter than the search's deadline");
  assert.deepEqual(timedOut.page.results, [], "a count that timed out does not run the fallback");
  assert.equal(timedOut.page.relaxedSkipped, "too_broad", "same answer as over the cap");
  assert.equal(timedOut.page.hasMore, false);

  const counted = await run("real");
  assert.deepEqual(counted.page.results.map((row) => row.id), [visible.id], "a count that finishes in time runs the fallback");
  assert.equal(counted.page.relaxedSkipped, undefined);
});

// search_text_match_count_gate_v0 (#raft-architecture:#73): once the planner
// estimate admits a relevance term, the matches ranking would read are counted
// (cap + 1, own 2 s deadline). On, over the cap or past the count's deadline
// the page is the recent sort's, marked relevanceFallback; off (record-only)
// the count only goes to the trace and the search ranks as before.
test("relevance count gate: within the cap ranks; over it, enforced answers newest first, record-only ranks as before", async ({ db }) => {
  const f = await seedHostAndJoint();
  const seed = createSeed(db);
  // Counted before visibility: a match the member cannot see still counts.
  const ownerOnly = await seed.channel({ server: f.host, members: [f.hostOwner], visibility: "private" });
  const older = await postAt(f.local.id, f.hostMember.id, "gatealpha gatealpha gatealpha dense", 30);
  const newer = await postAt(f.local.id, f.hostMember.id, "gatealpha once", 10);
  await createMessage(ownerOnly.id, "user", f.hostOwner.id, "gatealpha hidden");
  const run = async (relevanceTextMatchCountCap: number, enforced: boolean) => {
    __setSearchServiceDepsForTests({ relevanceTextMatchCountCap, isTextMatchCountGateEnabled: async () => enforced });
    try {
      return await searchMessagesForUser({ userId: f.hostMember.id, serverId: f.host.id, query: "gatealpha", sort: "relevance", historyCutoff: undefined, limit: 20 });
    } finally {
      __resetSearchServiceDepsForTests();
    }
  };

  const within = await run(3, true);
  assert.equal(within.relevanceFallback, undefined, "3 matches, cap 3: ranked");
  assert.deepEqual(within.results.map((row) => row.id), [older.id, newer.id], "ranked: the denser match first");

  const over = await run(2, true);
  assert.equal(over.relevanceFallback, "too_broad", "3 matches (1 invisible), cap 2: answered newest first");
  assert.deepEqual(over.results.map((row) => row.id), [newer.id, older.id]);

  const recordOnly = await run(2, false);
  assert.equal(recordOnly.relevanceFallback, undefined, "flag off: the count only records, the search ranks");
  assert.deepEqual(recordOnly.results.map((row) => row.id), [older.id, newer.id]);
});

test("relevance count gate: over the cap or past its 2 s deadline the enforced search walks newest first without a second count; off it ranks", async ({ db: _db }) => {
  const f = await seedHostAndJoint();
  const hit = await createMessage(f.local.id, "user", f.hostMember.id, "gatebeta release notes");
  const dialect = new PgDialect();
  const walkShape = /\bFROM message_server_timeline t JOIN messages m ON m\.id = t\.message_id\b/;
  const run = async (countOutcome: "timeout" | "over_cap" | "failed", enforced: boolean, offset = 0) => {
    const countDeadlines: Array<number | undefined> = [];
    const searchDeadlines = new Set<number | undefined>();
    const pages: string[] = [];
    const startedAt = Date.now();
    __setSearchServiceDepsForTests({
      isTextMatchCountGateEnabled: async () => enforced,
      executeSearchSql: (async (statement: SQL, execOptions?: { signal?: AbortSignal; deadlineAt?: number }) => {
        const rendered = dialect.sqlToQuery(statement).sql.replace(/\s+/g, " ").trim();
        if (rendered.includes(") capped")) {
          countDeadlines.push(execOptions?.deadlineAt);
          // What executeCancellablePgPoolSql throws when the deadline cancels the count.
          if (countOutcome === "timeout") throw new SearchStatementTimeoutError();
          // Any other failure of the count (not a timeout).
          if (countOutcome === "failed") throw new Error("boom");
          return { rows: [{ matches: MESSAGE_SEARCH_RELEVANCE_TEXT_MATCH_COUNT_CAP + 1 }] };
        }
        searchDeadlines.add(execOptions?.deadlineAt);
        if (!rendered.startsWith("EXPLAIN")) pages.push(rendered);
        return executeSearchSqlFromDb(statement, execOptions);
      }) as typeof executeSearchSqlFromDb,
    });
    // The search runs under a request span, so its finished event is readable.
    const sink = new MemoryTraceSink();
    let nextSpanId = 0;
    const tracer = new BasicTracer({
      sink,
      traceIdGenerator: () => "7".repeat(32),
      spanIdGenerator: () => (++nextSpanId).toString(16).padStart(16, "0"),
    });
    const request = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
    try {
      const page = await runWithTraceSpan(request, () => searchMessagesForUser({ userId: f.hostMember.id, serverId: f.host.id, query: "gatebeta", sort: "relevance", historyCutoff: undefined, limit: 20, offset }), tracer);
      request.end("ok");
      const finished = sink.getAllSpans()
        .find((span) => span.name === "server.http.request")
        ?.events.find((event) => event.name === "message_search.query.finished");
      return { page, finished, countDeadlines, searchDeadlines: [...searchDeadlines], pages, startedAt, finishedAt: Date.now() };
    } finally {
      __resetSearchServiceDepsForTests();
    }
  };

  for (const countOutcome of ["timeout", "over_cap"] as const) {
    const enforced = await run(countOutcome, true);
    assert.equal(enforced.page.relevanceFallback, "too_broad", `${countOutcome}: answered newest first`);
    assert.deepEqual(enforced.page.results.map((row) => row.id), [hit.id]);
    // The PGlite estimate is far under the collect-first limit, so only the
    // relevance count's verdict sends the recent plan to the walk.
    assert.equal(enforced.countDeadlines.length, 1, `${countOutcome}: counted once, the recent plan does not count again`);
    assert.match(enforced.pages.at(-1) ?? "", walkShape, `${countOutcome}: the recent plan walks instead of collecting first`);
    const countDeadline = enforced.countDeadlines[0]!;
    assert.ok(countDeadline <= enforced.finishedAt + MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS, "the count gets its own 2 s deadline");
    // On: the search deadline is the gated 18 s, one for every other statement.
    assert.equal(enforced.searchDeadlines.length, 1);
    const deadline = enforced.searchDeadlines[0]!;
    assert.ok(deadline >= enforced.startedAt + SEARCH_DEADLINE_GATED_MS && deadline <= enforced.finishedAt + SEARCH_DEADLINE_GATED_MS);
    assert.ok(countDeadline < deadline, "tighter than the search's deadline");

    const recordOnly = await run(countOutcome, false);
    assert.equal(recordOnly.page.relevanceFallback, undefined, `${countOutcome}, flag off: ranked as before`);
    assert.deepEqual(recordOnly.page.results.map((row) => row.id), [hit.id]);
    assert.equal(recordOnly.countDeadlines.length, 1, "flag off: the count still runs, to be recorded");
    assert.doesNotMatch(recordOnly.pages.at(-1) ?? "", walkShape);
    // Off: the search keeps the 28 s deadline.
    assert.equal(recordOnly.searchDeadlines.length, 1);
    const offDeadline = recordOnly.searchDeadlines[0]!;
    assert.ok(offDeadline >= recordOnly.startedAt + SEARCH_DEADLINE_MS && offDeadline <= recordOnly.finishedAt + SEARCH_DEADLINE_MS);
  }

  // A count that fails otherwise (not a timeout). Off (record-only) the
  // failure is recorded and the page ranks as before; on, the search fails
  // as it would have before the gate.
  const failedRecordOnly = await run("failed", false);
  assert.equal(failedRecordOnly.page.relevanceFallback, undefined, "count failed, flag off: ranked as before");
  assert.deepEqual(failedRecordOnly.page.results.map((row) => row.id), [hit.id]);
  assert.doesNotMatch(failedRecordOnly.pages.at(-1) ?? "", walkShape);
  assert.equal(failedRecordOnly.finished?.attrs?.relevance_text_match_count_verdict, "count_failed");
  assert.equal(failedRecordOnly.finished?.attrs?.relevance_text_match_count_would_fallback, false);
  assert.equal(failedRecordOnly.finished?.attrs?.relevance_text_match_count_gate, "record_only");
  await assert.rejects(run("failed", true), /boom/, "count failed, flag on: the search rejects");

  // A continuation page (offset > 0), flag on: a count timeout is
  // nondeterministic, so it does not switch this page to newest first (the
  // pages of one search keep one order); it is recorded and the page ranks.
  // Over the cap is deterministic and still falls back.
  const continuedTimeout = await run("timeout", true, 1);
  assert.equal(continuedTimeout.page.relevanceFallback, undefined, "offset 1, count timeout, flag on: still ranked");
  assert.equal(continuedTimeout.countDeadlines.length, 1);
  assert.doesNotMatch(continuedTimeout.pages.at(-1) ?? "", walkShape);
  assert.equal(continuedTimeout.finished?.attrs?.relevance_text_match_count_verdict, "count_timeout");
  assert.equal(continuedTimeout.finished?.attrs?.relevance_text_match_count_would_fallback, false);
  assert.equal(continuedTimeout.finished?.attrs?.relevance_fallback_reason, undefined);
  const continuedOver = await run("over_cap", true, 1);
  assert.equal(continuedOver.page.relevanceFallback, "too_broad", "offset 1, over the cap, flag on: newest first");
  assert.equal(continuedOver.finished?.attrs?.relevance_fallback_reason, "count_over_cap");

  // A failed flag read is off: record-only, 28 s.
  const failedReadDeadlines = new Set<number | undefined>();
  const failedReadStartedAt = Date.now();
  __setSearchServiceDepsForTests({
    isTextMatchCountGateEnabled: async () => { throw new Error("flag read failed"); },
    executeSearchSql: (async (statement: SQL, execOptions?: { signal?: AbortSignal; deadlineAt?: number }) => {
      if (!dialect.sqlToQuery(statement).sql.includes(") capped")) failedReadDeadlines.add(execOptions?.deadlineAt);
      return executeSearchSqlFromDb(statement, execOptions);
    }) as typeof executeSearchSqlFromDb,
  });
  try {
    const page = await searchMessagesForUser({ userId: f.hostMember.id, serverId: f.host.id, query: "gatebeta", sort: "relevance", historyCutoff: undefined, limit: 20 });
    const failedReadFinishedAt = Date.now();
    assert.deepEqual(page.results.map((row) => row.id), [hit.id]);
    assert.equal(page.relevanceFallback, undefined);
    assert.equal(failedReadDeadlines.size, 1, "one deadline for every search statement");
    const failedReadDeadline = [...failedReadDeadlines][0]!;
    assert.ok(
      failedReadDeadline >= failedReadStartedAt + SEARCH_DEADLINE_MS && failedReadDeadline <= failedReadFinishedAt + SEARCH_DEADLINE_MS,
      "a failed flag read keeps the 28 s deadline",
    );
  } finally {
    __resetSearchServiceDepsForTests();
  }
});

// search_joint_conversation_walk_v0: the recent sort's server timeline walk
// also walks the visible joint conversations (message_server_timeline
// .conversation_id, 0764) under its own row budget, merged newest first.
// The text-match estimate is pinned above the collect-first limit so every
// search here takes the walk.
function walkDeps(options: { jointWalk: boolean; budget?: number }) {
  const dialect = new PgDialect();
  const executed: string[] = [];
  /** The ids each candidate statement returned, before the joint projection. */
  const statementRowIds: string[][] = [];
  __setSearchServiceDepsForTests({
    isJointConversationWalkEnabled: async () => options.jointWalk,
    ...(options.budget ? { walkTimelineRowBudget: options.budget } : {}),
    executeSearchSql: (async (statement: SQL, execOptions?: { signal?: AbortSignal }) => {
      const rendered = dialect.sqlToQuery(statement).sql.replace(/\s+/g, " ").trim();
      if (rendered.startsWith("EXPLAIN (FORMAT JSON)")) {
        return { rows: [{ "QUERY PLAN": [{ Plan: { "Node Type": "Bitmap Heap Scan", "Plan Rows": MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT + 1 } }] }] };
      }
      executed.push(rendered);
      const result = await executeSearchSqlFromDb(statement, execOptions);
      if (rendered.includes("search_candidates AS")) statementRowIds.push((result.rows as Array<{ id: string }>).map((row) => row.id));
      return result;
    }) as typeof executeSearchSqlFromDb,
  });
  return { executed, statementRowIds };
}

const WALK_BASE = Date.parse("2030-01-01T00:00:00.000Z");

/** A message at WALK_BASE minus `minutesBefore` (after every fixture message, in a known order). */
async function postAt(channelId: string, senderId: string, content: string, minutesBefore: number) {
  const message = await createMessage(channelId, "user", senderId, content);
  const createdAt = new Date(WALK_BASE - minutesBefore * 60_000);
  // Through the update trigger, which re-derives the timeline row.
  await (await import("../db")).getDb().update(messages).set({ createdAt }).where(eq(messages.id, message.id));
  return { ...message, createdAt };
}

async function recentPage(f: Awaited<ReturnType<typeof seedHostAndJoint>>, query: string, limit: number, cursor?: MessageSearchWalkCursor) {
  return searchMessagesForUser({
    userId: f.hostMember.id,
    serverId: f.host.id,
    query,
    sort: "recent",
    historyCutoff: undefined,
    limit,
    ...(cursor ? { cursor } : {}),
  });
}

test("joint conversation walk: host and joint messages merged newest first; off, the walk reads this server only", async ({ db }) => {
  void db; // starts the test database
  const f = await seedHostAndJoint();
  const h1 = await postAt(f.local.id, f.hostMember.id, "jointwalk host one", 1);
  const j1 = await postAt(f.canonicalId, f.peerMember.id, "jointwalk joint one", 2);
  const h2 = await postAt(f.local.id, f.hostMember.id, "jointwalk host two", 3);
  const j2 = await postAt(f.canonicalId, f.peerMember.id, "jointwalk joint two", 4);
  try {
    const on = walkDeps({ jointWalk: true });
    const page = await recentPage(f, "jointwalk", 20);
    assert.deepEqual(page.results.map((row) => row.id), [h1.id, j1.id, h2.id, j2.id]);
    assert.equal(page.results[1]!.channelId, f.jointLocalId, "the joint hit is projected to the local channel");
    assert.ok(on.executed.some((rendered) => /\bsearch_candidates AS\b.*\bWHERE t\.conversation_id = \$\d+::uuid\b/.test(rendered)), "the joint lane, one branch per conversation");
    assert.ok(on.executed.some((rendered) => /\bWHERE t\.conversation_id = \$\d+::uuid\b.*\bOFFSET \$\d+ LIMIT 2\b/.test(rendered)), "the joint lane's frontier");
    __resetSearchServiceDepsForTests();

    const off = walkDeps({ jointWalk: false });
    const today = await recentPage(f, "jointwalk", 20);
    assert.deepEqual(today.results.map((row) => row.id), [h1.id, h2.id], "flag off: this server's timeline only");
    assert.ok(off.executed.some((rendered) => /\bFROM message_server_timeline t JOIN messages m ON m\.id = t\.message_id\b/.test(rendered)), "still the timeline walk");
    assert.ok(off.executed.every((rendered) => !/\bt\.conversation_id\b/.test(rendered)), "no joint lane, no joint frontier");
  } finally {
    __resetSearchServiceDepsForTests();
  }
});

test("joint conversation walk: visibility stays per channel inside a visible joint conversation", async ({ db }) => {
  const f = await seedHostAndJoint();
  const root = await postAt(f.canonicalId, f.peerMember.id, "jointvis root", 1);
  const live = await getOrCreateThreadForChannel(f.jointLocalId, root.id, f.hostMember.id, "user");
  const inLive = await postAt(live.canonicalThreadChannelId, f.peerMember.id, "jointvis live thread reply", 2);
  const gone = await postAt(f.canonicalId, f.peerMember.id, "parent of a deleted thread", 3);
  const deleted = await getOrCreateThreadForChannel(f.jointLocalId, gone.id, f.hostMember.id, "user");
  const inDeleted = await postAt(deleted.canonicalThreadChannelId, f.peerMember.id, "jointvis deleted thread reply", 4);
  await db.update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, deleted.canonicalThreadChannelId));
  // Both threads' rows carry the conversation: only visibility can drop one.
  const [row] = await db.select({ c: messageServerTimeline.conversationId }).from(messageServerTimeline).where(eq(messageServerTimeline.messageId, inDeleted.id));
  assert.equal(row?.c, f.canonicalId);
  try {
    const { statementRowIds } = walkDeps({ jointWalk: true });
    const page = await recentPage(f, "jointvis", 20);
    assert.deepEqual(page.results.map((result) => result.id), [root.id, inLive.id]);
    assert.ok(statementRowIds.length > 0 && statementRowIds.every((ids) => !ids.includes(inDeleted.id)), "dropped by the statement, not only by the projection");
  } finally {
    __resetSearchServiceDepsForTests();
  }
});

test("joint conversation walk: host and joint messages interleaved across pages, each exactly once", async ({ db }) => {
  void db; // starts the test database
  const f = await seedHostAndJoint();
  const h1 = await postAt(f.local.id, f.hostMember.id, "jointpage h1", 1);
  const j1 = await postAt(f.canonicalId, f.peerMember.id, "jointpage j1", 2);
  const h2 = await postAt(f.local.id, f.hostMember.id, "jointpage h2", 3);
  const j2 = await postAt(f.canonicalId, f.peerMember.id, "jointpage j2", 4);
  const h3 = await postAt(f.local.id, f.hostMember.id, "jointpage h3", 5);
  try {
    walkDeps({ jointWalk: true });
    const first = await recentPage(f, "jointpage", 2);
    assert.deepEqual(first.results.map((row) => row.id), [h1.id, j1.id]);
    assert.equal(first.hasMore, true);
    assert.ok(first.nextCursor);
    const second = await recentPage(f, "jointpage", 2, first.nextCursor);
    assert.deepEqual(second.results.map((row) => row.id), [h2.id, j2.id]);
    assert.equal(second.hasMore, true);
    const third = await recentPage(f, "jointpage", 2, second.nextCursor);
    assert.deepEqual(third.results.map((row) => row.id), [h3.id]);
    assert.equal(third.hasMore, false);
    assert.equal(third.incomplete, undefined);
    assert.equal(third.nextCursor, undefined);
  } finally {
    __resetSearchServiceDepsForTests();
  }
});

test("joint conversation walk: each lane has its own budget; the window ends at the later lane's budget row", async ({ db }) => {
  void db; // starts the test database
  const f = await seedHostAndJoint();
  // Newest first: J1 H1 J2 H2 J3 H3 J4 H4 (minutes before WALK_BASE).
  const j1 = await postAt(f.canonicalId, f.peerMember.id, "jointbudget j1", 1);
  await postAt(f.local.id, f.hostMember.id, "filler h1", 2);
  const j2 = await postAt(f.canonicalId, f.peerMember.id, "filler j2", 3);
  await postAt(f.local.id, f.hostMember.id, "filler h2", 4);
  await postAt(f.canonicalId, f.peerMember.id, "filler j3", 5);
  const h3 = await postAt(f.local.id, f.hostMember.id, "jointbudget h3", 6);
  const j4 = await postAt(f.canonicalId, f.peerMember.id, "jointbudget j4", 7);
  await postAt(f.local.id, f.hostMember.id, "filler h4", 8);
  try {
    walkDeps({ jointWalk: true, budget: 2 });
    // Host budget row H2, joint budget row J2: the window ends at J2, the later.
    const first = await recentPage(f, "jointbudget", 5);
    assert.deepEqual(first.results.map((row) => row.id), [j1.id]);
    assert.equal(first.incomplete, true);
    assert.equal(first.hasMore, false);
    assert.equal(first.searchedThrough, j2.createdAt.toISOString(), "the joint lane's budget row, not the host's older one");
    assert.ok(first.nextCursor);

    const seen = [...first.results.map((row) => row.id)];
    let cursor: MessageSearchWalkCursor | undefined = first.nextCursor;
    for (let pages = 0; cursor && pages < 20; pages += 1) {
      const page = await recentPage(f, "jointbudget", 5, cursor);
      seen.push(...page.results.map((row) => row.id));
      cursor = page.nextCursor;
    }
    assert.equal(cursor, undefined, "the walk reaches the end");
    assert.deepEqual(seen, [j1.id, h3.id, j4.id], "continuing finds the rest, in order, once each");
  } finally {
    __resetSearchServiceDepsForTests();
  }
});

// The joint walk's lanes check visibility by key (each lane looks up its
// rows' channels against search_visible_root_ids / search_storage_root_ids,
// before its LIMIT) instead of one visible_channels set every lane shares,
// which Postgres materializes in full (prod 11-26: 37k channels, 7.3 s cold).
// Same rows as the shared set, page for page.
async function seedLaneVisibility() {
  const f = await seedHostAndJoint();
  const seed = createSeed((await import("../db")).getDb());
  const hidden = await seed.channel({ server: f.host, members: [f.hostOwner], visibility: "private" });
  return { ...f, hidden };
}

test("joint conversation walk by key: newest matches invisible, pages stay full, threads under visible roots kept", async ({ db }) => {
  const f = await seedLaneVisibility();
  // Newest first. The six newest matches are in a channel the member cannot
  // see (and a thread under it): a check after the merged LIMIT would leave
  // the first pages short.
  const hiddenRoot = await postAt(f.hidden.id, f.hostOwner.id, "lanekey hidden root", 1);
  const hiddenThread = await getOrCreateThreadForChannel(f.hidden.id, hiddenRoot.id, f.hostOwner.id, "user");
  for (let minute = 2; minute <= 5; minute += 1) await postAt(f.hidden.id, f.hostOwner.id, `lanekey hidden ${minute}`, minute);
  await postAt(hiddenThread.id, f.hostOwner.id, "lanekey hidden thread reply", 6);
  const h1 = await postAt(f.local.id, f.hostMember.id, "lanekey host root", 7);
  const localThread = await getOrCreateThreadForChannel(f.local.id, h1.id, f.hostMember.id, "user");
  const h2 = await postAt(localThread.id, f.hostMember.id, "lanekey host thread reply", 8);
  const j1 = await postAt(f.canonicalId, f.peerMember.id, "lanekey joint root", 9);
  const jointThread = await getOrCreateThreadForChannel(f.jointLocalId, j1.id, f.hostMember.id, "user");
  const j2 = await postAt(jointThread.canonicalThreadChannelId, f.peerMember.id, "lanekey joint thread reply", 10);
  const goneParent = await postAt(f.local.id, f.hostMember.id, "parent of a deleted local thread", 11);
  const goneThread = await getOrCreateThreadForChannel(f.local.id, goneParent.id, f.hostMember.id, "user");
  const gone = await postAt(goneThread.id, f.hostMember.id, "lanekey deleted local thread reply", 12);
  await db.update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, goneThread.id));
  const h3 = await postAt(f.local.id, f.hostMember.id, "lanekey host oldest", 13);
  const expected = [h1.id, h2.id, j1.id, j2.id, h3.id];
  try {
    const { executed, statementRowIds } = walkDeps({ jointWalk: true });
    const seen: string[] = [];
    let page = await recentPage(f, "lanekey", 2);
    for (let pages = 0; ; pages += 1) {
      seen.push(...page.results.map((row) => row.id));
      if (!page.nextCursor || pages > 10) break;
      assert.equal(page.results.length, 2, "every page but the last is full");
      page = await recentPage(f, "lanekey", 2, page.nextCursor);
    }
    assert.deepEqual(seen, expected, "the visible matches, newest first, once each");
    assert.equal(page.incomplete, undefined);
    assert.ok(statementRowIds.flat().every((id) => id !== gone.id && id !== hiddenRoot.id), "dropped inside the lanes");
    const statements = executed.filter((rendered) => rendered.includes("search_candidates AS"));
    assert.ok(statements.length > 0);
    for (const rendered of statements) {
      assert.doesNotMatch(rendered, /\bvisible_channels AS\b/, "no shared visible set");
      assert.match(rendered, /\bWITH search_visible_root_ids AS MATERIALIZED \(/);
    }
  } finally {
    __resetSearchServiceDepsForTests();
  }
});

test("joint conversation walk by key: the same rows as the shared visible set, and the same visible set", async ({ db }) => {
  const f = await seedLaneVisibility();
  const hiddenRoot = await postAt(f.hidden.id, f.hostOwner.id, "lanesame hidden", 1);
  const hiddenThread = await getOrCreateThreadForChannel(f.hidden.id, hiddenRoot.id, f.hostOwner.id, "user");
  await postAt(hiddenThread.id, f.hostOwner.id, "lanesame hidden reply", 2);
  const h1 = await postAt(f.local.id, f.hostMember.id, "lanesame host", 3);
  const localThread = await getOrCreateThreadForChannel(f.local.id, h1.id, f.hostMember.id, "user");
  await postAt(localThread.id, f.hostMember.id, "lanesame host reply", 4);
  const j1 = await postAt(f.canonicalId, f.peerMember.id, "lanesame joint", 5);
  const jointThread = await getOrCreateThreadForChannel(f.jointLocalId, j1.id, f.hostMember.id, "user");
  await postAt(jointThread.canonicalThreadChannelId, f.peerMember.id, "lanesame joint reply", 6);
  const goneParent = await postAt(f.canonicalId, f.peerMember.id, "lanesame joint deleted parent", 7);
  const goneThread = await getOrCreateThreadForChannel(f.jointLocalId, goneParent.id, f.hostMember.id, "user");
  await postAt(goneThread.canonicalThreadChannelId, f.peerMember.id, "lanesame joint deleted reply", 8);
  await db.update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, goneThread.canonicalThreadChannelId));
  for (let minute = 9; minute <= 14; minute += 1) {
    await postAt(minute % 2 ? f.local.id : f.canonicalId, minute % 2 ? f.hostMember.id : f.peerMember.id, `lanesame filler ${minute}`, minute);
  }

  const { visibleRootChannelIds } = await import("./visibilityService");
  const { buildMessageSearchStatement, buildVisibleConversationRowCheckSql, buildVisibleConversationRowCheckByKeySql, buildVisibleConversationRowKeyCtes, visibleConversationRowKeys } = await import("./searchService");
  const { asServerId } = await import("@botiverse/raft-shared");
  for (const viewer of [f.hostMember, f.hostOwner]) {
    const roots = await visibleRootChannelIds({ type: "user", id: viewer.id, serverId: asServerId(f.host.id) });
    const keys = visibleConversationRowKeys(roots);
    assert.ok(keys.storageRootIds.includes(f.canonicalId), "fixture: the joint conversation is a lane");

    // The visible set itself: the host lane's and the joint lane's (which
    // passes its own conversation's rows without the hashed lookups).
    const rowsOf = async (statement: SQL) => ((await db.execute(statement)).rows as Array<{ id: string; parent: string }>)
      .map((row) => `${row.id}:${row.parent}`).sort();
    const shared = await rowsOf(sql`SELECT id::text AS id, parent_channel_id::text AS parent FROM (${buildVisibleConversationRowCheckSql(roots)}) v`);
    for (const lane of [undefined, f.canonicalId]) {
      assert.deepEqual(
        await rowsOf(sql`WITH ${buildVisibleConversationRowKeyCtes(keys)} SELECT id::text AS id, parent_channel_id::text AS parent FROM (${buildVisibleConversationRowCheckByKeySql(keys, lane)}) v`),
        shared,
        `${viewer.name}: the by-key set (lane ${lane ?? "host"}) is the shared set`,
      );
    }

    // The statement, page by page (offset), with and without a budget row.
    const tsQuery = sql`plainto_tsquery('simple', ${"lanesame"})`;
    for (const through of [undefined, { createdAt: new Date(WALK_BASE - 10 * 60_000).toISOString(), messageId: "ffffffff-ffff-4fff-bfff-ffffffffffff" }]) {
      for (const offset of [0, 2, 4]) {
        const params = {
          serverId: f.host.id,
          sort: "recent" as const,
          recentPlan: "server_timeline_walk" as const,
          walkWindow: { budget: 3000, jointConversationIds: [f.canonicalId], ...(through ? { through } : {}) },
          limit: 2,
          offset,
        };
        const run = async (statement: SQL) => ((await db.execute(statement)).rows as Array<{ id: string }>).map((row) => row.id);
        const sharedRows = await run(buildMessageSearchStatement(buildVisibleConversationRowCheckSql(roots), params, tsQuery));
        const byKeyRows = await run(buildMessageSearchStatement(buildVisibleConversationRowCheckSql(roots), { ...params, walkVisibleRowKeys: keys }, tsQuery));
        assert.deepEqual(byKeyRows, sharedRows, `${viewer.name} / offset ${offset} / through ${through ? "set" : "none"}`);
        if (offset === 0 && !through) assert.equal(sharedRows.length, 3, "fixture: a full page plus one");
      }
    }
  }
});
