import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import {
  __testRisingWaveInbox,
  ACTIVITY_THREAD_PARENTS_VIEW,
  getActivityUnreadTotalsBatch,
  getInboxItems,
  USER_SERVER_READ_SEQ_VIEW,
} from "./channelService";
import { installRisingWaveReadReferences, uninstallRisingWaveReadReferences } from "../test/risingWaveReadReference";
import {
  __testUnifiedChainTransition,
  closeRisingWavePool,
  getRisingWavePoolWithTarget,
  RisingWaveOverloadedError,
} from "../db/risingwave";
import { __testRisingWaveReadTarget, currentRisingWaveReadTarget } from "../db/risingwaveReadTarget";
import { getActiveShadowQueryMetadata, type ShadowQueryMetadata } from "../db/risingwaveShadowContext";
import {
  createTraceDbQueryTracer,
  runWithTraceSpan,
  setDefaultTraceTracer,
} from "../tracing/semanticTrace";

// Until 077's parent condition serves everywhere, the serving views still carry
// threads below a parent the receiver can no longer see. The Activity read checks
// those parents in Postgres after the RW read and, if any fail, reads again with
// them excluded in SQL; the unread totals take their unread back out.

const savedEnvUrl = process.env.RISINGWAVE_DATABASE_URL;
const savedAlternateUrl = process.env.RISINGWAVE_ALTERNATE_DATABASE_URL;

function selectAlternateReadTarget() {
  process.env.RISINGWAVE_ALTERNATE_DATABASE_URL = "postgres://alternate-host:4566/dev";
  __testRisingWaveReadTarget.set("alternate");
}

function resetReadTarget() {
  __testRisingWaveReadTarget.reset();
  if (savedEnvUrl === undefined) {
    delete process.env.RISINGWAVE_DATABASE_URL;
  } else {
    process.env.RISINGWAVE_DATABASE_URL = savedEnvUrl;
  }
  if (savedAlternateUrl === undefined) {
    delete process.env.RISINGWAVE_ALTERNATE_DATABASE_URL;
  } else {
    process.env.RISINGWAVE_ALTERNATE_DATABASE_URL = savedAlternateUrl;
  }
}

beforeEach(() => {
  uninstallRisingWaveReadReferences();
  __testUnifiedChainTransition.reset();
  resetReadTarget();
});

afterEach(async () => {
  __testRisingWaveInbox.reset();
  await closeRisingWavePool();
  resetReadTarget();
  setDefaultTraceTracer(null);
  installRisingWaveReadReferences();
});

type Call = { pool?: unknown; text: string; values: unknown[]; shadowMeta?: ShadowQueryMetadata };

function emptyServingPage(threadParentChannelIds: string[] | null) {
  return {
    kind: null,
    totalCount: 0,
    totalUnreadCount: 0,
    activeUnreadCount: 0,
    groupChannelIds: [],
    groupChannelNames: [],
    groupChannelTypes: [],
    groupCounts: [],
    groupLastActivityAts: [],
    threadParentChannelIds,
  };
}

async function fixture(seed: any) {
  const owner = await seed.human();
  const user = await seed.human();
  const server = await seed.server({ owner, members: [user] });
  const publicParent = await seed.channel({ server, members: [owner], name: "public-parent" });
  const privateMember = await seed.channel({ server, members: [owner, user], name: "private-member", visibility: "private" });
  const privateLeft = await seed.channel({ server, members: [owner], name: "private-left", visibility: "private" });
  const archived = await seed.channel({ server, members: [owner, user], name: "archived", archivedAt: new Date() });
  return { user, server, publicParent, privateMember, privateLeft, archived };
}

test("Activity: threads below an archived or no-longer-member private parent are excluded in a second read", async ({ seed }) => {
  const f = await fixture(seed);
  const missing = "00000000-0000-4000-8000-0000000000aa";
  const calls: Call[] = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return {
        result: {
          rows: [emptyServingPage(calls.length === 1
            ? [f.publicParent.id, f.privateMember.id, f.privateLeft.id, f.archived.id, missing]
            : null)],
        },
      };
    }) as never,
  });

  await getInboxItems(f.server.id, f.user.id, { filter: "all" });

  assert.equal(calls.length, 2, "one read to learn the parents, one with the invisible ones excluded");
  assert.equal(calls[0].values.length, 7);
  assert.doesNotMatch(calls[0].text, /\$8/);
  assert.deepEqual(
    [...(calls[1].values[7] as string[])].sort(),
    [f.privateLeft.id, f.archived.id, missing].sort(),
    "visible parents (public, private with membership) stay; archived, left and unknown parents are excluded",
  );
  // The exclusion applies to the rows, groups and totals (filtered) and to the active totals.
  assert.equal(calls[1].text.match(/i\.parent_channel_id = ANY\(\$8::varchar\[\]\)/g)?.length, 2);
});

