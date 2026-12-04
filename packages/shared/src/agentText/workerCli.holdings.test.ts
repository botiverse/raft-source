// #22 part 7: what `raft worker delegate` / `undelegate` print, and a Worker with no or several
// conversations in start, list, send, stop and end, word for word (drafts for Sage; the PR body lists them).
import assert from "node:assert/strict";
import {
  formatWorkerDelegated,
  formatWorkerEndedHolding,
  formatWorkerFrame,
  formatWorkerFrameWithoutConversation,
  formatWorkerGaveBack,
  formatWorkerSentWithoutConversation,
  formatWorkerStartedWithoutConversation,
  formatWorkerStoppedHolding,
  formatWorkerUndelegated,
  WORKER_END_OBJECT_STOPPED_BY,
  workerDelegateDaemonTooOldRefusal,
  workerDelegateTargetsMissing,
  workerHeldLabel,
  workerHeldObjects,
} from "./workerCli";

test("delegate: a thread names its tasks (nobody's, with the command to hand them too, then each holder's); a task its source thread", () => {
  assert.equal(formatWorkerDelegated("w1", [{
    target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full",
    linked: [{ target: "#eng:#9", relation: "task_of_thread", holder: "w2" }, { target: "#eng:#7", relation: "task_of_thread", holder: null }, { target: "#eng:#8", relation: "task_of_thread", holder: null }],
  }]), `Delegated #eng:5be3e1aa to w1.
Tasks from this thread: #eng:#7 and #eng:#8 nobody holds (hand them too: raft worker delegate w1 "#eng:#7" "#eng:#8"); #eng:#9 is with w2.`);
  // No tasks: no line. One nobody holds: "it".
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full", linked: [] }]), "Delegated #eng:5be3e1aa to w1.");
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full", linked: [{ target: "#eng:#7", relation: "task_of_thread", holder: null }] }]),
    "Delegated #eng:5be3e1aa to w1.\nTasks from this thread: #eng:#7 nobody holds (hand it too: raft worker delegate w1 \"#eng:#7\").");
  // The server's list could not be read: never "none"; what the daemon knows, then that.
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full", threadTasksUnread: true }]),
    "Delegated #eng:5be3e1aa to w1.\nTasks from this thread: they could not be read now (raft message read --target \"#eng:5be3e1aa\" shows them).");
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full", threadTasksUnread: true, linked: [{ target: "#eng:#9", relation: "task_of_thread", holder: "w2" }, { target: "#eng:#10", relation: "task_of_thread", holder: "w2" }] }]),
    "Delegated #eng:5be3e1aa to w1.\nTasks from this thread: #eng:#9 and #eng:#10 are with w2; any others could not be read now (raft message read --target \"#eng:5be3e1aa\" shows them).");
  // A task: its source thread, the parent's, another Worker's, or this Worker's own.
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:#7", outcome: "delegated", object: "#eng:#7", mode: "full", linked: [{ target: "#eng:5be3e1aa", relation: "source_thread", holder: null }] }]),
    "Delegated #eng:#7 to w1.\nIts source thread #eng:5be3e1aa: w1 can post there; you still receive it.");
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:#7", outcome: "delegated", object: "#eng:#7", mode: "full", linked: [{ target: "#eng:5be3e1aa", relation: "source_thread", holder: "w2" }] }]),
    "Delegated #eng:#7 to w1.\nIts source thread #eng:5be3e1aa is with w2: w1 can post there too; w2 receives it.");
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:#7", outcome: "delegated", object: "#eng:#7", mode: "full", linked: [{ target: "#eng:5be3e1aa", relation: "source_thread", holder: "w1" }] }]),
    "Delegated #eng:#7 to w1.\nIts source thread #eng:5be3e1aa is with w1 already.");
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:#7", outcome: "delegated", object: "#eng:#7", mode: "full" }]), "Delegated #eng:#7 to w1.", "a task with no recorded source thread");
});

test("delegate: post-only, a retry, a refusal with the daemon's lines, one line block per target in order", () => {
  assert.equal(formatWorkerDelegated("w1", [{ target: "#announcements", outcome: "delegated", object: "#announcements", mode: "post" }]),
    "w1 may post in #announcements now (post-only). It stays yours: its messages still come to you.");
  assert.equal(formatWorkerDelegated("w1", [{ target: "#announcements", outcome: "already", object: "#announcements", mode: "post" }]), "w1 may already post in #announcements; nothing changed.");
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:#7", outcome: "already", object: "#eng:#7", mode: "full" }]), "w1 already holds #eng:#7; nothing changed.");
  assert.equal(formatWorkerDelegated("w1", [
    { target: "#eng:#7", outcome: "refused", code: "held", error: "#eng:#7 is with w2.\nNext: take it back there first: raft worker undelegate w2 \"#eng:#7\"" },
    { target: "#ops:5be3e1aa", outcome: "delegated", object: "#ops:5be3e1aa", mode: "full" },
  ]), "Not delegated: #eng:#7 is with w2.\nNext: take it back there first: raft worker undelegate w2 \"#eng:#7\"\nDelegated #ops:5be3e1aa to w1.");
  // A newer daemon's code without a text, or an outcome this CLI does not know.
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:#7", outcome: "refused", code: "frozen" }]), "Not delegated: #eng:#7 (frozen).");
  assert.equal(formatWorkerDelegated("w1", [{ target: "#eng:#7", outcome: "queued" }]), "Not delegated: #eng:#7.");
});

