// Feishu bridge step 0-D (#botiverse-raft-IM-bridge:#67): a channel's bridge metadata and its
// external member list come from the local channel's own binding, for whichever provider it is.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import {
  channels,
  externalActorProjections,
  externalAddressabilityProjections,
  externalAppInstalls,
  externalAppRegistrations,
  externalChannelBindings,
  servers,
} from "../db/schema";
import { dbTest } from "../test/integration/dbTest";
import { seedExternalOutboundRoutingBinding } from "../test/externalOutboundRoutingBinding";
import { seedSlackCardEditPair } from "../test/slackCardEditFixture";
import { attachExternalBridgeMetadata, getChannelExternalMembers } from "./channelService";

const test = dbTest.extend<{ caseDatabase: void }>({
  caseDatabase: [async ({ db }, use) => { void db; await use(); }, { auto: true }],
});

const NOW = new Date();

type Binding = typeof externalChannelBindings.$inferSelect;
type Install = typeof externalAppInstalls.$inferSelect;

/** A member of `install`'s workspace, and (unless `record` is null) its addressability record on `binding`. */
async function member(input: {
  provider: string;
  install: Install;
  binding: Binding;
  name: string;
  actorKind?: "human" | "bot" | "remote";
  record?: Partial<typeof externalAddressabilityProjections.$inferInsert> | null;
}) {
  const [actor] = await getDb().insert(externalActorProjections).values({
    provider: input.provider, appRegistrationId: input.install.registrationId, installId: input.install.id,
    workspaceId: input.install.providerAuthorityId, externalActorId: `id_${randomUUID().slice(0, 8)}`, displayName: input.name,
    handles: [input.name.toLowerCase()], actorKind: input.actorKind ?? "human", state: "active", deactivated: false,
    projectionRevision: 1, observedAt: NOW,
  }).returning();
  if (input.record !== null) {
    await getDb().insert(externalAddressabilityProjections).values({
      projectionId: actor!.id, provider: input.provider, appRegistrationId: input.binding.registrationId,
      installId: input.binding.installId, workspaceId: input.install.providerAuthorityId,
      connectionEpoch: input.binding.connectionEpoch, bindingId: input.binding.id, bindingEpoch: input.binding.bindingEpoch,
      conversationId: input.binding.providerConversationId, memberRevision: 1, contextRevision: 1, state: "active",
      observedAt: new Date(NOW.getTime() - 60_000), expiresAt: new Date(NOW.getTime() + 60 * 60_000),
      ...input.record,
    });
  }
  return actor!;
}

/** A Feishu-bridged channel of its own server, its tenant named "企业名". */
async function feishuChannel() {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  const [channel] = await getDb().insert(channels).values({
    serverId: pair.server.id, name: `feishu-${randomUUID().slice(0, 8)}`, type: "channel",
  }).returning();
  const feishu = await seedExternalOutboundRoutingBinding(getDb(), {
    serverId: pair.server.id, channelId: channel!.id, ownerId: pair.owner.id, provider: "feishu",
  });
  const [install] = await getDb().update(externalAppInstalls).set({ workspaceName: "企业名" })
    .where(eq(externalAppInstalls.id, feishu.install.id)).returning();
  return { pair, channel: channel!, ...feishu, install: install! };
}

test("a Slack channel's bridge metadata and members are as before", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  const ada = await member({ provider: "slack", install: pair.install, binding: pair.binding, name: "Ada" });
  const [withBridge] = await attachExternalBridgeMetadata([{ id: pair.channel.id }]);
  assert.deepEqual(withBridge!.bridge, { provider: "slack", providerConversationId: pair.binding.providerConversationId, state: "active" });
  assert.deepEqual((await getChannelExternalMembers(pair.channel.id, NOW)).map((row) => [row.id, row.provider, row.mentionable]),
    [[ada.id, "slack", true]]);
});

test("a Feishu channel: feishu bridge metadata; its humans are mention targets, its bot is listed but explicitly not", async () => {
  const { channel, install, binding } = await feishuChannel();
  const ada = await member({ provider: "feishu", install, binding, name: "Ada" });
  const bot = await member({ provider: "feishu", install, binding, name: "Helper", actorKind: "bot" });
  const [withBridge] = await attachExternalBridgeMetadata([{ id: channel.id }]);
  assert.deepEqual(withBridge!.bridge, { provider: "feishu", providerConversationId: binding.providerConversationId, state: "active" });
  const members = await getChannelExternalMembers(channel.id, NOW);
  assert.deepEqual(members.map((row) => [row.id, row.provider, row.actorKind, row.mentionable, row.workspaceName]).sort(), [
    [ada.id, "feishu", "human", true, "企业名"],
    [bot.id, "feishu", "bot", false, "企业名"],
  ].sort());
});