test("Activity: no second read when every thread parent is visible", async ({ seed }) => {
  const f = await fixture(seed);
  const calls: Call[] = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return { result: { rows: [emptyServingPage([f.publicParent.id, f.privateMember.id])] } };
    }) as never,
  });

  await getInboxItems(f.server.id, f.user.id, { filter: "unread" });
  await getInboxItems(f.server.id, f.user.id, { filter: "mentions" });

  assert.equal(calls.length, 2, "one RW read per request");
});

test("Activity totals: unread of threads below an invisible parent is taken out of the badge", async ({ seed }) => {
  const f = await fixture(seed);
  const calls: Call[] = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return {
        result: {
          rows: [
            { serverId: f.server.id, parentChannelId: null, unreadCount: 20 },
            { serverId: f.server.id, parentChannelId: f.publicParent.id, unreadCount: 3 },
            { serverId: f.server.id, parentChannelId: f.privateMember.id, unreadCount: 4 },
            { serverId: f.server.id, parentChannelId: f.privateLeft.id, unreadCount: 5 },
            { serverId: f.server.id, parentChannelId: f.archived.id, unreadCount: 6 },
          ],
        },
      };
    }) as never,
  });

  const totals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id);

  assert.equal(calls.length, 1, "the per-parent unread comes in the same round trip");
  assert.deepEqual(totals.get(f.server.id), { totalUnreadCount: 9, activeUnreadCount: 9 });
});

test("Activity totals: a badge with only visible thread parents is unchanged", async ({ seed }) => {
  const f = await fixture(seed);
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async () => ({
      result: {
        rows: [
          { serverId: f.server.id, parentChannelId: null, unreadCount: 7 },
          { serverId: f.server.id, parentChannelId: f.publicParent.id, unreadCount: 3 },
        ],
      },
    })) as never,
  });

  const totals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id);
  assert.deepEqual(totals.get(f.server.id), { totalUnreadCount: 7, activeUnreadCount: 7 });
});

