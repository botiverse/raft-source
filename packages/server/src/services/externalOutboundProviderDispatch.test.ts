import { afterEach, beforeEach, vi } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { SLACK_BRIDGE_DELIVERY_CONTRACT_VERSION } from "@botiverse/raft-shared";
import { dbTestEveryCase as test } from "../test/integration/dbTest";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  externalAttachmentTransferJobs,
  externalChannelBindings,
  externalDeliveryPartitions,
  externalOutboundDeliveries,
  messages,
} from "../db/schema";
import {
  __registerExternalOutboundProviderContractForTests,
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests,
  digestSlackBridgeRenderSnapshot,
  installOrdinaryMessageOutboundRuntime,
  maybeEnqueueOrdinaryMessageExternalDelivery,
  mintSlackBridgeReconciliationMarker,
  SLACK_BRIDGE_RENDER_SNAPSHOT_SCHEMA,
  type ExternalOutboundProvider,
  type OrdinaryMessageOutboundAuthorizationResolver,
  type ProviderNeutralOutboundRuntimeFact,
  type SlackBridgeRenderSnapshot,
} from "./externalDeliveryOutboxService";
import { CONVERSATION, seedSlackCardEditPair, TEAM } from "../test/slackCardEditFixture";
import { seedExternalOutboundRoutingBinding } from "../test/externalOutboundRoutingBinding";

const TEST_PROVIDER = "test-im" as ExternalOutboundProvider;
const ELIGIBLE = { eligible: true, reason: "ordinary_chat" } as const;
const minter = ({ deliveryId }: { deliveryId: string }) =>
  mintSlackBridgeReconciliationMarker("provider-dispatch-test-key", deliveryId);

type Pair = Awaited<ReturnType<typeof seedSlackCardEditPair>>;

let releases: Array<() => void> = [];

beforeEach(() => {
  releases = [];
});

afterEach(() => {
  for (const release of releases.reverse()) release();
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests();
  vi.restoreAllMocks();
});

function activeRuntime(pair: Pair, provider = "slack"): ProviderNeutralOutboundRuntimeFact {
  return {
    level: "top_level",
    authorityConversationId: pair.channel.id,
    runtimePredicateRevision: "dispatch-runtime-1",
    bindingAuthority: {
      provider,
      environment: "test",
      appRegistrationId: pair.registration.id,
      installId: pair.install.id,
      workspaceId: TEAM,
      connectionEpoch: 1,
      bindingId: pair.binding.id,
      bindingEpoch: 1,
      memberRevision: 1,
      contextRevision: 1,
      privacyClass: "public",
      raftChannelId: pair.channel.id,
      providerAuthorityId: TEAM,
      providerConversationId: CONVERSATION,
    },
  };
}

function countingResolver(
  pair: Pair,
  provider = "slack",
): { calls: string[]; resolver: OrdinaryMessageOutboundAuthorizationResolver } {
  const calls: string[] = [];
  return {
    calls,
    resolver: async ({ sourceText }) => {
      calls.push(sourceText);
      return { activeRuntime: activeRuntime(pair, provider), canonicalConversationId: pair.channel.id, sanitizedText: sourceText };
    },
  };
}

function registerTestProvider(): { freezes: number } {
  const state = { freezes: 0 };
  releases.push(__registerExternalOutboundProviderContractForTests({
    provider: TEST_PROVIDER,
    deliveryContractVersion: "test-im-delivery.v1",
    renderSnapshotSchema: "test-im-render-snapshot.v1",
    freezeRenderSnapshot: async () => {
      state.freezes += 1;
      throw new Error("the test provider must not freeze a Slack pair's message");
    },
  }));
  return state;
}

function install(provider: ExternalOutboundProvider, resolver: OrdinaryMessageOutboundAuthorizationResolver) {
  const release = installOrdinaryMessageOutboundRuntime({ provider, authorizationResolver: resolver, reconciliationMarkerMinter: minter });
  releases.push(release);
  return release;
}

async function send(executor: DatabaseExecutor, pair: Pair, content: string, existing?: typeof messages.$inferSelect) {
  const message = existing ?? (await executor.insert(messages).values({
    channelId: pair.channel.id, senderType: "user", senderId: pair.owner.id, content, messageType: "chat",
  }).returning())[0]!;
  const result = await maybeEnqueueOrdinaryMessageExternalDelivery({
    executor,
    message,
    requestedChannelId: pair.channel.id,
    senderType: "user",
    senderId: pair.owner.id,
    authorName: pair.owner.displayName ?? pair.owner.name,
    sourceText: message.content,
    decision: ELIGIBLE,
  });
  return { message, result };
}

