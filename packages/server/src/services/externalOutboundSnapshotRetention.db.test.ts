// IM bridge outbound retention (#botiverse-raft-IM-bridge:#75): the message
// text in external_outbound_deliveries.render_snapshot is cleared 7 days after
// a final state (card messages: 21 days after sending), Slack and Feishu rows
// alike; non-final rows keep it; a cleared card original is no longer edited.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { messageCardMetadataAtSend } from "@botiverse/raft-shared";

import type { Database } from "../db/index";
import {
  externalCardEditAttempts,
  externalCardEditSyncs,
  externalDeliveryPartitions,
  externalOutboundDeliveries,
  messages,
} from "../db/schema";
import {
  externalOutboundRenderSnapshotClearedTotal,
  externalOutboundUnfinishedOldestAgeSeconds,
  externalOutboundUnfinishedOver30d,
} from "../metrics";
import { dbTest as test } from "../test/integration/dbTest";
import { card, seedSlackCardEditFixture, seedSlackCardEditPair, TEAM, CONVERSATION, updateCard } from "../test/slackCardEditFixture";
import {
  EXTERNAL_OUTBOUND_CARD_SNAPSHOT_RETENTION_MS,
  pruneExternalOutboundRenderSnapshots,
  RETAINED_SNAPSHOT_KEYS,
} from "./externalOutboundSnapshotRetention";
import { processExternalDeliveryPartitionHead } from "./externalDeliveryWorkerService";
import { processSlackCardEditSyncOnce } from "./slackCardEditWorkerService";
import { SLACK_BRIDGE_CREDENTIAL_LEASE_SCHEMA } from "./slackProviderAdapter";

const DAY_MS = 24 * 60 * 60_000;
const SECRET = "the quarterly numbers are 42";

type Pair = Awaited<ReturnType<typeof seedSlackCardEditPair>>;
type DeliveryState = "accepted" | "skipped" | "dead" | "quarantined" | "outcome_unknown";

/** A snapshot carrying text in every field that can hold it (the sweep does not validate the shape). */
function snapshotFor(pair: Pair, message: typeof messages.$inferSelect, provider: "slack" | "feishu") {
  return {
    schema: provider === "slack" ? "slack-bridge-render-snapshot.v5" : "feishu-bridge-render-snapshot.v1",
    sourceMessageId: message.id,
    sourceMessageSeq: message.seq,
    canonicalConversationId: pair.channel.id,
    level: "top_level",
    canonicalRootMessageId: null,
    sourcePermalink: `https://app.slock.ai/s/${pair.server.slug}/channel/${pair.channel.id}?msg=${message.id}`,
    senderType: "agent",
    senderId: pair.agent.id,
    authorName: "Hands",
    authorPresentation: { displayName: "Hands", fallbackKind: "agent", avatar: null },
    sanitizedText: `${SECRET} @Ada`,
    externalMentions: [{ handleSnapshot: "Ada", externalActorId: "U_ADA" }],
    ...(provider === "slack"
      ? {
        raftMentionSubstitutions: [{ kind: "user", handle: "Ada", token: "<@U_ADA>" }],
        attachments: [{ filename: "q3-numbers.xlsx", storageKey: "objects/q3" }],
      }
      : {
        feishuMentions: [{ externalActorId: "ou_ada", handle: "@Ada", start: 29, end: 33 }],
        attachments: [],
        unsyncedAttachmentCount: 1,
      }),
    bindingAuthority: {
      provider, environment: "test", appRegistrationId: pair.registration.id, installId: pair.install.id,
      workspaceId: TEAM, connectionEpoch: 1, bindingId: pair.binding.id, bindingEpoch: 1, memberRevision: 1,
      contextRevision: 1, privacyClass: pair.binding.privacyClass, raftChannelId: pair.channel.id, providerAuthorityId: TEAM,
      providerConversationId: CONVERSATION,
    },
    enqueueRuntimeRevision: "runtime-retention",
  };
}

