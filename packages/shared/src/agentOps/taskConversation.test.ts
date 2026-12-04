// Task v2 conversations as operations: `tasks.reply` / `tasks.read` call the
// routes `raft task reply|read <ref>` call, with the CLI's request, reconcile
// and receipt text; tool-style hints for a task's conversation name them.
import assert from "node:assert/strict";

import { createAgentApiClient, type AgentApiClient } from "../agentApiClient";
import { formatAgentTaskReplyReceipt } from "../agentText/tasks";
import { agentInboxReadCommand } from "../agentInboxItemRow";
import { claimTasks, readTaskConversation, replyToTask, SeenFrontier } from "./index";
import { formatHint, RAFT_HINTS } from "./hint";

type Call = { method: string; path: string; body: unknown };
type Scripted = (path: string, init: RequestInit) => Response | Promise<Response>;

function client(script: Scripted, calls: Call[] = []): AgentApiClient {
  return createAgentApiClient({
    fetch: {
      baseUrl: "https://raft.example",
      auth: { authorization: "Bearer sk_agent_test" },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const path = `${url.pathname}${url.search}`;
        calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return script(path, init ?? {});
      },
    },
  });
}

const MSG = "11111111-1111-4111-8111-111111111111";
const MSG2 = "22222222-2222-4222-8222-222222222222";
const RESOLUTION = "00000000-1111-2222-3333-444444444444";
const GRACE = { type: "agent" as const, id: "55555555-6666-4777-8888-999999999999", name: "grace" };
const T = "2026-11-24T08:00:00.000Z";

// ── tasks.reply ──────────────────────────────────────────────────────────

