import assert from "node:assert/strict";
import {
  attachmentUploadNothingToCheckText,
  changedAfterQuestionText,
  commandGuidanceContinuationAsk,
  formatContinuationPaused,
  formatContinuationRefusal,
  forwardAudienceContinuationAsk,
  heldArtifactPushContinuationAsk,
  heldForwardContinuationAsk,
  heldOnceContinuationAsk,
  heldSendContinuationAsk,
  heldTaskWriteContinuationAsk,
  heldTaskWriteNotDoneText,
  threadTargetContinuationAsk,
  type ContinuationRefusalView,
} from "./continuations";

const CHECK = 'raft message read --target "#ops"';
const RERUN = 'raft message send --target "#ops"';
const PART_RAN = "Part of this command already ran and may have taken effect, so check before running anything again:";

test("once part of the command may have taken effect, every refusal that could send the agent to run it again gives the check line instead", () => {
  const id = "k7q2m3x9ab";
  const flagged = { id, mayHaveTakenEffect: true, rerun: RERUN, check: CHECK };
  const views: ContinuationRefusalView[] = [
    { code: "EXPIRED", createdAt: 0, expiresAt: 600_000, ...flagged },
    { code: "PROGRAM_CHANGED", ...flagged },
    { code: "FORMAT_CHANGED", ...flagged },
    { code: "UNKNOWN_COMMAND", ...flagged },
    { code: "REPLAY_DIVERGED", ...flagged },
  ];
  for (const view of views) {
    const text = formatContinuationRefusal(view);
    assert.ok(text.endsWith(` ${PART_RAN}\n  ${CHECK}`), `${view.code}: ${text}`);
    assert.ok(!text.includes(RERUN), `${view.code} offers no rerun: ${text}`);
  }
  // Nothing ran: the rerun line, and none of the wording above.
  const text = formatContinuationRefusal({ code: "PROGRAM_CHANGED", ...flagged, mayHaveTakenEffect: false });
  assert.ok(text.endsWith(`Run the original command again:\n  ${RERUN}`) && !text.includes("Part of this command"), text);
});

test("a held send's pause: the `cont` line per option by default, or with the answer tool offered the options once and one line naming it", () => {
  const id = "k7q2m3x9ab";
  const view = {
    id,
    ask: heldSendContinuationAsk("#ops", { cardOnlyLead: null, preview: "1 unread message.", anywayOffered: true }),
    expiresAt: Date.UTC(2026, 9, 26, 13, 12),
  };
  const lead = ["New messages arrived in #ops since you last read it.", "  1 unread message."];
  const labels = {
    a: "Don't send it: what's shown above already says it (for example, someone already answered), or makes it unnecessary",
    b: "Write a new message",
    c: "Send your message as it is",
    d: "Send it anyway, without reading the new messages",
  };
  const withoutTool = [
    ...lead,
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    `  a) ${labels.a}`,
    `     cont ${id} a`,
    `  b) ${labels.b} (your text on stdin)`,
    `     cont ${id} b <<'RAFTMSG'`,
    "     <your text>",
    "     RAFTMSG",
    `  c) ${labels.c}`,
    `     cont ${id} c`,
    `  d) ${labels.d}`,
    `     cont ${id} d`,
  ].join("\n");
  assert.equal(formatContinuationPaused(view), withoutTool);
  assert.equal(formatContinuationPaused(view, { answerTool: false }), withoutTool);
  assert.equal(formatContinuationPaused(view, { answerTool: true }), [
    ...lead,
    `Choose one of these (continuation ${id}, expires at 13:12 UTC):`,
    `  a) ${labels.a}`,
    `  b) ${labels.b} (your text)`,
    `  c) ${labels.c}`,
    `  d) ${labels.d}`,
    `Answer with the answer_continuation tool (id ${id}, choice, and text for an option that takes text); or in a shell: cont ${id} <choice> (text on stdin)`,
  ].join("\n"));
});

