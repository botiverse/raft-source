// Unmute catch-up skip windows (#wg-ax:#59):
// - Unmuting records [mute_from_seq, latest_seq] in `agent_channel_unmute_windows`.
// - `getAgentResumeCatchupMessages` skips ordinary messages inside those windows
//   while still delivering pre-mute unread, post-unmute messages, and piercing
//   @mentions.
// - `GET /internal/agent-api/inbox/conversations?items=true` (and the unmute
//   response) report `mutedPeriodUnread` for unread suppressed messages.
// - Hot send/read/ack paths issue no statement against `agent_channel_unmute_windows`;
//   stale windows at or below the read position yield count 0, leave delivery
//   unchanged, and are pruned on the next unmute transaction (or cleared on join/leave).
import { createApiTest } from "../test/integration/apiTest";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { agentChannelUnmuteWindows, agentInboxSkipRecords, messageMentions, messages, servers, users } from "../db/schema";
import { createAgent } from "./agentService";
import { mintAgentKey } from "../routes/internalAgentApi.auth.testkit";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { readAgentInboxPullSnapshot } from "./agentInboxLateRows";
import { countAgentMutedPeriodUnreadForChannels, recordAgentChannelUnmuteWindow } from "./channelUnmuteWindow";
import {
  addAgent,
  addHuman,
  createChannel,
  markAgentLegacyAckCheckpoint,
  markAgentLegacyRead,
  markAgentOwnSendRead,
  markRead,
  markReadLatest,
  removeAgent,
  setInboxTargetActivityMuteState,
} from "./channelService";
import { conversationItemRows } from "./agentInboxItems";
import { createMessage, getAgentResumeCatchupMessages, pullAgentInboxLateRows } from "./messageService";
import { createServer } from "./serverService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function seedFixture() {
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await getDb().insert(users).values({
    email: `unmute-owner-${suffix}@slock.test`,
    name: `unmute-owner-${suffix}`,
    displayName: "Unmute Owner",
    passwordHash: "test-hash",
    emailVerified: true,
  }).returning();
  const server = await createServer("Unmute Test", `unmute-${suffix}`, owner!.id);
  const agent = await createAgent(server.id, `unmute-bot-${suffix}`, { runtime: "codex" });
  const channel = await createChannel(server.id, `unmute-room-${suffix}`);
  await addHuman(channel.id, owner!.id);
  await addAgent(channel.id, agent.id);
  return { owner: owner!, server, agent, channel };
}

