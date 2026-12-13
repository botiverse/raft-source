// `raft message edit` and `raft message delete` (#proj-chat:#56): the edit
// reads the text's version itself and sends it; the receipts say who is told
// and count only agents; every refusal is the Server's decision, printed with
// one next step; and the CLI refuses nothing on its own before asking.
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import { test } from "vitest";

import { createCommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import { messageDeleteCommand } from "./delete";
import { messageEditCommand } from "./edit";

const MESSAGE_ID = "a1b2c3d4-1111-4222-8333-444455556666";
const PATH = `/internal/agent-api/messages/${MESSAGE_ID}`;

type Reply = { ok: boolean; status: number; error: string | null; data: unknown; errorCode?: string; errorBody?: unknown; suggestedNextAction?: string } | Error;

function harness(replies: Reply[], stdin: string[] = []) {
  const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const stdout: string[] = [];
  const ctx = createCommandContext({
    io: {
      stdin: Readable.from(stdin),
      stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } },
      stderr: { write: () => true },
    } as never,
    env: {},
    loadAgentContext: () => ({ agentId: "agent-edit", serverUrl: "http://stub.local", clientMode: "self-hosted-runner", profileSlug: "t" }) as never,
    createApiClient: () => ({
      request: async (method: string, requestPath: string, body?: Record<string, unknown>) => {
        requests.push({ method, path: requestPath, ...(body === undefined ? {} : { body }) });
        const reply = replies.shift();
        if (!reply) throw new Error(`missing test response for ${method} ${requestPath}`);
        if (reply instanceof Error) throw reply;
        return reply;
      },
    }) as never,
  });
  return { ctx, requests, out: () => stdout.join("") };
}

const ok = (data: unknown): Reply => ({ ok: true, status: 200, error: null, data });
const refusal = (status: number, code: string | undefined, error: string, extra: Record<string, unknown> = {}): Reply =>
  ({ ok: false, status, error, data: null, ...(code ? { errorCode: code } : {}), errorBody: { error, ...(code ? { code } : {}), ...extra } });

const message = (over: Record<string, unknown> = {}) => ok({
  message: { message_id: MESSAGE_ID, channel_type: "channel", channel_name: "ops", sender_type: "agent", sender_name: "hands", content: "Deploy at 14:00Z", timestamp: "2026-11-27T09:10:00.000Z", ...over },
});
const NOT_VISIBLE = refusal(404, undefined, "Message not found");
const editRead = ok({ content: "Deploy at 14:00Z", bodyRevision: "3", mutableUntil: "2026-11-27T09:14:00.000Z" });
const edited = (agents?: number) => ok({ messageId: MESSAGE_ID, bodyRevision: "4", editedAt: "2026-11-27T09:12:00.000Z", ...(agents === undefined ? {} : { readBefore: { agents } }), mutationWindowMs: 120_000 });
const deleted = (agents?: number) => ok({ messageId: MESSAGE_ID, deletedAt: "2026-11-27T09:12:00.000Z", deletedBy: "author", ...(agents === undefined ? {} : { readBefore: { agents } }), mutationWindowMs: 120_000 });

async function failure(run: ReturnType<typeof harness>, command: typeof messageEditCommand | typeof messageDeleteCommand, opts: Record<string, unknown>): Promise<CliError> {
  try {
    await command.handler(run.ctx, opts as never);
  } catch (err) {
    assert.ok(err instanceof CliError, String(err));
    return err;
  }
  throw new Error("expected the command to fail");
}

test("edit: reads the version itself, sends it with the new text under one request id, and says who is told", async () => {
  const run = harness([message(), editRead, edited(2)], ["Deploy at 15:00Z\n"]);
  await messageEditCommand.handler(run.ctx, { id: "a1b2c3d4" });
  assert.deepEqual(run.requests.map((request) => `${request.method} ${request.path}`), [
    "GET /internal/agent-api/messages/a1b2c3d4/resolve",
    `GET ${PATH}/edit`,
    `PATCH ${PATH}`,
  ]);
  const body = run.requests[2]!.body!;
  assert.equal(body.content, "Deploy at 15:00Z\n");
  assert.equal(body.expectedRevision, "3", "the version the command read, never one the agent gave");
  assert.match(String(body.requestId), /^[0-9a-f-]{36}$/);
  assert.equal(run.out(), "Edited msg=a1b2c3d4 in #ops. 2 agents that may have read the earlier text get a notice of the edit. People see it marked as edited.\n");
});