/** Deliveries on the pair's queue, written with the partition tail in one transaction (its deferred check). */
async function seedDeliveries(pair: Pair, rows: Array<{
  state: DeliveryState; updatedAt: Date; provider?: "slack" | "feishu"; card?: boolean; sentAt?: Date;
}>) {
  const { db } = pair;
  const [partition] = await db.select().from(externalDeliveryPartitions)
    .where(eq(externalDeliveryPartitions.bindingId, pair.binding.id));
  let position = partition!.lastEnqueuedPosition;
  const out: Array<typeof externalOutboundDeliveries.$inferSelect> = [];
  for (const row of rows) {
    const sentAt = row.sentAt ?? row.updatedAt;
    const [message] = await db.insert(messages).values({
      channelId: pair.channel.id, senderType: "agent", senderId: pair.agent.id, content: SECRET, messageType: "chat",
      createdAt: sentAt,
      ...(row.card ? { actionMetadata: messageCardMetadataAtSend(card("Done"), sentAt) } : {}),
    }).returning();
    const provider = row.provider ?? "slack";
    position += 1;
    const attempted = row.state === "accepted" || row.state === "dead" || row.state === "outcome_unknown";
    const delivery = await db.transaction(async (tx) => {
      await tx.update(externalDeliveryPartitions).set({ lastEnqueuedPosition: position })
        .where(eq(externalDeliveryPartitions.bindingId, pair.binding.id));
      const [inserted] = await tx.insert(externalOutboundDeliveries).values({
        sourceMessageId: message!.id, bindingId: pair.binding.id, bindingEpoch: 1, partitionPosition: position,
        deliveryContractVersion: provider === "slack" ? "slack-bridge-delivery.v1" : "feishu-bridge-delivery.v1",
        enqueueRuntimeRevision: "runtime-retention",
        renderSnapshotSchema: provider === "slack" ? "slack-bridge-render-snapshot.v5" : "feishu-bridge-render-snapshot.v1",
        renderSnapshot: snapshotFor(pair, message!, provider),
        renderSnapshotDigest: createHash("sha256").update(message!.id).digest("hex"),
        reconciliationMarker: createHash("sha256").update(`marker:${message!.id}`).digest("base64url").slice(0, 43),
        state: row.state,
        ...(attempted ? { providerAttempts: 1, firstDispatchedAt: sentAt } : {}),
        ...(row.state === "accepted" ? { providerMessageId: `1793700000.${String(position).padStart(6, "0")}`, acceptedAt: sentAt } : {}),
        createdAt: sentAt,
        updatedAt: row.updatedAt,
      }).returning();
      return inserted!;
    });
    out.push(delivery);
  }
  // The queue's cursor passes the leading final rows, as the worker leaves them; it stops at the first unfinished one.
  const firstUnfinished = rows.findIndex((row) => row.state !== "accepted" && row.state !== "skipped");
  const passed = firstUnfinished === -1 ? out.length : firstUnfinished;
  if (passed > 0) {
    await db.update(externalDeliveryPartitions).set({ cursorPosition: out[passed - 1]!.partitionPosition })
      .where(eq(externalDeliveryPartitions.bindingId, pair.binding.id));
  }
  return out;
}

async function reread(db: Database, ids: string[]) {
  const rows = await db.select().from(externalOutboundDeliveries).where(inArray(externalOutboundDeliveries.id, ids));
  return new Map(rows.map((row) => [row.id, row]));
}

async function clearedCount(provider: string): Promise<number> {
  const metric = await externalOutboundRenderSnapshotClearedTotal.get();
  return metric.values.find((value) => value.labels.provider === provider)?.value ?? 0;
}

async function gauge(metric: typeof externalOutboundUnfinishedOver30d, labels: { provider: string; state: string }) {
  const values = (await metric.get()).values;
  return values.find((value) => value.labels.provider === labels.provider && value.labels.state === labels.state)?.value;
}

