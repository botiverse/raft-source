// Worker v1, #22: the delegation table as Workers and their holdings
// (delegationTable.ts): the API a start uses and #22 will use (a full holding's
// conflict in the same step, a start checked whole before one write, post holdings, removing one, the union scope,
// sharers per holding, unfinished per holding), and its file: a v1 file a
// daemon before holdings wrote reads as it always did, and the file this one
// writes still reads in that daemon's reader (copied below, verbatim), a
// Worker with no conversation included.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWorkerLaunchId, WORKER_FOLLOW_MAX_ITEMS, type AgentMessage, type WorkerFollowedItemLast, type WorkerLastStep, type WorkerWorkState } from "@botiverse/raft-shared";
import { agentStateFile, readPlainSmallFile } from "../agentStateFiles";
import { DelegationTable, objectName, parseAppItemTarget, parseDelegationObject, sourceThreadName, type AppItemTarget, type Delegation, type DelegationObject, type TaskTarget, type ThreadTarget } from "./delegationTable";
import { parseWorkerName } from "./workerIdentity";
import { WORK_STATE_GIT_DIRS_MAX } from "./workerWorkState";

// ── The reader of a daemon before holdings (delegationTable.ts at a046c9323, verbatim) ──

const TABLE_MAX_BYTES = 256 * 1024;

/** What a previous run left; an unreadable or malformed record reads as none (nothing is restored from it). */
function readTable(file: string): Delegation[] {
  const text = readPlainSmallFile(file, TABLE_MAX_BYTES);
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = parsed && typeof parsed === "object" && "delegations" in parsed && Array.isArray(parsed.delegations) ? parsed.delegations : [];
  const delegations: Delegation[] = [];
  for (const row of rows as Array<{ worker?: unknown; object?: { kind?: unknown; target?: unknown; sourceThread?: unknown }; unfinished?: unknown; olderDropped?: { count?: unknown; first?: unknown }; appItems?: unknown; gitDirs?: unknown; endReport?: unknown }>) {
    const worker = typeof row?.worker === "string" ? parseWorkerName(row.worker) : null;
    const object = row?.object;
    if (!worker || !object || typeof object.target !== "string") continue;
    // Only what reads as a delivered message comes back: an id, a conversation, a body.
    const unfinished = (Array.isArray(row.unfinished) ? row.unfinished : []).filter((message): message is AgentMessage =>
      Boolean(message) && typeof message === "object"
      && typeof (message as AgentMessage).message_id === "string"
      && typeof (message as AgentMessage).channel_type === "string"
      && typeof (message as AgentMessage).content === "string");
    const grant = alsoOf(row as Record<string, unknown>);
    const dropped = row.olderDropped;
    const olderDropped = dropped && typeof dropped.count === "number" && dropped.count > 0 && dropped.first && typeof dropped.first === "object"
      && typeof (dropped.first as AgentMessage).message_id === "string"
      ? { olderDropped: { count: dropped.count, first: dropped.first as AgentMessage } }
      : {};
    const items = (Array.isArray(row.appItems) ? row.appItems : [])
      .map((item) => (typeof item === "string" ? parseAppItemTarget(item) : null))
      .filter((item): item is AppItemTarget => item !== null)
      .slice(0, WORKER_FOLLOW_MAX_ITEMS);
    const appItems = items.length > 0 ? { appItems: items } : {};
    const last = appItemLastOf((row as { appItemLast?: unknown }).appItemLast, items);
    const gitDirs = Array.isArray(row.gitDirs) ? { gitDirs: row.gitDirs.filter((dir): dir is string => typeof dir === "string" && path.isAbsolute(dir)).slice(-WORK_STATE_GIT_DIRS_MAX) } : {};
    const endReport = endReportOf(row.endReport);
    const launchId = typeof (row as { launchId?: unknown }).launchId === "string" && isWorkerLaunchId((row as { launchId: string }).launchId) ? { launchId: (row as { launchId: string }).launchId } : {};
    const extra = { ...olderDropped, ...grant, ...appItems, ...(last ? { appItemLast: last } : {}), ...gitDirs, ...launchId, ...(endReport ? { endReport } : {}) };
    if (object.kind === "thread") delegations.push({ worker, object: { kind: "thread", target: object.target as ThreadTarget }, unfinished, ...extra });
    else if (object.kind === "task") {
      const sourceThread = typeof object.sourceThread === "string" ? object.sourceThread as ThreadTarget : null;
      delegations.push({ worker, object: { kind: "task", target: object.target as TaskTarget, sourceThread }, unfinished, ...extra });
    }
  }
  return delegations;
}

