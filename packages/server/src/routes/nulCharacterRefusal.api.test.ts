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

  // Authentication comes first: a caller without a key is told that, not about the body.
  const anonymous = await post(`${app.baseUrl}/internal/agent-api/send`, {
    headers: { "Content-Type": "application/json" },
    body: { target: "#parent-room", content: `x${NUL}` },
  });
  assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));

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
  // /activity is left out of the check (NUL_CHECK_EXCLUDED_ROUTES): a 400 there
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