test("final rows keep their text for 7 days, then only non-text fields remain; non-final rows never lose it; reruns change nothing", async ({ db }) => {
  const pair = await seedSlackCardEditPair(db);
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const [recent, old, skipped, feishu, dead, quarantined, unknown] = await seedDeliveries(pair, [
    { state: "accepted", updatedAt: ago(6) },
    { state: "accepted", updatedAt: ago(8) },
    { state: "skipped", updatedAt: ago(30) },
    { state: "accepted", updatedAt: ago(8), provider: "feishu" },
    { state: "dead", updatedAt: ago(60) },
    { state: "quarantined", updatedAt: ago(60) },
    { state: "outcome_unknown", updatedAt: ago(60) },
  ]);
  const ids = [recent, old, skipped, dead, quarantined, unknown, feishu].map((row) => row!.id);
  const before = await reread(db, ids);
  const slackBefore = await clearedCount("slack");
  const feishuBefore = await clearedCount("feishu");

  const first = await pruneExternalOutboundRenderSnapshots({ db, now, pauseMs: 0 });
  assert.equal(first.cleared, 3);
  assert.equal(first.yielded, false);
  assert.equal(await clearedCount("slack") - slackBefore, 2);
  assert.equal(await clearedCount("feishu") - feishuBefore, 1);

  const after = await reread(db, ids);
  for (const kept of [recent, dead, quarantined, unknown]) {
    const row = after.get(kept!.id)!;
    assert.equal(row.renderSnapshotClearedAt, null, row.state);
    assert.deepEqual(row.renderSnapshot, before.get(kept!.id)!.renderSnapshot, row.state);
  }
  for (const cleared of [old, skipped, feishu]) {
    const row = after.get(cleared!.id)!;
    const was = before.get(cleared!.id)!;
    assert.equal(row.renderSnapshotClearedAt?.getTime(), now.getTime());
    assert.doesNotMatch(JSON.stringify(row.renderSnapshot), /quarterly|Ada|ou_ada|q3|Hands/u);
    assert.deepEqual(Object.keys(row.renderSnapshot).sort(), [...RETAINED_SNAPSHOT_KEYS].sort());
    for (const key of RETAINED_SNAPSHOT_KEYS) assert.deepEqual(row.renderSnapshot[key], was.renderSnapshot[key], key);
    // Everything outside the snapshot is as it was: id, state, digest, receipt and every timestamp.
    const { renderSnapshot: _now, renderSnapshotClearedAt: _at, ...rest } = row;
    const { renderSnapshot: _was, renderSnapshotClearedAt: _never, ...restWas } = was;
    assert.deepEqual(rest, restWas);
  }

  // Idempotent: a later pass finds nothing (the 6-day row is still inside its window) and rewrites nothing.
  const second = await pruneExternalOutboundRenderSnapshots({ db, now: new Date(now.getTime() + 60_000), pauseMs: 0 });
  assert.equal(second.cleared, 0);
  assert.deepEqual(await reread(db, ids), after);

  // The rows only a person can finish keep their text and show in the backlog gauges.
  assert.equal(await gauge(externalOutboundUnfinishedOver30d, { provider: "slack", state: "dead" }), 1);
  assert.equal(await gauge(externalOutboundUnfinishedOver30d, { provider: "feishu", state: "dead" }), 0);
  const unknownAge = await gauge(externalOutboundUnfinishedOldestAgeSeconds, { provider: "slack", state: "outcome_unknown" });
  assert.ok(unknownAge !== undefined && Math.abs(unknownAge - 60 * DAY_MS / 1000) < 120, String(unknownAge));

  // A cleared row can never be sent again: it cannot leave its final state.
  await assert.rejects(
    db.update(externalOutboundDeliveries).set({ state: "quarantined", providerMessageId: null, acceptedAt: null })
      .where(eq(externalOutboundDeliveries.id, old!.id)),
    (error: { cause?: { constraint?: string } }) => error.cause?.constraint === "external_outbound_delivery_snapshot_cleared_final",
  );
});

test("a card message's delivery keeps its text until 21 days after sending", async ({ db }) => {
  const pair = await seedSlackCardEditPair(db);
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const [updatable, expired, plain] = await seedDeliveries(pair, [
    // Final for 10 days, sent 10 days ago: still inside the 14-day update window (+7).
    { state: "accepted", updatedAt: ago(10), sentAt: ago(10), card: true },
    { state: "accepted", updatedAt: ago(22), sentAt: ago(22), card: true },
    { state: "accepted", updatedAt: ago(10), sentAt: ago(10) },
  ]);
  const result = await pruneExternalOutboundRenderSnapshots({ db, now, pauseMs: 0 });
  assert.equal(result.cleared, 2);
  const after = await reread(db, [updatable!.id, expired!.id, plain!.id]);
  assert.equal(after.get(updatable!.id)!.renderSnapshotClearedAt, null);
  assert.equal(after.get(updatable!.id)!.renderSnapshot.sanitizedText, `${SECRET} @Ada`);
  assert.ok(after.get(expired!.id)!.renderSnapshotClearedAt);
  assert.ok(after.get(plain!.id)!.renderSnapshotClearedAt);
});

