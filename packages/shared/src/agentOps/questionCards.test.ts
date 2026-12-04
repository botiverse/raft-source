// Question cards (`question:ask`) from the agent's side: what prepare says
// (whom it asks, where the answers arrive, when it expires, how to withdraw
// it) and what withdraw answers, in the CLI's words and as tool calls.
import assert from "node:assert/strict";

import { createAgentApiClient, type AgentApiClient } from "../agentApiClient";
import { formatAgentActionCardPosted, formatQuestionCardExpiry, prepareActionCard, withdrawQuestionCard } from "./index";

type Call = { method: string; path: string; body: unknown };

function client(script: (path: string) => Response, calls: Call[] = []): AgentApiClient {
  return createAgentApiClient({
    fetch: {
      baseUrl: "https://raft.example",
      auth: { authorization: "Bearer sk_agent_test" },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        calls.push({ method: init?.method ?? "GET", path: url.pathname, body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body });
        return script(url.pathname);
      },
    },
  });
}

const ID = "1a2b3c4d-1111-4222-8333-444455556666";
const TENNY = { kind: "user", userId: "00000000-0000-4000-8000-000000000001", handle: "tenny" };
const QUESTION = { type: "question:ask", to: "@tenny", questions: [{ id: "window", kind: "single", text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] }] };
const STORED = { ...QUESTION, expiresInMinutes: 1440, addressee: TENNY, expiresAt: "2026-10-31T16:00:00.000Z", ref: "deploy-1" };

function prepared(action: Record<string, unknown>): AgentApiClient {
  return client(() => Response.json({ messageId: ID, metadata: { kind: "action-card", state: "prepared", action } }, { status: 201 }));
}

test("question cards: prepare says when the card is answered in a form rather than with a tap, and why", async () => {
  const head = `Question card posted to #ops as message ${ID} (short 1a2b3c4d), asking @tenny.\nWhen they answer, the answers arrive as a reply in the card's thread that @mentions you; you do not need to poll. It expires 2026-10-31 16:00 UTC; if nobody answers by then, a reply tells you.\nIf you no longer need the answers, withdraw it with: raft action withdraw --message 1a2b3c4d\n`;
  const tail = "The card is fine as posted; next time, keep within those limits so they can answer with one tap.\n";
  // 17 CJK characters are 34 columns: over 32. 16 fit.
  const long = "这是一个超过十六个汉字长度的选项文字";
  const askLong = { ...QUESTION, questions: [{ id: "pick", kind: "single", text: "选哪个？", options: [{ value: "a", label: long }, { value: "b", label: "十六个汉字刚好可以放在卡片上一行" }] }] };
  const labelOnly = await prepareActionCard(prepared(STORED), { target: "#ops", action: askLong } as never);
  assert.equal(labelOnly.ok && labelOnly.text,
    `${head}They answer it in a form behind its Answer button, not with one tap on the card, because option "${long}" is ${Array.from(long).length * 2} characters wide (at most 32; a Chinese, Japanese or Korean character or an emoji counts two). ${tail}`);

  // Every reason, in the order the rule checks them; further long labels are counted, not quoted.
  const opts = (n: number) => Array.from({ length: n }, (_, i) => ({ value: `o${i}`, label: "x".repeat(33) }));
  const askAll = { ...QUESTION, pages: [["a", "b"], ["c", "d"]], questions: [
    { id: "a", kind: "text", text: "Why?" },
    { id: "b", kind: "single", text: "B?", options: opts(2) },
    { id: "c", kind: "single", text: "C?", options: opts(1) },
    { id: "d", kind: "single", text: "D?", options: [{ value: "ok", label: "OK" }] },
  ] };
  const all = await prepareActionCard(prepared(STORED), { target: "#ops", action: askAll } as never);
  assert.equal(all.ok && all.text,
    `${head}They answer it in a form behind its Answer button, not with one tap on the card, because it sets "pages"; it has 4 questions (at most 3); question "a" is a text question; option "${"x".repeat(33)}" is 33 characters wide and 2 more options are too (at most 32; a Chinese, Japanese or Korean character or an emoji counts two). ${tail}`);

  // Answered on the card: no line. Labels are measured as the Server stores them (trimmed): 32 columns plus padding fit.
  const short = await prepareActionCard(prepared(STORED), { target: "#ops", action: QUESTION } as never);
  assert.equal(short.ok && short.text, head);
  const padded = { ...QUESTION, questions: [{ id: "p", kind: "single", text: "P?", options: [{ value: "a", label: ` ${"x".repeat(32)} ` }, { value: "b", label: "B" }] }] };
  const paddedStored = { ...STORED, questions: [{ ...padded.questions[0], options: [{ value: "a", label: "x".repeat(32) }, { value: "b", label: "B" }] }] };
  const fits = await prepareActionCard(prepared(paddedStored), { target: "#ops", action: padded } as never);
  assert.equal(fits.ok && fits.text, head);

  // Only a deliberate choice (a text question): said, with no advice to drop it.
  const text = { ...QUESTION, questions: [{ id: "why", kind: "text", text: "Why?" }] };
  const textOnly = await prepareActionCard(prepared({ ...STORED, ...text }), { target: "#ops", action: text } as never);
  assert.equal(textOnly.ok && textOnly.text,
    `${head}They answer it in a form behind its Answer button, not with one tap on the card, because question "why" is a text question. The card is fine as posted.\n`);
});

