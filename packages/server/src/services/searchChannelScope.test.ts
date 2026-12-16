import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { PgDialect } from "drizzle-orm/pg-core";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { agents, channelAgents, channels, messages, serverMembers, servers, tasks, users } from "../db/schema";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import { traceIdentityHash } from "../tracing/traceIdentity";
import {
  __resetSearchServiceDepsForTests,
  __setSearchServiceDepsForTests,
  buildMessageSearchChannelScopeSql,
  buildMessageSearchStatement,
  buildMessageSearchWalkFrontierSql,
  buildSearchCandidateCtes,
  buildVisibleConversationChannelsSql,
  buildVisibleConversationRowCheckSql,
  isMessageSearchPublicError,
  MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT,
  MessageSearchCursorError,
  MessageSearchTimeoutError,
  searchMessagesForAgent,
  summarizeMessageSearchChannelScope,
} from "./searchService";
import { visibleRootChannelIds } from "./visibilityService";
import { asServerId } from "@botiverse/raft-shared";
import { sql, type SQL } from "drizzle-orm";
import { executeSearchSql as executeSearchSqlFromDb, SearchStatementTimeoutError } from "../db/index";

// #proj-o11y:#72: a text-free search filtered to a channel ("latest N in
// channel X") joined every message of the channel, its threads and task
// conversations, then sorted (over 20 s cold on prod for a large scope). A
// scope within MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT (and a joint or
// online-move channel) now reads each visible scope channel newest first and
// merges them, a complete page; a larger scope walks this server's timeline
// within a bounded window (incomplete with a cursor past it), as does a small
// one whose heads ran out of their own deadline. These pin that a page is the
// same rows in the same order as the scope join (the plan before), that
// visibility still holds per channel, that a large scope pages identically,
// by offset and by cursor, and which plan answers when.

const normalizeSql = (text: string) => text.replace(/\s+/g, " ").trim();

test("text-free channel page reads each scope channel newest first, bounded, through the row-check visible set", () => {
  const query = new PgDialect().sqlToQuery(buildSearchCandidateCtes({
    tsQuery: null,
    sort: "relevance",
    limit: 20,
    offset: 40,
    channelFilter: sql`AND (m.channel_id = ${"c"} OR vc.parent_channel_id = ${"c"})`,
    channelScopeFilter: sql``,
    senderFilter: sql``,
    senderTypeFilter: sql``,
    mentionTargetFilter: sql``,
    afterFilter: sql``,
    beforeFilter: sql``,
    channelScopeIds: ["00000000-0000-4000-8000-000000000001"],
  }));
  const rendered = { sql: normalizeSql(query.sql), params: query.params };
  assert.match(rendered.sql, /\bFROM unnest\(\$\d+::uuid\[\]\) AS search_scope\(id\) JOIN visible_channels vc ON vc\.id = search_scope\.id CROSS JOIN LATERAL \(/, "visibility per scope channel");
  assert.match(rendered.sql, /\bWHERE m\.channel_id = vc\.id\b/);
  assert.match(rendered.sql, /\bORDER BY m\.created_at DESC, m\.id DESC LIMIT \$\d+ \) page ORDER BY page\."createdAt" DESC, page\."id" DESC LIMIT \$\d+ OFFSET \$\d+/);
  assert.doesNotMatch(rendered.sql, /\bFROM visible_channels vc JOIN messages m\b/, "never every message of the scope");
  assert.deepEqual(rendered.params.slice(-3), [61, 21, 40], "each channel's head is offset + limit + 1 rows");

  const walk = normalizeSql(new PgDialect().sqlToQuery(buildSearchCandidateCtes({
    tsQuery: null,
    sort: "relevance",
    limit: 20,
    offset: 0,
    channelFilter: sql``,
    channelScopeFilter: sql``,
    senderFilter: sql``,
    senderTypeFilter: sql``,
    mentionTargetFilter: sql``,
    afterFilter: sql``,
    beforeFilter: sql``,
    serverId: "00000000-0000-4000-8000-00000000000a",
    channelScopeIds: ["00000000-0000-4000-8000-000000000001"],
    channelScopePlan: "timeline_walk",
    walkWindow: { through: { createdAt: "2026-12-01T00:00:00.000000Z", messageId: "00000000-0000-4000-8000-000000000002" } },
  })).sql);
  // The window's scope rows come from the timeline first (materialized), so
  // the planner cannot drive the page from messages by the scope's channels.
  assert.match(walk, /^search_channel_window AS MATERIALIZED \( SELECT t\.message_id AS message_id, t\.created_at AS created_at, .*? AS walk_created_at FROM message_server_timeline t WHERE t\.server_id = \$\d+ AND \(t\.created_at, t\.message_id\) >= \(\$\d+::timestamptz, \$\d+::uuid\) AND t\.channel_id = ANY\(\$\d+::uuid\[\]\) \)/);
  assert.match(walk, /\bFROM search_channel_window_ordered w JOIN messages m ON m\.id = w\.message_id JOIN visible_channels vc ON vc\.id = m\.channel_id WHERE \(m\.channel_id = ANY\(\$\d+::uuid\[\]\)\) IS TRUE\b/);
  assert.doesNotMatch(walk, /\bAND m\.channel_id = ANY\b/, "the scope re-check on messages is never an index condition");
});

