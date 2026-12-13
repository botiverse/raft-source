// Channel mute hint (#wg-ax:#51, flag channel_mute_hint_v0) through the real
// send pipeline (broadcastAndDeliver) with a recording orchestrator: which
// deliveries carry the hint, the exact line, what resets the count, and that
// the flag off changes nothing.
import { createApiTest } from "../test/integration/apiTest";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { BasicTracer, CHANNEL_MUTE_HINT_FEATURE_FLAG_KEY, MemoryTraceSink, type AgentMessage } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentChannelMuteHints, agents, appBotBindings, channelLastPosts, channels, featureFlagRules, oauthClientInstalls, users } from "../db/schema";
import { withTraceRoot } from "../tracing/semanticTrace";
import { withChannelDelivery } from "../test/orchestratorStub";
import { revealAllChannelForTest } from "../test/allChannelFixture";
import { createAgent } from "./agentService";
import { addAgent, addHuman, createChannel, findOrCreateDM, getOrCreateThread, removeAgent, setInboxTargetActivityMuteState } from "./channelService";
import { __setFlagReadCacheTtlForTests } from "./featureFlagReadCache";
import { ensureTaskConversation } from "./taskConversationService";
import { createTasks } from "./taskService";
import { broadcastAndDeliver } from "./messageService";
import { createOAuthClient } from "./oauthService";
import { createServer } from "./serverService";
import { CHANNEL_MUTE_HINT_PLAN_EVENT, recordChannelMutedAfterHint } from "./channelMuteHint";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

function noopIo() {
  const chain = { in: () => chain, to: () => chain, socketsJoin() {}, emit() {} };
  return chain as any;
}

async function seedUser(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`,
    name: `${label}-${suffix}`,
    displayName: label,
    passwordHash: "test-hash",
    emailVerified: true,
  }).returning();
  return user!;
}

async function enableFlag(serverId: string) {
  await getDb().insert(featureFlagRules).values({
    flagKey: CHANNEL_MUTE_HINT_FEATURE_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
  });
}

async function disableFlag(serverId: string) {
  await getDb().delete(featureFlagRules).where(and(eq(featureFlagRules.flagKey, CHANNEL_MUTE_HINT_FEATURE_FLAG_KEY), eq(featureFlagRules.stage, "server")));
  void serverId;
}

async function fixture(options: { flag: boolean }) {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("mh-owner");
  const server = await createServer("Mute Hint", `mh-${suffix}`, owner.id);
  const silent = await createAgent(server.id, `silent-${suffix}`, { runtime: "codex" });
  const poster = await createAgent(server.id, `poster-${suffix}`, { runtime: "codex" });
  const admin = await createAgent(server.id, `admin-${suffix}`, { runtime: "codex" });
  const channel = await createChannel(server.id, `busy-${suffix}`);
  await addHuman(channel.id, owner.id);
  await addAgent(channel.id, silent.id);
  await addAgent(channel.id, poster.id);
  await addAgent(channel.id, admin.id, { role: "admin" });
  if (options.flag) await enableFlag(server.id);
  const delivered: Array<{ agentId: string; message: AgentMessage }> = [];
  const orchestrator = withChannelDelivery({
    deliverMessage: async (agentId: string, message: AgentMessage) => { delivered.push({ agentId, message }); },
  }) as any;
  const send = async (input: { channelId?: string; content?: string; senderType?: "user" | "agent"; senderId?: string; senderName?: string }) => {
    const message = await broadcastAndDeliver(noopIo(), orchestrator, {
      channelId: input.channelId ?? channel.id,
      senderType: input.senderType ?? "user",
      senderId: input.senderId ?? owner.id,
      senderName: input.senderName ?? owner.name,
      content: input.content ?? "status update",
    });
    return message;
  };
  /** Send `n` top-level human messages; the counts (1-based within this batch) at which `agentId`'s delivery had a hint. */
  const sendTopLevel = async (n: number, agentId: string, content = "status update") => {
    const hinted: Array<{ index: number; hint: NonNullable<AgentMessage["attention_hint"]> }> = [];
    for (let index = 1; index <= n; index += 1) {
      const start = delivered.length;
      await send({ content });
      for (const entry of delivered.slice(start)) {
        if (entry.agentId === agentId && entry.message.attention_hint) hinted.push({ index, hint: entry.message.attention_hint });
      }
    }
    return hinted;
  };
  return { owner, server, silent, poster, admin, channel, delivered, send, sendTopLevel, suffix };
}

test("flag on: a silent member's 10th and 20th top-level delivery carry the exact line; 11 and 19 do not", async ({ app }) => {
  const f = await fixture({ flag: true });
  const hinted = await f.sendTopLevel(21, f.silent.id);
  assert.deepEqual(hinted.map((entry) => entry.index), [10, 20]);
  assert.equal(
    hinted[0]!.hint.copy,
    `You haven't posted in #busy-${f.suffix} for the last 10 top-level messages here. Decide by your own responsibilities whether anything here is yours; if not, you can mute it: raft channel mute --target "#busy-${f.suffix}" (@mentions of you and threads you follow still reach you). If you keep it, the next reminder comes after 10 more.`,
  );
  assert.deepEqual(hinted[1]!.hint.channel_mute, { count: 20, threshold: 20, threshold_index: 1, next_in: 20 });
  // Admin exemption: the channel's admin agent is never hinted.
  assert.equal(f.delivered.some((entry) => entry.agentId === f.admin.id && entry.message.attention_hint), false);
});

