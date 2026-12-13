import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import WebSocket from "ws";
import { vi } from "vitest";
import { createApiTest } from "../test/integration/apiTest";
import { accessTokenForTest } from "../test/integration/credentials";
import type { Database } from "../db/index";
import { __clearServerChannelCountCacheForTests } from "../services/syncResumeCatchUp";
import * as tracing from "../tracing/semanticTrace";

// The bounded catch-up for socket sync:resume (#proj-o11y:#61,
// services/syncResumeCatchUp.ts): a resume that sends catchUp "refresh" or a
// valid sinceHorizon, is more than SYNC_RESUME_BOUNDED_GAP seqs behind, on a
// server with at least SYNC_RESUME_BOUNDED_MIN_CHANNELS live channels, gets no
// page rows, hasMore and horizonReset, and a cursor at the largest seq its
// statement's snapshot saw. Both
// thresholds are read from the environment at every resume, so these tests
// set them around a handful of rows.

const test = createApiTest();

type Db = Database;

const GAP_ENV = "SYNC_RESUME_BOUNDED_GAP";
const CHANNELS_ENV = "SYNC_RESUME_BOUNDED_MIN_CHANNELS";

async function reserveSeq(db: Db): Promise<number> {
  const result = await db.execute(sql`SELECT nextval(pg_get_serial_sequence('messages', 'seq')) AS seq`);
  return Number((result.rows[0] as { seq: unknown }).seq);
}

async function seqLastValue(db: Db): Promise<number> {
  const result = await db.execute(sql`SELECT pg_sequence_last_value(pg_get_serial_sequence('messages', 'seq')::regclass)::text AS seq`);
  return Number((result.rows[0] as { seq: string }).seq);
}

async function visibleMaxSeq(db: Db): Promise<number> {
  const result = await db.execute(sql`SELECT max(seq)::text AS seq FROM messages`);
  return Number((result.rows[0] as { seq: string }).seq);
}

async function liveChannelCount(db: Db, serverId: string): Promise<number> {
  const result = await db.execute(sql`SELECT count(*)::int AS n FROM channels WHERE server_id = ${serverId}::uuid AND deleted_at IS NULL`);
  return Number((result.rows[0] as { n: unknown }).n);
}

/** A message whose seq was allocated earlier (a long transaction's INSERT); the trigger sets its insert_xid. */
async function insertLate(db: Db, input: { seq: number; channelId: string; senderId: string; content: string }) {
  const result = await db.execute(sql`
    INSERT INTO messages (id, seq, channel_id, sender_type, sender_id, content, insert_xid)
    VALUES (${randomUUID()}, ${input.seq}, ${input.channelId}, 'user', ${input.senderId}, ${input.content}, '1'::xid8)
    RETURNING id, seq
  `);
  const row = result.rows[0] as { id: string; seq: unknown };
  return { id: row.id, seq: Number(row.seq) };
}

function waitPacket(ws: WebSocket, packets: string[], predicate: (p: string) => boolean, label: string) {
  if (packets.some(predicate)) return Promise.resolve(packets.find(predicate)!);
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => { clean(); reject(new Error(`No packet: ${label}`)); }, 8000);
    function clean() { clearTimeout(timer); ws.off("message", onMessage); ws.off("close", onClose); }
    function onMessage(data: WebSocket.RawData) { const p = data.toString(); if (predicate(p)) { clean(); resolve(p); } }
    function onClose() { clean(); reject(new Error(`Socket closed before: ${label}`)); }
    ws.on("message", onMessage);
    ws.on("close", onClose);
  });
}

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

async function closeSocket(ws: WebSocket) {
  if (ws.readyState === WebSocket.CLOSED) return;
  const closed = once(ws, "close");
  ws.close();
  await closed;
}

type ResumeResponse = {
  messages: Array<{ id: string; seq: number }>;
  currentSeq: number;
  hasMore: boolean;
  horizon: string;
  horizonReset: boolean;
};