async function lastEnqueuedPosition(pair: Pair): Promise<number> {
  const [partition] = await getDb().select().from(externalDeliveryPartitions)
    .where(eq(externalDeliveryPartitions.bindingId, pair.binding.id));
  return partition!.lastEnqueuedPosition;
}

/** A second provider's binding on the same Raft channel. These tests use
 * test-only providers the database doesn't know, so the provider checks are
 * dropped inside the caller's transaction, which then rolls back. */
async function bindSecondProvider(executor: DatabaseExecutor, pair: Pair, provider: string) {
  await executor.execute(sql`ALTER TABLE external_app_registrations DROP CONSTRAINT external_app_registration_provider_valid`);
  await executor.execute(sql`ALTER TABLE external_app_installs DROP CONSTRAINT external_app_install_provider_authority_valid`);
  await seedExternalOutboundRoutingBinding(executor, {
    serverId: pair.server.id, channelId: pair.channel.id, ownerId: pair.owner.id, provider,
  });
}

class Rollback extends Error {}

async function inRolledBackTransaction(work: (executor: DatabaseExecutor) => Promise<void>) {
  await assert.rejects(getDb().transaction(async (executor) => {
    await work(executor);
    throw new Rollback();
  }), Rollback);
}

test("with two providers installed, a Slack pair consults only the Slack runtime and writes the Slack contract", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  const testProvider = registerTestProvider();
  const slack = countingResolver(pair);
  const other = countingResolver(pair, TEST_PROVIDER);
  install("slack", slack.resolver);
  install(TEST_PROVIDER, other.resolver);

  const { result } = await getDb().transaction((executor) => send(executor, pair, "to slack only"));

  assert.deepEqual(slack.calls, ["to slack only"]);
  assert.deepEqual(other.calls, []);
  assert.equal(testProvider.freezes, 0);
  assert.ok(result);
  assert.equal(result.replayed, false);
  assert.equal(result.delivery.bindingId, pair.binding.id);
  assert.equal(result.delivery.deliveryContractVersion, SLACK_BRIDGE_DELIVERY_CONTRACT_VERSION);
  assert.equal(result.delivery.renderSnapshotSchema, SLACK_BRIDGE_RENDER_SNAPSHOT_SCHEMA);
  const snapshot = result.delivery.renderSnapshot as unknown as SlackBridgeRenderSnapshot;
  assert.equal(snapshot.schema, SLACK_BRIDGE_RENDER_SNAPSHOT_SCHEMA);
  assert.equal(snapshot.bindingAuthority.provider, "slack");
  assert.equal(result.delivery.renderSnapshotDigest, digestSlackBridgeRenderSnapshot(snapshot));
  assert.equal(await lastEnqueuedPosition(pair), 1);
});

test("a Slack replay through the registry returns the same delivery without another FIFO position", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  const slack = countingResolver(pair);
  install("slack", slack.resolver);

  const first = await getDb().transaction((executor) => send(executor, pair, "replay me"));
  const replay = await getDb().transaction((executor) => send(executor, pair, "replay me", first.message));

  assert.equal(first.result?.replayed, false);
  assert.equal(replay.result?.replayed, true);
  assert.equal(replay.result?.delivery.id, first.result?.delivery.id);
  assert.equal(replay.result?.delivery.reconciliationMarker, first.result?.delivery.reconciliationMarker);
  assert.equal(replay.result?.delivery.partitionPosition, 1);
  assert.equal(await lastEnqueuedPosition(pair), 1);
  assert.equal((await getDb().select().from(externalOutboundDeliveries)).length, 1);
});

test("bindings of two providers on one channel bridge nowhere and consult no resolver", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  registerTestProvider();
  const slack = countingResolver(pair);
  const other = countingResolver(pair, TEST_PROVIDER);
  install("slack", slack.resolver);
  install(TEST_PROVIDER, other.resolver);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  await inRolledBackTransaction(async (executor) => {
    await bindSecondProvider(executor, pair, TEST_PROVIDER);
    const { result } = await send(executor, pair, "two providers");
    assert.equal(result, null);
    assert.equal((await executor.select().from(externalOutboundDeliveries)).length, 0);
    assert.equal((await executor.select().from(externalAttachmentTransferJobs)).length, 0);
    const [partition] = await executor.select().from(externalDeliveryPartitions)
      .where(eq(externalDeliveryPartitions.bindingId, pair.binding.id));
    assert.equal(partition!.lastEnqueuedPosition, 0);
  });

  assert.deepEqual(slack.calls, []);
  assert.deepEqual(other.calls, []);
  assert.ok(warn.mock.calls.some(([, detail]) =>
    (detail as { reason?: string }).reason === "multiple_providers"));
});

