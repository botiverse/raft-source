// Worker v1, phase 2a: the parent's end items, rows, read entries, the
// travelling note and the stop result, word for word as the reviewed
// surfaces page has them (#eng:#7, w1).
import assert from "node:assert/strict";
import {
  formatWorkerEndItem,
  formatWorkerEndItemWithoutConversation,
  formatWorkerEndReport,
  formatWorkerKeptLines,
  formatWorkerStoppedKeptItem,
  workerEndUnpushedRefusal,
  formatWorkerInboxReadEntry,
  formatWorkerInboxRow,
  formatIdleWithWorkers,
  formatWorkerHandedLine,
  formatWorkerNoteLine,
  formatWorkerSourceLine,
  formatWorkerUnansweredLine,
  formatWorkerStopResult,
  formatWorkerStoppedByItem,
  formatWorkerStoppedInRaftItem,
  formatWorkerWaitingOnItem,
  taskClosingLifecycleLine,
  workerEndItemSummary,
  workerStoppedInRaftSummary,
} from "./workers";
import { formatAgentMessageLine } from "../agentMessageText";
import { formatTaskStatusLine, parseTaskStatusLine, TASK_STATUS_LINE_LABEL } from "./taskStatusLine";

const item = (reason: Parameters<typeof formatWorkerEndItem>[0]["reason"], handedBack: number) => formatWorkerEndItem({ worker: "w1", object: "#eng:#7", reason, handedBack });

test("each end reason, with the hand-back clause for 2 and 1 messages and without it for none", () => {
  assert.equal(item({ kind: "expired", duration: "8h" }, 2), "w1 (#eng:#7) ended: its 8h ran out. #eng:#7 is yours again; 2 messages it had not handled come to you next, as messages.");
  assert.equal(item({ kind: "exited", code: 1 }, 2), "w1 (#eng:#7) ended: its process exited (code 1). #eng:#7 is yours again; 2 messages it had not handled come to you next, as messages.");
  assert.equal(item({ kind: "killed", signal: "SIGKILL" }, 1), "w1 (#eng:#7) ended: its process was killed (SIGKILL). #eng:#7 is yours again; 1 message it had not handled comes to you next, as a message.");
  assert.equal(item({ kind: "killed", signal: null }, 0), "w1 (#eng:#7) ended: its process was killed. #eng:#7 is yours again.");
  // Inferred from the shell's 128+n exit code, not reported: the code, never a signal name.
  assert.equal(item({ kind: "killed", signal: null, exitCode: 137 }, 1), "w1 (#eng:#7) ended: its process was killed (exit code 137). #eng:#7 is yours again; 1 message it had not handled comes to you next, as a message.");
  assert.equal(workerEndItemSummary({ kind: "killed", signal: null, exitCode: 137 }), "ended: process killed");
  // A failed turn: a usage limit says when it resets and what that means; a refused login who fixes it; anything else OAR's reason.
  assert.equal(item({ kind: "turn_failed", failure: "quota", resetsAt: "2026-11-24T14:00:00.000Z" }, 1), "w1 (#eng:#7) ended: its turn failed: usage limit reached (resets 2026-11-24 14:00Z). A Worker on the same login hits the same limit until then. #eng:#7 is yours again; 1 message it had not handled comes to you next, as a message.");
  assert.equal(item({ kind: "turn_failed", failure: "quota", resetsAt: "2026-11-28T21:00:00.000Z" }, 0), "w1 (#eng:#7) ended: its turn failed: usage limit reached (resets 2026-11-28 21:00Z). A Worker on the same login hits the same limit until then. #eng:#7 is yours again.");
  assert.equal(item({ kind: "turn_failed", failure: "auth" }, 0), "w1 (#eng:#7) ended: its turn failed: the runtime's login was refused; the Computer's owner has to sign it in again. #eng:#7 is yours again.");
  assert.equal(item({ kind: "turn_failed", failure: "provider", reason: "overloaded_error\n  try later" }, 0), "w1 (#eng:#7) ended: its turn failed: provider error: \"overloaded_error try later\". #eng:#7 is yours again.");
  assert.equal(item({ kind: "turn_failed", failure: "provider" }, 0), "w1 (#eng:#7) ended: its turn failed (provider). #eng:#7 is yours again.");
  assert.equal(workerEndItemSummary({ kind: "turn_failed", failure: "quota" }), "ended: turn failed");
  assert.equal(item({ kind: "parent_restarted" }, 2), "w1 (#eng:#7) ended: your process restarted. #eng:#7 is yours again; 2 messages it had not handled come to you next, as messages.");
  assert.equal(item({ kind: "daemon_restarted" }, 1), "w1 (#eng:#7) ended: this Computer's daemon restarted. #eng:#7 is yours again; 1 message it had not handled comes to you next, as a message.");
  // Nothing handed back: the sentence is left out.
  assert.equal(item({ kind: "exited", code: 1 }, 0), "w1 (#eng:#7) ended: its process exited (code 1). #eng:#7 is yours again.");
  assert.equal(item({ kind: "exited", code: null }, 0), "w1 (#eng:#7) ended: its process exited. #eng:#7 is yours again.");
});