/** A record's `also`, `alsoPosts` and `alsoPostsDropped`, as far as they read as written. */
function alsoOf(row: Record<string, unknown>): Pick<Delegation, "also" | "alsoPosts" | "alsoPostsDropped"> {
  const also = Array.isArray(row.also) ? row.also.filter((each): each is string => typeof each === "string") : [];
  const posts = (Array.isArray(row.alsoPosts) ? row.alsoPosts : []).filter((post): post is { target: string; messageId: string } =>
    Boolean(post) && typeof post === "object" && typeof (post as Record<string, unknown>).target === "string" && typeof (post as Record<string, unknown>).messageId === "string");
  const dropped = typeof row.alsoPostsDropped === "number" && Number.isInteger(row.alsoPostsDropped) && row.alsoPostsDropped > 0 ? row.alsoPostsDropped : 0;
  return { ...(also.length > 0 ? { also } : {}), ...(posts.length > 0 ? { alsoPosts: posts } : {}), ...(dropped > 0 ? { alsoPostsDropped: dropped } : {}) };
}

/** A record's last notices, of the items it follows only, as far as they read as written; null for none. */
function appItemLastOf(value: unknown, items: readonly AppItemTarget[]): Delegation["appItemLast"] | null {
  if (!value || typeof value !== "object") return null;
  const kept: Partial<Record<AppItemTarget, WorkerFollowedItemLast>> = {};
  for (const item of items) {
    const last = (value as Record<string, unknown>)[item];
    if (!last || typeof last !== "object") continue;
    const { title, objectTitle, closed, at, since, event } = last as Record<string, unknown>;
    if (typeof title !== "string" || !title || typeof at !== "string") continue;
    kept[item] = { title, at, ...(typeof objectTitle === "string" && objectTitle ? { objectTitle } : {}), ...(closed === true ? { closed: true as const } : {}), ...(typeof since === "string" && since ? { since } : {}), ...(typeof event === "string" && /^[0-9a-f]{8}$/u.test(event) ? { event } : {}) };
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

/** A kept end report as the shutdown wrote it; anything that does not read as one is none (the item then says only why). */
function endReportOf(value: unknown): Delegation["endReport"] | null {
  if (!value || typeof value !== "object") return null;
  const { workState, lastStep } = value as { workState?: unknown; lastStep?: unknown };
  const state = workState && typeof workState === "object" && Array.isArray((workState as WorkerWorkState).repos)
    && (workState as WorkerWorkState).repos.every((repo) => repo && typeof repo.path === "string" && typeof repo.changed === "number" && typeof repo.untracked === "number")
    ? workState as WorkerWorkState
    : null;
  const step = lastStep && typeof lastStep === "object" ? lastStep as WorkerLastStep : null;
  const progress = step?.progress && typeof step.progress.text === "string" && typeof step.progress.at === "string" ? step.progress : null;
  const doing = typeof step?.doing === "string" ? step.doing : null;
  return { workState: state, lastStep: step ? { progress, doing } : null };
}

// Every write of a table file, counted (passed through to the real write).
const writes = vi.hoisted(() => ({ count: 0 }));
vi.mock("../agentStateFiles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agentStateFiles")>();
  return { ...actual, writeAgentStateText: (file: string, text: string) => { writes.count += 1; actual.writeAgentStateText(file, text); } };
});

