// The IM bridges contract (#botiverse-raft-IM-bridge:#87): responses drop keys this build doesn't know, so a later
// server can add one without breaking a client already shipped; requests refuse them.
import assert from "node:assert/strict";
import { test } from "vitest";

import {
  IM_BRIDGE_PROVIDER_USER_CAPABILITIES,
  imBridgeChannelLinkChangeRequestSchema,
  imBridgeChannelLinkRequestSchema,
  imBridgeChannelStateResponseSchema,
  imBridgesOverviewResponseSchema,
} from "./imBridges";

const REGISTRATION = "66666666-6666-4666-8666-666666666666";
const CHANNEL = "11111111-1111-4111-8111-111111111111";

test("an overview with keys this build doesn't know parses, without them", () => {
  const known = {
    providers: [{
      id: "feishu",
      displayName: "Feishu",
      enabled: true,
      canManage: true,
      capabilities: IM_BRIDGE_PROVIDER_USER_CAPABILITIES.feishu,
      connection: {
        state: "connected",
        accountName: "Acme",
        health: { state: "healthy", reason: "healthy" },
        linkCount: 1,
        groupMsgStatement: { byUserId: REGISTRATION, at: "2026-12-08T00:00:00.000Z" },
        registrationId: REGISTRATION,
        connectionEpoch: 2,
      },
      error: null,
    }],
    links: [{
      provider: "feishu",
      raftChannelId: CHANNEL,
      remoteConversation: { id: "oc_1", name: "Design" },
      status: "syncing",
      reason: null,
      bindingId: REGISTRATION,
      bindingEpoch: 1,
    }],
  };
  const [entry] = known.providers;
  const [link] = known.links;
  const future = { future: 1 };
  const later = {
    ...known,
    ...future,
    providers: [{
      ...entry,
      ...future,
      capabilities: { ...entry.capabilities, ...future },
      connection: {
        ...entry.connection,
        ...future,
        health: { ...entry.connection.health, ...future },
        groupMsgStatement: { ...entry.connection.groupMsgStatement, ...future },
      },
    }],
    links: [{ ...link, ...future, remoteConversation: { ...link.remoteConversation, ...future } }],
  };
  assert.deepEqual(imBridgesOverviewResponseSchema.parse(later), known);
  // A summary from before the pair (and Slack's) still parses.
  const { registrationId: _r, connectionEpoch: _e, ...older } = known.providers[0].connection;
  assert.ok(imBridgesOverviewResponseSchema.safeParse({ ...known, providers: [{ ...known.providers[0], connection: older }] }).success);
});

test("a channel's state with keys this build doesn't know parses, without them", () => {
  const known = { channelId: CHANNEL, canManage: false, link: null, providers: [] };
  assert.deepEqual(imBridgeChannelStateResponseSchema.parse({ ...known, future: true }), known);
});

test("requests still refuse keys they don't define", () => {
  assert.ok(imBridgeChannelLinkRequestSchema.safeParse({ provider: "feishu", conversationId: "oc_1" }).success);
  assert.equal(imBridgeChannelLinkRequestSchema.safeParse({ provider: "feishu", conversationId: "oc_1", future: true }).success, false);
  assert.equal(imBridgeChannelLinkChangeRequestSchema.safeParse({ future: true }).success, false);
});

test("a link request may name the link it replaces: its binding id and epoch, nothing else", () => {
  const replaces = { bindingId: "4f1c2b8e-9a3d-4c5e-8f7a-1b2c3d4e5f60", bindingEpoch: 2 };
  assert.ok(imBridgeChannelLinkRequestSchema.safeParse({ provider: "slack", conversationId: "C1", replaces }).success);
  for (const bad of [{ ...replaces, future: true }, { bindingId: "not-a-uuid", bindingEpoch: 2 }, { ...replaces, bindingEpoch: 0 }, { bindingId: replaces.bindingId }]) {
    assert.equal(imBridgeChannelLinkRequestSchema.safeParse({ provider: "slack", conversationId: "C1", replaces: bad }).success, false);
  }
});