test("a provider selection already made for the message in its transaction is reused, not made again", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  const slack = countingResolver(pair);
  install("slack", slack.resolver);
  const result = await getDb().transaction(async (executor) => {
    const [message] = await executor.insert(messages).values({
      channelId: pair.channel.id, senderType: "user", senderId: pair.owner.id, content: "selected earlier", messageType: "chat",
    }).returning();
    // The Slack pair would select Slack; the selection handed in (none) is what counts.
    return maybeEnqueueOrdinaryMessageExternalDelivery({
      executor, message: message!, requestedChannelId: pair.channel.id, senderType: "user", senderId: pair.owner.id,
      authorName: pair.owner.name, sourceText: message!.content, decision: ELIGIBLE, providerSelection: { kind: "none" },
    });
  });
  assert.equal(result, null);
  assert.deepEqual(slack.calls, []);
});

test("a binding of a provider with no delivery contract bridges nowhere", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  const slack = countingResolver(pair);
  install("slack", slack.resolver);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  await inRolledBackTransaction(async (executor) => {
    await executor.update(externalChannelBindings).set({ state: "revoked", stateReason: "user_disconnected" })
      .where(eq(externalChannelBindings.id, pair.binding.id));
    await bindSecondProvider(executor, pair, "unregistered-im");
    const { result } = await send(executor, pair, "unknown provider");
    assert.equal(result, null);
    assert.equal((await executor.select().from(externalOutboundDeliveries)).length, 0);
  });
  assert.deepEqual(slack.calls, []);
  // Design 5.1: one provider with no contract is logged apart from two providers.
  assert.ok(warn.mock.calls.some(([, detail]) => (detail as { reason?: string }).reason === "unknown_provider"));
});

test("a resolver returning another provider's authority enqueues nothing before freezing", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  const testProvider = registerTestProvider();
  const mismatched = countingResolver(pair, TEST_PROVIDER);
  install("slack", mismatched.resolver);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  const { result } = await getDb().transaction((executor) => send(executor, pair, "wrong key"));

  assert.equal(result, null);
  assert.deepEqual(mismatched.calls, ["wrong key"]);
  assert.equal(testProvider.freezes, 0);
  assert.equal((await getDb().select().from(externalOutboundDeliveries)).length, 0);
  assert.equal(await lastEnqueuedPosition(pair), 0);
  assert.ok(warn.mock.calls.some(([, detail]) =>
    (detail as { reason?: string }).reason === "resolver_provider_mismatch"));
});

test("releasing one provider, or calling a stale release, leaves other and reinstalled runtimes", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  registerTestProvider();
  const first = countingResolver(pair);
  const releaseFirst = install("slack", first.resolver);
  assert.throws(() => install("slack", first.resolver), /already installed/);
  releaseFirst();

  const second = countingResolver(pair);
  const releaseSecond = install("slack", second.resolver);
  releaseFirst();
  assert.throws(() => install("slack", second.resolver), /already installed/);

  const other = countingResolver(pair, TEST_PROVIDER);
  install(TEST_PROVIDER, other.resolver);
  await getDb().transaction((executor) => send(executor, pair, "after stale release"));
  assert.deepEqual(first.calls, []);
  assert.deepEqual(second.calls, ["after stale release"]);

  releaseSecond();
  assert.throws(() => install(TEST_PROVIDER, other.resolver), /already installed/);
  const { result } = await getDb().transaction((executor) => send(executor, pair, "slack released"));
  assert.equal(result, null);
  assert.deepEqual(other.calls, []);
});

test("an unknown provider cannot install a runtime", () => {
  assert.throws(
    () => installOrdinaryMessageOutboundRuntime({
      provider: "unregistered-im" as ExternalOutboundProvider,
      authorizationResolver: async () => null,
      reconciliationMarkerMinter: minter,
    }),
    /no delivery contract/,
  );
});
