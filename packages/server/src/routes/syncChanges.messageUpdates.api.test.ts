import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import type { SyncChange, SyncChangesResponse } from "@botiverse/raft-shared";
import { featureFlags } from "../db/schema";
import { emitActionCardMessageUpdated } from "../services/actionCardsService";
import { createApiTest } from "../test/integration/apiTest";

// #triage:#853 ①: every `message:updated` producer writes the message's
// change_log row (messageRealtimeProducerRegistry.ts `changeLog`), so a
// client that was away reads the change through GET /api/sync/changes.
// Before, a reaction wrote none: a reconnecting client kept the old counts.

const test = createApiTest();

type Client = { get(path: string): Promise<Response>; request(path: string, init?: RequestInit): Promise<Response> };

async function sync(client: Client, since?: string): Promise<SyncChangesResponse> {
  const res = await client.get(`/api/sync/changes${since ? `?since=${encodeURIComponent(since)}` : ""}`);
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as SyncChangesResponse;
}

const messageChanges = (response: SyncChangesResponse) =>
  response.changes.filter((change): change is Extract<SyncChange, { entity: "message" }> => change.entity === "message");

async function changeRowCount(db: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> }, messageId: string): Promise<number> {
  const result = await db.execute(sql`SELECT 1 FROM public.change_log WHERE entity = 'message' AND entity_id = ${messageId}`);
  return result.rows.length;
}

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("a reaction made while away reaches the member's next sync pull; a no-op reaction logs nothing; a non-member gets nothing", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const outsider = await seed.human();
  const server = await seed.server({ owner, members: [outsider] });
  const channel = await seed.channel({ server, members: [owner], visibility: "private" });
  const message = await seed.message({ channel, author: owner, content: "react to me" });
  const client = http.as(owner, server);
  const outsiderClient = http.as(outsider, server);
  const start = await sync(client);
  const outsiderStart = await sync(outsiderClient);

  assert.equal((await client.request(`/api/messages/${message.id}/reactions`, json("POST", { emoji: "👍" }))).status, 200);
  assert.equal(await changeRowCount(db, message.id), 1, "the reaction writes one message change row");
  assert.equal((await client.request(`/api/messages/${message.id}/reactions`, json("POST", { emoji: "👍" }))).status, 200);
  assert.equal(await changeRowCount(db, message.id), 1, "a reaction that changes nothing writes none");

  const round = await sync(client, start.cursor);
  const [change, ...rest] = messageChanges(round);
  assert.deepEqual(rest, []);
  assert.ok(change && change.op === "upsert", JSON.stringify(round.changes));
  assert.equal(change.id, message.id);
  const row = change.row as unknown as { reactions?: Array<{ emoji: string; count: number }> };
  assert.deepEqual(row.reactions?.map((r) => [r.emoji, r.count]), [["👍", 1]], JSON.stringify(row));

  assert.equal((await client.request(`/api/messages/${message.id}/reactions`, json("DELETE", { emoji: "👍" }))).status, 200);
  assert.equal(await changeRowCount(db, message.id), 2, "the removal writes one more");
  const removed = messageChanges(await sync(client, round.cursor));
  assert.equal(removed.length, 1);
  assert.deepEqual(((removed[0] as { row?: { reactions?: unknown[] } }).row?.reactions ?? []), []);

  assert.deepEqual(messageChanges(await sync(outsiderClient, outsiderStart.cursor)), [], "a private channel's message does not reach a non-member");
});

test("an author edit writes one change row (in its transaction), and a card broadcast writes one after its commit", async ({ app, seed, db, http }) => {
  await db.insert(featureFlags).values({ key: "message_edit_delete_v0", randomizationUnit: "server", salt: "test", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const edited = await seed.message({ channel, author: owner, content: "v1" });
  const carrier = await seed.message({ channel, author: owner, content: "card carrier" });
  const client = http.as(owner, server);

  const res = await client.request(`/api/messages/${edited.id}`, json("PATCH", { content: "v2", expectedRevision: "1", requestId: crypto.randomUUID() }));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(await changeRowCount(db, edited.id), 1, "the edit's own row; its broadcast does not add another");

  await emitActionCardMessageUpdated(app.app.get("io") as never, { id: carrier.id });
  assert.equal(await changeRowCount(db, carrier.id), 1, "a card state broadcast logs the carrier");
});