test("undelegate: each taken back as a stop says it, then what the Worker keeps, or that it runs on with none", () => {
  assert.equal(formatWorkerUndelegated("w1", [{ target: "#eng:#7", outcome: "undelegated", object: "#eng:#7", mode: "full", handedBack: 1, reads: [{ target: "#eng:#7", kind: "task", afterSeq: 2290114 }] }], ["#ops:5be3e1aa"]),
    "Took #eng:#7 back from w1. 1 message it had not handled comes to you next, as a message.\nTo read them now: raft task read \"#eng:#7\" --after 2290114\nw1 keeps #ops:5be3e1aa.");
  assert.equal(formatWorkerUndelegated("w1", [{ target: "#eng:#7", outcome: "undelegated", object: "#eng:#7", mode: "full", handedBack: 0 }], [], ["#announcements"]),
    "Took #eng:#7 back from w1.\nw1 holds no conversation now (it may still post in #announcements) and keeps running until it ends; to end it: raft worker stop w1");
  assert.equal(formatWorkerUndelegated("w1", [{ target: "#announcements", outcome: "undelegated", object: "#announcements", mode: "post" }, { target: "#eng:#9", outcome: "not_held" }], ["#eng:#7"]),
    "w1 may no longer post in #announcements.\nw1 does not hold #eng:#9; nothing changed.\nw1 keeps #eng:#7.");
  // Nothing came back: no "keeps" line (the CLI prints it as an error).
  assert.equal(formatWorkerUndelegated("w1", [{ target: "#eng:#9", outcome: "not_held" }], ["#eng:#7"]), "w1 does not hold #eng:#9; nothing changed.");
  assert.equal(formatWorkerUndelegated("w1", [{ target: "#eng:#7", outcome: "refused", code: "upgrade_required", error: "This Raft server does not support a Worker that holds no conversation, and #eng:#7 is the only one w1 holds." }], ["#eng:#7"]),
    "Not taken back: This Raft server does not support a Worker that holds no conversation, and #eng:#7 is the only one w1 holds.");
});

test("a Worker with no or several conversations: start, list label, send, stop, end, end --object", () => {
  assert.deepEqual(workerHeldObjects({ object: "#eng:#7" }), ["#eng:#7"], "an older daemon: object only");
  assert.deepEqual(workerHeldObjects({ object: "#eng:#7", objects: ["#eng:#7", "#ops:5be3e1aa"] }), ["#eng:#7", "#ops:5be3e1aa"]);
  assert.deepEqual(workerHeldObjects({ objects: [] }), []);
  assert.equal(workerHeldLabel(["#eng:#7", "#ops:5be3e1aa"]), "#eng:#7, #ops:5be3e1aa");
  assert.equal(workerHeldLabel([]), "no conversation");
  assert.equal(formatWorkerStartedWithoutConversation("w1", { runtime: "claude", model: "claude-opus-5-5", sameAsYours: true }),
    "w1 started, on claude / claude-opus-5-5 (same as yours), with no conversation: it works on the brief. Hand it one with raft worker delegate w1 <conversation>.");
  assert.equal(formatWorkerSentWithoutConversation("w1", "now"), "Sent to w1 (no conversation): w1 starts on it now.");
  assert.equal(formatWorkerStoppedHolding({ worker: "w1", objects: ["#eng:#7", "#ops:5be3e1aa"], handedBack: 1, reads: [{ target: "#ops:5be3e1aa", kind: "thread", afterSeq: 2290120 }] }),
    "Stopped w1 and took back #eng:#7 and #ops:5be3e1aa. 1 message it had not handled comes to you next, as a message.\nTo read them now: raft message read --target \"#ops:5be3e1aa\" --after 2290120");
  assert.equal(formatWorkerStoppedHolding({ worker: "w1", objects: [], handedBack: 0, reads: [] }), "Stopped w1. It held no conversation, so none comes back to you.");
  assert.equal(formatWorkerEndedHolding(["#eng:#7", "#ops:5be3e1aa"], "tenny"), "Ended. #eng:#7 and #ops:5be3e1aa are @tenny's again. End your turn now.");
  assert.equal(formatWorkerEndedHolding([], "tenny", "@alice"), "Ended. You held no conversation. When @alice answers, @tenny gets it with your note. End your turn now.");
  assert.equal(formatWorkerEndedHolding(["#eng:#7"], "tenny"), "Ended. #eng:#7 is @tenny's again. End your turn now.", "one: today's text");
  assert.equal(formatWorkerGaveBack({ object: "#ops:5be3e1aa", keeps: ["#eng:#7"], parentHandle: "tenny" }), "Gave back #ops:5be3e1aa: it is @tenny's again. You keep #eng:#7: keep working on it.");
  assert.equal(formatWorkerGaveBack({ object: "#ops:5be3e1aa", keeps: ["#eng:#7", "#eng:#8"], parentHandle: "tenny", waitingOn: "alice" }),
    "Gave back #ops:5be3e1aa: it is @tenny's again; when @alice answers there, @tenny gets it with your note. You keep #eng:#7 and #eng:#8: keep working on them.");
  assert.equal(formatWorkerGaveBack({ object: "#ops:5be3e1aa", keeps: [], parentHandle: "tenny" }),
    "Gave back #ops:5be3e1aa: it is @tenny's again. You hold no conversation now. When your work is finished: raft worker end --done.");
});