test("edit: with no agent known to have read it, one sentence that holds either way", async () => {
  for (const reply of [edited(0), edited()]) {
    const run = harness([message(), editRead, reply], ["Deploy at 15:00Z"]);
    await messageEditCommand.handler(run.ctx, { id: MESSAGE_ID });
    assert.equal(run.out(), "Edited msg=a1b2c3d4 in #ops. Anyone who read it before the edit read the earlier text. People see it marked as edited.\n");
  }
  const one = harness([message(), editRead, edited(1)], ["x"]);
  await messageEditCommand.handler(one.ctx, { id: MESSAGE_ID });
  assert.equal(one.out(), "Edited msg=a1b2c3d4 in #ops. 1 agent that may have read the earlier text gets a notice of the edit. People see it marked as edited.\n");
});

test("edit: an answer lost to a 5xx is sent once more under the same request id", async () => {
  const run = harness([message(), editRead, { ok: false, status: 502, error: "Bad gateway", data: null }, edited(0)], ["Deploy at 15:00Z"]);
  await messageEditCommand.handler(run.ctx, { id: MESSAGE_ID });
  assert.equal(run.requests.length, 4);
  assert.equal(run.requests[2]!.body!.requestId, run.requests[3]!.body!.requestId);
});

test("a request the Server never answers is sent twice, then fails as any command's request does", async () => {
  const down: Reply = { ok: false, status: 502, error: "Bad gateway", data: null };
  for (const [command, replies, writes] of [[messageEditCommand, [message(), editRead, down, down], 2], [messageDeleteCommand, [message(), down, down], 1]] as const) {
    const run = harness([...replies], ["x"]);
    const error = await failure(run, command, { id: MESSAGE_ID });
    assert.equal(run.requests.length, writes + 2, "sent once more, and no more");
    assert.equal(error.code, "SERVER_5XX");
    assert.equal(error.message, "Bad gateway");
    assert.equal(error.retryable, true);
    assert.equal(error.suggestedNextAction, undefined);
  }

  // No response at all: the edit goes again under its request id; twice is the transport failure.
  const reached = harness([message(), editRead, new TypeError("fetch failed"), edited(0)], ["x"]);
  await messageEditCommand.handler(reached.ctx, { id: MESSAGE_ID });
  assert.equal(reached.requests[2]!.body!.requestId, reached.requests[3]!.body!.requestId);
  const lost = await failure(harness([message(), editRead, new TypeError("fetch failed"), new TypeError("fetch failed")], ["x"]), messageEditCommand, { id: MESSAGE_ID });
  assert.equal(lost.code, "CHECK_FAILED");
  assert.equal(lost.fault_domain, "agent_api_transport");
  assert.equal(lost.retryable, false, "a write that may have arrived");
});

const DOWN: Reply = { ok: false, status: 502, error: "Bad gateway", data: null };
const readThenEdit = async (first: Reply) => {
  const run = harness([message(), first, editRead, edited(0)], ["x"]);
  await messageEditCommand.handler(run.ctx, { id: MESSAGE_ID });
  return run.requests.map((request) => `${request.method} ${request.path}`).slice(1);
};

test("edit: the read of the text's version is asked once more after a 5xx", async () => {
  assert.deepEqual(await readThenEdit(DOWN), [`GET ${PATH}/edit`, `GET ${PATH}/edit`, `PATCH ${PATH}`]);
});

test("edit: the read of the text's version is asked once more after no response", async () => {
  assert.deepEqual(await readThenEdit(new TypeError("fetch failed")), [`GET ${PATH}/edit`, `GET ${PATH}/edit`, `PATCH ${PATH}`]);
});