test("[#wg-ax:#59] unmute skips muted-period ordinary messages in resume catch-up, keeps piercing mentions & post-unmute messages, and counts mutedPeriodUnread in inbox rows & unmute API", async ({ app }) => {
  const { owner, server, agent, channel } = await seedFixture();
  const agentApiKey = await mintAgentKey(agent.id, ["read", "channels"]);

  // Baseline message read before muting.
  const preMsg = await createMessage(channel.id, "user", owner.id, "before mute");
  await markAgentLegacyRead(agent.id, channel.id, preMsg.seq);

  // Mute via HTTP agent API and check updated catchUp copy.
  const muteRes = await fetch(`${app.baseUrl}/internal/agent-api/channels/${channel.id}/mute`, {
    method: "POST",
    headers: { Authorization: `Bearer ${agentApiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(muteRes.status, 200);
  const muteBody = await muteRes.json() as { activityMuted?: boolean; muteFromSeq?: number | null; attention?: { catchUp?: string } };
  assert.equal(muteBody.activityMuted, true);
  assert.equal(muteBody.muteFromSeq, preMsg.seq + 1);
  assert.equal(
    muteBody.attention?.catchUp,
    `Messages posted while muted stay in #${channel.name} history and are not pushed to you, now or after you unmute. After unmuting, raft inbox check counts them so you can read the latest or skip them.`,
  );

  // Post 3 ordinary messages + 1 personal @mention during the muted period.
  const muted1 = await createMessage(channel.id, "user", owner.id, "muted ordinary 1");
  const muted2 = await createMessage(channel.id, "user", owner.id, "muted ordinary 2");
  const mutedMention = await createMessage(channel.id, "user", owner.id, `hey @${agent.name} please look`);
  await getDb().insert(messageMentions).values({
    messageId: mutedMention.id,
    messageSeq: mutedMention.seq,
    serverId: server.id,
    channelId: channel.id,
    targetType: "agent",
    targetId: agent.id,
    handleAtSendTime: agent.name,
    notifiableAtSend: true,
  });
  const muted3 = await createMessage(channel.id, "user", owner.id, "muted ordinary 3");

  // Unmute via HTTP agent API: records [muteFromSeq, muted3.seq] and reports mutedPeriodUnread = 3.
  const unmuteRes = await fetch(`${app.baseUrl}/internal/agent-api/channels/${channel.id}/unmute`, {
    method: "POST",
    headers: { Authorization: `Bearer ${agentApiKey}`, "Content-Type": "application/json" },
  });
  assert.equal(unmuteRes.status, 200);
  const unmuted = await unmuteRes.json() as {
    activityMuted?: boolean;
    muteFromSeq?: number | null;
    mutedPeriodUnread?: number;
    attention?: { ordinaryActivity?: string; catchUp?: string };
  };
  assert.equal(unmuted.activityMuted, false);
  assert.equal(unmuted.muteFromSeq, null);
  assert.equal(unmuted.mutedPeriodUnread, 3);
  assert.equal(
    unmuted.attention?.ordinaryActivity,
    `Future ordinary activity for #${channel.name} wakes you again. Messages from the muted period are not pushed.`,
  );
  assert.match(unmuted.attention?.catchUp ?? "", /The 3 messages posted while it was muted/);

  const windows = await getDb()
    .select()
    .from(agentChannelUnmuteWindows)
    .where(and(eq(agentChannelUnmuteWindows.agentId, agent.id), eq(agentChannelUnmuteWindows.channelId, channel.id)));
  assert.equal(windows.length, 1);
  assert.equal(Number(windows[0]!.mutedFromSeq), preMsg.seq + 1);
  assert.equal(Number(windows[0]!.mutedThroughSeq), muted3.seq);

  // Resume catch-up must skip muted1, muted2, muted3 and deliver only the piercing mention.
  const chainAfterUnmute = await referenceAgentInboxChain(agent.id);
  const catchup1 = await getAgentResumeCatchupMessages(agent.id, undefined, { chain: chainAfterUnmute });
  assert.deepEqual(
    catchup1.messages.map((m) => m.message_id),
    [mutedMention.id],
    "muted-period ordinary messages must not be pushed on reconnect catch-up",
  );

  // Post a new ordinary message after unmuting.
  const postMsg = await createMessage(channel.id, "user", owner.id, "after unmute");
  const pageRows = await referenceAgentInboxChain(agent.id);
  const catchup2 = await getAgentResumeCatchupMessages(agent.id, undefined, { chain: pageRows });
  assert.deepEqual(
    catchup2.messages.map((m) => m.message_id),
    [mutedMention.id, postMsg.id],
    "post-unmute messages and piercing mentions deliver; muted-period ordinary messages stay skipped",
  );
  assert.equal(catchup2.messages.some((m) => m.message_id !== undefined && [muted1.id, muted2.id, muted3.id].includes(m.message_id)), false);

  // Inbox row reports total unread (5) and mutedPeriodUnread (3 non-piercing muted rows).
  const targetRow = pageRows.find((r) => r.targetId === channel.id);
  assert.ok(targetRow, "unmuted channel must appear in the agent inbox chain");
  const rows = await conversationItemRows({
    agentId: agent.id,
    serverId: server.id,
    items: [{
      target: `#${channel.name}`,
      kind: "channel",
      unread: targetRow.offeredUnread,
      mentions: targetRow.mentionUnread,
      lastReadSeq: targetRow.lastReadSeq,
      activitySeq: targetRow.activitySeq,
      latestSenderName: null,
      latestAt: postMsg.createdAt.toISOString(),
    }],
    pageRows: [targetRow],
    preLaunchBefore: null,
  });
  const channelRow = rows.find((r) => r.target === `#${channel.name}`);
  assert.ok(channelRow, "unmuted channel must still appear in inbox check");
  assert.equal(channelRow.unread, 5);
  assert.equal(channelRow.mutedPeriodUnread, 3);

  // Acking a post-unmute message moves the read position past the muted window:
  // hot-path ack must NOT touch `agent_channel_unmute_windows`, yet count becomes 0
  // and delivery of subsequent messages is unaffected; the next unmute prunes it.
  await markAgentLegacyAckCheckpoint(agent.id, [postMsg.seq]);
  const windowsAfterAck = await getDb()
    .select()
    .from(agentChannelUnmuteWindows)
    .where(and(eq(agentChannelUnmuteWindows.agentId, agent.id), eq(agentChannelUnmuteWindows.channelId, channel.id)));
  assert.equal(windowsAfterAck.length, 1, "hot-path ack must not DELETE from agent_channel_unmute_windows");
  const countsAfterAck = await countAgentMutedPeriodUnreadForChannels({
    agentId: agent.id,
    serverId: server.id,
    channels: [{ channelId: channel.id, storageChannelId: channel.id, lastReadSeq: postMsg.seq }],
  });
  assert.equal(countsAfterAck.get(channel.id) ?? 0, 0);

  const afterAckMsg = await createMessage(channel.id, "user", owner.id, "fresh after ack");
  const catchupAfterAck = await getAgentResumeCatchupMessages(agent.id, undefined, {
    chain: await referenceAgentInboxChain(agent.id),
  });
  assert.deepEqual(catchupAfterAck.messages.map((m) => m.message_id), [afterAckMsg.id]);

  // Next mute/unmute prunes the already-covered window inside the unmute transaction.
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: true });
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: false });
  const windowsAfterNextUnmute = await getDb()
    .select()
    .from(agentChannelUnmuteWindows)
    .where(and(eq(agentChannelUnmuteWindows.agentId, agent.id), eq(agentChannelUnmuteWindows.channelId, channel.id)));
  assert.equal(windowsAfterNextUnmute.length, 0);
});

