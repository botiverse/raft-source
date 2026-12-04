// #triage:#666 (Tenny's v1.42.0 review, L3b): the agent inbox counts (unread,
// offeredUnread, mentions, totals) honour the plan's history cutoff, as resume
// catch-up and `raft message read` do. The chain gates a Free server's history
// per conversation only (rw_target_eligible_v1: a conversation with a recent
// message keeps its row), so its counts include unread older than the window.
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import { dbTest } from "../test/integration/dbTest";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { agents, channels, inboxTargetMuteStates, messageMentions, messages, serverMembers, servers, users } from "../db/schema";
import { __testHistoryCutoffRecountCap, __testRisingWaveInbox, addAgent, findOrCreateDM, getAgentUnreadCounts, getAgentUnreadWaitingTargets, listAgentInbox, listAgentInboxRowsForTargets, readAgentInboxChainRows, readAgentInboxChainTotals, type AgentInboxChainRow } from "./channelService";
import { readAgentInboxWaiting } from "./agentInboxWaiting";
import { createMessage } from "./messageService";

const AGED = new Date("2015-01-01T00:00:00Z");

/** The view's raw columns for a reference row: what the agent inbox SELECT returns. */
function viewRow(row: AgentInboxChainRow): Record<string, unknown> {
  return {
    target_id: row.targetId, storage_channel_id: row.storageChannelId, kind: row.kind, server_id: row.serverId,
    channel_name: row.channelName, channel_type: row.channelType, parent_message_id: row.parentMessageId,
    parent_channel_id: row.parentChannelId, parent_channel_name: row.parentChannelName, parent_channel_type: row.parentChannelType,
    last_read_seq: row.lastReadSeq, unread_count: row.unreadCount, first_unread_seq: row.firstUnreadSeq, latest_seq: row.latestSeq,
    mention_unread: row.mentionUnread, max_mention_seq: row.maxMentionSeq, subscribed: row.subscribed,
    offered_unread: row.offeredUnread, activity_seq: row.activitySeq, joined_at: row.joinedAt,
  };
}

/** The agent inbox view served from the Postgres reference (what CI has instead of RisingWave). */
function serveChainFromReference(agentId: string) {
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values: unknown[] = []) => {
      const rows = await referenceAgentInboxChain(agentId);
      if (/count\(\*\) AS conversations/.test(text)) {
        const servers = [...new Set(rows.map((row) => row.serverId))];
        return { result: { rows: servers.map((serverId) => {
          const own = rows.filter((row) => row.serverId === serverId);
          return {
            server_id: serverId,
            conversations: own.length,
            dms: own.filter((row) => row.kind === "dm").length,
            mentions: own.filter((row) => row.mentionUnread > 0).length,
            messages: own.reduce((total, row) => total + row.offeredUnread, 0),
          };
        }) } };
      }
      // The read's own narrowing (readAgentInboxChainRows' WHERE and page).
      let read = rows;
      const kind = /kind = \$(\d+)/.exec(text);
      if (kind) read = read.filter((row) => row.kind === values[Number(kind[1]) - 1]);
      const before = /activity_seq < \$(\d+)/.exec(text);
      if (before) read = read.filter((row) => row.activitySeq < Number(values[Number(before[1]) - 1]));
      if (/mention_unread > 0/.test(text)) read = read.filter((row) => row.mentionUnread > 0);
      const limit = /LIMIT (\d+)/.exec(text);
      if (limit) read = [...read].sort((a, b) => b.activitySeq - a.activitySeq).slice(0, Number(limit[1]));
      return { result: { rows: read.map(viewRow) } };
    }) as never,
  });
}

