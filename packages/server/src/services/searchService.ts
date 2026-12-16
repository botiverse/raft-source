import { personallyHiddenIds } from "./personalMessageVisibility";
import { isStorableCursorInstantText } from "../lib/storableInstant";
import { attachResolvedInlineQuotesForViewer, type ResolveInlineQuotesViewer } from "./quoteReplyService";
import { projectInlineQuoteContent, hasSameConversationQuoteRef } from "@botiverse/raft-shared";
import { performance } from "node:perf_hooks";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import {
  AGENT_API_MESSAGE_SEARCH_DEFAULT_LIMIT,
  AGENT_API_MESSAGE_SEARCH_MAX_LIMIT,
  buildSearchSnippet,
  clearClockTimeout,
  extractQuoteReplyPreviewText,
  SEARCH_SNIPPET_WIDTH_AFTER_HIT,
  SEARCH_SNIPPET_WIDTH_BEFORE_HIT,
  searchSnippetCharWidth,
  setClockTimeout,
  stripQuoteReplyRefsForPreview,
} from "@botiverse/raft-shared";
import { sql, type SQL } from "drizzle-orm";
import { executeSearchSql, getDb, isSearchQueryAbortedError, SEARCH_DEADLINE_GATED_MS, SEARCH_DEADLINE_MS } from "../db/index";
import { addTraceEvent } from "../tracing/semanticTrace";
import { messageSearchErrorTraceAttrs, messageSearchParamTraceAttrs } from "../tracing/messageSearchTrace";
import { traceQuerySpan } from "../tracing/queryTrace";
import { evaluateFeatureFlag, SEARCH_JOINT_CONVERSATION_WALK_FEATURE_FLAG_KEY, SEARCH_TEXT_MATCH_COUNT_GATE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { tokenizeSearchText } from "./searchTokenizer";
import { historyLimitedPreview } from "./historyPreview";
import { legacyAgentProvenance, toAgentVisibleExternalSender } from "./externalAgentProvenance";
import type { AgentExternalSender, AgentVisibleExternalMessageProvenance, ServerId, TraceAttributes } from "@botiverse/raft-shared";
import {
  intersectVisibleRoots,
  uuidArray,
  visibleConversationRootIds,
  visibleConversationSql,
  visibleRootChannelIds,
  type VisibleRoots,
} from "./visibilityService";

export interface MessageSearchResult {
  id: string;
  seq: number;
  channelId: string;
  threadId: string | null;
  parentMessageId: string | null;
  parentMessageContent: string | null;
  parentChannelId: string;
  parentChannelName: string;
  parentChannelType: "channel" | "private" | "joint" | "dm" | "thread";
  parentChannelArchivedAt: string | null;
  senderId: string;
  senderType: "user" | "agent" | "external_projection";
  senderName: string;
  senderAvatarUrl: string | null;
  externalMessage: AgentVisibleExternalMessageProvenance | null;
  /**
   * Agent search only, on a message whose author is not a Raft account:
   * `senderName` is then `+<source>:<display name>` and this is the structured
   * author (toAgentVisibleExternalSender). A person's search keeps the display name.
   */
  externalSender?: AgentExternalSender;
  channelName: string;
  /** "task": a task v2 conversation hit (its parent channel is parentChannel*). */
  channelType: "channel" | "private" | "joint" | "dm" | "thread" | "task";
  channelArchivedAt: string | null;
  /** RFC 077: the assistant that sent this for its owner; null otherwise. */
  delegatedBy?: { id: string; name: string; displayName: string; avatarUrl: string | null; deleted: boolean } | null;
  /** RFC 077: a delegated message its owner retracted (content is the placeholder). */
  retracted?: boolean;
  /** Raft voice calls: posted in the sender agent's name by its voice call (messages.voice_call_id). */
  postedByVoiceCall?: boolean;
  content: string;
  snippet: string;
  createdAt: string;
  /** Task v2: set on a task-conversation hit (channelType "task"). */
  taskId?: string;
  taskNumber?: number;
  taskTitle?: string;
}

/** Task v2: the task of each task-conversation hit (by its conversation channel id). */
async function loadSearchHitTasks(rows: ReadonlyArray<{ channelId: string; channelType: string }>) {
  const conversationIds = [...new Set(rows.filter((row) => row.channelType === "task").map((row) => row.channelId))];
  const byConversation = new Map<string, { taskId: string; taskNumber: number; taskTitle: string }>();
  if (conversationIds.length === 0) return byConversation;
  const result = await getDb().execute(sql`
    SELECT c.id::text AS "conversationId", t.id::text AS "taskId", t.task_number AS "taskNumber", t.title AS "taskTitle"
    FROM channels c
    JOIN tasks t ON t.id = c.task_id
    WHERE c.type = 'task'
      AND c.id IN (${sql.join(conversationIds.map((id) => sql`${id}::uuid`), sql`, `)})
  `);
  for (const row of result.rows as Array<{ conversationId: string; taskId: string; taskNumber: number | string; taskTitle: string }>) {
    byConversation.set(row.conversationId, { taskId: row.taskId, taskNumber: Number(row.taskNumber), taskTitle: row.taskTitle });
  }
  return byConversation;
}

export type MessageSearchSort = "relevance" | "recent";
/**
 * How a recent-sort text search finds its page. The walk reads messages newest
 * first across every server (idx_messages_created_at) and checks visibility per
 * row, so its cost is the global traffic it passes before LIMIT visible matches:
 * a term that is neither rare nor dense, searched from a server with a small
 * share of the traffic, walks ~160k rows (KBDevTeam user: 464k buffers, 5-6s
 * cold; KBDevTeam agent: canceled). Text matches first costs the term's match
 * set instead, bounded by the searched servers' estimate relevance admits; above
 * it the term is dense enough that the walk finds matches quickly.
 */
export type MessageSearchRecentPlan = "walk" | "text_matches_first" | "server_timeline_walk";
export type MessageSearchSenderType = "user" | "agent";

export interface MessageSearchMentionTarget {
  targetType: "user" | "agent";
  targetId: string;
}

/**
 * Relevance search is admitted only when PostgreSQL estimates no more than
 * this many visible, filter-matching FTS candidate rows. The fixed threshold
 * is intentionally 6.1x below the first viewer-scoped production timeout
 * estimate (61,050 rows) while retaining the measured 3,045-row query. It is
 * a conservative admission heuristic, not an exact count or a completion
 * guarantee; statement-timeout remains a typed fail-closed backstop.
 * Keep this value synchronized with manual/agent-knowledge/search.md.
 */
export const MESSAGE_SEARCH_RELEVANCE_ESTIMATED_CANDIDATE_LIMIT = 10_000;
/**
 * The cap on the estimated text matches of the searched servers
 * (idx_message_server_timeline_server_search) relevance ranks: it bounds only
 * the searched servers' matches, so it is a fixed number (the corpus-wide cap
 * of the old every-server match, 200k or 1% of all messages, is gone with that
 * match, #raft-architecture:#29). Relevance reads
 * and ranks every match (about 0.25 ms warm, 2.8 ms cold each, see
 * MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP), so 200k let single common words run
 * for 5 s and more (prod 11-05..11-12: 2.8% of these over 5 s, on a few large
 * servers). Above it relevance is not refused: the page is the recent sort's,
 * marked relevanceFallback (#raft-architecture:#29, Tenny 2026-11-12).
 */
export const MESSAGE_SEARCH_SERVER_GIN_ESTIMATED_TEXT_MATCH_LIMIT = 20_000;
/**
 * Recent sort on a server with the timeline walk: collect the term's text
 * matches first only while the planner expects at most this many (the searched
 * servers' timeline matches). Above it, walk this server's
 * timeline newest first instead (bounded by the row budget below). The
 * relevance cap above is far too high for this: each collected match is a
 * random heap read, and the walk stops at the page. Prod 2026-10-16 (agent
 * search timeouts, 'deploy', 7 days, cold replica): collect-first 18.4 s (427k
 * GIN matches, lossy bitmap, 36k pages read) vs this server's timeline walk
 * 1.05 s (617 timeline rows). Without the timeline walk (a channel filter)
 * recent sort keeps the relevance cap: the other walk has no budget.
 */
export const MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT = 2_000;
/**
 * Relevance sort (all terms): the most text matches it ranks, counted exactly
 * (LIMIT cap + 1 over the searched servers' timeline rows the viewer can see,
 * the page's visible_matches: buildMessageSearchVisibleTextMatchCountSql)
 * once the planner estimate above has admitted the term. The
 * estimate is blind for any word outside Postgres' most-common-elements
 * statistics (rarer than ~1.36% of rows): it is a fixed 0.5% of the server's
 * rows, 4,224 on the biggest server for every such word, against real counts
 * of 46 to 8,642+ (prod replica, #raft-architecture:#73), so the estimate cap
 * never fired for them. Ranking re-reads each match's search_vector from
 * TOAST, ~1-5 ms a match cold: 10-19 s tails (p99 17.9 s, the mobile client
 * aborts at 20 s). Over this cap the search answers newest first, marked
 * relevanceFallback, as over the estimate cap. When the count cannot finish
 * within MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS (first page
 * only), the search still ranks, under
 * MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS, and answers newest
 * first (relevanceFallback, reason count_timeout) only if that ranking times
 * out too. Only matches the viewer can see count, like
 * MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP (#raft-architecture:#74).
 * Enforced only with search_text_match_count_gate_v0; off (record-only), the
 * count still runs once per ranked all-terms search (typically 10-200 ms, at
 * most its 2 s deadline) and only records its verdict on the trace
 * (relevance_text_match_count_*).
 */
export const MESSAGE_SEARCH_RELEVANCE_TEXT_MATCH_COUNT_CAP = 2_000;
/**
 * Relevance, all terms, with search_text_match_count_gate_v0 on: how long the
 * ranking statement may run after the capped count
 * (MESSAGE_SEARCH_RELEVANCE_TEXT_MATCH_COUNT_CAP) timed out on a first page,
 * never past the search's deadline. A slow count does not mean a slow
 * ranking: prod 2026-12-14 09:08-12:08 UTC, 82 of the 88 record-only searches
 * whose count timed out still ranked and answered 200; the other 6 ran to the
 * statement timeout (503 after 26-28 s). So the count timeout no longer drops
 * ranking: the ranking runs under this deadline, and only when it times out
 * does the search answer newest first (relevanceFallback, reason
 * count_timeout; trace relevance_count_timeout_outcome).
 * 4 s (was 8 s): prod 2026-12-15 05:04-06:04 UTC, v1.70.0, the 40 rankings
 * that succeeded after a count timeout took p50 857 ms, p95 3,578 ms, max
 * 5,075 ms (AndyLok, #proj-o11y:#69); 4 s keeps 38 of them and sends the
 * other 2 to newest first (still 200). The searches whose ranking timed out
 * spent the full 8 s and then ran out of time later in the walk (503 at 18 s,
 * trace fcfd65b5); the 4 s saved go to the steps after it. 4 s ranks
 * about 1,400 matches cold (2.8 ms a match), below the 2,000 count cap: a
 * cold term between the two answers newest first. It fits
 * SEARCH_DEADLINE_GATED_MS (18 s) with the rest of the search: breadth probes
 * (1 s, MESSAGE_SEARCH_BREADTH_PROBE_TIMEOUT_MS) + the count (2 s) + this 4 s
 * is 7 s; the newest-first answer after it is the text-match estimate (1 s),
 * the walk frontier and a server timeline walk of at most
 * MESSAGE_SEARCH_WALK_TIMELINE_ROW_BUDGET rows (about 2.7 s cold), about 11 s;
 * with search_joint_conversation_walk_v0 the joint lane's own budget can add
 * about 2.7 s more. A channel-scoped text search's newest-first plans have no
 * row budget: like every statement here they stop at the search's deadline,
 * which then fails the search (SEARCH_TIMEOUT) as an over-cap fallback would
 * (with the gate on, a channel's collect first stops earlier and leaves the
 * channel walk its time: MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS). A
 * text-free channel-scoped search reads each scope channel's newest rows
 * when the scope has at most MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT
 * channels (under MESSAGE_SEARCH_CHANNEL_HEADS_DEADLINE_MS, then the walk),
 * and otherwise walks this server's timeline within
 * MESSAGE_SEARCH_CHANNEL_WALK_TIMELINE_ROW_BUDGET rows (incomplete with a
 * cursor past it); a joint or online-move channel, whose messages are not on
 * this server's timeline, always reads the heads. The
 * work after the page (older-hidden count, at most 1 s, tasks, quotes) is
 * outside these statements. The ranking and the walk each check out
 * their own pool connection and run outside any transaction, and a statement
 * cancelled by its deadline releases its connection as broken, so the
 * timed-out ranking cannot affect the walk.
 */
export const MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS = 4_000;
/**
 * search_text_match_count_gate_v0 on, a channel-scoped search whose recent
 * plan collects the text matches first ("text_matches_first": the estimate
 * within the relevance cap, the plan it always had), asked newest first or
 * answered so after a relevance fallback: the search time that collect leaves
 * for the channel walk. The collect runs under its own deadline, the search's
 * deadline less this reserve; only that deadline running out (not the
 * search's) switches the search to the channel's own "walk" plan: the
 * channel's messages newest first (channelScopeFilter), no row budget, on a
 * fresh connection under the search's deadline. What a collect timeout
 * means: the channel scope is a heap filter on the collect, not an index
 * condition, so the collect reads every match of the term on the whole
 * server, then keeps the channel's. Prod replica 2026-12-15: one common word
 * had 9,611 matches on the server, 8,964 heap pages read, and 50 matches in
 * the channel. A collect that runs out therefore says the term is common on
 * the server, not that it is dense in the channel: the walk then reaches LIMIT
 * quickly only when the channel happens to be dense in it too, and otherwise
 * reads deep and can still reach the search's deadline (a 503, as before);
 * a sender or mention filter makes that likelier. The real fix is a
 * (channel, search_vector) index (#proj-deploy:#61). Before, the collect
 * ran to the search's deadline and failed it (503): prod 2026-12-14
 * (#proj-o11y:#69/#71), agent searches with a channel and a sender filter, a
 * short CJK word after a relevance count timeout and a short Latin word asked
 * newest first, 57014 at 18 s. In the same hour 8 of 10 channel-scoped
 * count-timeout fallbacks collected first within 6.5 s; those had no bounded
 * ranking before them, so whether most still collect within the time left
 * here is not measured yet (trace search_channel_collect_path).
 * Time budget, from this file (each step under its own deadline, all under
 * SEARCH_DEADLINE_GATED_MS, 18 s). Asked newest first, before the collect:
 * the text-match estimate, 1 s at most (MESSAGE_SEARCH_BREADTH_PROBE_TIMEOUT_MS):
 * the collect gets 18 - 1 - 3 = 14 s or more. After a relevance count
 * timeout, before the collect: breadth probes 1 s, the relevance count 2 s
 * (MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS, which timed out), the
 * bounded ranking 4 s (MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS,
 * which timed out) and the estimate 1 s: about 8 s at most, about 7 s when
 * the probe and the estimate are quick (the count and the ranking always ran
 * to their deadlines on this path), so 18 - 8 - 3 = 7 s at worst would be
 * left, but on this path the collect is also capped at
 * MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS (2 s),
 * leaving the walk the rest. With no time left before the reserve the
 * collect is not sent and the search walks.
 * The reserve itself is a heuristic, not a bound: the walk has no row
 * budget, so 3 s is not its worst case. It is sized for a walk that stops
 * after LIMIT matches among the channel's newest rows, well within the server
 * timeline walk's cold cost for its whole row budget (about 2.7 s,
 * MESSAGE_SEARCH_WALK_TIMELINE_ROW_BUDGET), rounded up. A collect timeout
 * does not promise that (see above: it means the term is common on the
 * server). A walk that still runs to the search's deadline fails the search
 * (SEARCH_TIMEOUT), as the channel walk always did.
 * The collect and the walk each check out their own pool connection and run
 * outside any transaction, and a statement cancelled by its deadline releases
 * its connection as broken, so the timed-out collect cannot affect the walk.
 * Paging: both plans order exactly alike, so a search asked newest first
 * continues by offset as before. A channel-scoped page answered newest first
 * after a relevance count timeout (the collect or the channel walk, any
 * channel) continues by a walk cursor from its last row: an offset page asks
 * for relevance again and does not fall back on a count timeout
 * (relevanceCountWouldFallback), so it would rank. Its cursor page continues
 * the channel walk strictly older than that row ((created_at, id), no row
 * budget), not this server's budgeted timeline walk, which would spend its
 * budget on other channels' rows. After a count timeout only a channel of the
 * searched server collects first: a joint conversation's channel or an
 * online move's walks at once instead of collecting the term's matches
 * uncounted.
 */
export const MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS = 3_000;
/**
 * search_text_match_count_gate_v0 on, a channel-scoped search answered newest
 * first because relevance timed out (relevance_fallback_reason count_timeout:
 * the relevance count ran out and the bounded ranking after it too): the
 * longest its collect first ("text_matches_first") may run, from when it
 * starts, never past the search's deadline less
 * MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS. Past it the channel walk
 * answers under the search's deadline, as when the reserve's deadline runs
 * out. Why: the collect reads every match of the term on the server (the
 * channel is a heap filter, see the reserve), so one that has not finished in
 * 2 s rarely finishes at all, and on this path the count and the ranking have
 * already spent about 7 s. Prod 2026-12-15 05:04-09:25 UTC (AndyLok): 705
 * channel collects took p50 37 ms, p95 1,624 ms, max 8,566 ms; in the 5
 * searches that failed (503) after a ranking, the collect took 4.37-4.97 s and
 * left the walk about 3 s, which it ran out of. 2 s keeps the p95 and leaves
 * the walk about 5 s more. Not applied to a search asked newest first
 * directly or to any other fallback reason (over the count or estimate cap,
 * a cursor page): those spent no time on a ranking and keep the search's
 * deadline less the reserve.
 */
export const MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS = 2_000;
/**
 * Relevance sort: the most text matches the any-term
 * fallback (run only when the all-terms search found nothing) may rank. It is
 * counted exactly (LIMIT cap + 1 over the searched servers' timeline rows the
 * viewer can see, buildMessageSearchVisibleTextMatchCountSql), not estimated:
 * for a term absent from the GIN statistics the planner assumes a fixed 3,758
 * rows whatever the real count (prod 2026-11-12, second-largest
 * server: 'sidebar' 7,072, 'migration' 24,907). Each match is then re-read
 * from messages (its search_vector is in TOAST) and ranked: about 0.25 ms
 * warm and 2.8 ms cold a match, so 7,072 took 1.8 s warm and 20.5 s cold, and
 * any-term over four common words (115k matches) hit the statement timeout.
 * 3,000 keeps the cold worst case near 8 s.
 * Only matches the viewer can see count (#raft-architecture:#74): the verdict
 * is on their page, so matches in channels they cannot see, or behind a Free
 * plan's window, must not decide it. Ranking scores only those visible rows
 * (visible_matches), and the count joins visible_channels on the timeline's
 * channel_id, so it still reads no message row. Over the cap the fallback is
 * skipped and the page says so (relaxedSkipped), instead of timing out.
 */
export const MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP = 3_000;
/**
 * The most the any-term count (MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP) may run,
 * inside the search's own deadline. Counting to 3,001 reads a heap page a
 * match and the server's whole posting list: 3.1 s cold, 0.16 s warm on the
 * busiest server, and 14-17 s at the production peak (#proj-deploy:#42). The
 * ranking that follows costs several times the count a match, so a count that
 * cannot finish in 2 s means a ranking that cannot finish either: past it the
 * fallback is skipped as too broad (relaxedSkipped), and the trace says the
 * count timed out (relaxed_skipped_reason "count_timeout") rather than
 * counted over the cap ("over_cap").
 */
export const MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS = 2_000;
/**
 * Most timeline rows one server-timeline walk reads. A term common across
 * Raft but rare on this server otherwise walks the whole range: 'invoice', 30
 * days, the busiest server (prod replica 2026-10-16) read 46,921 timeline rows
 * in 14.5 s for 3 matches, one step from the 15 s statement timeout. The walk
 * reads each row's search_vector, mostly in TOAST, from a heap the 0658
 * backfill scattered: 10,000 cold rows on /raft took 9.1 s (prod replica
 * 2026-11-12, 15k blocks read; 25 ms without the vector), and 15% of these
 * walks ran over 5 s. About 0.9 ms a row cold, so this budget is about 2.7 s.
 * When it runs out before the page fills, the page is returned as incomplete
 * with a cursor that continues below the last row read. The joint lane
 * (search_joint_conversation_walk_v0) has its own budget of the same size.
 */
export const MESSAGE_SEARCH_WALK_TIMELINE_ROW_BUDGET = 3_000;
/**
 * Most timeline rows the text-free channel walk (#proj-o11y:#72) reads: this
 * server's newest rows within the dates, kept when their channel is in the
 * filter's scope. It reads no search_vector, only each row's channel, through
 * a bitmap over the window (the timeline heap is scattered: 20,000 rows were
 * 19,314 blocks). Prod replica 2026-12-14, the five largest scopes
 * (3,240-4,555 threads and task conversations): 0.15-0.47 s for 5,000 rows;
 * 20,000 rows took 0.9-2.0 s and once over 20 s cold, and a plan that joined
 * messages for every window row before sorting took over 20 s. When the
 * window holds fewer scope messages than the page needs, the page is
 * incomplete with a cursor below the window, as the text walk's. Only a
 * scope over MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT walks first; a smaller
 * one walks only after its heads ran out of their deadline.
 */
export const MESSAGE_SEARCH_CHANNEL_WALK_TIMELINE_ROW_BUDGET = 5_000;
/**
 * Most channels (threads + task conversations + the channel itself) a
 * text-free channel-scoped search's scope may have to read each one's newest
 * rows (the per-channel heads: a complete page, however quiet the channel is
 * against a busy server). A larger scope walks this server's timeline
 * (MESSAGE_SEARCH_CHANNEL_WALK_TIMELINE_ROW_BUDGET) and can return an
 * incomplete page with a cursor. The heads cost one index probe a channel:
 * prod replica 2026-12-14, 15.2 s cold for 4,556 channels, about 3.3 ms a
 * channel, so about 1.7 s cold at 500, well inside
 * MESSAGE_SEARCH_CHANNEL_HEADS_DEADLINE_MS. The five largest scopes seen
 * (3,240-4,555) walk; scopes in the hundreds and below keep whole pages.
 * Tune from the trace (search_channel_scope_plan; search_channel_scope_size
 * counts threads and task conversations only, so it is this size less one).
 */
export const MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT = 500;
/**
 * The per-channel heads' own statement deadline (scope within
 * MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT), never past the search's deadline
 * less MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS. When it runs out the
 * search walks this server's timeline instead (search_channel_scope_plan
 * walk_after_heads_timeout); the search's own deadline running out still
 * fails it (SEARCH_TIMEOUT). About 3x the 1.7 s cold estimate at the limit.
 */
export const MESSAGE_SEARCH_CHANNEL_HEADS_DEADLINE_MS = 5_000;

/**
 * Opaque position in one server's timeline walk: (created_at, message_id) of a
 * row, exclusive (a walk from it reads strictly older rows). Produced only by
 * encodeMessageSearchWalkCursor; a client passes it back unchanged.
 *
 * Two forms (a client treats both as opaque text):
 * - plain, base64url(JSON {t, i}): a row the page returned, so one the viewer
 *   can read (the page's last row when it filled);
 * - sealed, `s1.` + base64url(nonce | AES-256-GCM ciphertext | tag): a walk
 *   window's boundary (its budget row), which can be any row of the server's
 *   timeline, a message in a channel the viewer cannot read included. Sealed,
 *   the client learns neither its id nor its time,
 *   and the next page still starts below the window, so a window with no row
 *   the viewer can see still moves the walk on.
 */
export type MessageSearchWalkCursor = string & { readonly __brand: "MessageSearchWalkCursor" };

interface MessageSearchWalkPosition {
  /** UTC, microseconds: the exact stored created_at (a JS Date keeps only ms). */
  createdAt: string;
  messageId: string;
}

const WALK_CURSOR_CREATED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const WALK_CURSOR_MESSAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEALED_WALK_CURSOR_PREFIX = "s1.";
const SEALED_WALK_CURSOR_AAD = Buffer.from("raft-search-walk-cursor:v1", "utf8");
const SEALED_WALK_CURSOR_NONCE_BYTES = 12;
const SEALED_WALK_CURSOR_TAG_BYTES = 16;
const WALK_CURSOR_MAX_LENGTH = 200;

let sealedWalkCursorKeyCache: { secret: string; key: Buffer } | undefined;
let processLocalWalkCursorSecret: string | undefined;

/**
 * The sealed cursor's AES-256 key: HKDF-SHA256 of the server's JWT_SECRET
 * under its own label, as other server-issued cursors and tokens key off that
 * secret (messageReactionService's cursors): no new secret to provision.
 * Rotating JWT_SECRET only makes outstanding sealed cursors a 400. The server
 * does not start without JWT_SECRET (server.ts); a process without one (a
 * service test) seals under a random key of its own, never a fixed one.
 */
function sealedWalkCursorKey(): Buffer {
  const secret = process.env.JWT_SECRET
    || (processLocalWalkCursorSecret ??= randomBytes(32).toString("base64"));
  if (sealedWalkCursorKeyCache?.secret !== secret) {
    sealedWalkCursorKeyCache = {
      secret,
      key: Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), "raft/search-walk-cursor/1", 32)),
    };
  }
  return sealedWalkCursorKeyCache.key;
}

