import assert from "node:assert/strict";
import { asServerId } from "@botiverse/raft-shared";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { channelHumans, channels, messages, tasks } from "../db/schema";
import { dbTest } from "../test/integration/dbTest";
import { createMessage } from "./messageService";
import { loadVoiceDictationHints, resetVoiceDictationContextCacheForTests } from "./voiceDictationContext";

// #triage:#661 (Tenny's v1.42.0 review, L2): the 60 s hints cache must not
// send the speech service a message the reader can no longer read: deleted,
// edited, or aged past the plan's history cutoff. A hit with nothing changed
// is still served from the cache.
dbTest("dictation hints: a cache hit is served only while its quoted messages are unchanged and inside the history window", async ({ db, seed }) => {
  resetVoiceDictationContextCacheForTests();
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const kept = await createMessage(channel.id, "user", owner.id, "KeptLine about the launch");
  const doomed = await createMessage(channel.id, "user", owner.id, "DoomedLine about the merger");
  const purged = await createMessage(channel.id, "user", owner.id, "PurgedLine about the audit");
  const nowMs = Date.now();
  const load = (plan: "founder" | "free" = "founder") => loadVoiceDictationHints({
    serverId: asServerId(server.id), userId: owner.id, channelId: channel.id, plan, nowMs,
  });

  const first = await load();
  assert.ok(first.context?.text?.includes("DoomedLine"), first.context?.text);
  const again = await load();
  assert.equal(again.cached, true, "nothing changed: served from the cache");

  // Deleted (soft, as a retract does) on any replica: rebuilt, the line is gone.
  await db.update(messages).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(messages.id, doomed.id));
  const afterDelete = await load();
  assert.notEqual(afterDelete.cached, true);
  assert.ok(!afterDelete.context?.text?.includes("DoomedLine"), afterDelete.context?.text);
  assert.ok(afterDelete.context?.text?.includes("KeptLine"));

  // Hard-deleted (a purge): rebuilt too.
  assert.equal((await load()).cached, true);
  await db.delete(messages).where(eq(messages.id, purged.id));
  const afterPurge = await load();
  assert.notEqual(afterPurge.cached, true);
  assert.ok(!afterPurge.context?.text?.includes("PurgedLine"), afterPurge.context?.text);

  // Edited: rebuilt with the new text.
  assert.equal((await load()).cached, true);
  await db.update(messages).set({ content: "RevisedLine about the launch", updatedAt: new Date(Date.now() + 1_000) }).where(eq(messages.id, kept.id));
  const afterEdit = await load();
  assert.notEqual(afterEdit.cached, true);
  assert.ok(afterEdit.context?.text?.includes("RevisedLine"), afterEdit.context?.text);
  assert.ok(!afterEdit.context?.text?.includes("KeptLine"));

  // Aged past the history cutoff (here: the plan's cutoff now covers it): rebuilt without it.
  await db.update(messages).set({ createdAt: new Date("2015-01-01T00:00:00Z") }).where(eq(messages.id, kept.id));
  resetVoiceDictationContextCacheForTests();
  assert.ok((await load()).context?.text?.includes("RevisedLine"), "no cutoff on a paid plan");
  const aged = await load("free");
  assert.notEqual(aged.cached, true);
  assert.ok(!aged.context?.text?.includes("RevisedLine"), aged.context?.text);
});

// A thread's root message is quoted too (#17188): deleting it drops it from the next hint.
dbTest("dictation hints: a deleted thread root is not served from the cache", async ({ db, seed }) => {
  resetVoiceDictationContextCacheForTests();
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const root = await createMessage(channel.id, "user", owner.id, "RootLine about the outage");
  const threadId = randomUUID();
  await db.insert(channels).values({ id: threadId, serverId: server.id, name: `thread-${threadId.slice(0, 8)}`, type: "thread", parentMessageId: root.id });
  await createMessage(threadId, "user", owner.id, "ReplyLine in the thread");
  const load = () => loadVoiceDictationHints({
    serverId: asServerId(server.id), userId: owner.id, channelId: threadId, plan: "founder", nowMs: Date.now(),
  });

  assert.ok((await load()).context?.text?.includes("RootLine"));
  assert.equal((await load()).cached, true);
  await db.update(messages).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(messages.id, root.id));
  const afterDelete = await load();
  assert.notEqual(afterDelete.cached, true);
  assert.ok(!afterDelete.context?.text?.includes("RootLine"), afterDelete.context?.text);
  assert.ok(afterDelete.context?.text?.includes("ReplyLine"));
});