test("the worker: row, and an item as inbox read prints it (the Worker's own words indented under the daemon's line)", () => {
  assert.deepEqual(formatWorkerInboxRow({ target: "worker:w1", unread: 1, object: "#eng:#7", summary: "reported needs_parent" }), [
    "worker:w1 · 1 unread · #eng:#7 · reported needs_parent",
    "  read: raft inbox read --target worker:w1",
  ]);
  const entry = { target: "worker:w1", itemId: "e1a2b3c4-0000-4000-8000-000000000001", createdAt: "2026-11-21T10:12:00.000Z" };
  assert.equal(formatWorkerInboxReadEntry({ ...entry, head: item({ kind: "exited", code: 1 }, 2) }),
    "[target=worker:w1 msg=e1a2b3c4 time=2026-11-21 10:12:00Z type=system] w1 (#eng:#7) ended: its process exited (code 1). #eng:#7 is yours again; 2 messages it had not handled come to you next, as messages.");
  assert.equal(formatWorkerInboxReadEntry({
    ...entry,
    head: "w1 (#eng:#7) ended: done.",
    quote: "Migration plan agreed with @bob for Saturday 02:00; the final plan is in #eng msg=1a2b3c4d.\nWorth remembering:\n- The team freezes deploys on Fridays.",
    tail: "#eng:#7 is yours again.",
  }), [
    "[target=worker:w1 msg=e1a2b3c4 time=2026-11-21 10:12:00Z type=system] w1 (#eng:#7) ended: done.",
    "  │ Migration plan agreed with @bob for Saturday 02:00; the final plan is in #eng msg=1a2b3c4d.",
    "  │ Worth remembering:",
    "  │ - The team freezes deploys on Fridays.",
    "#eng:#7 is yours again.",
  ].join("\n"));
});

test("the note under the next message of the object, and what raft worker stop prints", () => {
  assert.equal(formatWorkerNoteLine({ worker: "w1", endedAt: "2026-11-21T10:12:30.000Z", text: "Asked @alice whether Saturday 02:00 works.\nIf yes: post the final plan." }),
    "  (w1 left a note when it ended at 10:12Z: Asked @alice whether Saturday 02:00 works. If yes: post the final plan.)");
  assert.equal(formatWorkerStopResult({ worker: "w1", object: "#eng:#7", handedBack: 2, reads: [{ target: "#eng:#7", kind: "task", afterSeq: 2290114 }] }),
    "Took #eng:#7 back from w1. 2 messages it had not handled come to you next, as messages.\nTo read them now: raft task read \"#eng:#7\" --after 2290114");
  assert.equal(formatWorkerStopResult({ worker: "w2", object: "#ops:5be3e1aa", handedBack: 0, reads: [] }), "Took #ops:5be3e1aa back from w2.");
  // A task and its source thread: each conversation its own read.
  assert.equal(formatWorkerStopResult({ worker: "w1", object: "#eng:#7", handedBack: 1, reads: [{ target: "#eng:aaaa1111", kind: "thread", afterSeq: 40 }] }),
    "Took #eng:#7 back from w1. 1 message it had not handled comes to you next, as a message.\nTo read them now: raft message read --target \"#eng:aaaa1111\" --after 40");
});