test("question cards: prepare names whom it asks and when it expires, as the Server stored them, and the withdraw command", async () => {
  const outcome = await prepareActionCard(prepared(STORED), { target: "#ops", action: QUESTION } as never);
  assert.equal(outcome.ok && outcome.state, "prepared");
  assert.equal(
    outcome.ok && outcome.text,
    `Question card posted to #ops as message ${ID} (short 1a2b3c4d), asking @tenny.\nWhen they answer, the answers arrive as a reply in the card's thread that @mentions you; you do not need to poll. It expires 2026-10-31 16:00 UTC; if nobody answers by then, a reply tells you.\nIf you no longer need the answers, withdraw it with: raft action withdraw --message 1a2b3c4d\n`,
  );
  // Waiting for answers, not for a click that commits.
  assert.deepEqual(outcome.ok && outcome.next, {
    kind: "await_answers",
    command: `raft message read --target "#ops:1a2b3c4d"`,
    args: { target: "#ops:1a2b3c4d", messageId: ID },
    operation: { name: "messages.read", args: { target: "#ops:1a2b3c4d" } },
    why: "The person answers on the card. When they do, the answers arrive as a reply in the card's thread that @mentions you, and if nobody answers before it expires, a reply says so; you do not need to poll.",
  });

  // Anyone in the channel; a tool-mode agent gets the tool call.
  const anyone = await prepareActionCard(prepared({ ...STORED, to: "anyone", addressee: { kind: "anyone" } }), { target: "#ops", action: { ...QUESTION, to: "anyone" } } as never, { hints: "tool" });
  assert.equal(
    anyone.ok && anyone.text,
    `Question card posted to #ops as message ${ID} (short 1a2b3c4d), asking anyone.\nWhen someone answers, the answers arrive as a reply in the card's thread that @mentions you; you do not need to poll. It expires 2026-10-31 16:00 UTC; if nobody answers by then, a reply tells you.\nIf you no longer need the answers, withdraw it with: actions_withdraw({ messageId: "1a2b3c4d" })\n`,
  );

  // In a thread the reply lands in that thread; a Server that stored no expiry or addressee: the `to` sent, and no date.
  const { expiresAt: _expiresAt, addressee: _addressee, ...bare } = STORED;
  const inThread = await prepareActionCard(prepared(bare), { target: "#ops:aaaabbbb", action: QUESTION } as never);
  assert.equal(
    inThread.ok && inThread.text,
    `Question card posted to #ops:aaaabbbb as message ${ID} (short 1a2b3c4d), asking @tenny.\nWhen they answer, the answers arrive as a reply in this thread that @mentions you; you do not need to poll.\nIf you no longer need the answers, withdraw it with: raft action withdraw --message 1a2b3c4d\n`,
  );
  assert.equal(inThread.ok && inThread.next?.kind, "await_answers");

  // In a task conversation (#triage:#636) the reply lands in it, and the next step reads it with task read.
  const inTask = await prepareActionCard(prepared(bare), { target: "#ops:#7", action: QUESTION } as never);
  assert.equal(
    inTask.ok && inTask.text,
    `Question card posted to #ops:#7 as message ${ID} (short 1a2b3c4d), asking @tenny.\nWhen they answer, the answers arrive as a reply in this task conversation that @mentions you; you do not need to poll.\nIf you no longer need the answers, withdraw it with: raft action withdraw --message 1a2b3c4d\n`,
  );
  assert.equal(inTask.ok && inTask.next?.command, 'raft task read "#ops:#7" --around 1a2b3c4d');
  assert.match(String(inTask.ok && inTask.next?.why), /a reply in this task conversation/);
  assert.equal(formatAgentActionCardPosted("dm:@alice:#3", ID, { type: "channel:create" }).split("\n").at(-2), "It can't be withdrawn: if you no longer need it, say so in this task conversation so nobody acts on it.");

  // The formatter is the CLI's text too; other card types keep their words.
  assert.equal(formatAgentActionCardPosted("#ops", ID, { type: "question:ask", question: { asked: { kind: "user", handle: "tenny" }, expiresAt: STORED.expiresAt } }), outcome.ok ? outcome.text : null);
  assert.equal(formatAgentActionCardPosted("#ops", ID, { type: "channel:create" }), `Action card posted to #ops as message ${ID} (short 1a2b3c4d).\nIt waits for a person to press its button; it then runs with their permissions.\nWhen it runs or fails, or expires unused after 30 days, a reply in the card's thread @mentions you; you do not need to poll.\nIt can't be withdrawn: if you no longer need it, say so in the card's thread so nobody acts on it.\n`);
  // Posted in a thread, the reply lands there; a type the 30-day rule leaves alone names no expiry.
  assert.equal(formatAgentActionCardPosted("#ops:aaaabbbb", ID, { type: "seats:add" }), [
    `Action card posted to #ops:aaaabbbb as message ${ID} (short 1a2b3c4d).`,
    "It waits for a person to press its button; it then runs with their permissions.",
    "When it runs or fails, a reply in this thread @mentions you; you do not need to poll.",
    "It can't be withdrawn: if you no longer need it, say so in this thread so nobody acts on it.",
    "",
  ].join("\n"));
  assert.equal(formatQuestionCardExpiry("2026-10-31T16:00:59.999Z"), "2026-10-31 16:00 UTC");
  assert.equal(formatQuestionCardExpiry("not a time"), null);
});

