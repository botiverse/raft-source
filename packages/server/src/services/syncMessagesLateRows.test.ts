/**
 * The late arm of a sync read (socket resume, GET /sync) reads its candidates
 * once (#proj-o11y:#73): every message inserted since the since-horizon at or
 * below the cursor, materialized, then the visibility and filters on those
 * rows only. These cases run that and the former inline late arm on the same
 * rows and require the same answer, row for row and in order: several
 * conversations and another server's rows interleaved, threads and task
 * conversations under visible and invisible parents, personal hides (a hidden
 * thread root that keeps its place and one that does not), an agents-only
 * system row, a deleted conversation, the plan's history cutoff, held ids, a
 * late cap the candidates overflow (reset), an old horizon with a recent cursor
 * (every later row a candidate) and cursors at every edge; through the
 * server-wide read, the one-channel read and the read without a server.
 */
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { Database } from "../db";
import type { createSeed } from "../test/integration/seed";
import { channels, messages, personalMessageHides, tasks, threadFollows } from "../db/schema";
import { findOrCreateUserDM } from "./channelService";
import {
  __setSyncLateRowsFirstForTests,
  syncMessagesWithHorizon,
  type SyncMessagesTrace,
} from "./messageService";
import { __setSyncLateCapForTests, readSyncHorizon, type SyncHorizon } from "./syncHorizon";

type Read = {
  sinceSeq: number;
  limit: number;
  sinceHorizon: SyncHorizon | null;
  includeHiddenThreadRoots: boolean;
  historyCutoff?: Date;
  heldIds?: string[];
  channelId?: string;
  noServer?: boolean;
};

async function syncWith(lateRowsFirst: boolean, serverId: string, userId: string, read: Read) {
  __setSyncLateRowsFirstForTests(lateRowsFirst);
  try {
    const trace: SyncMessagesTrace = {};
    const result = await syncMessagesWithHorizon(
      read.sinceSeq, read.channelId, read.limit, read.noServer ? undefined : serverId, read.historyCutoff, userId, serverId,
      { sinceHorizon: read.sinceHorizon, heldIds: read.heldIds, includeHiddenThreadRoots: read.includeHiddenThreadRoots, trace },
    );
    // The horizon is the snapshot's xmin at each call; the rows are what must match.
    const { horizon: _horizon, snapshotXidSpan: _span, ...rest } = result;
    return { rest, trace };
  } finally {
    __setSyncLateRowsFirstForTests(null);
  }
}

