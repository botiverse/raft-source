// #22 part 5 (docs/contracts/worker-holdings.md): a Worker's holdings, stored.
// Who holds what is the server's record, replaced from each snapshot (the
// resync source); the events are the timeline: each row is of its own
// conversation (a `delegated` / `undelegated` its holding's, every other
// event the launch's start's). An end leaves its record in each full
// conversation the record says it held, an undelegate in the one given back,
// and the timeline shows a viewer only the conversations they read.
// No Postgres: a recording executor (unique by launch and seq, as the table),
// the launch's stored holdings and its record by seam.
import assert from "node:assert/strict";
import { WORKER_EVENTS_PROTOCOL_VERSION, type WorkerHolding } from "@botiverse/raft-shared";
import { workerRowsForViewer } from "./workerHoldingsView";
import {
  heldAtEnd,
  heldFromEvents,
  heldSinceMs,
  ingestWorkerEvents,
  recentForViewer,
  timelineForViewer,
  timelineStartObjects,
  workerEndReportOf,
  type UntakenEndReportRow,
  type LaunchHoldingEvent,
  type WorkerConversation,
  type WorkerEventsIngestDeps,
  type WorkerTimelineRow,
} from "./workerEventsService";

const LAUNCH = "worker-w1-5f0c1d2e-0000-4000-8000-000000000001";
const NOW = Date.parse("2026-11-27T10:00:01.000Z");
const event = (agentId: string, seq: number, kind: string, data: unknown, ageMs = 0) => ({ agentId, launchId: LAUNCH, worker: "w1", seq, at: "2026-11-27T10:00:00.000Z", ageMs, kind, data });
const handedOut = (seq: number, object = "#eng:#7") => event("agent-1", seq, "handed_out", { object, objectKind: "task", runtime: "claude" });
const full = (object: string, objectKind: "task" | "thread" = "thread"): WorkerHolding => ({ mode: "full", object, objectKind });
const post = (object: string): WorkerHolding => ({ mode: "post", object });
const ended = (seq: number) => event("agent-1", seq, "ended", { reason: "done", handedBack: 0, durationMs: 60_000 });
const delivered = (seq: number) => event("agent-1", seq, "delivered", { messageId: `m-${seq}`, sender: "human", via: "queued" });
const allowed = new Map([["agent-1", { id: "agent-1", serverId: "server-1" }]]);
/** Each object resolves to a channel of its name; the agent can't view `#secret…`. */
const conversationOf = (object: string): WorkerConversation => ({ channelId: `ch:${object}`, parentMessageId: null, taskId: null });

