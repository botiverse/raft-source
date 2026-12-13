// A Done on a thread with no replies writes the PARENT message's seq into the
// thread's own read cursor (resolveThreadSuppressionTarget =
// COALESCE(max(reply.seq), parent.seq)). That is safe only because
// messages.seq is one server-wide counter, so the first reply always lands
// above it (#triage:#695). This pins it: the first reply after such a Done must
// read as unread, relight Activity and record an inbox fact. If seq allocation
// ever becomes per channel, this fails first.
//
// Seqs are assigned by the database (bigserial), never written here.
import { tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  inboxNotificationFacts,
  inboxSuppressionStates,
  userChannelReadCursors,
} from "../db/schema";
import { addMember } from "../services/serverService";
import { createChannel, getOrCreateThread, addHuman } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { createServer, headers, seedUser, threadDoneBody } from "./channels.api.fixtures";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type Observed = {
  cursorLastReadSeq: number | null;
  replySeq: number;
  suppressionDoneThrough: string | null;
  unreadMapCount: number | undefined;
  inboxRow: { unreadCount?: number; latestActivityMessageId?: string } | undefined;
  inboxUnreadRow: boolean;
  followedRow: { unreadCount?: number } | undefined;
  factsForReply: number;
};

async function observe(baseUrl: string, token: string, serverId: string, userId: string, threadId: string, reply: { id: string; seq: number }): Promise<Observed> {
  const db = getDb();
  const [cursor] = await db.select().from(userChannelReadCursors).where(and(
    eq(userChannelReadCursors.userId, userId),
    eq(userChannelReadCursors.channelId, threadId),
  ));
  const [suppression] = await db.select().from(inboxSuppressionStates).where(and(
    eq(inboxSuppressionStates.receiverId, userId),
    eq(inboxSuppressionStates.targetChannelId, threadId),
  ));
  const unreadRes = await fetch(`${baseUrl}/api/channels/unread`, { headers: headers(token, serverId) });
  assert.equal(unreadRes.status, 200);
  const unreadMap = await unreadRes.json() as Record<string, number>;
  const inboxRes = await fetch(`${baseUrl}/api/channels/inbox?filter=all`, { headers: headers(token, serverId) });
  assert.equal(inboxRes.status, 200);
  const inbox = await inboxRes.json() as { items: Array<{ kind: string; threadChannelId?: string; channelId?: string; unreadCount?: number; latestActivityMessageId?: string }> };
  const inboxUnreadRes = await fetch(`${baseUrl}/api/channels/inbox?filter=unread`, { headers: headers(token, serverId) });
  assert.equal(inboxUnreadRes.status, 200);
  const inboxUnread = await inboxUnreadRes.json() as { items: Array<{ kind: string; threadChannelId?: string; channelId?: string }> };
  const followedRes = await fetch(`${baseUrl}/api/channels/threads/followed`, { headers: headers(token, serverId) });
  assert.equal(followedRes.status, 200);
  const followed = await followedRes.json() as { threads: Array<{ threadChannelId: string; unreadCount?: number }> };
  const facts = await db.select().from(inboxNotificationFacts).where(and(
    eq(inboxNotificationFacts.receiverId, userId),
    eq(inboxNotificationFacts.messageId, reply.id),
  ));
  const isRow = (item: { threadChannelId?: string; channelId?: string }) => item.threadChannelId === threadId || item.channelId === threadId;
  return {
    cursorLastReadSeq: cursor?.lastReadSeq ?? null,
    replySeq: reply.seq,
    suppressionDoneThrough: suppression?.doneThroughSeq == null ? null : String(suppression.doneThroughSeq),
    unreadMapCount: unreadMap[threadId],
    inboxRow: inbox.items.find(isRow),
    inboxUnreadRow: inboxUnread.items.some(isRow),
    followedRow: followed.threads.find((t) => t.threadChannelId === threadId),
    factsForReply: facts.length,
  };
}

async function postReply(baseUrl: string, token: string, serverId: string, channelId: string, content: string) {
  const res = await fetch(`${baseUrl}/api/messages`, {
    method: "POST",
    headers: headers(token, serverId),
    body: JSON.stringify({ channelId, content }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as { id: string; seq: number };
}

async function markDone(baseUrl: string, token: string, serverId: string, threadChannelId: string) {
  const body = await threadDoneBody(threadChannelId);
  const res = await fetch(`${baseUrl}/api/channels/threads/done`, {
    method: "POST",
    headers: headers(token, serverId),
    body: JSON.stringify(body),
  });
  return { status: res.status, frontier: body.throughActivitySeq };
}

async function seed(slug: string) {
  const author = await seedUser(`${slug}-author@slock.test`, `${slug}-author`);
  const person = await seedUser(`${slug}-person@slock.test`, `${slug}-person`);
  const server = await createServer(`${slug} server`, `${slug}-server`, author.id);
  await addMember(server.id, person.id);
  const channel = await createChannel(server.id, `${slug}-room`);
  await addHuman(channel.id, author.id);
  await addHuman(channel.id, person.id);
  // Several earlier parent-channel messages so the parent's seq is well above 1.
  for (let i = 0; i < 9; i++) await createMessage(channel.id, "user", author.id, `filler ${i}`);
  const parent = await createMessage(channel.id, "user", author.id, "thread parent");
  const thread = await getOrCreateThread(parent.id, author.id, "user");
  const authorToken = await tokenForHuman(author.email);
  const personToken = await tokenForHuman(person.email);
  return { author, person, server, channel, parent, thread, authorToken, personToken };
}

async function follow(baseUrl: string, token: string, serverId: string, parentMessageId: string) {
  const res = await fetch(`${baseUrl}/api/channels/threads/follow`, {
    method: "POST",
    headers: headers(token, serverId),
    body: JSON.stringify({ parentMessageId }),
  });
  assert.equal(res.status, 200);
}

test("a Done on a thread with no replies leaves its first reply unread", async ({ app }) => {
  const s = await seed("zr-a");
  await follow(app.baseUrl, s.personToken, s.server.id, s.parent.id);
  const done = await markDone(app.baseUrl, s.personToken, s.server.id, s.thread.id);
  assert.equal(done.status, 200);
  assert.equal(done.frontier, String(s.parent.seq), "zero-reply frontier is the parent's seq");

  const reply = await postReply(app.baseUrl, s.authorToken, s.server.id, s.thread.id, "first reply");
  const o = await observe(app.baseUrl, s.personToken, s.server.id, s.person.id, s.thread.id, reply);

  assert.equal(o.cursorLastReadSeq, s.parent.seq, "Done wrote the parent seq into the thread cursor");
  assert.equal(o.suppressionDoneThrough, String(s.parent.seq), "and into its Done suppression");
  assert.ok(o.replySeq > s.parent.seq, "messages.seq is global: the first reply lands above the parent seq");
  assert.equal(o.unreadMapCount, 1, "the first reply is unread");
  assert.ok(o.inboxRow, "the thread row is back in Activity All");
  assert.equal(o.inboxRow.unreadCount, 1);
  assert.equal(o.inboxRow.latestActivityMessageId, reply.id);
  assert.equal(o.inboxUnreadRow, true, "the thread row is in Activity Unread");
  assert.ok(o.followedRow, "followed threads lists it again");
  assert.equal(o.followedRow.unreadCount, 1);
  assert.equal(o.factsForReply, 1, "an inbox fact was recorded for the person");
});
