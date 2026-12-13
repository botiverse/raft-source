// Step 0-C of the Feishu bridge plan (#botiverse-raft-IM-bridge:#67): a queued delivery is read
// through the static contract its row names, and a thread receipt matches only its provider's rows.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { SLACK_BRIDGE_DELIVERY_CONTRACT_VERSION } from "@botiverse/raft-shared";

import { externalAppInstalls, externalChannelBindings, externalMessageLinks, externalOutboundDeliveries } from "../db/schema";
import { dbTest as test } from "../test/integration/dbTest";
import { APP, CONVERSATION, seedSlackCardEditFixture, TEAM, TS } from "../test/slackCardEditFixture";
import {
  __registerExternalOutboundProviderContractForTests,
  externalOutboundDeliveryContractVersions,
  parseExternalOutboundFrozenSnapshot,
  type ExternalOutboundProvider,
  type SlackBridgeRenderSnapshot,
} from "./externalDeliveryOutboxService";
import { historicalProviderReceiptIsAbsent, resolveExternalThreadReceipt } from "./externalMessageReceiptScope";
import { parseSlackBridgeFrozenSnapshot } from "./slackBridgeFrozenSnapshot";

type Row = typeof externalOutboundDeliveries.$inferSelect;

function slackSnapshot(schema: "v3" | "v4" | "v5", provider = "slack"): SlackBridgeRenderSnapshot {
  const v3 = schema === "v3";
  return {
    schema: `slack-bridge-render-snapshot.${schema}`,
    sourceMessageId: "message-1",
    sourceMessageSeq: 7,
    canonicalConversationId: "channel-1",
    level: "top_level",
    canonicalRootMessageId: null,
    sourcePermalink: "https://app.slock.ai/s/acme/channel/channel-1?msg=message-1",
    senderType: "user",
    senderId: "user-1",
    authorName: "Ada",
    authorPresentation: v3 ? { displayName: "Ada", fallbackKind: "human" } : { displayName: "Ada", fallbackKind: "human", avatar: null },
    sanitizedText: "hello",
    externalMentions: [],
    ...(schema === "v5" ? { raftMentionSubstitutions: [] } : {}),
    attachments: [],
    bindingAuthority: {
      provider, environment: "test", appRegistrationId: "registration-1", installId: "install-1", workspaceId: "T1",
      connectionEpoch: 1, bindingId: "binding-1", bindingEpoch: 2, memberRevision: 1, contextRevision: 1,
      privacyClass: "public", raftChannelId: "channel-1", providerAuthorityId: "T1", providerConversationId: "C1",
    },
    enqueueRuntimeRevision: "runtime-1",
  } as unknown as SlackBridgeRenderSnapshot;
}

function row(snapshot: SlackBridgeRenderSnapshot, deliveryContractVersion: string = SLACK_BRIDGE_DELIVERY_CONTRACT_VERSION): Row {
  return {
    sourceMessageId: "message-1",
    bindingId: "binding-1",
    bindingEpoch: 2,
    enqueueRuntimeRevision: "runtime-1",
    deliveryContractVersion,
    renderSnapshotSchema: snapshot.schema,
    renderSnapshot: snapshot as unknown as Record<string, unknown>,
  } as Row;
}

test("a Slack row of every schema the v1 contract wrote (v3, v4, v5) reads exactly as the Slack reader reads it", () => {
  for (const schema of ["v3", "v4", "v5"] as const) {
    const delivery = row(slackSnapshot(schema));
    const parsed = parseExternalOutboundFrozenSnapshot(delivery);
    assert.ok(parsed, schema);
    assert.deepEqual(parsed, parseSlackBridgeFrozenSnapshot(delivery), schema);
    assert.equal(parsed.bindingAuthority.provider, "slack");
  }
});

test("an unknown contract version, or a snapshot provider its contract is not for, reads as invalid", () => {
  assert.equal(parseExternalOutboundFrozenSnapshot(row(slackSnapshot("v5"), "slack-bridge-delivery.v2")), null);
  assert.equal(parseExternalOutboundFrozenSnapshot(row(slackSnapshot("v5"), "feishu-bridge-delivery.v1")), null);
  // A Slack v1 row whose snapshot names another provider: no contract is for both.
  assert.equal(parseExternalOutboundFrozenSnapshot(row(slackSnapshot("v5", "feishu"))), null);
  assert.equal(parseExternalOutboundFrozenSnapshot(row({ ...slackSnapshot("v5"), bindingAuthority: undefined } as unknown as SlackBridgeRenderSnapshot)), null);
});