async function seedFixture(db: Database, seed: ReturnType<typeof createSeed>) {
  const viewer = await seed.human();
  const peer = await seed.human();
  const server = await seed.server({ owner: viewer, members: [peer] });
  const other = await seed.server({ owner: peer, members: [viewer] });

  const { horizon: earlyHorizon } = await readSyncHorizon();
  const pub = await seed.channel({ server, members: [viewer, peer] });
  const busy = await seed.channel({ server, members: [viewer, peer] });
  const priv = await seed.channel({ server, members: [viewer], visibility: "private" });
  const privPeerOnly = await seed.channel({ server, members: [peer], visibility: "private" });
  const dm = (await findOrCreateUserDM(server.id, viewer.id, peer.id))!;
  const gone = await seed.channel({ server, members: [viewer, peer] });
  const elsewhere = await seed.channel({ server: other, members: [viewer, peer] });

  const say = async (channelId: string, content: string, extra: Partial<typeof messages.$inferInsert> = {}) =>
    (await db.insert(messages).values({ channelId, senderType: "user", senderId: viewer.id, content, ...extra }).returning())[0]!;
  const follow = async (threadChannelId: string, parent: { parentMessageId?: string; parentTaskId?: string }, people = [viewer, peer]) => {
    if (people.length === 0) return;
    await db.insert(threadFollows).values(people.map((person) => ({
      threadChannelId, followerType: "user" as const, followerId: person.id, reason: "manual" as const, ...parent,
    })));
  };
  const thread = async (parent: { id: string }, people = [viewer, peer]) => {
    const [row] = await db.insert(channels).values({
      serverId: server.id, name: `thread-${randomUUID().slice(0, 8)}`, type: "thread", parentMessageId: parent.id,
    }).returning();
    await follow(row!.id, { parentMessageId: parent.id }, people);
    return row!;
  };

  const pubRoot = await say(pub.id, "root with replies");
  const pubLoneRoot = await say(pub.id, "root without a thread");
  const privPeerRoot = await say(privPeerOnly.id, "root in a channel the viewer cannot read");
  const replied = await thread(pubRoot);
  const hiddenParentThread = await thread(privPeerRoot);
  const unfollowed = await thread(await say(priv.id, "root nobody follows"), []);
  const [task] = await db.insert(tasks).values({
    channelId: priv.id, taskNumber: 1, title: "task", createdByType: "user", createdById: viewer.id,
  }).returning();
  const [taskConversation] = await db.insert(channels).values({
    serverId: server.id, name: `task-${randomUUID().slice(0, 8)}`, type: "task", taskId: task!.id, parentChannelId: priv.id,
  }).returning();
  await follow(taskConversation!.id, { parentTaskId: task!.id });

  const conversations = [pub, busy, priv, privPeerOnly, dm, gone, elsewhere, replied, hiddenParentThread, unfollowed, taskConversation!];
  // Old rows behind the plan's history cutoff.
  const old = new Date(Date.now() - 60 * 24 * 3600_000);
  for (const channel of conversations) await say(channel.id, `old ${channel.name}`, { createdAt: old });
  for (let round = 0; round < 3; round += 1) {
    for (const channel of conversations) await say(channel.id, `r${round} ${channel.name}`);
  }
  await say(pub.id, "agents only", { systemSubtype: "agent.server_role_hint", messageType: "system" });
  // One conversation with more rows past any cursor than a short page holds.
  for (let i = 0; i < 12; i += 1) await say(busy.id, `burst ${i}`);
  // Personal hides: a root whose thread goes on (kept as a placeholder on
  // the personal timeline) and a plain message (left out).
  await db.insert(personalMessageHides).values([
    { userId: viewer.id, messageId: pubRoot.id },
    { userId: viewer.id, messageId: pubLoneRoot.id },
  ]);

  const { horizon } = await readSyncHorizon();
  const after = [];
  for (const channel of conversations) after.push(await say(channel.id, `after ${channel.name}`));
  await db.update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, gone.id));
  const all = await db.select({ seq: messages.seq }).from(messages)
    .where(inArray(messages.channelId, conversations.map((c) => c.id)));
  const seqs = all.map((m) => Number(m.seq)).sort((a, b) => a - b);
  return {
    viewer, peer, server, other, horizon, earlyHorizon, seqs, pub,
    lateIds: after.map((m) => m.id),
    middleSeq: after[Math.floor(after.length / 2)]!.seq,
    ids: { pubRoot: pubRoot.id, pubLoneRoot: pubLoneRoot.id, replied: replied.id, hiddenParentThread: hiddenParentThread.id, unfollowed: unfollowed.id, task: taskConversation!.id, gone: gone.id, elsewhere: elsewhere.id, busy: busy.id },
  };
}