// A task's source message from another channel is quoted only while the reader
// can see that channel: losing access to it rebuilds the hints without it.
dbTest("dictation hints: a task source from another channel is not served once the reader loses that channel", async ({ db, seed }) => {
  resetVoiceDictationContextCacheForTests();
  const owner = await seed.human(), member = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  const board = await seed.channel({ server, members: [owner, member] });
  const source = await seed.channel({ server, members: [owner, member], visibility: "private" });
  const sourceMessage = await createMessage(source.id, "user", owner.id, "SourceLine from the private room");
  const taskId = randomUUID();
  await db.insert(tasks).values({
    id: taskId, channelId: board.id, taskNumber: 1, title: "Follow up", status: "in_progress",
    sourceMessageId: sourceMessage.id, createdByType: "user", createdById: owner.id,
  });
  const taskChannelId = randomUUID();
  await db.insert(channels).values({ id: taskChannelId, serverId: server.id, name: "task-1", type: "task", parentChannelId: board.id, taskId });
  const load = () => loadVoiceDictationHints({
    serverId: asServerId(server.id), userId: member.id, channelId: taskChannelId, plan: "founder", nowMs: Date.now(),
  });

  assert.ok((await load()).context?.text?.includes("SourceLine"), "the source is quoted while visible");
  assert.equal((await load()).cached, true);
  await db.delete(channelHumans).where(and(eq(channelHumans.channelId, source.id), eq(channelHumans.userId, member.id)));
  const afterLeave = await load();
  assert.notEqual(afterLeave.cached, true);
  assert.ok(!afterLeave.context?.text?.includes("SourceLine"), afterLeave.context?.text);
});