dbTest("[#triage:#666] agent inbox counts leave out unread older than a Free server's history window", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "cutoff-owner@test.com", name: "CutoffOwner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff", slug: "cutoff-inbox", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "cutoff-agent", status: "active" }).returning();

  // #room: an aged unread (mentioning the agent) and a recent one.
  const [room] = await db.insert(channels).values({ serverId: server.id, name: "room", type: "channel" }).returning();
  assert.equal(await addAgent(room.id, agent.id), true);
  const aged = await createMessage(room.id, "user", owner.id, "@cutoff-agent past the window");
  await db.insert(messageMentions).values({ messageId: aged.id, messageSeq: aged.seq, serverId: server.id, channelId: room.id, targetType: "agent", targetId: agent.id, handleAtSendTime: agent.name });
  const recent = await createMessage(room.id, "user", owner.id, "still readable");
  // #quiet: its only unread from others is aged; the recent line is the agent's own.
  const [quiet] = await db.insert(channels).values({ serverId: server.id, name: "quiet", type: "channel" }).returning();
  assert.equal(await addAgent(quiet.id, agent.id), true);
  const agedQuiet = await createMessage(quiet.id, "user", owner.id, "past the window, nothing after it");
  await createMessage(quiet.id, "agent", agent.id, "the agent's own recent line");
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, aged.id));
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, agedQuiet.id));

  serveChainFromReference(agent.id);
  try {
    const read = async () => {
      const rows = await readAgentInboxChainRows({} as never, agent.id);
      return {
        rows: Object.fromEntries(rows.map((row) => [row.channelName, { unread: row.unreadCount, offered: row.offeredUnread, mentions: row.mentionUnread, firstUnreadSeq: row.firstUnreadSeq }])),
        counts: await getAgentUnreadCounts(agent.id, rows),
        totals: await readAgentInboxChainTotals({} as never, agent.id),
      };
    };

    await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
    assert.deepEqual(await read(), {
      rows: { room: { unread: 2, offered: 2, mentions: 1, firstUnreadSeq: aged.seq }, quiet: { unread: 1, offered: 1, mentions: 0, firstUnreadSeq: agedQuiet.seq } },
      counts: { "#room": 2, "#quiet": 1 },
      totals: { conversations: 2, dms: 0, mentions: 1, messages: 3 },
    }, "no history cutoff: every unread counts");

    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    assert.deepEqual(await read(), {
      rows: { room: { unread: 1, offered: 1, mentions: 0, firstUnreadSeq: recent.seq } },
      counts: { "#room": 1 },
      totals: { conversations: 1, dms: 0, mentions: 0, messages: 1 },
    }, "Free: the aged unread and mention are not counted, and #quiet offers nothing");
    const mentions = await listAgentInbox(agent.id, server.id, { view: "mentions", limit: 10 });
    assert.deepEqual(mentions.items, [], "Free: #room has no mention left in the window");
  } finally {
    __testRisingWaveInbox.reset();
  }
});

dbTest("[#triage:#666] a conversation the window leaves with nothing does not end the inbox pages early", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "cutoff-pages@test.com", name: "PagesOwner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff-pages", slug: "cutoff-pages", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "pages-agent", status: "active" }).returning();
  const room = async (name: string) => {
    const [channel] = await db.insert(channels).values({ serverId: server.id, name, type: "channel" }).returning();
    assert.equal(await addAgent(channel.id, agent.id), true);
    return channel;
  };
  // Oldest activity first: #c, #b, then #a, whose only unread from others is aged.
  const c = await room("c");
  await createMessage(c.id, "user", owner.id, "c recent");
  const b = await room("b");
  await createMessage(b.id, "user", owner.id, "b recent");
  const a = await room("a");
  const agedA = await createMessage(a.id, "user", owner.id, "a past the window");
  await createMessage(a.id, "agent", agent.id, "a: the agent's own recent line");
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, agedA.id));

  serveChainFromReference(agent.id);
  try {
    const first = await listAgentInbox(agent.id, server.id, { view: "unread", limit: 1 });
    assert.deepEqual(first.items.map((item) => item.target), ["#b"], "#a offers nothing on Free");
    assert.ok(first.nextBeforeSeq !== null, "the page that dropped #a still pages on");
    const second = await listAgentInbox(agent.id, server.id, { view: "unread", limit: 1, beforeSeq: first.nextBeforeSeq });
    assert.deepEqual(second.items.map((item) => item.target), ["#c"]);
    assert.deepEqual(first.totals, { conversations: 2, dms: 0, mentions: 0 });
  } finally {
    __testRisingWaveInbox.reset();
  }
});

