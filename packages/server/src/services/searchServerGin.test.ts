import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { eq, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { executeSearchSql as executeSearchSqlFromDb, SEARCH_DEADLINE_GATED_MS, SEARCH_DEADLINE_MS, SearchStatementTimeoutError } from "../db/index";
import { channels, messageServerTimeline, messages, servers } from "../db/schema";
import { createSeed } from "../test/integration/seed";
import { acceptJointChannelInvite, addHuman, createJointChannel, getOrCreateThreadForChannel } from "./channelService";
import { createMessage } from "./messageService";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import {
  __resetSearchServiceDepsForTests,
  __setSearchServiceDepsForTests,
  MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS,
  MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS,
  MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT,
  MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS,
  MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS,
  MESSAGE_SEARCH_RELEVANCE_TEXT_MATCH_COUNT_CAP,
  searchMessagesForUser,
  MessageSearchCursorError,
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
  return { host, peer, hostOwner, hostMember, peerAdmin, peerMember, local, elsewhere, jointLocalId: made.channel.id, canonicalId: made.jointChannel.canonicalChannelId };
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

test("server GIN any-term fallback: skipped over the cap, counting only the matches the viewer can see", async ({ db }) => {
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

  // 3 matches on the server, 1 of them visible: the cap counts that 1
  // (#raft-architecture:#74; before, all 3 counted and cap 1 skipped it).
  const within = await run(1);
  assert.deepEqual(within.results.map((row) => row.id), [visible.id], "1 visible match, cap 1: the fallback runs");
  assert.equal(within.relaxedSkipped, undefined);

  const over = await run(0);
  assert.deepEqual(over.results, [], "over the cap the fallback is not run");
  assert.equal(over.relaxedSkipped, "too_broad");
  assert.equal(over.hasMore, false);

  // Recent sort is bounded by its own plans, not by this cap.
  const recent = await run(0, "recent");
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
  // Only what the member can see counts: the match in ownerOnly does not.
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

  const within = await run(2, true);
  assert.equal(within.relevanceFallback, undefined, "3 matches, 2 of them visible, cap 2: ranked");
  assert.deepEqual(within.results.map((row) => row.id), [older.id, newer.id], "ranked: the denser match first");

  const over = await run(1, true);
  assert.equal(over.relevanceFallback, "too_broad", "2 visible matches, cap 1: answered newest first");
  assert.deepEqual(over.results.map((row) => row.id), [newer.id, older.id]);

  const recordOnly = await run(1, false);
  assert.equal(recordOnly.relevanceFallback, undefined, "flag off: the count only records, the search ranks");
  assert.deepEqual(recordOnly.results.map((row) => row.id), [older.id, newer.id]);
});

// #raft-architecture:#74: both count verdicts (relevanceFallback from the
// relevance count gate, relaxedSkipped from the any-term cap) are on the
// viewer's page, so they count only matches the viewer could get there: not a
// private channel they are not in, not another Joint Channel's storage
// channel on the joint storage server their own joint conversations make the
// text match read, not messages behind a Free plan's window. The same matches
// where the viewer can see them still trip both.
async function countVerdicts(params: { userId: string; serverId: string; strictWord: string; otherWord: string; historyCutoff?: Date }) {
  __setSearchServiceDepsForTests({
    relevanceTextMatchCountCap: 1,
    relaxedTextMatchCap: 1,
    isTextMatchCountGateEnabled: async () => true,
  });
  const sink = new MemoryTraceSink();
  let nextSpanId = 0;
  const tracer = new BasicTracer({
    sink,
    traceIdGenerator: () => "8".repeat(32),
    spanIdGenerator: () => (++nextSpanId).toString(16).padStart(16, "0"),
  });
  const run = async (query: string) => {
    sink.clear();
    const request = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
    const page = await runWithTraceSpan(request, () => searchMessagesForUser({
      userId: params.userId,
      serverId: params.serverId,
      query,
      sort: "relevance",
      historyCutoff: params.historyCutoff,
      limit: 20,
    }), tracer);
    request.end("ok");
    const spans = sink.getAllSpans();
    const finished = spans.find((span) => span.name === "server.http.request")
      ?.events.find((event) => event.name === "message_search.query.finished");
    const relaxedCount = spans.find((span) => span.attrs?.query_name === "messages.search.relaxed_text_match_count");
    return { page, finished, relaxedCount };
  };
  try {
    // One word: only the relevance count gate decides (enforced, cap 1).
    const gate = await run(params.strictWord);
    // Two words no message has together: the any-term fallback's cap decides (cap 1).
    const relaxed = await run(`${params.strictWord} ${params.otherWord}`);
    return {
      relevanceFallback: gate.page.relevanceFallback,
      relevanceCountedRows: gate.finished?.attrs?.relevance_text_match_counted_rows,
      relevanceResults: gate.page.results.map((row) => row.id),
      relaxedSkipped: relaxed.page.relaxedSkipped,
      relaxedCountedRows: relaxed.relaxedCount?.attrs?.relaxed_text_match_rows,
      relaxedServerCount: relaxed.relaxedCount?.attrs?.search_text_match_server_count,
      relaxedResults: relaxed.page.results.map((row) => row.id),
    };
  } finally {
    __resetSearchServiceDepsForTests();
  }
}

/** Two matches of `strictWord` and one of `otherWord`: over cap 1 on both counts wherever they are visible. */
async function postCountFixture(channelId: string, senderId: string, strictWord: string, otherWord: string, minutesBefore?: number) {
  const post = (content: string, offset: number) => minutesBefore === undefined
    ? createMessage(channelId, "user", senderId, content)
    : postAt(channelId, senderId, content, minutesBefore + offset);
  return [
    await post(`${strictWord} first`, 0),
    await post(`${strictWord} second`, 1),
    await post(`${otherWord} third`, 2),
  ];
}

test("count verdicts: matches only in a private channel the viewer is not in are not too broad; its member still is", async ({ db }) => {
  const f = await seedHostAndJoint();
  const ownerOnly = await createSeed(db).channel({ server: f.host, members: [f.hostOwner], visibility: "private" });
  await postCountFixture(ownerOnly.id, f.hostOwner.id, "vispriva", "visprivb");

  const outsider = await countVerdicts({ userId: f.hostMember.id, serverId: f.host.id, strictWord: "vispriva", otherWord: "visprivb" });
  assert.equal(outsider.relevanceFallback, undefined, "gate: nothing visible to count");
  assert.equal(outsider.relevanceCountedRows, 0);
  assert.deepEqual(outsider.relevanceResults, []);
  assert.equal(outsider.relaxedSkipped, undefined, "any-term cap: nothing visible to count, so the fallback runs");
  assert.equal(outsider.relaxedCountedRows, 0);
  assert.deepEqual(outsider.relaxedResults, []);

  const member = await countVerdicts({ userId: f.hostOwner.id, serverId: f.host.id, strictWord: "vispriva", otherWord: "visprivb" });
  assert.equal(member.relevanceFallback, "too_broad", "control: the channel's member counts 2 > cap 1");
  assert.equal(member.relevanceCountedRows, 2);
  assert.equal(member.relaxedSkipped, "too_broad", "control: the channel's member counts 3 > cap 1");
  assert.equal(member.relaxedCountedRows, 2, "cap + 1");
});

test("count verdicts: matches only in another Joint Channel's storage channel are not too broad, though the text match reads that server", async ({ db: _db }) => {
  const f = await seedHostAndJoint();
  const db = (await import("../db")).getDb();
  const seed = createSeed(db);
  // A free server may be in one external channel; the peer is in the host's
  // already, so it is paid to host a second (externalChannelLimitService).
  await db.update(servers).set({ plan: "pro" }).where(eq(servers.id, f.peer.id));
  // A joint conversation between the peer and a third server, which the host
  // member is not in. Its storage channel is on the joint storage server, the
  // same server the host member's own joint conversation makes the text
  // match read (resolveTextMatchServerIds).
  const thirdOwner = await seed.human();
  const third = await seed.server({ owner: thirdOwner });
  const other = await createJointChannel({
    hostServerId: f.peer.id,
    createdByUserId: f.peerAdmin.id,
    name: `gin-other-${f.peer.slug}`.slice(0, 40),
    targetServerSlug: third.slug,
    invitedPeople: [`@${thirdOwner.name}`],
    userIds: [f.peerMember.id],
  });
  await acceptJointChannelInvite({
    inviteId: other.invites[0]!.id,
    targetServerId: third.id,
    acceptedByUserId: thirdOwner.id,
  });
  await postCountFixture(other.jointChannel.canonicalChannelId, f.peerMember.id, "visjointa", "visjointb");

  const outsider = await countVerdicts({ userId: f.hostMember.id, serverId: f.host.id, strictWord: "visjointa", otherWord: "visjointb" });
  assert.equal(outsider.relaxedServerCount, 2, "fixture: the text match reads the joint storage server too");
  assert.equal(outsider.relevanceFallback, undefined, "gate: the other conversation's matches are not counted");
  assert.equal(outsider.relevanceCountedRows, 0);
  assert.equal(outsider.relaxedSkipped, undefined, "any-term cap: the other conversation's matches are not counted");
  assert.equal(outsider.relaxedCountedRows, 0);
  assert.deepEqual(outsider.relaxedResults, []);

  const member = await countVerdicts({ userId: f.peerMember.id, serverId: f.peer.id, strictWord: "visjointa", otherWord: "visjointb" });
  assert.equal(member.relevanceFallback, "too_broad", "control: a member of that conversation counts them");
  assert.equal(member.relaxedSkipped, "too_broad");
});

test("count verdicts: matches only behind the Free plan's window are not too broad; without the window they are", async ({ db: _db }) => {
  const f = await seedHostAndJoint();
  // 120-122 minutes before WALK_BASE, the window starts 60 minutes before it.
  await postCountFixture(f.local.id, f.hostMember.id, "viswindowa", "viswindowb", 120);
  const historyCutoff = new Date(WALK_BASE - 60 * 60_000);

  const free = await countVerdicts({ userId: f.hostMember.id, serverId: f.host.id, strictWord: "viswindowa", otherWord: "viswindowb", historyCutoff });
  assert.equal(free.relevanceFallback, undefined, "gate: the window hides every match");
  assert.equal(free.relevanceCountedRows, 0);
  assert.equal(free.relaxedSkipped, undefined, "any-term cap: the window hides every match");
  assert.equal(free.relaxedCountedRows, 0);
  assert.deepEqual(free.relaxedResults, []);

  const unlimited = await countVerdicts({ userId: f.hostMember.id, serverId: f.host.id, strictWord: "viswindowa", otherWord: "viswindowb" });
  assert.equal(unlimited.relevanceFallback, "too_broad", "control: the same matches, no window");
  assert.equal(unlimited.relevanceCountedRows, 2);
  assert.equal(unlimited.relaxedSkipped, "too_broad");
});

test("relevance count gate: over the cap, or past its 2 s deadline and then past the bounded ranking's, the enforced search walks newest first without a second count; off it ranks", async ({ db: _db }) => {
  const f = await seedHostAndJoint();
  const hit = await createMessage(f.local.id, "user", f.hostMember.id, "gatebeta release notes");
  const dialect = new PgDialect();
  const walkShape = /\bFROM message_server_timeline t JOIN messages m ON m\.id = t\.message_id\b/;
  const run = async (countOutcome: "timeout" | "over_cap" | "failed", enforced: boolean, offset = 0, rankOutcome: "ok" | "timeout" | "failed" = "ok", relevanceCountTimeoutRankDeadlineMs?: number) => {
    const countDeadlines: Array<number | undefined> = [];
    const rankDeadlines: Array<number | undefined> = [];
    const searchDeadlines = new Set<number | undefined>();
    const pages: string[] = [];
    const startedAt = Date.now();
    __setSearchServiceDepsForTests({
      isTextMatchCountGateEnabled: async () => enforced,
      ...(relevanceCountTimeoutRankDeadlineMs === undefined ? {} : { relevanceCountTimeoutRankDeadlineMs }),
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
        if (!rendered.startsWith("EXPLAIN")) pages.push(rendered);
        if (rendered.includes("ts_rank_cd(")) {
          // The relevance-ranked page statement.
          rankDeadlines.push(execOptions?.deadlineAt);
          if (rankOutcome === "timeout") throw new SearchStatementTimeoutError();
          if (rankOutcome === "failed") throw new Error("rank boom");
        } else {
          searchDeadlines.add(execOptions?.deadlineAt);
        }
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
      const searchSpans = sink.getAllSpans().filter((span) => span.attrs?.query_name === "messages.search");
      return { page, finished, searchSpans, countDeadlines, rankDeadlines, searchDeadlines: [...searchDeadlines], pages, startedAt, finishedAt: Date.now() };
    } finally {
      __resetSearchServiceDepsForTests();
    }
  };

  // Count timed out, flag on, first page: ranked anyway under the bounded
  // ranking deadline, and that ranking finished: the ranked page, no fallback.
  const rankedAfterTimeout = await run("timeout", true);
  assert.equal(rankedAfterTimeout.page.relevanceFallback, undefined, "count timeout, ranking finished: ranked");
  assert.deepEqual(rankedAfterTimeout.page.results.map((row) => row.id), [hit.id]);
  assert.equal(rankedAfterTimeout.countDeadlines.length, 1);
  assert.equal(rankedAfterTimeout.rankDeadlines.length, 1, "one ranking attempt");
  assert.doesNotMatch(rankedAfterTimeout.pages.at(-1) ?? "", walkShape);
  const boundedRankDeadline = rankedAfterTimeout.rankDeadlines[0]!;
  assert.ok(boundedRankDeadline <= rankedAfterTimeout.finishedAt + MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS, "the ranking gets its own deadline (MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS)");
  assert.ok(boundedRankDeadline >= rankedAfterTimeout.startedAt + MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS, "and not shorter");
  assert.ok(boundedRankDeadline < rankedAfterTimeout.startedAt + SEARCH_DEADLINE_GATED_MS, "tighter than the search's deadline");
  assert.equal(rankedAfterTimeout.searchSpans.length, 1);
  const rankSpanDeadlineMs = rankedAfterTimeout.searchSpans[0]?.attrs?.relevance_count_timeout_rank_deadline_ms;
  assert.ok(typeof rankSpanDeadlineMs === "number" && rankSpanDeadlineMs > 0 && rankSpanDeadlineMs <= MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS);
  assert.equal(rankedAfterTimeout.finished?.attrs?.relevance_text_match_count_verdict, "count_timeout");
  assert.equal(rankedAfterTimeout.finished?.attrs?.relevance_text_match_count_would_fallback, true);
  assert.equal(rankedAfterTimeout.finished?.attrs?.relevance_fallback, undefined);
  assert.equal(rankedAfterTimeout.finished?.attrs?.relevance_fallback_reason, undefined);
  assert.equal(rankedAfterTimeout.finished?.attrs?.relevance_count_timeout_outcome, "ranked_after_count_timeout");

  // The search's own deadline nearer than the ranking's: a ranking timeout is
  // the search out of time, a 503 as before, not a newest-first page.
  await assert.rejects(
    run("timeout", true, 0, "timeout", SEARCH_DEADLINE_GATED_MS * 2),
    (error: unknown) => (error as { code?: unknown }).code === "SEARCH_TIMEOUT",
    "ranking deadline not binding: the search times out",
  );

  // Any other failure of the bounded ranking fails the search, as before: it
  // is not a reason to answer newest first.
  await assert.rejects(run("timeout", true, 0, "failed"), /rank boom/, "ranking failed otherwise: the search rejects");

  // Over the cap: newest first at once, no ranking attempted. Count timed out
  // and the bounded ranking timed out too: newest first, on a fresh statement.
  for (const [countOutcome, rankOutcome] of [["timeout", "timeout"], ["over_cap", "ok"]] as const) {
    const enforced = await run(countOutcome, true, 0, rankOutcome);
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
    assert.equal(enforced.finished?.attrs?.relevance_fallback_reason, countOutcome === "timeout" ? "count_timeout" : "count_over_cap");
    if (countOutcome === "timeout") {
      assert.equal(enforced.rankDeadlines.length, 1, "timeout: the bounded ranking ran once before the fallback");
      assert.ok(enforced.rankDeadlines[0]! < deadline, "under its own deadline");
      assert.equal(enforced.finished?.attrs?.relevance_count_timeout_outcome, "fallback_after_rank_timeout");
    } else {
      assert.equal(enforced.rankDeadlines.length, 0, "over the cap: no ranking attempted");
      assert.equal(enforced.finished?.attrs?.relevance_count_timeout_outcome, undefined);
    }

    const recordOnly = await run(countOutcome, false);
    assert.equal(recordOnly.page.relevanceFallback, undefined, `${countOutcome}, flag off: ranked as before`);
    assert.deepEqual(recordOnly.page.results.map((row) => row.id), [hit.id]);
    assert.equal(recordOnly.countDeadlines.length, 1, "flag off: the count still runs, to be recorded");
    assert.doesNotMatch(recordOnly.pages.at(-1) ?? "", walkShape);
    // Off: the search keeps the 28 s deadline, the ranking included (no bounded attempt).
    assert.equal(recordOnly.searchDeadlines.length, 1);
    const offDeadline = recordOnly.searchDeadlines[0]!;
    assert.ok(offDeadline >= recordOnly.startedAt + SEARCH_DEADLINE_MS && offDeadline <= recordOnly.finishedAt + SEARCH_DEADLINE_MS);
    assert.deepEqual(recordOnly.rankDeadlines, [offDeadline], "flag off: the ranking runs under the search's deadline");
    assert.equal(recordOnly.finished?.attrs?.relevance_count_timeout_outcome, undefined);
    assert.equal(recordOnly.finished?.attrs?.relevance_fallback_reason, undefined);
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
  assert.equal(continuedTimeout.finished?.attrs?.relevance_count_timeout_outcome, undefined, "no bounded ranking on a continuation page");
  assert.deepEqual(continuedTimeout.rankDeadlines, continuedTimeout.searchDeadlines, "ranked under the search's own deadline");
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


// #proj-o11y:#71: prod 2026-12-14, two agent searches (a short CJK word, a
// channel and a sender filter) fell back from relevance after the count timed
// out (and, since #19104, the bounded ranking too), were estimated within the
// relevance cap, collected first uncounted and ran into the 18 s deadline.
// With search_text_match_count_gate_v0 on, only that path changes: a channel
// of this server collects first under its own deadline and, if that runs out,
// answers with the channel's own messages walk; a joint conversation's channel
// walks at once. Every other channel-scoped plan is as before.
const TIMELINE_WALK_SHAPE = /\bFROM message_server_timeline t JOIN messages m ON m\.id = t\.message_id\b/;
const COLLECT_FIRST_SHAPE = /\btext_matches AS MATERIALIZED\b/;
const LEGACY_WALK_SHAPE = /\bFROM visible_channels vc JOIN messages m ON m\.channel_id = vc\.id\b/;

async function channelScopedSearch(options: {
  userId: string;
  serverId: string;
  channelId: string;
  query: string;
  sort: MessageSearchSort;
  enforced: boolean;
  senderId?: string;
  limit?: number;
  cursor?: MessageSearchWalkCursor;
  /** Pin the text-match estimate (EXPLAIN); absent: PGlite's own. */
  estimatedTextMatchRows?: number;
  /** The relevance count (visible matches, capped) times out. */
  relevanceCountTimeout?: boolean;
  /** The relevance count comes back over its cap. */
  relevanceCountOverCap?: boolean;
  /** The relevance-ranked page statement times out (the bounded ranking after a count timeout). */
  rankTimeout?: boolean;
  /** The collect-first page statement times out, or fails otherwise. */
  collectTimeout?: boolean;
  collectFails?: boolean;
  /** The channel's messages walk page statement times out. */
  channelWalkTimeout?: boolean;
  /** MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS. */
  channelWalkReserveMs?: number;
  /** MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS. */
  collectAfterFallbackDeadlineMs?: number;
  /** MESSAGE_SEARCH_WALK_TIMELINE_ROW_BUDGET. */
  budget?: number;
}) {
  const dialect = new PgDialect();
  const statements: string[] = [];
  /** Each page statement's plan shape and deadline, in order. */
  const pageRuns: Array<{ shape: "collect_first" | "timeline_walk" | "channel_walk" | "other"; deadlineAt?: number; sentAt: number; walkKeys: boolean }> = [];
  const startedAt = Date.now();
  __setSearchServiceDepsForTests({
    isTextMatchCountGateEnabled: async () => options.enforced,
    isJointConversationWalkEnabled: async () => true,
    ...(options.budget === undefined ? {} : { walkTimelineRowBudget: options.budget }),
    ...(options.channelWalkReserveMs === undefined ? {} : { channelWalkTimeReserveMs: options.channelWalkReserveMs }),
    ...(options.collectAfterFallbackDeadlineMs === undefined ? {} : { channelCollectAfterRelevanceFallbackDeadlineMs: options.collectAfterFallbackDeadlineMs }),
    executeSearchSql: (async (statement: SQL, execOptions?: { signal?: AbortSignal; deadlineAt?: number }) => {
      const rendered = dialect.sqlToQuery(statement).sql.replace(/\s+/g, " ").trim();
      statements.push(rendered);
      if (rendered.includes("search_candidates AS") && !rendered.includes("ts_rank_cd(")) {
        const shape = COLLECT_FIRST_SHAPE.test(rendered)
          ? "collect_first"
          : TIMELINE_WALK_SHAPE.test(rendered)
            ? "timeline_walk"
            : LEGACY_WALK_SHAPE.test(rendered) ? "channel_walk" : "other";
        pageRuns.push({ shape, deadlineAt: execOptions?.deadlineAt, sentAt: Date.now(), walkKeys: rendered.includes('AS "walkCreatedAt"') });
        // What executeCancellablePgPoolSql throws when a deadline cancels the statement.
        if (options.collectTimeout && shape === "collect_first") throw new SearchStatementTimeoutError();
        if (options.collectFails && shape === "collect_first") throw new Error("collect boom");
        if (options.channelWalkTimeout && shape === "channel_walk") throw new SearchStatementTimeoutError();
      }
      if (options.estimatedTextMatchRows !== undefined && rendered.startsWith("EXPLAIN (FORMAT JSON) SELECT t.message_id FROM message_server_timeline t")) {
        return { rows: [{ "QUERY PLAN": [{ Plan: { "Node Type": "Bitmap Heap Scan", "Plan Rows": options.estimatedTextMatchRows } }] }] };
      }
      if (options.relevanceCountTimeout && rendered.includes(") capped") && rendered.includes("JOIN visible_channels vc ON vc.id = t.channel_id")) {
        throw new SearchStatementTimeoutError();
      }
      if (options.relevanceCountOverCap && rendered.includes(") capped") && rendered.includes("JOIN visible_channels vc ON vc.id = t.channel_id")) {
        return { rows: [{ matches: MESSAGE_SEARCH_RELEVANCE_TEXT_MATCH_COUNT_CAP + 1 }] };
      }
      if (options.rankTimeout && rendered.includes("ts_rank_cd(")) throw new SearchStatementTimeoutError();
      return executeSearchSqlFromDb(statement, execOptions);
    }) as typeof executeSearchSqlFromDb,
  });
  const sink = new MemoryTraceSink();
  let nextSpanId = 0;
  const tracer = new BasicTracer({
    sink,
    traceIdGenerator: () => "9".repeat(32),
    spanIdGenerator: () => (++nextSpanId).toString(16).padStart(16, "0"),
  });
  const request = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
  try {
    const page = await runWithTraceSpan(request, () => searchMessagesForUser({
      userId: options.userId,
      serverId: options.serverId,
      channelId: options.channelId,
      query: options.query,
      sort: options.sort,
      historyCutoff: undefined,
      limit: options.limit ?? 20,
      ...(options.senderId ? { senderId: options.senderId } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {}),
    }), tracer);
    request.end("ok");
    const pageSpans = sink.getAllSpans().filter((span) => span.attrs?.query_name === "messages.search");
    const finished = sink.getAllSpans()
      .find((span) => span.name === "server.http.request")
      ?.events.find((event) => event.name === "message_search.query.finished");
    return {
      page,
      statements,
      pageRuns,
      pageSpans,
      finished,
      startedAt,
      finishedAt: Date.now(),
      recentPlan: pageSpans.at(-1)?.attrs?.search_recent_plan,
      path: finished?.attrs?.search_channel_collect_path,
    };
  } finally {
    __resetSearchServiceDepsForTests();
  }
}

const countedRecent = (run: { statements: string[] }) => run.statements.some((rendered) => rendered.startsWith("SELECT count(*)::int AS \"matches\""));

test("channel-scoped fallback after a count timeout, gate on: collect first under its own deadline; that deadline runs out: the channel's messages walk", async ({ db }) => {
  const f = await seedHostAndJoint();
  const other = await createSeed(db).channel({ server: f.host, members: [f.hostOwner, f.hostMember] });
  const root = await postAt(f.local.id, f.hostOwner.id, "chanroot starts a thread", 50);
  const thread = await getOrCreateThreadForChannel(f.local.id, root.id, f.hostMember.id, "user");
  await postAt(f.local.id, f.hostOwner.id, "chanword from another sender", 1);
  await postAt(other.id, f.hostMember.id, "chanword in another channel", 2);
  const inThread = await postAt(thread.id, f.hostMember.id, "chanword in the channel's thread", 5);
  const own = await postAt(f.local.id, f.hostMember.id, "chanword from the member", 10);
  const ownOlder = await postAt(f.local.id, f.hostMember.id, "chanword older", 20);
  // The prod shape: relevance, a channel and a sender filter, the count times
  // out, the bounded ranking times out too, newest first.
  const base = {
    userId: f.hostMember.id, serverId: f.host.id, channelId: f.local.id, query: "chanword", senderId: f.hostMember.id,
    sort: "relevance" as const, enforced: true, relevanceCountTimeout: true, rankTimeout: true,
  };
  const expected = [inThread.id, own.id, ownOlder.id];

  // The collect finishes within its own deadline: that is the answer.
  const collected = await channelScopedSearch(base);
  assert.equal(collected.page.relevanceFallback, "too_broad");
  assert.deepEqual(collected.page.results.map((row) => row.id), expected, "the channel and its thread, this sender only, newest first");
  assert.deepEqual(collected.pageRuns.map((run) => run.shape), ["collect_first"], "one collect, no walk");
  assert.ok(!countedRecent(collected), "the timed-out count is not run again");
  // Relevance timed out: the collect gets at most
  // MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS from
  // when it is sent, not all the rest of the search's time less the reserve.
  const [collectRun] = collected.pageRuns;
  assert.ok(collectRun!.deadlineAt! <= collectRun!.sentAt + MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS, "the short deadline after a relevance timeout");
  assert.ok(collectRun!.deadlineAt! > collectRun!.sentAt + MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS - 1_000, "about that long from when it is sent");
  assert.ok(collectRun!.deadlineAt! < collected.startedAt + SEARCH_DEADLINE_GATED_MS - MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS, "well before the search's deadline less the reserve");
  assert.equal(collected.path, "collect_first");
  assert.equal(collected.finished?.attrs?.relevance_count_timeout_outcome, "fallback_after_rank_timeout");
  const spanDeadlineMs = collected.pageSpans.at(-1)?.attrs?.search_channel_collect_deadline_ms;
  assert.ok(typeof spanDeadlineMs === "number" && spanDeadlineMs > 0 && spanDeadlineMs <= MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS);
  assert.equal(collected.finished?.attrs?.search_channel_collect_deadline_ms, MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS, "the deadline applied, on the finished event");
  assert.equal(collected.finished?.attrs?.search_channel_scope_size_bucket, "2-10", "the channel and its thread");

  // The collect's own deadline cancels it: the channel's messages walk
  // (channelScopeFilter, no row budget, not this server's timeline) answers on
  // a fresh statement under the search's deadline, with the same rows.
  const walked = await channelScopedSearch({ ...base, collectTimeout: true });
  assert.equal(walked.page.relevanceFallback, "too_broad");
  assert.deepEqual(walked.page.results.map((row) => row.id), expected);
  assert.deepEqual(walked.pageRuns.map((run) => run.shape), ["collect_first", "channel_walk"], "collect, then the channel walk");
  const [collect, walk] = walked.pageRuns;
  assert.ok(walk!.deadlineAt! >= walked.startedAt + SEARCH_DEADLINE_GATED_MS, "the walk runs under the search's deadline");
  assert.ok(collect!.deadlineAt! < walk!.deadlineAt!, "the collect under its own, tighter one");
  assert.equal(walked.recentPlan, "legacy_walk");
  assert.equal(walked.path, "walk_after_collect_timeout");
  assert.equal(walked.pageSpans.at(-1)?.attrs?.search_channel_collect_path, "walk_after_collect_timeout");
  assert.equal(walked.pageSpans.at(-1)?.attrs?.search_channel_collect_deadline_ms, MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS, "the walk's span says what the collect had");
  assert.equal(walked.finished?.attrs?.search_walk_budget_exhausted, undefined, "no budgeted timeline walk ran");

  // No time left for the collect before the walk's reserve: not sent; the channel walk answers.
  const noTime = await channelScopedSearch({ ...base, channelWalkReserveMs: SEARCH_DEADLINE_GATED_MS });
  assert.deepEqual(noTime.page.results.map((row) => row.id), expected);
  assert.deepEqual(noTime.pageRuns.map((run) => run.shape), ["channel_walk"]);
  assert.equal(noTime.path, "walk_no_collect_time");
});

test("channel-scoped fallback after a count timeout, gate on: the search's own deadline still fails the search; any other collect failure too", async ({ db: _db }) => {
  const f = await seedHostAndJoint();
  await postAt(f.local.id, f.hostMember.id, "chanfail one", 2);
  const base = {
    userId: f.hostMember.id, serverId: f.host.id, channelId: f.local.id, query: "chanfail",
    sort: "relevance" as const, enforced: true, relevanceCountTimeout: true, rankTimeout: true,
  };
  const isSearchTimeout = (error: unknown) => (error as { code?: unknown }).code === "SEARCH_TIMEOUT";
  // The search's deadline is the nearer one: a timed-out collect is the search
  // out of time, a 503, and nothing walks.
  // (After a relevance timeout the collect's short deadline would bind
  // first: lift it past the search's, which is then the nearer one.)
  const noReserve = channelScopedSearch({ ...base, collectTimeout: true, channelWalkReserveMs: 0, collectAfterFallbackDeadlineMs: SEARCH_DEADLINE_GATED_MS });
  await assert.rejects(noReserve, isSearchTimeout, "collect deadline not binding: the search times out");
  await assert.rejects(channelScopedSearch({ ...base, sort: "recent", collectTimeout: true, channelWalkReserveMs: 0 }), isSearchTimeout, "asked newest first, the same");
  // The channel walk after a timed-out collect runs into the search's deadline: a 503 as before.
  await assert.rejects(channelScopedSearch({ ...base, collectTimeout: true, channelWalkTimeout: true }), isSearchTimeout);
  // Any other failure of the collect fails the search, as before: no walk.
  await assert.rejects(channelScopedSearch({ ...base, collectFails: true }), /collect boom/);
});

test("channel-scoped collect after a relevance timeout, gate on: the short deadline is injectable and binds; asked newest first directly keeps the search's deadline less the reserve", async ({ db: _db }) => {
  const f = await seedHostAndJoint();
  const hit = await postAt(f.local.id, f.hostMember.id, "chanshort hit", 2);
  const base = { userId: f.hostMember.id, serverId: f.host.id, channelId: f.local.id, query: "chanshort", enforced: true, estimatedTextMatchRows: 1 };
  // A relevance count timeout and a ranking timeout, then newest first: a
  // 0 ms collect deadline leaves no time to collect, so the channel walk answers.
  const fallback = await channelScopedSearch({ ...base, sort: "relevance", relevanceCountTimeout: true, rankTimeout: true, collectAfterFallbackDeadlineMs: 0 });
  assert.equal(fallback.page.relevanceFallback, "too_broad");
  assert.deepEqual(fallback.page.results.map((row) => row.id), [hit.id]);
  assert.deepEqual(fallback.pageRuns.map((run) => run.shape), ["channel_walk"]);
  assert.equal(fallback.path, "walk_no_collect_time");
  assert.equal(fallback.finished?.attrs?.search_channel_collect_deadline_ms, 0);
  assert.equal(fallback.finished?.attrs?.search_channel_scope_size_bucket, "1", "the scope, looked up after the page");
  // A short deadline that runs out: the channel walk after the collect, under the search's deadline.
  const timedOut = await channelScopedSearch({ ...base, sort: "relevance", relevanceCountTimeout: true, rankTimeout: true, collectAfterFallbackDeadlineMs: 50, collectTimeout: true });
  assert.deepEqual(timedOut.pageRuns.map((run) => run.shape), ["collect_first", "channel_walk"]);
  assert.ok(timedOut.pageRuns[0]!.deadlineAt! <= timedOut.pageRuns[0]!.sentAt + 50, "the injected deadline");
  assert.ok(timedOut.pageRuns[1]!.deadlineAt! >= timedOut.startedAt + SEARCH_DEADLINE_GATED_MS, "the walk under the search's deadline");
  assert.equal(timedOut.path, "walk_after_collect_timeout");
  assert.equal(timedOut.finished?.attrs?.search_channel_collect_deadline_ms, 50);

  // Asked newest first directly (no relevance fallback), the same override:
  // the collect keeps the search's deadline less the walk's reserve, as before.
  const direct = await channelScopedSearch({ ...base, sort: "recent", collectAfterFallbackDeadlineMs: 0 });
  assert.deepEqual(direct.page.results.map((row) => row.id), [hit.id]);
  assert.deepEqual(direct.pageRuns.map((run) => run.shape), ["collect_first"]);
  assert.equal(direct.path, "collect_first");
  const directDeadline = direct.pageRuns[0]!.deadlineAt!;
  assert.ok(directDeadline >= direct.startedAt + SEARCH_DEADLINE_GATED_MS - MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS, "all the rest of the search's time less the reserve");
  assert.ok(directDeadline <= direct.finishedAt + SEARCH_DEADLINE_GATED_MS - MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS);
  const directDeadlineMs = direct.finished?.attrs?.search_channel_collect_deadline_ms;
  assert.ok(typeof directDeadlineMs === "number" && directDeadlineMs > 0, "not the injected 0 ms");
  assert.equal(direct.finished?.attrs?.search_channel_scope_size_bucket, undefined, "no scope lookup off the relevance-timeout path");
  // Relevance over the count cap (no timeout): not capped either.
  const overCap = await channelScopedSearch({ ...base, sort: "relevance", relevanceCountOverCap: true, collectAfterFallbackDeadlineMs: 0 });
  assert.equal(overCap.page.relevanceFallback, "too_broad");
  assert.equal(overCap.path, "collect_first");
  assert.ok(overCap.pageRuns[0]!.deadlineAt! >= overCap.startedAt + SEARCH_DEADLINE_GATED_MS - MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS);
  assert.equal(overCap.finished?.attrs?.search_channel_scope_size_bucket, undefined);
});

test("channel-scoped newest first asked directly: the same plans as before; gate on, a collect past its own deadline walks the channel, paging by offset", async ({ db }) => {
  const f = await seedHostAndJoint();
  const other = await createSeed(db).channel({ server: f.host, members: [f.hostOwner, f.hostMember] });
  await postAt(other.id, f.hostMember.id, "chanplan elsewhere", 1);
  const newer = await postAt(f.local.id, f.hostMember.id, "chanplan newer", 2);
  const middle = await postAt(f.local.id, f.hostMember.id, "chanplan middle", 3);
  const older = await postAt(f.local.id, f.hostMember.id, "chanplan older", 4);
  const base = { userId: f.hostMember.id, serverId: f.host.id, channelId: f.local.id, query: "chanplan" };
  const expected = [newer.id, middle.id, older.id];
  const plans = (run: Awaited<ReturnType<typeof channelScopedSearch>>) => run.pageRuns.map((pageRun) => pageRun.shape);

  for (const enforced of [true, false]) {
    // A term over the relevance estimate cap: the channel's messages walk, not
    // this server's timeline walk, no budget, under the search's deadline.
    const dense = await channelScopedSearch({ ...base, sort: "recent", enforced, estimatedTextMatchRows: 20_001 });
    assert.deepEqual(dense.page.results.map((row) => row.id), expected);
    assert.deepEqual(plans(dense), ["channel_walk"]);
    const denseDeadline = dense.pageRuns[0]!.deadlineAt;
    assert.ok(denseDeadline === undefined || denseDeadline >= dense.startedAt + (enforced ? SEARCH_DEADLINE_GATED_MS : SEARCH_DEADLINE_MS));
    assert.equal(dense.path, undefined);
    // Over the collect-first limit but within the relevance cap: collect first,
    // uncounted, as before.
    const sparse = await channelScopedSearch({ ...base, sort: "recent", enforced, estimatedTextMatchRows: MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT + 1 });
    assert.deepEqual(sparse.page.results.map((row) => row.id), expected);
    assert.deepEqual(plans(sparse), ["collect_first"]);
    assert.ok(!countedRecent(sparse), "no recent count with a channel filter");
    assert.equal(sparse.pageRuns[0]!.walkKeys, false, "the statement has no walk keys");
    const sparseDeadline = sparse.pageRuns[0]!.deadlineAt;
    if (enforced) {
      // Gate on: under its own deadline, the search's less the walk's reserve.
      assert.ok(sparseDeadline !== undefined && sparseDeadline <= sparse.finishedAt + SEARCH_DEADLINE_GATED_MS - MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS);
      assert.equal(sparse.path, "collect_first");
    } else {
      assert.ok(sparseDeadline === undefined || sparseDeadline >= sparse.startedAt + SEARCH_DEADLINE_MS, "off: the search's deadline");
      assert.equal(sparse.path, undefined);
    }
    // A full page continues by offset, as before.
    const paged = await channelScopedSearch({ ...base, sort: "recent", enforced, limit: 2, estimatedTextMatchRows: 1 });
    assert.deepEqual(paged.page.results.map((row) => row.id), [newer.id, middle.id]);
    assert.equal(paged.page.nextOffset, 2);
    assert.equal(paged.page.nextCursor, undefined);
  }

  // Gate on, the prod shape asked newest first (a channel and a sender filter,
  // collect first chosen): the collect's own deadline cancels it, the channel
  // walk answers under the search's deadline, and the page still continues by
  // offset (both plans order alike), each match once.
  const walked = await channelScopedSearch({ ...base, sort: "recent", enforced: true, senderId: f.hostMember.id, collectTimeout: true, limit: 2, estimatedTextMatchRows: 1 });
  assert.deepEqual(plans(walked), ["collect_first", "channel_walk"]);
  assert.ok(walked.pageRuns[1]!.deadlineAt! >= walked.startedAt + SEARCH_DEADLINE_GATED_MS, "the walk runs under the search's deadline");
  assert.ok(walked.pageRuns[0]!.deadlineAt! < walked.pageRuns[1]!.deadlineAt!);
  assert.equal(walked.path, "walk_after_collect_timeout");
  assert.equal(walked.page.relevanceFallback, undefined);
  assert.deepEqual(walked.page.results.map((row) => row.id), [newer.id, middle.id]);
  assert.equal(walked.page.nextOffset, 2);
  assert.equal(walked.page.nextCursor, undefined);
  const walkedNext = await searchMessagesForUser({
    userId: f.hostMember.id, serverId: f.host.id, channelId: f.local.id, query: "chanplan", sort: "recent",
    senderId: f.hostMember.id, historyCutoff: undefined, limit: 2, offset: 2,
  });
  assert.deepEqual(walkedNext.results.map((row) => row.id), [older.id], "page 2 by offset: the rest, once");

  // Relevance over the count cap (not a timeout), gate on: newest first by the
  // plan the estimate picks, as before (collect first here, under its own
  // deadline), continuing by offset (over the cap falls back on every page).
  const overCap = await channelScopedSearch({ ...base, sort: "relevance", enforced: true, relevanceCountOverCap: true, limit: 2, estimatedTextMatchRows: MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT + 1 });
  assert.equal(overCap.page.relevanceFallback, "too_broad");
  assert.deepEqual(plans(overCap), ["collect_first"]);
  assert.equal(overCap.path, "collect_first");
  assert.equal(overCap.page.nextOffset, 2);
  assert.equal(overCap.page.nextCursor, undefined);
  // A count timeout whose term is over the relevance estimate cap: the channel walk at once, as before.
  const denseTimeout = await channelScopedSearch({ ...base, sort: "relevance", enforced: true, relevanceCountTimeout: true, rankTimeout: true, estimatedTextMatchRows: 20_001 });
  assert.deepEqual(plans(denseTimeout), ["channel_walk"]);
  assert.equal(denseTimeout.path, undefined);

  // Flag off: a count timeout only records, and the search ranks; a collect
  // timeout is not caught (the search's deadline, a 503 as before).
  const off = await channelScopedSearch({ ...base, sort: "relevance", enforced: false, relevanceCountTimeout: true });
  assert.equal(off.page.relevanceFallback, undefined);
  assert.deepEqual(off.pageRuns, [], "ranked, no newest-first page");
  assert.equal(off.path, undefined);
  await assert.rejects(
    channelScopedSearch({ ...base, sort: "recent", enforced: false, collectTimeout: true, estimatedTextMatchRows: 1 }),
    (error: unknown) => (error as { code?: unknown }).code === "SEARCH_TIMEOUT",
  );
});

test("joint conversation's channel, gate on: after a count timeout the channel walk, never an uncounted collect; asked newest first, the collect under its deadline", async ({ db: _db }) => {
  const f = await seedHostAndJoint();
  const jointHit = await postAt(f.canonicalId, f.peerMember.id, "chanjoint hit", 2);
  const base = { userId: f.hostMember.id, serverId: f.host.id, channelId: f.jointLocalId, query: "chanjoint" };
  const fallback = await channelScopedSearch({ ...base, sort: "relevance", enforced: true, relevanceCountTimeout: true, rankTimeout: true });
  assert.equal(fallback.page.relevanceFallback, "too_broad");
  assert.deepEqual(fallback.page.results.map((row) => row.id), [jointHit.id]);
  assert.deepEqual(fallback.pageRuns.map((run) => run.shape), ["channel_walk"], "no collect first, no timeline walk");
  assert.equal(fallback.path, undefined);
  // Asked newest first: collect first, as before, under its own deadline; past it the channel walk finds the row.
  const direct = await channelScopedSearch({ ...base, sort: "recent", enforced: true, estimatedTextMatchRows: 1 });
  assert.deepEqual(direct.page.results.map((row) => row.id), [jointHit.id]);
  assert.deepEqual(direct.pageRuns.map((run) => run.shape), ["collect_first"]);
  assert.equal(direct.path, "collect_first");
  const walked = await channelScopedSearch({ ...base, sort: "recent", enforced: true, estimatedTextMatchRows: 1, collectTimeout: true });
  assert.deepEqual(walked.page.results.map((row) => row.id), [jointHit.id]);
  assert.deepEqual(walked.pageRuns.map((run) => run.shape), ["collect_first", "channel_walk"]);
  assert.equal(walked.path, "walk_after_collect_timeout");
});

test("channel-scoped fallback after a count timeout, gate on: a full collect or channel-walk page continues newest first by a walk cursor, each match once", async ({ db }) => {
  const f = await seedHostAndJoint();
  const other = await createSeed(db).channel({ server: f.host, members: [f.hostOwner, f.hostMember] });
  await postAt(other.id, f.hostMember.id, "chanpage elsewhere", 1);
  const a = await postAt(f.local.id, f.hostMember.id, "chanpage a", 2);
  await postAt(other.id, f.hostMember.id, "chanpage elsewhere older", 3);
  const b = await postAt(f.local.id, f.hostMember.id, "chanpage b", 4);
  const c = await postAt(f.local.id, f.hostMember.id, "chanpage c", 5);
  for (const collectTimeout of [false, true]) {
    const label = collectTimeout ? "walk_after_collect_timeout" : "collect_first";
    const page = (enforced: boolean, cursor?: MessageSearchWalkCursor) => channelScopedSearch({
      userId: f.hostMember.id, serverId: f.host.id, channelId: f.local.id, query: "chanpage", sort: "relevance",
      // A later page's count could finish (warm) and rank: it must not get the chance.
      enforced, relevanceCountTimeout: true, rankTimeout: true, collectTimeout, limit: 2, ...(cursor ? { cursor } : {}),
    });
    const first = await page(true);
    assert.equal(first.path, label);
    assert.deepEqual(first.page.results.map((row) => row.id), [a.id, b.id], label);
    assert.equal(first.page.hasMore, true);
    assert.equal(first.page.nextOffset, undefined, `${label}: no offset, it would ask for relevance again`);
    assert.ok(first.page.nextCursor, `${label}: a walk cursor from the last row`);
    assert.equal(first.pageRuns.at(-1)?.walkKeys, true);
    const second = await page(true, first.page.nextCursor);
    assert.equal(second.page.relevanceFallback, "too_broad");
    assert.equal(second.recentPlan, "legacy_walk", "a cursor page continues the channel walk, not this server's timeline");
    assert.deepEqual(second.pageRuns.map((run) => run.shape), ["channel_walk"]);
    assert.ok(!second.statements.some((rendered) => rendered.includes("ts_rank_cd(")), "no ranking on the continuation");
    assert.deepEqual(second.page.results.map((row) => row.id), [c.id], `${label}: newest first after b, nothing repeated`);
    assert.equal(second.page.nextCursor, undefined);
    // Flag off, the same cursor: the same continuation.
    const off = await page(false, first.page.nextCursor);
    assert.deepEqual(off.page.results.map((row) => row.id), [c.id], `${label}: flag off continues the same`);
    assert.equal(off.recentPlan, "timeline_walk", "flag off: a cursor page is the timeline walk, as on staging");
  }

  // Two matches at the same instant split across the page boundary: the
  // collect's and the channel walk's order and the cursor agree on (created_at, id).
  const tieA = await postAt(f.local.id, f.hostMember.id, "chantie one", 6);
  const tieB = await postAt(f.local.id, f.hostMember.id, "chantie two", 6);
  const tieC = await postAt(f.local.id, f.hostMember.id, "chantie three", 7);
  const [tieNewer, tieOlder] = [tieA.id, tieB.id].sort().reverse();
  for (const collectTimeout of [false, true]) {
    const tiePage = (cursor?: MessageSearchWalkCursor) => channelScopedSearch({
      userId: f.hostMember.id, serverId: f.host.id, channelId: f.local.id, query: "chantie", sort: "relevance",
      enforced: true, relevanceCountTimeout: true, rankTimeout: true, collectTimeout, limit: 1, ...(cursor ? { cursor } : {}),
    });
    const tieFirst = await tiePage();
    const tieSeen = tieFirst.page.results.map((row) => row.id);
    let tieCursor = tieFirst.page.nextCursor;
    for (let pages = 0; tieCursor && pages < 10; pages += 1) {
      const next = await tiePage(tieCursor);
      tieSeen.push(...next.page.results.map((row) => row.id));
      tieCursor = next.page.nextCursor;
    }
    assert.deepEqual(tieSeen, [tieNewer, tieOlder, tieC.id], `${collectTimeout ? "walk" : "collect"}: each once, ties by id descending`);
  }
});

test("channel-scoped paging after a count timeout, gate on: page 2 does not spend a server row budget; a joint channel's walk pages by cursor too", async ({ db }) => {
  const f = await seedHostAndJoint();
  const other = await createSeed(db).channel({ server: f.host, members: [f.hostOwner, f.hostMember] });
  // Newest first: a, then many rows elsewhere on this server, then b and c.
  const a = await postAt(f.local.id, f.hostMember.id, "chandeep a", 2);
  for (let index = 0; index < 4; index += 1) await postAt(other.id, f.hostMember.id, `chandeep elsewhere ${index}`, 3 + index);
  const b = await postAt(f.local.id, f.hostMember.id, "chandeep b", 10);
  const c = await postAt(f.local.id, f.hostMember.id, "chandeep c", 11);
  const page = (cursor?: MessageSearchWalkCursor) => channelScopedSearch({
    userId: f.hostMember.id, serverId: f.host.id, channelId: f.local.id, query: "chandeep", sort: "relevance",
    enforced: true, relevanceCountTimeout: true, rankTimeout: true, limit: 1, budget: 2, ...(cursor ? { cursor } : {}),
  });
  const seen: string[] = [];
  let cursor: MessageSearchWalkCursor | undefined;
  for (let pages = 0; pages < 10; pages += 1) {
    const next = await page(cursor);
    assert.equal(next.page.incomplete, undefined, "never an incomplete page: no row budget on the channel walk");
    assert.ok(next.pageRuns.every((run) => run.shape !== "timeline_walk"));
    seen.push(...next.page.results.map((row) => row.id));
    cursor = next.page.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(seen, [a.id, b.id, c.id], "every match once, though 4 other rows sit between a and b (budget 2)");

  // A joint conversation's channel after a count timeout: the channel walk, by cursor across pages.
  const j1 = await postAt(f.canonicalId, f.peerMember.id, "chanjp one", 2);
  const j2 = await postAt(f.canonicalId, f.peerMember.id, "chanjp two", 3);
  const jointPage = (cursor?: MessageSearchWalkCursor) => channelScopedSearch({
    userId: f.hostMember.id, serverId: f.host.id, channelId: f.jointLocalId, query: "chanjp", sort: "relevance",
    enforced: true, relevanceCountTimeout: true, rankTimeout: true, limit: 1, ...(cursor ? { cursor } : {}),
  });
  const jointFirst = await jointPage();
  assert.deepEqual(jointFirst.page.results.map((row) => row.id), [j1.id]);
  assert.equal(jointFirst.page.nextOffset, undefined, "no offset: it would rank");
  assert.ok(jointFirst.page.nextCursor);
  const jointSecond = await jointPage(jointFirst.page.nextCursor);
  assert.deepEqual(jointSecond.pageRuns.map((run) => run.shape), ["channel_walk"]);
  assert.ok(!jointSecond.statements.some((rendered) => rendered.includes("ts_rank_cd(")));
  assert.deepEqual(jointSecond.page.results.map((row) => row.id), [j2.id]);
  assert.equal(jointSecond.page.nextCursor, undefined);
});

test("text-free joint channel filter: answered by the per-channel heads, never this server's timeline walk; same page", async ({ db }) => {
  void db; // starts the test database
  const f = await seedHostAndJoint();
  const j1 = await postAt(f.canonicalId, f.peerMember.id, "joint one", 3);
  const h1 = await postAt(f.local.id, f.hostMember.id, "host one", 2);
  const j2 = await postAt(f.canonicalId, f.hostMember.id, "joint two", 1);
  void h1;
  try {
    const deps = walkDeps({ jointWalk: true });
    const page = await searchMessagesForUser({ userId: f.hostMember.id, serverId: f.host.id, query: "", channelId: f.jointLocalId, sort: "recent", historyCutoff: undefined, limit: 20 });
    assert.deepEqual(page.results.map((row) => row.id), [j2.id, j1.id], "the joint channel's messages (in storage), newest first");
    assert.ok(page.results.every((row) => row.channelId === f.jointLocalId), "projected to the local channel");
    assert.ok(deps.executed.some((rendered) => /\bCROSS JOIN LATERAL \(/.test(rendered)), "the heads");
    assert.ok(deps.executed.every((rendered) => !/\bFROM message_server_timeline t\b/.test(rendered)), "no walk over this server's timeline, which does not hold the storage rows");
    // A text-free cursor was never issued for it: a 400, not a walk.
    await assert.rejects(
      searchMessagesForUser({ userId: f.hostMember.id, serverId: f.host.id, query: "", channelId: f.jointLocalId, sort: "recent", historyCutoff: undefined, limit: 20, cursor: Buffer.from(JSON.stringify({ t: "2030-01-01T00:00:00.000000Z", i: j1.id })).toString("base64url") as never }),
      (error: unknown) => error instanceof MessageSearchCursorError && error.status === 400,
    );
  } finally {
    __resetSearchServiceDepsForTests();
  }
});