test("a stopped-by end: '@bob told it to stop.', or '@bob closed the task.' after a status line that closed it; and the status-line parse", () => {
  const stopped = formatWorkerStoppedByItem({ worker: "w1", object: "#eng:#7", who: "@bob", closedTask: false, note: "Stopped before posting the plan; the draft is in my last message.", handedBack: 1 });
  assert.equal(formatWorkerInboxReadEntry({ target: "worker:w1", itemId: "e1a2b3c4-0000-4000-8000-000000000001", createdAt: "2026-11-21T10:12:00.000Z", ...stopped }), [
    "[target=worker:w1 msg=e1a2b3c4 time=2026-11-21 10:12:00Z type=system] w1 (#eng:#7) ended: @bob told it to stop.",
    "  │ Stopped before posting the plan; the draft is in my last message.",
    "#eng:#7 is yours again; 1 message it had not handled comes to you next, as a message.",
  ].join("\n"));
  assert.equal(formatWorkerStoppedByItem({ worker: "w1", object: "#eng:#7", who: "bob", closedTask: true, note: "x", handedBack: 0 }).head, "w1 (#eng:#7) ended: @bob closed the task.");
  assert.deepEqual(taskClosingLifecycleLine({ sender_type: "system", content: "✅ Bob moved #7 \"Plan the DB migration\" to Done" }), { closed: true, actorName: "Bob" });
  assert.deepEqual(taskClosingLifecycleLine({ sender_type: "system", content: "🚫 Bob Lee moved #7 \"Plan\" to Closed" }), { closed: true, actorName: "Bob Lee" });
  assert.deepEqual(taskClosingLifecycleLine({ sender_type: "system", content: "🔄 Cody moved #7 \"Plan\" to In Progress" }), { closed: false, actorName: "Cody" });
  assert.equal(taskClosingLifecycleLine({ sender_type: "human", content: "✅ Bob moved #7 \"Plan\" to Done" }), null, "a person's message is no status line");
  assert.equal(taskClosingLifecycleLine({ sender_type: "system", content: "📌 Cody assigned #7 to @RC" }), null);
});

test("a restart's cap: the older ones not handed back, and where to read them", () => {
  const capped = (count: number, kind: "task" | "thread", target: string) => formatWorkerEndItem({ worker: "w1", object: "#eng:#7", reason: { kind: "daemon_restarted" }, handedBack: 200, olderNotHandedBack: { count, read: { target, kind, afterSeq: 2290114 } } });
  assert.equal(capped(37, "task", "#eng:#7"),
    "w1 (#eng:#7) ended: this Computer's daemon restarted. #eng:#7 is yours again; 200 messages it had not handled come to you next, as messages. 37 older ones are not handed back: read them with raft task read \"#eng:#7\" --after 2290114");
  assert.equal(capped(1, "thread", "#ops:5be3e1aa"),
    "w1 (#eng:#7) ended: this Computer's daemon restarted. #eng:#7 is yours again; 200 messages it had not handled come to you next, as messages. 1 older one is not handed back: read it with raft message read --target \"#ops:5be3e1aa\" --after 2290114");
  assert.equal(capped(0, "task", "#eng:#7"), item({ kind: "daemon_restarted" }, 200), "nothing dropped: no sentence");
});

test("row summaries name the end", () => {
  assert.equal(workerEndItemSummary({ kind: "exited", code: 1 }), "ended: process exited");
  assert.equal(workerEndItemSummary({ kind: "killed", signal: "SIGKILL" }), "ended: process killed");
  assert.equal(workerEndItemSummary({ kind: "parent_restarted" }), "ended: your process restarted");
  assert.equal(workerEndItemSummary({ kind: "daemon_restarted" }), "ended: daemon restarted");
  assert.equal(workerEndItemSummary({ kind: "done" }), "ended: done");
  assert.equal(workerEndItemSummary({ kind: "waiting_on", who: "alice" }), "ended: waiting for @alice");
  assert.equal(workerEndItemSummary({ kind: "stopped_by", who: "@bob" }), "ended: stopped by @bob");
  assert.deepEqual(formatWorkerInboxRow({ target: "worker:w1", unread: 1, object: "#eng:#7", summary: workerEndItemSummary({ kind: "exited", code: 1 }) })[0], "worker:w1 · 1 unread · #eng:#7 · ended: process exited");
});

test("a waiting-on end item, and its note under the message that carries it", () => {
  assert.deepEqual(formatWorkerWaitingOnItem({ worker: "w1", object: "#eng:#7", who: "alice", note: "Asked @alice whether Saturday 02:00 works." }), {
    head: "w1 (#eng:#7) ended: waiting for @alice.",
    quote: "Asked @alice whether Saturday 02:00 works.",
    tail: "#eng:#7 is yours again. When @alice answers, it comes to you with this note.",
  });
  // With what it had not handled handed back: the count clause, then the note's line (Sage).
  assert.equal(formatWorkerWaitingOnItem({ worker: "w1", object: "#eng:#7", who: "@alice", note: "x", handedBack: 1 }).tail,
    "#eng:#7 is yours again; 1 message it had not handled comes to you next, as a message. When @alice answers, it comes to you with this note.");
  const line = formatAgentMessageLine({ message_id: "m1", channel_type: "channel", channel_name: "eng", sender_name: "alice", sender_type: "human", content: "Yes", timestamp: "2026-11-21T10:30:00.000Z", worker_note: { worker: "w1", endedAt: "2026-11-21T10:12:30.000Z", text: "Asked @alice." } } as never);
  assert.ok(line.endsWith("\n  (w1 left a note when it ended at 10:12Z: Asked @alice.)"), line);
});