test("an App's bot agent is never hinted: it runs no model that reads the line", async ({ app }) => {
  const f = await fixture({ flag: true });
  const { client } = await createOAuthClient({
    serverId: f.server.id,
    createdByUserId: f.owner.id,
    clientId: `mh-bot-${f.suffix}`,
    name: "Mute Hint Bot",
    enableBot: true,
  });
  const [install] = await getDb().insert(oauthClientInstalls).values({
    serverId: f.server.id,
    clientId: client.id,
    installedByUserId: f.owner.id,
    status: "active",
    botGrant: "granted",
  }).returning();
  const [bot] = await getDb().insert(agents).values({
    serverId: f.server.id,
    name: `mh-bot-${f.suffix}`,
    runtime: "external",
    status: "active",
    managedByAppInstallId: install!.id,
  }).returning();
  await getDb().insert(appBotBindings).values({ installId: install!.id, serverId: f.server.id, agentId: bot!.id, handle: `mh-bot-${f.suffix}`, state: "active" });
  await addAgent(f.channel.id, bot!.id);
  // The silent member is hinted at 10 on the same sends; the bot (delivered through its App, not
  // the runtime stub) is never counted: no hint row, so no hint is ever planned for it.
  assert.deepEqual((await f.sendTopLevel(10, f.silent.id)).map((entry) => entry.index), [10]);
  const botRows = await getDb().select().from(agentChannelMuteHints)
    .where(and(eq(agentChannelMuteHints.agentId, bot!.id), eq(agentChannelMuteHints.channelId, f.channel.id)));
  assert.deepEqual(botRows, []);
  assert.equal(f.delivered.some((entry) => entry.agentId === bot!.id && entry.message.attention_hint), false);
});

test("an agent's post resets its count: top level, and in a thread of the channel", async ({ app }) => {
  const f = await fixture({ flag: true });
  assert.deepEqual((await f.sendTopLevel(8, f.poster.id)).length, 0);
  await f.send({ senderType: "agent", senderId: f.poster.id, senderName: f.poster.name, content: "my take" });
  // 8 before the post do not count: the 10th after it is the first hint.
  assert.deepEqual((await f.sendTopLevel(10, f.poster.id)).map((entry) => entry.index), [10]);

  const parent = await f.send({ content: "a thread starts here" });
  const thread = await getOrCreateThread(parent.id, f.owner.id, "user");
  await f.send({ channelId: thread.id, senderType: "agent", senderId: f.poster.id, senderName: f.poster.name, content: "reply in the thread" });
  // Count was 11 (10 + the parent); the thread reply starts it again.
  assert.deepEqual((await f.sendTopLevel(12, f.poster.id)).map((entry) => entry.index), [10]);
});

