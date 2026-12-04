// #wg-rbac:#122 (cindyz): an Agent Lounge is never paired with Slack. The
// setup list leaves it out, and the save checks each pair against that same
// list, so a pair naming a lounge is refused as unavailable.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { getDb } from "../db/index";
import { agentLounges, channels, users } from "../db/schema";
import { createServer } from "./serverService";
import { listSlackBridgeRaftConversationTargets, slackBridgeChannelPairFailureReason } from "./slackBridgeProvisioningControlPlane";

test("a lounge is not a Slack pairing target, and a pair naming one is unavailable; an ordinary channel still is (reverse: the lounge was listed)", async ({ db: _database }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `slack-lounge-${randomUUID()}@test.invalid`,
    name: `slack-lounge-${randomUUID()}`,
    passwordHash: "test-only",
    emailVerified: true,
  }).returning();
  const server = await createServer("Slack lounge", `slack-lounge-${randomUUID()}`, owner.id);
  const [ordinary, lounge] = await db.insert(channels).values([
    { serverId: server.id, name: `ordinary-${randomUUID().slice(0, 6)}`, type: "channel" },
    { serverId: server.id, name: `_lounge-${randomUUID().slice(0, 6)}`, type: "channel" },
  ]).returning();
  await db.insert(agentLounges).values({ channelId: lounge.id, serverId: server.id, agentId: null });

  const targets = new Map((await listSlackBridgeRaftConversationTargets(db, server.id)).map((channel) => [channel.id, channel]));
  assert.equal(targets.has(ordinary.id), true, "an ordinary channel is a target");
  assert.equal(targets.has(lounge.id), false, "a lounge is not");

  const slack = { privacyClass: "public" as const, isMember: true };
  assert.equal(slackBridgeChannelPairFailureReason(targets.get(ordinary.id), slack), null);
  assert.equal(slackBridgeChannelPairFailureReason(targets.get(lounge.id), slack), "channel_unavailable");
});