test("Activity totals: readSeq per server comes from the same statement as the totals on both env (inline + narrow shadow override) and alternate (narrow 084)", async ({ seed }) => {
  const f = await fixture(seed);
  const other = await seed.server({ owner: f.user });
  const calls: Call[] = [];
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });
  setDefaultTraceTracer(tracer);

  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [], shadowMeta: getActiveShadowQueryMetadata() });
      return {
        result: {
          rows: [
            { arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 4, readSeq: null },
            { arm: "total", serverId: other.id, parentChannelId: null, unreadCount: 1, readSeq: null },
            { arm: "parent", serverId: f.server.id, parentChannelId: f.publicParent.id, unreadCount: 2, readSeq: null },
            // bigint arrives as a decimal string from pg
            { arm: "read_seq", serverId: f.server.id, parentChannelId: null, unreadCount: null, readSeq: "41" },
          ],
        },
      };
    }) as never,
  });

  // 1. Default target === "env": primary runs inline SQL; shadow metadata carries narrow 084 override + shadow_correlation_id.
  const reqSpan = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
  const envTotals = await runWithTraceSpan(
    reqSpan,
    () =>
      getActivityUnreadTotalsBatch([{ serverId: f.server.id }, { serverId: other.id }], f.user.id, {
        withReadSeq: true,
        traceQuery: createTraceDbQueryTracer("activity_unread_summary.loaded", { dbSystem: "risingwave" }),
      }),
    tracer,
  );
  reqSpan.end();

  assert.equal(calls.length, 1, "readSeq rides the totals round trip");
  assert.doesNotMatch(calls[0]!.text, /rw_activity_thread_parents_v1|rw_user_server_read_seq_v1/);
  assert.match(calls[0]!.text, /FROM rw_inbox_serving_v9 i[\s\S]*GROUP BY i\.server_id, i\.parent_channel_id/);
  assert.match(calls[0]!.text, /FROM rw_user_channel_read_cursors_v2 c\s+JOIN rw_channels ch ON ch\.id = c\.channel_id/);
  assert.equal(calls[0]!.shadowMeta?.primaryReadTarget, "env");
  assert.equal(calls[0]!.shadowMeta?.primarySqlVariant, "inline");
  assert.equal(calls[0]!.shadowMeta?.shadowSqlVariant, "narrow");
  assert.match(calls[0]!.shadowMeta?.shadowCorrelationId ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.match(calls[0]!.shadowMeta?.shadowQueryOverride?.text ?? "", /FROM rw_activity_thread_parents_v1 p/);
  assert.match(calls[0]!.shadowMeta?.shadowQueryOverride?.text ?? "", /r\.read_seq AS "readSeq"[\s\S]*FROM rw_user_server_read_seq_v1 r/);
  assert.deepEqual(calls[0]!.shadowMeta?.shadowQueryOverride?.values, calls[0]!.values);
  assert.deepEqual(envTotals.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4, readSeq: 41 }, "the read_seq row is not a total");
  assert.deepEqual(envTotals.get(other.id), { totalUnreadCount: 1, activeUnreadCount: 1, readSeq: 0 }, "no cursor row: readSeq 0");

  // Both db.query.finished (span event) and db.risingwave.activity_primary_read (standalone log event) carry the exact same shadow_correlation_id.
  const recordedSpan = sink.getAllSpans()[0]!;
  const dbEvent = recordedSpan.events.find((e) => e.name === "db.query.finished");
  assert.equal(dbEvent?.attrs?.shadow_correlation_id, calls[0]!.shadowMeta?.shadowCorrelationId);
  assert.equal(dbEvent?.attrs?.primary_sql_variant, "inline");
  const primaryLogEvents = sink.getAllLogEvents().filter((e) => e.name === "db.risingwave.activity_primary_read");
  assert.equal(primaryLogEvents.length, 1);
  assert.equal(primaryLogEvents[0]!.attrs?.shadow_correlation_id, calls[0]!.shadowMeta?.shadowCorrelationId);
  assert.equal(primaryLogEvents[0]!.attrs?.primary_sql_variant, "inline");
  assert.equal(primaryLogEvents[0]!.attrs?.rw_read_target, "env");
  assert.equal(primaryLogEvents[0]!.attrs?.primary_row_count, 4);

  // 2. target === "alternate": primary runs narrow 084 SQL directly without shadowQueryOverride.
  calls.length = 0;
  selectAlternateReadTarget();
  const altTotals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }, { serverId: other.id }], f.user.id, { withReadSeq: true });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.text, /FROM rw_activity_thread_parents_v1 p/);
  assert.match(calls[0]!.text, /r\.read_seq AS "readSeq"[\s\S]*FROM rw_user_server_read_seq_v1 r/);
  assert.doesNotMatch(calls[0]!.text, /rw_user_channel_read_cursors_v2/);
  assert.equal(calls[0]!.shadowMeta?.primaryReadTarget, "alternate");
  assert.equal(calls[0]!.shadowMeta?.primarySqlVariant, "narrow");
  assert.equal(calls[0]!.shadowMeta?.shadowSqlVariant, "narrow");
  assert.equal(calls[0]!.shadowMeta?.shadowQueryOverride, undefined);
  assert.deepEqual(altTotals.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4, readSeq: 41 });
  assert.deepEqual(altTotals.get(other.id), { totalUnreadCount: 1, activeUnreadCount: 1, readSeq: 0 });
});

test("Activity totals: without withReadSeq (the server-list summary) the statement has no readSeq arm", async ({ seed }) => {
  const f = await fixture(seed);
  const calls: Call[] = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [], shadowMeta: getActiveShadowQueryMetadata() });
      return { result: { rows: [{ arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 4, readSeq: null }] } };
    }) as never,
  });

  // On "env": inline parent arm, no read_seq arm; shadow override carries narrow parent arm, no read_seq arm.
  const envTotals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.text, /FROM rw_inbox_serving_v9 i/);
  assert.doesNotMatch(calls[0]!.text, /rw_user_server_read_seq_v1|rw_user_channel_read_cursors_v2/, "the summary does not pay the read_seq arm");
  assert.match(calls[0]!.shadowMeta?.shadowQueryOverride?.text ?? "", /FROM rw_activity_thread_parents_v1 p/);
  assert.doesNotMatch(calls[0]!.shadowMeta?.shadowQueryOverride?.text ?? "", /rw_user_server_read_seq_v1|rw_user_channel_read_cursors_v2/);
  assert.deepEqual(envTotals.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4 }, "no readSeq field without the option");

  // On "alternate": primary uses narrow parent arm, no read_seq arm.
  calls.length = 0;
  selectAlternateReadTarget();
  const altTotals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.text, /FROM rw_activity_thread_parents_v1 p/);
  assert.doesNotMatch(calls[0]!.text, /rw_user_server_read_seq_v1|rw_user_channel_read_cursors_v2/);
  assert.deepEqual(altTotals.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4 });
});