test("bounded batches: each batch clears at most its size, and the pass continues until none is left", async ({ db }) => {
  const pair = await seedSlackCardEditPair(db);
  const now = new Date();
  await seedDeliveries(pair, Array.from({ length: 3 }, (_, index) => ({ state: "accepted" as const, updatedAt: new Date(now.getTime() - (8 + index) * DAY_MS) })));
  const result = await pruneExternalOutboundRenderSnapshots({ db, now, batchSize: 2, pauseMs: 0 });
  assert.equal(result.cleared, 3);
  assert.equal(result.batches, 2);
  const again = await pruneExternalOutboundRenderSnapshots({ db, now, batchSize: 2, pauseMs: 0 });
  assert.deepEqual([again.cleared, again.batches], [0, 1]);
});

test("a card edit on a cleared original ends as original_expired: nothing is sent and nothing throws", async ({ db }) => {
  const fixture = await seedSlackCardEditFixture(db);
  await updateCard(fixture, "Shipped", new Date());
  const [sync] = await db.select().from(externalCardEditSyncs).where(eq(externalCardEditSyncs.deliveryId, fixture.delivery.id));
  assert.equal(sync?.state, "open");
  // 22 days on: past the card's 21 days, and its delivery final for more than 7.
  const later = new Date(Date.now() + EXTERNAL_OUTBOUND_CARD_SNAPSHOT_RETENTION_MS + DAY_MS);
  const pruned = await pruneExternalOutboundRenderSnapshots({ db, now: later, pauseMs: 0 });
  assert.equal(pruned.cleared, 1);

  const calls: string[] = [];
  const result = await processSlackCardEditSyncOnce({
    db, leaseOwner: "card-worker", dependencies: {
      registrationId: fixture.registration.id,
      transport: { evidence: "double", async call(request) { calls.push(request.method); throw new Error("no Slack call expected"); } },
      async leaseCredential() { calls.push("leaseCredential"); return null; },
      async releaseCredential() { calls.push("releaseCredential"); },
      now: () => new Date(Date.now() + 1_000),
    },
  });
  assert.deepEqual(result, { kind: "ended", syncId: sync!.id, reason: "original_expired" });
  assert.deepEqual(calls, []);
  const [ended] = await db.select().from(externalCardEditSyncs).where(eq(externalCardEditSyncs.id, sync!.id));
  assert.equal(ended?.state, "ended");
  assert.equal(ended?.endReason, "original_expired");
  assert.equal(ended?.holdReason, null);
  assert.deepEqual(await db.select().from(externalCardEditAttempts).where(eq(externalCardEditAttempts.syncId, sync!.id)), []);
});

test("a final row still at its queue's head keeps its text until the worker moves the cursor past it", async ({ db }) => {
  const fixture = await seedSlackCardEditFixture(db);
  const now = new Date();
  // Sent 22 days ago, accepted 8 days ago, and the cursor never moved past it (a worker stopped after the accept).
  await db.update(messages).set({ createdAt: new Date(now.getTime() - 22 * DAY_MS) }).where(eq(messages.id, fixture.message.id));
  await db.update(externalOutboundDeliveries).set({ updatedAt: new Date(now.getTime() - 8 * DAY_MS) })
    .where(eq(externalOutboundDeliveries.id, fixture.delivery.id));
  await db.update(externalDeliveryPartitions).set({ cursorPosition: 0 })
    .where(eq(externalDeliveryPartitions.bindingId, fixture.binding.id));

  assert.equal((await pruneExternalOutboundRenderSnapshots({ db, now, pauseMs: 0 })).cleared, 0);
  const [kept] = await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.id, fixture.delivery.id));
  assert.equal(kept?.renderSnapshotClearedAt, null);
  assert.deepEqual(kept?.renderSnapshot, fixture.delivery.renderSnapshot);

  // The real worker recovers the cursor from the intact snapshot and its link, with no provider I/O.
  const calls = { runtime: 0, credential: 0, provider: 0 };
  const result = await processExternalDeliveryPartitionHead({
    db, bindingId: fixture.binding.id, bindingEpoch: 1, leaseOwner: "worker-1",
    dependencies: {
      now: () => now,
      async resolveCurrentRuntime() { calls.runtime += 1; return null; },
      async leaseCredential() { calls.credential += 1; return null; },
      async dispatchProvider() { calls.provider += 1; throw new Error("no provider call expected"); },
    },
  });
  assert.deepEqual(result, { kind: "cursor_recovered", deliveryId: fixture.delivery.id, state: "accepted" });
  assert.deepEqual(calls, { runtime: 0, credential: 0, provider: 0 });

  // Passed by the cursor, it is cleared on the next pass.
  assert.equal((await pruneExternalOutboundRenderSnapshots({ db, now, pauseMs: 0 })).cleared, 1);
  const [cleared] = await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.id, fixture.delivery.id));
  assert.ok(cleared?.renderSnapshotClearedAt);
  assert.equal(cleared?.renderSnapshot.sanitizedText, undefined);
});