dbTest("[#triage:#666] a muted row read before the window counts only its admitted prefix inside the window", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "cutoff-muted@test.com", name: "MutedOwner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff-muted", slug: "cutoff-muted", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "muted-agent", status: "active" }).returning();
  const [hush] = await db.insert(channels).values({ serverId: server.id, name: "hush", type: "channel" }).returning();
  assert.equal(await addAgent(hush.id, agent.id), true);
  // Never read: an aged unread, a recent one, then the mute, then one past it.
  const aged = await createMessage(hush.id, "user", owner.id, "past the window");
  const recent = await createMessage(hush.id, "user", owner.id, "inside the window, before the mute");
  const pastMute = await createMessage(hush.id, "user", owner.id, "past the mute");
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, aged.id));
  await db.insert(inboxTargetMuteStates).values({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: hush.id, muteFromSeq: pastMute.seq });

  serveChainFromReference(agent.id);
  try {
    const read = async () => (await readAgentInboxChainRows({} as never, agent.id))
      .map((row) => ({ name: row.channelName, unread: row.unreadCount, offered: row.offeredUnread, firstUnreadSeq: row.firstUnreadSeq }));
    await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
    assert.deepEqual(await read(), [{ name: "hush", unread: 2, offered: 2, firstUnreadSeq: aged.seq }], "no cutoff: the muted prefix, aged unread included");
    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    assert.deepEqual(await read(), [{ name: "hush", unread: 1, offered: 1, firstUnreadSeq: recent.seq }],
      "Free: only the window is counted, and still not past the mute");
  } finally {
    __testRisingWaveInbox.reset();
  }
});

dbTest("[#triage:#666] a message stored late with an old time neither hides the unread around it nor counts", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "cutoff-late@test.com", name: "LateOwner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff-late", slug: "cutoff-late", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "late-agent", status: "active" }).returning();
  const [late] = await db.insert(channels).values({ serverId: server.id, name: "late", type: "channel" }).returning();
  assert.equal(await addAgent(late.id, agent.id), true);
  // Never read: an aged unread, two recent ones, then one stored last with an
  // old time (as an external projection stores a provider's timestamp).
  const aged = await createMessage(late.id, "user", owner.id, "past the window");
  const first = await createMessage(late.id, "user", owner.id, "recent one");
  await createMessage(late.id, "user", owner.id, "recent two");
  const projected = await createMessage(late.id, "user", owner.id, "stored last, dated past the window");
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, aged.id));
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, projected.id));

  serveChainFromReference(agent.id);
  try {
    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    const rows = (await readAgentInboxChainRows({} as never, agent.id))
      .map((row) => ({ name: row.channelName, unread: row.unreadCount, firstUnreadSeq: row.firstUnreadSeq }));
    assert.deepEqual(rows, [{ name: "late", unread: 2, firstUnreadSeq: first.seq }], "Free: the two recent unread, neither aged one");
  } finally {
    __testRisingWaveInbox.reset();
  }
});

