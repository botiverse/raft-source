// Worker v1, phase 2c: the frame, the items of a report and an end, the
// parent's prompt section and the stop rule, word for word as the reviewed
// surfaces page (v16) has them (@tenny, w1, #eng:#7 "Plan the DB migration").
import assert from "node:assert/strict";
import {
  formatWorkerDoneItem,
  formatWorkerDuration,
  formatWorkerEnded,
  formatWorkerFrame,
  formatWorkerList,
  formatWorkerProgressItem,
  formatWorkerReported,
  formatWorkerReportItem,
  formatWorkerStarted,
  isWorkerStopMessage,
  workerChoiceIgnoredRefusal,
  workerChoicePinnedRefusal,
  workerDaemonTooOldRefusal,
  workerEffortUnknownRefusal,
  workerModelUnknownRefusal,
  PARENT_WORKERS_PROMPT_SECTION,
  formatWorkerRuntimesNotice,
  formatWorkerRuntimes,
  workerComputerPinnedRefusal,
  workerRuntimeRefusal,
  parseWorkerExpiresIn,
  workerPersonHandle,
  workerReportSummary,
  workerTopLevelRefusal,
  workerFollowedEndLine,
  workerEndOtherHeldLine,
} from "./workerCli";
import { formatWorkerInboxReadEntry, formatWorkerStopResult } from "./workers";

const BRIEF = [
  "Goal: get the migration window agreed with @bob and post the final plan.",
  "Known: the schema change is in PR botiverse/x#12.",
  "Do not touch: the deploy settings.",
  "Deliverables path: ~/work/migration (put any file that must be kept here)",
].join("\n");

const COMMON = (object: string) => `New messages there come to you as messages usually do. Handle them yourself.
Do not ask whether to do something: do it.
Do not write memory files. Put what is worth remembering in raft worker end --done.
Put any file that must outlive you where the brief says, never only in your working directory: it is deleted when you end.
Reach @tenny in these cases, with the text on stdin:
  raft worker report --kind out_of_scope    someone wants something outside your conversation: quote them
  raft worker report --kind needs_decision  it needs someone who is not in your conversation, or @tenny's own say
  raft worker report --kind needs_parent    you need something only @tenny has: its memory, an agreement made elsewhere, a credential
Besides those cases, keep @tenny current with raft worker report --kind progress: one short line. It does not wake @tenny; each one replaces the one before.
The test: if @tenny were asked about this work elsewhere right now, would it answer wrong? Then send one. Yes: a person changed their mind, something was decided, the direction changed, you are stuck. No: the ordinary back-and-forth.
If the brief says how often to report progress, do that.
After a report, keep working on what you can. If nothing is left until @tenny answers, finish your turn and do not run raft worker end: the answer comes to you as a message. --waiting-on is only for someone you asked in ${object}, never @tenny.
End with one of these, the text on stdin:
  raft worker end --done               the work is finished: what came of it, then a "Worth remembering:" section
  raft worker end --waiting-on @<name> you asked someone there and are waiting: where you stopped, what to do once they answer
  raft worker end --stopped-by @<name> a person told you to stop: end at once, one line on where you stopped. Do not decide what they meant
Messages from @tenny about this work come from worker:parent; answer them with raft worker report, not in the conversation.
When a send is held because new messages arrived, read them first, as usual.`;

test("the frame of a task conversation: the page's lines, the brief quoted under them, then the common part", () => {
  assert.equal(formatWorkerFrame({ parentHandle: "tenny", object: "#eng:#7", kind: "task", taskTitle: "Plan the DB migration", brief: BRIEF }), `You are working for @tenny on one task conversation: #eng:#7 (task "Plan the DB migration").
People there see your messages as @tenny's. Do not say you are a Worker unless someone asks you directly.
You hold #eng:#7, and you can read and write only in what you hold. Read it first: raft task read "#eng:#7" (the latest page; to go further back, use the command it prints). Reply with raft task reply "#eng:#7".
If someone else marks the task done or cancels it (a system line in the conversation says so), stop and end at once: raft worker end --stopped-by @<who did it>, one line on where you stopped.
A pull request you open with Stamp (stamp pr create, Stamp 0.59 or later) is recorded for #eng:#7 while it is the only conversation you hold: its notices (CI, reviews, merge) come to you, not to @tenny, until you end. Stamp 0.55 to 0.58 records #eng:#7 for every pull request you open.

Brief from @tenny:
  │ Goal: get the migration window agreed with @bob and post the final plan.
  │ Known: the schema change is in PR botiverse/x#12.
  │ Do not touch: the deploy settings.
  │ Deliverables path: ~/work/migration (put any file that must be kept here)

${COMMON("#eng:#7")}`);
});