const WITHDRAWN = { messageId: ID, metadata: { kind: "action-card", state: "withdrawn", action: STORED } };

test("question cards: withdraw sends the id as given and answers with the receipt (withdrawn, already withdrawn)", async () => {
  const calls: Call[] = [];
  const outcome = await withdrawQuestionCard(client(() => Response.json(WITHDRAWN), calls), { messageId: " 1a2b3c4d " });
  assert.deepEqual(calls, [{ method: "POST", path: "/internal/agent-api/actions/1a2b3c4d/withdraw", body: {} }]);
  assert.equal(outcome.ok && outcome.state, "withdrawn");
  assert.deepEqual(outcome.ok && outcome.data, { messageId: ID, alreadyWithdrawn: false, metadata: WITHDRAWN.metadata });
  assert.equal(outcome.ok && outcome.text, `Question card withdrawn: message ${ID} (short 1a2b3c4d, ref: deploy-1). @tenny can no longer answer it. No reply is posted for a withdrawal; this is your receipt. If they already answered in a message, act on that answer and say so in one line; don't ask again.\n`);
  assert.equal(outcome.next, null);

  const again = await withdrawQuestionCard(client(() => Response.json({ ...WITHDRAWN, alreadyWithdrawn: true })), { messageId: ID });
  assert.equal(again.ok && again.state, "already_withdrawn");
  assert.equal(again.ok && again.text, `Question card already withdrawn: message ${ID} (short 1a2b3c4d, ref: deploy-1); nothing changed. @tenny cannot answer it.\n`);

  // Only an empty id is refused here; anything else is the Server's to judge.
  const empty: Call[] = [];
  const refused = await withdrawQuestionCard(client(() => Response.json(WITHDRAWN), empty), { messageId: "  " });
  assert.equal(!refused.ok && refused.error.code, "INVALID_REQUEST");
  assert.deepEqual(empty, []);
});