test("with the answer tool offered, an ask whose options take no text names no text: not for the tool, not for the shell fallback", () => {
  const text = formatContinuationPaused(
    { id: "k7q2m3x9ab", ask: { question: "Post the rest?", options: { y: "Yes", n: "No" } }, expiresAt: Date.UTC(2026, 9, 26, 13, 12) },
    { answerTool: true },
  );
  assert.equal(text, [
    "Post the rest?",
    "Choose one of these (continuation k7q2m3x9ab, expires at 13:12 UTC):",
    "  y) Yes",
    "  n) No",
    "Answer with the answer_continuation tool (id k7q2m3x9ab, choice); or in a shell: cont k7q2m3x9ab <choice>",
  ].join("\n"));
});

test("a top-level send right after reading one of its threads: the same question and options in the shell and with the answer tool", () => {
  const id = "k7q2m3x9ab";
  const view = { id, ask: threadTargetContinuationAsk("#ops", "#ops:a1b2c3d4"), expiresAt: Date.UTC(2026, 9, 26, 13, 12) };
  const question = "You last read the thread #ops:a1b2c3d4, but this message goes to #ops at top level.";
  const labels = ["a) Send it in the thread you just read (#ops:a1b2c3d4)", "b) Send it at top level as given (#ops)", "c) Don't send it"];
  assert.equal(formatContinuationPaused(view), [
    question,
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    `  ${labels[0]}`, `     cont ${id} a`,
    `  ${labels[1]}`, `     cont ${id} b`,
    `  ${labels[2]}`, `     cont ${id} c`,
  ].join("\n"));
  assert.equal(formatContinuationPaused(view, { answerTool: true }), [
    question,
    `Choose one of these (continuation ${id}, expires at 13:12 UTC):`,
    ...labels.map((label) => `  ${label}`),
    `Answer with the answer_continuation tool (id ${id}, choice); or in a shell: cont ${id} <choice>`,
  ].join("\n"));
});

test("a forward to a wider audience: who and where in the hold's words, the same options in the shell and with the answer tool", () => {
  const id = "k7q2m3x9ab";
  const ask = forwardAudienceContinuationAsk([
    { target: "#general", outsideSourceHumanCount: 3, outsideSourceAgentCount: 1, crossServer: false },
    { target: "#partners", outsideSourceHumanCount: 1, outsideSourceAgentCount: 0, crossServer: true },
    { target: "#shared", outsideSourceHumanCount: 0, outsideSourceAgentCount: 0, crossServer: true },
  ]);
  const view = { id, ask, expiresAt: Date.UTC(2026, 9, 26, 13, 12) };
  const question = "Forwarding this shows it to people who can't see it now: 3 people and 1 agent in #general; 1 person in #partners, shared with another server; #shared, shared with another server.";
  assert.equal(formatContinuationPaused(view), [
    question,
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    "  a) Forward it (someone asked you to)", `     cont ${id} a`,
    "  b) Don't forward it", `     cont ${id} b`,
  ].join("\n"));
  assert.equal(formatContinuationPaused(view, { answerTool: true }), [
    question,
    `Choose one of these (continuation ${id}, expires at 13:12 UTC):`,
    "  a) Forward it (someone asked you to)",
    "  b) Don't forward it",
    `Answer with the answer_continuation tool (id ${id}, choice); or in a shell: cont ${id} <choice>`,
  ].join("\n"));
});

test("a forward held for unread messages: a held send's question and preview for one target; several name each target", () => {
  const preview = "1 unread message.\n│ @richard  we already shipped it";
  const one = heldForwardContinuationAsk([{ target: "#release", held: { cardOnlyLead: null, preview } }]);
  const send = heldSendContinuationAsk("#release", { cardOnlyLead: null, preview, anywayOffered: false });
  assert.equal(one.question, send.question);
  assert.equal(one.preview, send.preview);
  assert.deepEqual(one.options, { a: "Don't forward it", c: "Forward it as is" });

  const first = heldForwardContinuationAsk([{ target: "#release", held: { cardOnlyLead: null, preview, contextFirstTouch: true } }]);
  assert.equal(first.question, heldSendContinuationAsk("#release", { cardOnlyLead: null, preview, contextFirstTouch: true, anywayOffered: false }).question);

  const many = heldForwardContinuationAsk([
    { target: "#release", held: { cardOnlyLead: null, preview } },
    { target: "#ops", held: { cardOnlyLead: null, preview: "2 unread messages." } },
  ]);
  assert.equal(many.question, "New messages arrived in #release and #ops since you last read them.");
  assert.equal(many.preview, "In #release: 1 unread message.\n│ @richard  we already shipped it\nIn #ops: 2 unread messages.");
});