test("replyToTask posts to the task reply route by board and number, keyed, and prints the CLI's receipt", async () => {
  const calls: Call[] = [];
  const api = client(() => Response.json({ ok: true, state: "sent", messageId: MSG, messageSeq: 5, deliveredToAgents: ["Otter"] }), calls);
  const outcome = await replyToTask(api, {
    target: "#proj-sdk", taskNumber: 7, content: "on it @grace", attachmentIds: [" att-1 ", ""], mentions: [GRACE], idempotencyKey: "k-reply",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.path, "/internal/agent-api/tasks/reply");
  assert.deepEqual(calls[0]!.body, { channel: "#proj-sdk", task_number: 7, content: "on it @grace", idempotencyKey: "k-reply", attachmentIds: ["att-1"], mentions: [GRACE] });
  assert.ok(outcome.ok && outcome.state === "sent");
  if (!outcome.ok) return;
  assert.deepEqual(outcome.data, {
    taskRef: "#proj-sdk:#7", messageId: MSG, messageSeq: 5, idempotencyKey: "k-reply",
    pendingMentionActions: [], unresolvedMentionHandles: [], deliveredToAgents: ["Otter"],
  });
  // `raft task reply` prints exactly this (cli/src/commands/task/conversation.test.ts).
  assert.equal(outcome.text, `Reply sent to #proj-sdk:#7. Message ID: ${MSG}\nDelivered to 1 agent: Otter.`);
  assert.equal(outcome.next, null);
});

test("replyToTask generates the key when omitted, takes the task ref as target, and refuses what the CLI refuses before sending", async () => {
  const calls: Call[] = [];
  const api = client(() => Response.json({ ok: true, state: "sent", messageId: MSG }), calls);
  const byRef = await replyToTask(api, { target: "dm:@cody:#3", taskNumber: 3, content: "done" });
  assert.ok(byRef.ok && byRef.state === "sent");
  const body = calls[0]!.body as { channel: string; task_number: number; idempotencyKey: string };
  assert.equal(body.channel, "dm:@cody");
  assert.equal(body.task_number, 3);
  assert.match(body.idempotencyKey, /^[0-9a-f-]{36}$/);
  if (byRef.ok) assert.equal(byRef.data.idempotencyKey, body.idempotencyKey);

  const refusals = [
    await replyToTask(api, { target: "#proj-sdk", taskNumber: 7, content: "   " }),
    await replyToTask(api, { target: "#proj-sdk", taskNumber: 7, content: "no handle here", mentions: [GRACE] }),
    await replyToTask(api, { target: "#proj-sdk:#8", taskNumber: 7, content: "hi" }),
    await replyToTask(api, { target: "proj-sdk thread", taskNumber: 7, content: "hi" }),
  ];
  for (const refusal of refusals) {
    assert.ok(!refusal.ok);
    if (!refusal.ok) assert.equal(refusal.error.code, "INVALID_REQUEST");
  }
  assert.equal(calls.length, 1, "a refused reply sends nothing");
});

test("replyToTask: an undelivered @mention still sends; the receipt leads with its recovery, in the configured style", async () => {
  const sent = {
    ok: true, state: "sent", messageId: MSG,
    pendingMentionActions: [{ resolutionId: RESOLUTION, messageId: MSG, targetType: "agent", targetHandle: "grace", reason: "not_member", availableActions: ["notify", "add"], expiresAt: T }],
  };
  const cli = await replyToTask(client(() => Response.json(sent)), { target: "#proj-sdk", taskNumber: 7, content: "ping @grace", idempotencyKey: "k-1" });
  const tool = await replyToTask(client(() => Response.json(sent)), { target: "#proj-sdk", taskNumber: 7, content: "ping @grace", idempotencyKey: "k-1" }, { hints: "tool" });
  assert.ok(cli.ok && tool.ok);
  if (!cli.ok || !tool.ok) return;
  assert.equal(cli.data.pendingMentionActions[0]?.resolutionId, RESOLUTION);
  assert.equal(cli.text, formatAgentTaskReplyReceipt("#proj-sdk:#7", sent));
  assert.match(cli.text, /^Undelivered mentions — partial result\n/);
  assert.match(cli.text, new RegExp(`recovery: raft mention notify ${RESOLUTION}\\n`));
  assert.match(cli.text, new RegExp(`\\n\\nReply queued to #proj-sdk:#7\\. Message ID: ${MSG}$`));
  assert.match(tool.text, new RegExp(`recovery: mentions_notify\\(\\{ resolutionIds: \\["${RESOLUTION}"\\] \\}\\)\\n`));
  assert.doesNotMatch(tool.text, /\braft [a-z]/);
});

test("replyToTask reconciles a lost answer under the same key: committed is not sent again; not_found is sent once more", async () => {
  // A transport failure, then the Server says the first reply committed.
  const committedCalls: Call[] = [];
  let first = true;
  const committed = await replyToTask(client((_path, init) => {
    if (first) { first = false; throw new Error("connection reset"); }
    assert.equal(JSON.parse(String(init.body)).reconcileOnly, true);
    return Response.json({ ok: true, state: "committed", messageId: MSG2, messageSeq: 6, reconciliation: true, receiptComplete: false });
  }, committedCalls), { target: "#proj", taskNumber: 7, content: "hi", idempotencyKey: "k-lost" });
  assert.ok(committed.ok && committed.state === "committed");
  if (committed.ok) {
    assert.equal(committed.data.messageId, MSG2);
    assert.equal(committed.data.deliveredToAgents, null);
    assert.equal(committed.text, `Reply sent to #proj:#7. Message ID: ${MSG2}\nThe original response was lost, so delivery details are unavailable; the reply was not sent twice.`);
  }
  assert.equal(committedCalls.length, 2);
  assert.deepEqual(committedCalls[1]!.body, { channel: "#proj", task_number: 7, idempotencyKey: "k-lost", reconcileOnly: true });

  // A 5xx, the Server never committed it: sent again with the same key.
  const resendCalls: Call[] = [];
  let step = 0;
  const resent = await replyToTask(client(() => {
    step += 1;
    if (step === 1) return Response.json({ error: "boom" }, { status: 502 });
    if (step === 2) return Response.json({ ok: true, state: "not_found", reconciliation: true });
    return Response.json({ ok: true, state: "sent", messageId: MSG });
  }, resendCalls), { target: "#proj", taskNumber: 7, content: "hi", idempotencyKey: "k-5xx" });
  assert.ok(resent.ok && resent.state === "sent");
  assert.equal(resendCalls.length, 3);
  assert.ok(resendCalls.every((c) => (c.body as { idempotencyKey: string }).idempotencyKey === "k-5xx"));
  assert.deepEqual(resendCalls[2]!.body, resendCalls[0]!.body, "the resend is the identical reply");

  // Neither known: the original failure, retryable under the same key.
  const failed = await replyToTask(client(() => { throw new Error("down"); }), { target: "#proj", taskNumber: 7, content: "hi", idempotencyKey: "k-down" });
  assert.ok(!failed.ok);
  if (!failed.ok) {
    assert.equal(failed.error.code, "TRANSPORT_ERROR");
    assert.deepEqual(failed.next?.args, { idempotencyKey: "k-down" });
  }

  // A 4xx is an answer: no reconciliation.
  const refusedCalls: Call[] = [];
  const refused = await replyToTask(client(() => Response.json({ error: "no such task" }, { status: 404 }), refusedCalls), { target: "#proj", taskNumber: 99, content: "hi" });
  assert.ok(!refused.ok && refused.error.code === "NOT_FOUND");
  assert.equal(refusedCalls.length, 1);
});

// ── tasks.read ───────────────────────────────────────────────────────────

const line = (seq: number) => ({
  channel_type: "channel", channel_name: "proj-sdk", message_id: `${String(seq).padStart(8, "0")}-1111-4111-8111-111111111111`,
  timestamp: T, sender_type: "human", sender_name: "richard", content: `m${seq}`, seq,
});

test("readTaskConversation reads the task read route with messages.read's window, keyed by the task ref", async () => {
  const calls: Call[] = [];
  const frontier = new SeenFrontier();
  const api = client(() => Response.json({
    target: "#proj-sdk:#7", messages: [line(11), line(12)], has_more: true, has_older: false, has_newer: true, last_read_seq: 10, model_seen_up_to_seq: 12,
  }), calls);
  const cli = await readTaskConversation(api, { target: "#proj-sdk", taskNumber: 7, after: 10, limit: 2 }, frontier);
  assert.equal(calls[0]!.method, "GET");
  const url = new URL(`https://x${calls[0]!.path}`);
  assert.equal(url.pathname, "/internal/agent-api/tasks/read");
  assert.deepEqual(Object.fromEntries(url.searchParams), { channel: "#proj-sdk", task_number: "7", after: "10", limit: "2" });
  assert.ok(cli.ok && cli.state === "page");
  if (!cli.ok) return;
  assert.equal(cli.data.taskRef, "#proj-sdk:#7");
  assert.equal(cli.data.target, "#proj-sdk:#7");
  assert.deepEqual(frontier.attestation("#proj-sdk:#7"), { seenUpToSeq: 12, seenExactSeqs: [] });
  assert.equal(cli.next?.command, `raft task read "#proj-sdk:#7" --after 12`);
  assert.deepEqual(cli.next?.operation, { name: "tasks.read", args: { target: "#proj-sdk", taskNumber: 7, after: 12 } });
  assert.deepEqual(cli.next?.args, { target: "#proj-sdk", taskNumber: 7, after: 12 });
  assert.ok(cli.text.endsWith(`Newer: raft task read "#proj-sdk:#7" --after 12`));

  const tool = await readTaskConversation(api, { target: "#proj-sdk", taskNumber: 7, after: 10, limit: 2 }, undefined, { hints: "tool" });
  assert.ok(tool.ok);
  if (!tool.ok) return;
  assert.equal(tool.next?.command, `tasks_read({ target: "#proj-sdk", taskNumber: 7, after: 12 })`);
  assert.ok(tool.text.endsWith(`Newer: tasks_read({ target: "#proj-sdk", taskNumber: 7, after: 12 })`));
  assert.doesNotMatch(tool.text, /\braft [a-z]/);
});

test("readTaskConversation: unread and consume pass through; a pre-v2 task names its earlier discussion first", async () => {
  const calls: Call[] = [];
  const api = client(() => Response.json({
    target: "#proj-sdk:#7", messages: [], has_more: false, has_older: false, has_newer: false,
    unread_after_seq: 12, read_through_seq: 12, earlierDiscussion: { target: "#proj-sdk:4bb76880", replyCount: 3 },
  }), calls);
  const page = await readTaskConversation(api, { target: "#proj-sdk:#7", taskNumber: 7, unread: true, consume: false });
  const url = new URL(`https://x${calls[0]!.path}`);
  assert.deepEqual(Object.fromEntries(url.searchParams), { channel: "#proj-sdk", task_number: "7", consume: "false", unread: "true" });
  assert.ok(page.ok && page.state === "empty");
  if (!page.ok) return;
  assert.deepEqual(page.data.earlierDiscussion, { target: "#proj-sdk:4bb76880", replyCount: 3 });
  assert.match(page.text, /^Earlier discussion \(before task conversations\): #proj-sdk:4bb76880 — 3 replies; read it with raft message read --target "#proj-sdk:4bb76880"\n\nNo unread messages in #proj-sdk:#7\. You have read through seq 12\.$/);

  const mixed = await readTaskConversation(api, { target: "#proj-sdk", taskNumber: 7, unread: true, after: 3 });
  assert.ok(!mixed.ok && mixed.error.code === "INVALID_REQUEST");
  assert.equal(calls.length, 1, "refused before any request");
});

// ── tool-style hints for a task's conversation ───────────────────────────

test("tool style: a claim's next step and text name tasks_reply; an inbox task row reads with tasks_read", async () => {
  const api = client(() => Response.json({ results: [{ taskNumber: 7, success: true, taskRef: "#proj-sdk:#7" }] }));
  const cli = await claimTasks(api, { target: "#proj-sdk", taskNumbers: [7] });
  const tool = await claimTasks(api, { target: "#proj-sdk", taskNumbers: [7] }, undefined, { hints: "tool" });
  if (!cli.ok || cli.state !== "claimed" || !tool.ok || tool.state !== "claimed") return assert.fail("expected both claims to succeed");
  assert.equal(cli.next?.command, `raft task reply "#proj-sdk:#7"`);
  assert.equal(tool.next?.command, `tasks_reply({ target: "#proj-sdk", taskNumber: 7, content: … })`);
  assert.deepEqual(tool.next?.operation, { name: "tasks.reply", args: { target: "#proj-sdk", taskNumber: 7 }, partial: true });
  assert.match(cli.text, /Follow up in each task's conversation \(the reply body is read from stdin\):\n#proj-sdk:#7 → raft task reply "#proj-sdk:#7"/);
  assert.match(tool.text, /Follow up in each task's conversation:\n#proj-sdk:#7 → tasks_reply\(\{ target: "#proj-sdk", taskNumber: 7, content: … \}\)/);
  assert.doesNotMatch(tool.text, /actions_prepare|stdin/);

  assert.equal(agentInboxReadCommand("#wg-ax:#18", { style: "tool" }), `tasks_read({ target: "#wg-ax", taskNumber: 18, unread: true })`);
  assert.equal(formatHint(RAFT_HINTS.taskReply("lounge:@otter:#2"), "tool"), `tasks_reply({ target: "lounge:@otter", taskNumber: 2, content: … })`);
  // A lounge task ref is a task ref too: paging its conversation is a task read, not a message read.
  assert.equal(formatHint(RAFT_HINTS.messageRead({ target: "lounge:@otter:#2", after: 5 }), "tool"), formatHint(RAFT_HINTS.taskRead({ ref: "lounge:@otter:#2", after: 5 }), "tool"));
  assert.match(formatHint(RAFT_HINTS.messageRead({ target: "lounge:@otter:#2", after: 5 }), "cli"), /^raft task read "lounge:@otter:#2"/);
});