function resumer(ws: WebSocket, packets: string[]) {
  let resumes = 0;
  return async (payload: Record<string, unknown>) => {
    const before = packets.filter((p) => p.includes('"sync:resume:response"')).length;
    ws.send(`42${JSON.stringify(["sync:resume", payload])}`);
    resumes += 1;
    await waitPacket(ws, packets, () => packets.filter((p) => p.includes('"sync:resume:response"')).length > before, `resume ${resumes}`);
    return JSON.parse(packets.filter((p) => p.includes('"sync:resume:response"'))[before]!.slice(2))[1] as ResumeResponse;
  };
}

function setThresholds(gap: number, minChannels: number) {
  process.env[GAP_ENV] = String(gap);
  process.env[CHANNELS_ENV] = String(minChannels);
}

function restoreThresholds(saved: { gap: string | undefined; channels: string | undefined }) {
  if (saved.gap === undefined) delete process.env[GAP_ENV];
  else process.env[GAP_ENV] = saved.gap;
  if (saved.channels === undefined) delete process.env[CHANNELS_ENV];
  else process.env[CHANNELS_ENV] = saved.channels;
  __clearServerChannelCountCacheForTests();
}

test("each threshold gates the bounded catch-up: at or below the gap, below the channel count, or without the capability the page comes as today", async ({ app, seed, db, onTestFinished }) => {
  const saved = { gap: process.env[GAP_ENV], channels: process.env[CHANNELS_ENV] };
  onTestFinished(() => restoreThresholds(saved));
  __clearServerChannelCountCacheForTests();
  const trace = vi.spyOn(tracing, "recordTraceEvent");
  onTestFinished(() => trace.mockRestore());
  const resumeTraces = () => trace.mock.calls.filter(([name]) => name === "server.socket.sync_resume").map(([, attrs]) => attrs as Record<string, unknown>);

  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  await seed.channel({ server, members: [owner] });
  const m0 = await seed.message({ channel, author: owner, content: "m0" });
  const b = await seed.message({ channel, author: owner, content: "b" });
  const c = await seed.message({ channel, author: owner, content: "c" });
  const channels = await liveChannelCount(db, server.id);
  const gap = (await seqLastValue(db)) - m0.seq;
  assert.ok(gap >= 2, `gap ${gap}`);

  const { ws, packets } = rawSocket(app.baseUrl, { token: await accessTokenForTest(owner.id), serverId: server.id, clientKind: "desktop" });
  const resume = resumer(ws, packets);
  const today = (response: ResumeResponse, label: string) => {
    assert.deepEqual(response.messages.map((m) => m.id), [b.id, c.id], label);
    assert.equal(response.currentSeq, c.seq, label);
    assert.equal(response.hasMore, false, label);
    assert.equal(response.horizonReset, false, label);
    assert.equal(resumeTraces().at(-1)?.bounded, false, label);
  };
  const boundedAnswer = (response: ResumeResponse, label: string) => {
    assert.deepEqual(response.messages, [], `${label}: no page rows`);
    assert.equal(response.hasMore, true, label);
    assert.equal(response.horizonReset, true, label);
    assert.equal(response.currentSeq, c.seq, label);
    assert.match(response.horizon, /^[0-9]+$/, label);
    assert.equal(resumeTraces().at(-1)?.bounded, true, label);
  };
  try {
    await waitPacket(ws, packets, (p) => p.includes('"rooms:joined"'), "rooms:joined");

    // The gap exactly at the threshold: not bounded (the gap must exceed it).
    setThresholds(gap, channels);
    const atGap = await resume({ lastSeq: m0.seq, catchUp: "refresh" });
    today(atGap, "gap at the threshold");
    assert.equal(resumeTraces().at(-1)?.bounded_admit, "catch_up");
    assert.equal("server_channels" in resumeTraces().at(-1)!, false, "the gate stopped before counting channels");
    assert.equal(resumeTraces().at(-1)?.max_seq_at_start, gap + m0.seq);
    assert.equal(resumeTraces().at(-1)?.client_kind, "desktop");

    // One channel short of the threshold: not bounded.
    setThresholds(gap - 1, channels + 1);
    today(await resume({ lastSeq: m0.seq, catchUp: "refresh" }), "channels below the threshold");
    assert.equal(resumeTraces().at(-1)?.server_channels, channels);

    // Both thresholds met, but no capability (an old client: no catchUp, no valid sinceHorizon): today.
    setThresholds(gap - 1, channels);
    today(await resume({ lastSeq: m0.seq }), "neither catchUp nor sinceHorizon");
    assert.equal("bounded_admit" in resumeTraces().at(-1)!, false);
    today(await resume({ lastSeq: m0.seq, catchUp: "page" }), "an unknown catchUp value");
    today(await resume({ lastSeq: m0.seq, catchUp: true }), "a non-string catchUp");
    today(await resume({ lastSeq: m0.seq, sinceHorizon: "not-a-horizon" }), "an invalid sinceHorizon");
    assert.equal("bounded_admit" in resumeTraces().at(-1)!, false);

    // A valid sinceHorizon alone admits (every client that sends one refetches on horizonReset).
    boundedAnswer(await resume({ lastSeq: m0.seq, sinceHorizon: atGap.horizon }), "sinceHorizon only");
    assert.equal(resumeTraces().at(-1)?.bounded_admit, "since_horizon");
    // Both: catch_up is the one named.
    boundedAnswer(await resume({ lastSeq: m0.seq, sinceHorizon: atGap.horizon, catchUp: "refresh" }), "both");
    assert.equal(resumeTraces().at(-1)?.bounded_admit, "catch_up");

    // catchUp alone: bounded.
    boundedAnswer(await resume({ lastSeq: m0.seq, catchUp: "refresh" }), "catchUp only");
    const attrs = resumeTraces().at(-1)!;
    assert.equal(attrs.outcome, "ok");
    assert.equal(attrs.bounded, true);
    assert.equal(attrs.bounded_admit, "catch_up");
    assert.equal(attrs.horizon_reset, true);
    assert.equal(attrs.has_more, true);
    assert.equal(attrs.messages_count, 0);
    assert.equal(attrs.server_channels, channels);
    assert.equal(attrs.seq_gap, gap);
    assert.equal(attrs.snapshot_max_seq, c.seq);
  } finally {
    await closeSocket(ws);
  }
});