// ── Fixtures ──

const AGENT = "agent-1";
const w = (name: string) => parseWorkerName(name)!;
const thread = (short: string): DelegationObject => ({ kind: "thread", target: `#general:${short}` as ThreadTarget });
const task = (n: number, source: string | null): DelegationObject => ({ kind: "task", target: `#general:#${n}` as TaskTarget, sourceThread: source ? `#general:${source}` as ThreadTarget : null });
/** A delivered message of `#general:<short>` (a task's own conversation with `task`). */
const delivered = (id: string, short: string, taskNumber?: number) => ({
  message_id: id, channel_type: "thread", channel_name: `thread-${short}`, parent_channel_name: "general", parent_channel_type: "channel",
  sender_type: "human", sender_name: "bob", content: id, seq: 100, ...(taskNumber ? { task_conversation_number: taskNumber } : {}),
}) as unknown as AgentMessage;
const LAUNCH = "worker-w1-0b3f0c8e-5a6b-4c3d-9e2f-1a2b3c4d5e6f";
const ITEM = parseAppItemTarget("app:stamp/github/botiverse/slock#16909")!;
const SINCE = "2026-11-27T10:00:00.000Z";

function dirs() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "delegation-holdings-"));
  return { dir, file: agentStateFile(dir, AGENT, "delegations.json"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ── The file ──

test("a v1 file a daemon before holdings wrote: the next start reads each Worker as that daemon did (its object, also, posts, unfinished, app items, git dirs, report)", () => {
  const d = dirs();
  try {
    const v1 = {
      v: 1,
      delegations: [
        {
          worker: "w1", object: task(7, "aaaa1111"), since: SINCE, also: ["#announcements"], alsoPosts: [{ target: "#announcements", messageId: "post-1" }], alsoPostsDropped: 2,
          launchId: LAUNCH, unfinished: [delivered("m-1", "7a5c0000", 7)], olderDropped: { count: 3, first: delivered("m-0", "7a5c0000", 7) },
          appItems: [ITEM], appItemLast: { [ITEM]: { title: "checks passed", at: SINCE } }, gitDirs: ["/a/agent-1/repos/slock", "relative"],
        },
        { worker: "w2", object: thread("00000002"), unfinished: [], endReport: { workState: null, lastStep: { progress: null, doing: "running tests" } } },
        { worker: "not a worker", object: thread("00000003") },
        { worker: "w4", object: { kind: "thread" } },
      ],
    };
    writeFileSync(d.file, JSON.stringify(v1));
    const [left] = new DelegationTable(d.dir).leftovers();
    assert.equal(left!.parentAgentId, AGENT);
    assert.deepEqual(left!.delegations, readTable(d.file), "as the reader before holdings reads it");
    assert.deepEqual(left!.delegations.map((each) => [each.worker, each.object.target, each.also]), [["w1", "#general:#7", ["#announcements"]], ["w2", "#general:00000002", undefined]]);
  } finally {
    d.cleanup();
  }
});

test("the file this table writes, read by the reader before holdings: one row per full holding, the Worker's own fields and all its unfinished messages on its first (an older daemon skips its other rows: #22 part 6); a Worker with no conversation is skipped; the next start reads it back", () => {
  const d = dirs();
  try {
    const table = new DelegationTable(d.dir);
    table.addWorker(AGENT, { worker: w("w1"), since: SINCE, launchId: LAUNCH });
    table.addHolding(AGENT, w("w1"), { worker: w("w1"), mode: "full", object: thread("00000001"), since: SINCE });
    table.addHolding(AGENT, w("w1"), { worker: w("w1"), mode: "full", object: task(7, "aaaa1111"), since: SINCE });
    table.addHolding(AGENT, w("w1"), { worker: w("w1"), mode: "post", object: { kind: "post", target: "#announcements" }, since: SINCE });
    assert.deepEqual(table.claimAppItem(AGENT, w("w1"), ITEM), { ok: true, already: false });
    table.setGitDirs(AGENT, w("w1"), ["/a/agent-1/repos/slock"]);
    table.addAlsoPost(AGENT, w("w1"), { target: "#announcements", messageId: "post-1" });
    // Each unfinished message with the holding it came from: the thread's, the task's, and the task's source thread's.
    table.setUnfinished(AGENT, w("w1"), [delivered("m-1", "00000001"), delivered("m-2", "7a5c0000", 7), delivered("m-3", "aaaa1111")]);
    // A Worker holding nothing (#22: started without a conversation), and one the shutdown kept.
    table.addWorker(AGENT, { worker: w("w2"), since: SINCE });
    table.add(AGENT, { worker: w("w3"), object: thread("00000003"), since: SINCE });
    table.setUnfinished(AGENT, w("w3"), [delivered("m-9", "00000003")]);
    table.removeWorker(AGENT, w("w3"), { keepForRestart: [delivered("m-9", "00000003")] });
    table.setRetiredReport(AGENT, w("w3"), { workState: null, lastStep: { progress: null, doing: "idle" } });

    const written = JSON.parse(readFileSync(d.file, "utf8")) as { v: number; delegations: Array<Record<string, unknown>> };
    assert.equal(written.v, 2);
    assert.deepEqual(written.delegations.map((row) => [row.worker, (row.object as { target?: string } | undefined)?.target ?? null]), [["w1", "#general:00000001"], ["w1", "#general:#7"], ["w2", null], ["w3", "#general:00000003"]]);
    // An older daemon's reader: each full holding is a row, the empty Worker is skipped (no throw). Its start hands
    // back a Worker's first row and skips the rest (delegationTable.olderDaemon.test.ts), so all go on the first.
    const old = readTable(d.file);
    assert.deepEqual(old.map((each) => [each.worker, each.object.target, (each.unfinished ?? []).map((message) => message.message_id)]), [
      ["w1", "#general:00000001", ["m-1", "m-2", "m-3"]],
      ["w1", "#general:#7", []],
      ["w3", "#general:00000003", ["m-9"]],
    ]);
    assert.deepEqual([old[0]!.also, old[0]!.alsoPosts, old[0]!.launchId, old[0]!.appItems, old[0]!.gitDirs], [["#announcements"], [{ target: "#announcements", messageId: "post-1" }], LAUNCH, [ITEM], ["/a/agent-1/repos/slock"]], "the Worker's own fields on its first row");
    assert.deepEqual([old[1]!.also, old[1]!.launchId, old[1]!.appItems], [undefined, undefined, undefined], "and only there");
    assert.deepEqual(old[2]!.endReport, { workState: null, lastStep: { progress: null, doing: "idle" } });
    // This daemon's next start: one view per Worker with a full holding, everything unfinished together.
    const [left] = new DelegationTable(d.dir).leftovers();
    assert.deepEqual(left!.delegations.map((each) => [each.worker, each.object.target, each.also, (each.unfinished ?? []).map((message) => message.message_id)]), [
      ["w1", "#general:00000001", ["#announcements"], ["m-1", "m-2", "m-3"]],
      ["w3", "#general:00000003", undefined, ["m-9"]],
    ]);
    assert.deepEqual([left!.delegations[0]!.launchId, left!.delegations[0]!.alsoPosts, left!.delegations[0]!.gitDirs, left!.delegations[1]!.endReport], [LAUNCH, [{ target: "#announcements", messageId: "post-1" }], ["/a/agent-1/repos/slock"], { workState: null, lastStep: { progress: null, doing: "idle" } }]);
  } finally {
    d.cleanup();
  }
});

test("a start's one holding writes the row a daemon before holdings wrote, field for field", () => {
  const d = dirs();
  try {
    new DelegationTable(d.dir).add(AGENT, { worker: w("w1"), object: task(7, "aaaa1111"), since: SINCE, launchId: LAUNCH, also: ["#announcements"] });
    assert.deepEqual(JSON.parse(readFileSync(d.file, "utf8")).delegations, [{ worker: "w1", object: task(7, "aaaa1111"), since: SINCE, also: ["#announcements"], launchId: LAUNCH }]);
  } finally {
    d.cleanup();
  }
});

// ── The API ──

test("holdings: a full holding's conflict is checked in the same step (another Worker's full or post holding); post holdings may be shared; holderOf finds full holdings only", () => {
  const d = dirs();
  try {
    const table = new DelegationTable(d.dir);
    for (const name of ["w1", "w2", "w3"]) table.addWorker(AGENT, { worker: w(name) });
    table.addHolding(AGENT, w("w1"), { worker: w("w1"), mode: "full", object: task(7, "aaaa1111") });
    table.addHolding(AGENT, w("w1"), { worker: w("w1"), mode: "post", object: { kind: "post", target: "#announcements" } });
    assert.throws(() => table.addHolding(AGENT, w("w2"), { worker: w("w2"), mode: "full", object: task(7, "aaaa1111") }), /delegation conflict: #general:#7 is with w1/);
    assert.throws(() => table.addHolding(AGENT, w("w2"), { worker: w("w2"), mode: "full", object: thread("aaaa1111") }), /delegation conflict: #general:aaaa1111 is part of #general:#7, which is with w1/);
    assert.throws(() => table.addHolding(AGENT, w("w2"), { worker: w("w2"), mode: "post", object: { kind: "post", target: "#general:#7" } }), /delegation conflict: #general:#7 is with w1/);
    table.addHolding(AGENT, w("w2"), { worker: w("w2"), mode: "full", object: thread("0000beef") });
    // A full holding of a conversation another Worker may post in (the start refuses it with its own text first).
    assert.throws(() => table.addHolding(AGENT, w("w3"), { worker: w("w3"), mode: "full", object: { kind: "thread", target: "#announcements" as ThreadTarget } }), /#announcements is a post holding of w1/);
    assert.throws(() => table.addHolding(AGENT, w("w9"), { worker: w("w9"), mode: "full", object: thread("00000009") }), /no worker recorded: w9/);
    // Another task from the same source thread does not collide; a post holding two Workers share does not either.
    table.addHolding(AGENT, w("w3"), { worker: w("w3"), mode: "full", object: task(8, "aaaa1111") });
    table.addHolding(AGENT, w("w3"), { worker: w("w3"), mode: "post", object: { kind: "post", target: "#ANNOUNCEMENTS" } });
    assert.equal(table.holderOf(AGENT, "#general:#7"), w("w1"));
    assert.equal(table.holderOf(AGENT, "#GENERAL:#8"), w("w3"));
    assert.equal(table.holderOf(AGENT, "#announcements"), null, "a post holding stays the parent's");
    assert.equal(table.holderOf(AGENT, "#general:aaaa1111"), null, "a task's source thread stays the parent's");
    assert.equal(table.holderOf(AGENT, "#general:0000beef"), w("w2"));
    assert.deepEqual(table.holdingsOf(AGENT, w("w1")).map((each) => [each.mode, each.object.target]), [["full", "#general:#7"], ["post", "#announcements"]]);
    assert.deepEqual(table.of(AGENT, w("w1"))!.also, ["#announcements"], "the one-holding view: post holdings as `also`");
  } finally {
    d.cleanup();
  }
});

test("a start is one step: every holding is checked before anything changes, and the file is written once; a refused one leaves the table and the file as they were", () => {
  const d = dirs();
  try {
    const table = new DelegationTable(d.dir);
    table.add(AGENT, { worker: w("w1"), object: thread("00000001"), since: SINCE, launchId: LAUNCH, also: ["#announcements"] });
    const before = readFileSync(d.file, "utf8");
    const state = () => [table.list(AGENT), table.holdingsOf(AGENT, w("w2")), table.workerOf(AGENT, w("w2")), table.holderOf(AGENT, "#general:00000002")];
    const was = state();
    // w2's object is free, its second holding (an --also) is in w1's thread: refused with nothing recorded.
    writes.count = 0;
    assert.throws(() => table.add(AGENT, { worker: w("w2"), object: thread("00000002"), since: SINCE, also: ["#ops", "#general:00000001"] }), /delegation conflict: #general:00000001 is with w1/);
    assert.throws(() => table.addWorker(AGENT, { worker: w("w2") }, [
      { worker: w("w2"), mode: "full", object: thread("00000002") },
      { worker: w("w2"), mode: "full", object: { kind: "thread", target: "#announcements" as ThreadTarget } },
    ]), /#announcements is a post holding of w1/);
    assert.equal(writes.count, 0, "nothing written");
    assert.equal(readFileSync(d.file, "utf8"), before);
    assert.deepEqual(state(), was);
    // The same start without the conflict: one write for the Worker and all three holdings.
    table.add(AGENT, { worker: w("w2"), object: thread("00000002"), since: SINCE, also: ["#ops", "#random"] });
    assert.equal(writes.count, 1);
    assert.deepEqual(table.holdingsOf(AGENT, w("w2")).map((each) => [each.mode, each.object.target]), [["full", "#general:00000002"], ["post", "#ops"], ["post", "#random"]]);
    // A running Worker takes or gives back one conversation: one write each; a refused one writes nothing.
    writes.count = 0;
    table.addHolding(AGENT, w("w2"), { worker: w("w2"), mode: "full", object: thread("00000003") });
    assert.throws(() => table.addHolding(AGENT, w("w2"), { worker: w("w2"), mode: "full", object: thread("00000001") }), /is with w1/);
    assert.equal(writes.count, 1);
    assert.equal(table.removeHolding(AGENT, w("w2"), "#general:00000003")?.object.target, "#general:00000003");
    assert.equal(table.removeHolding(AGENT, w("w2"), "#general:00000003"), null);
    assert.equal(writes.count, 2);
  } finally {
    d.cleanup();
  }
});

test("a Worker holding several: its scope is the union, sharers are per task holding, unfinished goes with its holding, and one holding comes back alone", () => {
  const d = dirs();
  try {
    const table = new DelegationTable(d.dir);
    table.addWorker(AGENT, { worker: w("w1"), since: SINCE });
    table.addHolding(AGENT, w("w1"), { worker: w("w1"), mode: "full", object: task(7, "aaaa1111") });
    table.addHolding(AGENT, w("w1"), { worker: w("w1"), mode: "full", object: task(9, "bbbb2222") });
    table.addHolding(AGENT, w("w1"), { worker: w("w1"), mode: "full", object: thread("00000001") });
    table.add(AGENT, { worker: w("w2"), object: task(8, "aaaa1111") });
    table.add(AGENT, { worker: w("w3"), object: task(10, "bbbb2222") });
    assert.deepEqual(table.scopeOfWorker(AGENT, w("w1")), ["#general:#7", "#general:aaaa1111", "#general:#9", "#general:bbbb2222", "#general:00000001"]);
    assert.deepEqual(table.sharingSourceWith(AGENT, w("w1")), [{ worker: w("w2"), object: "#general:#8" }, { worker: w("w3"), object: "#general:#10" }]);
    assert.deepEqual(table.sharingSourceWith(AGENT, w("w1"), task(9, "bbbb2222")), [{ worker: w("w3"), object: "#general:#10" }], "only that holding's");
    assert.deepEqual(table.sharingSourceWith(AGENT, w("w2")), [{ worker: w("w1"), object: "#general:#7" }]);
    table.setUnfinished(AGENT, w("w1"), [delivered("m-1", "7a5c0000", 7), delivered("m-2", "00000001"), delivered("m-3", "bbbb2222"), delivered("m-4", "cccc3333")]);
    const unfinishedOf = () => table.holdingsOf(AGENT, w("w1")).map((each) => [each.object.target, each.mode === "full" ? (each.unfinished ?? []).map((message) => message.message_id) : null]);
    assert.deepEqual(unfinishedOf(), [["#general:#7", ["m-1", "m-4"]], ["#general:#9", ["m-3"]], ["#general:00000001", ["m-2"]]], "a target none of them has goes with the first");
    // One comes back: the Worker keeps the rest, its record stays.
    assert.equal(table.removeHolding(AGENT, w("w1"), "#GENERAL:#9")?.object.target, "#general:#9");
    assert.equal(table.removeHolding(AGENT, w("w1"), "#general:#9"), null);
    assert.equal(table.holderOf(AGENT, "#general:#9"), null);
    assert.deepEqual(table.scopeOfWorker(AGENT, w("w1")), ["#general:#7", "#general:aaaa1111", "#general:00000001"]);
    assert.deepEqual(table.workerOf(AGENT, w("w1")), { worker: w("w1"), since: SINCE });
    // A Worker that holds nothing is still a Worker: it may follow an app item; it has no one-holding view.
    table.removeHolding(AGENT, w("w1"), "#general:#7");
    table.removeHolding(AGENT, w("w1"), "#general:00000001");
    assert.deepEqual([table.holdingsOf(AGENT, w("w1")), table.of(AGENT, w("w1")), table.list(AGENT).map((each) => each.worker)], [[], null, [w("w2"), w("w3")]]);
    assert.deepEqual(table.claimAppItem(AGENT, w("w1"), ITEM), { ok: true, already: false });
    assert.equal(table.holderOfAppItem(AGENT, ITEM), w("w1"));
    table.removeWorker(AGENT, w("w1"));
    assert.deepEqual([table.workerOf(AGENT, w("w1")), table.holderOfAppItem(AGENT, ITEM)], [null, null]);
  } finally {
    d.cleanup();
  }
});

test("the one-holding view's unfinished messages are in seq order across holdings (each holding's own order kept), and a leftover Worker without a full holding keeps its git dirs and end report", () => {
  const d = dirs();
  try {
    const table = new DelegationTable(d.dir);
    table.addWorker(AGENT, { worker: w("w1"), since: SINCE }, [
      { worker: w("w1"), mode: "full", object: task(7, "aaaa1111") },
      { worker: w("w1"), mode: "full", object: thread("00000001") },
    ]);
    const at = (message: AgentMessage, seq: number) => ({ ...message, seq });
    table.setUnfinished(AGENT, w("w1"), [at(delivered("m-1", "7a5c0000", 7), 10), at(delivered("m-2", "00000001"), 5), at(delivered("m-3", "7a5c0000", 7), 12), at(delivered("m-4", "00000001"), 7)]);
    assert.deepEqual(table.of(AGENT, w("w1"))!.unfinished!.map((message) => message.message_id), ["m-2", "m-4", "m-1", "m-3"], "by seq, not holding by holding");
    // One holding: its list as it is (not re-sorted).
    table.add(AGENT, { worker: w("w2"), object: thread("00000002") });
    table.setUnfinished(AGENT, w("w2"), [at(delivered("n-1", "00000002"), 9), at(delivered("n-2", "00000002"), 3)]);
    assert.deepEqual(table.of(AGENT, w("w2"))!.unfinished!.map((message) => message.message_id), ["n-1", "n-2"]);
    // A Worker holding nothing, kept by a shutdown with its report: the next start gets its record.
    const report = { workState: { repos: [], readAt: SINCE } as unknown as WorkerWorkState, lastStep: null };
    table.addWorker(AGENT, { worker: w("w3"), since: SINCE, launchId: LAUNCH, gitDirs: [path.join(d.dir, "repo")] });
    table.removeWorker(AGENT, w("w3"), { keepForRestart: [] });
    table.setRetiredReport(AGENT, w("w3"), report);
    const [left] = new DelegationTable(d.dir).leftovers();
    assert.deepEqual(left!.delegations.map((each) => each.worker), [w("w1"), w("w2")]);
    assert.deepEqual(left!.holdingless.map((record) => [record.worker, record.gitDirs, record.endReport, record.launchId]), [[w("w3"), [path.join(d.dir, "repo")], report, LAUNCH]]);
  } finally {
    d.cleanup();
  }
});

test("a conversation keeps the spelling it was given (#Eng-Ops:#7): shown as given, looked up without case; the file keeps it, and a record without it shows its key", () => {
  const d = dirs();
  try {
    const parsed = parseDelegationObject({ target: "#Eng-Ops:#7", taskSourceMessageId: "AAAA1111-0000" });
    assert.deepEqual(parsed, { ok: true, object: { kind: "task", target: "#eng-ops:#7", sourceThread: "#eng-ops:aaaa1111", sourceThreadName: "#Eng-Ops:aaaa1111", name: "#Eng-Ops:#7" } });
    const thread = parseDelegationObject({ target: "#Eng-Ops:Bbbb0001" });
    assert.deepEqual(thread, { ok: true, object: { kind: "thread", target: "#eng-ops:bbbb0001", name: "#Eng-Ops:bbbb0001" } });
    // A lower-case name is its key: nothing beside it (the record stays as before).
    assert.deepEqual(parseDelegationObject({ target: "#general:#7", taskSourceMessageId: null }), { ok: true, object: { kind: "task", target: "#general:#7", sourceThread: null } });
    if (!parsed.ok) throw new Error("parsed");
    const table = new DelegationTable(d.dir);
    table.add(AGENT, { worker: w("w1"), object: parsed.object, since: SINCE });
    for (const spelling of ["#Eng-Ops:#7", "#eng-ops:#7", "#ENG-OPS:#7"]) assert.equal(table.holderOf(AGENT, spelling), w("w1"), spelling);
    assert.equal(objectName(table.list(AGENT)[0]!.object), "#Eng-Ops:#7");
    const conflict = table.conflictWith(AGENT, { kind: "task", target: "#eng-ops:#7" as TaskTarget, sourceThread: null });
    assert.deepEqual([conflict?.heldObject, conflict?.collides], ["#Eng-Ops:#7", "#Eng-Ops:#7"], "one conversation: \"is with\", as named");
    // The next start reads it back, name and all.
    const [left] = new DelegationTable(d.dir).leftovers();
    assert.equal(objectName(left!.delegations[0]!.object), "#Eng-Ops:#7");
    assert.equal(left!.delegations[0]!.object.target, "#eng-ops:#7");
    assert.equal(sourceThreadName(left!.delegations[0]!.object), "#Eng-Ops:aaaa1111", "its source thread as spelled");
    assert.equal(left!.delegations[0]!.object.kind === "task" ? left!.delegations[0]!.object.sourceThread : null, "#eng-ops:aaaa1111", "keyed without case");
    // A record written before names were kept, and one whose name is not its key's: each shows its key.
    writeFileSync(d.file, JSON.stringify({ v: 2, delegations: [
      { worker: "w1", object: { kind: "task", target: "#eng-ops:#7", sourceThread: "#eng-ops:aaaa1111" } },
      { worker: "w2", object: { kind: "thread", target: "#eng-ops:bbbb0001", name: "#Other:Bbbb0001" } },
      { worker: "w3", object: { kind: "task", target: "#eng-ops:#8", sourceThread: "#eng-ops:aaaa1111", sourceThreadName: "#Other:aaaa1111" } },
    ] }));
    const [old] = new DelegationTable(d.dir).leftovers();
    assert.deepEqual(old!.delegations.map((each) => objectName(each.object)), ["#eng-ops:#7", "#eng-ops:bbbb0001", "#eng-ops:#8"]);
    assert.deepEqual(old!.delegations.map((each) => sourceThreadName(each.object)), ["#eng-ops:aaaa1111", null, "#eng-ops:aaaa1111"], "a source thread without its spelling, or with another key's, shows its key");
  } finally {
    d.cleanup();
  }
});
