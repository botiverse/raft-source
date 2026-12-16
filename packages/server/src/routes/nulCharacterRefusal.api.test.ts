// A NUL character (U+0000) cannot be stored in Postgres text or jsonb
// (SQLSTATE 22021). A write that carries one is refused at input with a 400
// naming the field and what to do, before anything is written, instead of
// failing at the insert as a 500 "Database query failed" (#triage:#633:
// `raft task reply` with a NUL in its body).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq, like } from "drizzle-orm";
import { EXTERNAL_AGENT_ACTIVITY_INGEST_SCHEMA, EXTERNAL_AGENT_RUNTIME_ID, EXTERNAL_AGENT_RUNTIME_MODEL } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { messages, tasks } from "../db/schema";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { AgentOrchestrator } from "../services/agentOrchestrator";
import { createMessage } from "../services/messageService";
import { createApiTest } from "../test/integration/apiTest";
import { headers, seedThreadFixture } from "./channels.api.fixtures";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const NUL = "\u0000";

async function agentKey(agentId: string) {
  const { apiKey } = await mintAgentCredential({
    agentId,
    scopes: ["send", "read", "tasks", "channels"],
    name: `nul-${randomUUID().slice(0, 6)}`,
    issuedVia: "computer",
    createdByUserId: null,
  });
  return apiKey;
}