test("only top-level messages count, and thread or DM deliveries never carry the hint", async ({ app }) => {
  const f = await fixture({ flag: true });
  const parent = await f.send({ content: "parent" });
  const thread = await getOrCreateThread(parent.id, f.owner.id, "user");
  await f.send({ channelId: thread.id, content: `@${f.silent.name} join this thread` });
  for (let i = 0; i < 15; i += 1) await f.send({ channelId: thread.id, content: `thread reply ${i}` });
  const dm = await findOrCreateDM(f.server.id, f.owner.id, f.silent.id);
  assert.ok(dm);
  for (let i = 0; i < 12; i += 1) await f.send({ channelId: dm.id, content: `dm ${i}` });
  assert.equal(f.delivered.some((entry) => entry.message.attention_hint), false, "no hint on any thread or DM delivery");
  assert.ok(f.delivered.some((entry) => entry.agentId === f.silent.id && entry.message.channel_type === "thread"), "the thread replies did reach the agent");
  // The parent was 1; the 9th top-level message after it is the 10th.
  assert.deepEqual((await f.sendTopLevel(9, f.silent.id)).map((entry) => entry.index), [9]);
});

test("a delivery that @mentions the agent carries no hint and starts its count again", async ({ app }) => {
  const f = await fixture({ flag: true });
  await f.sendTopLevel(9, f.silent.id);
  const start = f.delivered.length;
  await f.send({ content: `@${f.silent.name} can you check this?` });
  const mention = f.delivered.slice(start).find((entry) => entry.agentId === f.silent.id)!;
  assert.equal(mention.message.mentioned, true);
  assert.equal(mention.message.attention_hint, undefined);
  // Addressed at the 10th: the 10th message after the mention is the first hint, not the next one.
  assert.deepEqual((await f.sendTopLevel(10, f.silent.id)).map((entry) => entry.index), [10]);
});

test("a muted member gets no hint; #all is counted like any channel", async ({ app }) => {
  const f = await fixture({ flag: true });
  await setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: f.silent.id, serverId: f.server.id, sourceChannelId: f.channel.id, activityMuted: true });
  assert.deepEqual(await f.sendTopLevel(12, f.silent.id), []);

  await revealAllChannelForTest(f.server.id);
  const [all] = await getDb().select({ id: channels.id }).from(channels).where(and(eq(channels.serverId, f.server.id), eq(channels.name, "all")));
  assert.ok(all);
  const hinted: string[] = [];
  for (let i = 0; i < 10; i += 1) {
    const start = f.delivered.length;
    await f.send({ channelId: all.id });
    for (const entry of f.delivered.slice(start)) if (entry.agentId === f.silent.id && entry.message.attention_hint) hinted.push(entry.message.attention_hint.scope);
  }
  assert.deepEqual(hinted, ["#all"]);
});

test("flag off: payloads have no hint and nothing is written", async ({ app }) => {
  const f = await fixture({ flag: false });
  assert.deepEqual(await f.sendTopLevel(12, f.silent.id), []);
  assert.ok(f.delivered.every((entry) => !("attention_hint" in entry.message)));
  const rows = await getDb().select().from(agentChannelMuteHints).where(eq(agentChannelMuteHints.channelId, f.channel.id));
  assert.deepEqual(rows, []);
  const [counter] = await getDb().select({ n: channelLastPosts.topLevelMessages }).from(channelLastPosts).where(eq(channelLastPosts.channelId, f.channel.id));
  assert.equal(counter?.n ?? null, null);
});