test("refusals: --object with --stopped-by, no conversation named, a daemon without the verbs", () => {
  assert.equal(WORKER_END_OBJECT_STOPPED_BY, "--object goes with --done or --waiting-on, not --stopped-by: when a person tells you to stop, you stop all of your work.\nNext: raft worker end --stopped-by @<name> (it gives back every conversation you hold).");
  assert.equal(workerDelegateTargetsMissing("delegate"), "Name the Worker and the conversations to hand it.\nNext: raft worker delegate <worker> <conversation>");
  assert.equal(workerDelegateTargetsMissing("undelegate"), "Name the Worker and the conversations to take back.\nNext: raft worker undelegate <worker> <conversation>");
  assert.equal(workerDelegateDaemonTooOldRefusal("delegate", "w1"), "Raft on this Computer can't hand a running Worker another conversation yet.\nNext: start another Worker for it: raft worker start --target <conversation>. An upgrade of Raft on this Computer, by its owner, lifts this limit.");
  assert.equal(workerDelegateDaemonTooOldRefusal("undelegate", "w1"), "Raft on this Computer can't take one conversation back from a Worker yet.\nNext: take back all of it: raft worker stop w1. An upgrade of Raft on this Computer, by its owner, lifts this limit.");
});

test("the frame carries what the standing prompt said about the start's own conversation: source thread, sharers, Stamp, --also", () => {
  const frame = formatWorkerFrame({ parentHandle: "tenny", object: "#eng:#8", kind: "task", brief: "go", sourceThread: "#eng:5be3e1aa", sharedWith: [{ worker: "w1", object: "#eng:#7" }], also: ["#announcements", "#ops"] });
  const head = frame.split("\n\n")[0]!.split("\n");
  assert.deepEqual(head.slice(3), [
    "The thread the task was created from, #eng:5be3e1aa, is where it was asked: you may read and post there too (raft message read --target \"#eng:5be3e1aa\", raft message send --target \"#eng:5be3e1aa\"). Its new messages go to @tenny, not to you: read it before you post your result there, so you see what was added meanwhile. It is shared with w1 (#eng:#7), on a task from the same message: read it before you post there.",
    "If someone else marks the task done or cancels it (a system line in the conversation says so), stop and end at once: raft worker end --stopped-by @<who did it>, one line on where you stopped.",
    "A pull request you open with Stamp (stamp pr create, Stamp 0.59 or later) is recorded for #eng:#8 while it is the only conversation you hold: its notices (CI, reviews, merge) come to you, not to @tenny, until you end. Stamp 0.55 to 0.58 records #eng:#8 for every pull request you open.",
    "@tenny also lets you post in #announcements, #ops: raft message send --target <it> (raft task reply for a task). Posting only: you cannot read there, its new messages go to @tenny, and each post is listed for @tenny when you end.",
  ]);
  const empty = formatWorkerFrameWithoutConversation({ parentHandle: "tenny", brief: "go", also: ["#announcements"] });
  assert.ok(empty.split("\n\n")[0]!.endsWith("\n@tenny also lets you post in #announcements: raft message send --target <it> (raft task reply for a task). Posting only: you cannot read there, its new messages go to @tenny, and each post is listed for @tenny when you end."), empty);
  assert.doesNotMatch(formatWorkerFrameWithoutConversation({ parentHandle: "tenny", brief: "go" }), /Stamp|also lets you/);
});
