// #22 part 4: the additive contracts for a Worker that holds zero, one or
// several conversations (docs/contracts/worker-holdings.md): the gate, the
// holding, the `delegated` / `undelegated` events, the snapshot row's
// `conversations`, and the daemon API's delegate / undelegate and `objects`.
// Each new shape accepted and rejected; the old shapes still parse.
import assert from "node:assert/strict";
import { test } from "vitest";

import { daemonApiContract } from "./daemonApiContract";
import { workerHoldingsUpgradeRefusal, workerVerbUnknownText } from "./agentText/workerCli";
import { safeParseWorkerEvent, workerHoldingSchema, type WorkerHolding } from "./workerEvents";
import {
  DAEMON_CAPABILITY_WORKER_HOLDINGS,
  SERVER_CAPABILITY_WORKER_HOLDINGS_V1,
  WORKER_HOLDINGS_MAX,
  workerHoldingsGate,
} from "./workerHoldings";
import { safeParseWorkersSnapshot, snapshotRowFor, workersSnapshotRowsWithObject, type WorkersSnapshotWireRow } from "./workersSnapshot";

const BOTH = { daemon: [DAEMON_CAPABILITY_WORKER_HOLDINGS], server: [SERVER_CAPABILITY_WORKER_HOLDINGS_V1] };

test("the gate: a start with no conversation and a second delegate need both sides; one conversation never does; it names the side to upgrade", () => {
  assert.deepEqual(workerHoldingsGate({ kind: "start_empty" }, BOTH), { ok: true });
  assert.deepEqual(workerHoldingsGate({ kind: "delegate", held: 2 }, BOTH), { ok: true });
  // The first conversation of an empty Worker (its empty start was allowed) needs nothing more.
  assert.deepEqual(workerHoldingsGate({ kind: "delegate", held: 0 }, { daemon: [], server: [] }), { ok: true });
  assert.deepEqual(workerHoldingsGate({ kind: "start_empty" }, { daemon: [DAEMON_CAPABILITY_WORKER_HOLDINGS], server: [] }), { ok: false, upgrade: "server" });
  assert.deepEqual(workerHoldingsGate({ kind: "delegate", held: 1 }, { daemon: [], server: [SERVER_CAPABILITY_WORKER_HOLDINGS_V1] }), { ok: false, upgrade: "daemon" });
  assert.deepEqual(workerHoldingsGate({ kind: "delegate", held: 1 }, { daemon: ["agent:worker-events"], server: ["machine:worker-events-v1"] }), { ok: false, upgrade: "both" });
  // Each side's capability counts only where it belongs.
  assert.deepEqual(workerHoldingsGate({ kind: "start_empty" }, { daemon: [SERVER_CAPABILITY_WORKER_HOLDINGS_V1], server: [DAEMON_CAPABILITY_WORKER_HOLDINGS] }), { ok: false, upgrade: "both" });
});

test("the gate's refusal (Sage's wording) names what works until then and whose upgrade lifts the limit", () => {
  assert.equal(workerHoldingsUpgradeRefusal({ upgrade: "server", action: "delegate", target: "#eng:#8" }),
    "The Raft server doesn't support handing a Worker a second conversation yet.\nNext: start another Worker for it: raft worker start --target \"#eng:#8\". An upgrade of the Raft server, by its admin, lifts this limit.");
  assert.equal(workerHoldingsUpgradeRefusal({ upgrade: "daemon", action: "start_empty" }),
    "Raft on this Computer doesn't support starting a Worker with no conversation yet.\nNext: start it with its conversation: raft worker start --target <conversation>. An upgrade of Raft on this Computer, by its owner, lifts this limit.");
  assert.equal(workerHoldingsUpgradeRefusal({ upgrade: "both", action: "delegate", target: "#ops:5be3e1aa" }),
    "Neither Raft on this Computer nor the Raft server supports handing a Worker a second conversation yet.\nNext: start another Worker for it: raft worker start --target \"#ops:5be3e1aa\". Upgrades of Raft on this Computer, by its owner, and of the Raft server, by its admin, lift this limit.");
});

test("a holding: full with its kind, or post-only; anything else is refused", () => {
  assert.ok(workerHoldingSchema.safeParse({ mode: "full", object: "#eng:#7", objectKind: "task" }).success);
  assert.ok(workerHoldingSchema.safeParse({ mode: "post", object: "#announcements" }).success);
  for (const bad of [
    { mode: "full", object: "#eng:#7" },
    { mode: "post", object: "#announcements", objectKind: "thread" },
    { mode: "read", object: "#eng:#7" },
    { mode: "full", object: "#eng:#7", objectKind: "channel" },
    { mode: "full", object: "two words", objectKind: "thread" },
    { mode: "full", object: "#eng:#7", objectKind: "task", note: "x" },
  ]) assert.equal(workerHoldingSchema.safeParse(bad).success, false, JSON.stringify(bad));
});