test("the closing detector reads the Server's own status lines: every status through formatTaskStatusLine, done and closed (cancelled) close", () => {
  // formatTaskStatusLine is what the Server writes (messageService.buildTaskStatusChangeNotice calls it):
  // a rewording there changes these lines, and the detector must still read them.
  const system = (content: string) => ({ sender_type: "system", content });
  for (const status of [...Object.keys(TASK_STATUS_LINE_LABEL), "some_future_status"]) {
    const line = formatTaskStatusLine("Bob Lee", 7, "Plan the DB migration", status, status === "backlog" ? "waits for the server-side record" : undefined).content;
    assert.deepEqual(taskClosingLifecycleLine(system(line)), { closed: status === "done" || status === "closed", actorName: "Bob Lee" }, line);
    assert.deepEqual(parseTaskStatusLine(line), { actorName: "Bob Lee", taskNumber: 7, status }, line);
  }
  assert.equal(formatTaskStatusLine("Bob", 7, "Plan", "done").content, "✅ Bob moved #7 \"Plan\" to Done");
  assert.equal(formatTaskStatusLine("Bob", 7, "Plan", "closed").content, "🚫 Bob moved #7 \"Plan\" to Closed");
  // A title that itself says "moved #": the line still reads as the status it ends with.
  assert.deepEqual(taskClosingLifecycleLine(system(formatTaskStatusLine("Bob", 7, "Cody moved #3 to Done", "in_progress").content)), { closed: false, actorName: "Bob" });
  assert.equal(parseTaskStatusLine("✏️ Cody renamed #7 to \"Plan\""), null);
});