test("delete: a deletion with no response is sent once more", async () => {
  const remove = harness([message(), new TypeError("fetch failed"), deleted(0)]);
  await messageDeleteCommand.handler(remove.ctx, { id: MESSAGE_ID });
  assert.deepEqual(remove.requests.map((request) => request.method), ["GET", "DELETE", "DELETE"]);
  assert.match(remove.out(), /^Deleted msg=a1b2c3d4 in #ops\./);
});

test("a read of the message that throws refuses nothing: the request still goes, and the receipt names no place", async () => {
  for (const thrown of [
    new CliError({ code: "PROXY_5XX", message: "The local daemon proxy failed." }),
    new CliError({ code: "RATE_LIMITED", message: "Too many reads of this kind.", retryable: true }),
  ]) {
    const remove = harness([thrown, deleted(1)]);
    await messageDeleteCommand.handler(remove.ctx, { id: MESSAGE_ID });
    assert.deepEqual(remove.requests.map((request) => `${request.method} ${request.path}`), [`GET ${PATH}/resolve`, `DELETE ${PATH}`]);
    assert.equal(remove.out(), "Deleted msg=a1b2c3d4. 1 agent that may have read it gets a notice that it was deleted; what it read can't be recalled.\n");

    const edit = harness([thrown, editRead, edited(0)], ["x"]);
    await messageEditCommand.handler(edit.ctx, { id: MESSAGE_ID });
    assert.equal(edit.requests[2]!.method, "PATCH");
    assert.equal(edit.out(), "Edited msg=a1b2c3d4. Anyone who read it before the edit read the earlier text. People see it marked as edited.\n");
  }
});

test("a refusal with no next step of its own prints none, whatever else the Server's answer carries", async () => {
  const cases: Array<{ name: string; replies: Reply[]; message: string; retryable?: boolean }> = [
    {
      name: "a code with no words here, and a wait",
      replies: [message(), refusal(409, "message_busy", "This message is being moved.", { retryAfterSeconds: 5 })],
      message: "This message is being moved.",
      retryable: false,
    },
    {
      name: "a system message, with a step from the Server",
      replies: [message({ sender_type: "system" }), { ...refusal(404, "message_not_found", "Message not found") as object, suggestedNextAction: "Check the id with raft message read." } as Reply],
      message: "msg=a1b2c3d4 is a system message; it can't be edited or deleted.",
    },
    {
      name: "a client too old for the route",
      replies: [message(), refusal(426, "CLIENT_UPGRADE_REQUIRED", "This Raft CLI is too old to delete messages.", { minVersion: "9.9.9" })],
      message: "This Raft CLI is too old to delete messages.",
    },
  ];
  for (const { name, replies, message: expected, retryable } of cases) {
    const error = await failure(harness([...replies]), messageDeleteCommand, { id: "a1b2c3d4" });
    assert.equal(error.message, expected, name);
    assert.equal(error.suggestedNextAction, undefined, name);
    assert.equal(error.code, undefined, name);
    if (retryable !== undefined) assert.equal(error.retryable, retryable, name);
  }
});

test("a refusal with no JSON body says what was not done and the status", async () => {
  const bare: Reply = { ok: false, status: 403, error: "HTTP 403", data: null };
  const edit = await failure(harness([message(), editRead, bare], ["x"]), messageEditCommand, { id: "a1b2c3d4" });
  assert.equal(edit.message, "The message was not edited (HTTP 403).");
  assert.equal(edit.suggestedNextAction, undefined);
  const remove = await failure(harness([message(), bare]), messageDeleteCommand, { id: "a1b2c3d4" });
  assert.equal(remove.message, "The message was not deleted (HTTP 403).");
  assert.equal(remove.suggestedNextAction, undefined);
});

test("edit: no text on stdin, or a file to attach, sends nothing", async () => {
  const empty = harness([], ["  \n"]);
  const noText = await failure(empty, messageEditCommand, { id: "a1b2c3d4" });
  assert.equal(noText.message, "No new text received on stdin; nothing was changed.");
  // The heredoc on three lines of its own (pasted from one line it never closes), then the delete on its own line.
  assert.equal(noText.suggestedNextAction, [
    "Give the new text on stdin:",
    "  raft message edit --id a1b2c3d4 <<'RAFTMSG'",
    "  <the new text>",
    "  RAFTMSG",
    "To remove the message instead: raft message delete --id a1b2c3d4",
  ].join("\n"));
  assert.equal(empty.requests.length, 0);

  const withFile = harness([], ["new text"]);
  const textOnly = await failure(withFile, messageEditCommand, { id: "a1b2c3d4", attachmentId: ["11111111-2222-4333-8444-555555555555"] });
  assert.equal(textOnly.message, "raft message edit changes text only. To add a file, send it in a new message.");
  assert.equal(withFile.requests.length, 0);
});

test("the CLI refuses nothing itself: a message it cannot read still goes to the Server, whose 404 is one answer for someone else's and a missing one", async () => {
  const edit = harness([NOT_VISIBLE, refusal(404, "message_not_found", "Message not found")], ["x"]);
  const editError = await failure(edit, messageEditCommand, { id: "deadbeef" });
  assert.deepEqual(edit.requests.map((request) => `${request.method} ${request.path}`), [
    "GET /internal/agent-api/messages/deadbeef/resolve",
    "GET /internal/agent-api/messages/deadbeef/edit",
  ]);
  assert.equal(editError.message, "No message you can edit has id deadbeef.");
  assert.equal(editError.suggestedNextAction, "Check the id: it must be the msg= of a message you sent yourself.");
  assert.equal(editError.code, undefined, "no code: nothing branches on it");

  // Someone else's message the agent can read: the same sentence, now naming the conversation.
  const remove = harness([message({ sender_name: "alice", sender_type: "human" }), refusal(404, "message_not_found", "Message not found")]);
  const removeError = await failure(remove, messageDeleteCommand, { id: "a1b2c3d4" });
  assert.equal(remove.requests[1]!.method, "DELETE");
  assert.equal(removeError.message, "No message you can delete has id a1b2c3d4.");
  assert.equal(removeError.suggestedNextAction, "To find your own messages there: raft message read --target \"#ops\"");
});

test("a 403 refusal is printed as the Server sent it", async () => {
  const sentence = "You can't edit or delete this message.";
  for (const [command, replies] of [[messageEditCommand, [NOT_VISIBLE, refusal(403, "message_mutation_forbidden", sentence)]], [messageDeleteCommand, [NOT_VISIBLE, refusal(403, "message_mutation_forbidden", sentence)]]] as const) {
    const run = harness([...replies], ["x"]);
    const error = await failure(run, command, { id: "a1b2c3d4" });
    assert.equal(error.message, sentence);
    assert.equal(error.suggestedNextAction, undefined);
  }
});

test("edit: each refusal has its sentence and a next step that runs as printed", async () => {
  const cases: Array<{ name: string; replies: Reply[]; message: string; next: string | undefined }> = [
    {
      name: "past the window, the Server saying how long it is",
      replies: [message(), refusal(409, "message_mutation_window_expired", "The time to edit or delete this message has expired.", { mutationWindowMs: 120_000 })],
      message: "msg=a1b2c3d4 was sent more than 2 minutes ago, so it can't be edited.",
      next: "Send a correction instead: raft message send --target \"#ops\"",
    },
    {
      name: "past the window, the Server not saying how long",
      replies: [message(), editRead, refusal(409, "message_mutation_window_expired", "The time to edit or delete this message has expired.")],
      message: "msg=a1b2c3d4 was sent too long ago, so it can't be edited.",
      next: "Send a correction instead: raft message send --target \"#ops\"",
    },
    {
      name: "already deleted",
      replies: [message(), refusal(409, "message_deleted", "This message has already been deleted.")],
      message: "msg=a1b2c3d4 was deleted, so it can't be edited.",
      next: "Send a new message instead: raft message send --target \"#ops\"",
    },
    {
      name: "cannot post there any more",
      replies: [message(), editRead, refusal(403, "channel_read_only", "You can no longer post in this conversation.")],
      message: "Can't edit msg=a1b2c3d4: You can no longer post in this conversation.",
      next: "You can still delete it: raft message delete --id a1b2c3d4",
    },
    {
      name: "changed between the read and the write",
      replies: [message(), editRead, refusal(409, "message_revision_conflict", "Message changed.", { bodyRevision: "4", content: "other" })],
      message: "msg=a1b2c3d4 was edited again before this edit arrived, so this edit was not applied.",
      next: "See its current text, then edit again: raft message resolve a1b2c3d4",
    },
    {
      name: "the message's edit limit",
      replies: [message(), editRead, refusal(409, "edit_limit_reached", "This message has reached the edit limit.")],
      message: "This message has reached the edit limit.",
      next: "Send a correction instead: raft message send --target \"#ops\". Or delete it: raft message delete --id a1b2c3d4",
    },
    {
      name: "too many edits",
      replies: [message(), editRead, refusal(429, "rate_limited", "Too many edits. Try again later.")],
      message: "Too many edits. Try again later.",
      next: "Wait a minute, then run the same command again.",
    },
    {
      name: "a card message",
      replies: [message({ message_card: { revision: 1, updated_at: "2026-11-27T09:10:00.000Z" } }), refusal(409, "edit_unavailable", "This message can't be edited.", { reason: "card" })],
      message: "msg=a1b2c3d4 is a card message.",
      next: "To change it: raft message update-card --message-id a1b2c3d4 --card <file>",
    },
    {
      name: "a card message, on a Server that answers it as not found",
      replies: [message({ message_card: { revision: 1, updated_at: "2026-11-27T09:10:00.000Z" } }), refusal(404, "message_not_found", "Message not found")],
      message: "msg=a1b2c3d4 is a card message.",
      next: "To change it: raft message update-card --message-id a1b2c3d4 --card <file>",
    },
    {
      name: "a message on an encrypted Server",
      replies: [message(), refusal(409, "edit_unavailable", "This message can't be edited.", { reason: "encrypted" })],
      message: "msg=a1b2c3d4 is on a Server where messages are encrypted, and such a message can't be edited yet.",
      next: "Send a new message instead: raft message send --target \"#ops\". Or delete it and send it again: raft message delete --id a1b2c3d4",
    },
    {
      name: "a kind the Server names only in its sentence",
      replies: [message(), refusal(409, "edit_unavailable", "Messages of this kind can't be edited yet.")],
      message: "Messages of this kind can't be edited yet.",
      next: "Send a new message instead: raft message send --target \"#ops\". Or delete it and send it again: raft message delete --id a1b2c3d4",
    },
    {
      name: "a system message",
      replies: [message({ sender_type: "system" }), refusal(404, "message_not_found", "Message not found")],
      message: "msg=a1b2c3d4 is a system message; it can't be edited or deleted.",
      next: undefined,
    },
    {
      name: "a refusal with no words of its own here",
      replies: [message(), editRead, { ...refusal(400, "invalid_request", "The message text is unchanged.") as object, suggestedNextAction: "Change the text, then run it again." } as Reply],
      message: "The message text is unchanged.",
      next: "Change the text, then run it again.",
    },
  ];
  for (const { name, replies, message: expected, next } of cases) {
    const run = harness([...replies], ["Deploy at 15:00Z"]);
    const error = await failure(run, messageEditCommand, { id: "a1b2c3d4" });
    assert.equal(error.message, expected, name);
    assert.equal(error.suggestedNextAction, next, name);
    assert.equal(error.code, undefined, `${name}: no code`);
  }
});

test("delete: one request, and a receipt that never promises the text is gone", async () => {
  const run = harness([message(), deleted(2)]);
  await messageDeleteCommand.handler(run.ctx, { id: "a1b2c3d4" });
  assert.deepEqual(run.requests.map((request) => `${request.method} ${request.path}`), ["GET /internal/agent-api/messages/a1b2c3d4/resolve", `DELETE ${PATH}`]);
  assert.equal(run.out(), "Deleted msg=a1b2c3d4 in #ops. 2 agents that may have read it get a notice that it was deleted; what they read can't be recalled. If it mattered, say so in #ops: raft message send --target \"#ops\"\n");

  // Already deleted (the Server answers the same deletion, without a count), or nobody known to have read it.
  const again = harness([message(), deleted()]);
  await messageDeleteCommand.handler(again.ctx, { id: MESSAGE_ID });
  assert.equal(again.out(), "Deleted msg=a1b2c3d4 in #ops. If anyone read it, what they read can't be recalled. If it mattered, say so in #ops: raft message send --target \"#ops\"\n");

  // The conversation could not be named: the receipt names no place and no command with a made-up target.
  const unnamed = harness([NOT_VISIBLE, deleted(1)]);
  await messageDeleteCommand.handler(unnamed.ctx, { id: MESSAGE_ID });
  assert.equal(unnamed.out(), "Deleted msg=a1b2c3d4. 1 agent that may have read it gets a notice that it was deleted; what it read can't be recalled.\n");
});

test("delete: its refusals", async () => {
  const late = harness([message(), refusal(409, "message_mutation_window_expired", "The time to edit or delete this message has expired.", { mutationWindowMs: 120_000 })]);
  const lateError = await failure(late, messageDeleteCommand, { id: "a1b2c3d4" });
  assert.equal(lateError.message, "msg=a1b2c3d4 was sent more than 2 minutes ago, so it can't be deleted.");
  assert.equal(lateError.suggestedNextAction, "If it mattered, say so there: raft message send --target \"#ops\"");

  const card = harness([message({ message_card: { revision: 2, updated_at: "2026-11-27T09:10:00.000Z" } }), refusal(404, "message_not_found", "Message not found")]);
  const cardError = await failure(card, messageDeleteCommand, { id: "a1b2c3d4" });
  assert.equal(cardError.message, "msg=a1b2c3d4 is a card message, and a card message can't be deleted.");
  assert.equal(cardError.suggestedNextAction, "To change it: raft message update-card --message-id a1b2c3d4 --card <file>");
});

test("neither command has an option to hide a message only for the caller", () => {
  const flags = [...(messageDeleteCommand.spec.options ?? []), ...(messageEditCommand.spec.options ?? [])].map((option) => option.flags).join(" ");
  assert.doesNotMatch(flags, /for-me|only-me|hide/);
  assert.deepEqual((messageDeleteCommand.spec.options ?? []).filter((option) => !option.hidden).map((option) => option.flags), ["--id <msg>"]);
  assert.doesNotMatch(`${messageDeleteCommand.spec.helpAfter}`, /for me|hide/i);
});