function walkPositionJson(position: MessageSearchWalkPosition): string {
  return JSON.stringify({ t: position.createdAt, i: position.messageId });
}

function parseWalkPositionJson(text: string): MessageSearchWalkPosition | null {
  try {
    const parsed = JSON.parse(text) as { t?: unknown; i?: unknown };
    if (typeof parsed.t !== "string" || !WALK_CURSOR_CREATED_AT_RE.test(parsed.t)) return null;
    // A day, clock or year the walk's timestamptz comparison would refuse
    // (0000-01-01, 02-31) is no cursor: a 400, not the query's 500.
    if (!isStorableCursorInstantText(parsed.t)) return null;
    if (typeof parsed.i !== "string" || !WALK_CURSOR_MESSAGE_ID_RE.test(parsed.i)) return null;
    return { createdAt: parsed.t, messageId: parsed.i.toLowerCase() };
  } catch {
    return null;
  }
}

/** A cursor at a row the page returned: the viewer can read it. */
function encodeMessageSearchWalkCursor(position: MessageSearchWalkPosition): MessageSearchWalkCursor {
  return Buffer.from(walkPositionJson(position), "utf8").toString("base64url") as MessageSearchWalkCursor;
}

/** A cursor at a walk window's boundary, which may be a row the viewer cannot read. */
function encodeSealedMessageSearchWalkCursor(position: MessageSearchWalkPosition): MessageSearchWalkCursor {
  const nonce = randomBytes(SEALED_WALK_CURSOR_NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", sealedWalkCursorKey(), nonce);
  cipher.setAAD(SEALED_WALK_CURSOR_AAD);
  const ciphertext = Buffer.concat([cipher.update(walkPositionJson(position), "utf8"), cipher.final()]);
  return `${SEALED_WALK_CURSOR_PREFIX}${Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString("base64url")}` as MessageSearchWalkCursor;
}

function openSealedMessageSearchWalkCursor(body: string): MessageSearchWalkPosition | null {
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return null;
  const packed = Buffer.from(body, "base64url");
  if (packed.toString("base64url") !== body) return null;
  if (packed.length <= SEALED_WALK_CURSOR_NONCE_BYTES + SEALED_WALK_CURSOR_TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", sealedWalkCursorKey(), packed.subarray(0, SEALED_WALK_CURSOR_NONCE_BYTES));
    decipher.setAAD(SEALED_WALK_CURSOR_AAD);
    decipher.setAuthTag(packed.subarray(-SEALED_WALK_CURSOR_TAG_BYTES));
    const plaintext = Buffer.concat([
      decipher.update(packed.subarray(SEALED_WALK_CURSOR_NONCE_BYTES, -SEALED_WALK_CURSOR_TAG_BYTES)),
      decipher.final(),
    ]);
    return parseWalkPositionJson(plaintext.toString("utf8"));
  } catch {
    return null;
  }
}

function decodeMessageSearchWalkCursor(cursor: MessageSearchWalkCursor): MessageSearchWalkPosition | null {
  if (cursor.startsWith(SEALED_WALK_CURSOR_PREFIX)) {
    return openSealedMessageSearchWalkCursor(cursor.slice(SEALED_WALK_CURSOR_PREFIX.length));
  }
  try {
    return parseWalkPositionJson(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/** Null for anything that is not a cursor this server produced. */
export function parseMessageSearchWalkCursor(raw: unknown): MessageSearchWalkCursor | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > WALK_CURSOR_MAX_LENGTH) return null;
  return decodeMessageSearchWalkCursor(raw as MessageSearchWalkCursor) ? raw as MessageSearchWalkCursor : null;
}

/**
 * searchedThrough for a window whose boundary row may be one the viewer cannot
 * read: its time rounded up to the whole minute. Still true (every row newer
 * than it was read), without handing out that row's exact time.
 */
function searchedThroughForViewer(createdAt: string): string {
  const ms = new Date(createdAt).getTime();
  return new Date(Math.ceil(ms / 60_000) * 60_000).toISOString();
}

/** created_at as the cursor stores it: UTC with all six fractional digits. */
const walkCreatedAtTextSql = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export const MESSAGE_SEARCH_BREADTH_PROBE_TIMEOUT_MS = 1_000;
/**
 * Trace attr search_text_match_source: where a text match reads. Always the
 * searched servers' timeline GIN since #raft-architecture:#29 made it the only
 * path (it was "corpus_gin" for the every-server match); kept so existing
 * queries on the attr keep working.
 */
const MESSAGE_SEARCH_TEXT_MATCH_SOURCE = "server_gin";
/**
 * A Free agent search counts the matches its window hides up to this many
 * ("over 100" past it), on its first page only (Tenny, task #proj-commercial:#24).
 */
export const MESSAGE_SEARCH_OLDER_HIDDEN_CAP = 100;
/**
 * The count's own deadline: on a broad term it can read the text index's
 * whole match set (#14398: about a second). Past it, or on any error, the page
 * carries no count and is otherwise unchanged.
 */
export const MESSAGE_SEARCH_OLDER_HIDDEN_TIMEOUT_MS = 1_000;
export const MESSAGE_SEARCH_TIMEOUT_CODE = "SEARCH_TIMEOUT" as const;
export const MESSAGE_SEARCH_UNAVAILABLE_CODE = "SEARCH_UNAVAILABLE" as const;
export const MESSAGE_SEARCH_TIMEOUT_MESSAGE =
  "Search timed out. Add a channel or sender filter, use --sort recent (a time range works with recent), or retry.";
export const MESSAGE_SEARCH_UNAVAILABLE_MESSAGE =
  "Search planning is temporarily unavailable. Retry the search.";

export class MessageSearchTimeoutError extends Error {
  readonly code = MESSAGE_SEARCH_TIMEOUT_CODE;
  readonly status = 503;

  constructor() {
    super(MESSAGE_SEARCH_TIMEOUT_MESSAGE);
    this.name = "MessageSearchTimeoutError";
  }
}

export class MessageSearchUnavailableError extends Error {
  readonly code = MESSAGE_SEARCH_UNAVAILABLE_CODE;
  readonly status = 503;

  constructor(options?: ErrorOptions) {
    super(MESSAGE_SEARCH_UNAVAILABLE_MESSAGE, options);
    this.name = "MessageSearchUnavailableError";
  }
}

/**
 * A search failure the caller is told about: the 503s (retry, or narrow) and a
 * cursor it cannot continue (400). A
 * search too broad for relevance is not refused since #14480: it answers
 * newest first, marked relevanceFallback; clients still read the old 422
 * QUERY_TOO_BROAD from older servers.
 */
/**
 * A cursor this search cannot continue: a text-free cursor for a channel the
 * channel walk does not cover (a joint or online-move channel, or one whose
 * online move started after the cursor was issued). The routes answer 400
 * search_cursor_invalid, as for a cursor they refuse themselves.
 */
export class MessageSearchCursorError extends Error {
  readonly code = "search_cursor_invalid" as const;
  readonly status = 400;

  constructor() {
    super("That search cursor can't continue this search: search again without it.");
    this.name = "MessageSearchCursorError";
  }
}

export type MessageSearchPublicError = MessageSearchTimeoutError | MessageSearchUnavailableError | MessageSearchCursorError;

export function isMessageSearchPublicError(error: unknown): error is MessageSearchPublicError {
  if (error instanceof MessageSearchCursorError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; status?: unknown };
  return (
    candidate.code === MESSAGE_SEARCH_TIMEOUT_CODE
    || candidate.code === MESSAGE_SEARCH_UNAVAILABLE_CODE
  ) && candidate.status === 503;
}

export function classifyMessageSearchBreadth(estimatedCandidateRows: number): "within_limit" | "over_limit" {
  if (!Number.isInteger(estimatedCandidateRows) || estimatedCandidateRows < 0) {
    throw new Error("Invalid message search planner estimate");
  }
  return estimatedCandidateRows > MESSAGE_SEARCH_RELEVANCE_ESTIMATED_CANDIDATE_LIMIT ? "over_limit" : "within_limit";
}

/**
 * Recent sort plan, on a server with the timeline walk, from the planner's
 * estimate of the searched servers' text matches: collect the matches first only for a
 * bounded set, otherwise walk this server's timeline newest first.
 */
export function chooseMessageSearchRecentPlan(estimatedTextMatchRows: number): "text_matches_first" | "walk" {
  if (!Number.isFinite(estimatedTextMatchRows) || estimatedTextMatchRows < 0) return "walk";
  return estimatedTextMatchRows <= MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT ? "text_matches_first" : "walk";
}

// The snippet cut (display-width window around the first hit, word-boundary
// edges, "…") lives in raft-shared so the web's channel-description subtitle
// cuts the same way.
export { SEARCH_SNIPPET_WIDTH_AFTER_HIT, SEARCH_SNIPPET_WIDTH_BEFORE_HIT, searchSnippetCharWidth };

export function buildSnippet(content: string, queryTokens: string[]): string {
  return buildSearchSnippet(content, queryTokens);
}

/**
 * Human-facing search snippet: hides Quote Reply `> msg=<id>` refs and leads
 * with the author's reply when it matches (or when no text query is given),
 * while falling back to the cleaned quote + reply when a hit lives only inside
 * the quoted excerpt. Agent search keeps `buildSnippet` verbatim.
 */
export function buildHumanSearchSnippet(content: string, queryTokens: string[]): string {
  if (!content.includes("msg=") || !content.includes(">")) {
    return buildSearchSnippet(content, queryTokens);
  }
  const replyPreview = extractQuoteReplyPreviewText(content);
  if (queryTokens.length === 0) {
    return buildSearchSnippet(replyPreview, queryTokens);
  }
  const lowerReply = replyPreview.toLowerCase();
  const hitsReply = queryTokens.some((token) => token.length > 0 && lowerReply.includes(token.toLowerCase()));
  return buildSearchSnippet(hitsReply ? replyPreview : stripQuoteReplyRefsForPreview(content), queryTokens);
}

/** Hidden is created_at <= cutoff, the complement of the window (services/historyWindow.ts). */
function isParentBehindHistory(createdAt: Date | string | null, cutoff: Date | undefined): boolean {
  return Boolean(cutoff && createdAt && new Date(createdAt).getTime() <= cutoff.getTime());
}

interface SearchRow extends Record<string, unknown> {
  id: string;
  seq: number | string;
  channelId: string;
  threadId: string | null;
  parentMessageId: string | null;
  parentMessageContent: string | null;
  /** Only to cut `parentMessageContent` behind the history window; not returned. */
  parentMessageCreatedAt: Date | string | null;
  parentChannelId: string;
  parentChannelName: string;
  parentChannelType: "channel" | "private" | "joint" | "dm" | "thread";
  parentChannelArchivedAt: Date | string | null;
  senderId: string;
  senderType: "user" | "agent" | "external_projection";
  senderName: string;
  senderAvatarUrl: string | null;
  externalMessage: AgentVisibleExternalMessageProvenance | null;
  externalIdentityKind: "provider_actor" | "anonymous" | null;
  channelName: string;
  /** "task": a task v2 conversation hit (its parent channel is parentChannel*). */
  channelType: "channel" | "private" | "joint" | "dm" | "thread" | "task";
  channelArchivedAt: Date | string | null;
  content: string;
  createdAt: Date | string;
  /** server_timeline_walk only: the row's exact walk key (see MessageSearchWalkPosition). */
  walkCreatedAt?: string;
}

interface SearchBreadthProbeRow extends Record<string, unknown> {
  "QUERY PLAN": unknown;
}

type SearchServiceDeps = {
  executeSearchSql: typeof executeSearchSql;
  /** search_joint_conversation_walk_v0 for the searched server (absent = off). */
  isJointConversationWalkEnabled: (serverId: string) => Promise<boolean>;
  /** Rows one server timeline walk may read (tests shrink it). */
  walkTimelineRowBudget: number;
  /** MESSAGE_SEARCH_CHANNEL_WALK_TIMELINE_ROW_BUDGET; tests make it small. */
  channelWalkTimelineRowBudget: number;
  /** MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT (tests shrink it). */
  channelHeadsScopeLimit: number;
  /** MESSAGE_SEARCH_CHANNEL_HEADS_DEADLINE_MS (tests shrink it). */
  channelHeadsDeadlineMs: number;
  /** MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP (tests shrink it). */
  relaxedTextMatchCap: number;
  /** MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS (also the relevance count's deadline). */
  relaxedTextMatchCountDeadlineMs: number;
  /** MESSAGE_SEARCH_RELEVANCE_TEXT_MATCH_COUNT_CAP (tests shrink it). */
  relevanceTextMatchCountCap: number;
  /** MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS. */
  relevanceCountTimeoutRankDeadlineMs: number;
  /** MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS. */
  channelWalkTimeReserveMs: number;
  /** MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS (tests shrink it). */
  channelCollectAfterRelevanceFallbackDeadlineMs: number;
  /** search_text_match_count_gate_v0 for the searched server (a failed read is off: record-only). */
  isTextMatchCountGateEnabled: (serverId: string) => Promise<boolean>;
  /** The viewer's visible conversations (the visibility entry). */
  visibleRootChannelIds: typeof visibleRootChannelIds;
};

async function isJointConversationWalkEnabled(serverId: string): Promise<boolean> {
  const evaluation = await evaluateFeatureFlag({ key: SEARCH_JOINT_CONVERSATION_WALK_FEATURE_FLAG_KEY, serverId });
  return evaluation.enabled;
}

async function isTextMatchCountGateEnabled(serverId: string): Promise<boolean> {
  const evaluation = await evaluateFeatureFlag({ key: SEARCH_TEXT_MATCH_COUNT_GATE_FEATURE_FLAG_KEY, serverId });
  return evaluation.enabled;
}

const defaultSearchServiceDeps: SearchServiceDeps = {
  executeSearchSql,
  isJointConversationWalkEnabled,
  walkTimelineRowBudget: MESSAGE_SEARCH_WALK_TIMELINE_ROW_BUDGET,
  channelWalkTimelineRowBudget: MESSAGE_SEARCH_CHANNEL_WALK_TIMELINE_ROW_BUDGET,
  channelHeadsScopeLimit: MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT,
  channelHeadsDeadlineMs: MESSAGE_SEARCH_CHANNEL_HEADS_DEADLINE_MS,
  relaxedTextMatchCap: MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP,
  relaxedTextMatchCountDeadlineMs: MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS,
  relevanceTextMatchCountCap: MESSAGE_SEARCH_RELEVANCE_TEXT_MATCH_COUNT_CAP,
  relevanceCountTimeoutRankDeadlineMs: MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS,
  channelWalkTimeReserveMs: MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS,
  channelCollectAfterRelevanceFallbackDeadlineMs: MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS,
  isTextMatchCountGateEnabled,
  visibleRootChannelIds,
};
let searchServiceDepsOverride: Partial<SearchServiceDeps> | null = null;

function resolveSearchServiceDeps(): SearchServiceDeps {
  return {
    ...defaultSearchServiceDeps,
    ...(searchServiceDepsOverride ?? {}),
  };
}

/**
 * The same deps, with every search statement sharing one deadline: a search is
 * several statements (server ids, breadth probes, the page, counts), and all of
 * them together must finish before the HTTP request's 30 s cancel
 * (#proj-deploy:#42).
 */
function withSearchDeadline(deps: SearchServiceDeps, deadlineAt: number): SearchServiceDeps {
  const execute = deps.executeSearchSql;
  const executeWithDeadline: typeof executeSearchSql = (statement, options = {}) =>
    execute(statement, { ...options, deadlineAt: options.deadlineAt ?? deadlineAt });
  return { ...deps, executeSearchSql: executeWithDeadline };
}

export function __setSearchServiceDepsForTests(overrides: Partial<SearchServiceDeps>): void {
  searchServiceDepsOverride = overrides;
}

export function __resetSearchServiceDepsForTests(): void {
  searchServiceDepsOverride = null;
}

function parseExplainJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new MessageSearchUnavailableError();
  }
}

/** @internal Strictly project only the root planner row estimate. */
export function readMessageSearchEstimatedCandidateRows(value: unknown): number {
  const parsed = parseExplainJson(value);
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new MessageSearchUnavailableError();
  }
  const explain = parsed[0];
  if (!explain || typeof explain !== "object" || Array.isArray(explain)) {
    throw new MessageSearchUnavailableError();
  }
  const plan = (explain as Record<string, unknown>).Plan;
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    throw new MessageSearchUnavailableError();
  }
  const estimatedRows = (plan as Record<string, unknown>)["Plan Rows"];
  if (!Number.isInteger(estimatedRows) || (estimatedRows as number) < 0) {
    throw new MessageSearchUnavailableError();
  }
  return estimatedRows as number;
}

/**
 * The any-term count's verdict: "over_cap" counted more than
 * MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP, "count_timeout" ran out of
 * MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS. Both skip the fallback
 * as too broad; the trace keeps them apart (relaxed_skipped_reason).
 */
type RelaxedTextMatchVerdict = "within_cap" | "over_cap" | "count_timeout";

/**
 * Trace verdict of a capped text-match count (relevance and recent
 * collect-first): the relaxed verdicts, plus "count_failed" for a count that
 * failed otherwise (record-only relevance, and the recent count, carry on
 * without it).
 */
type TextMatchCountVerdict = RelaxedTextMatchVerdict | "count_failed";

/** Why a relevance search was answered newest first (trace relevance_fallback_reason). */
type RelevanceFallbackReason = "cursor" | "estimate_over_limit" | "count_over_cap" | "count_timeout";

/**
 * Enforced gate, first page, relevance count timed out: whether the ranking
 * that still ran under MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS
 * answered, fell back after its own deadline, or failed the search otherwise
 * (the search's own deadline, any other error; trace
 * relevance_count_timeout_outcome).
 */
type RelevanceCountTimeoutOutcome = "ranked_after_count_timeout" | "fallback_after_rank_timeout" | "rank_failed";

/**
 * How a text-free channel-scoped page was answered (trace
 * search_channel_scope_plan): the per-channel heads (a scope within
 * MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT, or a channel the walk cannot
 * cover), the server timeline walk (a larger scope, or a cursor page), the
 * walk after the heads ran out of MESSAGE_SEARCH_CHANNEL_HEADS_DEADLINE_MS,
 * or the walk because no time was left for the heads before the walk's
 * reserve.
 */
type ChannelScopePlanUsed = "heads" | "walk" | "walk_after_heads_timeout" | "walk_no_heads_time";

/** Channels the per-channel heads would read: threads + task conversations + the channel. */
function channelScopeSize(scope: MessageSearchChannelScope): number {
  return scope.threads + scope.tasks + 1;
}

/** A page statement's own deadline, tighter than the search's (runPageStatement). */
type StatementDeadline = { kind: "rank" | "collect" | "heads"; at: number };

/**
 * Enforced gate, a channel-scoped search whose recent plan collects first
 * (MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS): whether the collect answered
 * within its own deadline, the channel walk answered after that deadline ran
 * out, the channel walk answered because no time was left before its reserve,
 * or the collect failed the search otherwise (trace
 * search_channel_collect_path).
 */
type ChannelCollectPath = "collect_first" | "walk_after_collect_timeout" | "walk_no_collect_time" | "collect_failed";

function isPostgresStatementTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return candidate.code === "57014"
    && typeof candidate.message === "string"
    && /statement timeout/i.test(candidate.message);
}