test("Activity totals: env bypasses 084 unconditionally while alternate falls back on missing 084 MVs for 60s (preserving shadowCorrelationId and emitting fallback events even on fallback failure) and never retries non-SQLSTATE/timeout/overload errors", async ({ seed }) => {
  const f = await fixture(seed);
  let clock = 10_000_000;
  const builtViews = new Set<string>();
  const calls: Call[] = [];
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });
  setDefaultTraceTracer(tracer);
  const rwNotFound = (relation: string) =>
    Object.assign(new Error(`Catalog error: table or source not found: ${relation}`), { code: "42704" });

  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    now: () => clock,
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [], shadowMeta: getActiveShadowQueryMetadata() });
      for (const view of [ACTIVITY_THREAD_PARENTS_VIEW, USER_SERVER_READ_SEQ_VIEW]) {
        if (new RegExp(`\\b${view}\\b`).test(text) && !builtViews.has(view)) {
          throw rwNotFound(view);
        }
      }
      return {
        result: {
          rows: [
            { arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 6, readSeq: null },
            { arm: "parent", serverId: f.server.id, parentChannelId: f.privateLeft.id, unreadCount: 2, readSeq: null },
            { arm: "read_seq", serverId: f.server.id, parentChannelId: null, unreadCount: null, readSeq: "77" },
          ],
        },
      };
    }) as never,
  });

  // 0. On "env" (Prod Cloud without 084): succeeds in ONE round-trip without probing 084 MVs.
  const onEnv = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, { withReadSeq: true });
  assert.deepEqual(onEnv.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4, readSeq: 77 });
  assert.equal(calls.length, 1, "env never probes 084 views on primary");
  assert.equal(calls[0]!.shadowMeta?.primarySqlVariant, "inline");
  assert.equal(calls[0]!.shadowMeta?.shadowSqlVariant, "narrow");
  calls.length = 0;

  // 1. Switch to "alternate" while neither 084 MV is built (e.g. staging standby): falls back to inline parent + inline read_seq,
  // preserving ONE shadowCorrelationId across all 3 attempts and emitting fallback trace + log events.
  selectAlternateReadTarget();
  const fallbackSpan = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
  const first = await runWithTraceSpan(
    fallbackSpan,
    () => getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, { withReadSeq: true }),
    tracer,
  );
  fallbackSpan.end();
  assert.deepEqual(first.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4, readSeq: 77 });
  assert.equal(calls.length, 3, "tries narrow parent, then narrow read_seq, then succeeds on inline fallback");
  assert.match(calls[2]!.text, /FROM rw_inbox_serving_v9 i[\s\S]*GROUP BY i\.server_id, i\.parent_channel_id/);
  assert.match(calls[2]!.text, /FROM rw_user_channel_read_cursors_v2 c\s+JOIN rw_channels ch ON ch\.id = c\.channel_id/);
  assert.equal(calls[2]!.shadowMeta?.primarySqlVariant, "fallback");
  const hoistedCorrId = calls[0]!.shadowMeta?.shadowCorrelationId;
  assert.ok(hoistedCorrId);
  assert.equal(calls[1]!.shadowMeta?.shadowCorrelationId, hoistedCorrId, "same shadowCorrelationId preserved across retry 1");
  assert.equal(calls[2]!.shadowMeta?.shadowCorrelationId, hoistedCorrId, "same shadowCorrelationId preserved across retry 2");

  const spanFallbackEvents = sink.getAllSpans()[0]!.events.filter((e) => e.name === "inbox.rw.activity_narrow_view_fallback");
  assert.equal(spanFallbackEvents.length, 1);
  assert.equal(spanFallbackEvents[0]!.attrs?.missing_views, `${ACTIVITY_THREAD_PARENTS_VIEW},${USER_SERVER_READ_SEQ_VIEW}`);
  assert.equal(spanFallbackEvents[0]!.attrs?.fallback_outcome, "success");
  assert.equal(spanFallbackEvents[0]!.attrs?.shadow_correlation_id, hoistedCorrId);

  const logFallbackEvents = sink.getAllLogEvents().filter((e) => e.name === "db.risingwave.activity_narrow_view_fallback");
  assert.equal(logFallbackEvents.length, 1);
  assert.equal(logFallbackEvents[0]!.attrs?.missing_views, `${ACTIVITY_THREAD_PARENTS_VIEW},${USER_SERVER_READ_SEQ_VIEW}`);
  assert.equal(logFallbackEvents[0]!.attrs?.rw_read_target, "alternate");
  assert.equal(logFallbackEvents[0]!.attrs?.fallback_outcome, "success");
  assert.equal(logFallbackEvents[0]!.attrs?.shadow_correlation_id, hoistedCorrId);

  // 2. Within the 60s memo window on "alternate": straight to inline arms in one round-trip ("fallback"), no duplicate fallback event.
  calls.length = 0;
  clock += 30_000;
  await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, { withReadSeq: true });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0]!.text, /rw_activity_thread_parents_v1|rw_user_server_read_seq_v1/);
  assert.equal(calls[0]!.shadowMeta?.primarySqlVariant, "fallback");
  assert.equal(
    sink.getAllLogEvents().filter((e) => e.name === "db.risingwave.activity_narrow_view_fallback").length,
    1,
    "remembered fallback within 60s does not re-emit fallback transition events",
  );

  // 3. Once both MVs are built and the 60s memo expires on "alternate": returns to the narrow MVs in one round-trip ("narrow").
  builtViews.add(ACTIVITY_THREAD_PARENTS_VIEW);
  builtViews.add(USER_SERVER_READ_SEQ_VIEW);
  calls.length = 0;
  clock += 30_001;
  await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, { withReadSeq: true });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.text, /FROM rw_activity_thread_parents_v1 p/);
  assert.match(calls[0]!.text, /FROM rw_user_server_read_seq_v1 r/);
  assert.equal(calls[0]!.shadowMeta?.primarySqlVariant, "narrow");

  // 4. Instant rollback to "env" even when 084 does not exist on "env": 1 round-trip, 0 errors.
  builtViews.clear();
  __testRisingWaveReadTarget.set("env");
  calls.length = 0;
  const rolledBack = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, { withReadSeq: true });
  assert.deepEqual(rolledBack.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4, readSeq: 77 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.shadowMeta?.primarySqlVariant, "inline");
  assert.equal(calls[0]!.shadowMeta?.shadowSqlVariant, "narrow");

  // 5. Errors mentioning a narrow view name + "not found" WITHOUT SQLSTATE in {"42P01", "42704"}
  // (e.g. code === undefined or code === "XX000" during RW recovery) must NEVER trigger fallback or poison the 60s memo.
  selectAlternateReadTarget();
  clock += 60_001;
  for (const recoveryErr of [
    new Error(`table or source not found: ${ACTIVITY_THREAD_PARENTS_VIEW}`),
    Object.assign(new Error(`recovery actor not found while reading ${ACTIVITY_THREAD_PARENTS_VIEW}`), { code: "XX000" }),
  ]) {
    const recoveryCalls: Call[] = [];
    __testRisingWaveInbox.set({
      query: (async (_pool: unknown, text: string, values?: unknown[]) => {
        recoveryCalls.push({ text, values: values ?? [], shadowMeta: getActiveShadowQueryMetadata() });
        throw recoveryErr;
      }) as never,
    });
    await assert.rejects(
      getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, { withReadSeq: true }),
      (err: unknown) => err === recoveryErr || (err as { cause?: unknown })?.cause === recoveryErr,
    );
    assert.equal(recoveryCalls.length, 1, "must not retry on non-42P01/42704 error");
    assert.match(recoveryCalls[0]!.text, /FROM rw_activity_thread_parents_v1 p/, "memo was not poisoned by prior error");
  }

  // 6. If 42P01/42704 triggers a fallback transition and the fallback retry itself errors (e.g. 57014 timeout),
  // db.risingwave.activity_narrow_view_fallback is STILL emitted with fallback_outcome="error" and matching shadow_correlation_id.
  const failRetryCalls: Call[] = [];
  __testRisingWaveInbox.set({
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      failRetryCalls.push({ text, values: values ?? [], shadowMeta: getActiveShadowQueryMetadata() });
      if (new RegExp(`\\b${ACTIVITY_THREAD_PARENTS_VIEW}\\b`).test(text)) {
        throw Object.assign(new Error(`relation "${ACTIVITY_THREAD_PARENTS_VIEW}" does not exist`), { code: "42P01" });
      }
      throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    }) as never,
  });
  await assert.rejects(
    getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, { withReadSeq: true }),
    /statement timeout/,
  );
  assert.equal(failRetryCalls.length, 2, "narrow attempt hit 42P01, fallback attempt hit 57014 and stopped");
  const failedRetryCorrId = failRetryCalls[0]!.shadowMeta?.shadowCorrelationId;
  assert.ok(failedRetryCorrId);
  assert.equal(failRetryCalls[1]!.shadowMeta?.shadowCorrelationId, failedRetryCorrId);
  const errFallbackLog = sink
    .getAllLogEvents()
    .find((e) => e.name === "db.risingwave.activity_narrow_view_fallback" && e.attrs?.shadow_correlation_id === failedRetryCorrId);
  assert.ok(errFallbackLog, "fallback transition event is preserved even when the fallback query fails");
  assert.equal(errFallbackLog.attrs?.missing_views, ACTIVITY_THREAD_PARENTS_VIEW);
  assert.equal(errFallbackLog.attrs?.fallback_outcome, "error");
  const errPrimaryLog = sink
    .getAllLogEvents()
    .find((e) => e.name === "db.risingwave.activity_primary_read" && e.attrs?.shadow_correlation_id === failedRetryCorrId);
  assert.ok(errPrimaryLog);
  assert.equal(errPrimaryLog.attrs?.outcome, "error");
  assert.equal(errPrimaryLog.attrs?.primary_sql_variant, "fallback");

  // 7. Statement timeouts (57014) and overload errors on "alternate" must never trigger a retry.
  clock += 60_001;
  let attempts = 0;
  __testRisingWaveInbox.set({
    query: (async () => {
      attempts += 1;
      throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    }) as never,
  });
  await assert.rejects(
    getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, { withReadSeq: true }),
    /statement timeout/,
  );
  assert.equal(attempts, 1);

  attempts = 0;
  __testRisingWaveInbox.set({
    query: (async () => {
      attempts += 1;
      throw new RisingWaveOverloadedError(new Error("pool timeout"));
    }) as never,
  });
  await assert.rejects(
    getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, { withReadSeq: true }),
    RisingWaveOverloadedError,
  );
  assert.equal(attempts, 1);
});

