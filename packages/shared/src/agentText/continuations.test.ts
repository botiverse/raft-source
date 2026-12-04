import assert from "node:assert/strict";
import {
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

test("with the answer tool offered, an ask whose options take no text gives the shell fallback without the stdin note", () => {
  const text = formatContinuationPaused(
    { id: "k7q2m3x9ab", ask: { question: "Post the rest?", options: { y: "Yes", n: "No" } }, expiresAt: Date.UTC(2026, 9, 26, 13, 12) },
    { answerTool: true },
  );
  assert.equal(text, [
    "Post the rest?",
    "Choose one of these (continuation k7q2m3x9ab, expires at 13:12 UTC):",
    "  y) Yes",
    "  n) No",
    "Answer with the answer_continuation tool (id k7q2m3x9ab, choice, and text for an option that takes text); or in a shell: cont k7q2m3x9ab <choice>",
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
    `Answer with the answer_continuation tool (id ${id}, choice, and text for an option that takes text); or in a shell: cont ${id} <choice>`,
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
    `Answer with the answer_continuation tool (id ${id}, choice, and text for an option that takes text); or in a shell: cont ${id} <choice>`,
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

test("a held task write: a held send's question and preview (one renderer), then don't <verb> it (a) or <verb> it as is (c); no b", () => {
  const preview = "1 unread message.\n│ @ana  I'm on #7 already";
  for (const held of [{ cardOnlyLead: null, preview }, { cardOnlyLead: null, preview, contextFirstTouch: true }, { cardOnlyLead: "the channel card for #ops", preview: "card" }]) {
    const send = heldSendContinuationAsk("#ops:#7", { ...held, anywayOffered: false });
    const ask = heldTaskWriteContinuationAsk("#ops:#7", held, "claim");
    assert.equal(ask.question, send.question);
    assert.equal(ask.preview, send.preview);
  }
  const verbs = { create: "Create", claim: "Claim", assign: "Assign", unassign: "Unassign", release: "Release", update: "Update", amend: "Amend" } as const;
  for (const [verb, capital] of Object.entries(verbs) as Array<[keyof typeof verbs, string]>) {
    assert.deepEqual(heldTaskWriteContinuationAsk("#ops:#7", { cardOnlyLead: null, preview }, verb).options, { a: `Don't ${verb} it`, c: `${capital} it as is` });
  }
  const id = "k7q2m3x9ab";
  assert.equal(formatContinuationPaused({ id, ask: heldTaskWriteContinuationAsk("#ops:#7", { cardOnlyLead: null, preview }, "release"), expiresAt: Date.UTC(2026, 9, 26, 13, 12) }), [
    "New messages arrived in #ops:#7 since you last read it.",
    "  1 unread message.",
    "  │ @ana  I'm on #7 already",
    `Answer with one of these (continuation ${id}, expires at 13:12 UTC):`,
    "  a) Don't release it", `     cont ${id} a`,
    "  c) Release it as is", `     cont ${id} c`,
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
    options: { a: "Don't push", c: "Push as is" },
  });
  const settled = heldArtifactPushContinuationAsk({ message: 'Held — not pushed. "Proto" was settled by @Ana on 2026-11-20 at v12. Pushing makes v13 and takes it back to Working.' });
  assert.equal(settled.preview, undefined, "one line: no preview");
  assert.deepEqual(settled.options, { a: "Don't push", c: "Push as is" });
});

test("held once (push with no page, upload of a page): the hold's sentences ask; don't (a) or do it anyway (c); a changed file says so", () => {
  assert.deepEqual(heldOnceContinuationAsk("Held — not pushed. Send a.pdf as an attachment instead.", "push").options, { a: "Don't push", c: "Push it anyway" });
  assert.deepEqual(heldOnceContinuationAsk("Held — not sent. Push plan.md as an artifact instead.", "upload"), {
    question: "Held — not sent. Push plan.md as an artifact instead.",
    options: { a: "Don't upload", c: "Upload it anyway" },
  });
  assert.equal(changedAfterQuestionText("index.html", "artifact push"), "Not pushed: index.html changed after the question. Run raft artifact push again.");
  assert.equal(changedAfterQuestionText("/w/plan.md", "attachment upload"), "Not uploaded: /w/plan.md changed after the question. Run raft attachment upload again.");
});