test("[#wg-ax:#59] repeated mute/unmute cycles skip both muted windows without dropping unmuted messages between them, and leaving clears windows", async ({ app: _app }) => {
  const { owner, server, agent, channel } = await seedFixture();
  const base = await createMessage(channel.id, "user", owner.id, "base");
  await markAgentLegacyRead(agent.id, channel.id, base.seq);

  // Cycle 1: mute -> 1 msg -> unmute
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: true });
  await createMessage(channel.id, "user", owner.id, "muted cycle 1");
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: false });

  // Unmuted gap message (must NOT be skipped!)
  const between = await createMessage(channel.id, "user", owner.id, "unmuted between cycles");

  // Cycle 2: mute -> 1 msg -> unmute
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: true });
  await createMessage(channel.id, "user", owner.id, "muted cycle 2");
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: false });

  const chain = await referenceAgentInboxChain(agent.id);
  const catchup = await getAgentResumeCatchupMessages(agent.id, undefined, { chain });
  assert.deepEqual(
    catchup.messages.map((m) => m.message_id),
    [between.id],
    "both muted cycles are skipped while the unmuted message in between still delivers",
  );

  // Leaving clears all unmute windows.
  await removeAgent(channel.id, agent.id);
  const remaining = await getDb()
    .select()
    .from(agentChannelUnmuteWindows)
    .where(and(eq(agentChannelUnmuteWindows.agentId, agent.id), eq(agentChannelUnmuteWindows.channelId, channel.id)));
  assert.equal(remaining.length, 0);
});