test("Activity totals: atomic { pool, target } selection pins target across mid-flight flips so an env pool read never runs 084 SQL or poisons alternate:*", async ({ seed }) => {
  const f = await fixture(seed);
  process.env.RISINGWAVE_DATABASE_URL = "postgres://env-cloud-host:4566/dev";
  process.env.RISINGWAVE_ALTERNATE_DATABASE_URL = "postgres://alternate-selfhosted-host:4566/dev";
  __testRisingWaveReadTarget.set("env");

  const { pool: envPool, target: initialEnvTarget } = getRisingWavePoolWithTarget();
  assert.ok(envPool);
  assert.equal(initialEnvTarget, "env");
  __testRisingWaveReadTarget.set("alternate");
  const { pool: alternatePool, target: initialAltTarget } = getRisingWavePoolWithTarget();
  assert.ok(alternatePool);
  assert.equal(initialAltTarget, "alternate");
  assert.notEqual(envPool, alternatePool);

  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
  const calls: Call[] = [];

  // Do NOT mock getPool: let getActivityUnreadTotalsBatch call the real getRisingWavePoolWithTarget().
  // Simulate Cloud ("env") missing 084 views (42P01) while self-hosted ("alternate") has them built.
  __testRisingWaveInbox.set({
    query: (async (pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ pool, text, values: values ?? [], shadowMeta: getActiveShadowQueryMetadata() });
      const connStr = (pool as { options?: { connectionString?: string } } | null)?.options?.connectionString ?? "";
      if (connStr.includes("env-cloud-host") && /rw_activity_thread_parents_v1|rw_user_server_read_seq_v1/.test(text)) {
        throw Object.assign(new Error('relation "rw_activity_thread_parents_v1" does not exist'), { code: "42P01" });
      }
      return {
        result: {
          rows: [
            { arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 5, readSeq: null },
            { arm: "read_seq", serverId: f.server.id, parentChannelId: null, unreadCount: null, readSeq: "88" },
          ],
        },
      };
    }) as never,
  });

  // 1. Start on "env", then flip currentRisingWaveReadTarget() -> "alternate" across an await
  // BEFORE work() builds/executes the query. Because { pool, target } was selected atomically,
  // the read on activeEnvPool MUST stay on inline SQL, pin primaryReadTarget="env", and NEVER poison alternate:*.
  __testRisingWaveReadTarget.set("env");
  const activeEnvPool = getRisingWavePoolWithTarget().pool;
  assert.ok(activeEnvPool);
  assert.notEqual(activeEnvPool, envPool, "switching back creates a fresh env pool after retiring the previous one");
  const envRead = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, {
    withReadSeq: true,
    traceQuery: async (_name, work) => {
      await Promise.resolve();
      __testRisingWaveReadTarget.set("alternate");
      assert.equal(currentRisingWaveReadTarget(), "alternate");
      return work();
    },
  });
  assert.deepEqual(envRead.get(f.server.id), { totalUnreadCount: 5, activeUnreadCount: 5, readSeq: 88 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.pool, activeEnvPool);
  assert.doesNotMatch(calls[0]!.text, /rw_activity_thread_parents_v1|rw_user_server_read_seq_v1/);
  assert.equal(calls[0]!.shadowMeta?.primaryReadTarget, "env");
  assert.equal(calls[0]!.shadowMeta?.primarySqlVariant, "inline");
  assert.equal(calls[0]!.shadowMeta?.shadowSqlVariant, "narrow");
  assert.match(calls[0]!.shadowMeta?.shadowQueryOverride?.text ?? "", /FROM rw_activity_thread_parents_v1 p/);

  // 2. Subsequent read on "alternate" uses activeAltPool and runs narrow 084 SQL on the first try
  // (proving alternate:* was NOT falsely poisoned as missing). Also flip back to "env" across an await
  // mid-flight to verify the reverse direction stays pinned to "alternate".
  calls.length = 0;
  const activeAltPool = getRisingWavePoolWithTarget().pool;
  assert.ok(activeAltPool);
  assert.notEqual(activeAltPool, alternatePool);
  const altRead = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, {
    withReadSeq: true,
    traceQuery: async (_name, work) => {
      await Promise.resolve();
      __testRisingWaveReadTarget.set("env");
      assert.equal(currentRisingWaveReadTarget(), "env");
      return work();
    },
  });
  assert.deepEqual(altRead.get(f.server.id), { totalUnreadCount: 5, activeUnreadCount: 5, readSeq: 88 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.pool, activeAltPool);
  assert.match(calls[0]!.text, /FROM rw_activity_thread_parents_v1 p/);
  assert.match(calls[0]!.text, /FROM rw_user_server_read_seq_v1 r/);
  assert.equal(calls[0]!.shadowMeta?.primaryReadTarget, "alternate");
  assert.equal(calls[0]!.shadowMeta?.primarySqlVariant, "narrow");
  assert.equal(calls[0]!.shadowMeta?.shadowQueryOverride, undefined);

  const primaryLogs = sink.getAllLogEvents().filter((e) => e.name === "db.risingwave.activity_primary_read");
  assert.equal(primaryLogs.length, 2);
  assert.equal(primaryLogs[0]!.attrs?.rw_read_target, "env");
  assert.equal(primaryLogs[0]!.attrs?.primary_sql_variant, "inline");
  assert.equal(primaryLogs[1]!.attrs?.rw_read_target, "alternate");
  assert.equal(primaryLogs[1]!.attrs?.primary_sql_variant, "narrow");
  assert.equal(
    sink.getAllLogEvents().filter((e) => e.name === "db.risingwave.activity_narrow_view_fallback").length,
    0,
  );
});