test("text-free channel scope: large scope with threads, task conversations and same-instant messages pages exactly like the scope join; visibility per channel", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "scope72-owner@test.com", name: "scope72Owner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "Scope 72", slug: "scope72", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "scope72-agent", status: "active" }).returning();
  const [big, privMember, privOther, other] = await db.insert(channels).values([
    { serverId: server.id, name: "scope72-big", type: "channel" },
    { serverId: server.id, name: "scope72-priv-member", type: "private" },
    { serverId: server.id, name: "scope72-priv-other", type: "private" },
    { serverId: server.id, name: "scope72-other", type: "channel" },
  ]).returning();
  await db.insert(channelAgents).values({ channelId: privMember.id, agentId: agent.id });

  // Few distinct instants, so most rows tie on created_at and the id breaks it.
  let tick = 0;
  const at = () => new Date(Date.parse("2026-12-01T00:00:00.000Z") + (Math.floor(tick++ / 3) * 1000));
  const rows: Array<typeof messages.$inferInsert> = [];
  const post = (channelId: string, n: number) => {
    for (let i = 0; i < n; i++) rows.push({ channelId, senderType: "user", senderId: owner.id, content: "x", searchText: "x", createdAt: at() });
  };
  const thread = async (parentChannelId: string, name: string, opts: { deleted?: boolean } = {}) => {
    const [parent] = await db.insert(messages).values({ channelId: parentChannelId, senderType: "user", senderId: owner.id, content: "p", searchText: "p", createdAt: at() }).returning();
    const [t] = await db.insert(channels).values({ serverId: server.id, name, type: "thread", parentMessageId: parent.id, deletedAt: opts.deleted ? new Date() : null }).returning();
    return t;
  };
  const taskConversation = async (channelId: string, n: number, opts: { deleted?: boolean } = {}) => {
    const [task] = await db.insert(tasks).values({ serverId: server.id, channelId, taskNumber: n, title: `t${n}`, createdByType: "user", createdById: owner.id } as typeof tasks.$inferInsert).returning();
    const [conv] = await db.insert(channels).values({ serverId: server.id, name: `task-${n}`, type: "task", taskId: task.id, parentChannelId: channelId, deletedAt: opts.deleted ? new Date() : null }).returning();
    return conv;
  };

  const bigThreads = [];
  for (let i = 0; i < 300; i++) bigThreads.push(await thread(big.id, `scope72-t${i}`));
  const deletedThread = await thread(big.id, "scope72-t-deleted", { deleted: true });
  const bigTasks = [];
  for (let i = 1; i <= 20; i++) bigTasks.push(await taskConversation(big.id, i));
  const deletedTask = await taskConversation(big.id, 99, { deleted: true });
  const privThread = await thread(privOther.id, "scope72-priv-other-t");
  const privMemberThread = await thread(privMember.id, "scope72-priv-member-t");
  // Interleave posts so heads from many channels make up each page.
  for (let round = 0; round < 3; round++) {
    post(big.id, 15);
    for (const [i, t] of bigThreads.entries()) post(t.id, (i + round) % 4);
    for (const t of bigTasks) post(t.id, 2);
    post(deletedThread.id, 2);
    post(deletedTask.id, 2);
    post(other.id, 5);
    post(privOther.id, 3);
    post(privThread.id, 3);
    post(privMember.id, 3);
    post(privMemberThread.id, 3);
  }
  for (let i = 0; i < rows.length; i += 500) await db.insert(messages).values(rows.slice(i, i + 500));

  const roots = await visibleRootChannelIds({ type: "agent", id: agent.id, serverId: asServerId(server.id) });
  const scopeOf = async (channelId: string) =>
    summarizeMessageSearchChannelScope((await db.execute(buildMessageSearchChannelScopeSql({ serverId: server.id, channelId }))).rows as Array<{ id: string; type: string }>, channelId);
  // heads: the per-channel heads; a number: the server timeline walk within
  // that many rows (the frontier); false: the scope join (the plan before).
  const page = async (channelId: string, limit: number, offset: number, plan: boolean | number, extra: { before?: Date } = {}) => {
    const params = { serverId: server.id, channelId, sort: "relevance" as const, limit, offset, ...extra };
    if (plan === false) return ((await db.execute(buildMessageSearchStatement(buildVisibleConversationChannelsSql(roots), params, null))).rows as Array<{ id: string; channelId: string }>);
    const scopeIds = (await scopeOf(channelId)).ids;
    if (plan === true) return ((await db.execute(buildMessageSearchStatement(buildVisibleConversationRowCheckSql(roots), { ...params, channelScopeIds: scopeIds }, null))).rows as Array<{ id: string; channelId: string }>);
    const frontier = (await db.execute(buildMessageSearchWalkFrontierSql({ serverId: server.id, before: extra.before, budget: plan }))).rows as Array<{ createdAt: string; messageId: string }>;
    const through = frontier.length > 1 ? { createdAt: frontier[0]!.createdAt, messageId: frontier[0]!.messageId } : undefined;
    const rows = (await db.execute(buildMessageSearchStatement(buildVisibleConversationRowCheckSql(roots), { ...params, channelScopeIds: scopeIds, channelScopePlan: "timeline_walk", walkWindow: through ? { through } : {} }, null))).rows as Array<{ id: string; channelId: string }>;
    return Object.assign(rows, { complete: !through || rows.length > limit });
  };

  const scope = await scopeOf(big.id);
  assert.equal(scope.threads, 300, "live threads only");
  assert.equal(scope.tasks, 20, "live task conversations only");
  assert.equal(scope.ids.length, 321);
  assert.deepEqual(scope.root, { id: big.id, serverId: server.id, rootId: big.id });

  // Every page of the large scope, in order, and the whole walk once.
  const all = await page(big.id, 5000, 0, false);
  assert.ok(all.length > 900, `fixture: a large scope (${all.length} rows)`);
  const seen: string[] = [];
  let walkComplete = 0;
  let walkIncomplete = 0;
  for (const [limit, offsets] of [[7, [0, 7, 14, 350, 700, all.length - 3, all.length]], [50, [0, 50, 100, 900]]] as const) {
    for (const offset of offsets) {
      const expected = (await page(big.id, limit, offset, false)).map((r) => r.id);
      assert.deepEqual((await page(big.id, limit, offset, true)).map((r) => r.id), expected, `heads: limit ${limit} offset ${offset}`);
      for (const budget of [40, 400, 100_000]) {
        const walked = await page(big.id, limit, offset, budget);
        const ids = walked.map((r) => r.id);
        if ((walked as unknown as { complete: boolean }).complete) {
          walkComplete += 1;
          assert.deepEqual(ids, expected, `walk ${budget}: limit ${limit} offset ${offset}`);
        } else {
          // Ran out of window: what it has is the page's start; the service answers by the heads.
          walkIncomplete += 1;
          assert.deepEqual(ids, expected.slice(0, ids.length), `walk ${budget} (incomplete): limit ${limit} offset ${offset}`);
        }
      }
    }
  }
  assert.ok(walkComplete > 0 && walkIncomplete > 0, "fixture: both a full walk window and one that runs out");
  for (let offset = 0; offset < all.length; offset += 40) seen.push(...(await page(big.id, 40, offset, true)).slice(0, 40).map((r) => r.id));
  assert.deepEqual(seen, all.map((r) => r.id), "paging the heads walks the scope join's order exactly once");
  const before = new Date(Date.parse("2026-12-01T00:00:00.000Z") + 200_000);
  assert.deepEqual((await page(big.id, 20, 0, true, { before })).map((r) => r.id), (await page(big.id, 20, 0, false, { before })).map((r) => r.id), "with a date bound");
  assert.deepEqual((await page(big.id, 20, 0, 100_000, { before })).map((r) => r.id), (await page(big.id, 20, 0, false, { before })).map((r) => r.id), "walk with a date bound");
  const allowed = new Set([big.id, ...bigThreads.map((t) => t.id), ...bigTasks.map((t) => t.id)]);
  assert.ok(all.every((r) => allowed.has(r.channelId)), "nothing outside the live scope");

  // Visibility: a private channel the agent is not in (and its thread) has no
  // row under either plan; the one it is in has its own and its thread's.
  for (const plan of [true, 100_000] as const) {
    assert.deepEqual([...await page(privOther.id, 50, 0, plan)], []);
    assert.deepEqual([...await page(privThread.id, 50, 0, plan)], []);
  }
  assert.deepEqual((await page(privMember.id, 50, 0, 100_000)).map((r) => r.id), (await page(privMember.id, 50, 0, false)).map((r) => r.id));
  const member = await page(privMember.id, 50, 0, true);
  assert.equal(member.length, 19, "its 9 + its thread's parent message + the thread's 9");
  assert.deepEqual(member.map((r) => r.id), (await page(privMember.id, 50, 0, false)).map((r) => r.id));

  // The service, with the heads' scope limit under this 321-channel scope:
  // same page as the scope join by the walk, incomplete with a cursor when
  // its window runs out; the trace carries the scope's size, the plan and its
  // threshold, and a keyed hash of the channel, never its id.
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "scope72-test-secret";
  try {
    for (const budget of [undefined, 30] as const) {
      __setSearchServiceDepsForTests({ channelHeadsScopeLimit: 100, ...(budget ? { channelWalkTimelineRowBudget: budget } : {}) });
      const sink = new MemoryTraceSink();
      let nextSpanId = 0;
      const tracer = new BasicTracer({ sink, traceIdGenerator: () => "6".repeat(32), spanIdGenerator: () => (++nextSpanId).toString(16).padStart(16, "0") });
      const request = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
      const result = await runWithTraceSpan(request, () => searchMessagesForAgent({ serverId: server.id, agentId: agent.id, query: "", channelId: big.id, historyCutoff: undefined, limit: 20, offset: 20 }), tracer);
      request.end("ok");
      const spans = sink.getAllSpans();
      const finished = spans.find((s) => s.name === "server.http.request")?.events.find((e) => e.name === "message_search.query.finished");
      assert.ok(finished, "finished event");
      assert.equal(finished.attrs?.search_channel_scope_threads, 300);
      assert.equal(finished.attrs?.search_channel_scope_tasks, 20);
      assert.equal(finished.attrs?.search_channel_scope_size, 320);
      assert.equal(finished.attrs?.search_channel_scope_plan, "walk");
      assert.equal(finished.attrs?.search_channel_heads_scope_limit, 100);
      assert.equal(finished.attrs?.conversation_id_hash, traceIdentityHash("conversation_id_hash", big.id));
      const pageSpan = spans.filter((s) => s.attrs?.query_name === "messages.search").at(-1);
      assert.equal(pageSpan?.attrs?.query_plan_shape, "page_first_channel_timeline_walk");
      assert.equal(pageSpan?.attrs?.search_channel_scope_size, 320);
      assert.ok(spans.some((s) => s.attrs?.query_name === "messages.search.channel_scope"), "the scope lookup has its own span");
      assert.ok(spans.some((s) => s.attrs?.query_name === "messages.search.channel_walk_frontier"), "the walk's frontier");
      assert.equal(spans.filter((s) => s.attrs?.query_name === "messages.search").length, 1, "one page statement: never the heads after the walk");
      assert.ok(!JSON.stringify(spans).includes(big.id), "the channel id never reaches the trace");
      if (budget === undefined) {
        // The window holds every row: the page is the scope join's, continued by cursor.
        assert.deepEqual(result.results.map((r) => r.id), (await page(big.id, 20, 20, false)).slice(0, 20).map((r) => r.id), "the statement over-fetches one row for hasMore");
        assert.equal(result.hasMore, true);
        assert.ok(result.nextCursor, "continued by cursor");
        assert.equal(result.incomplete, undefined);
      } else {
        // 30 rows cannot hold offset 20 + 21 scope rows: incomplete, with a cursor below the window.
        assert.equal(result.incomplete, true);
        assert.ok(result.nextCursor);
        assert.equal(result.searchedMessages, 30);
        assert.deepEqual(result.results.map((r) => r.id), (await page(big.id, 20, 20, false)).slice(0, result.results.length).map((r) => r.id), "what it has is the page's start");
      }
      // Paging by cursor from the first page walks the scope join's order
      // exactly once, through every incomplete window.
      const walked: string[] = [];
      let cursor: string | undefined;
      let incompletes = 0;
      for (let pages = 0; pages < 500; pages++) {
        const next = await searchMessagesForAgent({ serverId: server.id, agentId: agent.id, query: "", channelId: big.id, historyCutoff: undefined, limit: 20, ...(cursor ? { cursor: cursor as never } : {}) });
        walked.push(...next.results.map((r) => r.id));
        if (next.incomplete) incompletes += 1;
        cursor = next.nextCursor;
        if (!cursor) break;
      }
      assert.deepEqual(walked, all.map((r) => r.id), `budget ${budget ?? "default"}: cursor paging covers the scope once, in order`);
      assert.ok(budget === undefined ? incompletes === 0 : incompletes > 0, "fixture: windows ran out with the small budget");
      __resetSearchServiceDepsForTests();
    }
    // A caller that cannot pass a cursor back (the legacy agent route): the
    // per-channel heads, a whole page by offset; a cursor it was never given
    // is refused as a public 400, not a 500.
    {
      __setSearchServiceDepsForTests({ channelHeadsScopeLimit: 100 });
      const headsPage = await searchMessagesForAgent({ serverId: server.id, agentId: agent.id, query: "", channelId: big.id, historyCutoff: undefined, limit: 20, offset: 20, textFreeChannelWalk: false });
      assert.deepEqual(headsPage.results.map((r) => r.id), (await page(big.id, 20, 20, false)).slice(0, 20).map((r) => r.id));
      assert.equal(headsPage.nextOffset, 40);
      assert.equal(headsPage.nextCursor, undefined);
      const issued = (await searchMessagesForAgent({ serverId: server.id, agentId: agent.id, query: "", channelId: big.id, historyCutoff: undefined, limit: 20 })).nextCursor;
      assert.ok(issued);
      await assert.rejects(
        searchMessagesForAgent({ serverId: server.id, agentId: agent.id, query: "", channelId: big.id, historyCutoff: undefined, limit: 20, cursor: issued, textFreeChannelWalk: false }),
        (error: unknown) => error instanceof MessageSearchCursorError && isMessageSearchPublicError(error) && error.status === 400,
      );
    }
    // A private channel the agent is not in: nothing, through the service too.
    assert.deepEqual((await searchMessagesForAgent({ serverId: server.id, agentId: agent.id, query: "", channelId: privOther.id, historyCutoff: undefined, limit: 20 })).results, []);
  } finally {
    __resetSearchServiceDepsForTests();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
});