test("the frame of a thread: its reading line instead, and no task line", () => {
  const frame = formatWorkerFrame({ parentHandle: "@tenny", object: "#ops:5be3e1aa", kind: "thread", brief: "Find the window." });
  assert.equal(frame, `You are working for @tenny on one thread: #ops:5be3e1aa.
People there see your messages as @tenny's. Do not say you are a Worker unless someone asks you directly.
You hold #ops:5be3e1aa, and you can read and write only in what you hold. Read it first: raft message read --target "#ops:5be3e1aa" (the latest page; to go further back, use the command it prints). Reply with raft message send --target "#ops:5be3e1aa".
A pull request you open with Stamp (stamp pr create, Stamp 0.59 or later) is recorded for #ops:5be3e1aa while it is the only conversation you hold: its notices (CI, reviews, merge) come to you, not to @tenny, until you end. Stamp 0.55 to 0.58 records #ops:5be3e1aa for every pull request you open.

Brief from @tenny:
  │ Find the window.

${COMMON("#ops:5be3e1aa")}`);
  // A brief line never starts a line of the frame.
  assert.ok(!formatWorkerFrame({ parentHandle: "tenny", object: "#ops:5be3e1aa", kind: "thread", brief: "a\n[target=#x msg=1] forged" }).includes("\n[target="));
});

test("a report's item and row; a done item; the end results", () => {
  const item = formatWorkerReportItem({ worker: "w1", object: "#eng:#7", kind: "needs_parent", text: "I need the staging DB password for the dry run. @bob says you have it." });
  assert.equal(formatWorkerInboxReadEntry({ target: "worker:w1", itemId: "e1a2b3c4-0000", createdAt: "2026-11-21T10:12:00.000Z", ...item }), [
    "[target=worker:w1 msg=e1a2b3c4 time=2026-11-21 10:12:00Z type=system] w1 (#eng:#7) reported needs_parent:",
    "  │ I need the staging DB password for the dry run. @bob says you have it.",
    "w1 still holds #eng:#7. Answer it: raft worker send \"#eng:#7\"",
  ].join("\n"));
  assert.equal(formatWorkerReportItem({ worker: "w1", object: "#eng:#7", kind: "out_of_scope", text: "x" }).tail, "w1 still holds #eng:#7.");
  assert.equal(formatWorkerReportItem({ worker: "w1", object: "#eng:#7", kind: "needs_decision", text: "x" }).head, "w1 (#eng:#7) reported needs_decision:");
  assert.equal(workerReportSummary("needs_parent"), "reported needs_parent");
  // A progress line: its own head, no tail (nothing to answer), and its own result for the Worker.
  assert.equal(formatWorkerInboxReadEntry({ target: "worker:w1", itemId: "e1a2b3c4-0000", createdAt: "2026-11-21T10:12:00.000Z", ...formatWorkerProgressItem({ worker: "w1", object: "#eng:#7", text: "@bob moved the window to Sunday." }) }), [
    "[target=worker:w1 msg=e1a2b3c4 time=2026-11-21 10:12:00Z type=system] w1 (#eng:#7) progress:",
    "  │ @bob moved the window to Sunday.",
  ].join("\n"));
  assert.equal(formatWorkerReported("tenny"), "Reported to @tenny. Keep working on what does not need it; the answer comes as a message.");
  assert.equal(formatWorkerReported("tenny", "progress"), "Progress noted for @tenny. It replaces your last progress line and does not wake @tenny. Keep working.");
  const done = formatWorkerDoneItem({ worker: "w1", object: "#eng:#7", text: "Migration plan agreed with @bob for Saturday 02:00; the final plan is in #eng msg=1a2b3c4d.\nWorth remembering:\n- The team freezes deploys on Fridays.", handedBack: 0 });
  assert.equal(formatWorkerInboxReadEntry({ target: "worker:w1", itemId: "e1a2b3c4-0000", createdAt: "2026-11-21T10:12:00.000Z", ...done }), [
    "[target=worker:w1 msg=e1a2b3c4 time=2026-11-21 10:12:00Z type=system] w1 (#eng:#7) ended: done.",
    "  │ Migration plan agreed with @bob for Saturday 02:00; the final plan is in #eng msg=1a2b3c4d.",
    "  │ Worth remembering:",
    "  │ - The team freezes deploys on Fridays.",
    "#eng:#7 is yours again.",
  ].join("\n"));
  assert.equal(formatWorkerDoneItem({ worker: "w1", object: "#eng:#7", text: "x", handedBack: 2 }).tail, "#eng:#7 is yours again; 2 messages it had not handled come to you next, as messages.");
  assert.equal(formatWorkerEnded("#eng:#7", "tenny"), "Ended. #eng:#7 is @tenny's again. End your turn now.");
  assert.equal(formatWorkerEnded("#eng:#7", "tenny", "@alice"), "Ended. #eng:#7 is @tenny's again; when @alice answers, @tenny gets it with your note. End your turn now.");
  assert.equal(workerTopLevelRefusal("dm:@alice", "dm"), "dm:@alice is a DM. A Worker can hold a thread or a task conversation, not a whole channel or DM.\nNext: hand out one thread in it (raft worker start --target \"dm:@alice:<shortid>\"), or answer there yourself.");
});