test("Activity totals: with a trigger, the same statement reads whether its snapshot counts the message (badge)", async ({ seed }) => {
  const f = await fixture(seed);
  const other = await seed.server({ owner: f.user });
  const target = f.privateMember.id;
  const calls: Call[] = [];
  let triggerRows: Array<Record<string, unknown>> = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [], shadowMeta: getActiveShadowQueryMetadata() });
      return {
        result: {
          rows: [
            { arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 4, readSeq: null },
            { arm: "total", serverId: other.id, parentChannelId: null, unreadCount: 1, readSeq: null },
            { arm: "read_seq", serverId: f.server.id, parentChannelId: null, unreadCount: null, readSeq: "41" },
            ...triggerRows,
          ],
        },
      };
    }) as never,
  });
  const read = () => getActivityUnreadTotalsBatch([{ serverId: f.server.id }, { serverId: other.id }], f.user.id, {
    withReadSeq: true,
    trigger: { serverId: f.server.id, targetId: target, seq: 100 },
  });

  triggerRows = [
    { arm: "trigger_latest", serverId: null, parentChannelId: null, unreadCount: null, readSeq: "99" },
    { arm: "trigger_row", serverId: null, parentChannelId: null, unreadCount: null, readSeq: "95" },
  ];
  const behind = await read();
  assert.equal(calls.length, 1, "one statement: the trigger rides the totals round trip");
  assert.match(calls[0]!.text, /t\.server_id IN \(\$2, \$3\)/);
  assert.match(calls[0]!.text, /i\.server_id IN \(\$2, \$3\)/);
  assert.match(calls[0]!.text, /ch\.server_id IN \(\$2, \$3\)/);
  assert.match(calls[0]!.shadowMeta?.shadowQueryOverride?.text ?? "", /p\.server_id IN \(\$2, \$3\)/);
  assert.match(calls[0]!.shadowMeta?.shadowQueryOverride?.text ?? "", /r\.server_id IN \(\$2, \$3\)/);
  assert.match(calls[0]!.text, /'trigger_latest' AS "arm"[\s\S]*FROM rw_target_latest_v4 tl\s+WHERE tl\.target_id = \$4/);
  assert.match(calls[0]!.text, /'trigger_row' AS "arm"[\s\S]*AND i\.server_id = \$5\s+AND COALESCE\(i\.thread_channel_id, i\.channel_id\) = \$4\s+AND \(i\.kind IN/);
  assert.deepEqual(calls[0]!.values, [f.user.id, f.server.id, other.id, target, f.server.id]);
  assert.deepEqual(calls[0]!.shadowMeta?.shadowQueryOverride?.values, calls[0]!.values);
  assert.deepEqual(behind.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4, readSeq: 41, trigger: { targetLatestSeq: 99, rowLastReadSeq: 95, rowExcluded: false } }, "trigger rows are neither totals nor readSeq");
  assert.deepEqual(behind.get(other.id), { totalUnreadCount: 1, activeUnreadCount: 1, readSeq: 0 }, "only the trigger's server reports it");

  triggerRows = [];
  const nothing = await read();
  assert.deepEqual(nothing.get(f.server.id)?.trigger, { targetLatestSeq: null, rowLastReadSeq: null, rowExcluded: false }, "no chain row, no Activity row");

  calls.length = 0;
  await getActivityUnreadTotalsBatch([{ serverId: other.id }], f.user.id, { withReadSeq: true, trigger: { serverId: f.server.id, targetId: target, seq: 100 } });
  assert.doesNotMatch(calls[0].text, /trigger_latest/, "a trigger on a server not asked for is not read");
  assert.deepEqual(calls[0].values.length, 2);
});

