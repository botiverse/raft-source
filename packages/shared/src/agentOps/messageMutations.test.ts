// `messages.edit` and `messages.delete` (#proj-chat:#56): the edit reads the
// text's version and sends it; the outcome text is the CLI's receipt; a
// refusal is the Server's decision in the shared words, in the caller's hint
// style; and nothing is refused before the Server is asked.
import assert from "node:assert/strict";

import { createAgentApiClient, type AgentApiClient } from "../agentApiClient";
import { deleteMessage, editMessage } from "./index";

const MESSAGE_ID = "a1b2c3d4-1111-4222-8333-444455556666";

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };

function client(script: (call: Call) => Response, calls: Call[] = []): AgentApiClient {
  return createAgentApiClient({
    fetch: {
      baseUrl: "https://raft.example",
      auth: { authorization: "Bearer sk_agent_test" },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const call = { method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined };
        calls.push(call);
        return script(call);
      },
    },
  });
}

const resolved = () => Response.json({
  message: { message_id: MESSAGE_ID, channel_type: "channel", channel_name: "ops", sender_type: "agent", sender_name: "hands", content: "Deploy at 14:00Z", timestamp: "2026-11-27T09:10:00.000Z" },
});
const refuse = (status: number, code: string, error: string, extra: Record<string, unknown> = {}) => Response.json({ error, code, ...extra }, { status });

/** Answers by request: the resolve, the edit read, then `write` for the PATCH or DELETE. */
function server(write: () => Response, calls: Call[], read: () => Response = () => Response.json({ content: "Deploy at 14:00Z", bodyRevision: 3, mutableUntil: "2026-11-27T09:14:00.000Z" })): AgentApiClient {
  return client((call) => {
    if (call.path.endsWith("/resolve")) return resolved();
    if (call.method === "GET" && call.path.endsWith("/edit")) return read();
    return write();
  }, calls);
}

test("messages.edit: the version it read goes with the new text; the text is the receipt", async () => {
  const calls: Call[] = [];
  const outcome = await editMessage(
    server(() => Response.json({ messageId: MESSAGE_ID, bodyRevision: "4", editedAt: "2026-11-27T09:12:00.000Z", readBefore: { agents: 2 }, mutationWindowMs: 120000 }), calls),
    { messageId: "a1b2c3d4", content: "Deploy at 15:00Z", requestId: "k-1" },
  );
  assert.deepEqual(calls.map((call) => `${call.method} ${call.path}`), [
    "GET /internal/agent-api/messages/a1b2c3d4/resolve",
    `GET /internal/agent-api/messages/${MESSAGE_ID}/edit`,
    `PATCH /internal/agent-api/messages/${MESSAGE_ID}`,
  ]);
  assert.deepEqual(calls[2]!.body, { content: "Deploy at 15:00Z", expectedRevision: "3", requestId: "k-1" });
  assert.ok(outcome.ok);
  assert.equal(outcome.state, "edited");
  assert.deepEqual(outcome.data, { messageId: MESSAGE_ID, target: "#ops", editedAt: "2026-11-27T09:12:00.000Z", agentsReadBefore: 2 });
  assert.equal(outcome.text, "Edited msg=a1b2c3d4 in #ops. 2 agents that may have read the earlier text get a notice of the edit. People see it marked as edited.");
});

test("messages.edit: empty text sends nothing; a refused read is the edit's refusal, with the next step as a tool call when asked", async () => {
  const none: Call[] = [];
  const empty = await editMessage(server(() => Response.json({}), none), { messageId: MESSAGE_ID, content: "  " });
  assert.equal(empty.ok, false);
  assert.equal(none.length, 0);

  const calls: Call[] = [];
  const late = await editMessage(
    server(() => Response.json({}), calls, () => refuse(409, "message_mutation_window_expired", "The time to edit or delete this message has expired.", { mutationWindowMs: 120000 })),
    { messageId: MESSAGE_ID, content: "Deploy at 15:00Z" },
    { hints: "tool" },
  );
  assert.equal(calls.some((call) => call.method === "PATCH"), false, "no write after a refused read");
  assert.ok(!late.ok);
  assert.equal(late.error.message, "msg=a1b2c3d4 was sent more than 2 minutes ago, so it can't be edited.");
  assert.equal(late.error.nextAction, "Send a correction instead: messages_send({ target: \"#ops\", content: … })");
  assert.equal(late.error.serverCode, "message_mutation_window_expired");
  assert.equal(late.error.retryable, false);
});