test("bounded: the cursor stops at the largest seq the snapshot sees, never at a seq handed out but not committed", async ({ app, seed, db, onTestFinished }) => {
  const saved = { gap: process.env[GAP_ENV], channels: process.env[CHANNELS_ENV] };
  onTestFinished(() => restoreThresholds(saved));
  __clearServerChannelCountCacheForTests();
  setThresholds(1, 0);

  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const m0 = await seed.message({ channel, author: owner, content: "m0" });
  const b = await seed.message({ channel, author: owner, content: "b" });
  const c = await seed.message({ channel, author: owner, content: "c" });
  // A long transaction took the newest seq and has not written its row yet.
  const pendingSeq = await reserveSeq(db);
  assert.ok(pendingSeq > c.seq);

  const { ws, packets } = rawSocket(app.baseUrl, { token: await accessTokenForTest(owner.id), serverId: server.id });
  const resume = resumer(ws, packets);
  try {
    await waitPacket(ws, packets, (p) => p.includes('"rooms:joined"'), "rooms:joined");

    const bounded = await resume({ lastSeq: m0.seq, catchUp: "refresh" });
    assert.deepEqual(bounded.messages, [], "no page rows (b and c are left to the client's re-read)");
    assert.equal(bounded.hasMore, true);
    assert.equal(bounded.horizonReset, true);
    const snapshotMax = await visibleMaxSeq(db);
    assert.ok(bounded.currentSeq >= m0.seq, "never below lastSeq");
    assert.ok(bounded.currentSeq <= snapshotMax, `cursor ${bounded.currentSeq} within the visible max ${snapshotMax}`);
    assert.ok(bounded.currentSeq < pendingSeq, "never past a seq whose row is not visible");
    assert.equal(bounded.currentSeq, c.seq);
    assert.ok(b.seq <= bounded.currentSeq);

    // The pending row commits; the next resume from the cursor (now close) reads it as a page row.
    const pending = await insertLate(db, { seq: pendingSeq, channelId: channel.id, senderId: owner.id, content: "pending" });
    const next = await resume({ lastSeq: bounded.currentSeq, sinceHorizon: bounded.horizon, catchUp: "refresh" });
    assert.deepEqual(next.messages.map((m) => m.id), [pending.id]);
    assert.equal(next.hasMore, false);
    assert.equal(next.horizonReset, false);
    assert.equal(next.currentSeq, pendingSeq);

    // A cursor already ahead of the visible max (it cannot move back): currentSeq stays lastSeq.
    setThresholds(0, 0);
    const ahead = await resume({ lastSeq: pendingSeq + 1_000, catchUp: "refresh" });
    // The gap is negative, never above a threshold of 0: not bounded, the page is empty.
    assert.equal(ahead.hasMore, false);
    assert.equal(ahead.currentSeq, pendingSeq + 1_000);
  } finally {
    await closeSocket(ws);
  }
});