test("the parent's ## Workers section, word for word", () => {
  assert.equal(PARENT_WORKERS_PROMPT_SECTION, `## Workers
You can hand a thread or a task conversation to a Worker on this Computer: raft worker start.
Decide each time. Defaults (your owner may change them):
1. You took on a task: hand out its task conversation.
2. A thread needs work done (looking things up, changing, running something), or will take more than one round: hand it out.
3. Do it yourself instead when one or two sentences answer it, it takes only a few minutes, it is a review or judgement someone asked of you, or you are in a back-and-forth with someone there right now (finish that first).
Pass --rule with the rule you used.
Choose its model each time (--model, --effort): work with clear bounds that follows rules (checking, summarising, collecting) on a cheaper or faster model or a lower effort; judgement, design, or something important said to people on your own model (leave out --model). If its result falls short, stop it and start it again on your own model. raft worker runtimes lists what this Computer offers.
Once handed out, the conversation is the Worker's: you get none of its messages and cannot write there until it ends or you stop it.
To have a Worker say or do something: raft worker send <worker>. To hand it another conversation or take one back: raft worker delegate <worker> <conversation>, raft worker undelegate <worker> <conversation>. To end it and take back everything it holds: raft worker stop <worker>.
While it is out, the conversation shows in your inbox as 'with w1', not as unread; to know what happened, read its reports (worker:<id> in your inbox) or run raft worker list.
A Worker's progress lines do not wake you; the latest shows in raft worker list and on its conversation's row in raft inbox check. Say in the brief how often you want them ("each step", "only at the end").
Details: raft manual get worker`);
});

test("the stop rule: a whole stop word after trimming punctuation, or one directly followed by punctuation", () => {
  for (const text of ["stop", "Stop!", "  cancel. ", "never mind", "Never mind!!", "停", "停，先别发", "停下", "先停！", "别做了", "不用了。", "算了", "取消", "stop, please", "…stop…"]) {
    assert.equal(isWorkerStopMessage(text), true, text);
  }
  for (const text of ["stop the build?", "please stop", "stopping now", "cancelled the meeting", "don't stop", "停车场在哪", "取消订单的流程是什么", "never mind the tests ship it"]) {
    assert.equal(isWorkerStopMessage(text), false, text);
  }
});

test("--expires-in: minutes or hours, at most 24h; the lifetime as the end item says it", () => {
  assert.equal(parseWorkerExpiresIn("90m"), 90 * 60_000);
  assert.equal(parseWorkerExpiresIn("4h"), 4 * 3_600_000);
  assert.equal(parseWorkerExpiresIn("1h30m"), 90 * 60_000);
  assert.equal(parseWorkerExpiresIn("24h"), 24 * 3_600_000);
  for (const bad of ["2d", "25h", "0m", "", "h", "90", "1.5h", "-1h"]) assert.equal(parseWorkerExpiresIn(bad), null, bad);
  assert.equal(formatWorkerDuration(8 * 3_600_000), "8h");
  assert.equal(formatWorkerDuration(90 * 60_000), "1h30m");
  assert.equal(formatWorkerDuration(32 * 60_000), "32m");
  assert.equal(workerPersonHandle("alice"), "@alice");
  assert.equal(workerPersonHandle("@alice"), "@alice");
  assert.equal(workerPersonHandle(""), null);
  assert.equal(workerPersonHandle("@"), null);
});

test("list rows: one row as the page shows it; columns padded to the widest", () => {
  assert.deepEqual(formatWorkerList([{ object: "#eng:#7", worker: "w1", doing: "drafting the migration plan", forMs: 32 * 60_000, rule: "task conversations always go out" }]), [
    "#eng:#7 (w1)  drafting the migration plan  for 32m  rule: task conversations always go out",
  ]);
  assert.deepEqual(formatWorkerList([
    { object: "#eng:#7", worker: "w1", doing: "x", forMs: 60_000 },
    { object: "#ops:5be3e1aa", worker: "w2", doing: "yy", forMs: 125 * 60_000, waitingFor: { who: "alice", since: "2026-11-21T10:12:59.000Z" } },
  ]), [
    "#eng:#7 (w1)        x   for 1m",
    "#ops:5be3e1aa (w2)  yy  for 2h5m  waiting for @alice since 10:12Z",
  ]);
  // The app items it follows: none says nothing; past WORKER_LIST_FOLLOWS_SHOWN they are counted.
  assert.deepEqual(formatWorkerList([{ object: "#eng:#7", worker: "w1", doing: "x", forMs: 60_000, follows: [] }]), ["#eng:#7 (w1)  x  for 1m"]);
  assert.deepEqual(formatWorkerList([{ object: "#eng:#7", worker: "w1", doing: "x", forMs: 60_000, follows: ["app:stamp/a", "app:stamp/b", "app:stamp/c", "app:stamp/d", "app:stamp/e"] }]), [
    "#eng:#7 (w1)  x  for 1m  follows: app:stamp/a, app:stamp/b, app:stamp/c and 2 more",
  ]);
});

test("the Manual's copy of the ## Workers lines is the prompt's, line for line", async () => {
  const { readFileSync } = await import("node:fs");
  const manual = readFileSync(new URL("../../../../manual/agent-knowledge/worker.md", import.meta.url), "utf8");
  const lines = PARENT_WORKERS_PROMPT_SECTION.split("\n").slice(1, -1);
  assert.ok(manual.includes(`\`\`\`\n${lines.join("\n")}\n\`\`\``), "the Manual quotes the section's lines exactly");
});