// #wg-call:#9, #wg-call:#19: draftBefore, draftAfter, and contactHints must
// NEVER enter contextCache or mutate cached objects, and vocabulary priority
// must still rank contactHints ahead of remaining channel members on a cache hit.
dbTest("dictation hints: draftBefore, draftAfter, and contactHints are never cached and keep priority on cache hits", async ({ seed }) => {
  resetVoiceDictationContextCacheForTests();
  const owner = await seed.human();
  const extraMembers = await Promise.all(Array.from({ length: 5 }, () => seed.human()));
  const server = await seed.server({ owner, members: extraMembers });
  const channel = await seed.channel({ server, members: [owner, ...extraMembers] });
  await createMessage(channel.id, "user", owner.id, "Discussing voice dictation context");
  const nowMs = Date.now();

  const first = await loadVoiceDictationHints({
    serverId: asServerId(server.id),
    userId: owner.id,
    channelId: channel.id,
    plan: "founder",
    nowMs,
    draftBefore: "PRIVATE_DRAFT_REQUEST_ONE",
    draftAfter: "\nPRIVATE_AFTER_REQUEST_ONE",
    contactHints: ["CallerHintOne"],
  });
  assert.notEqual(first.cached, true);
  assert.equal(first.context?.draft_before, "PRIVATE_DRAFT_REQUEST_ONE");
  assert.equal(first.context?.draft_after, "\nPRIVATE_AFTER_REQUEST_ONE");
  assert.deepEqual(first.context?.contact_hints, ["CallerHintOne"]);
  assert.equal(first.hot.CallerHintOne, 4);

  // Cache hit without caller hints: zero trace of request 1's draftBefore, draftAfter, or contactHints.
  const second = await loadVoiceDictationHints({
    serverId: asServerId(server.id),
    userId: owner.id,
    channelId: channel.id,
    plan: "founder",
    nowMs: nowMs + 1_000,
  });
  assert.equal(second.cached, true);
  assert.equal(second.context?.draft_before, undefined);
  assert.equal(second.context?.draft_after, undefined);
  assert.equal(second.context?.contact_hints, undefined);
  assert.equal(second.hot.CallerHintOne, undefined);
  assert.equal(second.context?.terms?.includes("CallerHintOne"), false);

  // Cache hit with DIFFERENT caller hints: fresh objects, no request 1 leakage,
  // and CallerHintTwo ranks ahead of non-speaking remaining channel members.
  const third = await loadVoiceDictationHints({
    serverId: asServerId(server.id),
    userId: owner.id,
    channelId: channel.id,
    plan: "founder",
    nowMs: nowMs + 2_000,
    draftBefore: "PRIVATE_DRAFT_REQUEST_THREE",
    draftAfter: "PRIVATE_AFTER_REQUEST_THREE",
    contactHints: ["CallerHintTwo"],
  });
  assert.equal(third.cached, true);
  assert.equal(third.context?.draft_before, "PRIVATE_DRAFT_REQUEST_THREE");
  assert.equal(third.context?.draft_after, "PRIVATE_AFTER_REQUEST_THREE");
  assert.deepEqual(third.context?.contact_hints, ["CallerHintTwo"]);
  assert.equal(third.hot.CallerHintTwo, 4);
  assert.equal(third.hot.CallerHintOne, undefined);
  const terms = third.context?.terms ?? [];
  const hintIdx = terms.indexOf("CallerHintTwo");
  const firstExtraMemberIdx = terms.indexOf(extraMembers[0]!.displayName ?? extraMembers[0]!.name);
  assert.ok(hintIdx >= 0, "contact hint must be in context.terms on cache hit");
  assert.ok(firstExtraMemberIdx > hintIdx, "contact hint must rank ahead of remaining channel members on cache hit");
  // Previous returned objects were never mutated.
  assert.equal(first.context?.draft_before, "PRIVATE_DRAFT_REQUEST_ONE");
  assert.equal(first.context?.draft_after, "\nPRIVATE_AFTER_REQUEST_ONE");
  assert.equal(first.hot.CallerHintTwo, undefined);
});

dbTest("dictation hints: personalTerms are never cached in contextCache so adds, deletes, and pauses take effect immediately on cache hits", async ({ seed }) => {
  resetVoiceDictationContextCacheForTests();
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  await createMessage(channel.id, "user", owner.id, "Testing personal dictionary cache isolation");
  const nowMs = Date.now();

  const first = await loadVoiceDictationHints({
    serverId: asServerId(server.id),
    userId: owner.id,
    channelId: channel.id,
    plan: "founder",
    nowMs,
    personalTerms: ["PersonalTermOne"],
  });
  assert.notEqual(first.cached, true);
  assert.equal(first.hot.PersonalTermOne, 4);
  assert.equal(first.context?.terms?.includes("PersonalTermOne"), true);

  // Cache hit after user deletes/pauses personal dictionary: immediately absent.
  const second = await loadVoiceDictationHints({
    serverId: asServerId(server.id),
    userId: owner.id,
    channelId: channel.id,
    plan: "founder",
    nowMs: nowMs + 1_000,
    personalTerms: [],
  });
  assert.equal(second.cached, true);
  assert.equal(second.hot.PersonalTermOne, undefined);
  assert.equal(second.context?.terms?.includes("PersonalTermOne"), false);

  // Cache hit with a newly added personal term: immediately present without mutating earlier results.
  const third = await loadVoiceDictationHints({
    serverId: asServerId(server.id),
    userId: owner.id,
    channelId: channel.id,
    plan: "founder",
    nowMs: nowMs + 2_000,
    personalTerms: ["PersonalTermTwo"],
  });
  assert.equal(third.cached, true);
  assert.equal(third.hot.PersonalTermTwo, 4);
  assert.equal(third.hot.PersonalTermOne, undefined);
  assert.equal(first.hot.PersonalTermTwo, undefined);
});