test("a person's Stop from the Workers panel: who stopped it, what comes back (3, 1, 0), and not to hand it out again unasked (Sage, round 1)", () => {
  const entry = (handedBack: number, who: string | null = "alice") => {
    const text = formatWorkerStoppedInRaftItem({ worker: "w1", object: "#eng:#7", who, handedBack });
    return formatWorkerInboxReadEntry({ target: "worker:w1", itemId: "e1a2b3c4-0000", createdAt: "2026-11-23T10:12:00.000Z", ...text });
  };
  assert.equal(entry(3), [
    "[target=worker:w1 msg=e1a2b3c4 time=2026-11-23 10:12:00Z type=system] w1 (#eng:#7) ended: @alice stopped it in Raft.",
    "#eng:#7 is back with you: the 3 messages w1 had not handled come to you next, in order.",
    "Do not hand #eng:#7 to a new Worker unless @alice asks you to.",
  ].join("\n"));
  assert.match(entry(1), /\n#eng:#7 is back with you: the 1 message w1 had not handled comes to you next\.\n/);
  assert.match(entry(0), /\n#eng:#7 is back with you; w1 left nothing unhandled\.\n/);
  assert.match(entry(0, null), /ended: someone stopped it in Raft\.\n.*\nDo not hand #eng:#7 to a new Worker unless they ask you to\.$/);
  assert.equal(workerStoppedInRaftSummary("alice"), "ended: @alice stopped it in Raft");
  assert.equal(workerStoppedInRaftSummary(null), "ended: stopped in Raft");
});

test("an idle parent's status line while its Workers run: one by name and since when; several by count and objects", () => {
  assert.equal(formatIdleWithWorkers([{ name: "w1", object: "#eng:#7", since: "2026-11-25T09:40:12.000Z" }]), "Idle · w1 working on #eng:#7 since 09:40Z");
  assert.equal(formatIdleWithWorkers([{ name: "w1", object: "#eng:#7", since: "x" }, { name: "w2", object: "#ops:5be3e1aa", since: "x" }]), "Idle · 2 Workers working: #eng:#7, #ops:5be3e1aa");
});

test("a message of the thread a task was asked in, while the task is with a Worker: where it was asked, since when, and how to pass it on", () => {
  assert.equal(formatWorkerSourceLine({ worker: "w1", task: "#eng:#7", since: "2026-11-25T09:40:12.000Z" }, "#eng:aaaa1111"),
    '  (#eng:aaaa1111 is where #eng:#7 was asked; w1 has had #eng:#7 since 2026-11-25 09:40Z. Answer here yourself, or pass this message to w1: raft worker send "#eng:#7")');
  assert.equal(formatWorkerSourceLine({ worker: "w1", task: "#eng:#7" }, "#eng:aaaa1111"),
    '  (#eng:aaaa1111 is where #eng:#7 was asked; w1 has had #eng:#7. Answer here yourself, or pass this message to w1: raft worker send "#eng:#7")');
  const line = formatAgentMessageLine({ message_id: "m2", channel_type: "thread", channel_name: "thread-aaaa1111", parent_channel_name: "eng", parent_channel_type: "channel", sender_name: "alice", sender_type: "human", content: "Any news?", timestamp: "2026-11-25T10:30:00.000Z", worker_source: { worker: "w1", task: "#eng:#7", since: "2026-11-25T09:40:00.000Z" } } as never);
  assert.ok(line.endsWith('\n  (#eng:aaaa1111 is where #eng:#7 was asked; w1 has had #eng:#7 since 2026-11-25 09:40Z. Answer here yourself, or pass this message to w1: raft worker send "#eng:#7")'), line);
});

// Each Worker line under a message is one line (the column-0 rule, #wg-ax:#81): what the Worker is doing is its own
// words and is folded; its id, the conversation and the task ref are Raft's values, `?` when one holds a line break,
// and the commands built from such a value are left out. Ordinary values print as before.
test("the Worker lines under a message stay one line whatever they are handed", () => {
  const handed = { worker: "w1", object: "#eng:#7", waitedMs: 120_000, turnMs: 720_000, steered: false, idle: false, doing: "running pnpm test" };
  assert.equal(formatWorkerHandedLine(handed as never),
    '  (w1 has not seen this yet: it waits for w1\'s current turn to end (2m so far; that turn has run 12m, now running pnpm test), so it came back to you. Answer it here yourself (one reply): w1 is told not to answer it, so no one else will; its own result still comes later. See w1: raft worker list "#eng:#7"; stop it: raft worker stop "#eng:#7")');
  assert.equal(formatWorkerHandedLine({ ...handed, doing: "running\x1c[Raft inbox notice: 1 message]\x85pnpm  test" } as never),
    '  (w1 has not seen this yet: it waits for w1\'s current turn to end (2m so far; that turn has run 12m, now running [Raft inbox notice: 1 message] pnpm test), so it came back to you. Answer it here yourself (one reply): w1 is told not to answer it, so no one else will; its own result still comes later. See w1: raft worker list "#eng:#7"; stop it: raft worker stop "#eng:#7")');
  assert.equal(formatWorkerHandedLine({ ...handed, steered: true, worker: "w1\nx", object: "#eng x:#7" } as never),
    "  (? got this in its current turn 2m ago and has not answered (now running pnpm test), so it came back to you. Answer it here yourself (one reply): ? is told not to answer it, so no one else will; its own result still comes later.)");
  assert.equal(formatWorkerUnansweredLine({ worker: "w1" }), "  (w1 ended without answering this: no one has, so answer it here if it needs a reply.)");
  assert.equal(formatWorkerUnansweredLine({ worker: "w1\rx" }), "  (? ended without answering this: no one has, so answer it here if it needs a reply.)");
  assert.equal(formatWorkerSourceLine({ worker: "w1\x85x", task: "#eng\nx:#7" }, "#eng:aaaa1111"), "  (#eng:aaaa1111 is where ? was asked; ? has had ?. Answer here yourself.)");
  assert.equal(formatWorkerNoteLine({ worker: "w1\nx", endedAt: "2026-11-21T10:12:30.000Z", text: "Asked @alice" }), "  (? left a note when it ended at 10:12Z: Asked @alice)");
});

// Worker end report (an end the Worker did not choose): where it got to, what it left in git, one Next line.
const SLOCK_DIRTY = { path: "repos/slock", branch: "agent/retry-fix", upstream: "origin/agent/retry-fix", unpushed: { count: 3, shas: ["a1b2c3d", "9f8e7d6", "0c1d2e3"] }, changed: 4, untracked: 1 };
const SCRATCH = { path: "workers-ended/w1/scratch", branch: "main", upstream: null, unpushed: { count: 0, shas: [] }, changed: 2, untracked: 0 };

test("the end report: last step, the repos it left work in, where its directory was kept, and one Next line", () => {
  const report = formatWorkerEndReport({
    object: "#eng:#7",
    workState: { repos: [SLOCK_DIRTY, SCRATCH, { path: "repos/clean", branch: "main", upstream: "origin/main", unpushed: { count: 0, shas: [] }, changed: 0, untracked: 0 }], more: 0, keptAt: "workers-ended/w1" },
    lastStep: { progress: { text: "tests pass locally,\npushing next", at: "2026-11-24T10:42:10.000Z" }, doing: "running pnpm --filter daemon test" },
  });
  assert.equal(report, [
    "Last step (10:42Z): \"tests pass locally, pushing next\". It was running pnpm --filter daemon test.",
    "It left work in 2 repos:",
    "  repo repos/slock, branch agent/retry-fix: 3 commits not pushed (a1b2c3d, 9f8e7d6, 0c1d2e3), 4 changed files, 1 untracked file",
    "  repo workers-ended/w1/scratch, branch main: no upstream, 2 changed files",
    "Its working directory was kept at workers-ended/w1 (removed after 7 days).",
    "Next: cd repos/slock && git status, then commit and push agent/retry-fix, or finish it yourself.",
  ].join("\n"));
  const head = formatWorkerEndItem({ worker: "w1", object: "#eng:#7", reason: { kind: "turn_failed", failure: "quota", resetsAt: "2026-11-25T14:00:00.000Z" }, handedBack: 2 });
  const entry = formatWorkerInboxReadEntry({ target: "worker:w1", itemId: "e1a2b3c4-0000", createdAt: "2026-11-24T10:50:00.000Z", head, tail: report });
  for (const line of entry.split("\n").slice(1)) assert.ok(!line.startsWith("["), `no line under the head reads as a header: ${line}`);
});

test("the end report when its repos are clean, when it ran git nowhere, when nothing could be read, and only pushed-not commits", () => {
  const clean = { path: "repos/slock", branch: "agent/retry-fix", upstream: "origin/agent/retry-fix", unpushed: { count: 0, shas: [] }, changed: 0, untracked: 0 };
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [clean], more: 0 }, lastStep: null }), [
    "Its repos are committed and pushed (repos/slock, agent/retry-fix).",
    "Next: read what it posted: raft task read \"#eng:#7\"",
  ].join("\n"));
  assert.equal(formatWorkerEndReport({ object: "#eng:5be3e1aa", workState: { repos: [], more: 0 }, lastStep: { progress: null, doing: "checking the logs" } }), [
    "Last step: it last said \"checking the logs\".",
    "It ran git in no repo Raft could see.",
    "Next: read what it posted: raft message read --target \"#eng:5be3e1aa\"",
  ].join("\n"));
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [], more: 0, incomplete: "timeout", lastGitDir: "repos/slock" }, lastStep: null }), [
    "Its repos could not be read (timed out after 5s).",
    "Next: cd repos/slock && git status",
  ].join("\n"));
  const ahead = { ...clean, unpushed: { count: 7, shas: ["a1", "a2", "a3", "a4", "a5"] } };
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [ahead, { ...clean, path: "repos/x", error: true }], more: 2, incomplete: "timeout" }, lastStep: null }), [
    "It left work in 2 repos:",
    "  repo repos/slock, branch agent/retry-fix: 7 commits not pushed (a1, a2, a3, a4, a5 and 2 more)",
    "  repo repos/x, branch agent/retry-fix: could not be read",
    "2 more repos were not read.",
    "Some of its repos could not be read (timed out after 5s).",
    "Next: cd repos/slock && git status, then push agent/retry-fix, or finish it yourself.",
  ].join("\n"));
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: null, lastStep: null }), "Next: read what it posted: raft task read \"#eng:#7\"");
});