test("two tasks from one message: the start receipt names the other Workers sharing its source thread", () => {
  const head = "#eng:#8 is with w2 now. Its messages go to w2, not to you, until w2 ends or you stop it. #eng:abcd1234, where it was asked, stays with you: its new messages come to you.";
  assert.equal(formatWorkerStarted("#eng:#8", "w2", "#eng:abcd1234", null, [{ worker: "w1", object: "#eng:#7" }]), `${head} w1 (#eng:#7) may post there too, on a task from the same message.`);
  assert.equal(formatWorkerStarted("#eng:#8", "w2", "#eng:abcd1234", null, [{ worker: "w1", object: "#eng:#7" }, { worker: "w3", object: "#eng:#9" }, { worker: "w4", object: "#eng:#10" }]), `${head} w1 (#eng:#7), w3 (#eng:#9) and w4 (#eng:#10) may post there too, on tasks from the same message.`);
  assert.equal(formatWorkerStarted("#eng:#8", "w2", "#eng:abcd1234", null, []), head, "none shared");
  assert.equal(formatWorkerStarted("#eng:#8", "w2", "#eng:abcd1234", null, undefined), head, "an older daemon's answer");
});

test("start on another model or effort: the receipt says what it runs on, each refusal starts \"Worker not started: \" and gives the choices and the command to fix", () => {
  const tail = "Its messages go to w1, not to you, until w1 ends or you stop it.";
  assert.equal(formatWorkerStarted("#eng:#7", "w1", null, { runtime: "claude", model: "opus", sameAsYours: true }), `#eng:#7 is with w1 now, on claude / opus (same as yours). ${tail}`);
  assert.equal(formatWorkerStarted("#eng:#7", "w1", null, { runtime: "claude", model: "sonnet", effort: "low" }), `#eng:#7 is with w1 now, on claude / sonnet, effort low. ${tail}`);
  assert.equal(formatWorkerStarted("#eng:#7", "w1", null, { runtime: "grok", model: null, sameAsYours: true }), `#eng:#7 is with w1 now, on grok / its default model (same as yours). ${tail}`);
  assert.equal(formatWorkerStarted("#eng:#7", "w1", null, null), `#eng:#7 is with w1 now. ${tail}`, "an older daemon's answer");
  assert.equal(workerDaemonTooOldRefusal(), "Worker not started: this Computer's daemon is too old to choose a Worker's model or effort. Run it again without --model/--effort (the Worker then runs on your model), or ask whoever connected this Computer to upgrade its daemon.");
  assert.equal(workerDaemonTooOldRefusal("@alice"), "Worker not started: this Computer's daemon is too old to choose a Worker's model or effort. Run it again without --model/--effort (the Worker then runs on your model), or ask @alice to upgrade this Computer's daemon.");
  assert.equal(workerChoiceIgnoredRefusal({ worker: "w1", object: "#eng:#7" }), "Worker stopped: this Computer's daemon ignored the model or effort you gave and started w1 on yours, so w1 was stopped and #eng:#7 is yours again. Run it again without --model/--effort (the Worker then runs on your model), or ask whoever connected this Computer to upgrade its daemon.");
  assert.equal(workerChoicePinnedRefusal({ variable: "ANTHROPIC_MODEL", flag: "--model" }), "Worker not started: your environment sets ANTHROPIC_MODEL, which would override --model. Run it again without --model (the Worker then runs on your model); a person who can edit your settings can remove ANTHROPIC_MODEL.");
  assert.equal(workerChoicePinnedRefusal({ variable: "CLAUDE_CODE_EFFORT_LEVEL", flag: "--effort" }), "Worker not started: your environment sets CLAUDE_CODE_EFFORT_LEVEL, which would override --effort. Run it again without --effort (the Worker then runs at your effort); a person who can edit your settings can remove CLAUDE_CODE_EFFORT_LEVEL.");
  // The stop handed messages back: said as the stop says it.
  assert.equal(
    workerChoiceIgnoredRefusal({ worker: "w1", object: "#eng:#7", handedBack: 2, reads: [{ target: "#eng:#7", kind: "task", afterSeq: 41 }] }),
    "Worker stopped: this Computer's daemon ignored the model or effort you gave and started w1 on yours, so w1 was stopped and #eng:#7 is yours again. 2 messages it had not handled come to you next, as messages. "
      + "Run it again without --model/--effort (the Worker then runs on your model), or ask whoever connected this Computer to upgrade its daemon.\n"
      + formatWorkerStopResult({ worker: "w1", object: "#eng:#7", handedBack: 2, reads: [{ target: "#eng:#7", kind: "task", afterSeq: 41 }] }).split("\n")[1],
  );
  assert.equal(
    workerModelUnknownRefusal({ target: "#eng:#7", runtime: "claude", model: "sonet", available: ["opus", "sonnet", "haiku"], own: "opus" }),
    "Worker not started: \"sonet\" is not a model claude offers on this Computer.\nIts models: opus, sonnet, haiku.\n"
      + "Next: raft worker start --target \"#eng:#7\" --model <id>, with the brief again on stdin or --brief-file; or leave out --model (yours: opus).",
  );
  // A long list: the first 8 and how many more.
  assert.match(workerModelUnknownRefusal({ target: "#eng:#7", runtime: "pi", model: "x", available: Array.from({ length: 11 }, (_, i) => `m${i}`) }), /\nIts models: m0, m1, m2, m3, m4, m5, m6, m7, and 3 more\.\n.*leave out --model to use yours\.$/su);
  assert.equal(
    workerEffortUnknownRefusal({ target: "#eng:#7", runtime: "claude", model: "sonnet", effort: "max", accepted: ["low", "medium", "high"], chosenModel: "sonnet" }),
    "Worker not started: --effort \"max\" is not a level sonnet takes on claude.\nIts levels: low, medium, high.\n"
      + "Next: raft worker start --target \"#eng:#7\" --model sonnet --effort <level>, with the brief again on stdin or --brief-file; or leave out --effort.",
  );
  assert.equal(
    workerEffortUnknownRefusal({ target: "#eng:#7", runtime: "claude", model: "haiku", effort: "low", accepted: [], chosenModel: null }),
    "Worker not started: haiku takes no --effort on claude.\nNext: raft worker start --target \"#eng:#7\", with the brief again on stdin or --brief-file, without --effort.",
  );
  assert.deepEqual(formatWorkerList([{ object: "#eng:#7", worker: "w1", doing: "checking the build", forMs: 5 * 60_000, runsOn: { runtime: "claude", model: "sonnet" } }]), ["#eng:#7 (w1)  claude / sonnet  checking the build  for 5m"]);
});