dbTest("[#triage:#666] above the recount cap, the newest rows are recounted and the rest keep the view's counts", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "cutoff-cap@test.com", name: "CapOwner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff-cap", slug: "cutoff-cap", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "cap-agent", status: "active" }).returning();
  // Three rooms, oldest activity first, each with an aged unread and a recent one.
  for (const name of ["old", "mid", "new"]) {
    const [channel] = await db.insert(channels).values({ serverId: server.id, name, type: "channel" }).returning();
    assert.equal(await addAgent(channel.id, agent.id), true);
    const aged = await createMessage(channel.id, "user", owner.id, `${name} past the window`);
    await createMessage(channel.id, "user", owner.id, `${name} recent`);
    await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, aged.id));
  }

  serveChainFromReference(agent.id);
  __testHistoryCutoffRecountCap.set(2);
  try {
    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    const rows = await readAgentInboxChainRows({} as never, agent.id);
    assert.deepEqual(Object.fromEntries(rows.map((row) => [row.channelName, row.unreadCount])), { new: 1, mid: 1, old: 2 },
      "cap 2: #new and #mid are kept inside the window, #old keeps the view's count");
    const page = await listAgentInbox(agent.id, server.id, { view: "unread", limit: 3 });
    assert.deepEqual(page.items.map((item) => [item.target, item.unread]), [["#new", 1], ["#mid", 1], ["#old", 1]],
      "a listed page is recounted whole, past the cap");
  } finally {
    __testHistoryCutoffRecountCap.reset();
    __testRisingWaveInbox.reset();
  }
});

dbTest("[#triage:#666] a busy row read before the window is scanned up to the scan cap, keeping its first unread and its mentions", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "cutoff-scan@test.com", name: "ScanOwner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff-scan", slug: "cutoff-scan", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "scan-agent", status: "active" }).returning();
  const [busy] = await db.insert(channels).values({ serverId: server.id, name: "busy", type: "channel" }).returning();
  assert.equal(await addAgent(busy.id, agent.id), true);
  // Never read: an aged unread, then three recent ones; the last mentions the agent.
  const aged = await createMessage(busy.id, "user", owner.id, "past the window");
  const first = await createMessage(busy.id, "user", owner.id, "recent one");
  await createMessage(busy.id, "user", owner.id, "recent two");
  const mention = await createMessage(busy.id, "user", owner.id, "@scan-agent recent three");
  await db.insert(messageMentions).values({ messageId: mention.id, messageSeq: mention.seq, serverId: server.id, channelId: busy.id, targetType: "agent", targetId: agent.id, handleAtSendTime: agent.name });
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, aged.id));
  // #own: an aged unread, two of the agent's own lines, then one recent unread.
  const [own] = await db.insert(channels).values({ serverId: server.id, name: "own", type: "channel" }).returning();
  assert.equal(await addAgent(own.id, agent.id), true);
  const agedOwn = await createMessage(own.id, "user", owner.id, "own: past the window");
  await createMessage(own.id, "agent", agent.id, "own: the agent's line one");
  await createMessage(own.id, "agent", agent.id, "own: the agent's line two");
  const lastOwn = await createMessage(own.id, "user", owner.id, "own: recent unread");
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, agedOwn.id));

  serveChainFromReference(agent.id);
  try {
    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    const read = async () => Object.fromEntries((await readAgentInboxChainRows({} as never, agent.id))
      .map((row) => [row.channelName, { unread: row.unreadCount, offered: row.offeredUnread, mentions: row.mentionUnread, firstUnreadSeq: row.firstUnreadSeq }]));
    assert.deepEqual(await read(), {
      busy: { unread: 3, offered: 3, mentions: 1, firstUnreadSeq: first.seq },
      own: { unread: 1, offered: 1, mentions: 0, firstUnreadSeq: lastOwn.seq },
    }, "default scan cap: the whole window");
    __testHistoryCutoffRecountCap.set(100, 2);
    assert.deepEqual(await read(), {
      busy: { unread: 2, offered: 2, mentions: 1, firstUnreadSeq: first.seq },
      own: { unread: 2, offered: 2, mentions: 0, firstUnreadSeq: agedOwn.seq },
    }, "scan cap 2: #busy counts two unread from the window's start and keeps the mention past the scan; #own's scan found no unread before it stopped, so it keeps the view's row instead of being dropped");
  } finally {
    __testHistoryCutoffRecountCap.reset();
    __testRisingWaveInbox.reset();
  }
});