test("another provider's contract reads its own rows, and its reader cannot hand back a snapshot for a different provider", () => {
  const ownSnapshot = slackSnapshot("v5", "provider-x");
  let reader: (delivery: Row) => SlackBridgeRenderSnapshot | null = () => ownSnapshot;
  const release = __registerExternalOutboundProviderContractForTests({
    provider: "provider-x",
    deliveryContractVersion: "provider-x-delivery.v1",
    renderSnapshotSchema: "provider-x-render-snapshot.v1",
    freezeRenderSnapshot: async () => ownSnapshot,
    parseFrozenSnapshot: (delivery) => reader(delivery),
  });
  try {
    const delivery = row(ownSnapshot, "provider-x-delivery.v1");
    assert.equal(parseExternalOutboundFrozenSnapshot(delivery), ownSnapshot);
    // The Slack contract does not read provider-x's rows, nor provider-x's Slack's.
    assert.equal(parseExternalOutboundFrozenSnapshot(row(ownSnapshot)), null);
    assert.equal(parseExternalOutboundFrozenSnapshot(row(slackSnapshot("v5"), "provider-x-delivery.v1")), null);
    reader = () => slackSnapshot("v5");
    assert.equal(parseExternalOutboundFrozenSnapshot(delivery), null);
    assert.deepEqual(externalOutboundDeliveryContractVersions("provider-x"), ["provider-x-delivery.v1"]);
  } finally {
    release();
  }
  assert.deepEqual(externalOutboundDeliveryContractVersions("slack"), [SLACK_BRIDGE_DELIVERY_CONTRACT_VERSION]);
  assert.deepEqual(externalOutboundDeliveryContractVersions("provider-x"), []);
});

// ---------------------------------------------------------------------------
// Thread receipts, on a real Slack pair (registration, install, binding, accepted original and its link).

async function slackPair(db: Parameters<typeof seedSlackCardEditFixture>[0]) {
  const fixture = await seedSlackCardEditFixture(db);
  const authority = {
    installId: fixture.install.id, providerAppId: APP, providerAuthorityId: TEAM, providerConversationId: CONVERSATION,
    connectionEpoch: 1, credentialRevision: 1, bindingId: fixture.binding.id, bindingEpoch: 1,
  };
  return { fixture, authority };
}

test("a thread receipt is found for the binding's own provider only: from the link, then from the accepted delivery", async ({ db }) => {
  const { fixture, authority } = await slackPair(db);
  const resolve = (provider: string) => resolveExternalThreadReceipt({
    executor: db, provider: provider as ExternalOutboundProvider, canonicalRootMessageId: fixture.message.id, authority,
  });
  assert.deepEqual(await resolve("slack"), { kind: "found", providerThreadId: TS });
  // The binding's registration is Slack's: another provider reads nothing of it.
  assert.deepEqual(await resolve("provider-x"), { kind: "unavailable" });

  // Without the link, the accepted delivery is the evidence, and only for its own contract's provider.
  await db.delete(externalMessageLinks).where(eq(externalMessageLinks.deliveryId, fixture.delivery.id));
  assert.deepEqual(await resolve("slack"), { kind: "found", providerThreadId: TS });
  assert.deepEqual(await resolve("provider-x"), { kind: "unavailable" });
  // A second provider's real pair and deliveries need migration 0851 (the database admits only Slack
  // registrations and the Slack v1 contract today); the delivery lookup is already limited to
  // externalOutboundDeliveryContractVersions(provider), covered above.
});

test("an accepted receipt of the same channel pair survives a later binding and connection epoch", async ({ db }) => {
  const { fixture, authority } = await slackPair(db);
  await db.update(externalAppInstalls).set({ connectionEpoch: 2 }).where(eq(externalAppInstalls.id, fixture.install.id));
  await db.update(externalChannelBindings).set({ bindingEpoch: 3, connectionEpoch: 2 })
    .where(eq(externalChannelBindings.id, fixture.binding.id));
  assert.deepEqual(await resolveExternalThreadReceipt({
    executor: db, provider: "slack", canonicalRootMessageId: fixture.message.id,
    authority: { ...authority, bindingEpoch: 3, connectionEpoch: 2 },
  }), { kind: "found", providerThreadId: TS });
  // And from the accepted delivery alone, across the same epochs.
  await db.delete(externalMessageLinks).where(eq(externalMessageLinks.deliveryId, fixture.delivery.id));
  assert.deepEqual(await resolveExternalThreadReceipt({
    executor: db, provider: "slack", canonicalRootMessageId: fixture.message.id,
    authority: { ...authority, bindingEpoch: 3, connectionEpoch: 2 },
  }), { kind: "found", providerThreadId: TS });
});

