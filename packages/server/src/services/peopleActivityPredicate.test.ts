// Step 2c (#proj-notification:#5, raft-design #1440; Tenny's one-predicate
// condition): THE people predicate, `counts_unread AND NOT quiet_for_people
// AND NOT agent_only` (not a noise subtype) plus the person's own message and a
// personal mention of them. Pins
//   - its semantics on real rows, including the mention exception;
//   - parity of the Postgres SQL (peopleActivityMessageSql,
//     messageCountsAsUnreadActivitySql) with the shared TypeScript the web
//     live path uses (peopleActivityRowMessage, messageCountsAsUnreadActivity),
//     row by row: the RisingWave people views' shared fragment is to be checked
//     against the same table (Ray);
//   - the row rule for thread, channel and DM rows (#proj-raft-ui:#319: one
//     quiet-line rule for every row): peopleRowMovingMessageSql = shared
//     peopleRowMessageMoves, every message except a quiet line not for them;
//     with people_activity_rows_v0 on (`fullRule`, #proj-raft-ui:#321) the
//     whole people predicate, in SQL and TypeScript alike;
//   - that an agent's reads never read quiet_for_people;
//   - the writer: written once at insert from the registry, only where the
//     write gate task_lines_quiet_for_people_v0 is on (system_messages_history_only
//     alone does not), never for task.assignment_receipt;
//   - the CHECK: quiet_for_people is never true with agent_only.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";
import {
  messageCountsAsUnreadActivity,
  peopleActivityRowMessage,
  peopleRowMessageMoves,
  SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY,
  TASK_LINES_QUIET_FOR_PEOPLE_FEATURE_FLAG_KEY,
} from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { channelHumans, channels, featureFlagRules, messageMentions, messages, serverMembers, servers, users } from "../db/schema";
import { withChannelDelivery } from "../test/orchestratorStub";
import { clearFlagReadCache } from "./featureFlagReadCache";
import { messageCountsAsUnreadActivitySql, peopleActivityMessageSql, peopleRowMovingMessageSql } from "./inboxUnreadEligibility";
import { broadcastSystemMessage, createMessage, persistPreparedSystemMessage, prepareSystemMessageForOrderedDelivery } from "./messageService";