test("sync: the late arm read from its candidates returns the same rows as the inline late arm", async ({ db, seed }) => {
  const f = await seedFixture(db, seed);
  const first = f.seqs[0]!;
  const last = f.seqs[f.seqs.length - 1]!;
  const cursors = [0, first, f.seqs[Math.floor(f.seqs.length / 3)]!, f.middleSeq, last - 1, last, last + 10];
  const cutoff = new Date(Date.now() - 30 * 24 * 3600_000);
  const held = f.lateIds.slice(0, 3);
  let compared = 0;
  let sawLate = false;
  let sawReset = false;
  const compare = async (server: { id: string }, person: { id: string }, read: Read, label: string) => {
    const before = await syncWith(false, server.id, person.id, read);
    const now = await syncWith(true, server.id, person.id, read);
    assert.deepEqual(now.rest, before.rest, `${label} ${JSON.stringify({ ...read, heldIds: read.heldIds?.length })}`);
    if (read.sinceHorizon) {
      // The new read counts its candidates and the horizon's age; the old one has no candidates to count.
      assert.equal(before.trace.lateCandidates, undefined);
      assert.equal(typeof now.trace.lateCandidates, "number");
      assert.equal(typeof now.trace.horizonAgeXids, "number");
    }
    if (read.sinceSeq >= first) assert.equal(typeof now.trace.cursorAgeS, "number");
    sawLate ||= now.rest.lateCount > 0;
    sawReset ||= now.rest.horizonReset;
    compared += 1;
  };
  for (const lateCap of [null, 2]) {
    __setSyncLateCapForTests(lateCap);
    try {
      for (const person of [f.viewer, f.peer]) {
        for (const server of [f.server, f.other]) {
          for (const sinceSeq of cursors) {
            for (const sinceHorizon of [null, f.horizon, f.earlyHorizon]) {
              for (const includeHiddenThreadRoots of [true, false]) {
                // The small cap only changes the late arm's reset: one page size, no cutoff.
                for (const historyCutoff of lateCap === null ? [undefined, cutoff] : [undefined]) {
                  for (const limit of lateCap === null ? [3, 500] : [500]) {
                    await compare(server, person, { sinceSeq, limit, sinceHorizon, includeHiddenThreadRoots, historyCutoff }, `cap ${lateCap}`);
                  }
                }
              }
              if (sinceHorizon) await compare(server, person, { sinceSeq, limit: 500, sinceHorizon, includeHiddenThreadRoots: true, heldIds: held }, `cap ${lateCap} held`);
            }
          }
        }
        // One channel, on the server and without one (the second statement shape).
        for (const sinceHorizon of [f.horizon, f.earlyHorizon]) {
          await compare(f.server, person, { sinceSeq: f.middleSeq, limit: 500, sinceHorizon, includeHiddenThreadRoots: true, channelId: f.pub.id }, `cap ${lateCap} one channel`);
          await compare(f.server, person, { sinceSeq: f.middleSeq, limit: 500, sinceHorizon, includeHiddenThreadRoots: true, channelId: f.pub.id, noServer: true }, `cap ${lateCap} no server`);
        }
      }
    } finally {
      __setSyncLateCapForTests(null);
    }
  }
  assert.ok(compared > 800, `compared ${compared}`);
  assert.ok(sawLate, "some reads return late rows");
  assert.ok(sawReset, "some reads overflow the late cap");

  // The fixture exercises what it claims to (old shape, the viewer, everything).
  const full = (await syncWith(false, f.server.id, f.viewer.id, { sinceSeq: 0, limit: 500, sinceHorizon: null, includeHiddenThreadRoots: true })).rest.messages;
  const channelsSeen = new Set(full.map((m) => m.channelId));
  const idsSeen = new Set(full.map((m) => m.id));
  assert.ok(channelsSeen.has(f.ids.replied), "a followed thread under a readable parent");
  assert.ok(channelsSeen.has(f.ids.task), "a followed task conversation");
  assert.ok(!channelsSeen.has(f.ids.hiddenParentThread), "a thread under an unreadable parent");
  assert.ok(!channelsSeen.has(f.ids.unfollowed), "an unfollowed thread");
  assert.ok(!channelsSeen.has(f.ids.gone), "a deleted conversation");
  assert.ok(!channelsSeen.has(f.ids.elsewhere), "another server");
  assert.ok(idsSeen.has(f.ids.pubRoot), "a hidden root whose thread goes on keeps its place");
  assert.ok(!idsSeen.has(f.ids.pubLoneRoot), "a plain hidden message is left out");
  assert.ok(!full.some((m) => m.content === "agents only"), "agents-only rows are left out");
  // An old horizon with a recent cursor: the hidden root and rows of other
  // servers are among the candidates; the late rows still pass the filters.
  const old = (await syncWith(true, f.server.id, f.viewer.id, { sinceSeq: last, limit: 500, sinceHorizon: f.earlyHorizon, includeHiddenThreadRoots: false })).rest;
  assert.ok(old.lateCount > 0 && !old.messages.some((m) => m.channelId === f.ids.elsewhere || m.id === f.ids.pubRoot));
});