test("[#wg-ax:#59] unmuting with nothing unread while muted uses accurate N=0 copy, and unmuting an already-unmuted channel says it is already unmuted", async ({ app }) => {
  const { owner, server, agent, channel } = await seedFixture();
  const agentApiKey = await mintAgentKey(agent.id, ["read", "channels"]);
  const base = await createMessage(channel.id, "user", owner.id, "base");
  await markAgentLegacyRead(agent.id, channel.id, base.seq);

  // Never-muted channel: changed=false, no mutedPeriodUnread, no muted-period sentence.
  const neverMutedRes = await fetch(`${app.baseUrl}/internal/agent-api/channels/${channel.id}/unmute`, {
    method: "POST",
    headers: { Authorization: `Bearer ${agentApiKey}`, "Content-Type": "application/json" },
  });
  assert.equal(neverMutedRes.status, 200);
  const neverMutedBody = await neverMutedRes.json() as {
    changed?: boolean;
    mutedPeriodUnread?: number;
    attention?: { ordinaryActivity?: string; catchUp?: string };
  };
  assert.equal(neverMutedBody.changed, false);
  assert.equal(neverMutedBody.mutedPeriodUnread, undefined);
  assert.equal(neverMutedBody.attention?.catchUp, undefined);
  assert.equal(neverMutedBody.attention?.ordinaryActivity, `#${channel.name} is already unmuted.`);

  // Mute then unmute with nothing posted -> N=0 copy ("No unread messages from while it was muted.").
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: true });
  const unmuteRes = await fetch(`${app.baseUrl}/internal/agent-api/channels/${channel.id}/unmute`, {
    method: "POST",
    headers: { Authorization: `Bearer ${agentApiKey}`, "Content-Type": "application/json" },
  });
  assert.equal(unmuteRes.status, 200);
  const body = await unmuteRes.json() as { changed?: boolean; mutedPeriodUnread?: number; attention?: { catchUp?: string } };
  assert.equal(body.changed, true);
  assert.equal(body.mutedPeriodUnread, 0);
  assert.equal(body.attention?.catchUp, "No unread messages from while it was muted.");

  const windows = await getDb()
    .select()
    .from(agentChannelUnmuteWindows)
    .where(and(eq(agentChannelUnmuteWindows.agentId, agent.id), eq(agentChannelUnmuteWindows.channelId, channel.id)));
  assert.equal(windows.length, 0);
});