function harness(options: { stored?: LaunchHoldingEvent[]; record?: WorkerHolding[] | null } = {}) {
  const rows = new Map<number, Record<string, unknown>>();
  const records: Array<{ channelId: string; content: string }> = [];
  const plans: Array<{ kind: string; channelId: string | null; heldMs?: number | null }> = [];
  /** Whether each ended plan may carry the Worker's note. */
  const notes: boolean[] = [];
  const resolved: string[] = [];
  const insert = () => ({
    values: (values: Record<string, unknown> | Array<Record<string, unknown>>) => ({
      onConflictDoNothing: () => ({
        returning: async () => {
          // As the table's unique (agent, launch, seq): a resend writes nothing.
          const fresh = (Array.isArray(values) ? values : [values]).filter((row) => !rows.has(row.seq as number));
          for (const row of fresh) rows.set(row.seq as number, row);
          return fresh.map((row) => ({ id: `row-${row.seq}` }));
        },
      }),
    }),
  });
  const executor = { insert, transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ insert }) };
  const deps: WorkerEventsIngestDeps = {
    executor: executor as never,
    privacy: false,
    storedHoldings: async () => (options.stored ?? []).map((each) => ({ ...each })),
    ...(options.record !== undefined ? { holdingsRecord: async () => options.record ?? null } : {}),
    resolveConversation: async (_serverId, _agentId, object) => {
      resolved.push(object);
      return conversationOf(object);
    },
    agentCanView: async (_agent, channelId) => !channelId.startsWith("ch:#secret"),
    endedRecord: {
      plan: async ({ conversation, endingNote }) => {
        notes.push(endingNote);
        plans.push({ kind: "ended", channelId: conversation?.channelId ?? null });
        return conversation ? { channelId: conversation.channelId, content: "ended", agentId: "agent-1" } : "no_conversation";
      },
      planUndelegated: async ({ conversation, heldMs }) => {
        plans.push({ kind: "undelegated", channelId: conversation?.channelId ?? null, heldMs });
        return conversation ? { channelId: conversation.channelId, content: "undelegated", agentId: "agent-1" } : "no_conversation";
      },
      write: async (_tx, plan) => {
        records.push({ channelId: plan.channelId, content: plan.content });
        return { id: `message-${records.length}` };
      },
      publish: async () => {},
    },
  };
  const ingest = (events: unknown[], endingNote = false) => ingestWorkerEvents({ protocolVersion: WORKER_EVENTS_PROTOCOL_VERSION, events }, allowed, NOW, { ...deps, endingNote });
  /** The rows written, by seq: [seq, kind, channel]. */
  const channels = () => [...rows.values()].sort((a, b) => (a.seq as number) - (b.seq as number)).map((row) => [row.seq, row.kind, row.channelId]);
  return { rows, records, plans, notes, resolved, ingest, channels };
}

test("today's daemon (one handed_out, no holding events, its record its one object or none): rows of its one conversation, one ended record there, as before", async () => {
  for (const record of [undefined, [full("#eng:#7", "task")]]) {
    const h = harness({ record });
    const result = await h.ingest([handedOut(1), delivered(2), ended(3)]);
    assert.deepEqual(h.channels(), [[1, "handed_out", "ch:#eng:#7"], [2, "delivered", "ch:#eng:#7"], [3, "ended", "ch:#eng:#7"]]);
    assert.deepEqual(h.resolved, ["#eng:#7"], "resolved once");
    assert.deepEqual(h.plans, [{ kind: "ended", channelId: "ch:#eng:#7" }]);
    assert.deepEqual(h.records.map((each) => each.channelId), ["ch:#eng:#7"]);
    assert.equal(result!.records, 1);
  }
});

test("two holdings: each delegated / undelegated row is of its own conversation, every other row the start's; the end leaves a record in each full one the record says it held", async () => {
  const h = harness({ record: [full("#eng:#7", "task"), full("#eng:5be3e1aa"), post("#announcements"), full("#secret:aaaa1111")] });
  const result = await h.ingest([
    handedOut(1),
    event("agent-1", 2, "delegated", full("#eng:5be3e1aa")),
    event("agent-1", 3, "delegated", post("#announcements")),
    delivered(4),
    // A conversation the agent can't view: kept with none (read by no one), and no record.
    event("agent-1", 5, "delegated", full("#secret:aaaa1111")),
    ended(6),
  ]);
  assert.deepEqual(h.channels().map(([seq, , channelId]) => [seq, channelId]), [[1, "ch:#eng:#7"], [2, "ch:#eng:5be3e1aa"], [3, "ch:#announcements"], [4, "ch:#eng:#7"], [5, null], [6, "ch:#eng:#7"]]);
  assert.deepEqual(h.plans, [{ kind: "ended", channelId: "ch:#eng:#7" }, { kind: "ended", channelId: "ch:#eng:5be3e1aa" }, { kind: "ended", channelId: null }]);
  assert.deepEqual(h.records.map((each) => each.channelId), ["ch:#eng:#7", "ch:#eng:5be3e1aa"]);
  assert.deepEqual([result!.stored, result!.records, result!.recordSkips], [6, 2, ["no_conversation"]]);
});