test("a pre-pair Slack root is absent unless a Slack delivery of that root is still pending", async ({ db }) => {
  const { fixture } = await slackPair(db);
  const before = new Date(fixture.binding.consentedAt!.getTime() - 60_000);
  const event = {
    id: randomUUID(), provider: "slack", bindingId: fixture.binding.id, bindingEpoch: 1, connectionEpoch: 1,
    installId: fixture.install.id, providerAuthorityId: TEAM, providerConversationId: CONVERSATION, raftChannelId: fixture.channel.id,
  };
  const oldRoot = String(Math.floor(before.getTime() / 1000) - 3_600) + ".000100";
  // The pair's own delivery, queued before it was paired and not yet sent: the root may still arrive.
  await db.update(externalOutboundDeliveries).set({
    state: "queued", providerMessageId: null, acceptedAt: null, firstDispatchedAt: null, providerAttempts: 0, createdAt: before,
  }).where(eq(externalOutboundDeliveries.id, fixture.delivery.id));
  assert.equal(await historicalProviderReceiptIsAbsent(db, event, oldRoot), false);
  await db.update(externalOutboundDeliveries).set({ state: "skipped", stateReason: "operator_audited_skip" })
    .where(eq(externalOutboundDeliveries.id, fixture.delivery.id));
  assert.equal(await historicalProviderReceiptIsAbsent(db, event, oldRoot), true);
});

/** The pair's delivery, its frozen provider changed: a row the worker reads under another provider's contract. */
async function freezeDeliveryFor(db: Parameters<typeof seedSlackCardEditFixture>[0], deliveryId: string, provider: string) {
  const [delivery] = await db.select().from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.id, deliveryId));
  const snapshot = delivery!.renderSnapshot as Record<string, unknown> & { bindingAuthority: Record<string, unknown> };
  await db.update(externalOutboundDeliveries).set({
    renderSnapshot: { ...snapshot, bindingAuthority: { ...snapshot.bindingAuthority, provider } },
  }).where(eq(externalOutboundDeliveries.id, deliveryId));
}

test("a delivery of the Slack contract version frozen for another provider is not a Slack thread root", async ({ db }) => {
  const { fixture, authority } = await slackPair(db);
  await db.delete(externalMessageLinks).where(eq(externalMessageLinks.deliveryId, fixture.delivery.id));
  const resolve = () => resolveExternalThreadReceipt({
    executor: db, provider: "slack", canonicalRootMessageId: fixture.message.id, authority,
  });
  assert.deepEqual(await resolve(), { kind: "found", providerThreadId: TS });
  // Same contract version, another frozen provider (as the worker test provider's rows are): the
  // worker would not read it as Slack's, and the receipt fallback does not either.
  await freezeDeliveryFor(db, fixture.delivery.id, "provider-test");
  assert.deepEqual(await resolve(), { kind: "absent" });
});

test("a pending delivery of the Slack contract version frozen for another provider does not keep a Slack root waiting", async ({ db }) => {
  const { fixture } = await slackPair(db);
  const before = new Date(fixture.binding.consentedAt!.getTime() - 60_000);
  const event = {
    id: randomUUID(), provider: "slack", bindingId: fixture.binding.id, bindingEpoch: 1, connectionEpoch: 1,
    installId: fixture.install.id, providerAuthorityId: TEAM, providerConversationId: CONVERSATION, raftChannelId: fixture.channel.id,
  };
  const oldRoot = String(Math.floor(before.getTime() / 1000) - 3_600) + ".000100";
  await db.update(externalOutboundDeliveries).set({
    state: "queued", providerMessageId: null, acceptedAt: null, firstDispatchedAt: null, providerAttempts: 0, createdAt: before,
  }).where(eq(externalOutboundDeliveries.id, fixture.delivery.id));
  assert.equal(await historicalProviderReceiptIsAbsent(db, event, oldRoot), false);
  await freezeDeliveryFor(db, fixture.delivery.id, "provider-test");
  assert.equal(await historicalProviderReceiptIsAbsent(db, event, oldRoot), true);
});
