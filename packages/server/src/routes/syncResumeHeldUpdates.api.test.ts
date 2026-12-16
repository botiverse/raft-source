import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";
import { sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { featureFlags } from "../db/schema";
import { logMessageChangedById } from "../services/messageChangeLog";
import { readSyncHorizon, syncHorizonFromDatabase } from "../services/syncHorizon";
import { readChangedMessageIds } from "../services/syncResumeRefresh";
import { createApiTest } from "../test/integration/apiTest";
import { accessTokenForTest } from "../test/integration/credentials";
import { createHttpClient } from "../test/integration/http";

// socket sync:resume's refresh arm (#triage:#853; socket/syncResume.ts,
// services/syncResumeRefresh.ts): a client that held messages while it was not
// listening sends their ids (refreshIds) with its round's sinceHorizon, and
// gets back in `updated` the ones that changed in place (a reaction, an edit,
// a delete), each as its own message list shows it. The page and late arms
// never return them: an update moves neither seq nor insert_xid.

const test = createApiTest();

type ResumeResponse = {
  messages: Array<{ id: string }>;
  currentSeq: number;
  hasMore: boolean;
  horizon: string;
  updated?: Array<Record<string, unknown> & { id: string }>;
  refreshUnavailable?: boolean;
};

function rawSocket(base: string, auth: Record<string, unknown>) {
  const ws = new WebSocket(`${base.replace("http:", "ws:")}/socket.io/?EIO=4&transport=websocket`);
  const packets: string[] = [];
  ws.on("message", (data) => {
    const p = data.toString();
    packets.push(p);
    if (p.startsWith("0")) ws.send(`40${JSON.stringify(auth)}`);
    if (p === "2") ws.send("3");
  });
  return { ws, packets };
}

function waitPacket(ws: WebSocket, packets: string[], predicate: () => boolean, label: string) {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { clean(); reject(new Error(`No packet: ${label}`)); }, 8000);
    function clean() { clearTimeout(timer); ws.off("message", onMessage); }
    function onMessage() { if (predicate()) { clean(); resolve(); } }
    ws.on("message", onMessage);
  });
}

/** A connected socket (rooms joined) that sends sync:resume and reads each response in turn. */
async function connect(base: string, userId: string, serverId: string) {
  const { ws, packets } = rawSocket(base, { token: await accessTokenForTest(userId), serverId, clientKind: "desktop" });
  await waitPacket(ws, packets, () => packets.some((p) => p.includes('"rooms:joined"')), "rooms:joined");
  let answered = 0;
  const isResponse = (p: string) => p.includes('"sync:resume:response"');
  return {
    async resume(payload: Record<string, unknown>): Promise<ResumeResponse> {
      const want = answered + 1;
      ws.send(`42${JSON.stringify(["sync:resume", { cause: "reconnect", ...payload }])}`);
      await waitPacket(ws, packets, () => packets.filter(isResponse).length >= want, "sync:resume:response");
      answered = want;
      return JSON.parse(packets.filter(isResponse)[want - 1]!.slice(2))[1] as ResumeResponse;
    },
    async close() {
      if (ws.readyState !== WebSocket.CLOSED) { const closed = once(ws, "close"); ws.close(); await closed; }
    },
  };
}

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function listRow(http: ReturnType<ReturnType<typeof createHttpClient>["as"]>, channelId: string, messageId: string) {
  const res = await http.request(`/api/messages/channel/${channelId}?limit=50`, {});
  assert.equal(res.status, 200, await res.clone().text());
  return ((await res.json()) as { messages: Array<{ id: string }> }).messages.find((m) => m.id === messageId);
}