const event = (kind: string, data: unknown, seq = 5) => ({ agentId: "agent-1", launchId: "worker-w1-a", worker: "w1", seq, at: "2026-11-27T10:00:00.000Z", ageMs: 0, kind, data });

test("events: delegated and undelegated carry the holding and the launch's seq; a wrong holding is refused; today's kinds still parse", () => {
  const taken = safeParseWorkerEvent(event("delegated", { mode: "full", object: "#eng:#8", objectKind: "task" }, 7));
  assert.ok(taken.success);
  assert.deepEqual([taken.data.kind, taken.data.seq, taken.data.data], ["delegated", 7, { mode: "full", object: "#eng:#8", objectKind: "task" }]);
  assert.ok(safeParseWorkerEvent(event("delegated", { mode: "post", object: "#announcements" })).success);
  assert.ok(safeParseWorkerEvent(event("undelegated", { mode: "full", object: "#eng:5be3e1aa", objectKind: "thread" })).success);
  assert.ok(safeParseWorkerEvent(event("undelegated", { mode: "post", object: "#announcements" })).success);
  for (const bad of [
    event("delegated", { object: "#eng:#8" }),
    event("delegated", { mode: "full", object: "#eng:#8" }),
    event("undelegated", {}),
    event("delegated", { mode: "full", object: "#eng:#8", objectKind: "task" }, 0),
    event("delegate", { mode: "post", object: "#announcements" }),
  ]) assert.equal(safeParseWorkerEvent(bad).success, false, JSON.stringify(bad));
  // Unchanged: a start's handed_out, and an end.
  assert.ok(safeParseWorkerEvent(event("handed_out", { object: "#eng:#7", objectKind: "task" }, 1)).success);
  assert.ok(safeParseWorkerEvent(event("ended", { reason: "done", handedBack: 0, durationMs: 1000 }, 9)).success);
});

const row = (extra: Record<string, unknown> = {}) => ({ agentId: "agent-1", worker: "w1", object: "#eng:#7", objectKind: "task", since: "2026-11-27T10:00:00.000Z", state: "running", ...extra });
const snapshot = (workers: unknown[]) => ({ protocolVersion: 1, reportedAt: "2026-11-27T10:05:00.000Z", workers });

test("snapshot: a row may list its conversations (object stays the first full one); a wrong or too long list drops the snapshot; a row without it parses as before", () => {
  const conversations = [{ mode: "full", object: "#eng:#7", objectKind: "task" }, { mode: "full", object: "#eng:5be3e1aa", objectKind: "thread" }, { mode: "post", object: "#announcements" }];
  const parsed = safeParseWorkersSnapshot(snapshot([row({ conversations })]));
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data.workers[0]!.conversations, conversations);
  const { object: _object, objectKind: _objectKind, ...holdsNothing } = row({ conversations: [] });
  assert.ok(safeParseWorkersSnapshot(snapshot([holdsNothing])).success, "a Worker that holds nothing (part 6): conversations [] and no object");
  assert.ok(safeParseWorkersSnapshot(snapshot([row()])).success, "today's row");
  const many = Array.from({ length: WORKER_HOLDINGS_MAX + 1 }, (_, index) => ({ mode: "post", object: `#c${index}` }));
  for (const bad of [[{ mode: "full", object: "#eng:#7" }], [{ object: "#eng:#7" }], many, "#eng:#7"]) {
    assert.equal(safeParseWorkersSnapshot(snapshot([row({ conversations: bad })])).success, false, JSON.stringify(bad).slice(0, 80));
  }
});

const body = <K extends keyof typeof daemonApiContract>(key: K, value: unknown) => {
  const request = daemonApiContract[key].request as { body?: { safeParse(value: unknown): { success: boolean } } };
  return request.body!.safeParse(value).success;
};
const answer = <K extends keyof typeof daemonApiContract>(key: K, value: unknown) => daemonApiContract[key].response.body.safeParse(value).success;