test("only records that agree with the binding on registration, install, conversation and epochs are listed", async () => {
  const { pair, channel, install, binding } = await feishuChannel();
  const listed = await member({ provider: "feishu", install, binding, name: "Listed" });
  // Another group of the same tenant (its own conversation), an old binding epoch, an old connection epoch.
  await member({ provider: "feishu", install, binding, name: "OtherGroup", record: { conversationId: "oc_other_group" } });
  await member({ provider: "feishu", install, binding, name: "OldBindingEpoch", record: { bindingEpoch: binding.bindingEpoch + 1 } });
  await member({ provider: "feishu", install, binding, name: "OldConnection", record: { connectionEpoch: binding.connectionEpoch + 1 } });
  // A same-name member of another tenant (another registration and install), with a record naming this binding.
  const [otherChannel] = await getDb().insert(channels).values({ serverId: pair.server.id, name: `other-${randomUUID().slice(0, 8)}`, type: "channel" }).returning();
  const otherTenant = await seedExternalOutboundRoutingBinding(getDb(), {
    serverId: pair.server.id, channelId: otherChannel!.id, ownerId: pair.owner.id, provider: "feishu",
  });
  await member({ provider: "feishu", install: otherTenant.install, binding, name: "Listed",
    record: { appRegistrationId: otherTenant.install.registrationId, installId: otherTenant.install.id } });
  assert.deepEqual((await getChannelExternalMembers(channel.id, NOW)).map((row) => row.id), [listed.id]);
});

test("another server's binding row naming this channel is neither its bridge nor its members", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  const [channel] = await getDb().insert(channels).values({ serverId: pair.server.id, name: `plain-${randomUUID().slice(0, 8)}`, type: "channel" }).returning();
  const [other] = await getDb().insert(servers).values({ name: "Elsewhere", slug: `elsewhere-${randomUUID().slice(0, 8)}`, ownerId: pair.owner.id }).returning();
  const stray = await seedExternalOutboundRoutingBinding(getDb(), { serverId: other!.id, channelId: channel!.id, ownerId: pair.owner.id, provider: "feishu" });
  await member({ provider: "feishu", install: stray.install, binding: stray.binding, name: "Stray" });
  const [withBridge] = await attachExternalBridgeMetadata([{ id: channel!.id }]);
  assert.equal(withBridge!.bridge, undefined);
  assert.deepEqual(await getChannelExternalMembers(channel!.id, NOW), []);
});

test("a channel with live bindings of two providers shows no bridge and lists no external members, whatever the row order", async () => {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  await member({ provider: "slack", install: pair.install, binding: pair.binding, name: "Ada" });
  // Before the second binding: Slack's bridge and member.
  assert.equal((await attachExternalBridgeMetadata([{ id: pair.channel.id }]))[0]!.bridge?.provider, "slack");
  assert.equal((await getChannelExternalMembers(pair.channel.id, NOW)).length, 1);
  const feishu = await seedExternalOutboundRoutingBinding(getDb(), { serverId: pair.server.id, channelId: pair.channel.id, ownerId: pair.owner.id, provider: "feishu" });
  await member({ provider: "feishu", install: feishu.install, binding: feishu.binding, name: "Bo" });
  const [withBridge] = await attachExternalBridgeMetadata([{ id: pair.channel.id }]);
  assert.equal(withBridge!.bridge, undefined);
  // The member list (and so the composer's @ candidates) agrees: nothing of either provider.
  assert.deepEqual(await getChannelExternalMembers(pair.channel.id, NOW), []);
});

test("a disabled registration: no bridge and no members", async () => {
  const { channel, install, binding, registration } = await feishuChannel();
  await member({ provider: "feishu", install, binding, name: "Ada" });
  assert.equal((await getChannelExternalMembers(channel.id, NOW)).length, 1);
  await getDb().update(externalAppRegistrations).set({ state: "disabled" }).where(eq(externalAppRegistrations.id, registration.id));
  assert.equal((await attachExternalBridgeMetadata([{ id: channel.id }]))[0]!.bridge, undefined);
  assert.deepEqual(await getChannelExternalMembers(channel.id, NOW), []);
});

test("members follow the binding's actual install: an earlier tenant, or an install in a newer connection, lists nothing old", async () => {
  const { channel, install, binding } = await feishuChannel();
  const current = await member({ provider: "feishu", install, binding, name: "Current" });
  // Member projection and record both under an earlier tenant (workspace) of the same install.
  await member({ provider: "feishu", install: { ...install, providerAuthorityId: "old-tenant" }, binding, name: "OldTenant" });
  assert.deepEqual((await getChannelExternalMembers(channel.id, NOW)).map((row) => row.id), [current.id]);
  // The install moves to the next connection; the binding and its records are still the old one's.
  await getDb().update(externalAppInstalls).set({ connectionEpoch: install.connectionEpoch + 1 }).where(eq(externalAppInstalls.id, install.id));
  assert.deepEqual(await getChannelExternalMembers(channel.id, NOW), []);
});