function normalizeCreatedAt(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizeNullableTimestamp(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizeSeq(value: number | string): number {
  return typeof value === "number" ? value : Number(value);
}

function hasMeaningfulSearchFilter(params: {
  channelId?: string;
  senderId?: string;
  senderType?: MessageSearchSenderType;
  mentionTarget?: MessageSearchMentionTarget;
  after?: Date;
  before?: Date;
  signal?: AbortSignal;
}): boolean {
  return Boolean(params.channelId || params.senderId || params.senderType || params.mentionTarget || params.after || params.before);
}

function buildAnyTokenTsQuery(queryTokens: string[]): SQL | null {
  if (queryTokens.length === 0) return null;
  return queryTokens.slice(1).reduce(
    (acc, token) => sql`${acc} || plainto_tsquery('simple', ${token})`,
    sql`plainto_tsquery('simple', ${queryTokens[0]})`,
  );
}

interface SearchCandidateCtesParams {
  tsQuery: SQL | null;
  sort: MessageSearchSort;
  limit: number;
  offset: number;
  channelFilter: SQL;
  channelScopeFilter: SQL;
  senderFilter: SQL;
  senderTypeFilter: SQL;
  mentionTargetFilter: SQL;
  afterFilter: SQL;
  beforeFilter: SQL;
  /**
   * Recent sort with text only: "text_matches_first" collects the text matches
   * first (as relevance does) and orders the visible ones by time; "walk" (the
   * default, and a dense term with a channel filter) walks messages newest
   * first until LIMIT visible matches;
   * "server_timeline_walk" walks only this server's messages newest first
   * (message_server_timeline), for a dense term with no channel filter, and
   * with search_joint_conversation_walk_v0 the visible joint conversations'
   * (walkWindow.jointConversationIds) beside them.
   */
  recentPlan?: MessageSearchRecentPlan;
  /** The searched server: bounds the server timeline walk. */
  serverId?: string;
  /** after/before on message_server_timeline.created_at (the walk's index range). */
  timelineRangeFilter?: SQL;
  /** The server timeline walk's window; see MessageSearchStatementParams.walkWindow. */
  walkWindow?: MessageSearchWalkWindow;
  /** See MessageSearchStatementParams.textMatchServerIds. Required with a tsQuery on the text_matches plan. */
  textMatchServerIds?: readonly string[];
  /** The channel scope as an array on the timeline's channel_id, for the GIN-driven text_matches set (see buildSearchFilters). */
  timelineTextMatchChannelScopeFilter?: SQL;
  /**
   * The joint walk's lanes only: each lane's own visible set, checked by key
   * (buildVisibleConversationRowCheckByKeySql, given the lane's joint
   * conversation or undefined for the host lane) instead of one shared
   * visible_channels. Absent: every lane joins visible_channels.
   */
  laneVisibleChannelsSql?: (laneConversationId: string | undefined) => SQL;
  /** The "walk" plan only: continue strictly older than this row (channelWalkFrom). */
  channelWalkFrom?: MessageSearchWalkPosition;
  /** See MessageSearchStatementParams.channelScopeIds. */
  channelScopeIds?: readonly string[];
  /** See MessageSearchStatementParams.channelScopePlan. */
  channelScopePlan?: MessageSearchChannelScopePlan;
}

/**
 * The rows one server timeline walk may read: strictly older than `from` (the
 * request's cursor) and no older than `through` (the row budget's last row,
 * absent when fewer rows than the budget remain).
 *
 * With `jointConversationIds` the walk has two lanes, this server's timeline
 * rows and the rows of those joint conversations (conversation_id), each with
 * its own row budget. `through` is then the later of the two lanes' budget
 * rows, so neither lane reads more than its budget and both are complete over
 * the window.
 */
export interface MessageSearchWalkWindow {
  from?: MessageSearchWalkPosition;
  through?: MessageSearchWalkPosition;
  /** Rows the walk may read: the window size when `through` is set. */
  budget?: number;
  /**
   * The joint lane (search_joint_conversation_walk_v0): the storage roots of
   * the viewer's visible joint conversations. Absent or empty: one lane.
   */
  jointConversationIds?: readonly string[];
}

function walkWindowFilterSql(window: MessageSearchWalkWindow | undefined): SQL {
  return sql`${window?.from
    ? sql`AND (t.created_at, t.message_id) < (${window.from.createdAt}::timestamptz, ${window.from.messageId}::uuid)`
    : sql``} ${window?.through
    ? sql`AND (t.created_at, t.message_id) >= (${window.through.createdAt}::timestamptz, ${window.through.messageId}::uuid)`
    : sql``}`;
}

/** @internal Exported so the production query-plan contract can be tested without a database. */
export function buildSearchCandidateCtes(params: SearchCandidateCtesParams): SQL {
  // Every text match on messages is written `(... @@ ...) IS TRUE` so it is
  // never an index condition: only the timeline's per-server GIN
  // (idx_message_server_timeline_server_search) is read for text, never the
  // corpus-wide idx_messages_search_vector_gin. Same rows: IS TRUE only differs
  // from @@ on NULL, which the WHERE clause drops either way.
  const searchVectorFilter = params.tsQuery ? sql`AND (m.search_vector @@ (${params.tsQuery})) IS TRUE` : sql``;
  // Recent sort ranks nothing, so either recent plan orders exactly like the
  // walk (created_at, then id) and a page never depends on the plan chosen.
  if (params.tsQuery && params.sort === "recent" && params.recentPlan === "server_timeline_walk") {
    if (!params.serverId) throw new Error("server_timeline_walk needs the searched serverId");
    // The timeline's search_vector is filled, verified equal to the message's
    // and kept in step by the trigger, so the walk first tests the timeline's
    // own copy: a row that does not match costs no messages read; only those
    // rows fetch the message, which is then re-checked like the server GIN
    // match does, so a stale copy can still only drop a message. Prod 11-11
    // (replica, LIMIT 21, same term): 0.3 s instead of 1.5 s, 3.2 s instead of
    // 8.7 s cold.
    // Newest first over this server's messages only (0310 timeline, verified
    // 0 missing / 0 divergent before this plan was switched on), plus the
    // visible joint conversations' with search_joint_conversation_walk_v0
    // (the joint lane below), instead of every server's through
    // idx_messages_created_at. Visibility and every
    // filter still read the message itself (m.channel_id, not the timeline's
    // copy), so a stale timeline row can only drop a message, never show one.
    // The text match is written `(... @@ ...) IS TRUE` so it cannot become a
    // GIN index condition: on a server with few visible channels the planner
    // otherwise loops over them and runs BitmapAnd(channel index, GIN) per
    // channel, rescanning the term's whole match set each time (prod
    // 2026-10-03, apache-maka agent, 'means': 2,152 rescans, 27s) instead of
    // walking the timeline. Same rows: IS TRUE only differs from @@ on NULL,
    // which the WHERE clause drops either way.
    const jointConversationIds = params.walkWindow?.jointConversationIds ?? [];
    const laneVisibleChannelsSql = jointConversationIds.length > 0 ? params.laneVisibleChannelsSql : undefined;
    const walkLane = (laneFilter: SQL, laneLimit: SQL, laneConversationId?: string) => sql`
        SELECT
          t.message_id AS "id",
          t.created_at AS "createdAt",
          0 AS "searchRank",
          ${walkCreatedAtTextSql(sql`t.created_at`)} AS "walkCreatedAt"
        FROM message_server_timeline t
        JOIN messages m
          ON m.id = t.message_id
        JOIN ${laneVisibleChannelsSql ? sql`(${laneVisibleChannelsSql(laneConversationId)})` : sql`visible_channels`} vc
          ON vc.id = m.channel_id
        WHERE ${laneFilter}
          ${params.timelineRangeFilter ?? sql``}
          ${walkWindowFilterSql(params.walkWindow)}
          AND (
            m.message_type = 'chat'
            OR EXISTS (
              SELECT 1
              FROM agent_migration_receipt_channels receipt_surface
              WHERE receipt_surface.channel_id = m.channel_id
            )
            OR EXISTS (
              SELECT 1
              FROM agent_private_surfaces private_surface
              WHERE private_surface.channel_id = m.channel_id
            )
          )
          ${params.channelFilter}
          ${params.senderFilter}
          ${params.senderTypeFilter}
          ${params.mentionTargetFilter}
          ${params.afterFilter}
          ${params.beforeFilter}
          AND (t.search_vector @@ (${params.tsQuery})) IS TRUE
          AND (m.search_vector @@ (${params.tsQuery})) IS TRUE
        ORDER BY t.created_at DESC, t.message_id DESC
        ${laneLimit}`;
    const hostLane = sql`t.server_id = ${params.serverId}`;
    if (jointConversationIds.length === 0) {
      return sql`
      search_candidates AS (${walkLane(hostLane, sql`LIMIT ${params.limit + 1}
        OFFSET ${params.offset}`)}
      )`;
    }
    // The joint lane: the visible joint conversations' rows in the joint
    // storage server (conversation_id, 0764). The conversation only narrows
    // the walk: visibility is still per message channel (the row-check set,
    // which has the storage channels, checked by key in each lane), so a thread
    // or task conversation of a visible conversation that the viewer cannot
    // see is still dropped. The lane's key is the true root (two levels up,
    // 0764, so a thread nested in a thread or task conversation is reached)
    // while visibility still decides per channel. One branch per conversation,
    // like the frontier (buildMessageSearchJointWalkFrontierSql): each reads
    // idx_message_server_timeline_conversation_created newest first and the
    // Merge Append stops once LIMIT rows are out. `conversation_id = ANY(...)`
    // instead plans a bitmap scan of the whole window plus a sort, fetching
    // the message of every match first (PG 17; prod replica 11-25, viewer
    // with 60 joint conversations, 'the': 12.6k pages, 4.0 s cold, instead of
    // 2.4k). Each branch keeps its first offset + limit + 1 rows; one ORDER BY
    // merges them as the walk orders.
    // With laneVisibleChannelsSql (the server path always) each lane checks
    // its rows' channels by key, inside the lane and before its LIMIT, instead
    // of joining one shared visible_channels: referenced by every lane, that
    // set is materialized in full first (prod replica 11-26, a viewer with
    // 4,536 visible conversations and 55 lanes, 'the': 37k channels, 35k
    // pages, 7.3 s cold, and the host lane discarded 1.9M join rows).
    const laneLimit = sql`LIMIT ${params.offset + params.limit + 1}`;
    const lanes = [
      sql`(${walkLane(hostLane, laneLimit)})`,
      ...jointConversationIds.map((conversationId) =>
        sql`(${walkLane(sql`t.conversation_id = ${conversationId}::uuid`, laneLimit, conversationId)})`),
    ];
    return sql`
      search_candidates AS (
        SELECT lanes.*
        FROM (
          ${sql.join(lanes, sql`
          UNION ALL
          `)}
        ) lanes
        ORDER BY lanes."createdAt" DESC, lanes."id" DESC
        LIMIT ${params.limit + 1}
        OFFSET ${params.offset}
      )`;
  }

  if (!params.tsQuery && params.channelScopeIds && params.channelScopePlan === "timeline_walk") {
    if (!params.serverId) throw new Error("The channel walk needs the searched serverId");
    // Text-free with a channel filter over MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT
    // (or after the heads ran out of their deadline): this server's timeline
    // newest first (idx_message_server_timeline_server_created), within the
    // walk window (walkWindow.through: MESSAGE_SEARCH_CHANNEL_WALK_TIMELINE_ROW_BUDGET
    // rows), keeping the rows whose channel is in the scope. Only for a
    // channel of this server outside any joint or online-move storage, where
    // every visible scope message is on this server's timeline. The scope,
    // visibility and every filter are re-checked on the message itself, so a
    // stale timeline copy can only drop a row. When the window runs out
    // before the page fills, the caller returns it incomplete with a cursor.
    // The window's scope rows first, materialized: read from the timeline
    // index within the window only (a bounded range), each row's channel from
    // the timeline heap; never driven from messages by the scope's channels,
    // which reads every message of the scope.
    const scopeIds = uuidArray(params.channelScopeIds);
    return sql`
      search_channel_window AS MATERIALIZED (
        SELECT
          t.message_id AS message_id,
          t.created_at AS created_at,
          ${walkCreatedAtTextSql(sql`t.created_at`)} AS walk_created_at
        FROM message_server_timeline t
        WHERE t.server_id = ${params.serverId}
          ${params.timelineRangeFilter ?? sql``}
          ${walkWindowFilterSql(params.walkWindow)}
          AND t.channel_id = ANY(${scopeIds})
      ),
      search_channel_window_ordered AS (
        SELECT w.message_id, w.created_at, w.walk_created_at
        FROM search_channel_window w
        ORDER BY w.created_at DESC, w.message_id DESC
        OFFSET 0
      ),
      search_candidates AS (
        SELECT
          m.id AS "id",
          m.created_at AS "createdAt",
          0 AS "searchRank",
          w.walk_created_at AS "walkCreatedAt"
        FROM search_channel_window_ordered w
        JOIN messages m
          ON m.id = w.message_id
        JOIN visible_channels vc
          ON vc.id = m.channel_id
        WHERE (m.channel_id = ANY(${scopeIds})) IS TRUE
          AND (
            m.message_type = 'chat'
            OR EXISTS (
              SELECT 1
              FROM agent_migration_receipt_channels receipt_surface
              WHERE receipt_surface.channel_id = m.channel_id
            )
            OR EXISTS (
              SELECT 1
              FROM agent_private_surfaces private_surface
              WHERE private_surface.channel_id = m.channel_id
            )
          )
          ${params.channelFilter}
          ${params.senderFilter}
          ${params.senderTypeFilter}
          ${params.mentionTargetFilter}
          ${params.afterFilter}
          ${params.beforeFilter}
        ORDER BY w.created_at DESC, w.message_id DESC
        LIMIT ${params.limit + 1}
        OFFSET ${params.offset}
      )`;
  }

  if (!params.tsQuery && params.channelScopeIds) {
    // Text-free with a channel filter whose scope is within
    // MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT, or that the timeline walk does
    // not cover (a joint conversation's or an online move's, see
    // runTextFreeChannelPage): newest first per scope channel, then merged. Each visible scope channel
    // reads at most offset + limit + 1 of its own newest rows that pass every
    // filter (by its channel index), so the page never reads more than
    // (scope channels) x (offset + limit + 1) rows. The page's rows are the
    // newest offset + limit + 1 over the union, which those per-channel heads
    // contain: the same rows in the same order as joining every message of the
    // scope and sorting them (the plan before, which read every message of a
    // channel and all its threads first: over 20 s cold on the prod replica
    // for a 4,555-conversation scope, #proj-o11y:#72). Visibility is per
    // channel as before: a scope channel the viewer cannot see has no row in
    // visible_channels and is never read. Cost follows the scope's size: one
    // index probe a channel, 15 s cold for 4,556 channels on the replica.
    return sql`
      search_candidates AS (
        SELECT
          page."id" AS "id",
          page."createdAt" AS "createdAt",
          0 AS "searchRank"
        FROM unnest(${uuidArray(params.channelScopeIds)}) AS search_scope(id)
        JOIN visible_channels vc
          ON vc.id = search_scope.id
        CROSS JOIN LATERAL (
          SELECT
            m.id AS "id",
            m.created_at AS "createdAt"
          FROM messages m
          WHERE m.channel_id = vc.id
            AND (
              m.message_type = 'chat'
              OR EXISTS (
                SELECT 1
                FROM agent_migration_receipt_channels receipt_surface
                WHERE receipt_surface.channel_id = m.channel_id
              )
              OR EXISTS (
                SELECT 1
                FROM agent_private_surfaces private_surface
                WHERE private_surface.channel_id = m.channel_id
              )
            )
            ${params.channelFilter}
            ${params.senderFilter}
            ${params.senderTypeFilter}
            ${params.mentionTargetFilter}
            ${params.afterFilter}
            ${params.beforeFilter}
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT ${params.offset + params.limit + 1}
        ) page
        ORDER BY page."createdAt" DESC, page."id" DESC
        LIMIT ${params.limit + 1}
        OFFSET ${params.offset}
      )`;
  }

  if (!params.tsQuery || (params.sort === "recent" && params.recentPlan !== "text_matches_first")) {
    return sql`
      search_candidates AS (
        SELECT
          m.id AS "id",
          m.created_at AS "createdAt",
          0 AS "searchRank"
        FROM visible_channels vc
        JOIN messages m
          ON m.channel_id = vc.id
        WHERE (
          m.message_type = 'chat'
          OR EXISTS (
            SELECT 1
            FROM agent_migration_receipt_channels receipt_surface
            WHERE receipt_surface.channel_id = m.channel_id
          )
          OR EXISTS (
            SELECT 1
            FROM agent_private_surfaces private_surface
            WHERE private_surface.channel_id = m.channel_id
          )
        )
          ${params.channelFilter}
          ${params.channelScopeFilter}
          ${params.senderFilter}
          ${params.senderTypeFilter}
          ${params.mentionTargetFilter}
          ${params.afterFilter}
          ${params.beforeFilter}
          ${params.channelWalkFrom
            ? sql`AND (m.created_at, m.id) < (${params.channelWalkFrom.createdAt}::timestamptz, ${params.channelWalkFrom.messageId}::uuid)`
            : sql``}
          ${searchVectorFilter}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ${params.limit + 1}
        OFFSET ${params.offset}
      )`;
  }

  // Relevance (and recent sort on a term with a bounded match set): collect
  // the text matches first, then keep the visible ones.
  // Joining visible_channels to messages instead leaves the join order to the
  // planner, which misestimates the thread arms (every thread in the server
  // joined to a filtered parent set reads as a few dozen rows) and then runs
  // the GIN match once per visible channel: 23k loops, 29s for one Botiverse
  // agent. Here the GIN match runs once, and the planner only picks how to join
  // text_matches to visible_channels, which is cheap either way.
  // text_matches holds only the timeline's own columns, from the searched
  // servers' timeline rows (idx_message_server_timeline_server_search), never
  // every server's. Visibility, order and rank (relevance: ts_rank_cd over the
  // timeline's copy of search_vector, for visible matches only) are decided on
  // those rows, and messages is read only for the rows the page takes, in that
  // order (visible_matches keeps its ORDER BY behind OFFSET 0, so the join to
  // messages is a nested loop the LIMIT stops). Reading messages for every
  // visible match first (its heap row and its TOASTed search_vector) cost about
  // 5 ms a match cold: prod replica 2026-12-05, largest server, a 1-word term
  // with 1,154 matches (579 visible) took 4.0 s, 3.0 s of it in messages; a
  // 7,962-match term (3,734 visible) took 5.6 s this way instead of about 19 s
  // (#proj-deploy:#42). Each row the page takes still re-checks the message
  // itself (its channel and own search_vector) and the filters that
  // need it (sender, mention, message type), so a stale timeline row can only
  // drop a match, never show one.
  // visible_matches is aliased vc with id = the channel and parent_channel_id,
  // as visible_channels is, so channelFilter reads the same columns.
  if (!params.textMatchServerIds) throw new Error("A text search needs the servers its text match reads");
  const visibleMatchRank = params.sort === "relevance"
    ? sql`ts_rank_cd(tm.search_vector, (${params.tsQuery}))`
    : sql`0`;
  const visibleMatchOrderBy = params.sort === "recent"
    ? sql`tm.created_at DESC, tm.id DESC`
    : sql`search_rank DESC, tm.created_at DESC, tm.id DESC`;
  const candidateOrderBy = params.sort === "recent"
    ? sql`vc.created_at DESC, vc.message_id DESC`
    : sql`vc.search_rank DESC, vc.created_at DESC, vc.message_id DESC`;
  return sql`
    text_matches AS MATERIALIZED (
      SELECT
        t.message_id AS id,
        t.channel_id AS channel_id,
        t.created_at AS created_at${params.sort === "relevance" ? sql`,
        t.search_vector AS search_vector` : sql``}
      FROM message_server_timeline t
      WHERE t.server_id = ANY(${uuidArray(params.textMatchServerIds)})
        AND t.search_vector @@ (${params.tsQuery})
        ${params.timelineTextMatchChannelScopeFilter ?? sql``}
        ${params.timelineRangeFilter ?? sql``}
    ),
    visible_matches AS (
      SELECT
        vc.id AS id,
        vc.parent_channel_id AS parent_channel_id,
        tm.id AS message_id,
        tm.created_at AS created_at,
        ${visibleMatchRank} AS search_rank
      FROM text_matches tm
      JOIN visible_channels vc
        ON vc.id = tm.channel_id
      ORDER BY ${visibleMatchOrderBy}
      OFFSET 0
    ),
    search_candidates AS (
      SELECT
        m.id AS "id",
        m.created_at AS "createdAt",
        vc.search_rank AS "searchRank"
      FROM visible_matches vc
      JOIN messages m
        ON m.id = vc.message_id
      WHERE (
        m.message_type = 'chat'
        OR EXISTS (
          SELECT 1
          FROM agent_migration_receipt_channels receipt_surface
          WHERE receipt_surface.channel_id = m.channel_id
        )
        OR EXISTS (
          SELECT 1
          FROM agent_private_surfaces private_surface
          WHERE private_surface.channel_id = m.channel_id
        )
      )
        ${params.channelFilter}
        ${params.mentionTargetFilter}
        AND m.channel_id = vc.id
        AND (m.search_vector @@ (${params.tsQuery})) IS TRUE
        ${params.senderFilter}
        ${params.senderTypeFilter}
        ${params.afterFilter}
        ${params.beforeFilter}
      ORDER BY ${candidateOrderBy}
      LIMIT ${params.limit + 1}
      OFFSET ${params.offset}
    )`;
}


export interface MessageSearchStatementParams {
  serverId: string;
  channelId?: string;
  /**
   * With `channelId`, the canonical channel of its online move: its moved
   * and new messages are there, the rest still in `channelId`, so the filter
   * is either channel, never one replacing the other.
   */
  channelPairId?: string;
  senderId?: string;
  senderType?: MessageSearchSenderType;
  mentionTarget?: MessageSearchMentionTarget;
  after?: Date;
  before?: Date;
  sort: MessageSearchSort;
  recentPlan?: MessageSearchRecentPlan;
  /** server_timeline_walk only: the window the walk may read. */
  walkWindow?: MessageSearchWalkWindow;
  /**
   * The servers whose timeline rows the text match reads (the searched server,
   * plus the joint storage server of any visible joint conversation). Required
   * for a text search on the text_matches plan; unused without text.
   */
  textMatchServerIds?: readonly string[];
  /**
   * The visible set's keys (visibleConversationRowKeys). With the joint walk's
   * lanes, each lane checks its rows' channels against them by key
   * (buildVisibleConversationRowCheckByKeySql) instead of one visible_channels
   * set every lane shares. Unused by every other plan.
   */
  walkVisibleRowKeys?: VisibleConversationRowKeys;
  /**
   * text_matches_first and walk only: also return each row's exact walk key
   * (walkCreatedAt), so the page can hand back a walk cursor instead of an
   * offset (a channel's collect after a relevance count timeout, and the
   * channel walk that answers when it runs out).
   */
  continuationWalkKeys?: boolean;
  /**
   * The "walk" plan only: a cursor page of a channel-scoped search with
   * search_text_match_count_gate_v0 on continues the channel's own walk
   * strictly older than this row (the walk cursor its previous page returned),
   * instead of this server's budgeted timeline walk.
   */
  channelWalkFrom?: MessageSearchWalkPosition;
  /**
   * Text-free with a channel filter only: the filter's scope
   * (buildMessageSearchChannelScopeSql), deduplicated. With it the page reads
   * newest first, by channelScopePlan (see buildSearchCandidateCtes), and
   * visible_channels must be the row-check form
   * (buildVisibleConversationRowCheckSql), which the page joins by primary
   * key; without it, the page joins every message of the scope.
   */
  channelScopeIds?: readonly string[];
  /**
   * With channelScopeIds: "heads" (the default) reads each scope channel
   * newest first; "timeline_walk" walks this server's timeline within
   * walkWindow (see buildSearchCandidateCtes).
   */
  channelScopePlan?: MessageSearchChannelScopePlan;
  limit: number;
  offset: number;
}

export type MessageSearchChannelScopePlan = "heads" | "timeline_walk";

/**
 * The channel filter of an online move: the root, its canonical channel, the
 * threads and task conversations under either (a canonical thread's parent is
 * the root until its parent message moves), and the root's own thread
 * projections, which have no parent and keep their not yet moved replies.
 */
function onlineMoveChannelScopeSql(params: { serverId: string; channelId: string; channelPairId: string }): SQL {
  return sql`
        SELECT ${params.channelId}::uuid
        UNION ALL
        SELECT ${params.channelPairId}::uuid
        UNION ALL
        SELECT scoped_thread.id
        FROM channels scoped_thread
        WHERE scoped_thread.parent_channel_id IN (${params.channelId}::uuid, ${params.channelPairId}::uuid)
          AND scoped_thread.type = 'thread'
          AND scoped_thread.deleted_at IS NULL
        UNION ALL
        SELECT scoped_task.id
        FROM channels scoped_task
        WHERE scoped_task.parent_channel_id IN (${params.channelId}::uuid, ${params.channelPairId}::uuid)
          AND scoped_task.type = 'task'
          AND scoped_task.deleted_at IS NULL
        UNION ALL
        SELECT projection.local_channel_id
        FROM joint_channel_servers projection
        JOIN joint_channels joint_thread ON joint_thread.id = projection.joint_channel_id
        JOIN channels canonical_thread ON canonical_thread.id = joint_thread.canonical_channel_id
        WHERE canonical_thread.parent_channel_id IN (${params.channelId}::uuid, ${params.channelPairId}::uuid)
          AND canonical_thread.type = 'thread'
          AND canonical_thread.deleted_at IS NULL
          AND projection.server_id = ${params.serverId}
          AND projection.status = 'active'`;
}

/**
 * The channel filter's scope as one id list, without visibility: the channel,
 * its live threads (idx_channels_thread_parent_channel) and its live task
 * conversations (idx_channels_task_parent_channel); for an online move, both
 * channels and what is under either (onlineMoveChannelScopeSql). Undefined
 * without a channel filter.
 */
function messageSearchChannelScopeIdsSql(params: Pick<MessageSearchStatementParams, "serverId" | "channelId" | "channelPairId">): SQL | undefined {
  if (!params.channelId) return undefined;
  if (params.channelPairId) {
    return onlineMoveChannelScopeSql({ serverId: params.serverId, channelId: params.channelId, channelPairId: params.channelPairId });
  }
  return sql`
        SELECT ${params.channelId}::uuid
        UNION ALL
        SELECT scoped_thread.id
        FROM channels scoped_thread
        WHERE scoped_thread.parent_channel_id = ${params.channelId}
          AND scoped_thread.type = 'thread'
          AND scoped_thread.deleted_at IS NULL
        UNION ALL
        -- Task conversations (task v2), through idx_channels_task_parent_channel.
        SELECT scoped_task.id
        FROM channels scoped_task
        WHERE scoped_task.parent_channel_id = ${params.channelId}
          AND scoped_task.type = 'task'
          AND scoped_task.deleted_at IS NULL
      `;
}

type SearchFilters = Record<
  "channelFilter" | "channelScopeFilter" | "timelineTextMatchChannelScopeFilter" | "senderFilter" | "senderTypeFilter"
  | "mentionTargetFilter" | "afterFilter" | "beforeFilter" | "timelineRangeFilter",
  SQL
>;

function buildSearchFilters(params: MessageSearchStatementParams): SearchFilters {
  if (params.channelId && params.channelPairId) {
    const onlineMove = { serverId: params.serverId, channelId: params.channelId, channelPairId: params.channelPairId };
    return {
      ...buildSearchFilters({ ...params, channelId: undefined, channelPairId: undefined }),
      channelFilter: sql`AND (m.channel_id IN (${params.channelId}::uuid, ${params.channelPairId}::uuid)
        OR vc.parent_channel_id IN (${params.channelId}::uuid, ${params.channelPairId}::uuid)
        OR vc.id IN (${onlineMoveChannelScopeSql(onlineMove)}))`,
      channelScopeFilter: sql`AND m.channel_id IN (${onlineMoveChannelScopeSql(onlineMove)})`,
      timelineTextMatchChannelScopeFilter: sql`AND t.channel_id = ANY(ARRAY(${onlineMoveChannelScopeSql(onlineMove)}))`,
    };
  }
  const channelFilter = params.channelId
    ? sql`AND (m.channel_id = ${params.channelId} OR vc.parent_channel_id = ${params.channelId})`
    : sql``;
  // The channel filter without visibility: the channel and its live threads,
  // through idx_channels_thread_parent_channel. A superset of what
  // channelFilter passes (both visibility builders only admit live threads),
  // so messages can be narrowed to the filtered channel before visibility is
  // joined instead of scanning every visible channel.
  const channelScopeIds = messageSearchChannelScopeIdsSql(params);
  const channelScopeFilter = channelScopeIds
    ? sql`AND m.channel_id IN (${channelScopeIds})`
    : sql``;
  // The same scope as an array, computed once (an InitPlan) before the text
  // match. As IN (subquery) the planner may instead run the GIN match once per
  // scoped channel (BitmapAnd with the channel index, one GIN rescan per thread)
  // whenever the term's estimate is small: 3,241 rescans, 4.8s for a 13k-match
  // term on a channel with 3,240 threads. The walk keeps the IN form: there the
  // scope is a per-row filter, which IN hashes and a parameter array does not.
  const textMatchChannelScopeArray = params.channelId
    ? sql`ARRAY(
        SELECT ${params.channelId}::uuid
        UNION ALL
        SELECT scoped_thread.id
        FROM channels scoped_thread
        WHERE scoped_thread.parent_channel_id = ${params.channelId}
          AND scoped_thread.type = 'thread'
          AND scoped_thread.deleted_at IS NULL
        UNION ALL
        -- Task conversations (task v2), through idx_channels_task_parent_channel.
        SELECT scoped_task.id
        FROM channels scoped_task
        WHERE scoped_task.parent_channel_id = ${params.channelId}
          AND scoped_task.type = 'task'
          AND scoped_task.deleted_at IS NULL
      )`
    : null;
  // On the timeline's copy of channel_id, where the text match reads.
  const timelineTextMatchChannelScopeFilter = textMatchChannelScopeArray
    ? sql`AND t.channel_id = ANY(${textMatchChannelScopeArray})`
    : sql``;
  const senderFilter = params.senderId
    ? sql`AND m.sender_id = ${params.senderId}`
    : sql``;
  const senderTypeFilter = params.senderType
    ? sql`AND m.sender_type = ${params.senderType}`
    : sql``;
  const mentionTargetFilter = params.mentionTarget
    ? sql`AND EXISTS (
        SELECT 1
        FROM message_mentions mm
        WHERE mm.message_id = m.id
          AND mm.server_id = ${params.serverId}
          AND mm.target_type = ${params.mentionTarget.targetType}
          AND mm.target_id = ${params.mentionTarget.targetId}
          -- A mention that reached its target, as messages read it (#626).
          AND (mm.notifiable_at_send OR mm.notified_at IS NOT NULL)
      )`
    : sql``;
  const afterFilter = params.after
    ? sql`AND m.created_at >= ${params.after}`
    : sql``;
  const beforeFilter = params.before
    ? sql`AND m.created_at <= ${params.before}`
    : sql``;
  const timelineRangeFilter = sql`${params.after ? sql`AND t.created_at >= ${params.after}` : sql``} ${params.before ? sql`AND t.created_at <= ${params.before}` : sql``}`;
  return { channelFilter, channelScopeFilter, timelineTextMatchChannelScopeFilter, senderFilter, senderTypeFilter, mentionTargetFilter, afterFilter, beforeFilter, timelineRangeFilter };
}

/**
 * @internal Single source of the full search statement: the service executes
 * exactly this, and the real-PG filter-only plan-shape contract EXPLAINs
 * exactly this — no drifting SQL copy in tests. Composes the same
 * buildSearchCandidateCtes the breadth-gated relevance path uses.
 */
export function buildMessageSearchStatement(
  visibleChannelsSql: SQL,
  params: MessageSearchStatementParams,
  tsQuery: SQL | null,
): SQL {
  const { channelFilter, channelScopeFilter, timelineTextMatchChannelScopeFilter, senderFilter, senderTypeFilter, mentionTargetFilter, afterFilter, beforeFilter, timelineRangeFilter } = buildSearchFilters(params);
  const finalOrderBy = !tsQuery
    ? sql`sc."createdAt" DESC, sc."id" DESC`
    : params.sort === "recent"
      ? sql`sc."createdAt" DESC, sc."searchRank" DESC, sc."id" DESC`
      : sql`sc."searchRank" DESC, sc."createdAt" DESC, sc."id" DESC`;
  // The joint walk's lanes check visibility by key: the keys once, as two
  // small id sets, never visible_channels (see buildSearchCandidateCtes).
  const walkRowKeys = tsQuery
    && params.sort === "recent"
    && params.recentPlan === "server_timeline_walk"
    && (params.walkWindow?.jointConversationIds?.length ?? 0) > 0
    ? params.walkVisibleRowKeys
    : undefined;
  const candidateCtes = buildSearchCandidateCtes({
    tsQuery,
    sort: params.sort,
    recentPlan: params.recentPlan,
    serverId: params.serverId,
    timelineRangeFilter,
    walkWindow: params.walkWindow,
    ...(params.recentPlan === "walk" && params.channelWalkFrom ? { channelWalkFrom: params.channelWalkFrom } : {}),
    textMatchServerIds: params.textMatchServerIds,
    timelineTextMatchChannelScopeFilter,
    limit: params.limit,
    offset: params.offset,
    channelFilter,
    channelScopeFilter,
    senderFilter,
    senderTypeFilter,
    mentionTargetFilter,
    afterFilter,
    beforeFilter,
    ...(!tsQuery && params.channelId && params.channelScopeIds
      ? { channelScopeIds: params.channelScopeIds, channelScopePlan: params.channelScopePlan ?? "heads" }
      : {}),
    ...(walkRowKeys
      ? { laneVisibleChannelsSql: (laneConversationId: string | undefined) => buildVisibleConversationRowCheckByKeySql(walkRowKeys, laneConversationId) }
      : {}),
  });
  return sql`
        -- Keep the full-text/access pass narrow; enrich parent and sender fields
        -- only after LIMIT so profile joins do not run across every candidate hit.
        WITH ${walkRowKeys
          ? buildVisibleConversationRowKeyCtes(walkRowKeys)
          : sql`visible_channels AS (
          ${visibleChannelsSql}
        )`},
        ${candidateCtes}
        SELECT
          m.id AS "id",
          m.seq AS "seq",
          m.channel_id AS "channelId",
          CASE
            WHEN c.type = 'thread' THEN c.id::text
            ELSE m.thread_id
          END AS "threadId",
          c.parent_message_id AS "parentMessageId",
          pm.content AS "parentMessageContent",
          pm.created_at AS "parentMessageCreatedAt",
          COALESCE(pc.id, c.id) AS "parentChannelId",
          COALESCE(pc.name, c.name) AS "parentChannelName",
          COALESCE(pc.type, c.type) AS "parentChannelType",
          COALESCE(pc.archived_at, c.archived_at) AS "parentChannelArchivedAt",
          m.sender_id AS "senderId",
          m.sender_type AS "senderType",
          COALESCE(emaf.display_name, NULLIF(a.display_name, ''), a.name, NULLIF(u.display_name, ''), u.name, 'Unknown') AS "senderName",
          CASE
            WHEN epa.state = 'active'
             AND epa.public_url = emaf.avatar_url
             AND epa.source_digest = emaf.avatar_digest
            THEN epa.public_url
            ELSE NULL
          END AS "senderAvatarUrl",
          emaf.identity_kind AS "externalIdentityKind",
          CASE WHEN emaf.message_id IS NOT NULL THEN jsonb_build_object(
            'schema', 'external-message-provenance.v1',
            'provider', emaf.provider,
            'workspace_id', emaf.workspace_id,
            'conversation_id', emaf.external_conversation_id,
            'message_id', emaf.external_message_id,
            'actor_id', emaf.external_actor_id,
            'actor_kind', emaf.actor_kind,
            'projection_id', emaf.projection_id
          ) ELSE NULL END AS "externalMessage",
          c.name AS "channelName",
          c.type AS "channelType",
          c.archived_at AS "channelArchivedAt",
          -- RFC 077: sent by an assistant for its owner (the label the message list shows too).
          CASE WHEN da.id IS NOT NULL THEN jsonb_build_object(
            'id', da.id,
            'name', da.name,
            'displayName', COALESCE(NULLIF(da.display_name, ''), da.name),
            'avatarUrl', da.avatar_url,
            'deleted', da.deleted_at IS NOT NULL
          ) ELSE NULL END AS "delegatedBy",
          -- RFC 077: its owner retracted it (content is the placeholder).
          (m.delegated_by_agent_id IS NOT NULL AND m.deleted_at IS NOT NULL) AS "retracted",
          -- Raft voice calls: posted in the agent's name by its voice call.
          (m.voice_call_id IS NOT NULL) AS "postedByVoiceCall",
          m.content AS "content",
          m.created_at AS "createdAt"${(tsQuery && params.sort === "recent" && params.recentPlan === "server_timeline_walk")
            || (!tsQuery && params.channelId && params.channelScopeIds && params.channelScopePlan === "timeline_walk")
            ? sql`,
          sc."walkCreatedAt" AS "walkCreatedAt"`
            : tsQuery && params.sort === "recent" && (params.recentPlan === "text_matches_first" || params.recentPlan === "walk") && params.continuationWalkKeys
              // The timeline row's created_at is the message's (the trigger
              // keeps it so): the same key the timeline walk compares.
              ? sql`,
          ${walkCreatedAtTextSql(sql`m.created_at`)} AS "walkCreatedAt"`
              : sql``}
        FROM search_candidates sc
        JOIN messages m
          ON m.id = sc.id
        JOIN channels c ON c.id = m.channel_id
        LEFT JOIN messages pm
          ON c.type = 'thread'
         AND pm.id = c.parent_message_id
        -- Task conversation (task v2): its parent channel is on the row.
        LEFT JOIN channels pc
          ON pc.id = COALESCE(pm.channel_id, CASE WHEN c.type = 'task' THEN c.parent_channel_id END)
        LEFT JOIN agents a
          ON m.sender_type = 'agent'
         AND a.id = NULLIF(m.sender_id, 'system')::uuid
        LEFT JOIN users u
          ON m.sender_type = 'user'
         AND u.id = NULLIF(m.sender_id, 'system')::uuid
        LEFT JOIN external_message_author_facts emaf
          ON m.sender_type = 'external_projection'
         AND emaf.message_id = m.id
        LEFT JOIN external_projection_avatar_artifacts epa
          ON epa.id = emaf.avatar_artifact_id
        LEFT JOIN agents da
          ON da.id = m.delegated_by_agent_id
        ORDER BY ${finalOrderBy}
      `;
}

/**
 * @internal A channel filter's scope (messageSearchChannelScopeIdsSql) with
 * each channel's kind (root, thread, task), for the text-free channel page
 * (MessageSearchStatementParams.channelScopeIds) and its trace (how many
 * threads and task conversations the filter spans). No visibility: the page
 * checks it on every row it takes.
 */
export function buildMessageSearchChannelScopeSql(params: { serverId: string; channelId: string; channelPairId?: string }): SQL {
  // The same arms as messageSearchChannelScopeIdsSql, each with its kind, so
  // the lookup reads only the parent indexes (index-only) and never a
  // channel's row: on the prod replica a primary-key read per scope channel
  // cost 5.7 s cold for 4,556 of them.
  const parents = params.channelPairId
    ? sql`IN (${params.channelId}::uuid, ${params.channelPairId}::uuid)`
    : sql`= ${params.channelId}::uuid`;
  // The filtered channel's own row (one primary-key read) also says where its
  // messages are visible from: its server and its root (the channel walk's
  // eligibility, see searchMessages).
  return sql`
    SELECT scope_root.id::text AS "id", 'root' AS "type", scope_root.server_id::text AS "serverId",
      COALESCE(scope_root.parent_channel_id, scope_root.id)::text AS "rootId"
    FROM channels scope_root
    WHERE scope_root.id ${params.channelPairId ? parents : sql`= ${params.channelId}::uuid`}
    UNION ALL
    SELECT scoped_thread.id::text, 'thread', NULL, NULL
    FROM channels scoped_thread
    WHERE scoped_thread.parent_channel_id ${parents}
      AND scoped_thread.type = 'thread'
      AND scoped_thread.deleted_at IS NULL
    UNION ALL
    SELECT scoped_task.id::text, 'task', NULL, NULL
    FROM channels scoped_task
    WHERE scoped_task.parent_channel_id ${parents}
      AND scoped_task.type = 'task'
      AND scoped_task.deleted_at IS NULL
    ${params.channelPairId ? sql`UNION ALL
    SELECT projection.local_channel_id::text, 'thread', NULL, NULL
    FROM joint_channel_servers projection
    JOIN joint_channels joint_thread ON joint_thread.id = projection.joint_channel_id
    JOIN channels canonical_thread ON canonical_thread.id = joint_thread.canonical_channel_id
    WHERE canonical_thread.parent_channel_id ${parents}
      AND canonical_thread.type = 'thread'
      AND canonical_thread.deleted_at IS NULL
      AND projection.server_id = ${params.serverId}
      AND projection.status = 'active'` : sql``}
  `;
}

/** The channel filter's size on the search's spans and events: counts only, never an id. */
function channelScopeTraceAttrs(scope: MessageSearchChannelScope): TraceAttributes {
  return {
    search_channel_scope_threads: scope.threads,
    search_channel_scope_tasks: scope.tasks,
    search_channel_scope_size: scope.threads + scope.tasks,
    search_channel_scope_size_bucket: messageSearchChannelScopeSizeBucket(scope),
  };
}

/**
 * The channel filter's scope as an anonymous size bucket (trace
 * search_channel_scope_size_bucket): its channel count (the channel + threads
 * + task conversations), not its message volume, which no cheap source holds.
 */
export function messageSearchChannelScopeSizeBucket(scope: MessageSearchChannelScope): "1" | "2-10" | "11-100" | "101-1000" | ">1000" {
  const channels = channelScopeSize(scope);
  if (channels <= 1) return "1";
  if (channels <= 10) return "2-10";
  if (channels <= 100) return "11-100";
  if (channels <= 1000) return "101-1000";
  return ">1000";
}

/** What buildMessageSearchChannelScopeSql found, for the trace. */
export interface MessageSearchChannelScope {
  ids: string[];
  threads: number;
  tasks: number;
  /** The filtered channel's server and root (COALESCE(parent_channel_id, id)); absent when it has no row. */
  root?: { id: string; serverId: string; rootId: string };
}

type MessageSearchChannelScopeRow = { id: string; type: string; serverId?: string | null; rootId?: string | null };

export function summarizeMessageSearchChannelScope(rows: ReadonlyArray<MessageSearchChannelScopeRow>, channelId?: string): MessageSearchChannelScope {
  // An id can come from two arms (an online move's projection is also a
  // thread of the root): counted once, as the scope filter's IN does.
  const typeById = new Map<string, string>();
  for (const row of rows) if (!typeById.has(row.id) || typeById.get(row.id) === "root") typeById.set(row.id, row.type);
  const types = [...typeById.values()];
  const rootRow = rows.find((row) => row.type === "root" && row.id === channelId && row.serverId && row.rootId);
  return {
    ids: [...typeById.keys()],
    threads: types.filter((type) => type === "thread").length,
    tasks: types.filter((type) => type === "task").length,
    ...(rootRow ? { root: { id: rootRow.id, serverId: rootRow.serverId!, rootId: rootRow.rootId! } } : {}),
  };
}

/**
 * @internal The last row a server timeline walk may read: the budget's row,
 * counted newest first from the cursor within the after/before range, and the
 * row after it. Unless both exist, no more than the budget remain and the walk
 * reads them all. Reads only idx_message_server_timeline_server_created
 * (server_id, created_at, message_id), never messages.
 */
export function buildMessageSearchWalkFrontierSql(params: {
  serverId: string;
  after?: Date;
  before?: Date;
  from?: MessageSearchWalkPosition;
  budget: number;
}): SQL {
  return sql`
    SELECT
      ${walkCreatedAtTextSql(sql`t.created_at`)} AS "createdAt",
      t.message_id AS "messageId"
    FROM message_server_timeline t
    WHERE t.server_id = ${params.serverId}
      ${params.after ? sql`AND t.created_at >= ${params.after}` : sql``}
      ${params.before ? sql`AND t.created_at <= ${params.before}` : sql``}
      ${walkWindowFilterSql({ from: params.from })}
    ORDER BY t.created_at DESC, t.message_id DESC
    OFFSET ${params.budget - 1}
    LIMIT 2
  `;
}

/**
 * @internal The joint lane's frontier (search_joint_conversation_walk_v0): as
 * buildMessageSearchWalkFrontierSql, over the rows of the visible joint
 * conversations instead of this server's. One branch per conversation, each
 * reading idx_message_server_timeline_conversation_created in order and
 * stopping at budget + 1 rows, merged newest first (a Merge Append, not a
 * sort of every conversation's rows). Prod: p99 18, max 92 joint
 * conversations a server.
 */
export function buildMessageSearchJointWalkFrontierSql(params: {
  conversationIds: readonly string[];
  after?: Date;
  before?: Date;
  from?: MessageSearchWalkPosition;
  budget: number;
}): SQL {
  if (params.conversationIds.length === 0) throw new Error("The joint walk frontier needs a conversation");
  const branches = params.conversationIds.map((conversationId) => sql`(
      SELECT t.created_at, t.message_id
      FROM message_server_timeline t
      WHERE t.conversation_id = ${conversationId}::uuid
        ${params.after ? sql`AND t.created_at >= ${params.after}` : sql``}
        ${params.before ? sql`AND t.created_at <= ${params.before}` : sql``}
        ${walkWindowFilterSql({ from: params.from })}
      ORDER BY t.created_at DESC, t.message_id DESC
      LIMIT ${params.budget + 1}
    )`);
  return sql`
    SELECT
      ${walkCreatedAtTextSql(sql`lanes.created_at`)} AS "createdAt",
      lanes.message_id AS "messageId"
    FROM (
      ${sql.join(branches, sql`
      UNION ALL
      `)}
    ) lanes
    ORDER BY lanes.created_at DESC, lanes.message_id DESC
    OFFSET ${params.budget - 1}
    LIMIT 2
  `;
}

/** The later (newer) of two walk positions, by (created_at, message_id). */
function laterWalkPosition(a: MessageSearchWalkPosition, b: MessageSearchWalkPosition): MessageSearchWalkPosition {
  // Both are fixed-width UTC text and lower-case uuids (PostgreSQL's uuid
  // order is its bytes', the same as the hex text's), so text order is the
  // walk's order.
  if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? a : b;
  return a.messageId >= b.messageId ? a : b;
}

interface SearchBreadthProbeParams {
  visibleChannelsSql: SQL;
  tsQuery: SQL;
  channelFilter: SQL;
  senderFilter: SQL;
  senderTypeFilter: SQL;
  mentionTargetFilter: SQL;
  afterFilter: SQL;
  beforeFilter: SQL;
}

/**
 * @internal The estimate for the relevance statement's text_matches set: the
 * searched servers' timeline rows matching the term, planned but not executed.
 * It carries no date bound, not even one the caller asked for: the GIN index
 * reads every match of the term in those servers before any date filter, so a
 * date only shrinks the estimate, not the read. With dates in the probe, a
 * common term plus a narrow range was admitted and then ran to the statement
 * timeout (`deploy`, ~437k matches: 0.8 s for 1 day, 12 s for 7, >60 s for 30
 * on the 10-21 replica, when the match still read every server).
 */
export function buildMessageSearchServerTextMatchProbeSql(params: {
  tsQuery: SQL;
  serverIds: readonly string[];
  timelineChannelScopeFilter: SQL;
}): SQL {
  return sql`
    EXPLAIN (FORMAT JSON)
    SELECT t.message_id
    FROM message_server_timeline t
    WHERE t.server_id = ANY(${uuidArray(params.serverIds)})
      AND t.search_vector @@ (${params.tsQuery})
      ${params.timelineChannelScopeFilter}
  `;
}

/**
 * @internal The searched servers' timeline rows matching the term, counted up
 * to cap + 1 (MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT): the exact
 * size of text_matches, before visibility. Only the recent sort's plan choice
 * reads it (what collecting first would read, visible or not); it is never a
 * verdict on the page. A count whose verdict the page carries
 * (relevanceFallback, relaxedSkipped) is
 * buildMessageSearchVisibleTextMatchCountSql.
 */
export function buildMessageSearchServerTextMatchCountSql(params: {
  tsQuery: SQL;
  serverIds: readonly string[];
  timelineChannelScopeFilter: SQL;
  timelineRangeFilter: SQL;
  cap: number;
}): SQL {
  return sql`
    SELECT count(*)::int AS "matches"
    FROM (
      SELECT 1
      FROM message_server_timeline t
      WHERE t.server_id = ANY(${uuidArray(params.serverIds)})
        AND t.search_vector @@ (${params.tsQuery})
        ${params.timelineChannelScopeFilter}
        ${params.timelineRangeFilter}
      LIMIT ${params.cap + 1}
    ) capped
  `;
}

/**
 * @internal The page's visible_matches set (buildSearchCandidateCtes), counted
 * up to cap + 1: the searched servers' timeline rows matching the term, with
 * the same channel scope and dates (the request's, moved up to the plan's
 * history cutoff, see searchAfterWithinHistory), on a channel the viewer can
 * see. The relevance count gate (relevanceFallback) and the any-term cap
 * (relaxedSkipped) read it: their verdict is on the viewer's page, so it must
 * not depend on matches the viewer could not get (#raft-architecture:#74): a
 * private channel they are not in, another Joint Channel's storage channel on
 * a server the text match reads only for their own joint conversations
 * (resolveTextMatchServerIds), or messages behind a Free plan's window.
 * Visibility is the page's own visible_channels set, joined on the timeline's
 * channel_id as visible_matches joins it, so the per-server GIN still drives
 * the match and no message row is read. Ranking reads exactly these rows; the
 * page re-checks each row it takes on the message itself, which can only drop
 * a match (a stale timeline copy), never add one.
 */
export function buildMessageSearchVisibleTextMatchCountSql(params: {
  visibleChannelsSql: SQL;
  tsQuery: SQL;
  serverIds: readonly string[];
  timelineChannelScopeFilter: SQL;
  timelineRangeFilter: SQL;
  cap: number;
}): SQL {
  return sql`
    WITH visible_channels AS (
      ${params.visibleChannelsSql}
    )
    SELECT count(*)::int AS "matches"
    FROM (
      SELECT 1
      FROM message_server_timeline t
      JOIN visible_channels vc
        ON vc.id = t.channel_id
      WHERE t.server_id = ANY(${uuidArray(params.serverIds)})
        AND t.search_vector @@ (${params.tsQuery})
        ${params.timelineChannelScopeFilter}
        ${params.timelineRangeFilter}
      LIMIT ${params.cap + 1}
    ) capped
  `;
}

/** Where an executed text match reads: the searched servers' timeline rows. */
interface SearchTimelineTextMatch {
  serverIds: readonly string[];
  /** The channel scope on t.channel_id (buildSearchFilters' timelineTextMatchChannelScopeFilter). */
  timelineChannelScopeFilter: SQL;
  /** after/before on t.created_at. */
  timelineRangeFilter: SQL;
}

/**
 * The visible messages a search can match, with its filters: the candidate
 * breadth probe's set, and (dates moved behind the plan's cutoff) the older
 * matches a Free search's window hides. `tsQuery` null: a filter-only search.
 *
 * With `timelineTextMatch` the text is matched on the searched servers'
 * timeline rows (idx_message_server_timeline_server_search), as the page's
 * text_matches does, and re-checked on the message itself, written
 * `(... @@ ...) IS TRUE` so it can never read idx_messages_search_vector_gin:
 * a stale timeline row can only drop a match. Without it (the breadth probe,
 * EXPLAIN only, never executed) the match is planned on messages.
 */
function searchableMatchesSql(params: Omit<SearchBreadthProbeParams, "visibleChannelsSql" | "tsQuery"> & {
  tsQuery: SQL | null;
  timelineTextMatch?: SearchTimelineTextMatch;
}): SQL {
  const timeline = params.tsQuery ? params.timelineTextMatch : undefined;
  const from = timeline
    ? sql`
    FROM message_server_timeline t
    JOIN messages m
      ON m.id = t.message_id
    JOIN visible_channels vc
      ON vc.id = m.channel_id
    WHERE t.server_id = ANY(${uuidArray(timeline.serverIds)})
      AND t.search_vector @@ (${params.tsQuery})
      ${timeline.timelineChannelScopeFilter}
      ${timeline.timelineRangeFilter}
      AND m.channel_id = t.channel_id
      AND (`
    : sql`
    FROM visible_channels vc
    JOIN messages m
      ON m.channel_id = vc.id
    WHERE (`;
  const textMatch = !params.tsQuery
    ? sql``
    : timeline
      ? sql`AND (m.search_vector @@ (${params.tsQuery})) IS TRUE`
      : sql`AND m.search_vector @@ (${params.tsQuery})`;
  return sql`${from}
      m.message_type = 'chat'
      OR EXISTS (
        SELECT 1
        FROM agent_migration_receipt_channels receipt_surface
        WHERE receipt_surface.channel_id = m.channel_id
      )
      OR EXISTS (
        SELECT 1
        FROM agent_private_surfaces private_surface
        WHERE private_surface.channel_id = m.channel_id
      )
    )
      ${params.channelFilter}
      ${params.senderFilter}
      ${params.senderTypeFilter}
      ${params.mentionTargetFilter}
      ${params.afterFilter}
      ${params.beforeFilter}
      ${textMatch}
  `;
}

/** @internal Exported so the planner-admission contract can be verified without production data. */
export function buildMessageSearchBreadthProbeSql(params: SearchBreadthProbeParams): SQL {
  return sql`
    EXPLAIN (FORMAT JSON)
    WITH visible_channels AS (
      ${params.visibleChannelsSql}
    )
    SELECT m.id
    ${searchableMatchesSql(params)}
  `;
}

/**
 * @internal The matches a Free search's window hides (task #proj-commercial:#24,
 * F): the page's text match, visibility and filters, with the requested dates,
 * created before the plan's cutoff (the complement of the page's
 * `created_at >= cutoff`, so no message is in both), counted up to cap + 1.
 *
 * `fallbackTsQuery`, for a search whose page never ran (its range is all
 * behind the window): as the page would, any of the words when no message has
 * all of them (Cody). Still one statement under one deadline: the any-word
 * count is a CASE branch, evaluated only when the all-words count is 0.
 *
 * The text match reads the searched servers' timeline (`timelineTextMatch`,
 * required with a tsQuery), like the page, never every server's messages.
 */
export function buildMessageSearchOlderHiddenCountSql(params: Omit<SearchBreadthProbeParams, "tsQuery"> & {
  tsQuery: SQL | null;
  fallbackTsQuery?: SQL | null;
  timelineTextMatch?: SearchTimelineTextMatch;
  historyCutoff: Date;
  cap: number;
}): SQL {
  if ((params.tsQuery || params.fallbackTsQuery) && !params.timelineTextMatch) {
    throw new Error("A text search needs the servers its text match reads");
  }
  const capped = (tsQuery: SQL | null) => sql`(
      SELECT count(*)
      FROM (
        SELECT 1
        ${searchableMatchesSql({ ...params, tsQuery })}
          AND m.created_at < ${params.historyCutoff}
          ${tsQuery ? sql`AND strpos(m.content, 'msg=') = 0` : sql``}
          ${tsQuery ? sql`AND t.created_at < ${params.historyCutoff}` : sql``}
        LIMIT ${params.cap + 1}
      ) capped
    )`;
  if (!params.fallbackTsQuery) {
    return sql`
    WITH visible_channels AS (
      ${params.visibleChannelsSql}
    )
    SELECT ${capped(params.tsQuery)}::int AS "hidden"
  `;
  }
  return sql`
    WITH visible_channels AS (
      ${params.visibleChannelsSql}
    ), all_words AS MATERIALIZED (
      SELECT ${capped(params.tsQuery)} AS "hidden"
    )
    SELECT (
      CASE WHEN all_words."hidden" > 0 THEN all_words."hidden" ELSE ${capped(params.fallbackTsQuery)} END
    )::int AS "hidden"
    FROM all_words
  `;
}

function createBreadthProbeAbort(parentSignal?: AbortSignal, timeoutMs = MESSAGE_SEARCH_BREADTH_PROBE_TIMEOUT_MS): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) {
    onParentAbort();
  } else {
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setClockTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Message search breadth probe timed out"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearClockTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

/**
 * Search stays inside the plan's message history, like every read path: on a
 * free server it finds only the last N days, so no hit points at a message the
 * viewer cannot open. Returns the lower bound to search from, or null when the
 * requested range ends before the history starts and nothing can match.
 */
export function searchAfterWithinHistory(
  after: Date | undefined,
  before: Date | undefined,
  historyCutoff: Date | undefined,
): Date | undefined | null {
  if (!historyCutoff) return after;
  if (before && before < historyCutoff) return null;
  return after && after > historyCutoff ? after : historyCutoff;
}

/**
 * The servers whose timeline rows a text match reads (#raft-architecture:#29):
 * the searched server, plus the server holding the storage channels of the
 * visible joint conversations (all in the joint storage server today; looked
 * up rather than assumed, and only when there are any).
 */
async function resolveTextMatchServerIds(
  deps: SearchServiceDeps,
  serverId: string,
  jointStorageChannelIds: readonly string[],
  signal: AbortSignal | undefined,
): Promise<string[]> {
  if (jointStorageChannelIds.length === 0) return [serverId];
  const storage = await deps.executeSearchSql<{ serverId: string }>(sql`
    SELECT DISTINCT c.server_id::text AS "serverId"
    FROM channels c
    WHERE c.id = ANY(${uuidArray(jointStorageChannelIds)})
      AND c.server_id <> ${serverId}
  `, { signal });
  return [serverId, ...storage.rows.map((row) => row.serverId)];
}

/**
 * How many matches a Free agent search's window hides (MessageSearchPage.olderHidden),
 * on the first page of a search whose dates reach behind the cutoff; else
 * undefined. Fail-open (Tenny): its own deadline, and any failure, give
 * undefined, never a failed search. The span and the event record how long
 * it took and whether it timed out.
 */
async function countOlderHiddenMatches(
  deps: SearchServiceDeps,
  visibleChannelsSql: SQL,
  requestedParams: Parameters<typeof searchMessages>[1],
  /** The servers the text match reads (resolveTextMatchServerIds); called only with text, under the count's deadline. */
  loadTextMatchServerIds: (signal: AbortSignal) => Promise<readonly string[]>,
  tsQuery: SQL | null,
  fallbackTsQuery: SQL | null = null,
): Promise<MessageSearchOlderHidden | undefined> {
  const cutoff = requestedParams.historyCutoff;
  if (!requestedParams.countOlderHidden || !cutoff || requestedParams.offset !== 0 || requestedParams.cursor) return undefined;
  if (requestedParams.after && requestedParams.after >= cutoff) return undefined;
  if (requestedParams.signal?.aborted) return undefined;
  const { channelFilter, senderFilter, senderTypeFilter, mentionTargetFilter, afterFilter, beforeFilter, timelineTextMatchChannelScopeFilter, timelineRangeFilter } = buildSearchFilters(requestedParams);
  const abort = createBreadthProbeAbort(requestedParams.signal, MESSAGE_SEARCH_OLDER_HIDDEN_TIMEOUT_MS);
  const startedAt = performance.now();
  try {
    const hidden = await traceQuerySpan({
      queryName: "messages.search.older_hidden_count",
      phase: "older_hidden_count",
      dbSystem: "postgresql",
      attrs: {
        search_text_present: Boolean(tsQuery),
        older_hidden_cap: MESSAGE_SEARCH_OLDER_HIDDEN_CAP,
        older_hidden_timeout_ms: MESSAGE_SEARCH_OLDER_HIDDEN_TIMEOUT_MS,
      },
      successAttrs: (count) => ({ older_hidden_rows: count, duration_ms: Math.round(performance.now() - startedAt) }),
    }, async () => {
      const timelineTextMatch = tsQuery || fallbackTsQuery
        ? {
          serverIds: await loadTextMatchServerIds(abort.signal),
          timelineChannelScopeFilter: timelineTextMatchChannelScopeFilter,
          timelineRangeFilter,
        }
        : undefined;
      const counted = await deps.executeSearchSql<{ hidden: number | string }>(buildMessageSearchOlderHiddenCountSql({
        visibleChannelsSql,
        tsQuery,
        fallbackTsQuery,
        timelineTextMatch,
        channelFilter,
        senderFilter,
        senderTypeFilter,
        mentionTargetFilter,
        afterFilter,
        beforeFilter,
        historyCutoff: cutoff,
        cap: MESSAGE_SEARCH_OLDER_HIDDEN_CAP,
      }), { signal: abort.signal });
      return Number(counted.rows[0]?.hidden ?? 0);
    });
    return { count: Math.min(hidden, MESSAGE_SEARCH_OLDER_HIDDEN_CAP), capped: hidden > MESSAGE_SEARCH_OLDER_HIDDEN_CAP };
  } catch (error) {
    addTraceEvent("message_search.older_hidden.skipped", {
      reason: abort.didTimeout() ? "timeout" : requestedParams.signal?.aborted ? "client_aborted" : "query_failed",
      older_hidden_timed_out: abort.didTimeout(),
      duration_ms: Math.round(performance.now() - startedAt),
      ...messageSearchErrorTraceAttrs(error),
    });
    return undefined;
  } finally {
    abort.cleanup();
  }
}

async function searchMessages(
  visibleChannelsSql: SQL,
  requestedParams: {
    quoteViewer?: ResolveInlineQuotesViewer;
    serverId: string;
    channelId?: string;
    /** See MessageSearchStatementParams.channelPairId. */
    channelPairId?: string;
    senderId?: string;
    senderType?: MessageSearchSenderType;
    mentionTarget?: MessageSearchMentionTarget;
    after?: Date;
    before?: Date;
    /** The plan's history cutoff (planService.getHistoryCutoff); undefined on unlimited plans. */
    historyCutoff: Date | undefined;
    sort: MessageSearchSort;
    limit: number;
    offset: number;
    /** Continue a timeline walk: a recent-sort text search's, or a text-free channel search's. */
    cursor?: MessageSearchWalkCursor;
    /** See MessageSearchServiceParams.textFreeChannelWalk. */
    textFreeChannelWalk?: boolean;
    signal?: AbortSignal;
    /** Storage channels of the visible joint conversations (their messages live in the joint storage server). */
    jointStorageChannelIds?: readonly string[];
    /** See MessageSearchStatementParams.walkVisibleRowKeys. */
    walkVisibleRowKeys?: VisibleConversationRowKeys;
    /**
     * Count the matches the plan's window hides (olderHidden). Agent search
     * only: a person's search stays as it is (cindyz, task #24, 2026-11-12).
     */
    countOlderHidden?: boolean;
    /** Human search only: clean Quote Reply `> msg=<id>` refs in snippets/parent previews; agent search stays verbatim. */
    humanPreview?: boolean;
    /** Agent search only: an author that is not a Raft account reads as agents read one (MessageSearchResult.externalSender). */
    agentVisibleSenders?: boolean;
  },
  query: string,
  /**
   * The same visible set, shaped for the recent walk: that plan checks
   * visibility once per message it passes (newest first), so the set must be
   * a per-channel primary-key lookup the planner can memoize, not a UNION the
   * planner re-runs per row. Defaults to visibleChannelsSql.
   */
  walkVisibleChannelsSql: SQL = visibleChannelsSql,
): Promise<MessageSearchPage> {
  const walkFrom = requestedParams.cursor ? decodeMessageSearchWalkCursor(requestedParams.cursor) ?? undefined : undefined;
  if (requestedParams.cursor && !walkFrom) throw new MessageSearchCursorError();
  const queryTokens = tokenizeSearchText(query);
  const searchText = queryTokens.join(" ");
  const hasSearchText = Boolean(searchText);
  if (!hasSearchText && !hasMeaningfulSearchFilter(requestedParams)) {
    return { results: [], hasMore: false };
  }
  const strictTsQuery = hasSearchText ? sql`plainto_tsquery('simple', ${searchText})` : null;
  const fallbackTsQuery = hasSearchText && queryTokens.length > 1 ? buildAnyTokenTsQuery(queryTokens) : null;
  const searchStartedAt = Date.now();
  const baseDeps = resolveSearchServiceDeps();
  // search_text_match_count_gate_v0: on enforces the relevance count gate and
  // the shorter deadline for every search on the server (not only relevance);
  // off (or a failed read) only records the count, under the 28 s deadline.
  const textMatchCountGateEnforced = await baseDeps.isTextMatchCountGateEnabled(requestedParams.serverId).catch(() => false);
  const textMatchCountGateMode = textMatchCountGateEnforced ? "enforced" : "record_only";
  const searchDeadlineMs = textMatchCountGateEnforced ? SEARCH_DEADLINE_GATED_MS : SEARCH_DEADLINE_MS;
  const searchDeadlineAt = searchStartedAt + searchDeadlineMs;
  const deps = withSearchDeadline(baseDeps, searchDeadlineAt);
  const after = searchAfterWithinHistory(requestedParams.after, requestedParams.before, requestedParams.historyCutoff);
  // The servers the text match reads. Joint conversations' messages live in
  // their storage channels' server.
  const loadTextMatchServerIds = (signal: AbortSignal | undefined) =>
    resolveTextMatchServerIds(deps, requestedParams.serverId, requestedParams.jointStorageChannelIds ?? [], signal);
  if (after === null) {
    // The whole range is behind the window: the page is empty, and the count
    // says whether that is "nothing matches" or "hidden".
    const olderHidden = await countOlderHiddenMatches(deps, visibleChannelsSql, requestedParams, loadTextMatchServerIds, strictTsQuery, fallbackTsQuery);
    return { results: [], hasMore: false, ...(olderHidden ? { olderHidden } : {}) };
  }
  // Relevance over its text-match cap is answered as the recent sort
  // (relevanceFallback); a cursor only ever continues such a page.
  // (A text-free cursor continues the channel walk, which ranks nothing.)
  let relevanceFallback = hasSearchText && requestedParams.sort === "relevance" && Boolean(walkFrom);
  let relevanceFallbackReason: RelevanceFallbackReason | undefined = relevanceFallback ? "cursor" : undefined;
  let membershipParams = { ...requestedParams, after, ...(relevanceFallback ? { sort: "recent" as const } : {}) };
  const { channelFilter, timelineTextMatchChannelScopeFilter, timelineRangeFilter, senderFilter, senderTypeFilter, mentionTargetFilter } = buildSearchFilters(membershipParams);
  // The plan's history cutoff never enters a breadth probe: a Free server is
  // refused or admitted exactly as an unlimited one, and only the result
  // statements are cut. The candidate probe keeps the dates the caller asked
  // for; the text-match probe takes no dates at all (see
  // buildMessageSearchServerTextMatchProbeSql).
  const { afterFilter: probeAfterFilter, beforeFilter: probeBeforeFilter } = buildSearchFilters(requestedParams);

  const queryStart = performance.now();
  const textMatchServerIds = hasSearchText ? await loadTextMatchServerIds(membershipParams.signal) : undefined;
  let rows: { rows: SearchRow[] };
  let fallbackUsed = false;
  // The any-term fallback was over MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP (or
  // its count ran out of MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS)
  // and not run; null when it was not skipped.
  let relaxedSkipped: RelaxedTextMatchVerdict | null = null;
  // Planner estimate of the searched servers' text matches (not executed),
  // classified against the cap relevance ranks.
  const probeTextMatchBreadth = async (tsQuery: SQL, signal: AbortSignal): Promise<"within_limit" | "over_limit"> =>
    (await probeTextMatchEstimate(tsQuery, signal)).relevanceVerdict;
  const probeTextMatchEstimate = async (
    tsQuery: SQL,
    signal: AbortSignal,
  ): Promise<{ relevanceVerdict: "within_limit" | "over_limit"; estimatedTextMatchRows: number }> => {
    const serverIds = textMatchServerIds ?? [membershipParams.serverId];
    const serverMatch = await traceQuerySpan({
      queryName: "messages.search.text_match_breadth",
      phase: "text_match_breadth_probe",
      dbSystem: "postgresql",
      attrs: {
        search_text_present: true,
        query_plan_shape: "fts_explain_estimate",
        search_text_match_source: MESSAGE_SEARCH_TEXT_MATCH_SOURCE,
        search_text_match_server_count: serverIds.length,
        estimated_text_match_limit: MESSAGE_SEARCH_SERVER_GIN_ESTIMATED_TEXT_MATCH_LIMIT,
        probe_timeout_ms: MESSAGE_SEARCH_BREADTH_PROBE_TIMEOUT_MS,
      },
      successAttrs: (rows) => ({ estimated_text_match_rows: rows }),
    }, async () => {
      const explain = await deps.executeSearchSql<SearchBreadthProbeRow>(buildMessageSearchServerTextMatchProbeSql({
        tsQuery,
        serverIds,
        timelineChannelScopeFilter: timelineTextMatchChannelScopeFilter,
      }), { signal });
      if (explain.rows.length !== 1) throw new MessageSearchUnavailableError();
      return readMessageSearchEstimatedCandidateRows(explain.rows[0]?.["QUERY PLAN"]);
    });
    return {
      relevanceVerdict: serverMatch > MESSAGE_SEARCH_SERVER_GIN_ESTIMATED_TEXT_MATCH_LIMIT ? "over_limit" : "within_limit",
      estimatedTextMatchRows: serverMatch,
    };
  };
  const probeSearchBreadth = async (tsQuery: SQL): Promise<"within_limit" | "over_limit"> => {
    const abort = createBreadthProbeAbort(membershipParams.signal);
    try {
      const result = await traceQuerySpan({
        queryName: "messages.search.breadth",
        phase: "candidate_breadth_probe",
        dbSystem: "postgresql",
        attrs: {
          ...messageSearchParamTraceAttrs({
            queryTokenCount: queryTokens.length,
            query,
            channelId: membershipParams.channelId,
            senderId: membershipParams.senderId,
            after: requestedParams.after,
            before: requestedParams.before,
            sort: membershipParams.sort,
            limit: membershipParams.limit,
            offset: membershipParams.offset,
          }),
          search_text_present: true,
          query_plan_shape: "fts_explain_estimate",
          estimated_candidate_limit: MESSAGE_SEARCH_RELEVANCE_ESTIMATED_CANDIDATE_LIMIT,
          probe_timeout_ms: MESSAGE_SEARCH_BREADTH_PROBE_TIMEOUT_MS,
        },
        successAttrs: (probeResult) => ({
          estimated_candidate_rows: readMessageSearchEstimatedCandidateRows(probeResult.rows[0]?.["QUERY PLAN"]),
        }),
      }, () => deps.executeSearchSql<SearchBreadthProbeRow>(buildMessageSearchBreadthProbeSql({
        visibleChannelsSql,
        tsQuery,
        channelFilter,
        senderFilter,
        senderTypeFilter,
        mentionTargetFilter,
        afterFilter: probeAfterFilter,
        beforeFilter: probeBeforeFilter,
      }), { signal: abort.signal }));
      if (result.rows.length !== 1) throw new MessageSearchUnavailableError();
      if (classifyMessageSearchBreadth(readMessageSearchEstimatedCandidateRows(result.rows[0]?.["QUERY PLAN"])) === "over_limit") {
        return "over_limit";
      }
      // The relevance statement reads the searched servers' text matches before
      // visibility (see buildSearchCandidateCtes), so bound that set too.
      return await probeTextMatchBreadth(tsQuery, abort.signal);
    } catch (error) {
      if (abort.didTimeout() && !membershipParams.signal?.aborted && isSearchQueryAbortedError(error)) {
        throw new MessageSearchTimeoutError();
      }
      if (isPostgresStatementTimeout(error)) throw new MessageSearchTimeoutError();
      if (isMessageSearchPublicError(error) || isSearchQueryAbortedError(error)) throw error;
      throw new MessageSearchUnavailableError({ cause: error });
    } finally {
      abort.cleanup();
    }
  };
  // Recent sort never rejects. Without a channel filter a term within
  // MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT takes text matches
  // first and a denser one walks the server timeline under the row budget;
  // with one the relevance cap decides, as the channel walk has no budget.
  // With search_text_match_count_gate_v0 on, a channel's collect first runs
  // under its own deadline and the channel walk answers if that runs out
  // (runPage, MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS); after a relevance
  // count timeout only a channel of this server collects first, and a joint
  // conversation's or an online move's channel walks at once.
  // A failed probe walks. A cursor continues a timeline walk (gate on, a
  // channel-scoped one the channel walk).
  // The estimate cannot see a term concentrated in one server (it multiplies
  // the server's share by the term's corpus frequency): prod 11-20 replica, a
  // ~90k-row server, five of its common words all estimated 462 against
  // 2.9k..20k+ actual matches, and collecting 12k of them took 26.5 s. So a
  // within-limit estimate is only admitted after counting the matches it
  // would collect, up to the limit + 1 (timeline only, stops at the cap:
  // 7-19 ms warm, ~225 ms cold at the cap, 5-26 ms cold for a few hundred);
  // over it walks. A failed count walks, like a failed estimate.
  let recentPlanEstimatedTextMatchRows: number | undefined;
  let recentPlanCountedTextMatchRows: number | undefined;
  let recentPlanTextMatchCountVerdict: TextMatchCountVerdict | undefined;
  // The enforced relevance count already found the term over the recent
  // collect-first limit (or could not count it in time): the recent plan that
  // answers it walks without counting again. Only the strict search sets it,
  // and a fallen-back search runs no other text match.
  let relevanceCountSkipsRecentCount = false;
  // A channel's collect first under its own deadline (runPage): which path
  // answered or failed it (trace search_channel_collect_path).
  let channelCollectPath: ChannelCollectPath | undefined;
  // The collect's own deadline as applied, ms from when it was sent (trace
  // search_channel_collect_deadline_ms, on the collect and the walk after it).
  let channelCollectDeadlineMs: number | undefined;
  // Gate on, a channel-scoped page answered after a relevance count timeout,
  // or continuing one: it continues by a walk cursor (see nextWalkCursor).
  let channelPageContinuesByCursor = false;
  // The channel filter names a channel of this server: not a joint
  // conversation's storage channel, not an online move (whose canonical
  // channel is in its storage server). Only such a channel still collects
  // first after a relevance count timeout, under its own deadline (runPage);
  // the others walk at once rather than collect uncounted. From the request
  // alone, no lookup.
  const channelOnSearchedServerTimeline = Boolean(membershipParams.channelId)
    && !membershipParams.channelPairId
    && !(requestedParams.jointStorageChannelIds ?? []).includes(membershipParams.channelId ?? "");
  const countRecentCollectFirstMatches = async (tsQuery: SQL, serverIds: readonly string[], signal: AbortSignal): Promise<number> =>
    traceQuerySpan({
      queryName: "messages.search.recent_text_match_count",
      phase: "recent_collect_first_cap",
      dbSystem: "postgresql",
      attrs: {
        search_text_present: true,
        search_text_match_source: MESSAGE_SEARCH_TEXT_MATCH_SOURCE,
        search_text_match_server_count: serverIds.length,
        recent_collect_first_text_match_limit: MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT,
        probe_timeout_ms: MESSAGE_SEARCH_BREADTH_PROBE_TIMEOUT_MS,
      },
      successAttrs: (count) => ({ counted_text_match_rows: count }),
    }, async () => {
      const counted = await deps.executeSearchSql<{ matches: number | string }>(buildMessageSearchServerTextMatchCountSql({
        tsQuery,
        serverIds,
        timelineChannelScopeFilter: timelineTextMatchChannelScopeFilter,
        timelineRangeFilter,
        cap: MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT,
      }), { signal });
      return Number(counted.rows[0]?.matches ?? 0);
    });
  const chooseRecentPlan = async (tsQuery: SQL): Promise<MessageSearchRecentPlan> => {
    // A cursor continues a timeline walk; gate on, a channel-scoped cursor
    // (only ever returned by a page answered after a count timeout, runPage)
    // continues the channel's own walk.
    if (walkFrom) return textMatchCountGateEnforced && membershipParams.channelId ? "walk" : "server_timeline_walk";
    const timelineWalkAvailable = !membershipParams.channelId;
    const abort = createBreadthProbeAbort(membershipParams.signal);
    try {
      let estimate: Awaited<ReturnType<typeof probeTextMatchEstimate>>;
      try {
        estimate = await probeTextMatchEstimate(tsQuery, abort.signal);
      } catch (error) {
        if (membershipParams.signal?.aborted) throw error;
        return timelineWalkAvailable ? "server_timeline_walk" : "walk";
      }
      recentPlanEstimatedTextMatchRows = estimate.estimatedTextMatchRows;
      if (!timelineWalkAvailable) {
        if (estimate.relevanceVerdict !== "within_limit") return "walk";
        // After a relevance count timeout (enforced only) collecting first
        // reads the term's matches uncounted (the 2026-12-14 shape): a channel
        // of this server still collects first, but under its own deadline
        // (runPage); any other channel walks.
        if (relevanceFallbackReason === "count_timeout" && !channelOnSearchedServerTimeline) return "walk";
        return "text_matches_first";
      }
      if (chooseMessageSearchRecentPlan(estimate.estimatedTextMatchRows) === "walk" || !textMatchServerIds) {
        return "server_timeline_walk";
      }
      if (relevanceCountSkipsRecentCount) return "server_timeline_walk";
      try {
        recentPlanCountedTextMatchRows = await countRecentCollectFirstMatches(tsQuery, textMatchServerIds, abort.signal);
      } catch (error) {
        if (membershipParams.signal?.aborted) throw error;
        recentPlanTextMatchCountVerdict = abort.didTimeout() ? "count_timeout" : "count_failed";
        return "server_timeline_walk";
      }
      const overLimit = recentPlanCountedTextMatchRows > MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT;
      recentPlanTextMatchCountVerdict = overLimit ? "over_cap" : "within_cap";
      return overLimit ? "server_timeline_walk" : "text_matches_first";
    } finally {
      abort.cleanup();
    }
  };
  // Relevance, all terms: the visible matches it would rank
  // (buildMessageSearchVisibleTextMatchCountSql), counted up to
  // MESSAGE_SEARCH_RELEVANCE_TEXT_MATCH_COUNT_CAP + 1 under the count's own
  // deadline (MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS, never past
  // the search's), as relaxedOverCap counts the any-term fallback. A count
  // cancelled by its own deadline is "count_timeout"; that includes a replica
  // recovery conflict executeSearchSql reports as a statement timeout, as for
  // relaxedOverCap. Enforced, a count that fails otherwise fails the search as
  // before; record-only, it is recorded ("count_failed") and the search ranks
  // as it would have. Record-only it still costs one capped count per ranked
  // all-terms search (typically 10-200 ms, at most the 2 s count deadline).
  const countRelevanceTextMatches = async (tsQuery: SQL): Promise<{ verdict: TextMatchCountVerdict; rows?: number }> => {
    const serverIds = textMatchServerIds ?? [membershipParams.serverId];
    const cap = deps.relevanceTextMatchCountCap;
    const countDeadlineAt = Math.min(searchDeadlineAt, Date.now() + deps.relaxedTextMatchCountDeadlineMs);
    const countDeadlineBinding = countDeadlineAt < searchDeadlineAt;
    try {
      const rows = await traceQuerySpan({
        queryName: "messages.search.relevance_text_match_count",
        phase: "relevance_text_match_cap",
        dbSystem: "postgresql",
        attrs: {
          search_text_present: true,
          query_match_mode: "strict_all_terms",
          search_text_match_source: MESSAGE_SEARCH_TEXT_MATCH_SOURCE,
          search_text_match_server_count: serverIds.length,
          relevance_text_match_count_cap: cap,
          relevance_text_match_count_deadline_ms: Math.max(0, countDeadlineAt - Date.now()),
          relevance_text_match_count_gate: textMatchCountGateMode,
        },
        successAttrs: (count) => ({ relevance_text_match_counted_rows: count }),
      }, async () => {
        const counted = await deps.executeSearchSql<{ matches: number | string }>(buildMessageSearchVisibleTextMatchCountSql({
          visibleChannelsSql,
          tsQuery,
          serverIds,
          timelineChannelScopeFilter: timelineTextMatchChannelScopeFilter,
          timelineRangeFilter,
          cap,
        }), { signal: membershipParams.signal, deadlineAt: countDeadlineAt });
        return Number(counted.rows[0]?.matches ?? 0);
      });
      return { verdict: rows > cap ? "over_cap" : "within_cap", rows };
    } catch (error) {
      if (membershipParams.signal?.aborted) throw error;
      // Only the count's own deadline means "too broad": when the search's
      // deadline is the nearer one, the search itself is out of time.
      if (countDeadlineBinding && isPostgresStatementTimeout(error)) return { verdict: "count_timeout" };
      if (!textMatchCountGateEnforced) return { verdict: "count_failed" };
      throw error;
    }
  };
  // Whether a count verdict sends relevance to newest first (enforced) or
  // would have (record-only). A continuation page (offset > 0) falls back only
  // over the cap: a count timeout there is nondeterministic, and switching to
  // newest first mid-way would mix two sort orders across the pages of one
  // search, so it is recorded and the page ranks as before.
  const relevanceCountWouldFallback = (verdict: TextMatchCountVerdict | undefined): boolean =>
    verdict === "over_cap" || (verdict === "count_timeout" && membershipParams.offset === 0);
  // The last relevance count run (strict path only), for the finished event.
  let lastRelevanceTextMatchCount: { verdict: TextMatchCountVerdict; rows?: number } | undefined;
  // Set only when an enforced first-page count timed out and the ranking ran
  // under its own deadline (rankAfterCountTimeout).
  let relevanceCountTimeoutOutcome: RelevanceCountTimeoutOutcome | undefined;
  // The last row one walk lane may read (null: no more than the budget remain).
  const loadWalkFrontier = async (lane: "server" | "joint_conversations", statement: SQL): Promise<MessageSearchWalkPosition | null> => {
    const frontier = await traceQuerySpan({
      queryName: lane === "server" ? "messages.search.walk_frontier" : "messages.search.joint_walk_frontier",
      phase: "walk_budget_frontier",
      dbSystem: "postgresql",
      attrs: {
        search_walk_budget_rows: deps.walkTimelineRowBudget,
        search_walk_cursor_present: Boolean(walkFrom),
        search_walk_lane: lane,
      },
      successAttrs: (result) => ({ row_count: result.rows.length }),
    }, () => deps.executeSearchSql<{ createdAt: string; messageId: string }>(statement, { signal: membershipParams.signal }));
    const row = frontier.rows[0];
    return row && frontier.rows.length > 1 ? { createdAt: row.createdAt, messageId: row.messageId } : null;
  };
  // The joint lane of the walk: the visible joint conversations' storage
  // roots, when search_joint_conversation_walk_v0 is on for this server (a
  // failed read is off). Looked up once, on the first walk.
  let walkJointConversationIds: Promise<readonly string[]> | undefined;
  const loadWalkJointConversationIds = (): Promise<readonly string[]> => {
    const storageRootIds = requestedParams.jointStorageChannelIds ?? [];
    walkJointConversationIds ??= storageRootIds.length === 0
      ? Promise.resolve([])
      : deps.isJointConversationWalkEnabled(requestedParams.serverId)
        .catch(() => false)
        .then((enabled) => enabled ? storageRootIds : []);
    return walkJointConversationIds;
  };
  // The walk's window: each lane's budget row, and the later of the two as
  // the lower bound for both (MessageSearchWalkWindow).
  const loadWalkWindow = async (): Promise<MessageSearchWalkWindow> => {
    const jointConversationIds = await loadWalkJointConversationIds();
    const range = { after: membershipParams.after, before: membershipParams.before, from: walkFrom, budget: deps.walkTimelineRowBudget };
    const [serverThrough, jointThrough] = await Promise.all([
      loadWalkFrontier("server", buildMessageSearchWalkFrontierSql({ serverId: membershipParams.serverId, ...range })),
      jointConversationIds.length > 0
        ? loadWalkFrontier("joint_conversations", buildMessageSearchJointWalkFrontierSql({ conversationIds: jointConversationIds, ...range }))
        : null,
    ]);
    const through = serverThrough && jointThrough
      ? laterWalkPosition(serverThrough, jointThrough)
      : serverThrough ?? jointThrough;
    return {
      ...(walkFrom ? { from: walkFrom } : {}),
      ...(through ? { through } : {}),
      budget: deps.walkTimelineRowBudget,
      ...(jointConversationIds.length > 0 ? { jointConversationIds } : {}),
    };
  };
  // The window of the last timeline walk run (undefined: another plan ran).
  let lastWalkWindow: MessageSearchWalkWindow | undefined;
  // Text-free with a channel filter: the filter's scope, looked up once
  // (buildMessageSearchChannelScopeSql) before the page, so the trace has
  // its size even when the page fails.
  let channelScope: MessageSearchChannelScope | undefined;
  // How the text-free channel page was answered (trace).
  let channelScopePlanUsed: ChannelScopePlanUsed | undefined;
  // The channel walk reads only this server's timeline. A scope channel is
  // visible (buildVisibleConversationRowCheckSql) only in this server unless
  // its root is a storage root (a joint conversation's or an online move's);
  // the root of the filtered channel's threads and task conversations is the
  // channel, and its own is its root. So when the channel is in this server
  // and neither it nor its root is a storage root, every visible message of
  // the scope is on this server's timeline. Otherwise the heads answer.
  const channelWalkEligible = (scope: MessageSearchChannelScope): boolean => {
    const keys = requestedParams.walkVisibleRowKeys;
    if (!keys || membershipParams.channelPairId || !scope.root || requestedParams.textFreeChannelWalk === false) return false;
    return scope.root.serverId === membershipParams.serverId
      && !keys.storageRootIds.includes(scope.root.id)
      && !keys.storageRootIds.includes(scope.root.rootId);
  };
  // The channel walk's window: its last row, MESSAGE_SEARCH_CHANNEL_WALK_TIMELINE_ROW_BUDGET
  // rows down this server's timeline within the dates; null when fewer remain.
  const loadChannelWalkFrontier = (): Promise<MessageSearchWalkPosition | null> =>
    traceQuerySpan({
      queryName: "messages.search.channel_walk_frontier",
      phase: "walk_budget_frontier",
      dbSystem: "postgresql",
      attrs: { search_walk_budget_rows: deps.channelWalkTimelineRowBudget, search_walk_lane: "channel" },
      successAttrs: (position) => ({ search_walk_window_bounded: Boolean(position) }),
    }, async () => {
      const frontier = await deps.executeSearchSql<{ createdAt: string; messageId: string }>(buildMessageSearchWalkFrontierSql({
        serverId: membershipParams.serverId,
        after: membershipParams.after,
        before: membershipParams.before,
        from: walkFrom,
        budget: deps.channelWalkTimelineRowBudget,
      }), { signal: membershipParams.signal });
      const row = frontier.rows[0];
      return row && frontier.rows.length > 1 ? { createdAt: row.createdAt, messageId: row.messageId } : null;
    });
  const loadChannelScope = async (channelId: string): Promise<MessageSearchChannelScope> => {
    if (channelScope) return channelScope;
    channelScope = await traceQuerySpan({
      queryName: "messages.search.channel_scope",
      phase: "channel_scope",
      dbSystem: "postgresql",
      attrs: { search_text_present: hasSearchText, channel_filter_present: true },
      successAttrs: (scope) => channelScopeTraceAttrs(scope),
    }, async () => summarizeMessageSearchChannelScope((await deps.executeSearchSql<MessageSearchChannelScopeRow>(
      buildMessageSearchChannelScopeSql({ serverId: membershipParams.serverId, channelId, channelPairId: membershipParams.channelPairId }),
      { signal: membershipParams.signal },
    )).rows, channelId));
    return channelScope;
  };
  const executeSearch = async (tsQuery: SQL | null, mode: "strict_all_terms" | "relaxed_any_term") => {
    const breadth = tsQuery && membershipParams.sort === "relevance"
      ? await probeSearchBreadth(tsQuery)
      : "within_limit";
    // The estimate admitted the term: count what ranking would read (all
    // terms only; the any-term fallback was counted by relaxedOverCap).
    let relevanceCount: { verdict: TextMatchCountVerdict; rows?: number } | undefined;
    if (breadth === "within_limit" && tsQuery && mode === "strict_all_terms" && membershipParams.sort === "relevance") {
      relevanceCount = await countRelevanceTextMatches(tsQuery);
      lastRelevanceTextMatchCount = relevanceCount;
    }
    const countWouldFallback = relevanceCountWouldFallback(relevanceCount?.verdict);
    // Too many matches to rank: not refused, answered newest first under the
    // recent sort's bounded plans, and marked so the caller can say so.
    const answerNewestFirst = (reason: RelevanceFallbackReason) => {
      relevanceFallback = true;
      relevanceFallbackReason = reason;
      membershipParams = { ...membershipParams, sort: "recent" };
      relevanceCountSkipsRecentCount = relevanceCount?.verdict === "count_timeout"
        || (relevanceCount?.verdict === "over_cap" && deps.relevanceTextMatchCountCap >= MESSAGE_SEARCH_RECENT_COLLECT_FIRST_TEXT_MATCH_LIMIT);
    };
    // Enforced, first page, the count ran out of its 2 s: a slow count is not
    // a slow ranking, so rank anyway under
    // MESSAGE_SEARCH_RELEVANCE_COUNT_TIMEOUT_RANK_DEADLINE_MS, and answer
    // newest first only if that times out too. Over the cap still falls back
    // at once; record-only never gets here.
    const rankAfterCountTimeout = textMatchCountGateEnforced
      && breadth === "within_limit"
      && relevanceCount?.verdict === "count_timeout"
      && countWouldFallback;
    if (breadth === "over_limit" || (textMatchCountGateEnforced && countWouldFallback && !rankAfterCountTimeout)) {
      answerNewestFirst(breadth === "over_limit"
        ? "estimate_over_limit"
        : relevanceCount?.verdict === "count_timeout" ? "count_timeout" : "count_over_cap");
    }
    if (rankAfterCountTimeout) {
      // Never past the search's deadline; only this deadline running out
      // means "too slow to rank": when the search's is the nearer one, the
      // search itself is out of time and fails as a timeout, as before.
      const rankDeadlineAt = Math.min(searchDeadlineAt, Date.now() + deps.relevanceCountTimeoutRankDeadlineMs);
      const rankDeadlineBinding = rankDeadlineAt < searchDeadlineAt;
      try {
        const ranked = await runPage(tsQuery, mode, relevanceCount, countWouldFallback, { kind: "rank", at: rankDeadlineAt });
        relevanceCountTimeoutOutcome = "ranked_after_count_timeout";
        return ranked;
      } catch (error) {
        if (membershipParams.signal?.aborted) throw error;
        if (!rankDeadlineBinding || !isPostgresStatementTimeout(error)) {
          relevanceCountTimeoutOutcome = "rank_failed";
          throw error;
        }
        // The cancelled ranking's connection was released as broken
        // (executeCancellablePgPoolSql) and no transaction spans the two
        // statements: the newest-first page runs on a fresh connection,
        // under the search's own deadline.
        relevanceCountTimeoutOutcome = "fallback_after_rank_timeout";
        answerNewestFirst("count_timeout");
      }
    }
    return runPage(tsQuery, mode, relevanceCount, countWouldFallback);
  };
  // One page statement of executeSearch, by membershipParams' sort (the
  // recent plan chosen here); rankDeadlineAt is the bounded ranking's own
  // deadline after a count timeout (rankAfterCountTimeout).
  const runPage = async (
    tsQuery: SQL | null,
    mode: "strict_all_terms" | "relaxed_any_term",
    relevanceCount: { verdict: TextMatchCountVerdict; rows?: number } | undefined,
    countWouldFallback: boolean,
    rankDeadline?: StatementDeadline,
  ) => {
    const recentPlan: MessageSearchRecentPlan | undefined = tsQuery && membershipParams.sort === "recent"
      ? await chooseRecentPlan(tsQuery)
      : undefined;
    channelCollectPath = undefined;
    channelCollectDeadlineMs = undefined;
    if (!tsQuery && membershipParams.channelId) {
      channelPageContinuesByCursor = false;
      return runTextFreeChannelPage(mode, membershipParams.channelId);
    }
    // Gate on, a channel-scoped page after a relevance count timeout (or a
    // cursor page continuing one) pages by a walk cursor, not an offset: an
    // offset page asks for relevance again and does not fall back on a count
    // timeout (relevanceCountWouldFallback), so it would rank.
    const continuationWalkKeys = textMatchCountGateEnforced
      && Boolean(membershipParams.channelId)
      && (Boolean(walkFrom) || relevanceFallbackReason === "count_timeout")
      && (recentPlan === "walk" || recentPlan === "text_matches_first");
    channelPageContinuesByCursor = continuationWalkKeys;
    // Gate on, a channel's collect first (asked newest first, or after a
    // relevance fallback) runs under its own deadline, leaving the channel
    // walk its time (MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS). Every other
    // page, and every page with the gate off, runs its plan as before.
    if (!tsQuery || recentPlan !== "text_matches_first" || !membershipParams.channelId || !textMatchCountGateEnforced) {
      return runPageStatement(tsQuery, mode, relevanceCount, countWouldFallback, recentPlan, rankDeadline, { continuationWalkKeys });
    }
    // Answered newest first because relevance timed out: after the page (or
    // its failure), the scope's size for the trace
    // (search_channel_scope_size_bucket), one index-only lookup
    // (buildMessageSearchChannelScopeSql) once per search, so it spends none
    // of the collect's or the walk's time. A failed lookup only leaves the
    // trace without it. Every other page looks nothing up, as before.
    const channelId = membershipParams.channelId;
    try {
      return await runChannelCollectOrWalk(tsQuery, mode, relevanceCount, countWouldFallback, recentPlan, continuationWalkKeys);
    } finally {
      if (relevanceFallbackReason === "count_timeout" && !channelScope && !membershipParams.signal?.aborted) {
        await loadChannelScope(channelId).catch(() => undefined);
      }
    }
  };
  // Gate on, a channel's collect first under its own deadline (runPage), and
  // the channel walk when that deadline runs out or leaves no time.
  const runChannelCollectOrWalk = async (
    tsQuery: SQL,
    mode: "strict_all_terms" | "relaxed_any_term",
    relevanceCount: { verdict: TextMatchCountVerdict; rows?: number } | undefined,
    countWouldFallback: boolean,
    recentPlan: "text_matches_first",
    continuationWalkKeys: boolean,
  ) => {
    // Only this deadline running out means "walk instead": when the search's
    // is the nearer one (no reserve), the search itself is out of time and
    // fails as a timeout. No time left before the walk's reserve: the collect
    // is not sent at all, and the search walks. Answered newest first because
    // relevance timed out, the collect also stops
    // MESSAGE_SEARCH_CHANNEL_COLLECT_AFTER_RELEVANCE_FALLBACK_DEADLINE_MS after
    // it starts; asked newest first (or any other fallback), as before.
    const collectStartedAt = Date.now();
    const reserveDeadlineAt = searchDeadlineAt - Math.max(0, deps.channelWalkTimeReserveMs);
    const collectDeadlineAt = relevanceFallbackReason === "count_timeout"
      ? Math.min(reserveDeadlineAt, collectStartedAt + Math.max(0, deps.channelCollectAfterRelevanceFallbackDeadlineMs))
      : reserveDeadlineAt;
    channelCollectDeadlineMs = Math.max(0, collectDeadlineAt - collectStartedAt);
    const collectDeadlineBinding = collectDeadlineAt < searchDeadlineAt;
    if (collectDeadlineAt <= collectStartedAt) {
      channelCollectPath = "walk_no_collect_time";
    } else {
      try {
        const collected = await runPageStatement(tsQuery, mode, relevanceCount, countWouldFallback, recentPlan, { kind: "collect", at: collectDeadlineAt }, { continuationWalkKeys });
        channelCollectPath = "collect_first";
        return collected;
      } catch (error) {
        if (membershipParams.signal?.aborted) throw error;
        if (!collectDeadlineBinding || !isPostgresStatementTimeout(error)) {
          channelCollectPath = "collect_failed";
          throw error;
        }
      }
      // The cancelled collect's connection was released as broken
      // (executeCancellablePgPoolSql) and no transaction spans the two
      // statements: the channel walk runs on a fresh connection, under the
      // search's own deadline. The collect ran out: the term is common on
      // the server (the channel is a heap filter, the collect reads every
      // server match), not necessarily dense in the channel, so the walk can
      // still read deep (MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS).
      channelCollectPath = "walk_after_collect_timeout";
    }
    return runPageStatement(tsQuery, mode, relevanceCount, countWouldFallback, "walk", undefined, { continuationWalkKeys });
  };
  // Text-free with a channel filter (#proj-o11y:#72): the plan by the
  // filter's scope (threads + task conversations + the channel, from the
  // index-only scope lookup). A channel the timeline walk cannot cover (a
  // joint or online-move channel, or the legacy route that cannot pass a
  // cursor back) always reads the per-channel heads, with no own deadline: a
  // complete page, cost growing with the scope. Otherwise a scope within
  // MESSAGE_SEARCH_CHANNEL_HEADS_SCOPE_LIMIT reads the heads too (a complete
  // page, however quiet the channel is against a busy server) under their own
  // deadline, and walks only when that deadline runs out; a larger scope
  // walks this server's timeline within
  // MESSAGE_SEARCH_CHANNEL_WALK_TIMELINE_ROW_BUDGET rows, incomplete with a
  // cursor when the window does not fill the page.
  const runTextFreeChannelPage = async (mode: "strict_all_terms" | "relaxed_any_term", channelId: string) => {
    const scope = await loadChannelScope(channelId);
    if (!channelWalkEligible(scope)) {
      // A text-free cursor is issued only by the channel walk: one for a
      // channel that does not walk was never this search's.
      if (walkFrom) throw new MessageSearchCursorError();
      channelScopePlanUsed = "heads";
      return runPageStatement(null, mode, undefined, false, undefined, undefined, { scope });
    }
    // A cursor continues a walk (a large scope's, or one after the heads ran
    // out): the next page walks on from it. An offset page whose heads run out
    // walks with that offset inside the window: rows the earlier heads pages
    // showed may come again through its cursor, none are skipped (rare: a
    // scope within the limit that answered page 1 in time).
    if (!walkFrom && channelScopeSize(scope) <= deps.channelHeadsScopeLimit) {
      // Never past the search's deadline less the walk's reserve
      // (MESSAGE_SEARCH_CHANNEL_WALK_TIME_RESERVE_MS). Only this deadline
      // running out means "walk instead": when the search's is the nearer
      // one, the search itself is out of time and fails as a timeout.
      const headsDeadlineAt = Math.min(
        searchDeadlineAt - Math.max(0, deps.channelWalkTimeReserveMs),
        Date.now() + deps.channelHeadsDeadlineMs,
      );
      const headsDeadlineBinding = headsDeadlineAt < searchDeadlineAt;
      if (headsDeadlineAt <= Date.now()) {
        channelScopePlanUsed = "walk_no_heads_time";
      } else {
        try {
          channelScopePlanUsed = "heads";
          return await runPageStatement(null, mode, undefined, false, undefined, { kind: "heads", at: headsDeadlineAt }, { scope });
        } catch (error) {
          if (membershipParams.signal?.aborted) throw error;
          if (!headsDeadlineBinding || !isPostgresStatementTimeout(error)) throw error;
        }
        // The cancelled heads' connection was released as broken
        // (executeCancellablePgPoolSql) and no transaction spans the two
        // statements: the walk runs on a fresh connection, under the
        // search's own deadline.
        channelScopePlanUsed = "walk_after_heads_timeout";
      }
    } else {
      channelScopePlanUsed = "walk";
    }
    const through = await loadChannelWalkFrontier();
    const channelWalkWindow: MessageSearchWalkWindow = {
      ...(walkFrom ? { from: walkFrom } : {}),
      ...(through ? { through } : {}),
      budget: deps.channelWalkTimelineRowBudget,
    };
    const walked = await runPageStatement(null, mode, undefined, false, undefined, undefined, { scope, channelWalkWindow });
    // Set after the walk ran, so a page that failed before it leaves no
    // window behind (lastWalkWindow drives the cursor).
    lastWalkWindow = channelWalkWindow;
    return walked;
  };
  // The page statement for one plan (runPage), under its own deadline (the
  // bounded ranking's, the channel collect's or the channel heads') or else
  // the search's. A channel page that continues by cursor (runPage) returns
  // each row's walk key. With a text-free channel scope
  // (runTextFreeChannelPage), channelWalkWindow set walks the server timeline
  // within it, else the heads.
  const runPageStatement = async (
    tsQuery: SQL | null,
    mode: "strict_all_terms" | "relaxed_any_term",
    relevanceCount: { verdict: TextMatchCountVerdict; rows?: number } | undefined,
    countWouldFallback: boolean,
    recentPlan: MessageSearchRecentPlan | undefined,
    ownDeadline?: StatementDeadline,
    options: { continuationWalkKeys?: boolean; scope?: MessageSearchChannelScope; channelWalkWindow?: MessageSearchWalkWindow } = {},
  ) => {
    const rankDeadlineAt = ownDeadline?.kind === "rank" ? ownDeadline.at : undefined;
    const collectDeadlineAt = ownDeadline?.kind === "collect" ? ownDeadline.at : undefined;
    const headsDeadlineAt = ownDeadline?.kind === "heads" ? ownDeadline.at : undefined;
    const continuationWalkKeys = Boolean(options.continuationWalkKeys);
    const { scope, channelWalkWindow } = options;
    let walkWindow: MessageSearchWalkWindow | undefined;
    if (recentPlan === "server_timeline_walk") {
      walkWindow = await loadWalkWindow();
    }
    lastWalkWindow = walkWindow;
    return traceQuerySpan({
      queryName: "messages.search",
      phase: "visibility_candidates_enrich",
      dbSystem: "postgresql",
      attrs: {
        ...messageSearchParamTraceAttrs({
          queryTokenCount: queryTokens.length,
          query,
          channelId: membershipParams.channelId,
          senderId: membershipParams.senderId,
          after: membershipParams.after,
          before: membershipParams.before,
          sort: membershipParams.sort,
          limit: membershipParams.limit,
          offset: membershipParams.offset,
        }),
        search_text_present: hasSearchText,
        query_match_mode: mode,
        search_deadline_ms: searchDeadlineMs,
        ...(tsQuery ? { search_text_match_source: MESSAGE_SEARCH_TEXT_MATCH_SOURCE } : {}),
        ...(relevanceCount
          ? {
            relevance_text_match_count_gate: textMatchCountGateMode,
            relevance_text_match_count_verdict: relevanceCount.verdict,
            relevance_text_match_count_would_fallback: countWouldFallback,
            ...(relevanceCount.rows === undefined ? {} : { relevance_text_match_counted_rows: relevanceCount.rows }),
          }
          : {}),
        ...(relevanceFallbackReason ? { relevance_fallback_reason: relevanceFallbackReason } : {}),
        ...(rankDeadlineAt === undefined
          ? {}
          : { relevance_count_timeout_rank_deadline_ms: Math.max(0, rankDeadlineAt - Date.now()) }),
        ...(relevanceCountTimeoutOutcome && mode === "strict_all_terms"
          ? { relevance_count_timeout_outcome: relevanceCountTimeoutOutcome }
          : {}),
        // As applied (runChannelCollectOrWalk): on the collect and on the walk after it.
        ...(channelCollectDeadlineMs === undefined ? {} : { search_channel_collect_deadline_ms: channelCollectDeadlineMs }),
        ...(channelCollectPath ? { search_channel_collect_path: channelCollectPath } : {}),
        ...(recentPlan
          ? {
            search_recent_plan: recentPlan === "server_timeline_walk"
              ? "timeline_walk"
              : recentPlan === "walk" ? "legacy_walk" : "collect_first",
            ...(recentPlanEstimatedTextMatchRows === undefined
              ? {}
              : { recent_plan_estimated_text_match_rows: recentPlanEstimatedTextMatchRows }),
            ...(recentPlanCountedTextMatchRows === undefined
              ? {}
              : { recent_plan_counted_text_match_rows: recentPlanCountedTextMatchRows }),
            ...(recentPlanTextMatchCountVerdict === undefined
              ? {}
              : { recent_plan_text_match_count_verdict: recentPlanTextMatchCountVerdict }),
          }
          : {}),
        ...(walkWindow
          ? {
            search_walk_budget_rows: deps.walkTimelineRowBudget,
            search_walk_cursor_present: Boolean(walkWindow.from),
            search_walk_joint_conversations: walkWindow.jointConversationIds?.length ?? 0,
          }
          : {}),
        ...(scope ? channelScopeTraceAttrs(scope) : {}),
        ...(scope && channelScopePlanUsed
          ? { search_channel_scope_plan: channelScopePlanUsed, search_channel_heads_scope_limit: deps.channelHeadsScopeLimit }
          : {}),
        ...(headsDeadlineAt === undefined
          ? {}
          : { search_channel_heads_deadline_ms: Math.max(0, headsDeadlineAt - Date.now()) }),
        ...(channelWalkWindow
          ? {
            search_walk_budget_rows: deps.channelWalkTimelineRowBudget,
            search_walk_window_bounded: Boolean(channelWalkWindow.through),
            search_walk_cursor_present: Boolean(channelWalkWindow.from),
          }
          : {}),
        query_plan_shape: !tsQuery
          ? scope
            ? channelWalkWindow ? "page_first_channel_timeline_walk" : "page_first_channel_scope_heads"
            : "page_first_single_statement"
          : recentPlan === "server_timeline_walk"
            ? "fts_recent_server_timeline"
            : recentPlan === "walk"
              ? "fts_recent_page_first"
              : recentPlan === "text_matches_first"
                ? "fts_recent_text_matches_first"
                : "fts_text_matches_first",
      },
      successAttrs: (result) => ({
        row_count: result.rows.length,
        ...(rankDeadlineAt === undefined ? {} : { relevance_count_timeout_outcome: "ranked_after_count_timeout" }),
        ...(collectDeadlineAt === undefined ? {} : { search_channel_collect_path: "collect_first" }),
        ...(walkWindow ?? channelWalkWindow
          ? { search_walk_budget_exhausted: Boolean((walkWindow ?? channelWalkWindow)?.through) && result.rows.length <= membershipParams.limit }
          : {}),
      }),
    }, () => deps.executeSearchSql<SearchRow>(
      buildMessageSearchStatement(
        recentPlan === "walk" || recentPlan === "server_timeline_walk" || scope ? walkVisibleChannelsSql : visibleChannelsSql,
        {
          ...membershipParams,
          recentPlan,
          walkWindow: channelWalkWindow ?? walkWindow,
          textMatchServerIds,
          continuationWalkKeys,
          ...(recentPlan === "walk" && walkFrom ? { channelWalkFrom: walkFrom } : {}),
          ...(scope ? { channelScopeIds: scope.ids, channelScopePlan: channelWalkWindow ? "timeline_walk" as const : "heads" as const } : {}),
        },
        tsQuery,
      ),
      { signal: membershipParams.signal, ...(ownDeadline ? { deadlineAt: ownDeadline.at } : {}) },
    ));
  };
  // Relevance: whether the any-term fallback has more visible text matches than
  // it may rank (see MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP), or could not be counted
  // within MESSAGE_SEARCH_RELAXED_TEXT_MATCH_COUNT_DEADLINE_MS.
  const relaxedOverCap = async (tsQuery: SQL): Promise<RelaxedTextMatchVerdict> => {
    if (!textMatchServerIds || membershipParams.sort !== "relevance") return "within_cap";
    // The count's own deadline, never past the search's.
    const countDeadlineAt = Math.min(searchDeadlineAt, Date.now() + deps.relaxedTextMatchCountDeadlineMs);
    const countDeadlineBinding = countDeadlineAt < searchDeadlineAt;
    let matches: number;
    try {
      matches = await traceQuerySpan({
        queryName: "messages.search.relaxed_text_match_count",
        phase: "relaxed_text_match_cap",
        dbSystem: "postgresql",
        attrs: {
          search_text_present: true,
          query_match_mode: "relaxed_any_term",
          search_text_match_source: MESSAGE_SEARCH_TEXT_MATCH_SOURCE,
          search_text_match_server_count: textMatchServerIds.length,
          relaxed_text_match_cap: deps.relaxedTextMatchCap,
          relaxed_text_match_count_deadline_ms: Math.max(0, countDeadlineAt - Date.now()),
        },
        successAttrs: (count) => ({ relaxed_text_match_rows: count }),
      }, async () => {
        const counted = await deps.executeSearchSql<{ matches: number | string }>(buildMessageSearchVisibleTextMatchCountSql({
          visibleChannelsSql,
          tsQuery,
          serverIds: textMatchServerIds,
          timelineChannelScopeFilter: timelineTextMatchChannelScopeFilter,
          timelineRangeFilter,
          cap: deps.relaxedTextMatchCap,
        }), { signal: membershipParams.signal, deadlineAt: countDeadlineAt });
        return Number(counted.rows[0]?.matches ?? 0);
      });
    } catch (error) {
      // Only the count's own deadline means "too broad": when the search's
      // deadline is the nearer one, the search itself is out of time and fails
      // as a timeout, as before.
      if (countDeadlineBinding && isPostgresStatementTimeout(error) && !membershipParams.signal?.aborted) {
        return "count_timeout";
      }
      throw error;
    }
    return matches > deps.relaxedTextMatchCap ? "over_cap" : "within_cap";
  };
  try {
    rows = await executeSearch(strictTsQuery, "strict_all_terms");
    // An exhausted walk has not finished looking for all the terms, so it
    // returns incomplete instead of falling back to any term.
    const strictWalkIncomplete = Boolean(lastWalkWindow?.through) && rows.rows.length <= membershipParams.limit;
    if (rows.rows.length === 0 && fallbackTsQuery && membershipParams.offset === 0 && !strictWalkIncomplete && !relevanceFallback) {
      const relaxedVerdict = await relaxedOverCap(fallbackTsQuery);
      if (relaxedVerdict !== "within_cap") {
        // Too many messages match some term to rank them (or to count them in
        // time): the page stays the all-terms search's empty one, marked so
        // the caller can narrow it.
        relaxedSkipped = relaxedVerdict;
      } else {
        fallbackUsed = true;
        rows = await executeSearch(fallbackTsQuery, "relaxed_any_term");
      }
    }
  } catch (error) {
    const aborted = isSearchQueryAbortedError(error);
    const publicError = isPostgresStatementTimeout(error)
      ? new MessageSearchTimeoutError()
      : error;
    addTraceEvent("message_search.query.failed", {
      ...messageSearchParamTraceAttrs({
        queryTokenCount: queryTokens.length,
        query,
        channelId: membershipParams.channelId,
        senderId: membershipParams.senderId,
        senderType: membershipParams.senderType,
        mentionTarget: membershipParams.mentionTarget ? "self" : undefined,
        after: membershipParams.after,
        before: membershipParams.before,
        sort: membershipParams.sort,
        limit: membershipParams.limit,
        offset: membershipParams.offset,
      }),
      outcome: aborted ? "canceled" : "error",
      reason: aborted ? "client_aborted" : "query_failed",
      ...(channelScope ? channelScopeTraceAttrs(channelScope) : {}),
      ...(channelScopePlanUsed ? { search_channel_scope_plan: channelScopePlanUsed, search_channel_heads_scope_limit: deps.channelHeadsScopeLimit } : {}),
      query_name: "messages.search",
      duration_ms: Math.round(performance.now() - queryStart),
      search_text_present: hasSearchText,
      query_match_mode: fallbackUsed ? "relaxed_any_term" : "strict_all_terms",
      ...(relevanceCountTimeoutOutcome ? { relevance_count_timeout_outcome: relevanceCountTimeoutOutcome } : {}),
      ...(channelCollectPath ? { search_channel_collect_path: channelCollectPath } : {}),
      ...(channelCollectDeadlineMs === undefined ? {} : { search_channel_collect_deadline_ms: channelCollectDeadlineMs }),
      ...messageSearchErrorTraceAttrs(error, { query }),
    });
    throw publicError;
  }

  const overFetched = rows.rows.length > membershipParams.limit;
  const hasMore = !fallbackUsed && overFetched;
  const visibleRows = overFetched ? rows.rows.slice(0, membershipParams.limit) : rows.rows;
  // A timeline walk whose budget row exists and whose page did not fill read
  // its whole window: the matches below that row were never looked at.
  const walkThrough = lastWalkWindow?.through;
  const incomplete = Boolean(walkThrough) && !overFetched;
  const lastVisibleRow = visibleRows[visibleRows.length - 1];
  // Gate on, a channel's page after a relevance count timeout (its collect,
  // or the channel walk) continues by a walk cursor from its last row, and
  // its cursor page continues the channel walk strictly older than that row
  // (runPage). Asked newest first, the page continues by offset as before:
  // the collect and the channel walk order alike.
  const channelPageContinuesAsWalk = channelPageContinuesByCursor;
  // A page that filled continues from its last row (one the viewer can read):
  // a plain cursor. A window that ran out continues from its boundary, the
  // budget row of the whole server's timeline, which can be a message the
  // viewer cannot read: a sealed cursor (encodeSealedMessageSearchWalkCursor),
  // so the walk still moves past a window with no row the viewer can see
  // without telling the client that row's id or time.
  const nextWalkCursor: MessageSearchWalkCursor | undefined = !lastWalkWindow && !channelPageContinuesAsWalk
    ? undefined
    : incomplete && walkThrough
      ? encodeSealedMessageSearchWalkCursor(walkThrough)
      : hasMore && lastVisibleRow?.walkCreatedAt
        ? encodeMessageSearchWalkCursor({ createdAt: lastVisibleRow.walkCreatedAt, messageId: lastVisibleRow.id })
        : undefined;
  if (visibleRows.some((row) => row.senderType === "external_projection" && !row.externalMessage)) {
    throw new Error("External projection search row is missing immutable author fact");
  }
  addTraceEvent("message_search.query.finished", {
    ...messageSearchParamTraceAttrs({
      queryTokenCount: queryTokens.length,
      query,
      channelId: membershipParams.channelId,
      senderId: membershipParams.senderId,
      senderType: membershipParams.senderType,
      mentionTarget: membershipParams.mentionTarget ? "self" : undefined,
      after: membershipParams.after,
      before: membershipParams.before,
      sort: membershipParams.sort,
      limit: membershipParams.limit,
      offset: membershipParams.offset,
    }),
    outcome: "success",
    reason: "query_completed",
    ...(channelScope ? channelScopeTraceAttrs(channelScope) : {}),
    ...(channelScopePlanUsed ? { search_channel_scope_plan: channelScopePlanUsed, search_channel_heads_scope_limit: deps.channelHeadsScopeLimit } : {}),
    query_name: "messages.search",
    duration_ms: Math.round(performance.now() - queryStart),
    search_text_present: hasSearchText,
    query_match_mode: fallbackUsed ? "relaxed_any_term" : "strict_all_terms",
    row_count: rows.rows.length,
    visible_row_count: visibleRows.length,
    has_more: hasMore,
    ...(lastWalkWindow ? { search_walk_budget_exhausted: incomplete } : {}),
    ...(relaxedSkipped ? { relaxed_skipped: "too_broad", relaxed_skipped_reason: relaxedSkipped } : {}),
    ...(relevanceFallback ? { relevance_fallback: "too_broad" } : {}),
    ...(relevanceFallbackReason ? { relevance_fallback_reason: relevanceFallbackReason } : {}),
    ...(relevanceCountTimeoutOutcome ? { relevance_count_timeout_outcome: relevanceCountTimeoutOutcome } : {}),
    ...(channelCollectPath ? { search_channel_collect_path: channelCollectPath } : {}),
    ...(channelCollectDeadlineMs === undefined ? {} : { search_channel_collect_deadline_ms: channelCollectDeadlineMs }),
    relevance_text_match_count_gate: textMatchCountGateMode,
    search_deadline_ms: searchDeadlineMs,
    ...(lastRelevanceTextMatchCount
      ? {
        relevance_text_match_count_verdict: lastRelevanceTextMatchCount.verdict,
        relevance_text_match_count_would_fallback: relevanceCountWouldFallback(lastRelevanceTextMatchCount.verdict),
        ...(lastRelevanceTextMatchCount.rows === undefined ? {} : { relevance_text_match_counted_rows: lastRelevanceTextMatchCount.rows }),
      }
      : {}),
  });

  const hidden = requestedParams.quoteViewer?.userId
    ? await personallyHiddenIds(requestedParams.quoteViewer.userId, visibleRows.flatMap(row => row.parentMessageId ? [row.id, row.parentMessageId] : [row.id]))
    : new Set<string>();
  const readableRows = visibleRows.filter(row => !hidden.has(row.id)).map(row =>
    row.parentMessageId && hidden.has(row.parentMessageId) ? { ...row, parentMessageId: null, parentMessageContent: null } : row);
  const projectedHits = requestedParams.quoteViewer
    ? await attachResolvedInlineQuotesForViewer(readableRows, requestedParams.quoteViewer)
    : readableRows.map(row => ({ ...row, content: projectInlineQuoteContent(row.content) }));
  const hits = projectedHits.filter((row, index) => {
    if (!hasSameConversationQuoteRef(readableRows[index].content) || !queryTokens.length) return true;
    const tokens = new Set(tokenizeSearchText(row.content));
    return fallbackUsed ? queryTokens.some(token => tokens.has(token)) : queryTokens.every(token => tokens.has(token));
  }).map(row => ({ ...row, parentMessageContent: row.parentMessageContent && projectInlineQuoteContent(row.parentMessageContent) }));
  const [hitTasks, olderHidden] = await Promise.all([
    loadSearchHitTasks(hits),
    countOlderHiddenMatches(
      deps,
      visibleChannelsSql,
      requestedParams,
      async () => textMatchServerIds ?? [requestedParams.serverId],
      fallbackUsed ? fallbackTsQuery : strictTsQuery,
    ),
  ]);
  return {
    hasMore,
    ...(hasMore && !nextWalkCursor ? { nextOffset: membershipParams.offset + visibleRows.length } : {}),
    ...(olderHidden ? { olderHidden } : {}),
    ...(incomplete && walkThrough
      ? {
        incomplete: true as const,
        searchedThrough: searchedThroughForViewer(walkThrough.createdAt),
        searchedMessages: lastWalkWindow?.budget ?? 0,
      }
      : {}),
    ...(nextWalkCursor ? { nextCursor: nextWalkCursor } : {}),
    ...(relaxedSkipped ? { relaxedSkipped: "too_broad" as const } : {}),
    ...(relevanceFallback ? { relevanceFallback: "too_broad" as const } : {}),
    results: hits.map(({ walkCreatedAt: _walkCreatedAt, parentMessageCreatedAt, externalIdentityKind, ...row }) => ({
      ...row,
      ...(requestedParams.agentVisibleSenders ? agentVisibleExternalSearchSender(row) : {}),
      externalMessage: row.externalMessage ? legacyAgentProvenance(row.externalMessage, externalIdentityKind) ?? null : null,
      // A hit inside the window whose thread starts behind it: the first
      // message keeps a 40-character preview, as in Activity and the saved list
      // (services/historyPreview.ts; cindyz, #proj-commercial task #8).
      parentMessageContent: isParentBehindHistory(parentMessageCreatedAt, requestedParams.historyCutoff)
        ? historyLimitedPreview(row.parentMessageContent)
        : requestedParams.humanPreview && row.parentMessageContent
          ? extractQuoteReplyPreviewText(row.parentMessageContent)
          : row.parentMessageContent,
      seq: normalizeSeq(row.seq),
      snippet: requestedParams.humanPreview
        ? buildHumanSearchSnippet(row.content, queryTokens)
        : buildSnippet(row.content, queryTokens),
      createdAt: normalizeCreatedAt(row.createdAt),
      channelArchivedAt: normalizeNullableTimestamp(row.channelArchivedAt),
      parentChannelArchivedAt: normalizeNullableTimestamp(row.parentChannelArchivedAt),
      ...(hitTasks.get(row.channelId) ?? {}),
    })),
  };
}

/**
 * The visible_channels set of a search: (id, parent_channel_id) for every
 * channel whose messages the viewer may see, from the visibility entry
 * (visibilityService.visibleRootChannelIds), so search answers exactly what
 * canView answers. parent_channel_id is the row's root: the channel itself,
 * or a thread's or task conversation's parent (channels.parent_channel_id,
 * 0297; a task conversation carries it from the start), so resolving
 * visibility never reads messages.
 *
 * Joint conversations are searched in their canonical storage (where their
 * messages live, outside this server): the storage channel of each visible
 * joint root, and the canonical threads under it. Results are projected back
 * to local ids (projectJointSearchResults). The server timeline walk reads
 * this server's timeline rows and, with search_joint_conversation_walk_v0 on
 * for the searched server, a second lane over the visible joint
 * conversations' rows (message_server_timeline.conversation_id, 0764), each
 * lane under its own row budget; with it off the walk does not reach joint
 * messages.
 *
 * This form enumerates the set from the root side: the roots by primary key,
 * their live threads through idx_channels_thread_parent_channel
 * (parent_channel_id, id) and their task conversations (task v2) through
 * idx_channels_task_parent_channel, so the cost follows the visible roots,
 * not every thread in the server. A local thread must be in this server too.
 */
export function buildVisibleConversationChannelsSql(roots: VisibleRoots): SQL {
  const storageIds = jointStorageRootIds(roots);
  const localRootIds = roots.roots.map((root) => root.id);
  const onlineRootIds = onlineMoveRootIds(roots);
  // An online move's canonical threads, created before their parent messages
  // move: their parent channel is still the (local) root, their server the
  // storage one, so neither arm above reaches them. Absent without one.
  const onlineMoveThreads = onlineRootIds.length === 0 ? sql`` : sql`

    UNION ALL

    SELECT
      tc.id AS id,
      tc.parent_channel_id AS parent_channel_id
    FROM channels tc
    WHERE tc.parent_channel_id = ANY(${uuidArray(onlineRootIds)})
      AND tc.type = 'thread'
      AND tc.deleted_at IS NULL
      AND tc.server_id <> ${roots.serverId}`;
  return sql`
    SELECT
      root_channels.id AS id,
      root_channels.id AS parent_channel_id
    FROM channels root_channels
    WHERE root_channels.id = ANY(${uuidArray(visibleConversationRootIds(roots))})
      AND root_channels.deleted_at IS NULL

    UNION ALL

    SELECT
      tc.id AS id,
      tc.parent_channel_id AS parent_channel_id
    FROM channels tc
    WHERE tc.parent_channel_id = ANY(${uuidArray(localRootIds)})
      AND tc.type = 'thread'
      AND tc.deleted_at IS NULL
      AND tc.server_id = ${roots.serverId}

    UNION ALL

    -- Task conversations (task v2), through idx_channels_task_parent_channel.
    SELECT
      tc.id AS id,
      tc.parent_channel_id AS parent_channel_id
    FROM channels tc
    WHERE tc.parent_channel_id = ANY(${uuidArray(localRootIds)})
      AND tc.type = 'task'
      AND tc.deleted_at IS NULL
      AND tc.server_id = ${roots.serverId}

    UNION ALL

    SELECT
      tc.id AS id,
      tc.parent_channel_id AS parent_channel_id
    FROM channels tc
    WHERE tc.parent_channel_id = ANY(${uuidArray(storageIds)})
      AND tc.type = 'thread'
      AND tc.deleted_at IS NULL

    UNION ALL

    SELECT
      tc.id AS id,
      tc.parent_channel_id AS parent_channel_id
    FROM channels tc
    WHERE tc.parent_channel_id = ANY(${uuidArray(storageIds)})
      AND tc.type = 'task'
      AND tc.deleted_at IS NULL${onlineMoveThreads}
  `;
}

/**
 * The same visible set as buildVisibleConversationChannelsSql, as one
 * predicate from the channel side (visibilityService.visibleConversationSql):
 * joined to messages, it resolves each message's channel by primary key. For
 * the recent walks only, which check visibility per message and need a lookup
 * the planner can memoize, not a UNION it re-runs per row.
 */
export function buildVisibleConversationRowCheckSql(roots: VisibleRoots): SQL {
  return sql`
    SELECT
      visible_channels.id AS id,
      COALESCE(visible_channels.parent_channel_id, visible_channels.id) AS parent_channel_id
    FROM channels visible_channels
    WHERE visible_channels.deleted_at IS NULL
      AND ${visibleConversationSql(roots, sql`visible_channels.id`, sql`visible_channels.parent_channel_id`)}
      AND (
        visible_channels.server_id = ${roots.serverId}
        OR COALESCE(visible_channels.parent_channel_id, visible_channels.id) = ANY(${uuidArray([...jointStorageRootIds(roots), ...onlineMoveRootIds(roots)])})
      )
  `;
}

/**
 * What buildVisibleConversationRowCheckSql tests a channel against: a channel
 * is visible iff it is live, its id or parent_channel_id is one of `rootIds`,
 * and it is in `serverId` or its root (COALESCE(parent_channel_id, id)) is
 * one of `storageRootIds`.
 */
export interface VisibleConversationRowKeys {
  serverId: string;
  /** visibleConversationRootIds(roots). */
  rootIds: readonly string[];
  /** The joint storage roots and the online moves' roots: rows outside serverId are visible only under one. */
  storageRootIds: readonly string[];
}

export function visibleConversationRowKeys(roots: VisibleRoots): VisibleConversationRowKeys {
  return {
    serverId: roots.serverId,
    rootIds: visibleConversationRootIds(roots),
    storageRootIds: [...jointStorageRootIds(roots), ...onlineMoveRootIds(roots)],
  };
}

/**
 * The keys of buildVisibleConversationRowCheckByKeySql, as two CTEs: each id
 * list is one array parameter, stated once however many lanes read it (the
 * planner reads a repeated 4.5k-id array once per lane: 1.3 s of planning for
 * 55 lanes on the prod replica).
 */
export function buildVisibleConversationRowKeyCtes(keys: VisibleConversationRowKeys): SQL {
  return sql`search_visible_root_ids AS MATERIALIZED (
          SELECT root_id AS id FROM unnest(${uuidArray(keys.rootIds)}) AS root_id
        ),
        search_storage_root_ids AS MATERIALIZED (
          SELECT root_id AS id FROM unnest(${uuidArray(keys.storageRootIds)}) AS root_id
        )`;
}

/**
 * buildVisibleConversationRowCheckSql by key, for one lane of the joint walk:
 * the same rows, with the id lists read from buildVisibleConversationRowKeyCtes
 * (each IN a hashed SubPlan, built on the lane's first row) instead of array
 * parameters. Joined to a lane's messages on vc.id = m.channel_id it is a
 * primary-key lookup of the message's channel, checked inside the lane before
 * its LIMIT, so no set of every visible channel is ever built.
 *
 * `laneConversationId` (a joint lane's conversation): a channel whose root is
 * that conversation passes without the hashed lookups, but only when the
 * conversation is in both key lists, where the full check passes it too (its
 * root is a root id, and a storage root). Every other row of the lane (a
 * thread nested two levels down, any deleted channel) takes the full check.
 */
export function buildVisibleConversationRowCheckByKeySql(keys: VisibleConversationRowKeys, laneConversationId?: string): SQL {
  const root = sql`COALESCE(visible_channels.parent_channel_id, visible_channels.id)`;
  const fullCheck = sql`(visible_channels.id IN (SELECT id FROM search_visible_root_ids)
          OR visible_channels.parent_channel_id IN (SELECT id FROM search_visible_root_ids))
        AND (
          visible_channels.server_id = ${keys.serverId}
          OR ${root} IN (SELECT id FROM search_storage_root_ids)
        )`;
  const laneRootPasses = laneConversationId !== undefined
    && keys.rootIds.includes(laneConversationId)
    && keys.storageRootIds.includes(laneConversationId);
  return sql`
    SELECT
      visible_channels.id AS id,
      ${root} AS parent_channel_id
    FROM channels visible_channels
    WHERE visible_channels.deleted_at IS NULL
      AND (${laneRootPasses ? sql`${root} = ${laneConversationId}::uuid
        OR (${fullCheck})` : fullCheck})
  `;
}

/**
 * The storage channels of the visible roots: a joint root's canonical channel,
 * and an online move's canonical channel (visibleRootChannelIds maps both).
 */
function jointStorageRootIds(roots: VisibleRoots): string[] {
  return roots.roots.flatMap((root) => {
    const storage = roots.jointStorageByLocalId.get(root.id);
    return storage ? [storage] : [];
  });
}

/** The visible ordinary roots in an online move: mapped, yet not joint. */
function onlineMoveRootIds(roots: VisibleRoots): string[] {
  return roots.roots.flatMap((root) => root.type !== "joint" && roots.jointStorageByLocalId.has(root.id) ? [root.id] : []);
}

/**
 * Search rows of joint conversations carry canonical storage ids; the viewer
 * only knows the local projections. Map every storage id back (the root to
 * its local projection, with that projection's name and archive state; a
 * canonical thread to this server's thread projection). A canonical thread
 * this server has no projection of is dropped rather than exposing a storage
 * id; a parent message's thread without one becomes threadId null.
 */
function projectJointSearchResults(roots: VisibleRoots, results: MessageSearchResult[]): MessageSearchResult[] {
  if (roots.jointStorageByLocalId.size === 0) return results;
  const localByStorage = new Map([...roots.jointStorageByLocalId].map(([localId, storageId]) => [storageId, localId]));
  const rootById = new Map(roots.roots.map((root) => [root.id, root]));
  const onlineRoots = new Set(onlineMoveRootIds(roots));
  return results.flatMap((row) => {
    // A row under an online move's root itself (its unmoved messages, a
    // canonical thread whose parent message has not moved): the parent is
    // local already; a storage channel or thread maps to its local face.
    if (onlineRoots.has(row.parentChannelId)) {
      return [{
        ...row,
        channelId: localByStorage.get(row.channelId) ?? row.channelId,
        threadId: row.threadId ? localByStorage.get(row.threadId) ?? row.threadId : null,
      }];
    }
    const parentLocalId = localByStorage.get(row.parentChannelId);
    const parentRoot = parentLocalId ? rootById.get(parentLocalId) : undefined;
    if (!parentRoot) return [row];
    const channelLocalId = localByStorage.get(row.channelId);
    if (!channelLocalId) return [];
    const parentArchivedAt = parentRoot.archivedAt?.toISOString() ?? null;
    const isRoot = channelLocalId === parentRoot.id;
    return [{
      ...row,
      channelId: channelLocalId,
      threadId: row.threadId ? localByStorage.get(row.threadId) ?? null : null,
      parentChannelId: parentRoot.id,
      parentChannelName: parentRoot.name,
      parentChannelType: parentRoot.type,
      parentChannelArchivedAt: parentArchivedAt,
      ...(isRoot ? { channelName: parentRoot.name, channelType: parentRoot.type, channelArchivedAt: parentArchivedAt } : {}),
    }];
  });
}

export type MessageSearchOlderHidden = {
  count: number;
  capped: boolean;
};

export interface MessageSearchPage {
  /** Offset into indexed candidates, including rows removed by quote projection. */
  nextOffset?: number;
  results: MessageSearchResult[];
  hasMore: boolean;
  /**
   * A Free agent search's first page whose dates reach behind the plan's
   * history window: how many matches the window hides (up to
   * MESSAGE_SEARCH_OLDER_HIDDEN_CAP; `capped` past it). Absent when nothing
   * was counted (a person's search, unlimited plan, a later page, dates inside
   * the window, or the count failed or ran out of time); `count: 0` when none
   * are hidden.
   */
  olderHidden?: MessageSearchOlderHidden;
  /**
   * The server timeline walk used up its row budget before the page filled:
   * these are not all the matches. Continue with nextCursor.
   */
  incomplete?: true;
  /**
   * Server timeline walk only, when hasMore or incomplete: pass back as the
   * cursor (offset 0) to continue strictly below what this page covered.
   */
  nextCursor?: MessageSearchWalkCursor;
  /** incomplete only: the oldest message time the walk read (ISO). */
  searchedThrough?: string;
  /**
   * incomplete only: how many messages the walk read (newest first, from the
   * cursor): the row budget. With the joint lane, each lane's budget.
   */
  searchedMessages?: number;
  /**
   * No message matched every word, and matching any of the words was not tried:
   * more messages match some word than it may rank
   * (MESSAGE_SEARCH_RELAXED_TEXT_MATCH_CAP, counting only what the viewer can
   * see). The
   * empty page is not "nothing matches": use more specific words, or filter by
   * channel or sender.
   */
  relaxedSkipped?: "too_broad";
  /**
   * Relevance sort only: more messages match than it ranks
   * (MESSAGE_SEARCH_SERVER_GIN_ESTIMATED_TEXT_MATCH_LIMIT), so the page is the
   * recent sort's (newest first, incomplete/nextCursor as recent). Not ranked
   * by relevance: use more specific words, or filter by channel or sender.
   */
  relevanceFallback?: "too_broad";
}

type MessageSearchServiceParams = {
  serverId: string;
  query: string;
  channelId?: string;
  senderId?: string;
  senderType?: MessageSearchSenderType;
  mentionTarget?: MessageSearchMentionTarget;
  after?: Date;
  before?: Date;
  /** The plan's history cutoff (planService.getHistoryCutoff); undefined on unlimited plans. */
  historyCutoff: Date | undefined;
  sort?: MessageSearchSort;
  limit?: number;
  offset?: number;
  cursor?: MessageSearchWalkCursor;
  /**
   * false: the caller cannot pass a cursor back (the legacy agent route), so a
   * text-free channel search never walks (its page could be incomplete, to be
   * continued only by cursor) and keeps the per-channel heads. Default true.
   */
  textFreeChannelWalk?: boolean;
  signal?: AbortSignal;
};

export async function searchMessagesForUser(params: MessageSearchServiceParams & {
  userId: string;
  /**
   * Guest prefilter (the guest's listChannels roots): intersected with the
   * visibility entry, never widening it. Kept until the guest redesign, so a
   * guest's results stay exactly what they were (no DMs, for one).
   */
  allowedRootChannelIds?: readonly string[];
}): Promise<MessageSearchPage> {
  const visible = await resolveSearchServiceDeps().visibleRootChannelIds({ type: "user", id: params.userId, serverId: params.serverId as ServerId });
  return searchVisibleConversations(
    params.allowedRootChannelIds ? intersectVisibleRoots(visible, params.allowedRootChannelIds) : visible,
    params,
    { humanPreview: true, quoteViewer: { serverId: params.serverId, userId: params.userId, historyCutoff: params.historyCutoff } },
  );
}

/** An agent search hit by an author that is not a Raft account: the sender as agents read one. */
function agentVisibleExternalSearchSender(row: Pick<MessageSearchResult, "senderName" | "externalMessage">): Partial<Pick<MessageSearchResult, "senderName" | "externalSender">> {
  if (!row.externalMessage) return {};
  // The provenance's own provider names the source: the two cannot differ.
  const sender = toAgentVisibleExternalSender({ provider: row.externalMessage.provider, displayName: row.senderName });
  return { senderName: sender.name, externalSender: sender.external_sender };
}

export async function searchMessagesForAgent(params: MessageSearchServiceParams & {
  agentId: string;
}): Promise<MessageSearchPage> {
  return searchVisibleConversations(
    await resolveSearchServiceDeps().visibleRootChannelIds({ type: "agent", id: params.agentId, serverId: params.serverId as ServerId }),
    params,
    { countOlderHidden: true, agentVisibleSenders: true, quoteViewer: { serverId: params.serverId, agentId: params.agentId, historyCutoff: params.historyCutoff } },
  );
}

async function searchVisibleConversations(
  roots: VisibleRoots,
  params: MessageSearchServiceParams,
  options: { quoteViewer?: ResolveInlineQuotesViewer; countOlderHidden?: boolean; humanPreview?: boolean; agentVisibleSenders?: boolean } = {},
): Promise<MessageSearchPage> {
  // A joint conversation's messages are filtered in its canonical storage;
  // an online move's in its root or its canonical channel, both.
  const onlineMoveFilter = params.channelId !== undefined && onlineMoveRootIds(roots).includes(params.channelId);
  const channelId = params.channelId
    ? onlineMoveFilter ? params.channelId : roots.jointStorageByLocalId.get(params.channelId) ?? params.channelId
    : undefined;
  const page = await searchMessages(
    buildVisibleConversationChannelsSql(roots),
    {
      serverId: params.serverId,
      channelId,
      ...(onlineMoveFilter && params.channelId ? { channelPairId: roots.jointStorageByLocalId.get(params.channelId) } : {}),
      senderId: params.senderId,
      senderType: params.senderType,
      mentionTarget: params.mentionTarget,
      after: params.after,
      before: params.before,
      historyCutoff: params.historyCutoff,
      sort: params.sort ?? "relevance",
      limit: Math.min(
        params.limit ?? AGENT_API_MESSAGE_SEARCH_DEFAULT_LIMIT,
        AGENT_API_MESSAGE_SEARCH_MAX_LIMIT,
      ),
      offset: Math.max(params.offset ?? 0, 0),
      cursor: params.cursor,
      textFreeChannelWalk: params.textFreeChannelWalk,
      signal: params.signal,
      jointStorageChannelIds: jointStorageRootIds(roots),
      walkVisibleRowKeys: visibleConversationRowKeys(roots),
      countOlderHidden: options.countOlderHidden,
      humanPreview: options.humanPreview,
      quoteViewer: options.quoteViewer,
      agentVisibleSenders: options.agentVisibleSenders,
    },
    params.query,
    buildVisibleConversationRowCheckSql(roots),
  );
  return { ...page, results: projectJointSearchResults(roots, page.results) };
}

export { isSearchQueryAbortedError };