test("a clear committed while a card edit is being prepared ends it at the I/O admission: no attempt, no Slack call", async ({ db }) => {
  const fixture = await seedSlackCardEditFixture(db);
  await updateCard(fixture, "Shipped", new Date());
  const [sync] = await db.select().from(externalCardEditSyncs).where(eq(externalCardEditSyncs.deliveryId, fixture.delivery.id));
  const later = new Date(Date.now() + EXTERNAL_OUTBOUND_CARD_SNAPSHOT_RETENTION_MS + DAY_MS);
  const calls: string[] = [];
  let pruned = 0;
  const result = await processSlackCardEditSyncOnce({
    db, leaseOwner: "card-worker", dependencies: {
      registrationId: fixture.registration.id,
      transport: { evidence: "double", async call(request) { calls.push(request.method); throw new Error("no Slack call expected"); } },
      // The worker has read the original (not cleared) and checked it; the clear commits while it leases a credential.
      async leaseCredential({ fence, now }) {
        pruned = (await pruneExternalOutboundRenderSnapshots({ db, now: later, pauseMs: 0 })).cleared;
        return {
          schema: SLACK_BRIDGE_CREDENTIAL_LEASE_SCHEMA, leaseId: randomUUID(), installId: fence.installId,
          providerAppId: fence.providerAppId, providerAuthorityId: fence.providerAuthorityId,
          connectionEpoch: fence.connectionEpoch, credentialRevision: fence.credentialRevision,
          leaseExpiresAt: new Date(now.getTime() + 60_000),
        };
      },
      async releaseCredential() { calls.push("releaseCredential"); },
      now: () => new Date(Date.now() + 1_000),
    },
  });
  assert.equal(pruned, 1);
  assert.deepEqual(result, { kind: "ended", syncId: sync!.id, reason: "original_expired" });
  assert.deepEqual(calls, ["releaseCredential"]);
  assert.deepEqual(await db.select().from(externalCardEditAttempts).where(eq(externalCardEditAttempts.syncId, sync!.id)), []);
  const [ended] = await db.select().from(externalCardEditSyncs).where(eq(externalCardEditSyncs.id, sync!.id));
  assert.deepEqual([ended?.state, ended?.endReason], ["ended", "original_expired"]);
});

test("a snapshot that is not a JSON object is cleared to {} and does not stop the rest of its batch", async ({ db }) => {
  const pair = await seedSlackCardEditPair(db);
  const now = new Date();
  const [legacy, normal] = await seedDeliveries(pair, [
    { state: "accepted", updatedAt: new Date(now.getTime() - 9 * DAY_MS) },
    { state: "accepted", updatedAt: new Date(now.getTime() - 8 * DAY_MS) },
  ]);
  await db.update(externalOutboundDeliveries).set({ renderSnapshot: sql`'["legacy", "${sql.raw(SECRET)}"]'::jsonb` })
    .where(eq(externalOutboundDeliveries.id, legacy!.id));
  const unknownBefore = await clearedCount("unknown");

  const result = await pruneExternalOutboundRenderSnapshots({ db, now, pauseMs: 0 });
  assert.equal(result.cleared, 2);
  assert.equal(await clearedCount("unknown") - unknownBefore, 1);
  const after = await reread(db, [legacy!.id, normal!.id]);
  assert.deepEqual(after.get(legacy!.id)!.renderSnapshot, {});
  assert.equal(after.get(legacy!.id)!.renderSnapshotClearedAt?.getTime(), now.getTime());
  assert.ok(after.get(normal!.id)!.renderSnapshotClearedAt);
  assert.equal(after.get(normal!.id)!.renderSnapshot.sanitizedText, undefined);

  const again = await pruneExternalOutboundRenderSnapshots({ db, now: new Date(now.getTime() + 60_000), pauseMs: 0 });
  assert.equal(again.cleared, 0);
  assert.deepEqual(await reread(db, [legacy!.id, normal!.id]), after);
});
