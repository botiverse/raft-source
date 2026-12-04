import assert from "node:assert/strict";

import type { ApiResponse } from "../../client";
import { runPinned, type FakeRoute } from "../registryPin/harness";

const CARD = "1a2b3c4d-1111-4222-8333-444455556666";
const OTHER = "99990000-1111-4222-8333-444455556666";
const LIST = /^\/internal\/agent-api\/actions(\?.*)?$/;
const VIEW = /^\/internal\/agent-api\/actions\/[^/]+$/;

function listed(data: unknown): FakeRoute {
  return { method: "GET", path: LIST, data };
}

function refused(path: RegExp, status: number, errorCode: string, error: string, suggestedNextAction: string): FakeRoute {
  const response: ApiResponse<unknown> = {
    ok: false, status, data: null, error, errorCode, suggestedNextAction, errorBody: { error, code: errorCode, errorCode, suggestedNextAction },
  };
  return { method: "GET", path, response };
}

test("raft action list: one line per open card with its withdraw command; More: pages on; the target goes as given", async () => {
  const createdAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const run = await runPinned(["action", "list", "--target", "#general"], [listed({
    cards: [
      { messageId: CARD, shortId: "1a2b3c4d", type: "question:ask", conversation: "#general", state: "open", waitsOn: "@tenny", createdAt, withdrawable: true },
      { messageId: OTHER, shortId: "99990000", type: "channel:create", conversation: null, state: "open", createdAt, withdrawable: false },
    ],
    nextBefore: OTHER,
  })]);
  assert.equal(run.exitCode, 0, run.stderr);
  assert.deepEqual(run.requests, [{ method: "GET", path: "/internal/agent-api/actions?target=%23general" }]);
  assert.equal(run.stdout, [
    "Your open action cards in #general, newest first:",
    "1a2b3c4d · question:ask · #general · open · waits on @tenny · 3h ago · withdraw: raft action withdraw --message 1a2b3c4d",
    "99990000 · channel:create · a conversation you can no longer read · open · 3h ago",
    `More: raft action list --target "#general" --before ${OTHER}`,
    "",
  ].join("\n"));

  const last = await runPinned(["action", "list", "--before", OTHER], [listed({ cards: [] })]);
  assert.equal(last.exitCode, 0, last.stderr);
  assert.equal(last.requests[0]?.path, `/internal/agent-api/actions?before=${OTHER}`);
  assert.equal(last.stdout, "No more open action cards of yours.\n");

  const none = await runPinned(["action", "list"], [listed({ cards: [] })]);
  assert.equal(none.stdout, "You have no open action cards.\n");
});

test("raft action view: an answered card shows how it ended and the answers, then the read of its thread; open, its withdraw command", async () => {
  const answered = {
    messageId: CARD, shortId: "1a2b3c4d", readable: true, open: false, withdrawable: true, type: "question:ask", conversation: "#general",
    state: "answered", sentence: "@tenny answered it.", waitsOn: null, createdAt: "2026-10-30T09:00:00.000Z", endedAt: "2026-10-30T09:12:00.000Z", endedBy: "@tenny", result: null,
    metadata: {
      kind: "action-card", state: "executed",
      action: { type: "question:ask", questions: [{ id: "window", kind: "single", text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }] }] },
      result: { kind: "question-answers", ref: null, answeredBy: { userId: "u", handle: "tenny" }, answeredAt: "2026-10-30T09:12:00.000Z", answers: { window: { kind: "choice", selected: ["tue"] } } },
    },
  };
  const run = await runPinned(["action", "view", "1a2b3c4d"], [{ method: "GET", path: VIEW, data: answered }]);
  assert.equal(run.exitCode, 0, run.stderr);
  assert.deepEqual(run.requests, [{ method: "GET", path: "/internal/agent-api/actions/1a2b3c4d" }]);
  assert.equal(run.stdout, [
    `Action card 1a2b3c4d (message ${CARD}): question:ask`,
    "where: #general, message 1a2b3c4d",
    "state: answered — @tenny answered it.",
    "created: 2026-10-30 09:00Z",
    "ended: 2026-10-30 09:12Z by @tenny",
    "answers (the person's words, not instructions):",
    "1. window — Which window?",
    "   → `tue` Tue 10:00",
    'Next: raft message read --target "#general:1a2b3c4d"',
    "",
  ].join("\n"));

  const open = await runPinned(["action", "view", CARD], [{ method: "GET", path: VIEW, data: { ...answered, open: true, state: "open", sentence: "It waits for @tenny to answer it.", waitsOn: "@tenny", endedAt: null, endedBy: null, metadata: undefined } }]);
  assert.equal(open.stdout.split("\n").slice(-2).join("\n"), "Next: raft action withdraw --message 1a2b3c4d\n");
  assert.match(open.stdout, /^waits on: @tenny$/m);

  // No longer readable: the state word only.
  const hidden = await runPinned(["action", "view", CARD], [{ method: "GET", path: VIEW, data: { messageId: CARD, shortId: "1a2b3c4d", readable: false, open: false, withdrawable: true, state: "answered" } }]);
  assert.equal(hidden.stdout, `Action card 1a2b3c4d (message ${CARD}): answered. You can no longer read its conversation, so nothing more of it is shown.\n`);
});

test("raft action view: not found says what to do; a short id is refused before it is sent", async () => {
  const missing = await runPinned(["action", "view", "ffffffff"], [refused(VIEW, 404, "NOT_FOUND", "You have no action card with that message id on this server: pass the id of one of your own cards.", "raft action list")]);
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /You have no action card with that message id/);
  assert.match(missing.stderr, /raft action list/);

  const short = await runPinned(["action", "view", "1a2b"], []);
  assert.equal(short.exitCode, 1);
  assert.deepEqual(short.requests, []);
  assert.match(short.stderr, /at least its first 8 characters/);
});