async function enableEditDelete() {
  await getDb().insert(featureFlags).values({ key: "message_edit_delete_v0", randomizationUnit: "server", salt: "test", defaultEnabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
}

test("a reaction, an edit and a delete made while away come back in `updated`; an unchanged or unreadable id does not", async ({ app, seed }) => {
  await enableEditDelete();
  const owner = await seed.human();
  const outsider = await seed.human();
  const server = await seed.server({ owner, members: [outsider] });
  const channel = await seed.channel({ server, members: [owner] });
  const hidden = await seed.channel({ server, members: [outsider], visibility: "private" });
  const reacted = await seed.message({ channel, author: owner, content: "reacted" });
  const edited = await seed.message({ channel, author: owner, content: "edited" });
  const deleted = await seed.message({ channel, author: owner, content: "deleted" });
  const untouched = await seed.message({ channel, author: owner, content: "untouched" });
  const secret = await seed.message({ channel: hidden, author: outsider, content: "secret" });
  const lastSeq = Math.max(untouched.seq, secret.seq); // the client holds them all
  const { horizon: sinceHorizon } = await readSyncHorizon(); // its round's since-horizon

  // "While disconnected": no socket is open.
  const http = createHttpClient(app.baseUrl).as(owner, server);
  const outsiderHttp = createHttpClient(app.baseUrl).as(outsider, server);
  assert.equal((await http.request(`/api/messages/${reacted.id}/reactions`, json("POST", { emoji: "👍" }))).status, 200);
  assert.equal((await http.request(`/api/messages/${edited.id}`, json("PATCH", { content: "edited v2", expectedRevision: "1", requestId: crypto.randomUUID() }))).status, 200);
  assert.equal((await http.request(`/api/messages/${deleted.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await outsiderHttp.request(`/api/messages/${secret.id}/reactions`, json("POST", { emoji: "🔒" }))).status, 200);

  const socket = await connect(app.baseUrl, owner.id, server.id);
  try {
    const refreshIds = [untouched.id, deleted.id, edited.id, reacted.id, secret.id];
    const response = await socket.resume({ lastSeq, sinceHorizon, refreshIds });
    assert.deepEqual(response.messages, [], "the page and late arms still bring nothing");
    assert.equal(response.currentSeq, lastSeq);
    assert.equal(response.hasMore, false);
    assert.equal(response.refreshUnavailable, undefined);
    assert.deepEqual(response.updated?.map((m) => m.id), [deleted.id, edited.id, reacted.id], "the changed ones, in the client's order; not the unchanged one, not the one in a channel the viewer cannot read");
    for (const row of response.updated!) {
      assert.deepEqual(row, await listRow(http, channel.id, row.id), "each is the viewer's message list row");
    }
    assert.equal((response.updated!.find((m) => m.id === edited.id) as { content?: string }).content, "edited v2");

    // The next round starts at this response's horizon: nothing changed since.
    const next = await socket.resume({ lastSeq, sinceHorizon: response.horizon, refreshIds });
    assert.deepEqual(next.updated, []);

    // Without a sinceHorizon (or with an invalid list) the field is ignored: an older client's answer.
    const old = await socket.resume({ lastSeq, refreshIds });
    assert.equal("updated" in old || "refreshUnavailable" in old, false);
    const invalid = await socket.resume({ lastSeq, sinceHorizon, refreshIds: ["not-a-uuid"] });
    assert.equal("updated" in invalid || "refreshUnavailable" in invalid, false);
    const overCap = await socket.resume({ lastSeq, sinceHorizon, refreshIds: Array.from({ length: 201 }, () => crypto.randomUUID()) });
    assert.equal("updated" in overCap, false, "over the 200 cap: ignored as a whole");
  } finally {
    await socket.close();
  }
});

test("a change at or above the resume's horizon is held back to the next round (S <= xid < H)", async ({ seed }) => {
  // A change still running when a resume reads its horizon H has xid >= H
  // (every xid below H had finished). The test database runs one connection,
  // so the bound is checked on the arm's own read with H set at the row's xid.
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const message = await seed.message({ channel, author: owner, content: "slow change" });
  const { horizon: since } = await readSyncHorizon();
  await logMessageChangedById(getDb(), message.id);
  const written = await getDb().execute(sql`SELECT max(xid)::text AS xid FROM public.change_log WHERE entity = 'message' AND entity_id = ${message.id}`);
  const xid = (written.rows[0] as { xid: string }).xid;
  const at = (value: bigint) => syncHorizonFromDatabase(value.toString());

  assert.deepEqual(await readChangedMessageIds({ ids: [message.id], since, until: at(BigInt(xid)) }), { unavailable: false, ids: [] }, "H = its xid: not yet");
  assert.deepEqual(await readChangedMessageIds({ ids: [message.id], since: at(BigInt(xid)), until: at(BigInt(xid) + 1n) }), { unavailable: false, ids: [message.id] }, "the next round, from that H, has it");
  assert.deepEqual(await readChangedMessageIds({ ids: [message.id], since: at(BigInt(xid) + 1n), until: at(BigInt(xid) + 2n) }), { unavailable: false, ids: [] }, "and the round after does not repeat it");
});

test("a sinceHorizon above the resume's own horizon (a restored or failed-over database) answers refreshUnavailable", async ({ app, seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const message = await seed.message({ channel, author: owner, content: "held across a failover" });
  const { horizon } = await readSyncHorizon();
  const ahead = syncHorizonFromDatabase((BigInt(horizon) + 1_000_000n).toString());
  assert.deepEqual(await readChangedMessageIds({ ids: [message.id], since: ahead, until: horizon }), { unavailable: true, ids: [] });
  assert.deepEqual(await readChangedMessageIds({ ids: [message.id], since: horizon, until: horizon }), { unavailable: false, ids: [] }, "an equal horizon is an empty range, not an unknown one");

  const socket = await connect(app.baseUrl, owner.id, server.id);
  try {
    const response = await socket.resume({ lastSeq: message.seq, sinceHorizon: ahead, refreshIds: [message.id] });
    assert.equal(response.refreshUnavailable, true);
    assert.equal("updated" in response, false);
  } finally {
    await socket.close();
  }
});

test("a sinceHorizon older than the change log's retention answers refreshUnavailable, never an empty `updated`", async ({ app, seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const message = await seed.message({ channel, author: owner, content: "held for a long time" });
  // Seeding wrote change rows, so the log's oldest retained xid is well above 3:
  // rows between 3 and it may have been dropped by retention.
  const floor = await getDb().execute(sql`SELECT min(xid)::text AS min_xid FROM public.change_log`);
  assert.ok(BigInt((floor.rows[0] as { min_xid: string }).min_xid) > 3n);

  const socket = await connect(app.baseUrl, owner.id, server.id);
  try {
    const response = await socket.resume({ lastSeq: message.seq, sinceHorizon: "3", refreshIds: [message.id] });
    assert.equal(response.refreshUnavailable, true);
    assert.equal("updated" in response, false);
  } finally {
    await socket.close();
  }
});

test("each viewer's refreshed row is their own list row: a reaction's reacted-by-me is the reactor's, not every viewer's", async ({ app, seed }) => {
  const reactor = await seed.human();
  const other = await seed.human();
  const server = await seed.server({ owner: reactor, members: [other] });
  const channel = await seed.channel({ server, members: [reactor, other] });
  const message = await seed.message({ channel, author: other, content: "react to me" });
  const { horizon: sinceHorizon } = await readSyncHorizon();
  const reactorHttp = createHttpClient(app.baseUrl).as(reactor, server);
  const otherHttp = createHttpClient(app.baseUrl).as(other, server);
  assert.equal((await reactorHttp.request(`/api/messages/${message.id}/reactions`, json("POST", { emoji: "🎉" }))).status, 200);

  type Row = Record<string, unknown> & { id: string; reactions?: Array<{ emoji: string; reactorIds: string[] }> };
  const refreshed = async (userId: string): Promise<Row> => {
    const socket = await connect(app.baseUrl, userId, server.id);
    try {
      const response = await socket.resume({ lastSeq: message.seq, sinceHorizon, refreshIds: [message.id] });
      assert.equal(response.updated?.length, 1);
      return response.updated![0] as Row;
    } finally {
      await socket.close();
    }
  };
  const reactorRow = await refreshed(reactor.id);
  const otherRow = await refreshed(other.id);
  assert.deepEqual(reactorRow, await listRow(reactorHttp, channel.id, message.id), "the reactor's own list row");
  assert.deepEqual(otherRow, await listRow(otherHttp, channel.id, message.id), "the other viewer's own list row");
  // Reacted-by-me is read from reactorIds against the viewer: the reactor's, and only theirs.
  const reactedByMe = (row: Row, userId: string) => row.reactions?.some((r) => r.emoji === "🎉" && r.reactorIds.includes(userId)) ?? false;
  assert.equal(reactedByMe(reactorRow, reactor.id), true);
  assert.equal(reactedByMe(otherRow, other.id), false);
});