test("the record, not the events, says where the end posts: replaced from the snapshot, a lost or extra event changes nothing", async () => {
  // The events say #eng:5be3e1aa was given back; the record (the last snapshot) says it is still held: the record wins.
  const kept = harness({ record: [full("#eng:#7", "task"), full("#eng:5be3e1aa")] });
  await kept.ingest([handedOut(1), event("agent-1", 2, "delegated", full("#eng:5be3e1aa")), event("agent-1", 3, "undelegated", full("#eng:5be3e1aa")), ended(4)]);
  assert.deepEqual(kept.records.map((each) => each.channelId), ["ch:#eng:5be3e1aa", "ch:#eng:#7", "ch:#eng:5be3e1aa"], "the undelegate's record, then the end's two");
  // No event of a delegate came (a gap): the record names it all the same.
  const gap = harness({ record: [full("#eng:#7", "task"), full("#eng:#8", "task")] });
  await gap.ingest([handedOut(1), ended(9)]);
  assert.deepEqual(gap.records.map((each) => each.channelId), ["ch:#eng:#7", "ch:#eng:#8"]);
  // It holds nothing now (conversations []): no conversation to post in.
  const none = harness({ record: [] });
  const result = await none.ingest([handedOut(1), ended(2)]);
  assert.deepEqual([none.records, result!.recordSkips], [[], ["no_conversation"]]);
});

test("an undelegate leaves its record in the conversation given back, with how long it was held; a resend writes nothing twice", async () => {
  const frame = [
    handedOut(1),
    event("agent-1", 2, "delegated", full("#eng:5be3e1aa"), 60_000),
    event("agent-1", 3, "undelegated", full("#eng:5be3e1aa"), 0),
  ];
  const h = harness();
  await h.ingest(frame);
  assert.equal(h.rows.get(3)!.channelId, "ch:#eng:5be3e1aa", "the undelegated row is of the one given back");
  assert.deepEqual(h.plans, [{ kind: "undelegated", channelId: "ch:#eng:5be3e1aa", heldMs: 60_000 }]);
  assert.deepEqual(h.records, [{ channelId: "ch:#eng:5be3e1aa", content: "undelegated" }]);
  // The same events again (a reconnect's replay): no row, no record, twice.
  const again = await h.ingest(frame);
  assert.deepEqual([again!.stored, h.records.length, h.rows.size], [0, 1, 3]);
});

test("a handed_out with conversations gives the launch its conversations: without a record, the end posts in each full one it handed", async () => {
  const h = harness();
  await h.ingest([event("agent-1", 1, "handed_out", { object: "#eng:#7", objectKind: "task", conversations: [full("#eng:#7", "task"), full("#eng:5be3e1aa"), post("#announcements")] }), delivered(2), ended(3)]);
  assert.deepEqual(h.channels().map(([seq, , channelId]) => [seq, channelId]), [[1, "ch:#eng:#7"], [2, "ch:#eng:#7"], [3, "ch:#eng:#7"]]);
  assert.deepEqual(h.records.map((each) => each.channelId), ["ch:#eng:#7", "ch:#eng:5be3e1aa"]);
});

test("a Worker started with none (handed_out conversations [], no object): its rows have no conversation, and its end no record", async () => {
  const h = harness();
  const result = await h.ingest([event("agent-1", 1, "handed_out", { conversations: [] }), event("agent-1", 2, "turn_started", { turn: 1, inputs: [] }), ended(3)]);
  assert.deepEqual(h.channels().map(([seq, , channelId]) => [seq, channelId]), [[1, null], [2, null], [3, null]]);
  assert.deepEqual(h.resolved, []);
  assert.deepEqual(result!.recordSkips, ["no_conversation"]);
});

test("heldSinceMs: the latest taking of it before the give-back, its start's included", () => {
  const each = (seq: number, kind: LaunchHoldingEvent["kind"], holdings: WorkerHolding[], occurredAtMs: number): LaunchHoldingEvent => ({ seq, kind, holdings, conversation: null, occurredAtMs });
  const events = [each(1, "handed_out", [full("#a"), full("#b")], 1_000), each(2, "undelegated", [full("#b")], 2_000), each(3, "delegated", [full("#b")], 3_000)];
  assert.equal(heldSinceMs(events, "#a", 9), 1_000);
  assert.equal(heldSinceMs(events, "#b", 9), 3_000);
  assert.equal(heldSinceMs(events, "#b", 2), 1_000);
  assert.equal(heldSinceMs(events, "#z", 9), null);
});