test("[#wg-ax:#59] send, ack and read issue no statement against agent_channel_unmute_windows; covered windows stay inert and are pruned on next unmute", async ({ app }) => {
  const { owner, server, agent, channel } = await seedFixture();
  const agentApiKey = await mintAgentKey(agent.id, ["read", "channels"]);
  const base = await createMessage(channel.id, "user", owner.id, "base");
  await markAgentLegacyRead(agent.id, channel.id, base.seq);

  // Pre-mute unread posted before muting.
  const preMuteUnread = await createMessage(channel.id, "user", owner.id, "unread before mute");
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: true });
  const duringMute = await createMessage(channel.id, "user", owner.id, "posted during mute");
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: false });

  // Catch-up delivers pre-mute unread and skips duringMute.
  const chain1 = await referenceAgentInboxChain(agent.id);
  const catchup1 = await getAgentResumeCatchupMessages(agent.id, undefined, { chain: chain1 });
  assert.deepEqual(catchup1.messages.map((m) => m.message_id), [preMuteUnread.id]);

  // Reading past preMuteUnread (but not duringMute) leaves only duringMute unread -> catch-up delivers 0 rows
  // and omits the channel from obligationBatch.unreadLatestSeqs so allUnreadCovered is not stalled.
  await markAgentLegacyRead(agent.id, channel.id, preMuteUnread.seq);
  const chain2 = await referenceAgentInboxChain(agent.id);
  const catchup2 = await getAgentResumeCatchupMessages(agent.id, undefined, {
    chain: chain2,
    obligation: {
      owedCeilings: {},
      owedOverflow: false,
      obligationCursor: {},
      pendingBatch: null,
      engagedByFailure: false,
    },
  });
  assert.deepEqual(catchup2.messages, []);
  assert.equal(catchup2.obligationBatch?.unreadLatestSeqs[channel.id], undefined);

  // Idempotent second unmute while unread muted-period messages remain keeps the count without duplicating windows.
  const secondUnmute = await fetch(`${app.baseUrl}/internal/agent-api/channels/${channel.id}/unmute`, {
    method: "POST",
    headers: { Authorization: `Bearer ${agentApiKey}`, "Content-Type": "application/json" },
  });
  assert.equal(secondUnmute.status, 200);
  const secondBody = await secondUnmute.json() as { changed?: boolean; mutedPeriodUnread?: number };
  assert.equal(secondBody.changed, false);
  assert.equal(secondBody.mutedPeriodUnread, 1);

  // Guard `agent_channel_unmute_windows` with a statement-level trigger that fails
  // on any INSERT/UPDATE/DELETE, then exercise all 5 hot send/read/ack paths.
  const db = getDb();
  const fnName = `forbid_unmute_window_dml_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const trigName = `trg_${fnName}`;
  await db.execute(sql.raw(`
    CREATE FUNCTION ${fnName}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'unexpected DML on agent_channel_unmute_windows during hot path';
    END;
    $$
  `));
  await db.execute(sql.raw(`
    CREATE TRIGGER ${trigName}
      BEFORE INSERT OR UPDATE OR DELETE ON agent_channel_unmute_windows
      FOR EACH STATEMENT EXECUTE FUNCTION ${fnName}()
  `));
  try {
    await markRead({ kind: "agent", id: agent.id }, channel.id, duringMute.seq);
    const m2 = await createMessage(channel.id, "user", owner.id, "after dismiss");
    await markAgentLegacyRead(agent.id, channel.id, m2.seq);
    const m3 = await createMessage(channel.id, "user", owner.id, "for ack");
    await markAgentLegacyAckCheckpoint(agent.id, [m3.seq]);
    const ownSend = await createMessage(channel.id, "agent", agent.id, "agent reply");
    await markAgentOwnSendRead(agent.id, channel.id, ownSend.seq, channel.id);
    const m4 = await createMessage(channel.id, "user", owner.id, "for markReadLatest");
    await markReadLatest({ kind: "agent", id: agent.id }, channel.id);

    // Covered window stays in the table, yields count 0, and changes no delivery.
    const stillPresent = await db
      .select()
      .from(agentChannelUnmuteWindows)
      .where(and(eq(agentChannelUnmuteWindows.agentId, agent.id), eq(agentChannelUnmuteWindows.channelId, channel.id)));
    assert.equal(stillPresent.length, 1);
    const counts = await countAgentMutedPeriodUnreadForChannels({
      agentId: agent.id,
      serverId: server.id,
      channels: [{ channelId: channel.id, storageChannelId: channel.id, lastReadSeq: m4.seq }],
    });
    assert.equal(counts.get(channel.id) ?? 0, 0);
    const nextPost = await createMessage(channel.id, "user", owner.id, "deliverable after covered window");
    const catchupAfter = await getAgentResumeCatchupMessages(agent.id, undefined, {
      chain: await referenceAgentInboxChain(agent.id),
    });
    assert.deepEqual(catchupAfter.messages.map((m) => m.message_id), [nextPost.id]);
    await markAgentLegacyRead(agent.id, channel.id, nextPost.seq);
  } finally {
    await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trigName} ON agent_channel_unmute_windows`));
    await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fnName}()`));
  }

  // Next mute -> read while muted -> unmute prunes the old covered window and inserts no dead window row.
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: true });
  const readWhileMuted = await createMessage(channel.id, "user", owner.id, "read while muted");
  await markAgentLegacyRead(agent.id, channel.id, readWhileMuted.seq);
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: false });
  const afterNextUnmute = await db
    .select()
    .from(agentChannelUnmuteWindows)
    .where(and(eq(agentChannelUnmuteWindows.agentId, agent.id), eq(agentChannelUnmuteWindows.channelId, channel.id)));
  assert.equal(afterNextUnmute.length, 0);
});

test("[#wg-ax:#59] late rows (onlySeqs, lower bound 0) keep skipping muted-period rows while delivering pre-mute late rows", async ({ app: _app }) => {
  const { owner, server, agent, channel } = await seedFixture();
  const base = await createMessage(channel.id, "user", owner.id, "base");
  await markAgentLegacyRead(agent.id, channel.id, base.seq);

  // Snapshot taken before both late rows commit so both appear as late rows once read cursor passes them.
  const snapBeforeLate = await readAgentInboxPullSnapshot();
  const latePreMute = await createMessage(channel.id, "user", owner.id, "late row from before mute");

  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: true });
  const lateDuringMute = await createMessage(channel.id, "user", owner.id, "late row from during mute");
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: agent.id, serverId: server.id, sourceChannelId: channel.id, activityMuted: false });

  const postUnmute = await createMessage(channel.id, "user", owner.id, "post unmute");
  await markAgentLegacyRead(agent.id, channel.id, postUnmute.seq);

  // Record a skip range covering [base.seq, postUnmute.seq] with only postUnmute handed over.
  await getDb().insert(agentInboxSkipRecords).values({
    agentId: agent.id,
    snapshot: snapBeforeLate,
    ranges: [{
      conversationId: channel.id,
      storageId: channel.id,
      from: base.seq,
      to: postUnmute.seq,
      handed: [postUnmute.seq],
    }],
  });

  const late = await pullAgentInboxLateRows(agent.id, undefined);
  assert.ok(late, "late-row scan must succeed");
  assert.deepEqual(
    late.scan.rows.map((r) => r.seq).sort((a, b) => a - b),
    [latePreMute.seq, lateDuringMute.seq],
    "both late rows must be discovered by the skip record",
  );
  assert.deepEqual(
    late.catchup.messages.map((m) => m.message_id),
    [latePreMute.id],
    "late row from before mute delivers; late row from inside the muted window stays skipped",
  );
});

// #triage:#662 (Tenny's v1.42.0 review, L3): on a Free server the count takes
// the plan's history cutoff, as resume catch-up and `raft message read` do:
// a muted-period message older than the window is never counted.
test("[#triage:#662] mutedPeriodUnread counts only messages inside the Free plan's history window", async ({ app: _app }) => {
  const { owner, server, agent, channel } = await seedFixture();
  const before = await createMessage(channel.id, "user", owner.id, "read before mute");
  await markAgentLegacyRead(agent.id, channel.id, before.seq);
  const aged = await createMessage(channel.id, "user", owner.id, "muted, now past the history window");
  const recent = await createMessage(channel.id, "user", owner.id, "muted, still readable");
  await recordAgentChannelUnmuteWindow(agent.id, channel.id, aged.seq, recent.seq);
  await getDb().update(messages).set({ createdAt: new Date("2015-01-01T00:00:00Z") }).where(eq(messages.id, aged.id));
  const count = async () => (await countAgentMutedPeriodUnreadForChannels({
    agentId: agent.id,
    serverId: server.id,
    channels: [{ channelId: channel.id, storageChannelId: channel.id, lastReadSeq: before.seq }],
  })).get(channel.id) ?? 0;

  await getDb().update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  assert.equal(await count(), 2, "no history cutoff: both");
  await getDb().update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
  assert.equal(await count(), 1, "Free: the aged message is not counted");
});