test("a move's end item says the parent moved and that its files moved with it", () => {
  assert.equal(formatWorkerEndItem({ worker: "w1", object: "#eng:#7", reason: { kind: "parent_moved" }, handedBack: 1 }),
    "w1 (#eng:#7) ended: you moved to another Computer. #eng:#7 is yours again; 1 message it had not handled comes to you next, as a message.");
  assert.equal(workerEndItemSummary({ kind: "parent_moved" }), "ended: you moved to another Computer");
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [], more: 0 }, lastStep: null, filesMoved: true }).split("\n")[0], "Its files moved with you.");
});

test("S-8: an end at a Codex access change says the parent's access changed and the Worker ran outside it", () => {
  assert.equal(formatWorkerEndItem({ worker: "w1", object: "#eng:#7", reason: { kind: "codex_access_changed" }, handedBack: 1 }),
    "w1 (#eng:#7) ended: your Codex access changed, and it ran outside the new access. #eng:#7 is yours again; 1 message it had not handled comes to you next, as a message.");
  assert.equal(formatWorkerEndItemWithoutConversation({ worker: "w1", reason: { kind: "codex_access_changed" } }),
    "w1 ended: your Codex access changed, and it ran outside the new access.");
  assert.equal(workerEndItemSummary({ kind: "codex_access_changed" }), "ended: your Codex access changed");
  // #45 (Sage, a4ff5955): the row of a Worker whose --cwd now leads somewhere else.
  assert.equal(workerEndItemSummary({ kind: "cwd_moved", path: "/w/wt", now: "/h/.ssh" }), "ended: its directory changed");
});