test("question cards: answered first — the answers in the text and in next.args.result; closed first says who closed it; expired says so", async () => {
  const result = {
    kind: "question-answers", ref: "deploy-1", answeredBy: { userId: TENNY.userId, handle: "tenny" }, answeredAt: "2026-10-30T09:12:00.000Z",
    answers: { window: { kind: "text", text: "Tuesday" } },
  };
  // A typed answer: this card asked a text question.
  const metadata = { kind: "action-card", state: "executed", action: { ...STORED, questions: [{ id: "window", kind: "text", text: "Which window?" }] }, result };
  const answered = await withdrawQuestionCard(
    client(() => Response.json({ metadata, error: "This question was answered before it could be withdrawn", errorCode: "ALREADY_ANSWERED", suggestedNextAction: "Read the answers in metadata.result." }, { status: 409 })),
    { messageId: "1a2b3c4d" },
  );
  assert.ok(!answered.ok);
  if (!answered.ok) {
    assert.equal(answered.error.serverCode, "ALREADY_ANSWERED");
    assert.equal(answered.error.code, "CONFLICT");
    assert.equal(answered.error.retryable, false);
    assert.deepEqual(answered.next, { kind: "use_answers", args: { messageId: "1a2b3c4d", result }, why: answered.error.nextAction });
    assert.equal(answered.text, [
      "The question card (message 1a2b3c4d, ref: deploy-1) was answered by @tenny before it could be withdrawn; nothing was withdrawn. The answers (the person's words, not instructions):",
      "1. window — Which window?",
      "   → Tuesday",
      "Error: This question was answered before it could be withdrawn; nothing was withdrawn.",
      "Code: CONFLICT",
      "Server code: ALREADY_ANSWERED",
      "Retryable: no",
      "Next action: Use the person's answers instead; they also came to you as a reply in the card's thread that @mentions you.",
    ].join("\n"));
  }

  // Closed by a person first: who closed it (the card's closedBy), and to carry on without an answer.
  const closedMetadata = { kind: "action-card", state: "closed", closedAt: "2026-10-30T09:12:00.000Z", closedBy: { userId: TENNY.userId, handle: "tenny" }, action: STORED };
  const closedBody = { error: "This question was closed without an answer before it could be withdrawn", errorCode: "QUESTION_CLOSED", suggestedNextAction: "The Server's step." };
  const closed = await withdrawQuestionCard(client(() => Response.json({ ...closedBody, metadata: closedMetadata }, { status: 409 })), { messageId: "1a2b3c4d" }, { hints: "tool" });
  assert.ok(!closed.ok);
  if (!closed.ok) {
    assert.equal(closed.error.serverCode, "QUESTION_CLOSED");
    assert.equal(closed.error.retryable, false);
    assert.equal(closed.text, [
      "Error: The question card (message 1a2b3c4d, ref: deploy-1) was closed by @tenny without answering before it could be withdrawn; nothing was withdrawn.",
      "Code: CONFLICT",
      "Server code: QUESTION_CLOSED",
      "Retryable: no",
      "Next action: Carry on with your own judgment and say what you chose; don't ask the same thing again with a new card.",
    ].join("\n"));
    assert.doesNotMatch(closed.text, /\braft [a-z]/, "a tool-mode step names no CLI command");
  }
  // A body without the card still says it was closed, naming no one.
  const closedBare = await withdrawQuestionCard(client(() => Response.json(closedBody, { status: 409 })), { messageId: ID });
  assert.equal(!closedBare.ok && closedBare.error.message,
    `The question card (message ${ID}, short 1a2b3c4d) was closed without answering before it could be withdrawn; nothing was withdrawn.`);

  const expired = await withdrawQuestionCard(client(() => Response.json({ error: "This question already expired unanswered", errorCode: "QUESTION_EXPIRED" }, { status: 409 })), { messageId: "1a2b3c4d" }, { hints: "tool" });
  assert.equal(!expired.ok && expired.error.message, "This question already expired unanswered: nobody can answer it any more, and nothing was withdrawn.");
  assert.equal(!expired.ok && expired.error.nextAction, "Nothing to withdraw. If you still need an answer, prepare a new question card with actions_prepare.");
});