test("bounded with sinceHorizon: the late arm still returns its late row (held ids still left out) with horizonReset; no page row comes", async ({ app, seed, db, onTestFinished }) => {
  const saved = { gap: process.env[GAP_ENV], channels: process.env[CHANNELS_ENV] };
  onTestFinished(() => restoreThresholds(saved));
  __clearServerChannelCountCacheForTests();

  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const m0 = await seed.message({ channel, author: owner, content: "m0" });
  const lateSeq = await reserveSeq(db);
  const heldSeq = await reserveSeq(db);
  const b = await seed.message({ channel, author: owner, content: "b" });

  const { ws, packets } = rawSocket(app.baseUrl, { token: await accessTokenForTest(owner.id), serverId: server.id });
  const resume = resumer(ws, packets);
  try {
    await waitPacket(ws, packets, (p) => p.includes('"rooms:joined"'), "rooms:joined");
    // A first round, not bounded (default thresholds): its horizon starts the next.
    const first = await resume({ lastSeq: m0.seq, catchUp: "refresh" });
    assert.equal(first.horizonReset, false);
    assert.deepEqual(first.messages.map((m) => m.id), [b.id]);
    assert.equal(first.hasMore, false);

    // Two rows commit late, below the cursor (b.seq); newer rows land above it.
    const late = await insertLate(db, { seq: lateSeq, channelId: channel.id, senderId: owner.id, content: "late" });
    const held = await insertLate(db, { seq: heldSeq, channelId: channel.id, senderId: owner.id, content: "held (late)" });
    const c = await seed.message({ channel, author: owner, content: "c" });
    const d = await seed.message({ channel, author: owner, content: "d" });

    setThresholds(1, 0);
    const bounded = await resume({ lastSeq: b.seq, sinceHorizon: first.horizon, heldIds: [held.id], catchUp: "refresh" });
    assert.deepEqual(bounded.messages.map((m) => m.id), [late.id], "the late row only: not the held one, not c or d");
    assert.equal(bounded.hasMore, true);
    assert.equal(bounded.horizonReset, true, "the bounded answer resets, its late rows still come");
    assert.equal(bounded.currentSeq, d.seq, "the visible max, not a late row's seq");
    assert.ok(c.seq <= bounded.currentSeq);
    assert.ok(BigInt(bounded.horizon) >= BigInt(first.horizon));
  } finally {
    await closeSocket(ws);
  }
});