test("the Workers' runtimes notice (Worker v1 step 2): what changed (a person's change said neutrally, the server's own as the server's), that running Workers keep running, and where to look; nothing when nothing it could choose changed", () => {
  const see = "See what you can choose: raft worker runtimes";
  const off = { serverAllows: ["claude", "codex", "pi"], ownerTurnedOn: [], owner: { name: "alice" } };
  const on = { ...off, ownerTurnedOn: ["codex"] };
  assert.equal(formatWorkerRuntimesNotice(off, on, "claude"), `codex is now turned on for Workers on this Computer. ${see}`);
  assert.equal(formatWorkerRuntimesNotice(off, { ...off, ownerTurnedOn: ["pi", "codex"] }, "claude"), `codex and pi are now turned on for Workers on this Computer. ${see}`);
  assert.equal(formatWorkerRuntimesNotice(on, off, "claude"), `codex is now turned off for Workers on this Computer. Workers already running on it keep running. ${see}`);
  assert.equal(formatWorkerRuntimesNotice({ ...on, owner: null }, { ...off, owner: null }, "claude"), `codex is now turned off for Workers on this Computer. Workers already running on it keep running. ${see}`, "a Public Computer: said the same, without who");
  assert.equal(formatWorkerRuntimesNotice(on, { ...on, serverAllows: ["claude", "pi"] }, "claude"), `This server no longer runs codex Workers on this Computer. Workers already running on it keep running. ${see}`);
  assert.equal(formatWorkerRuntimesNotice({ ...on, serverAllows: ["claude"] }, on, "claude"), `Workers on this Computer can now also run on codex. ${see}`);
  assert.equal(formatWorkerRuntimesNotice(off, { ...off, ownerTurnedOn: ["claude"] }, "claude"), null, "its own runtime is always there");
  assert.equal(formatWorkerRuntimesNotice(off, { ...off, ownerTurnedOn: ["kimi-sdk"] }, "claude"), null, "turned on, but not run here by the Server: nothing it can choose");
  assert.equal(formatWorkerRuntimesNotice(on, on, "claude"), null);
  assert.equal(formatWorkerRuntimesNotice(undefined, on, "claude"), `codex is now turned on for Workers on this Computer. ${see}`);
});

test("model and effort refusals on another runtime (--runtime): the choice sentence and the brief sentence before the command, nothing after it", () => {
  assert.equal(
    workerModelUnknownRefusal({ target: "#eng:#7", runtime: "codex", model: "gpt-x", available: ["gpt-5.5", "gpt-5.5-mini"], chosenRuntime: "codex" }),
    "Worker not started: \"gpt-x\" is not a model codex offers on this Computer.\n"
      + "Its models: gpt-5.5, gpt-5.5-mini.\n"
      + "Choose one of them, or leave out --model for codex's default. Send the brief again on stdin or --brief-file.\n"
      + "Next: raft worker start --target \"#eng:#7\" --runtime codex --model <id>",
  );
  assert.equal(
    workerEffortUnknownRefusal({ target: "#eng:#7", runtime: "codex", model: "gpt-5.5", effort: "max", accepted: ["low", "high"], chosenModel: "gpt-5.5", chosenRuntime: "codex" }),
    "Worker not started: --effort \"max\" is not a level gpt-5.5 takes on codex.\n"
      + "Its levels: low, high.\n"
      + "Choose one of them, or leave out --effort. Send the brief again on stdin or --brief-file.\n"
      + "Next: raft worker start --target \"#eng:#7\" --runtime codex --model gpt-5.5 --effort <level>",
  );
  assert.equal(
    workerEffortUnknownRefusal({ target: "#eng:#7", runtime: "codex", model: "gpt-5.5-mini", effort: "low", accepted: [], chosenModel: null, chosenRuntime: "codex" }),
    "Worker not started: gpt-5.5-mini takes no --effort on codex.\n"
      + "Leave out --effort. Send the brief again on stdin or --brief-file.\n"
      + "Next: raft worker start --target \"#eng:#7\" --runtime codex",
  );
});