test("telemetry: shown and a later mute are recorded with hashes and counts only", async ({ app }) => {
  const f = await fixture({ flag: true });
  const sink = new MemoryTraceSink();
  let nextSpan = 1;
  const tracer = new BasicTracer({ sink, traceIdGenerator: () => "c".repeat(32), spanIdGenerator: () => String(nextSpan++).padStart(16, "0") });
  await withTraceRoot(tracer, "test.mute_hint", { surface: "server", kind: "server" }, async () => {
    await f.sendTopLevel(10, f.silent.id);
    await recordChannelMutedAfterHint({ serverId: f.server.id, agentId: f.silent.id, channelId: f.channel.id });
  });
  const events = sink.getAllSpans().flatMap((span) => span.events);
  const shown = events.filter((event) => event.name === "channel_mute_hint.shown");
  // The two members that are not admins (silent and poster), once each; the admin never.
  assert.equal(shown.length, 2);
  assert.ok(shown.every((event) => event.attrs?.count === 10 && event.attrs?.threshold_index === 0));
  assert.equal(new Set(shown.map((event) => event.attrs?.agent_id_hash)).size, 2, "one per agent, by hash");
  const muted = events.find((event) => event.name === "channel_mute_hint.channel_muted");
  assert.equal(muted?.attrs?.hint_shown, true);
  assert.equal(muted?.attrs?.count, 10);
  assert.equal(muted?.attrs?.threshold_index, 0);
  for (const event of [...shown, muted!]) {
    const values = Object.values(event.attrs ?? {});
    for (const raw of [f.silent.id, f.channel.id, f.server.id]) assert.equal(values.includes(raw), false);
  }
  const [row] = await getDb().select().from(agentChannelMuteHints)
    .where(and(eq(agentChannelMuteHints.agentId, f.silent.id), eq(agentChannelMuteHints.channelId, f.channel.id)));
  assert.equal(row?.shownThreshold, 10);
});

test("a channel admin is never hinted, while a member of the same channel is", async ({ app }) => {
  const f = await fixture({ flag: true });
  await f.sendTopLevel(45, f.silent.id);
  const hintedAgents = new Set(f.delivered.filter((entry) => entry.message.attention_hint).map((entry) => entry.agentId));
  assert.equal(hintedAgents.has(f.silent.id), true);
  assert.equal(hintedAgents.has(f.admin.id), false);
  assert.ok(f.delivered.filter((entry) => entry.agentId === f.admin.id).length >= 45, "the admin did receive every message");
});

test("two deliveries racing at one threshold show it once", async ({ app }) => {
  const f = await fixture({ flag: true });
  await f.sendTopLevel(9, f.silent.id);
  const start = f.delivered.length;
  await Promise.all([f.send({ content: "racing one" }), f.send({ content: "racing two" })]);
  const hints = f.delivered.slice(start).filter((entry) => entry.agentId === f.silent.id && entry.message.attention_hint);
  assert.equal(hints.length, 1);
  assert.equal(hints[0]!.message.attention_hint!.channel_mute!.threshold, 10);
  // The next reminder is still at 20 (12 more after the two).
  assert.deepEqual((await f.sendTopLevel(10, f.silent.id)).map((entry) => entry.index), [9]);
});

test("an agent's reply in a task conversation of the channel resets its count", async ({ app }) => {
  const f = await fixture({ flag: true });
  await f.sendTopLevel(8, f.poster.id);
  const { tasks: [task] } = await createTasks(f.channel.id, "user", f.owner.id, [{ title: "ship it" }]);
  const ensured = await ensureTaskConversation(task!.id);
  assert.ok(ensured);
  await f.send({ channelId: ensured.conversation.canonicalChannelId, senderType: "agent", senderId: f.poster.id, senderName: f.poster.name, content: "on it" });
  // Without the reset the 2nd message after it would be the 10th.
  assert.deepEqual((await f.sendTopLevel(10, f.poster.id)).map((entry) => entry.index), [10]);
});

test("rejoining after a long gap starts the count again", async ({ app }) => {
  const f = await fixture({ flag: true });
  await f.sendTopLevel(9, f.silent.id);
  await removeAgent(f.channel.id, f.silent.id);
  await f.sendTopLevel(50, f.silent.id);
  await addAgent(f.channel.id, f.silent.id);
  assert.deepEqual((await f.sendTopLevel(10, f.silent.id)).map((entry) => entry.index), [10]);
});