dbTest("[#triage:#666] a waiting DM pulled onto the page is recounted even past the recount cap", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "cutoff-wait@test.com", name: "WaitOwner", passwordHash: "x", emailVerified: true }).returning();
  const [other] = await db.insert(users).values({ email: "cutoff-wait2@test.com", name: "WaitOther", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff-wait", slug: "cutoff-wait", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values([{ serverId: server.id, userId: owner.id, role: "owner" }, { serverId: server.id, userId: other.id, role: "member" }]);
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "wait-agent", status: "active" }).returning();
  // The owner's DM (older activity): an aged unread, then a recent one. The other's DM is newer.
  const ownerDm = await findOrCreateDM(server.id, owner.id, agent.id);
  const otherDm = await findOrCreateDM(server.id, other.id, agent.id);
  assert.ok(ownerDm && otherDm);
  const aged = await createMessage(ownerDm.id, "user", owner.id, "past the window");
  await createMessage(ownerDm.id, "user", owner.id, "still readable");
  await createMessage(otherDm.id, "user", other.id, "newer");
  // #ping: its only mention is aged, then a recent unread; it waits on the agent by that mention.
  const [ping] = await db.insert(channels).values({ serverId: server.id, name: "ping", type: "channel" }).returning();
  assert.equal(await addAgent(ping.id, agent.id), true);
  const agedPing = await createMessage(ping.id, "user", owner.id, "@wait-agent past the window");
  await db.insert(messageMentions).values({ messageId: agedPing.id, messageSeq: agedPing.seq, serverId: server.id, channelId: ping.id, targetType: "agent", targetId: agent.id, handleAtSendTime: agent.name });
  await createMessage(ping.id, "user", owner.id, "ping: recent");
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, aged.id));
  await db.update(messages).set({ createdAt: AGED }).where(eq(messages.id, agedPing.id));
  // #fresh (newest activity): a recent mention, so the capped candidate read recounts it, not #ping.
  const [fresh] = await db.insert(channels).values({ serverId: server.id, name: "fresh", type: "channel" }).returning();
  assert.equal(await addAgent(fresh.id, agent.id), true);
  const freshMention = await createMessage(fresh.id, "user", owner.id, "@wait-agent recent");
  await db.insert(messageMentions).values({ messageId: freshMention.id, messageSeq: freshMention.seq, serverId: server.id, channelId: fresh.id, targetType: "agent", targetId: agent.id, handleAtSendTime: agent.name });

  serveChainFromReference(agent.id);
  // Cap 1: the DM read recounts only the other's DM, the candidate read only #fresh.
  __testHistoryCutoffRecountCap.set(1);
  try {
    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    // Limit 2: the owner's DM waits since its recent message (#triage:#669: not the aged one).
    const page = await listAgentInbox(agent.id, server.id, { view: "unread", limit: 2 });
    const lead = page.items.find((item) => item.target === "dm:@WaitOwner");
    assert.ok(lead, JSON.stringify(page.items));
    assert.equal(lead.unread, 1, "the owner's DM is pulled onto the page with its aged unread left out");
    const mentions = await listAgentInbox(agent.id, server.id, { view: "mentions", limit: 5 });
    assert.deepEqual(mentions.items.map((item) => item.target), ["#fresh"], "the mentions view pulls no row whose only mention is aged");
    assert.equal(mentions.waiting?.conversations ?? 0, 1, "#ping is not counted as waiting");
  } finally {
    __testHistoryCutoffRecountCap.reset();
    __testRisingWaveInbox.reset();
  }
});