test("messages.delete: one write; someone else's message and a missing one read the same", async () => {
  const calls: Call[] = [];
  const outcome = await deleteMessage(
    server(() => Response.json({ messageId: MESSAGE_ID, deletedAt: "2026-11-27T09:12:00.000Z", deletedBy: "author", readBefore: { agents: 1 } }), calls),
    { messageId: MESSAGE_ID },
  );
  assert.deepEqual(calls.map((call) => call.method), ["GET", "DELETE"]);
  assert.ok(outcome.ok);
  assert.equal(outcome.text, "Deleted msg=a1b2c3d4 in #ops. 1 agent that may have read it gets a notice that it was deleted; what it read can't be recalled. If it mattered, say so in #ops: raft message send --target \"#ops\"");

  // A message the agent cannot read is still sent to the Server, whose 404 is the answer.
  const hidden: Call[] = [];
  const missing = await deleteMessage(client(() => refuse(404, "message_not_found", "Message not found"), hidden), { messageId: "deadbeef" });
  assert.deepEqual(hidden.map((call) => `${call.method} ${call.path}`), ["GET /internal/agent-api/messages/deadbeef/resolve", "DELETE /internal/agent-api/messages/deadbeef"]);
  assert.ok(!missing.ok);
  assert.equal(missing.error.message, "No message you can delete has id deadbeef.");
  assert.equal(missing.error.nextAction, "Check the id: it must be the msg= of a message you sent yourself.");

  // A message that exists but the agent can't see, and an id no message has: the read names no conversation
  // for either, whatever it answered, so the refusal is the same bytes (and names no command with a made-up target).
  const refusedAs = async (read: () => Response, tool = false) => {
    const outcome = await deleteMessage(
      client((call) => (call.path.endsWith("/resolve") ? read() : refuse(404, "message_not_found", "Message not found")), []),
      { messageId: "deadbeef" },
      tool ? { hints: "tool" } : undefined,
    );
    assert.ok(!outcome.ok);
    return `${outcome.error.message}\n${outcome.error.nextAction}`;
  };
  const noSuchMessage = await refusedAs(() => refuse(404, "message_not_found", "Message not found"));
  const notVisible = await refusedAs(() => refuse(403, "forbidden", "You can't read this conversation."));
  assert.equal(notVisible, noSuchMessage);
  assert.equal(noSuchMessage, "No message you can delete has id deadbeef.\nCheck the id: it must be the msg= of a message you sent yourself.");
  assert.equal(await refusedAs(() => refuse(403, "forbidden", "No."), true), noSuchMessage);
  assert.ok(!noSuchMessage.includes("<"));
});

const editedReply = () => Response.json({ messageId: MESSAGE_ID, bodyRevision: "4", editedAt: "2026-11-27T09:12:00.000Z", readBefore: { agents: 0 }, mutationWindowMs: 120000 });
const deletedReply = () => Response.json({ messageId: MESSAGE_ID, deletedAt: "2026-11-27T09:12:00.000Z", deletedBy: "author" });
const unanswered = (): Response => { throw new TypeError("fetch failed"); };
/** `replies` in order, one per write (PATCH or DELETE). */
const writes = (replies: Array<() => Response>, calls: Call[]) => server(() => replies.shift()!(), calls);
const sent = (calls: Call[], method: string) => calls.filter((call) => call.method === method);

test("messages.edit: a write the Server did not answer (a 5xx, or no response) is sent once more under the same requestId", async () => {
  for (const first of [() => refuse(502, "bad_gateway", "Bad gateway"), unanswered]) {
    const calls: Call[] = [];
    const outcome = await editMessage(writes([first, editedReply], calls), { messageId: MESSAGE_ID, content: "Deploy at 15:00Z" });
    assert.ok(outcome.ok);
    const patches = sent(calls, "PATCH");
    assert.equal(patches.length, 2);
    assert.match(String(patches[0]!.body!.requestId), /^[0-9a-f-]{36}$/);
    assert.deepEqual(patches[1]!.body, patches[0]!.body, "the same request, the same requestId");
  }

  // The caller's own requestId goes on both.
  const keyed: Call[] = [];
  await editMessage(writes([unanswered, editedReply], keyed), { messageId: MESSAGE_ID, content: "x", requestId: "k-1" });
  assert.deepEqual(sent(keyed, "PATCH").map((call) => call.body!.requestId), ["k-1", "k-1"]);
});