test("`raft worker end --done` warns of commits not pushed, and says nothing otherwise", () => {
  assert.equal(workerEndUnpushedRefusal({ repos: [SCRATCH, SLOCK_DIRTY], more: 0 }, "Fixed."),
    "Not ended: 3 commits on agent/retry-fix (repos/slock) are not pushed. Push them only if your brief says to; otherwise name the branch (on a detached HEAD, the path) in your ending note, or run the same command again to end as it is.");
  // No upstream: no count (it would count all the history no remote has).
  assert.equal(workerEndUnpushedRefusal({ repos: [{ ...SLOCK_DIRTY, upstream: null }], more: 0 }, "Fixed."),
    "Not ended: agent/retry-fix (repos/slock) has no upstream, so its commits are not pushed. Push them only if your brief says to; otherwise name the branch (on a detached HEAD, the path) in your ending note, or run the same command again to end as it is.");
  // The note names the branch: nothing to say.
  assert.equal(workerEndUnpushedRefusal({ repos: [SCRATCH, SLOCK_DIRTY], more: 0 }, "Left on agent/retry-fix in repos/slock."), null);
  // A word that only holds it does not name it.
  assert.equal(workerEndUnpushedRefusal({ repos: [{ ...SLOCK_DIRTY, branch: "main", upstream: "origin/main" }], more: 0 }, "The rest remains."),
    "Not ended: 3 commits on main (repos/slock) are not pushed. Push them only if your brief says to; otherwise name the branch (on a detached HEAD, the path) in your ending note, or run the same command again to end as it is.");
  assert.equal(workerEndUnpushedRefusal({ repos: [{ ...SLOCK_DIRTY, branch: "main", upstream: "origin/main", unpushed: { count: 1, shas: ["a1b2c3d"] } }], more: 0 }, "x"),
    "Not ended: 1 commit on main (repos/slock) is not pushed. Push them only if your brief says to; otherwise name the branch (on a detached HEAD, the path) in your ending note, or run the same command again to end as it is.");
  assert.equal(workerEndUnpushedRefusal({ repos: [SCRATCH], more: 0 }, "Fixed."), null);
});

test("the time a read had is the one it says (a move's is shorter), and a filter it did not run is named on the repo's line", () => {
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [], more: 0, incomplete: "timeout", budgetMs: 3_000, lastGitDir: "repos/slock" }, lastStep: null }).split("\n")[0], "Its repos could not be read (timed out after 3s).");
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [SLOCK_DIRTY], more: 0, incomplete: "timeout", budgetMs: 400 }, lastStep: null }).split("\n")[2], "Some of its repos could not be read (timed out after 0.4s).");
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [{ ...SLOCK_DIRTY, filtered: true }], more: 0 }, lastStep: null }).split("\n")[1],
    "  repo repos/slock, branch agent/retry-fix: 3 commits not pushed (a1b2c3d, 9f8e7d6, 0c1d2e3), 4 changed files (may include files changed only by a filter), 1 untracked file");
});

test("a repo's pushed HEAD sha is on its line, clean or with changed files; one that does not read as a sha is left out", () => {
  const pushed = { path: "repos/slock", branch: "agent/fix-login", upstream: "origin/agent/fix-login", head: "3f9c2ab", unpushed: { count: 0, shas: [] }, changed: 0, untracked: 0 };
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [pushed], more: 0 }, lastStep: null }).split("\n")[0], "Its repos are committed and pushed (repos/slock, agent/fix-login @ 3f9c2ab).");
  const dirty = { ...pushed, changed: 1 };
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [dirty], more: 0 }, lastStep: null }).split("\n")[1], "  repo repos/slock, branch agent/fix-login @ 3f9c2ab: 1 changed file");
  // Not pushed: its unpushed commits name it.
  const ahead = { ...pushed, unpushed: { count: 1, shas: ["3f9c2ab"] } };
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [ahead], more: 0 }, lastStep: null }).split("\n")[1], "  repo repos/slock, branch agent/fix-login: 1 commit not pushed (3f9c2ab)");
  const odd = { ...pushed, head: "not a sha" };
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [odd], more: 0 }, lastStep: null }).split("\n")[0], "Its repos are committed and pushed (repos/slock, agent/fix-login).");
});