test("daemon API: delegate and undelegate, per target, with what is linked; malformed requests refused", () => {
  assert.equal(daemonApiContract.workerDelegate.path, "/worker/delegate");
  assert.equal(daemonApiContract.workerUndelegate.path, "/worker/undelegate");
  assert.ok(body("workerDelegate", { worker: "w1", targets: ["#eng:5be3e1aa", "#eng:#7"], note: "Both are about the release.", tasks: [{ target: "#eng:#7", sourceMessageId: "aaaa1111-0000-4000-8000-000000000001", title: "Release notes" }] }));
  assert.ok(body("workerDelegate", { worker: "w1", targets: ["#announcements"], postOnly: true }));
  for (const bad of [{ worker: "w1", targets: [] }, { worker: "w1" }, { targets: ["#eng:#7"] }, { worker: "w1", targets: Array.from({ length: 17 }, () => "#eng:#7") }, { worker: "w1", targets: ["#eng:#7"], tasks: [{ target: "#eng:#7" }] }]) {
    assert.equal(body("workerDelegate", bad), false, JSON.stringify(bad).slice(0, 80));
  }
  assert.ok(answer("workerDelegate", {
    worker: "w1",
    results: [
      { target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full", linked: [{ target: "#eng:#7", relation: "task_of_thread", holder: null }, { target: "#eng:#9", relation: "task_of_thread", holder: "w2" }] },
      { target: "#eng:#8", outcome: "refused", code: "held", holder: "w2", error: "#eng:#8 is with w2." },
      { target: "#eng:#7", outcome: "already", object: "#eng:#7", mode: "full" },
    ],
    objects: ["#eng:#7", "#eng:5be3e1aa"],
  }));
  assert.equal(answer("workerDelegate", { worker: "w1", results: [{ target: "#eng:#7", outcome: "maybe" }], objects: [] }), false);
  assert.equal(answer("workerDelegate", { worker: "w1", results: [] }), false, "objects is required");
  assert.ok(body("workerUndelegate", { worker: "w1", targets: ["#eng:#7"] }));
  assert.equal(body("workerUndelegate", { worker: "w1", targets: [] }), false);
  assert.ok(answer("workerUndelegate", {
    worker: "w1",
    results: [{ target: "#eng:#7", outcome: "undelegated", object: "#eng:#7", mode: "full", handedBack: 2, reads: [{ target: "#eng:#7", kind: "task", afterSeq: 10 }] }, { target: "#ops:5be3e1aa", outcome: "not_held" }],
    objects: [],
  }));
  // Until a daemon answers them (part 6): the CLI's "no such verb" answer, as an older daemon's.
  assert.equal(workerVerbUnknownText("delegate"), "No raft worker delegate.");
});

test("daemon API: start's target is optional; start, list and stop answers may list objects; today's shapes parse as before", () => {
  assert.ok(body("workerStart", { brief: "b" }), "a start with no conversation parses (the daemon refuses it unless both sides read holdings)");
  assert.ok(body("workerStart", { target: "#eng:#7", brief: "b" }));
  assert.equal(body("workerStart", { target: " ", brief: "b" }), false);
  assert.ok(answer("workerStart", { worker: "w1", object: "#eng:#7", objects: ["#eng:#7"] }));
  assert.ok(answer("workerStart", { worker: "w1", object: "#eng:#7" }));
  assert.ok(answer("workerList", { workers: [{ object: "#eng:#7", objects: ["#eng:#7", "#eng:5be3e1aa"], worker: "w1", doing: "x", forMs: 0 }] }));
  assert.ok(answer("workerList", { workers: [{ object: "#eng:#7", worker: "w1", doing: "x", forMs: 0 }] }));
  assert.ok(answer("workerStop", { worker: "w1", object: "#eng:#7", objects: ["#eng:#7", "#eng:5be3e1aa"], handedBack: 0, reads: [] }));
  assert.equal(answer("workerList", { workers: [{ object: "#eng:#7", objects: "#eng:#7", worker: "w1", doing: "x", forMs: 0 }] }), false);
});

const full = (object: string, objectKind: "task" | "thread"): WorkerHolding => ({ mode: "full", object, objectKind });
const post = (object: string): WorkerHolding => ({ mode: "post", object });

test("snapshot row (Tenny, B.1): object or conversations; with both, object is the first full holding; a list without one has no object", () => {
  const parses = (extra: Record<string, unknown>, without: Array<"object" | "objectKind"> = []) => {
    const value: Record<string, unknown> = row(extra);
    for (const key of without) delete value[key];
    return safeParseWorkersSnapshot(snapshot([value])).success;
  };
  assert.equal(parses({ conversations: [] }, ["object", "objectKind"]), true, "holds nothing");
  assert.equal(parses({ conversations: [post("#announcements")] }, ["object", "objectKind"]), true, "post-only: no object");
  assert.equal(parses({}, ["object", "objectKind"]), false, "neither object nor conversations");
  assert.equal(parses({ conversations: [full("#eng:#7", "task"), full("#eng:5be3e1aa", "thread")] }), true, "object = the first full holding");
  assert.equal(parses({ conversations: [post("#announcements"), full("#eng:#7", "task")] }), true, "the first full one, after a post-only one");
  assert.equal(parses({ conversations: [full("#eng:5be3e1aa", "thread"), full("#eng:#7", "task")] }), false, "object is not the first full holding");
  assert.equal(parses({ conversations: [full("#eng:#7", "thread")] }), false, "objectKind differs");
  assert.equal(parses({ conversations: [] }), false, "object with no full holding");
  assert.equal(parses({ conversations: [full("#eng:#7", "task")] }, ["object", "objectKind"]), false, "a full holding, and no object");
  assert.equal(parses({}, ["objectKind"]), false, "object without objectKind");
  // The server keeps only the rows that name a conversation (part 5 shows the rest).
  const rows = [row(), { ...row({ worker: "w2", conversations: [] }), object: undefined, objectKind: undefined }] as WorkersSnapshotWireRow[];
  assert.deepEqual(workersSnapshotRowsWithObject(rows).map((each) => each.worker), ["w1"]);
});

test("handed_out (Tenny, B.1): a start with no conversation names none with conversations []; neither is refused; today's shape parses", () => {
  assert.ok(safeParseWorkerEvent(event("handed_out", { conversations: [] }, 1)).success);
  assert.ok(safeParseWorkerEvent(event("handed_out", { object: "#eng:#7", objectKind: "task", conversations: [full("#eng:#7", "task"), post("#announcements")] }, 1)).success);
  assert.ok(safeParseWorkerEvent(event("handed_out", { object: "#eng:#7", objectKind: "task", model: "grok-4" }, 1)).success, "today's");
  for (const bad of [{}, { model: "grok-4" }, { object: "#eng:#7", objectKind: "task", conversations: [] }, { conversations: [full("#eng:#7", "task")] }, { object: "#eng:#7" }]) {
    assert.equal(safeParseWorkerEvent(event("handed_out", bad, 1)).success, false, JSON.stringify(bad));
  }
});

test("snapshotRowFor (Tenny, B.2): a capable server gets every holding; any other server today's shape, the first full holding only (the rest undelegated), and no row for a Worker with none", () => {
  const base = { agentId: "agent-1", worker: "w1", since: "2026-11-27T10:00:00.000Z", state: "running" as const };
  const held = [post("#announcements"), full("#eng:#7", "task"), full("#eng:5be3e1aa", "thread")];
  const capable = [SERVER_CAPABILITY_WORKER_HOLDINGS_V1];
  assert.deepEqual(snapshotRowFor(base, held, capable), { row: { ...base, object: "#eng:#7", objectKind: "task", conversations: held }, undelegate: [] });
  assert.deepEqual(snapshotRowFor(base, [], capable), { row: { ...base, conversations: [] }, undelegate: [] });
  assert.deepEqual(snapshotRowFor(base, held, ["machine:worker-events-v1"]), { row: { ...base, object: "#eng:#7", objectKind: "task" }, undelegate: [full("#eng:5be3e1aa", "thread")] }, "post-only stays: it routes nothing");
  assert.deepEqual(snapshotRowFor(base, [full("#eng:#7", "task")], []), { row: { ...base, object: "#eng:#7", objectKind: "task" }, undelegate: [] }, "today's Worker, today's row");
  assert.deepEqual(snapshotRowFor(base, [], []), { row: null, undelegate: [] });
  assert.deepEqual(snapshotRowFor(base, [post("#announcements")], []), { row: null, undelegate: [] });
  // Every row it makes is one the wire schema takes.
  for (const [holdings, caps] of [[held, capable], [[], capable], [held, []], [[post("#a")], capable]] as const) {
    const { row: made } = snapshotRowFor(base, holdings, caps);
    if (made) assert.ok(safeParseWorkersSnapshot(snapshot([made])).success, JSON.stringify(made));
  }
});

test("#22 part 5: the undelegate record names the Worker, its parent and how long it held the conversation (Sage's draft)", async () => {
  const { formatWorkerUndelegatedRecord } = await import("./workerEvents");
  const formatDuration = (ms: number) => `${Math.round(ms / 60_000)}m`;
  assert.equal(formatWorkerUndelegatedRecord({ worker: "w1", parentHandle: "builder", heldMs: 12 * 60_000, formatDuration }), "Worker w1 of @builder handed this conversation back after 12m. @builder answers here again.");
  assert.equal(formatWorkerUndelegatedRecord({ worker: "w1", parentHandle: "@builder", heldMs: null, formatDuration }), "Worker w1 of @builder handed this conversation back. @builder answers here again.");
});