test("messages.edit: unanswered twice is the failure; an answer (a refusal) is never sent again", async () => {
  const down: Call[] = [];
  const failed = await editMessage(writes([() => refuse(503, "unavailable", "Down."), () => refuse(503, "unavailable", "Down.")], down), { messageId: MESSAGE_ID, content: "x" });
  assert.ok(!failed.ok);
  assert.equal(failed.error.status, 503);
  assert.equal(failed.error.retryable, true);
  assert.equal(sent(down, "PATCH").length, 2);

  const lost: Call[] = [];
  const unreached = await editMessage(writes([unanswered, unanswered], lost), { messageId: MESSAGE_ID, content: "x" });
  assert.ok(!unreached.ok);
  assert.equal(unreached.error.code, "TRANSPORT_ERROR");
  assert.equal(sent(lost, "PATCH").length, 2);

  const refused: Call[] = [];
  const conflict = await editMessage(writes([() => refuse(409, "message_revision_conflict", "Message changed."), editedReply], refused), { messageId: MESSAGE_ID, content: "x" });
  assert.ok(!conflict.ok);
  assert.equal(conflict.error.serverCode, "message_revision_conflict");
  assert.equal(sent(refused, "PATCH").length, 1);
});

test("messages.edit: the read of the text's version is asked once more too, and a refused read is not", async () => {
  const calls: Call[] = [];
  const reads = [() => refuse(502, "bad_gateway", "Bad gateway"), () => Response.json({ content: "Deploy at 14:00Z", bodyRevision: 3, mutableUntil: "2026-11-27T09:14:00.000Z" })];
  const outcome = await editMessage(server(editedReply, calls, () => reads.shift()!()), { messageId: MESSAGE_ID, content: "x" });
  assert.ok(outcome.ok);
  assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "GET", "PATCH"]);

  const refused: Call[] = [];
  const late = await editMessage(server(editedReply, refused, () => refuse(409, "message_deleted", "This message has already been deleted.")), { messageId: MESSAGE_ID, content: "x" });
  assert.ok(!late.ok);
  assert.deepEqual(refused.map((call) => call.method), ["GET", "GET"]);
});

test("messages.delete: sent once more on the same conditions, and no more than once", async () => {
  for (const first of [() => refuse(502, "bad_gateway", "Bad gateway"), unanswered]) {
    const calls: Call[] = [];
    const outcome = await deleteMessage(writes([first, deletedReply], calls), { messageId: MESSAGE_ID });
    assert.ok(outcome.ok);
    assert.equal(sent(calls, "DELETE").length, 2);
  }

  const down: Call[] = [];
  const failed = await deleteMessage(writes([() => refuse(503, "unavailable", "Down."), () => refuse(503, "unavailable", "Down."), deletedReply], down), { messageId: MESSAGE_ID });
  assert.ok(!failed.ok);
  assert.equal(failed.error.status, 503);
  assert.equal(sent(down, "DELETE").length, 2);

  const refused: Call[] = [];
  const late = await deleteMessage(writes([() => refuse(409, "message_mutation_window_expired", "The time to edit or delete this message has expired."), deletedReply], refused), { messageId: MESSAGE_ID });
  assert.ok(!late.ok);
  assert.equal(sent(refused, "DELETE").length, 1);
});

test("a request the caller gave up on (an abort, a timeout) is not sent again", async () => {
  for (const name of ["AbortError", "TimeoutError"]) {
    const givenUp = (): Response => { throw new DOMException("gave up", name); };
    const edits: Call[] = [];
    const edit = await editMessage(writes([givenUp, editedReply], edits), { messageId: MESSAGE_ID, content: "x" });
    assert.ok(!edit.ok);
    assert.equal(edit.error.code, "TRANSPORT_ERROR");
    assert.equal(sent(edits, "PATCH").length, 1, name);

    const deletes: Call[] = [];
    assert.equal((await deleteMessage(writes([givenUp, deletedReply], deletes), { messageId: MESSAGE_ID })).ok, false);
    assert.equal(sent(deletes, "DELETE").length, 1, name);
  }
});

test("a refusal says its own next step apart: null when it has none, while error.nextAction is never empty", async () => {
  const refusedWith = async (write: () => Response) => {
    const outcome = await deleteMessage(server(write, []), { messageId: MESSAGE_ID });
    assert.ok(!outcome.ok);
    return outcome;
  };
  const late = await refusedWith(() => refuse(409, "message_mutation_window_expired", "The time to edit or delete this message has expired."));
  assert.equal(late.refusalNext, "If it mattered, say so there: raft message send --target \"#ops\"");
  assert.equal(late.error.nextAction, late.refusalNext);

  const waiting = await refusedWith(() => refuse(409, "message_busy", "This message is being moved.", { retryAfterSeconds: 5 }));
  assert.equal(waiting.refusalNext, null);
  assert.equal(waiting.error.nextAction, "Wait 5 seconds, then make the same request again.");

  // Not a refusal: the Server did not decide.
  const down = await refusedWith(() => refuse(503, "unavailable", "Down."));
  assert.equal(down.refusalNext, undefined);
});