test("the timeline shows a viewer only the events of conversations they read, never another one's name; none read is the 404", () => {
  const row = (seq: number, kind: string, data: unknown, channelId: string | null, parentOnly = false): WorkerTimelineRow => ({ seq, kind: kind as never, data: data as never, occurredAt: "2026-11-27T10:00:00.000Z", channelId, ...(parentOnly ? { parentOnly: true as const } : {}) });
  const events = [
    row(1, "handed_out", { object: "#eng:#7", objectKind: "task", conversations: [full("#eng:#7", "task"), full("#hr:aaaa2222")] }, "ch-a"),
    row(2, "delegated", full("#hr:5be3e1aa"), "ch-b"),
    row(3, "delivered", { messageId: "m-3", sender: "human", via: "queued" }, "ch-a"),
    row(4, "undelegated", full("#hr:5be3e1aa"), "ch-b"),
    row(5, "delegated", full("#none:aaaa1111"), null),
  ];
  assert.deepEqual(timelineStartObjects(events), [{ object: "#eng:#7", objectKind: "task" }, { object: "#hr:aaaa2222", objectKind: "thread" }]);
  const onlyA = timelineForViewer(events, new Set(["ch-a"]), (object) => object === "#eng:#7")!;
  assert.deepEqual(onlyA.map((each) => each.seq), [1, 3]);
  assert.ok(!JSON.stringify(onlyA).includes("#hr:"), "no other conversation's name, the start's list included");
  assert.ok(onlyA.every((each) => !("channelId" in each)), "no channel ids go out");
  assert.deepEqual(timelineForViewer(events, new Set(["ch-b"]))!.map((each) => each.seq), [2, 4]);
  assert.deepEqual(timelineForViewer(events, new Set(["ch-a", "ch-b"]))!.map((each) => each.seq), [1, 2, 3, 4]);
  assert.equal(timelineForViewer(events, new Set()), null);
  // Today's launch: every row under its one conversation, all or nothing.
  const today = [row(1, "handed_out", { object: "#eng:#7", objectKind: "task" }, "ch-a"), row(2, "delivered", { messageId: "m-2", sender: "human", via: "queued" }, "ch-a")];
  assert.equal(timelineForViewer(today, new Set(["ch-b"])), null);
  assert.equal(timelineForViewer(today, new Set(["ch-a"]))!.length, 2);
  // A launch started with none: its own rows are the parent's (the route's gate is their check); a delegate is still its conversation's.
  const empty = [row(1, "handed_out", { conversations: [post("#announcements")] }, null, true), row(2, "turn_started", { turn: 1, inputs: [] }, null, true), row(3, "delegated", full("#hr:5be3e1aa"), "ch-b")];
  assert.deepEqual(timelineForViewer(empty, new Set())!.map((each) => [each.seq, (each.data as { conversations?: unknown[] }).conversations]), [[1, []], [2, undefined]]);
});