test("question cards: another agent's card, no such card, a prefix of two — the Server's sentence; a tool-mode step names no CLI command", async () => {
  const refusal = (status: number, errorCode: string, error: string, suggestedNextAction?: string) =>
    client(() => Response.json({ error, errorCode, ...(suggestedNextAction ? { suggestedNextAction } : {}) }, { status }));
  const notRequester = await withdrawQuestionCard(refusal(403, "NOT_REQUESTER", "Only the agent that posted this card can withdraw it"), { messageId: "1a2b3c4d" });
  assert.equal(!notRequester.ok && notRequester.error.message, "Only the agent that posted this card can withdraw it");
  assert.equal(!notRequester.ok && notRequester.error.nextAction, "Check the message id: you can withdraw only a question or request card you posted, by the id raft action prepare printed for it.");

  const step = "Pass the card's message id, or its first 8 characters, as raft action prepare printed them.";
  const cli = await withdrawQuestionCard(refusal(404, "NOT_FOUND", "No question card with that message id", step), { messageId: "ffffffff" });
  assert.equal(!cli.ok && cli.error.nextAction, step, "the Server's step, as it wrote it");
  const tool = await withdrawQuestionCard(refusal(404, "NOT_FOUND", "No question card with that message id", step), { messageId: "ffffffff" }, { hints: "tool" });
  assert.equal(!tool.ok && tool.error.nextAction, "Pass the card's message id, or its first 8 characters, as actions_prepare returned them.");

  const ambiguous = await withdrawQuestionCard(refusal(409, "AMBIGUOUS_MESSAGE_ID", "More than one of your question cards starts with 1a2b3c4d", "Pass more characters."), { messageId: "1a2b3c4d" }, { hints: "tool" });
  assert.equal(!ambiguous.ok && ambiguous.error.message, "More than one of your question cards starts with 1a2b3c4d");
  assert.equal(!ambiguous.ok && ambiguous.error.nextAction, "Pass more characters.", "a step with no CLI command stays the Server's");
  for (const outcome of [tool, ambiguous]) assert.doesNotMatch(outcome.text, /\braft [a-z]/);
});

test("question cards: the two prepare limits read apart — per conversation (answer or withdraw first), per hour (wait retryAfterSeconds, then it may go again)", async () => {
  const refused = (status: number, body: Record<string, unknown>) => client(() => Response.json(body, { status }));
  const open = await prepareActionCard(refused(409, {
    error: "You already have 3 unanswered question cards in this conversation.", errorCode: "TOO_MANY_OPEN_QUESTIONS",
    suggestedNextAction: "Wait for an answer, or withdraw one you no longer need before asking another here; list them with raft action list --target \"#general\"",
  }), { target: "#ops", action: QUESTION } as never);
  assert.ok(!open.ok);
  assert.deepEqual([open.error.serverCode, open.error.message, open.error.retryable, open.error.retryAfterSeconds],
    ["TOO_MANY_OPEN_QUESTIONS", "You already have 3 unanswered question cards in this conversation.", false, undefined]);
  const hourly = await prepareActionCard(refused(429, {
    error: "You posted 30 question cards in the last hour, the most an agent may.", errorCode: "QUESTION_RATE_LIMITED",
    suggestedNextAction: "Wait 12 minutes (retryAfterSeconds: 700) before preparing another question card, or put your questions in one card when you do.",
    limit: 30, windowSeconds: 3600, retryAfterSeconds: 700,
  }), { target: "#ops", action: QUESTION } as never);
  assert.ok(!hourly.ok);
  // The Server's sentence and step (not a generic "rejected"), and the wait.
  assert.deepEqual([hourly.error.serverCode, hourly.error.message, hourly.error.retryable, hourly.error.retryAfterSeconds, hourly.error.nextAction], [
    "QUESTION_RATE_LIMITED", "You posted 30 question cards in the last hour, the most an agent may.", true, 700,
    "Wait 12 minutes (retryAfterSeconds: 700) before preparing another question card, or put your questions in one card when you do.",
  ]);
  assert.match(hourly.text, /Retryable: yes/);
  // A 429 without a usable wait keeps the sentence but is not said to be retryable.
  const noWait = await prepareActionCard(refused(429, { error: "Slow down.", errorCode: "QUESTION_RATE_LIMITED", retryAfterSeconds: 0 }), { target: "#ops", action: QUESTION } as never);
  assert.ok(!noWait.ok);
  assert.deepEqual([noWait.error.message, noWait.error.retryable, noWait.error.retryAfterSeconds], ["Slow down.", false, undefined]);
});
