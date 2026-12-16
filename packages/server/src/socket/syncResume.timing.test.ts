// server.socket.sync_resume carries how long the resume took (duration_ms) and
// how long its query took (query_ms), on success and on failure, so a deploy's
// reconnect wave can be read in time and not only in rows. A failure also
// says which step failed and the codes from its cause chain (drizzle wraps the
// pg error), never its message.
import assert from "node:assert/strict";
import { vi } from "vitest";

const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
const sync = vi.fn();

vi.mock("../tracing/semanticTrace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tracing/semanticTrace")>()),
  recordTraceEvent: (name: string, attrs: Record<string, unknown>) => { events.push({ name, attrs }); },
}));
vi.mock("../services/messageService", () => ({
  syncMessagesWithHorizon: (...args: unknown[]) => sync(...args),
  withStorageConversationContexts: async (messages: unknown[]) => messages,
}));
// This file sends no refreshIds; the real module imports routes/messages, which needs the full messageService.
vi.mock("../services/syncResumeRefresh", () => ({ readSyncResumeRefresh: async () => null }));
vi.mock("../services/personalMessageVisibility", () => ({ personalTimelineWireRows: async (rows: unknown[]) => rows }));
vi.mock("../services/quoteReplyService", () => ({ attachResolvedInlineQuotesForViewer: async (messages: unknown[]) => messages }));
vi.mock("../services/planService", () => ({ getServerPlan: async () => "free", getHistoryCutoff: () => null }));
vi.mock("../metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../metrics")>()),
  observeSyncResumeReplay: () => {},
  syncResumeTotal: { labels: () => ({ inc: () => {} }) },
}));

const { attachSyncHandlers } = await import("./syncResume");

function resumeOnce(context: { clientKind?: unknown } = {}): Promise<void> {
  const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
  const socket = { connected: true, emit: () => true, on: (event: string, fn: (...args: unknown[]) => Promise<void>) => { handlers.set(event, fn); } };
  attachSyncHandlers(socket as never, { userId: "u1", serverId: "s1", ...context });
  return handlers.get("sync:resume")!({ lastSeq: 10 });
}

async function quietly(work: () => Promise<void>): Promise<void> {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await work();
  } finally {
    quiet.mockRestore();
  }
}

const lastEvent = () => events.filter((event) => event.name === "server.socket.sync_resume").at(-1)!.attrs;

test("an answered resume records its total time and its query time", async () => {
  sync.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { messages: [{ seq: 11 }, { seq: 9 }], lateCount: 1, horizonReset: false, snapshotXidSpan: null, horizon: null };
  });
  await resumeOnce();
  const attrs = lastEvent();
  assert.equal(attrs.outcome, "ok");
  assert.equal(typeof attrs.duration_ms, "number");
  assert.equal(typeof attrs.query_ms, "number");
  assert.ok((attrs.query_ms as number) >= 25, `query_ms ${attrs.query_ms}`);
  assert.ok((attrs.duration_ms as number) >= (attrs.query_ms as number));
});

test("a failed query records the total time, its step and the codes from the cause chain, and no query time", async () => {
  // What drizzle throws: a bare Error whose cause is the pg error.
  const pgError = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
  sync.mockImplementationOnce(async () => { throw new Error("Failed query: select ...", { cause: pgError }); });
  await quietly(resumeOnce);
  const attrs = lastEvent();
  assert.equal(attrs.outcome, "error");
  assert.equal(typeof attrs.duration_ms, "number");
  assert.equal("query_ms" in attrs, false);
  assert.equal(attrs.failed_stage, "query");
  assert.equal(attrs.sqlstate, "57014");
  assert.equal(attrs.error_class, "Error");
  assert.ok(!JSON.stringify(attrs).includes("canceling"), "the message never rides on the event");
});