test("Tenny: a handed_out naming two conversations is stored as sent, and a viewer of one never sees the other's name through it", async () => {
  const h = harness();
  await h.ingest([
    event("agent-1", 1, "handed_out", { object: "#eng:#7", objectKind: "task", conversations: [full("#eng:#7", "task"), full("#hr:5be3e1aa"), post("#hr-private")] }),
    delivered(2),
  ]);
  // Stored as it came: the list is in the row's data, under the start's conversation.
  const stored = h.rows.get(1)!;
  assert.equal(stored.channelId, "ch:#eng:#7");
  assert.ok(JSON.stringify(stored.data).includes("#hr:5be3e1aa"));
  // Read back as the timeline read returns the rows, then as a viewer of #eng:#7 alone sees it.
  const timeline: WorkerTimelineRow[] = [...h.rows.values()].map((row) => ({ seq: row.seq as number, kind: row.kind as never, data: row.data as never, occurredAt: "2026-11-27T10:00:00.000Z", channelId: row.channelId as string | null }));
  const readsOnly = (object: string) => object === "#eng:#7";
  const seen = timelineForViewer(timeline, new Set(["ch:#eng:#7"]), readsOnly)!;
  assert.deepEqual(seen.map((each) => each.seq), [1, 2]);
  assert.ok(!JSON.stringify(seen).includes("#hr"), JSON.stringify(seen));
  assert.deepEqual((seen[0]!.data as { conversations: unknown[] }).conversations, [full("#eng:#7", "task")]);
  // A viewer of both sees both; of neither, nothing (the 404).
  const both = timelineForViewer(timeline, new Set(["ch:#eng:#7"]), () => true)!;
  assert.equal((both[0]!.data as { conversations: unknown[] }).conversations.length, 3);
  assert.equal(timelineForViewer(timeline, new Set(["ch:#hr:5be3e1aa"]), () => true), null, "the list alone grants nothing: the row is the start's conversation's");
});