dbTest("[#triage:#669] waitingSince and longestSince never show a time before a Free server's history window", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "cutoff-since@test.com", name: "SinceOwner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff-since", slug: "cutoff-since", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "since-agent", status: "active" }).returning();
  // The DM, never read: more aged lines from the owner than a waiting scan reads
  // (AGENT_INBOX_WAITING_SCAN_ROWS, 20), then a recent one (below).
  const dm = await findOrCreateDM(server.id, owner.id, agent.id);
  assert.ok(dm);
  const agedDm = [];
  for (let i = 0; i < 25; i++) agedDm.push(await createMessage(dm.id, "user", owner.id, `aged ${i}`));
  // #ping, never read: more aged mentions than a scan reads, then a recent one.
  const [ping] = await db.insert(channels).values({ serverId: server.id, name: "ping", type: "channel" }).returning();
  assert.equal(await addAgent(ping.id, agent.id), true);
  const mention = async (text: string) => {
    const message = await createMessage(ping.id, "user", owner.id, text);
    await db.insert(messageMentions).values({ messageId: message.id, messageSeq: message.seq, serverId: server.id, channelId: ping.id, targetType: "agent", targetId: agent.id, handleAtSendTime: agent.name });
    return message;
  };
  const agedPing = [];
  for (let i = 0; i < 25; i++) agedPing.push(await mention(`@since-agent past the window ${i}`));
  // The recent ones last: an aged message is stored before them (the scans start at the window's first seq).
  const recentDm = await createMessage(dm.id, "user", owner.id, "still readable");
  const recentPing = await mention("@since-agent recent");
  await db.update(messages).set({ createdAt: AGED }).where(inArray(messages.id, [...agedDm, ...agedPing].map((message) => message.id)));

  serveChainFromReference(agent.id);
  try {
    const read = async () => {
      const rows = await readAgentInboxChainRows({} as never, agent.id);
      const waiting = await readAgentInboxWaiting(agent.id, rows);
      const page = await listAgentInbox(agent.id, server.id, { view: "unread", limit: 10 });
      // POST /inbox/rows, both named (the reference serves every row to a targetIds read).
      const named = await listAgentInboxRowsForTargets(agent.id, [{ channelId: ping.id, newestSeq: recentPing.seq }, { channelId: dm.id, newestSeq: recentDm.seq }], { withWaiting: true });
      return {
        waiting: Object.fromEntries(rows.filter((row) => waiting.has(row.targetId)).map((row) => [row.kind, waiting.get(row.targetId)!.at])),
        since: Object.fromEntries(page.items.map((item) => [item.target, item.waitingSince ?? null])),
        longestSince: page.waiting?.longestSince ?? null,
        rows: Object.fromEntries([...named.items, ...(named.waitingItems ?? [])].map((item) => [item.target, item.waitingSince ?? null])),
        resume: [...await getAgentUnreadWaitingTargets(agent.id, rows)].sort(),
      };
    };
    await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
    assert.deepEqual(await read(), {
      waiting: { dm: AGED.toISOString(), channel: AGED.toISOString() },
      since: { "dm:@SinceOwner": AGED.toISOString(), "#ping": AGED.toISOString() },
      longestSince: AGED.toISOString(),
      rows: { "#ping": AGED.toISOString(), "dm:@SinceOwner": AGED.toISOString() },
      resume: ["#ping", "dm:@SinceOwner"],
    }, "no history cutoff: the wait starts at the first aged message");
    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    assert.deepEqual(await read(), {
      waiting: { dm: recentDm.createdAt.toISOString(), channel: recentPing.createdAt.toISOString() },
      since: { "dm:@SinceOwner": recentDm.createdAt.toISOString(), "#ping": recentPing.createdAt.toISOString() },
      longestSince: new Date(Math.min(recentDm.createdAt.getTime(), recentPing.createdAt.getTime())).toISOString(),
      rows: { "#ping": recentPing.createdAt.toISOString(), "dm:@SinceOwner": recentDm.createdAt.toISOString() },
      resume: ["#ping", "dm:@SinceOwner"],
    }, "Free: the wait starts inside the window, past an aged backlog longer than the scan");
  } finally {
    __testRisingWaveInbox.reset();
  }
});