test("Activity totals: a trigger on a mention-only row, or below a parent the receiver cannot see, is excluded, not unknown", async ({ seed }) => {
  const f = await fixture(seed);
  const calls: Call[] = [];
  let triggerRows: Array<Record<string, unknown>> = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return {
        result: {
          rows: [
            { arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 4, readSeq: null, mentionOnly: null },
            { arm: "trigger_latest", serverId: null, parentChannelId: null, unreadCount: null, readSeq: "99", mentionOnly: null },
            ...triggerRows,
          ],
        },
      };
    }) as never,
  });
  const read = (targetId: string) => getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, {
    withReadSeq: true,
    trigger: { serverId: f.server.id, targetId, seq: 100 },
  });
  const row = (fields: { parentChannelId?: string | null; mentionOnly: boolean; readSeq?: string }) => ({
    arm: "trigger_row", serverId: null, unreadCount: null, parentChannelId: fields.parentChannelId ?? null, readSeq: fields.readSeq ?? "50", mentionOnly: fields.mentionOnly,
  });

  // An @mention in a public channel the receiver is not in: the row exists, mention-only.
  triggerRows = [row({ mentionOnly: true })];
  const mentionOnly = await read(f.publicParent.id);
  assert.doesNotMatch(calls[0].text, /'trigger_row'[\s\S]*NOT i\.mention_only[\s\S]*$/, "the trigger arm returns mention-only rows");
  assert.match(calls[0].text, /i\.mention_only AS "mentionOnly"/);
  assert.equal((calls[0].text.match(/AS "mentionOnly"/g) ?? []).length, 5, "every arm has the column (one shape)");
  assert.deepEqual(mentionOnly.get(f.server.id)?.trigger, { targetLatestSeq: 99, rowLastReadSeq: null, rowExcluded: true });
  assert.equal(mentionOnly.get(f.server.id)?.totalUnreadCount, 4, "the totals are untouched");

  // A thread below a private channel the receiver left: the totals would take it back out.
  const thread = "00000000-0000-4000-8000-0000000000b1";
  triggerRows = [row({ parentChannelId: f.privateLeft.id, mentionOnly: false })];
  const hidden = await read(thread);
  assert.deepEqual(hidden.get(f.server.id)?.trigger, { targetLatestSeq: 99, rowLastReadSeq: null, rowExcluded: true }, "checked even with no parent row (no unread yet)");

  // Below a parent the receiver is in: counted as usual.
  triggerRows = [row({ parentChannelId: f.privateMember.id, mentionOnly: false })];
  const visible = await read(thread);
  assert.deepEqual(visible.get(f.server.id)?.trigger, { targetLatestSeq: 99, rowLastReadSeq: 50, rowExcluded: false });

  // Below an archived parent: hidden too.
  triggerRows = [row({ parentChannelId: f.archived.id, mentionOnly: false })];
  assert.equal((await read(thread)).get(f.server.id)?.trigger?.rowExcluded, true);
});