// Tenny (d8a7b2b0): the Worker's own words (the row's progress line, a `reported` text, an `ended` note) only for
// a reader of EVERY full conversation its launch has held. w1 starts on #eng:#7, then takes #hr-private.
describe("the Worker's own words need every conversation its launch has held", () => {
  const ENG = "ch:#eng:#7";
  const HR = "ch:#hr-private";
  const PROGRESS = "Drafting the reply on the salary complaint";
  const NOTE = "Replied to the salary complaint.";
  const row = (seq: number, kind: string, data: unknown, channelId: string | null): WorkerTimelineRow => ({ seq, kind: kind as never, data: data as never, occurredAt: "2026-11-27T10:00:00.000Z", channelId });
  const start = row(1, "handed_out", { object: "#eng:#7", objectKind: "task" }, ENG);
  const takesHr = row(2, "delegated", full("#hr-private"), HR);
  const givesEngBack = row(3, "undelegated", full("#eng:#7", "task"), ENG);
  const words = [
    row(4, "reported", { reportKind: "progress", text: PROGRESS }, ENG),
    row(5, "turn_ended", { turn: 1, outcome: "completed", durationMs: 60_000, toolCalls: 3, sent: ["m-9"] }, ENG),
    row(6, "ended", { reason: "done", handedBack: 0, durationMs: 120_000, note: NOTE }, ENG),
  ];
  const engOnly = new Set([ENG]);
  const both = new Set([ENG, HR]);
  const textOf = (events: readonly { kind: string; data: unknown }[]) => JSON.stringify(events);
  const liveRow = (object: string, conversations: WorkerHolding[]) => ({ agentId: "agent-1", worker: "w1", object, objectKind: "task" as const, since: "2026-11-27T10:00:00.000Z", state: "running" as const, launchId: LAUNCH, conversations, progress: { text: PROGRESS, at: "2026-11-27T10:05:00.000Z" } });

  for (const [label, events] of [["while it holds both", [start, takesHr, ...words]], ["after #eng:#7 is handed back", [start, takesHr, givesEngBack, ...words]]] as const) {
    test(`timeline, ${label}: a reader of #eng:#7 only gets the events without the text; a reader of both gets it`, () => {
      const eng = timelineForViewer(events, engOnly)!;
      assert.ok(!textOf(eng).includes("salary"), textOf(eng));
      const reported = eng.find((each) => each.kind === "reported")!;
      assert.deepEqual(reported.data, { reportKind: "progress" }, "the event stays, without its text");
      assert.deepEqual(eng.find((each) => each.kind === "ended")!.data, { reason: "done", handedBack: 0, durationMs: 120_000 }, "counts and durations stay");
      assert.deepEqual(eng.find((each) => each.kind === "turn_ended")!.data, words[1]!.data, "message ids, counts, durations unchanged");
      const all = timelineForViewer(events, both)!;
      assert.equal((all.find((each) => each.kind === "reported")!.data as { text?: string }).text, PROGRESS);
      assert.equal((all.find((each) => each.kind === "ended")!.data as { note?: string }).note, NOTE);
    });
  }

  test("timeline: the record names what the events don't (a gap): a reader of #eng:#7 only still gets no text", () => {
    const eng = timelineForViewer([start, ...words], engOnly, () => false, [full("#eng:#7", "task"), full("#hr-private")])!;
    assert.ok(!textOf(eng).includes("salary"));
    assert.ok(textOf(timelineForViewer([start, ...words], engOnly, (object) => object === "#hr-private", [full("#eng:#7", "task"), full("#hr-private")])!).includes("salary"));
  });

  test("panel row's progress line: for a reader of both only, while it holds both and after #eng:#7 is handed back", () => {
    const held = new Map([[LAUNCH, heldFromEvents([start, takesHr])]]);
    const holdingBoth = liveRow("#eng:#7", [full("#eng:#7", "task"), full("#hr-private")]);
    const [eng] = workerRowsForViewer([holdingBoth], held, (object) => object === "#eng:#7");
    assert.equal(eng!.progress, undefined);
    assert.deepEqual(eng!.conversations, [full("#eng:#7", "task")]);
    assert.equal(workerRowsForViewer([holdingBoth], held, () => true)[0]!.progress!.text, PROGRESS);
    // #eng:#7 handed back: the row is #hr-private's now; its launch held #eng:#7 all the same.
    const afterBack = { ...liveRow("#hr-private", [full("#hr-private")]), objectKind: "thread" as const };
    const [hr] = workerRowsForViewer([afterBack], held, (object) => object === "#hr-private");
    assert.equal(hr!.progress, undefined);
    assert.deepEqual(workerRowsForViewer([afterBack], held, (object) => object === "#eng:#7"), [], "a reader of #eng:#7 only: no row at all");
    assert.equal(workerRowsForViewer([afterBack], held, () => true)[0]!.progress!.text, PROGRESS);
  });

  test("one conversation: as today; a launch that has held none: its row and its words for the panel's gate", () => {
    const today = { ...liveRow("#eng:#7", [full("#eng:#7", "task")]) };
    const { conversations: _c, ...todayRow } = today;
    assert.equal(workerRowsForViewer([todayRow], new Map([[LAUNCH, heldFromEvents([start])]]), (object) => object === "#eng:#7")[0]!.progress!.text, PROGRESS);
    assert.ok(textOf(timelineForViewer([start, ...words], engOnly)!).includes("salary"));
    const { object: _o, objectKind: _k, ...nothing } = liveRow("#x", []);
    assert.equal(workerRowsForViewer([nothing], new Map([[LAUNCH, []]]), () => false)[0]!.progress!.text, PROGRESS);
  });

  test("recent list: the ending note's line for a reader of both only", () => {
    const launch = { launchId: LAUNCH, worker: "w1", object: "#eng:#7", objectKind: "task" as const, startedAt: "2026-11-27T10:00:00.000Z", endedAt: "2026-11-27T10:30:00.000Z", reason: "done" as const, handedBack: 0, noteFirstLine: NOTE, channelId: ENG };
    const held = new Map([[LAUNCH, heldFromEvents([start, takesHr, givesEngBack])]]);
    const [eng] = recentForViewer([launch], held, new Map(), (channelId) => engOnly.has(channelId), () => false);
    assert.equal(eng!.noteFirstLine, undefined);
    assert.equal(recentForViewer([launch], held, new Map(), (channelId) => both.has(channelId), () => false)[0]!.noteFirstLine, NOTE);
    assert.equal(recentForViewer([launch], new Map([[LAUNCH, heldFromEvents([start])]]), new Map(), (channelId) => engOnly.has(channelId), () => false)[0]!.noteFirstLine, NOTE, "one conversation: as today");
  });

  test("ended records: posted with the note only for a launch that has held one conversation", async () => {
    const one = harness();
    await one.ingest([handedOut(1), ended(2)], true);
    assert.deepEqual(one.notes, [true]);
    const two = harness();
    await two.ingest([handedOut(1), event("agent-1", 2, "delegated", full("#hr-private")), event("agent-1", 3, "undelegated", full("#hr-private")), ended(4)], true);
    assert.deepEqual(two.notes, [false], "#hr-private given back before the end: still held once");
  });
});