test("raft worker runtimes: a sign-in the ledger holds as rejected reads `sign-in expired`, with the not-signed-in NOTE, and has no model line", () => {
  const text = formatWorkerRuntimes([
    { id: "grok", yours: true, state: "yours", quota: { kind: "not_checked" }, model: "grok-4", effort: null, models: [{ id: "grok-4", efforts: ["low"] }] },
    { id: "codex", yours: false, state: "ready", signIn: "expired", quota: { kind: "not_checked" }, model: null, effort: null, models: [{ id: "gpt-5.5", efforts: ["low"] }] },
  ], { owner: "alice" });
  assert.equal(text.split("\n").slice(0, 4).join("\n"), [
    "Runtimes your Workers can use on this Computer:",
    "RUNTIME  STATE  SIGN-IN          QUOTA  NOTE",
    "grok     yours  —                —",
    "codex    ready  sign-in expired  —      A server owner or admin, or whoever connected this Computer, can sign in to codex on its Computer page.",
  ].join("\n"));
  assert.equal(text.includes("codex / gpt-5.5"), false, "not ready: no model line");
});

test("N4: this Computer's environment pinning another runtime's model or effort (Sage)", () => {
  assert.equal(workerComputerPinnedRefusal({ runtime: "codex", flag: "--model", value: "gpt-5.5" }), "Worker not started: this Computer's settings for codex fix its model to gpt-5.5, so --model can't change it. Leave out --model, or pick another runtime.");
  assert.equal(workerComputerPinnedRefusal({ runtime: "claude", flag: "--effort", value: "high" }), "Worker not started: this Computer's settings for claude fix its effort to high, so --effort can't change it. Leave out --effort, or pick another runtime.");
});


test("start refusals on another runtime the daemon tests do not reach: no OAR launch here, and a used-up quota with no reset", () => {
  const ready = [{ id: "grok", yours: true }];
  const start = { target: "#general:aaaa1111", runtime: "codex" };
  const tail = "\nReady: grok (yours).\nSend the brief again on stdin or --brief-file.\nNext, on a ready runtime: raft worker start --target \"#general:aaaa1111\" --runtime <id>\nOr on your own runtime: raft worker start --target \"#general:aaaa1111\"";
  assert.equal(workerRuntimeRefusal(start, { kind: "no_oar_host" }, ready), `Worker not started: this Computer cannot run codex Workers; you can't change this.${tail}`);
  assert.equal(workerRuntimeRefusal(start, { kind: "quota_used_up", resetsAt: null }, ready), `Worker not started: codex's quota on this Computer is used up. Pick a ready runtime below, or start it on codex later.${tail}`);
});

