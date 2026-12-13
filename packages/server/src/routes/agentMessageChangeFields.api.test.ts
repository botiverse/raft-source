// #proj-chat:#56: what an agent reads of a message after its author edited or
// deleted it. Every envelope carries the edit and delete times (the header's
// `edited=` / `deleted=`), a deleted message reads as the stored placeholder
// sentence on every path, its text is nowhere in an answer, and a deleted
// message is not delivered late.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { featureFlags } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createMessage, deliverMessageToAgent } from "../services/messageService";
import { headers, seedThreadFixture } from "./channels.api.fixtures";

const test = createApiTest();

const SECRET = "zebrafinch-original";
const REVISED = "quokka-revised";
const PLACEHOLDER = "This message was deleted by its author.";

async function enableMutations() {
  await getDb().insert(featureFlags).values({ key: "message_edit_delete_v0", randomizationUnit: "server", salt: "test", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
}

async function agentKey(agentId: string) {
  const { apiKey } = await mintAgentCredential({ agentId, scopes: ["send", "read", "tasks", "channels"], name: `edit-delete-${randomUUID().slice(0, 6)}`, issuedVia: "computer", createdByUserId: null });
  return apiKey;
}

type Row = Record<string, unknown>;

test("an agent's reads carry the edit time, then the delete time and the placeholder; the deleted text is in no answer", async ({ app }) => {
  await enableMutations();
  const f = await seedThreadFixture(app.baseUrl);
  const key = await agentKey(f.agentAId);
  const untouched = await createMessage(f.parentChannelId, "user", f.ownerId, "an untouched message");
  const row = await createMessage(f.parentChannelId, "user", f.ownerId, `${SECRET} first text`);
  const reply = await createMessage(f.threadId, "user", f.ownerId, `${SECRET} thread reply`);

  const agentGet = async (path: string) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api${path}`, { headers: { Authorization: `Bearer ${key}` } });
    const text = await res.text();
    assert.equal(res.status, 200, `${path}: ${text}`);
    return { text, body: JSON.parse(text) as Record<string, unknown> };
  };
  const history = async (target: string) => {
    const read = await agentGet(`/history?channel=${encodeURIComponent(target)}&limit=50&consume=false`);
    return { text: read.text, rows: read.body.messages as Row[] };
  };
  const resolve = async (id: string) => {
    const read = await agentGet(`/messages/${id}/resolve`);
    return { text: read.text, message: read.body.message as Row };
  };
  const search = (q: string) => agentGet(`/search?q=${encodeURIComponent(q)}`);
  const human = (method: string, id: string, body?: object) => fetch(`${app.baseUrl}/api/messages/${id}`, { method, headers: headers(f.ownerToken, f.serverId), body: body && JSON.stringify(body) });
  const iso = (value: unknown) => typeof value === "string" && !Number.isNaN(Date.parse(value));

  // Not edited, not deleted: no time on either envelope.
  const before = await history("#parent-room");
  for (const message of before.rows) {
    assert.ok(message.editedAt == null && message.deletedAt == null, JSON.stringify(message));
    assert.ok(!("edited_at" in message) && !("deleted_at" in message));
  }
  const plain = (await resolve(row.id)).message;
  assert.ok(!("edited_at" in plain) && !("deleted_at" in plain), JSON.stringify(plain));

  // Edited by its author: the new text, with the edit time (camelCase on a read's rows, snake_case on a resolve).
  const edit = await human("PATCH", row.id, { requestId: randomUUID(), expectedRevision: "1", content: `${REVISED} second text` });
  assert.equal(edit.status, 200, await edit.clone().text());
  const { editedAt } = await edit.json() as { editedAt: string };
  const afterEdit = await history("#parent-room");
  const editedRow = afterEdit.rows.find((message) => message.id === row.id)!;
  assert.equal(editedRow.content, `${REVISED} second text`);
  assert.equal(editedRow.editedAt, editedAt);
  assert.ok(editedRow.deletedAt == null);
  const untouchedRow = afterEdit.rows.find((message) => message.id === untouched.id)!;
  assert.ok(untouchedRow.editedAt == null && untouchedRow.deletedAt == null);
  const editedResolve = (await resolve(row.id)).message;
  assert.equal(editedResolve.edited_at, editedAt);
  assert.ok(!("deleted_at" in editedResolve));
  assert.ok(!afterEdit.text.includes("first text"), "the earlier text is not in the read");

  // A late delivery of an edited message says so; the row it reads is not enriched.
  const delivered: Row[] = [];
  const orchestrator = { deliverMessage: async (_agentId: string, payload: Row) => { delivered.push(payload); return { status: "queued" as const, reason: "test" }; } };
  await deliverMessageToAgent(orchestrator as never, row.id, f.agentAId);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.edited_at, editedAt);
  assert.ok(!("deleted_at" in delivered[0]!));
  assert.equal(delivered[0]!.content, `${REVISED} second text`);

  // Deleted by its author (the edited one, and a thread reply).
  for (const id of [row.id, reply.id]) {
    const remove = await human("DELETE", id);
    assert.equal(remove.status, 200, await remove.clone().text());
  }
  const afterDelete = await history("#parent-room");
  const deletedRow = afterDelete.rows.find((message) => message.id === row.id)!;
  assert.equal(deletedRow.content, PLACEHOLDER);
  assert.ok(iso(deletedRow.deletedAt), JSON.stringify(deletedRow));
  const thread = await history(`#parent-room:${f.parentMessageId.slice(0, 8)}`);
  const deletedReply = thread.rows.find((message) => message.id === reply.id)!;
  assert.equal(deletedReply.content, PLACEHOLDER);
  assert.ok(iso(deletedReply.deletedAt));
  const deletedResolve = await resolve(row.id);
  assert.equal(deletedResolve.message.content, PLACEHOLDER);
  assert.equal(deletedResolve.message.deleted_at, deletedRow.deletedAt);
  const found = [await search(SECRET), await search(REVISED), await search("deleted by its author")];

  // No version of either text in any answer: content, previews, snippets, attachments, the thread's rows.
  for (const text of [afterDelete.text, thread.text, deletedResolve.text, ...found.map((answer) => answer.text)]) {
    assert.ok(!text.includes(SECRET), text);
    assert.ok(!text.includes(REVISED), text);
  }

  // Deleted before it reached the agent: not delivered.
  const late = await deliverMessageToAgent(orchestrator as never, row.id, f.agentAId);
  assert.deepEqual(late, { status: "dropped", reason: "message_unavailable" });
  assert.equal(delivered.length, 1);
});