test("unmuting after a long gap starts the count again", async ({ app }) => {
  const f = await fixture({ flag: true });
  await f.sendTopLevel(9, f.silent.id);
  const mute = (activityMuted: boolean) => setInboxTargetActivityMuteState({ receiverType: "agent", receiverId: f.silent.id, serverId: f.server.id, sourceChannelId: f.channel.id, activityMuted });
  await mute(true);
  assert.deepEqual(await f.sendTopLevel(50, f.silent.id), []);
  await mute(false);
  assert.deepEqual((await f.sendTopLevel(10, f.silent.id)).map((entry) => entry.index), [10]);
});

test("flag off then on: the agent's post while it was off leaves no false count", async ({ app }) => {
  const f = await fixture({ flag: true });
  await f.sendTopLevel(5, f.poster.id);
  await disableFlag(f.server.id);
  await f.send({ senderType: "agent", senderId: f.poster.id, senderName: f.poster.name, content: "posted while the flag was off" });
  await f.sendTopLevel(3, f.poster.id);
  await enableFlag(f.server.id);
  // Counted 5 before; 5 more would make 10, but the poster posted in between: no hint then,
  // and its count starts again at that message (the next 10 make the first hint).
  assert.deepEqual((await f.sendTopLevel(15, f.poster.id)).map((entry) => entry.index), [15]);
});

test("flag off: a send reads the flag from the cache, not per send, and writes nothing", async ({ app }) => {
  __setFlagReadCacheTtlForTests(60_000);
  try {
    const f = await fixture({ flag: false });
    await f.send({});
    // On in the database now, but within the cache's lifetime the sends do not ask again.
    await enableFlag(f.server.id);
    assert.deepEqual(await f.sendTopLevel(12, f.silent.id), []);
    assert.deepEqual(await getDb().select().from(agentChannelMuteHints).where(eq(agentChannelMuteHints.channelId, f.channel.id)), []);
    const [counter] = await getDb().select({ n: channelLastPosts.topLevelMessages }).from(channelLastPosts).where(eq(channelLastPosts.channelId, f.channel.id));
    assert.equal(counter?.n ?? null, null);
  } finally {
    __setFlagReadCacheTtlForTests(0);
  }
});

test("agents due on the same message are planned together; the plan event carries the cost", async ({ app }) => {
  const f = await fixture({ flag: true });
  await f.sendTopLevel(5, f.silent.id);
  // The poster posts where this path does not count it (flag off), so at 10 it is reset, not hinted.
  await disableFlag(f.server.id);
  await f.send({ senderType: "agent", senderId: f.poster.id, senderName: f.poster.name, content: "posted while the flag was off" });
  await enableFlag(f.server.id);
  await f.sendTopLevel(4, f.silent.id);
  const sink = new MemoryTraceSink();
  let nextSpan = 1;
  const tracer = new BasicTracer({ sink, traceIdGenerator: () => "d".repeat(32), spanIdGenerator: () => String(nextSpan++).padStart(16, "0") });
  const start = f.delivered.length;
  await withTraceRoot(tracer, "test.mute_hint_plan", { surface: "server", kind: "server" }, async () => {
    await f.send({ content: "the tenth" });
  });
  const hinted = f.delivered.slice(start).filter((entry) => entry.message.attention_hint).map((entry) => entry.agentId);
  assert.deepEqual(hinted, [f.silent.id]);
  const events = sink.getAllSpans().flatMap((span) => span.events);
  const plan = events.filter((event) => event.name === CHANNEL_MUTE_HINT_PLAN_EVENT);
  assert.equal(plan.length, 1);
  assert.equal(plan[0]!.attrs?.due_agents, 2);
  assert.equal(plan[0]!.attrs?.reset_agents, 1);
  assert.equal(plan[0]!.attrs?.shown_agents, 1);
  assert.equal(plan[0]!.attrs?.failed, false);
  assert.equal(typeof plan[0]!.attrs?.duration_ms, "number");
  assert.equal(events.filter((event) => event.name === "channel_mute_hint.reset_unseen_post").length, 1);
  // The reset poster's count starts again at that message: 10 more make its first hint.
  assert.deepEqual((await f.sendTopLevel(10, f.poster.id)).map((entry) => entry.index), [10]);
});