async function post(url: string, init: { headers: Record<string, string>; body: unknown }) {
  const res = await fetch(url, { method: "POST", headers: init.headers, body: JSON.stringify(init.body) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

function assertNulRefusal(res: { status: number; body: Record<string, unknown> }, field: string) {
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.equal(res.body.code, "content_contains_nul", JSON.stringify(res.body));
  assert.equal(
    res.body.error,
    `${field} contains a NUL character (U+0000), which cannot be stored: remove it and send again.`,
  );
}

async function storedMessagesLike(channelId: string, marker: string) {
  return getDb().select({ id: messages.id }).from(messages)
    .where(and(eq(messages.channelId, channelId), like(messages.content, `%${marker}%`)));
}

test("a person's message with a NUL character is refused with a 400, and nothing is stored", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const marker = `nul-${randomUUID().slice(0, 8)}`;
  for (const channelId of [f.parentChannelId, f.threadId]) {
    const res = await post(`${app.baseUrl}/api/messages`, {
      headers: headers(f.ownerToken, f.serverId),
      body: { channelId, content: `${marker} before${NUL}after` },
    });
    assertNulRefusal(res, "content");
    assert.equal((await storedMessagesLike(channelId, marker)).length, 0);
  }
  // The same message without the NUL is sent.
  const ok = await post(`${app.baseUrl}/api/messages`, {
    headers: headers(f.ownerToken, f.serverId),
    body: { channelId: f.parentChannelId, content: `${marker} before after` },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test("an agent's send, task create and task reply with a NUL character are refused with a 400", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const key = await agentKey(f.agentAId);
  const agentApi = (path: string, body: unknown) => post(`${app.baseUrl}/internal/agent-api/${path}`, {
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body,
  });
  const marker = `nul-${randomUUID().slice(0, 8)}`;

  // The check is at the request edge, before authentication: a caller without a key gets the same 400.
  assertNulRefusal(await post(`${app.baseUrl}/internal/agent-api/send`, {
    headers: { "Content-Type": "application/json" },
    body: { target: "#parent-room", content: `x${NUL}` },
  }), "content");

  assertNulRefusal(await agentApi("send", { target: "#parent-room", content: `${marker}${NUL}` }), "content");
  assert.equal((await storedMessagesLike(f.parentChannelId, marker)).length, 0);

  const source = await createMessage(f.parentChannelId, "agent", f.agentAId, "source for the task");
  assertNulRefusal(
    await agentApi("tasks", { channel: "#parent-room", tasks: [{ title: `bad${NUL}title`, source_message_id: source.id }] }),
    "tasks[0].title",
  );
  assert.equal((await getDb().select().from(tasks).where(eq(tasks.channelId, f.parentChannelId))).length, 0);

  const created = await agentApi("tasks", { channel: "#parent-room", tasks: [{ title: "a task", source_message_id: source.id }] });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const [task] = await getDb().select().from(tasks).where(eq(tasks.channelId, f.parentChannelId));
  assert.ok(task);

  const reply = await agentApi("tasks/reply", { channel: "#parent-room", task_number: task!.taskNumber, content: `${marker} line${NUL}` });
  assertNulRefusal(reply, "content");
  const [after] = await getDb().select().from(tasks).where(eq(tasks.id, task!.id));
  assert.equal(after!.conversationChannelId, task!.conversationChannelId, "the refused reply created no task conversation");

  const okReply = await agentApi("tasks/reply", { channel: "#parent-room", task_number: task!.taskNumber, content: `${marker} line` });
  assert.equal(okReply.status, 200, JSON.stringify(okReply.body));
});

test("an external runtime's /activity frame with a NUL in a tool's text is still accepted, turn end included", async ({ app }) => {
  // /activity is left out of the check (NUL_CHECK_EXCLUSIONS): a 400 there
  // would drop the whole frame, turn end and all, and the agent would look stuck.
  (app as unknown as { app: { set: (key: string, value: unknown) => void } }).app.set("agentOrchestrator", new AgentOrchestrator());
  const f = await seedThreadFixture(app.baseUrl);
  const agent = await createAgent(f.serverId, `NulExt${randomUUID().slice(0, 4)}`, { runtime: EXTERNAL_AGENT_RUNTIME_ID, model: EXTERNAL_AGENT_RUNTIME_MODEL });
  const { apiKey } = await mintAgentCredential({
    agentId: agent.id, scopes: ["read"], name: "nul-activity", issuedVia: "computer", createdByUserId: null,
  });
  const res = await post(`${app.baseUrl}/internal/agent-api/activity`, {
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: {
      schema: EXTERNAL_AGENT_ACTIVITY_INGEST_SCHEMA,
      events: [{
        eventId: `nul-${randomUUID().slice(0, 8)}`,
        hookEventName: "PostToolUse",
        toolName: "Bash",
        toolOutput: `binary${NUL}output`,
        detail: `Running a tool${NUL}`,
        status: "working",
        occurredAt: new Date().toISOString(),
      }],
      turnEnded: { snapshotId: "no-such-snapshot", outcome: "completed", shownUnreadTargets: [] },
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.notEqual(res.body.code, "content_contains_nul");
  assert.ok(res.body.turnEnded, `the turn end was read: ${JSON.stringify(res.body)}`);
});

// One check at the request edge (#triage:#816): a NUL in the query, a route
// param or any JSON body string is a 400 on every route, not only the ones
// that once mounted their own check; raw webhook bodies are never read by it.
test("the edge check refuses a NUL in the query, a route param and a nested body string on any route", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const asOwner = headers(f.ownerToken, f.serverId);
  const get = async (path: string, init: Record<string, string> = asOwner) => {
    const res = await fetch(`${app.baseUrl}${path}`, { headers: init });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  assertNulRefusal(await get("/api/notification-levels?view=a%00b"), "Query parameter view");
  assertNulRefusal(await get(`/api/agents/${f.agentAId}%00`), "The request path");
  // The machine API's Manual read, which had no check of its own.
  assertNulRefusal(await get(`/internal/agent/${f.agentAId}/knowledge?topic=a%00b`, {}), "Query parameter topic");

  const patch = await fetch(`${app.baseUrl}/api/agents/${f.agentAId}`, {
    method: "PATCH",
    headers: asOwner,
    body: JSON.stringify({ description: "fine", extra: { deep: [{ text: `x${NUL}` }] } }),
  });
  assertNulRefusal({ status: patch.status, body: await patch.json() as Record<string, unknown> }, "extra.deep[0].text");

  // Ordinary Unicode passes: accents, CJK, emoji, a zero-width space, right-to-left text.
  const marker = `nul-${randomUUID().slice(0, 8)}`;
  const content = `${marker} héllo 你好 👋🏽 a\u200Bb שלום`;
  const ok = await post(`${app.baseUrl}/api/messages?note=${encodeURIComponent("你好 👋")}`, {
    headers: asOwner,
    body: { channelId: f.parentChannelId, content },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await storedMessagesLike(f.parentChannelId, marker)).length, 1);
});

test("a raw webhook body is not read by the edge check", async ({ app }) => {
  const res = await fetch(`${app.baseUrl}/api/webhooks/stripe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1,v1=bogus" },
    body: `{"id":"evt_x","type":"a${"\\u0000"}b","data":"raw${NUL}bytes"}`,
  });
  const text = await res.text();
  assert.doesNotMatch(text, /content_contains_nul/, `status ${res.status}: ${text}`);
});