dbTest("[#triage:#669] a message stored late with an old time is never the wait, even inside the scan", async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: "cutoff-late-wait@test.com", name: "LateWaitOwner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff-late-wait", slug: "cutoff-late-wait", ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "late-wait-agent", status: "active" }).returning();
  const [elsewhere] = await db.insert(channels).values({ serverId: server.id, name: "elsewhere", type: "channel" }).returning();
  const dm = await findOrCreateDM(server.id, owner.id, agent.id);
  assert.ok(dm);
  // Stored in this order: an aged line elsewhere, a recent one elsewhere, then in
  // the never-read DM one stored late with an old time (as an external projection
  // keeps a provider's), then a recent one. The scan's bound sits below the late
  // one, so only the per-message time check keeps it from being the wait.
  const aged = await createMessage(elsewhere.id, "user", owner.id, "aged, elsewhere");
  await createMessage(elsewhere.id, "user", owner.id, "recent, elsewhere");
  const projected = await createMessage(dm.id, "user", owner.id, "stored late, dated past the window");
  const recent = await createMessage(dm.id, "user", owner.id, "recent");
  await db.update(messages).set({ createdAt: AGED }).where(inArray(messages.id, [aged.id, projected.id]));

  serveChainFromReference(agent.id);
  try {
    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    const rows = await readAgentInboxChainRows({} as never, agent.id);
    const waiting = await readAgentInboxWaiting(agent.id, rows);
    assert.equal(waiting.get(dm.id)?.at, recent.createdAt.toISOString(), "the late message's old time is never the wait");
  } finally {
    __testRisingWaveInbox.reset();
  }
});

// Free's window is 30 days (messageHistoryDays): one day inside it, and one day before it.
for (const [side, daysAgo] of [["inside", 29], ["before", 31]] as const) {
dbTest(`[#triage:#669] one message stored late, dated just ${side} the window's edge, does not hide the waits stored before it`, async ({ db }) => {
  const [owner] = await db.insert(users).values({ email: `cutoff-late-bound-${side}@test.com`, name: "LateBoundOwner", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "cutoff-late-bound", slug: `cutoff-late-bound-${side}`, ownerId: owner.id }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "late-bound-agent", status: "active" }).returning();
  const [elsewhere] = await db.insert(channels).values({ serverId: server.id, name: "elsewhere", type: "channel" }).returning();
  const dm = await findOrCreateDM(server.id, owner.id, agent.id);
  assert.ok(dm);
  // The never-read DM: an aged backlog longer than the scan, then a recent line.
  const agedDm = [];
  for (let i = 0; i < 25; i++) agedDm.push(await createMessage(dm.id, "user", owner.id, `aged ${i}`));
  const recent = await createMessage(dm.id, "user", owner.id, "recent");
  await db.update(messages).set({ createdAt: AGED }).where(inArray(messages.id, agedDm.map((message) => message.id)));
  // Then, stored last on another conversation, one message dated just inside the
  // window (the oldest after the cutoff) or just before it (the newest at or
  // before it), either way with the highest seq: one of the floor's two lookups.
  const late = await createMessage(elsewhere.id, "user", owner.id, `stored late, dated just ${side} the window`);
  await db.update(messages).set({ createdAt: new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000) }).where(eq(messages.id, late.id));

  serveChainFromReference(agent.id);
  try {
    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    const rows = await readAgentInboxChainRows({} as never, agent.id);
    const waiting = await readAgentInboxWaiting(agent.id, rows);
    assert.equal(waiting.get(dm.id)?.at, recent.createdAt.toISOString(), "the scan still starts below the DM's recent line");
  } finally {
    __testRisingWaveInbox.reset();
  }
});
}