test("a held task write: what was held, then a held send's question and preview (one renderer); don't <verb> the task (a) or <verb> it as given (c), no b; and the line for doing something else first", () => {
  const preview = "1 unread message.\n│ @ana  I'm on #7 already";
  const questions = [
    "Not claimed yet: new messages arrived in #ops:#7 since you last read it.",
    "Not claimed yet: your current context doesn't show the latest messages in #ops:#7.",
    "Not claimed yet: the channel card for #ops is not in your current context yet.",
  ];
  for (const [index, held] of [{ cardOnlyLead: null, preview }, { cardOnlyLead: null, preview, contextFirstTouch: true }, { cardOnlyLead: "the channel card for #ops", preview: "card" }].entries()) {
    const send = heldSendContinuationAsk("#ops:#7", { ...held, anywayOffered: false });
    const ask = heldTaskWriteContinuationAsk("#ops:#7", held, "claim");
    assert.equal(ask.question, questions[index]);
    assert.equal(ask.question.slice("Not claimed yet: ".length + 1), send.question.slice(1), "the held send's sentence after the opening");
    assert.equal(ask.preview, send.preview);
    assert.equal(ask.note, "To do something else first, don't answer: nothing was changed.");
  }
  const verbs = { create: ["Create", "created"], claim: ["Claim", "claimed"], assign: ["Assign", "assigned"], unassign: ["Unassign", "unassigned"], release: ["Release", "released"], update: ["Update", "updated"], amend: ["Amend", "amended"] } as const;
  for (const [verb, [capital, done]] of Object.entries(verbs) as Array<[keyof typeof verbs, readonly [string, string]]>) {
    const unnamed = heldTaskWriteContinuationAsk("#ops:#7", { cardOnlyLead: null, preview }, verb);
    // The letters stay a and c (a held send's): other code keys on them.
    assert.deepEqual(unnamed.options, { a: `Don't ${verb} it`, c: `${capital} it as given` });
    assert.equal(unnamed.question, `Not ${done} yet: new messages arrived in #ops:#7 since you last read it.`);
    assert.deepEqual(heldTaskWriteContinuationAsk("#ops:#7", { cardOnlyLead: null, preview }, verb, { name: "task #7" }).options, { a: `Don't ${verb} task #7`, c: `${capital} it as given` });
    // What "don't" then prints: by the command's own verb (an unassign never reads as an assignment).
    assert.equal(heldTaskWriteNotDoneText(verb), `Not ${done}: nothing was changed.`);
  }
  assert.deepEqual(heldTaskWriteContinuationAsk("#ops", { cardOnlyLead: null, preview }, "claim", { name: "tasks #7 and #8", several: true }).options, { a: "Don't claim tasks #7 and #8", c: "Claim them as given" });
  const id = "k7q2m3x9ab";
  const view = { id, ask: heldTaskWriteContinuationAsk("#ops:#7", { cardOnlyLead: null, preview }, "assign", { name: "task #7" }), expiresAt: Date.UTC(2026, 9, 26, 13, 12) };
  assert.equal(formatContinuationPaused(view), [
    "Not assigned yet: new messages arrived in #ops:#7 since you last read it.",
    "  1 unread message.",
    "  │ @ana  I'm on #7 already",
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    "  a) Don't assign task #7", `     cont ${id} a`,
    "  c) Assign it as given", `     cont ${id} c`,
    "To do something else first, don't answer: nothing was changed.",
  ].join("\n"));
  // With the answer tool the line is still the last one, under the options and the way to answer.
  assert.equal(formatContinuationPaused(view, { answerTool: true }).split("\n").slice(-4).join("\n"), [
    "  a) Don't assign task #7",
    "  c) Assign it as given",
    `Answer with the answer_continuation tool (id ${id}, choice); or in a shell: cont ${id} <choice>`,
    "To do something else first, don't answer: nothing was changed.",
  ].join("\n"));
});