// #22 (part 5b): an end report at the parent's next start (docs/contracts/worker-holdings.md, "End report", B.3).
describe("end reports: a Worker that held no conversation, and objects for a daemon that reads holdings", () => {
  const REPORT = { counts: { repos: 0, reposWithWork: 0, unpushed: 0, changed: 0, untracked: 0, kept: false, incomplete: false } };
  const endRow = (extra: Partial<UntakenEndReportRow> = {}): UntakenEndReportRow => ({ launchId: LAUNCH, worker: "w1", seq: 9, kind: "ended", data: { reason: "done", report: REPORT }, occurredAt: new Date("2026-11-27T11:00:00.000Z"), object: "#eng:#7", started: true, endedReason: null, ...extra });
  const each = (seq: number, kind: LaunchHoldingEvent["kind"], holdings: WorkerHolding[]): LaunchHoldingEvent => ({ seq, kind, holdings, conversation: null, occurredAtMs: null });

  test("an older daemon (no agent:worker-holdings): today's report; none for a launch whose start named no conversation", () => {
    assert.deepEqual(workerEndReportOf(endRow(), null), { launchId: LAUNCH, worker: "w1", object: "#eng:#7", endedAt: "2026-11-27T11:00:00.000Z", reason: "done", report: REPORT });
    assert.equal(workerEndReportOf(endRow({ object: null }), null), null, "its reader skips a report without object");
  });

  test("a daemon that reads holdings: the report of a Worker started with none is carried, with objects [] and no object", () => {
    const report = workerEndReportOf(endRow({ object: null }), heldAtEnd([each(1, "handed_out", [])], null, 9))!;
    assert.deepEqual(report, { launchId: LAUNCH, worker: "w1", objects: [], endedAt: "2026-11-27T11:00:00.000Z", reason: "done", report: REPORT });
    // No handed_out at all (pruned, or from before worker_v1): nothing says what it was, as before.
    assert.equal(workerEndReportOf(endRow({ object: null, started: false }), []), null);
    // One conversation: object as today, objects [it].
    assert.deepEqual(workerEndReportOf(endRow(), ["#eng:#7"]), { ...workerEndReportOf(endRow(), null)!, objects: ["#eng:#7"] });
  });

  test("objects: the record when kept, else the events replayed to the end; object its first", () => {
    const events = [each(1, "handed_out", [full("#eng:#7", "task")]), each(2, "delegated", [full("#eng:#8", "task")]), each(3, "delegated", [post("#announcements")]), each(4, "undelegated", [full("#eng:#7", "task")]), each(5, "delegated", [full("#eng:#9", "task")]), each(20, "delegated", [full("#late", "task")])];
    assert.deepEqual(heldAtEnd(events, null, 9), ["#eng:#8", "#eng:#9"], "given back and post-only ones out; after its end, nothing");
    assert.deepEqual(heldAtEnd(events, [full("#eng:#9", "task"), post("#x"), full("#eng:#8", "task")], 9), ["#eng:#9", "#eng:#8"], "the record wins");
    assert.deepEqual(heldAtEnd([each(1, "handed_out", []), each(2, "delegated", [full("#hr", "thread")]), each(3, "undelegated", [full("#hr", "thread")])], null, 9), []);
    const report = workerEndReportOf(endRow(), heldAtEnd(events, null, 9))!;
    assert.deepEqual([report.object, report.objects], ["#eng:#8", ["#eng:#8", "#eng:#9"]]);
  });
});
