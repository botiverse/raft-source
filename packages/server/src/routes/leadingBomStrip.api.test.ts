// A leading U+FEFF (byte order mark) is not message content: Windows agents
// piping text into `raft message send` (PowerShell adds one) sent thousands of
// messages starting with it, which mobile laid out right-to-left (#triage:#684).
// The Server stores a message without its leading BOM run, on every send path;
// a BOM anywhere else in the text is kept, and nothing else changes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq, like } from "drizzle-orm";

import { getDb } from "../db/index";
import { messages, tasks } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createMessage } from "../services/messageService";
import { createApiTest } from "../test/integration/apiTest";
import { headers, seedThreadFixture } from "./channels.api.fixtures";
import { MAX_MESSAGE_LENGTH } from "./messages";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const BOM = "\uFEFF";

async function agentKey(agentId: string) {
  const { apiKey } = await mintAgentCredential({
    agentId,
    scopes: ["send", "read", "tasks", "channels"],
    name: `bom-${randomUUID().slice(0, 6)}`,
    issuedVia: "computer",
    createdByUserId: null,
  });
  return apiKey;
}

async function post(url: string, init: { headers: Record<string, string>; body: unknown }) {
  const res = await fetch(url, { method: "POST", headers: init.headers, body: JSON.stringify(init.body) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function storedContent(channelId: string, marker: string): Promise<string[]> {
  const rows = await getDb().select({ content: messages.content, searchText: messages.searchText }).from(messages)
    .where(and(eq(messages.channelId, channelId), like(messages.content, `%${marker}%`)));
  for (const row of rows) assert.ok(!row.searchText?.startsWith(BOM), "the search text has no leading BOM either");
  return rows.map((row) => row.content);
}

test("an agent's send and task reply are stored without a leading BOM; a BOM later in the text is kept", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const key = await agentKey(f.agentAId);
  const agentApi = (path: string, body: unknown) => post(`${app.baseUrl}/internal/agent-api/${path}`, {
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body,
  });

  const one = `bom-${randomUUID().slice(0, 8)}`;
  const sent = await agentApi("send", { target: "#parent-room", content: `${BOM}${one} 好的${BOM}。` });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(await storedContent(f.parentChannelId, one), [`${one} 好的${BOM}。`]);

  const repeated = `bom-${randomUUID().slice(0, 8)}`;
  const sentV2 = await agentApi("v2/send", { target: "#parent-room", content: `${BOM}${BOM}${repeated}` });
  assert.equal(sentV2.status, 200, JSON.stringify(sentV2.body));
  assert.deepEqual(await storedContent(f.parentChannelId, repeated), [repeated]);

  // The length limit counts the message without its BOM.
  const full = `bom-${randomUUID().slice(0, 8)}`;
  const atLimit = await agentApi("send", { target: "#parent-room", content: `${BOM}${full}${"x".repeat(MAX_MESSAGE_LENGTH - full.length)}` });
  assert.equal(atLimit.status, 200, JSON.stringify(atLimit.body));
  const [stored] = await storedContent(f.parentChannelId, full);
  assert.equal(stored!.length, MAX_MESSAGE_LENGTH);

  const source = await createMessage(f.parentChannelId, "agent", f.agentAId, "source for the task");
  const created = await agentApi("tasks", { channel: "#parent-room", tasks: [{ title: "a task", source_message_id: source.id }] });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const [task] = await getDb().select().from(tasks).where(eq(tasks.channelId, f.parentChannelId));
  const replyMarker = `bom-${randomUUID().slice(0, 8)}`;
  const reply = await agentApi("tasks/reply", { channel: "#parent-room", task_number: task!.taskNumber, content: `${BOM}${replyMarker} reply` });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const [afterReply] = await getDb().select().from(tasks).where(eq(tasks.id, task!.id));
  assert.ok(afterReply!.conversationChannelId);
  assert.deepEqual(await storedContent(afterReply!.conversationChannelId!, replyMarker), [`${replyMarker} reply`]);
});

test("a person's message and thread reply are stored without a leading BOM; a BOM later in the text is kept", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  for (const channelId of [f.parentChannelId, f.threadId]) {
    const marker = `bom-${randomUUID().slice(0, 8)}`;
    const res = await post(`${app.baseUrl}/api/messages`, {
      headers: headers(f.ownerToken, f.serverId),
      body: { channelId, content: `${BOM}${marker} a${BOM}b` },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(await storedContent(channelId, marker), [`${marker} a${BOM}b`]);
  }

  // A message that is only a BOM is empty.
  const empty = await post(`${app.baseUrl}/api/messages`, {
    headers: headers(f.ownerToken, f.serverId),
    body: { channelId: f.parentChannelId, content: `${BOM}${BOM}` },
  });
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.equal(empty.body.code, "content_required");
});
