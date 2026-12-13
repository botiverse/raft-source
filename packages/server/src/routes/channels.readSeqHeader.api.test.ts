// X-Raft-Read-Seq (badge single source of truth contract §4,
// #proj-notification:#9): the person's own read writes answer their read
// revision on the server after the write, the max last_applied_authority_seq
// over their cursor rows there, which the badge snapshot's readSeq reaches
// once RisingWave has the write. Done sets none in step 1; the strictly
// decoded activity-v1 bodies are unchanged.
import assert from "node:assert/strict";
import { and, eq, sql } from "drizzle-orm";
import { READ_SEQ_HEADER } from "@botiverse/raft-shared";
import { channels, userChannelReadCursors } from "../db/schema";
import { webCorsOptions } from "../app";
import { createApiTest } from "../test/integration/apiTest";

const test = createApiTest();

type Client = { request(path: string, init: RequestInit): Promise<Response> };

async function post(client: Client, path: string, body: unknown = {}) {
  const res = await client.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(res.status, 200, await res.clone().text());
  return { header: res.headers.get(READ_SEQ_HEADER), body: await res.json() as Record<string, unknown> };
}

test("read, read-all, conversation read-all and Activity read-all answer the server's new readSeq; Done answers none", async ({ seed, db, http }) => {
  const owner = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner, members: [peer] });
  const general = await seed.channel({ server, members: [owner, peer], name: "general" });
  const random = await seed.channel({ server, members: [owner, peer], name: "random" });
  const first = await seed.message({ channel: general, author: peer, content: "one" });
  await seed.message({ channel: random, author: peer, content: "two" });
  const client = http.as(owner, server);

  // The snapshot's readSeq for the server: max over the person's cursor rows there.
  const serverMax = async () => {
    const [row] = await db.select({ max: sql<string | null>`max(${userChannelReadCursors.lastAppliedAuthoritySeq})` })
      .from(userChannelReadCursors)
      .innerJoin(channels, eq(channels.id, userChannelReadCursors.channelId))
      .where(and(eq(userChannelReadCursors.userId, owner.id), eq(channels.serverId, server.id)));
    return Number(row?.max ?? 0);
  };

  const read = await post(client, `/api/channels/${general.id}/read`, { seq: first.seq });
  assert.ok(read.header, "a row read answers a readSeq");
  assert.equal(Number(read.header), await serverMax());
  assert.deepEqual(Object.keys(read.body).sort(), ["maxReadSeq", "ok", "readStateVersion"], "body unchanged");

  const readAll = await post(client, `/api/channels/${random.id}/read-all`);
  assert.ok(Number(readAll.header) > Number(read.header), "each read write moves it forward");
  assert.equal(Number(readAll.header), await serverMax());
  assert.deepEqual(Object.keys(readAll.body).sort(), ["ok", "readStateVersion", "seq"], "activity-v1 body unchanged");

  await seed.message({ channel: general, author: peer, content: "three" });
  const conversation = await post(client, `/api/channels/${general.id}/conversation-read-all`);
  assert.ok(Number(conversation.header) > Number(readAll.header));
  assert.equal(Number(conversation.header), await serverMax());

  await seed.message({ channel: random, author: peer, content: "four" });
  const inbox = await post(client, "/api/channels/inbox/read-all");
  assert.ok(Number(inbox.header) > Number(conversation.header));
  assert.equal(Number(inbox.header), await serverMax());
  assert.deepEqual(Object.keys(inbox.body).sort(), ["markedCount", "ok", "scopes"], "activity-v1 body unchanged");

  // Nothing left to read: the answer is the revision the rows already hold, never above it.
  const again = await post(client, "/api/channels/inbox/read-all");
  assert.ok(again.header === null || Number(again.header) <= await serverMax());

  await seed.message({ channel: random, author: peer, content: "five" });
  const done = await client.request("/api/channels/inbox/done", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channelId: random.id }) });
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal(done.headers.get(READ_SEQ_HEADER), null, "Done answers no readSeq in step 1");
});

// Only the phone's native client reads it; listing it here without the
// CloudFront edge policy fails the deploy CORS parity check (#17394).
test("X-Raft-Read-Seq stays out of the Server's CORS exposed headers", async () => {
  const exposed = (webCorsOptions().exposedHeaders ?? []) as string[];
  assert.ok(!exposed.map((h) => h.toLowerCase()).includes(READ_SEQ_HEADER.toLowerCase()));
});