test("an end item's followed items: the one-liner without a notice; with one, what is left open first (5 with their state and the step that reads its notice again, newest first, titles cut at 120; running ones since when), the rest by address, then what is done", () => {
  const see = (event: string) => `See: raft message read --target "agent-event:${event}"`;
  assert.equal(workerFollowedEndLine("w1", []), null);
  assert.equal(workerFollowedEndLine("w1", ["app:stamp/pr-1"]), "w1 followed app:stamp/pr-1: its notices come to you again.");
  assert.equal(workerFollowedEndLine("w1", [{ target: "app:stamp/pr-1" }, { target: "app:stamp/pr-2" }]), "w1 followed app:stamp/pr-1, app:stamp/pr-2: their notices come to you again.");
  assert.equal(workerFollowedEndLine("w1", [
    { target: "app:stamp/pr-125" },
    { target: "app:stamp/pr-124", last: { title: "merged", objectTitle: "PR-124 docs", closed: true, at: "2026-11-27T10:31:00.000Z", event: "aaaa0124" } },
    { target: "app:stamp/pr-123", last: { title: "checks failed: unit-fast", objectTitle: "fix login redirect", at: "2026-11-27T10:40:00.000Z", event: "aaaa0123" } },
    { target: "app:stamp/pr-126", last: { title: "checks running", objectTitle: "retry the upload", at: "2026-11-27T10:38:00.000Z", since: "2026-11-27T10:31:00.000Z", event: "aaaa0126" } },
    { target: "app:stamp/pr-127", last: { title: "GitHub botiverse/slock PR 127: all 46 checks finished on e9d9f1179eca: 19 passed, 0 failed, 27 skipped. Details: ...", at: "2026-11-27T10:35:00.000Z", event: "aaaa0127" } },
    { target: "app:stamp/pr-129", last: { title: "Auto-merge merged botiverse/slock PR 17220 as 4f74e16ed267. Clean up what you made for it: ...", at: "2026-11-27T10:33:00.000Z", event: "aaaa0129" } },
    // An older record: no id, so no step.
    { target: "app:stamp/pr-128", last: { title: "changes requested by @sage", at: "2026-11-27T10:20:00.000Z" } },
  ]), [
    "w1 opened or followed these app items; their notices come to you again.",
    "Left open:",
    `  app:stamp/pr-123 "fix login redirect": checks failed: unit-fast (10:40Z). ${see("aaaa0123")}`,
    `  app:stamp/pr-126 "retry the upload": checks running since 10:31Z. ${see("aaaa0126")}`,
    `  app:stamp/pr-127: GitHub botiverse/slock PR 127: all 46 checks finished on e9d9f1179eca: 19 passed, 0 failed, 27 skipped. Details: ... (10:35Z). ${see("aaaa0127")}`,
    "  app:stamp/pr-128: changes requested by @sage (10:20Z).",
    "  app:stamp/pr-125: no notice yet.",
    "Done: app:stamp/pr-129, app:stamp/pr-124",
  ].join("\n"));
  // Stamp's real notices (as the parent reads them after "Stamp: Third-party notification: "): done only when merged.
  const STAMP_MERGED = "Auto-merge merged botiverse/slock PR 17220 as 4f74e16ed267. Clean up what you made for it: ...";
  assert.match(workerFollowedEndLine("w1", [{ target: "app:stamp/pr-9", last: { title: STAMP_MERGED, at: "2026-11-27T09:05:00.000Z" } }])!, /\nDone: app:stamp\/pr-9$/u);
  // A green PR is not done: it stays open, with its counts.
  const STAMP_GREEN = "all 46 checks finished on e9d9f1179eca: 19 passed, 0 failed, 27 skipped.";
  for (const title of [STAMP_GREEN, `GitHub botiverse/slock PR 17128: ${STAMP_GREEN}`]) {
    assert.equal(workerFollowedEndLine("w1", [{ target: "app:stamp/github/botiverse/slock#17128", last: { title, at: "2026-11-27T09:05:00.000Z", event: "bbbb0004" } }]), [
      "w1 opened or followed this app item; its notices come to you again.",
      "Left open:",
      `  app:stamp/github/botiverse/slock#17128: ${STAMP_GREEN} (09:05Z). ${see("bbbb0004")}`,
    ].join("\n"), title);
  }
  // Shown without Stamp's `GitHub <repo> PR <n>: ` lead (the line's ref says it), so the counts fit.
  assert.equal(workerFollowedEndLine("w1", [{ target: "app:stamp/github/botiverse/slock#17128", last: { title: "GitHub botiverse/slock PR 17128: all 46 checks finished on e9d9f1179eca: 17 passed, 2 failed, 27 skipped. Failed: unit-daemon, unit-daemon-gate. Details: ...", at: "2026-11-27T10:20:00.000Z", event: "bbbb0002" } }])!.split("\n")[2],
    '  app:stamp/github/botiverse/slock#17128: all 46 checks finished on e9d9f1179eca: 17 passed, 2 failed, 27 skipped. Failed: unit-daemon, unit-daemon-gate. Details… (10:20Z). See: raft message read --target "agent-event:bbbb0002"');
  // A lead naming the line's own PR is left out ("<repo> PR <n> ", "<repo> PR <n>'s "); one naming another PR, or a ref with no PR, keeps it.
  const shown = (target: string, title: string) => workerFollowedEndLine("w1", [{ target, last: { title, at: "2026-11-27T10:15:00.000Z" } }])!.split("\n")[2];
  assert.equal(shown("app:stamp/github/botiverse/slock#17118", "botiverse/slock PR 17118 no longer merges into staging: GitHub reports a merge conflict."),
    "  app:stamp/github/botiverse/slock#17118: no longer merges into staging: GitHub reports a merge conflict. (10:15Z).");
  assert.equal(shown("app:stamp/github/botiverse/slock#17204", "botiverse/slock PR 17204's base moved from agent/worker-app-notices to staging because PR 17118 merged."),
    "  app:stamp/github/botiverse/slock#17204: base moved from agent/worker-app-notices to staging because PR 17118 merged. (10:15Z).");
  assert.equal(shown("app:stamp/github/botiverse/slock#17204", "botiverse/slock PR 17118 no longer merges into staging."),
    "  app:stamp/github/botiverse/slock#17204: botiverse/slock PR 17118 no longer merges into staging. (10:15Z).");
  assert.equal(shown("app:stamp/github/botiverse/slock#17204", "GitHub botiverse/slock PR 17118: check 'unit-daemon' failed."),
    "  app:stamp/github/botiverse/slock#17204: GitHub botiverse/slock PR 17118: check 'unit-daemon' failed. (10:15Z).");
  assert.equal(shown("app:stamp/github/botiverse/other#17118", "botiverse/slock PR 17118 no longer merges into staging."),
    "  app:stamp/github/botiverse/other#17118: botiverse/slock PR 17118 no longer merges into staging. (10:15Z).");
  assert.equal(shown("app:stamp/pr-9", "botiverse/slock PR 9 no longer merges."), "  app:stamp/pr-9: botiverse/slock PR 9 no longer merges. (10:15Z).");
  assert.equal(shown("app:stamp/github/botiverse/slock#171", "botiverse/slock PR 17118 no longer merges."), "  app:stamp/github/botiverse/slock#171: botiverse/slock PR 17118 no longer merges. (10:15Z).");
  // Narrow: failed checks, a merge conflict, a held auto-merge, a moved base, a red baseline after a merge,
  // a run with 10 failures, other words for green: all stay open.
  for (const title of [
    "GitHub botiverse/slock PR 17128: all 46 checks finished on e9d9f1179eca: 17 passed, 2 failed, 27 skipped. Failed: unit-daemon, unit-daemon-gate. Details: ...",
    "GitHub botiverse/slock PR 17128: check \"unit-daemon\" failed on 82561d954290. This is the first failure on this commit; ...",
    "botiverse/slock PR 17118 no longer merges into staging: GitHub reports a merge conflict at head 2a50ba1899a6. Rebase it: ...",
    "botiverse/slock PR 17204's base moved from agent/worker-app-notices to staging because PR 17118 merged. ...",
    "Auto-merge of botiverse/slock PR 17128 waits: merges into staging are held while its baseline CI is red ...",
    "New failure in post-merge full tests: workflow \"Test\" on branch `staging` after PR 17128 merged. ...",
    "GitHub botiverse/slock PR 17128: all 46 checks finished on e9d9f1179eca: 9 passed, 10 failed, 27 skipped.",
    "checks passed", "green", "merged", "Auto-merge enabled",
  ]) {
    assert.match(workerFollowedEndLine("w1", [{ target: "app:stamp/pr-9", last: { title, at: "2026-11-27T09:05:00.000Z" } }])!, /\nLeft open:\n/u, title);
  }
  // One, done: no open heading.
  assert.equal(workerFollowedEndLine("w1", [{ target: "app:stamp/pr-9", last: { title: "merged", closed: true, at: "2026-11-27T09:05:00.000Z" } }]), [
    "w1 opened or followed this app item; its notices come to you again.",
    "Done: app:stamp/pr-9",
  ].join("\n"));
  // Folded to one line; running without an earlier notice: since this one. An id that is no short id: no step.
  assert.equal(workerFollowedEndLine("w1", [{ target: "app:stamp/pr-9", last: { title: "checks\nrunning", at: "2026-11-27T09:05:00.000Z", event: "x\"; rm" } }]), [
    "w1 opened or followed this app item; its notices come to you again.",
    "Left open:",
    "  app:stamp/pr-9: checks running since 09:05Z.",
  ].join("\n"));
  const many = Array.from({ length: 20 }, (_, index) => ({
    target: `app:stamp/pr-${100 + index}`,
    ...(index < 6 ? { last: { title: `${"x".repeat(130)}"q"`, objectTitle: "y".repeat(140), at: `2026-11-27T10:0${index}:00.000Z`, event: `bbbb010${index}` } } : {}),
  }));
  const lines = workerFollowedEndLine("w1", many)!.split("\n");
  assert.equal(lines.length, 2 + 5 + 1);
  assert.equal(lines[2], `  app:stamp/pr-105 "${"y".repeat(119)}…": ${"x".repeat(119)}… (10:05Z). ${see("bbbb0105")}`);
  assert.equal(lines[6], `  app:stamp/pr-101 "${"y".repeat(119)}…": ${"x".repeat(119)}… (10:01Z). ${see("bbbb0101")}`);
  assert.match(lines[7]!, /^  and 15 more: app:stamp\/pr-100, app:stamp\/pr-106, app:stamp\/pr-107, /u);
  assert.ok(lines[7]!.endsWith("app:stamp/pr-119"), lines[7]);
  assert.ok(workerFollowedEndLine("w1", many)!.length < 2_200);
  // Long addresses: a refs line stops at 300 characters of them.
  const long = many.map((item) => ({ ...item, target: `${item.target}-${"r".repeat(40)}` }));
  const more = workerFollowedEndLine("w1", long)!.split("\n")[7]!;
  assert.match(more, /^  and 15 more: app:stamp\/pr-100-r+, /u);
  assert.ok(more.endsWith(", …") && more.length <= "  and 15 more: ".length + 300 + 3, more);
});

test("#22: an end item's line for the other conversations the Worker held, each with what it hands back as the head says it", () => {
  assert.equal(workerEndOtherHeldLine("w1", []), null);
  assert.equal(workerEndOtherHeldLine("w1", [{ object: "#ops:#9", handedBack: 0 }]), "w1 also held #ops:#9: it is yours again too.");
  assert.equal(workerEndOtherHeldLine("w1", [{ object: "#ops:#9", handedBack: 0 }, { object: "#eng:abcd1234", handedBack: 0 }]), "w1 also held #ops:#9 and #eng:abcd1234: they are yours again too.");
  assert.equal(workerEndOtherHeldLine("w1", [{ object: "#a", handedBack: 0 }, { object: "#b", handedBack: 0 }, { object: "#c", handedBack: 0 }]), "w1 also held #a, #b and #c: they are yours again too.");
  assert.equal(workerEndOtherHeldLine("w1", [{ object: "#ops:#9", handedBack: 2 }, { object: "#eng:abcd1234", handedBack: 1 }]),
    "w1 also held #ops:#9 (2 messages it had not handled come to you next, as messages) and #eng:abcd1234 (1 message it had not handled comes to you next, as a message): they are yours again too.");
});