test("first-use guidance (task create, claim): the question after the guidance, then don't run it (a) or run it as is (c)", () => {
  assert.deepEqual(commandGuidanceContinuationAsk(), {
    question: "Not run yet: the guidance above is new to this context. Read it first.",
    options: { a: "Don't run it", c: "Run it as is" },
  });
});

test("a held artifact push: the hold's first line asks, the rest (and the line that lists the comments again) is the preview; don't push (a) or push as is (c)", () => {
  const unseen = heldArtifactPushContinuationAsk({
    message: "Held — not pushed. Since you last looked, others commented on what you're changing (1 comment):\n- @ana: keep the old header",
    listAgain: "To list again the comments this marked seen: raft artifact comments pt_abc --held 0..5",
  });
  assert.deepEqual(unseen, {
    question: "Held — not pushed. Since you last looked, others commented on what you're changing (1 comment):",
    preview: "- @ana: keep the old header\nTo list again the comments this marked seen: raft artifact comments pt_abc --held 0..5",
    // Changing the files first fits neither option ("as is" needs the same change set): the line says to leave the question.
    note: "To change your files first, don't answer: nothing was pushed, and your next `raft artifact push` starts fresh.",
    options: { a: "Don't push", c: "Push as is" },
  });
  const settled = heldArtifactPushContinuationAsk({ message: 'Held — not pushed. "Proto" was settled by @Ana on 2026-11-20 at v12. Pushing makes v13 and takes it back to Working.' });
  assert.equal(settled.preview, undefined, "one line: no preview");
  assert.deepEqual(settled.options, { a: "Don't push", c: "Push as is" });
  assert.equal(settled.note, unseen.note);
});

test("held once (push with no page, upload of a page): the hold's sentences ask, the alternative's commands are the preview; don't (a) or do it anyway (c); a changed file says so", () => {
  assert.deepEqual(heldOnceContinuationAsk("Held — not pushed. Send a.pdf as an attachment instead.", "push").options, { a: "Don't push", c: "Push it anyway" });
  // No commands to show (an older record): the question and its options alone.
  assert.deepEqual(heldOnceContinuationAsk("Held — not sent. Push plan.md as an artifact instead.", "upload"), {
    question: "Held — not sent. Push plan.md as an artifact instead.",
    options: { a: "Don't upload", c: "Upload it anyway" },
  });
  // The commands the agent is told to run instead are in the ask, with the line that running them needs no answer.
  const push = 'Push its directory:\n  raft artifact push --dir /w --target "#ops"\nthen post the link it prints.';
  const upload = heldOnceContinuationAsk("Held — not sent. Push plan.md as an artifact instead.", "upload", `${push}\n`);
  assert.deepEqual(upload, {
    question: "Held — not sent. Push plan.md as an artifact instead.",
    preview: push,
    note: "If you run those instead, this question needs no answer: nothing was uploaded.",
    options: { a: "Don't upload", c: "Upload it anyway" },
  });
  const id = "k7q2m3x9ab";
  assert.equal(formatContinuationPaused({ id, ask: upload, expiresAt: Date.UTC(2026, 9, 26, 13, 12) }, { frames: false }), [
    "Held — not sent. Push plan.md as an artifact instead.",
    "  Push its directory:",
    '    raft artifact push --dir /w --target "#ops"',
    "  then post the link it prints.",
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    "  a) Don't upload", `     cont ${id} a`,
    "  c) Upload it anyway", `     cont ${id} c`,
    "If you run those instead, this question needs no answer: nothing was uploaded.",
  ].join("\n"));
  assert.equal(heldOnceContinuationAsk("Held — not pushed. Send a.pdf as an attachment instead.", "push", "Upload it:\n  raft attachment upload").note, "If you run those instead, this question needs no answer: nothing was pushed.");
  assert.equal(attachmentUploadNothingToCheckText(), "An upload posts nothing, so there is nothing to check: running raft attachment upload again only makes another attachment id.");
  assert.equal(changedAfterQuestionText("index.html", "artifact push"), "Not pushed: index.html changed after the question. Run raft artifact push again.");
  assert.equal(changedAfterQuestionText("/w/plan.md", "attachment upload"), "Not uploaded: /w/plan.md changed after the question. Run raft attachment upload again.");
});