async function seed(suffix: string) {
  const db = getDb();
  const [viewer] = await db.insert(users).values({ email: `pq-viewer-${suffix}@slock.test`, name: `pq-viewer-${suffix}`, passwordHash: "x", emailVerified: true }).returning();
  const [other] = await db.insert(users).values({ email: `pq-other-${suffix}@slock.test`, name: `pq-other-${suffix}`, passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "People Quiet", slug: `people-quiet-${suffix}`, ownerId: viewer!.id }).returning();
  await db.insert(serverMembers).values([
    { serverId: server!.id, userId: viewer!.id, role: "owner" },
    { serverId: server!.id, userId: other!.id, role: "member" },
  ]);
  const [channel] = await db.insert(channels).values({ serverId: server!.id, name: `pq-${suffix}`, type: "channel" }).returning();
  await db.insert(channelHumans).values([{ channelId: channel!.id, userId: viewer!.id }, { channelId: channel!.id, userId: other!.id }]);
  return { viewer: viewer!, other: other!, server: server!, channel: channel! };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

/** One row of the table: how it is written, and what the people predicate says for the viewer. */
type Case = {
  name: string;
  row: Partial<typeof messages.$inferInsert>;
  mention?: "viewer" | "other" | "viewer-not-notifiable";
  /** peopleActivityMessageSql for the viewer: moves / previews / revives the viewer's row. */
  peopleActivity: boolean;
  /**
   * peopleRowMovingMessageSql for the viewer: moves / previews / revives the
   * viewer's thread, channel or DM row (#319). Default true; false only for a
   * quiet line that is not activity for them.
   */
  rowMoves?: boolean;
  /** messageCountsAsUnreadActivitySql "user": the kind counts as a person's unread. */
  peopleKind: boolean;
  /** messageCountsAsUnreadActivitySql "agent": never reads quiet_for_people. */
  agentKind: boolean;
};

function cases(f: Fixture): Case[] {
  const system = (systemSubtype: string, extra: Partial<typeof messages.$inferInsert> = {}) => ({
    senderType: "user" as const, senderId: "system", messageType: "system" as const, systemSubtype, ...extra,
  });
  return [
    { name: "someone else's chat", row: { senderType: "user", senderId: f.other.id }, peopleActivity: true, peopleKind: true, agentKind: true },
    { name: "the viewer's own chat", row: { senderType: "user", senderId: f.viewer.id }, peopleActivity: true, peopleKind: true, agentKind: true },
    { name: "a task line written before the column / flag off", row: system("task.lifecycle_thread"), peopleActivity: true, peopleKind: true, agentKind: true },
    { name: "a quiet task line", rowMoves: false, row: system("task.lifecycle_thread", { quietForPeople: true }), peopleActivity: false, peopleKind: false, agentKind: true },
    { name: "a quiet created summary", rowMoves: false, row: system("task.created_summary", { quietForPeople: true }), peopleActivity: false, peopleKind: false, agentKind: true },
    { name: "a quiet task line that mentions the viewer", row: system("task.lifecycle_thread", { quietForPeople: true }), mention: "viewer", peopleActivity: true, peopleKind: false, agentKind: true },
    { name: "a quiet task line that mentions someone else", rowMoves: false, row: system("task.lifecycle_thread", { quietForPeople: true }), mention: "other", peopleActivity: false, peopleKind: false, agentKind: true },
    { name: "a quiet task line with a non-notifying mention of the viewer", rowMoves: false, row: system("task.lifecycle_thread", { quietForPeople: true }), mention: "viewer-not-notifiable", peopleActivity: false, peopleKind: false, agentKind: true },
    { name: "a history-only notice (counts_unread=false)", row: system("channel.rename", { countsUnread: false }), peopleActivity: false, peopleKind: false, agentKind: false },
    { name: "a history-only notice that mentions the viewer (its subject)", row: system("channel.human_membership", { countsUnread: false }), mention: "viewer", peopleActivity: true, peopleKind: false, agentKind: false },
    { name: "an agents-only line", row: system("agent.server_role_hint", { agentOnly: true }), peopleActivity: false, peopleKind: false, agentKind: true },
    { name: "a noise subtype", row: system("task.deleted_summary"), peopleActivity: false, peopleKind: false, agentKind: false },
    { name: "a self-unfollow noise line", row: system("channel.self_unfollow_thread"), peopleActivity: false, peopleKind: false, agentKind: false },
  ];
}

test("the people predicate: semantics on real rows, and Postgres SQL = shared TypeScript row by row", async ({ db: _db }) => {
  const f = await seed("matrix");
  const db = getDb();
  const table = cases(f);
  const ids: string[] = [];
  for (const c of table) {
    const [row] = await db.insert(messages).values({ channelId: f.channel.id, content: c.name, ...c.row } as typeof messages.$inferInsert).returning();
    ids.push(row!.id);
    if (c.mention) {
      const target = c.mention === "other" ? f.other : f.viewer;
      await db.insert(messageMentions).values({
        messageId: row!.id, messageSeq: row!.seq, serverId: f.server.id, channelId: f.channel.id,
        targetType: "user", targetId: target.id, handleAtSendTime: target.name,
        notifiableAtSend: c.mention !== "viewer-not-notifiable",
      });
    }
  }

  const result = await db.execute(sql`
    SELECT m.id::text AS id,
      ${peopleActivityMessageSql(sql`m`, f.viewer.id)} AS people_activity,
      ${peopleRowMovingMessageSql(sql`m`, f.viewer.id, false)} AS row_moves,
      ${peopleRowMovingMessageSql(sql`m`, f.viewer.id, true)} AS row_moves_full,
      ${messageCountsAsUnreadActivitySql(sql`m`, "user")} AS people_kind,
      ${messageCountsAsUnreadActivitySql(sql`m`, "agent")} AS agent_kind
    FROM messages m
    WHERE m.channel_id = ${f.channel.id}
  `);
  const byId = new Map((result.rows as Array<{ id: string; people_activity: boolean; row_moves: boolean; row_moves_full: boolean; people_kind: boolean; agent_kind: boolean }>).map((r) => [r.id, r]));

  for (const [index, c] of table.entries()) {
    const got = byId.get(ids[index]!)!;
    assert.equal(got.people_activity, c.peopleActivity, `SQL people activity: ${c.name}`);
    assert.equal(got.row_moves, c.rowMoves ?? true, `SQL thread/channel row moves: ${c.name}`);
    // people_activity_rows_v0 on (#321): thread, channel and DM rows take the whole people predicate.
    assert.equal(got.row_moves_full, c.peopleActivity, `SQL thread/channel row moves, flag on: ${c.name}`);
    assert.equal(got.people_kind, c.peopleKind, `SQL people kind: ${c.name}`);
    assert.equal(got.agent_kind, c.agentKind, `SQL agent kind: ${c.name}`);

    // The shared TypeScript, on the same row as message:new carries it.
    const [stored] = await db.select().from(messages).where(eq(messages.id, ids[index]!));
    const mentions = (await db.select().from(messageMentions).where(eq(messageMentions.messageId, ids[index]!)))
      // A live event's mentions are the ones that notify.
      .filter((mention) => mention.notifiableAtSend || mention.notifiedAt != null)
      .map((mention) => ({ type: mention.targetType, id: mention.targetId }));
    const live = { ...stored!, mentions };
    assert.equal(peopleActivityRowMessage(live, f.viewer.id), c.peopleActivity, `TS people activity: ${c.name}`);
    for (const rowKind of ["thread", "channel", "dm"] as const) {
      assert.equal(peopleRowMessageMoves(live, f.viewer.id, rowKind, false), c.rowMoves ?? true, `TS ${rowKind} row moves: ${c.name}`);
      assert.equal(peopleRowMessageMoves(live, f.viewer.id, rowKind, true), c.peopleActivity, `TS ${rowKind} row moves, flag on: ${c.name}`);
    }
    for (const fullRule of [false, true]) {
      assert.equal(peopleRowMessageMoves(live, f.viewer.id, "task", fullRule), c.peopleActivity, `TS task row moves (fullRule ${fullRule}): ${c.name}`);
    }
    assert.equal(messageCountsAsUnreadActivity(live, "user"), c.peopleKind, `TS people kind: ${c.name}`);
    assert.equal(messageCountsAsUnreadActivity(live, "agent"), c.agentKind, `TS agent kind: ${c.name}`);
  }
});

test("CHECK: quiet_for_people is never true with agent_only", async ({ db: _db }) => {
  const f = await seed("check");
  await assert.rejects(
    getDb().insert(messages).values({
      channelId: f.channel.id, senderType: "user", senderId: "system", messageType: "system", content: "both",
      systemSubtype: "agent.server_role_hint", agentOnly: true, quietForPeople: true,
    }),
    (err: unknown) => JSON.stringify(err, Object.getOwnPropertyNames(err)).includes("messages_quiet_for_people_not_agent_only"),
  );
  const [row] = await getDb().insert(messages).values({
    channelId: f.channel.id, senderType: "user", senderId: "system", messageType: "system", content: "quiet only",
    systemSubtype: "task.lifecycle_thread", quietForPeople: true,
  }).returning();
  assert.equal(row!.quietForPeople, true);
  await assert.rejects(
    getDb().update(messages).set({ agentOnly: true }).where(eq(messages.id, row!.id)),
    (err: unknown) => JSON.stringify(err, Object.getOwnPropertyNames(err)).includes("messages_quiet_for_people_not_agent_only"),
  );
});

test("writer: people-quiet task kinds are written quiet only where the write gate is on; never the assignment receipt or a chat message", async ({ db: _db }) => {
  const f = await seed("writer");
  const orchestrator = withChannelDelivery({ deliverMessage: async () => ({ status: "queued" }) }) as any;
  // Every socket event the broadcast emits, to check the live payload carries the column.
  const emitted: Array<{ event: string; payload: any }> = [];
  const roomChain = { in() { return roomChain; }, socketsJoin() {} };
  const capturingIo = { to() { return { emit(event: string, payload: unknown) { emitted.push({ event, payload }); } }; }, in() { return roomChain; } } as any;
  const write = (producer: "task.lifecycle_thread" | "task.created_summary" | "task.converted_summary" | "task.assignment_receipt") =>
    broadcastSystemMessage(capturingIo, orchestrator, f.channel.id, `${producer} line`, {
      inboxFactPolicy: { mode: "record", producer, reason: "test", causalActor: { type: "user", id: f.viewer.id } },
    } as any);
  const stored = async (id: string) => (await getDb().select({ q: messages.quietForPeople, c: messages.countsUnread }).from(messages).where(eq(messages.id, id)))[0]!;

  // Flag off (no allow rule): nothing is quiet.
  for (const producer of ["task.lifecycle_thread", "task.created_summary", "task.converted_summary"] as const) {
    assert.deepEqual(await stored((await write(producer)).id), { q: false, c: true }, `${producer}, flag off`);
  }

  // system_messages_history_only (already on for some servers) does not write
  // true: only the write gate task_lines_quiet_for_people_v0 does, off until
  // the RisingWave people views read the column.
  await getDb().insert(featureFlagRules).values({
    flagKey: SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [f.server.id],
  });
  // The flag read is cached per process; a new rule is read once the cache is cleared.
  clearFlagReadCache();
  for (const producer of ["task.lifecycle_thread", "task.created_summary", "task.converted_summary"] as const) {
    assert.deepEqual(await stored((await write(producer)).id), { q: false, c: true }, `${producer}, history-only on, gate off`);
  }
  await getDb().insert(featureFlagRules).values({
    flagKey: TASK_LINES_QUIET_FOR_PEOPLE_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [f.server.id],
  });
  clearFlagReadCache();
  for (const producer of ["task.lifecycle_thread", "task.created_summary", "task.converted_summary"] as const) {
    const line = await write(producer);
    assert.deepEqual(await stored(line.id), { q: true, c: true }, `${producer}, flag on: quiet for people, still counts for agents`);
    // The live path learns it as it learns countsUnread: an additive field on message:new.
    const live = emitted.filter((e) => e.event === "message:new" && e.payload?.id === line.id);
    assert.ok(live.length > 0, `${producer}: message:new emitted`);
    for (const e of live) {
      assert.equal(e.payload.quietForPeople, true, `${producer}: message:new carries quietForPeople`);
      assert.equal(e.payload.countsUnread, true);
    }
  }
  assert.deepEqual(await stored((await write("task.assignment_receipt")).id), { q: false, c: true }, "the assignment receipt is not quiet");

  // A chat message is never quiet, even when a caller passes the field.
  const chat = await createMessage(f.channel.id, "user", f.viewer.id, "hello", "chat", undefined, { systemSubtype: "task.lifecycle_thread", quietForPeople: true });
  assert.equal(chat.quietForPeople, false);
  // The ordered-delivery path writes no people-quiet kind.
  const prepared = await prepareSystemMessageForOrderedDelivery(f.channel.id, "prepared", "people-quiet-prepared", { systemSubtype: "app.agent_reminder" });
  assert.equal(prepared.quietForPeople, false);
  assert.equal((await persistPreparedSystemMessage(prepared)).message.quietForPeople, false);
});