// The plan by scope size: a small quiet channel on a busy server keeps a
// complete page through the heads, where the walk's window (all other
// channels' rows) would come back empty with a cursor; a scope over the limit
// walks; heads past their own deadline fall to the walk, past the search's
// fail it. The same with search_text_match_count_gate_v0 on or off.
test("text-free channel plan by scope size: quiet small channel gets a whole page by the heads; over the limit walks; heads timeout walks; search timeout fails", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "quiet72-owner@test.com", name: "quiet72Owner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "Quiet 72", slug: "quiet72", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "quiet72-agent", status: "active" }).returning();
  const [quiet, busy] = await db.insert(channels).values([
    { serverId: server.id, name: "quiet72-quiet", type: "channel" },
    { serverId: server.id, name: "quiet72-busy", type: "channel" },
  ]).returning();
  const base = Date.parse("2026-12-02T00:00:00.000Z");
  let tick = 0;
  const at = () => new Date(base + 1000 * tick++);
  // The quiet channel's few messages (one in a thread) come first ...
  const quietRows = await db.insert(messages).values([0, 1, 2].map((i) => ({ channelId: quiet.id, senderType: "user" as const, senderId: owner.id, content: `q${i}`, searchText: `q${i}`, createdAt: at() }))).returning();
  const [thread] = await db.insert(channels).values({ serverId: server.id, name: "quiet72-t", type: "thread", parentMessageId: quietRows[0]!.id }).returning();
  const [threadReply] = await db.insert(messages).values({ channelId: thread.id, senderType: "user", senderId: owner.id, content: "qt", searchText: "qt", createdAt: at() }).returning();
  // ... then the busy channel fills the timeline's newest rows.
  await db.insert(messages).values(Array.from({ length: 60 }, (_, i) => ({ channelId: busy.id, senderType: "user" as const, senderId: owner.id, content: `b${i}`, searchText: `b${i}`, createdAt: at() })));
  const quietNewestFirst = [threadReply.id, ...quietRows.map((r) => r.id).reverse()];

  const dialect = new PgDialect();
  const isHeads = (rendered: string) => /\bCROSS JOIN LATERAL \(/.test(rendered) && rendered.includes("search_scope(id)");
  const isWalk = (rendered: string) => rendered.includes("search_channel_window AS MATERIALIZED");
  const run = async (opts: { gate: boolean; overrides?: Record<string, unknown>; headsOutcome?: "timeout" | "abort"; cursor?: string; legacy?: boolean }) => {
    const controller = new AbortController();
    const statements: Array<{ kind: "heads" | "walk" | "other"; deadlineAt?: number }> = [];
    const startedAt = Date.now();
    __setSearchServiceDepsForTests({
      isTextMatchCountGateEnabled: async () => opts.gate,
      channelWalkTimelineRowBudget: 20,
      ...opts.overrides,
      executeSearchSql: (async (statement: SQL, execOptions?: { signal?: AbortSignal; deadlineAt?: number }) => {
        const rendered = dialect.sqlToQuery(statement).sql.replace(/\s+/g, " ");
        const kind = isHeads(rendered) ? "heads" : isWalk(rendered) ? "walk" : "other";
        statements.push({ kind, deadlineAt: execOptions?.deadlineAt });
        // What executeCancellablePgPoolSql throws when a deadline cancels the statement.
        if (kind === "heads" && opts.headsOutcome) {
          // A caller abort that lands while the heads run, as a timeout-shaped error.
          if (opts.headsOutcome === "abort") controller.abort();
          throw new SearchStatementTimeoutError();
        }
        return executeSearchSqlFromDb(statement, execOptions);
      }) as typeof executeSearchSqlFromDb,
    } as never);
    const sink = new MemoryTraceSink();
    let nextSpanId = 0;
    const tracer = new BasicTracer({ sink, traceIdGenerator: () => "7".repeat(32), spanIdGenerator: () => (++nextSpanId).toString(16).padStart(16, "0") });
    const request = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
    try {
      const page = await runWithTraceSpan(request, () => searchMessagesForAgent({ serverId: server.id, agentId: agent.id, query: "", channelId: quiet.id, historyCutoff: undefined, limit: 20, signal: controller.signal, ...(opts.legacy ? { textFreeChannelWalk: false } : {}), ...(opts.cursor ? { cursor: opts.cursor as never } : {}) }), tracer);
      return { page, statements, startedAt, spans: sink.getAllSpans() };
    } catch (error) {
      return { error, statements, startedAt, spans: sink.getAllSpans() };
    } finally {
      request.end("ok");
      __resetSearchServiceDepsForTests();
    }
  };
  const event = (spans: ReturnType<MemoryTraceSink["getAllSpans"]>, name: string) =>
    spans.find((s) => s.name === "server.http.request")?.events.find((e) => e.name === name);
  const pageSpans = (spans: ReturnType<MemoryTraceSink["getAllSpans"]>) => spans.filter((s) => s.attrs?.query_name === "messages.search");

  assert.equal(MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT, 500);
  for (const gate of [false, true]) {
    // Scope 2 (the channel and its thread), within the limit: the heads, one
    // statement under its own deadline, the whole page, no cursor.
    const heads = await run({ gate });
    assert.ok(heads.page, `gate ${gate}: heads answered`);
    assert.deepEqual(heads.page.results.map((r) => r.id), quietNewestFirst, `gate ${gate}: every quiet message, newest first`);
    assert.equal(heads.page.incomplete, undefined);
    assert.equal(heads.page.nextCursor, undefined);
    assert.deepEqual(heads.statements.filter((s) => s.kind !== "other").map((s) => s.kind), ["heads"]);
    const headsDeadline = heads.statements.find((s) => s.kind === "heads")!.deadlineAt!;
    assert.ok(headsDeadline <= Date.now() + 5_000 && headsDeadline >= heads.startedAt, `gate ${gate}: the heads' own deadline (at most 5 s)`);
    const headsFinished = event(heads.spans, "message_search.query.finished");
    assert.equal(headsFinished?.attrs?.search_channel_scope_plan, "heads");
    assert.equal(headsFinished?.attrs?.search_channel_heads_scope_limit, 500);
    assert.equal(headsFinished?.attrs?.search_channel_scope_size, 1);
    assert.equal(pageSpans(heads.spans).at(-1)?.attrs?.query_plan_shape, "page_first_channel_scope_heads");
    assert.equal(typeof pageSpans(heads.spans).at(-1)?.attrs?.search_channel_heads_deadline_ms, "number");

    // The same scope over a limit of 1: the walk, whose 20-row window holds
    // only the busy channel's rows: incomplete, with a cursor, which a cursor
    // page continues (still by the walk) down to every quiet message.
    const walked = await run({ gate, overrides: { channelHeadsScopeLimit: 1 } });
    assert.ok(walked.page, `gate ${gate}: walk answered`);
    assert.deepEqual(walked.page.results, []);
    assert.equal(walked.page.incomplete, true);
    assert.ok(walked.page.nextCursor);
    assert.deepEqual(walked.statements.filter((s) => s.kind !== "other").map((s) => s.kind), ["walk"]);
    assert.equal(event(walked.spans, "message_search.query.finished")?.attrs?.search_channel_scope_plan, "walk");
    assert.equal(event(walked.spans, "message_search.query.finished")?.attrs?.search_channel_heads_scope_limit, 1);
    const paged: string[] = [];
    let cursor: string | undefined = walked.page.nextCursor;
    for (let i = 0; cursor && i < 20; i++) {
      // A cursor page walks on even within the limit: it continues a walk.
      const next = await run({ gate, cursor });
      assert.ok(next.page);
      assert.ok(next.statements.every((s) => s.kind !== "heads"), "a cursor page never reads the heads");
      paged.push(...next.page.results.map((r) => r.id));
      cursor = next.page.nextCursor;
    }
    assert.deepEqual(paged, quietNewestFirst, `gate ${gate}: cursor pages reach every quiet message once, in order`);

    // The heads run out of their own deadline: the walk answers (incomplete
    // here, with a cursor), on a fresh statement under the search's deadline.
    const fellBack = await run({ gate, headsOutcome: "timeout" });
    assert.ok(fellBack.page, `gate ${gate}: walk after heads timeout answered`);
    assert.deepEqual(fellBack.statements.filter((s) => s.kind !== "other").map((s) => s.kind), ["heads", "walk"]);
    assert.ok(fellBack.statements.find((s) => s.kind === "walk")!.deadlineAt! > fellBack.statements.find((s) => s.kind === "heads")!.deadlineAt!, "the walk runs under the search's later deadline");
    assert.equal(fellBack.page.incomplete, true);
    assert.ok(fellBack.page.nextCursor);
    assert.equal(event(fellBack.spans, "message_search.query.finished")?.attrs?.search_channel_scope_plan, "walk_after_heads_timeout");

    // When the search's deadline is the nearer one (no reserve, heads cap past
    // it), a heads timeout is the search's: SEARCH_TIMEOUT, no walk.
    const failed = await run({ gate, headsOutcome: "timeout", overrides: { channelWalkTimeReserveMs: 0, channelHeadsDeadlineMs: 600_000 } });
    assert.ok(failed.error instanceof MessageSearchTimeoutError, `gate ${gate}: a search-deadline timeout fails the search`);
    assert.ok(failed.statements.every((s) => s.kind !== "walk"));
    assert.equal(event(failed.spans, "message_search.query.failed")?.attrs?.search_channel_scope_plan, "heads");

    // A caller abort during the heads is rethrown, never walked past.
    const aborted = await run({ gate, headsOutcome: "abort" });
    assert.ok(aborted.error, `gate ${gate}: an aborted search fails`);
    assert.ok(aborted.statements.every((s) => s.kind !== "walk"), "no walk after a caller abort");

    // The legacy route (no cursor back): the heads under the search's deadline
    // only, even over the limit; their timeout is the search's.
    const legacy = await run({ gate, legacy: true, overrides: { channelHeadsScopeLimit: 1 } });
    assert.ok(legacy.page);
    assert.deepEqual(legacy.page.results.map((r) => r.id), quietNewestFirst);
    assert.deepEqual(legacy.statements.filter((s) => s.kind !== "other").map((s) => s.kind), ["heads"]);
    assert.ok(legacy.statements.find((s) => s.kind === "heads")!.deadlineAt! > Date.now() + 5_000, "no own heads deadline");
    const legacyTimeout = await run({ gate, legacy: true, headsOutcome: "timeout" });
    assert.ok(legacyTimeout.error instanceof MessageSearchTimeoutError, "the legacy heads' timeout fails the search");
    assert.ok(legacyTimeout.statements.every((s) => s.kind !== "walk"));
  }
});