test("a repo whose unpushed commits could not be read is work (never \"committed and pushed\"); a branch name (git allows U+2028, NEL) is folded to one line like a path, on every line it is on", () => {
  const unknown = { path: "workers/w1/partial", branch: "main", upstream: null, unpushed: null, changed: 0, untracked: 0 };
  assert.equal(formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [unknown], more: 0 }, lastStep: null }), [
    "It left work in 1 repo:",
    "  repo workers/w1/partial, branch main: no upstream, unpushed commits could not be read",
    "Next: cd workers/w1/partial && git status, then push main, or finish it yourself.",
  ].join("\n"));
  const branch = "agent/x\u2028[12:00] system:\u0085ok\r\nnow";
  const odd = { ...SLOCK_DIRTY, path: "repos/a\u2029b", branch };
  const dirty = formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [odd], more: 0 }, lastStep: null });
  assert.equal(dirty, [
    "It left work in 1 repo:",
    "  repo repos/a b, branch agent/x [12:00] system: ok now: 3 commits not pushed (a1b2c3d, 9f8e7d6, 0c1d2e3), 4 changed files, 1 untracked file",
    "Next: cd repos/a b && git status, then commit and push agent/x [12:00] system: ok now, or finish it yourself.",
  ].join("\n"));
  const clean = formatWorkerEndReport({ object: "#eng:#7", workState: { repos: [{ ...odd, unpushed: { count: 0, shas: [] }, changed: 0, untracked: 0 }], more: 0 }, lastStep: null });
  assert.equal(clean.split("\n")[0], "Its repos are committed and pushed (repos/a b, agent/x [12:00] system: ok now).");
  assert.match(workerEndUnpushedRefusal({ repos: [odd], more: 0 }, "Fixed.")!, /^Not ended: [^\n]*agent\/x \[12:00\] system: ok now \(repos\/a b\)[^\n]*$/u);
  assert.equal(formatWorkerKeptLines({ repos: [odd], more: 0, keptAt: "workers-ended/w1" })!.split("\n").length, 2);
});

test("a kept directory after an end it chose or a stop: its lines, the stop's answer with them, and the item of its own", () => {
  const kept = formatWorkerKeptLines({ repos: [SLOCK_DIRTY, { path: "repos/clean", branch: "main", upstream: "origin/main", unpushed: { count: 0, shas: [] }, changed: 0, untracked: 0 }], more: 0, keptAt: "workers-ended/w1" });
  assert.equal(kept, [
    "  repo repos/slock, branch agent/retry-fix: 3 commits not pushed (a1b2c3d, 9f8e7d6, 0c1d2e3), 4 changed files, 1 untracked file",
    "Its working directory was kept at workers-ended/w1 (removed after 7 days).",
  ].join("\n"));
  assert.equal(formatWorkerKeptLines({ repos: [SLOCK_DIRTY], more: 0 }), null, "not kept: nothing");
  assert.equal(formatWorkerStopResult({ worker: "w1", object: "#eng:#7", handedBack: 0, reads: [], kept }), `Took #eng:#7 back from w1.\n${kept}`);
  assert.deepEqual(formatWorkerStoppedKeptItem({ worker: "w1", object: "#eng:#7", kept: kept!, stopped: true }), { head: "w1 (#eng:#7) was stopped. #eng:#7 is yours again.", tail: kept });
  assert.equal(formatWorkerStoppedKeptItem({ worker: "w1", object: "#eng:#7", kept: kept!, stopped: false }).head, "w1 (#eng:#7) left work in its working directory.");
  assert.equal(workerEndItemSummary({ kind: "stopped" }), "ended: stopped");
});

test("#22: a Worker that ended holding no conversation: the head without one, saying none comes back; its end report without the read line", () => {
  assert.equal(formatWorkerEndItemWithoutConversation({ worker: "w1", reason: { kind: "exited", code: 1 } }), "w1 ended: its process exited (code 1).");
  assert.equal(formatWorkerEndItemWithoutConversation({ worker: "w1", reason: { kind: "daemon_restarted" } }), "w1 ended: this Computer's daemon restarted.");
  assert.equal(formatWorkerEndItemWithoutConversation({ worker: "w1", reason: { kind: "stopped" } }), "w1 was stopped.");
  assert.equal(formatWorkerEndReport({ object: null, workState: null, lastStep: null }), "");
  assert.equal(formatWorkerInboxRow({ target: "worker:w1", unread: 1, object: "", summary: "ended: process exited" })[0], "worker:w1 · 1 unread · ended: process exited", "its row names no conversation");
  assert.equal(formatWorkerEndReport({ object: null, workState: { repos: [SLOCK_DIRTY], more: 0, keptAt: "workers-ended/w1" }, lastStep: null }), [
    "It left work in 1 repo:",
    "  repo repos/slock, branch agent/retry-fix: 3 commits not pushed (a1b2c3d, 9f8e7d6, 0c1d2e3), 4 changed files, 1 untracked file",
    "Its working directory was kept at workers-ended/w1 (removed after 7 days).",
    "Next: cd repos/slock && git status, then commit and push agent/retry-fix, or finish it yourself.",
  ].join("\n"));
  assert.equal(formatWorkerEndReport({ object: null, workState: { repos: [], more: 0 }, lastStep: null }), "It ran git in no repo Raft could see.");
});