test("a connection error deep in the chain is its error_code", async () => {
  sync.mockImplementationOnce(async () => {
    throw new Error("Failed query", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  });
  await quietly(resumeOnce);
  assert.equal(lastEvent().error_code, "ECONNRESET");
  assert.equal(lastEvent().sqlstate, "none");
});

test("a free-text code is not carried", async () => {
  sync.mockImplementationOnce(async () => { throw Object.assign(new Error("x"), { code: "some free text" }); });
  await quietly(resumeOnce);
  assert.equal(lastEvent().error_code, "none");
  assert.equal(lastEvent().sqlstate, "none");
});

// To find who a slow resume concentrates on: who resumed (the exporting sinks
// turn user_id into trace_user_id and server_id into server_id_hash), the
// pre-query's joint-id count, the main statement's own time and the global max
// seq read just before it (with its distance from last_seq), from the read.
test("an answered resume carries who resumed, the joint-id count, the statement time and the seq gap", async () => {
  sync.mockImplementationOnce(async (...args: unknown[]) => {
    const options = args[7] as { trace?: { jointIdsCount?: number; statementMs?: number; maxSeqAtStart?: number } };
    options.trace!.jointIdsCount = 42;
    options.trace!.statementMs = 17;
    options.trace!.maxSeqAtStart = 34_510;
    return { messages: [], lateCount: 0, horizonReset: false, snapshotXidSpan: null, horizon: null };
  });
  await resumeOnce();
  const attrs = lastEvent();
  assert.equal(attrs.outcome, "ok");
  assert.equal(attrs.user_id, "u1");
  assert.equal(attrs.server_id, "s1");
  assert.equal(attrs.last_seq, 10);
  assert.equal(attrs.joint_ids_count, 42);
  assert.equal(attrs.statement_ms, 17);
  assert.equal(attrs.max_seq_at_start, 34_510);
  assert.equal(attrs.seq_gap, 34_500);
});

// #proj-o11y:#73: where the time went, and what the late arm's cost follows.
test("an answered resume carries its phase times, late candidates, horizon age and cursor age", async () => {
  sync.mockImplementationOnce(async (...args: unknown[]) => {
    const options = args[7] as { trace?: Record<string, number> };
    Object.assign(options.trace!, { preStatementMs: 4, statementMs: 9, lateCandidates: 190_000, horizonAgeXids: 14_000_000, cursorAgeS: 3_600 });
    return { messages: [], lateCount: 0, horizonReset: false, snapshotXidSpan: null, horizon: null };
  });
  await resumeOnce();
  const attrs = lastEvent();
  assert.equal(attrs.outcome, "ok");
  assert.equal(attrs.pre_statement_ms, 4);
  assert.equal(attrs.late_candidates, 190_000);
  assert.equal(attrs.horizon_age_xids, 14_000_000);
  assert.equal(attrs.cursor_age_s, 3_600);
  for (const phase of ["plan_ms", "gate_ms", "context_ms"]) assert.equal(typeof attrs[phase], "number", phase);
  // The mocked plan has no history window.
  assert.equal("history_cutoff_days" in attrs, false);
});

test("a statement timeout still carries what the read measured before it failed", async () => {
  sync.mockImplementationOnce(async (...args: unknown[]) => {
    const options = args[7] as { trace?: { jointIdsCount?: number; statementMs?: number; maxSeqAtStart?: number } };
    options.trace!.jointIdsCount = 3;
    options.trace!.statementMs = 15_002;
    options.trace!.maxSeqAtStart = 25_000;
    throw new Error("Failed query", { cause: Object.assign(new Error("canceling statement"), { code: "57014" }) });
  });
  await quietly(resumeOnce);
  const attrs = lastEvent();
  assert.equal(attrs.outcome, "error");
  assert.equal(attrs.sqlstate, "57014");
  assert.equal(attrs.user_id, "u1");
  assert.equal(attrs.server_id, "s1");
  assert.equal(attrs.joint_ids_count, 3);
  assert.equal(attrs.statement_ms, 15_002);
  assert.equal(attrs.max_seq_at_start, 25_000);
  assert.equal(attrs.seq_gap, 24_990);
});

test("a read that failed before its statement leaves the counts out", async () => {
  sync.mockImplementationOnce(async () => { throw new Error("before the statement"); });
  await quietly(resumeOnce);
  const attrs = lastEvent();
  assert.equal("joint_ids_count" in attrs, false);
  assert.equal("statement_ms" in attrs, false);
  assert.equal("max_seq_at_start" in attrs, false);
  assert.equal("seq_gap" in attrs, false);
  assert.equal("late_candidates" in attrs, false);
  assert.equal("cursor_age_s" in attrs, false);
  assert.equal("context_ms" in attrs, false);
  assert.equal(attrs.user_id, "u1");
});

test("a max seq the read could not get is left out, and the rest still rides", async () => {
  sync.mockImplementationOnce(async (...args: unknown[]) => {
    const options = args[7] as { trace?: { statementMs?: number } };
    options.trace!.statementMs = 9;
    return { messages: [], lateCount: 0, horizonReset: false, snapshotXidSpan: null, horizon: null };
  });
  await resumeOnce();
  const attrs = lastEvent();
  assert.equal(attrs.outcome, "ok");
  assert.equal(attrs.statement_ms, 9);
  assert.equal("max_seq_at_start" in attrs, false);
  assert.equal("seq_gap" in attrs, false);
});

// #proj-o11y:#61: which client resumed (the socket's clientKind), on every
// event, answered or failed; a kind the server does not know is "other".
test("every resume event carries the socket's client kind; an unknown or missing one is other", async () => {
  const answered = async () => ({ messages: [], lateCount: 0, horizonReset: false, snapshotXidSpan: null, snapshotMaxSeq: null, horizon: null });
  for (const kind of ["web", "desktop", "mobile", "cli"]) {
    sync.mockImplementationOnce(answered);
    await resumeOnce({ clientKind: kind });
    assert.equal(lastEvent().client_kind, kind);
  }
  sync.mockImplementationOnce(answered);
  await resumeOnce({ clientKind: "toaster" });
  assert.equal(lastEvent().client_kind, "other");
  sync.mockImplementationOnce(answered);
  await resumeOnce();
  assert.equal(lastEvent().client_kind, "other");

  sync.mockImplementationOnce(async () => { throw new Error("boom"); });
  await quietly(() => resumeOnce({ clientKind: "desktop" }));
  assert.equal(lastEvent().outcome, "error");
  assert.equal(lastEvent().client_kind, "desktop");
  assert.equal(lastEvent().bounded, false);
  assert.equal("bounded_admit" in lastEvent(), false, "no catchUp, no sinceHorizon: not admitted");
});
