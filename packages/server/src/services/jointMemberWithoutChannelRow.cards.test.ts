/**
 * Cards, the Slack bridge and the external invite preview judge a person's
 * joint membership by J (humanChannelMembership / readJointPersonHostBasis),
 * not by a channel_humans (CH) row on the copy: the peer, in J from creation,
 * has no CH row on B's copy; `stale` has one there but is not in J
 * (seedJointMemberWithoutChannelRow).
 */
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { asServerId } from "@botiverse/raft-shared";
import type { Database } from "../db";
import { channelAgents, channelHumans, externalChannelBindings, serverMembers } from "../db/schema";
import { seedJointMemberWithoutChannelRow as seedJoint } from "../test/jointMemberWithoutChannelRowFixture";
import { createAgent } from "./agentService";
import { DELEGABLE_CARD_ROUTES } from "./delegableCardRoutes";
import { __conversationHumanForTests, markActionCardExecuted, prepareActionCard } from "./actionCardsService";
import { listSlackBridgeHumanMentionCandidates } from "./slackBridgeProvisioningControlPlane";
import { __resolveSlackPlainTextMentionsForTests } from "./externalInboundWorkerService";
import { createChannel, addHuman } from "./channelService";
import { previewExternalInvites } from "./externalInviteService";

type Joint = Awaited<ReturnType<typeof seedJoint>>;

/** An agent of B in B's joint copy (agents keep their channel_agents row in a joint). */
async function jointAgent(db: Database, j: Joint) {
  const agent = await createAgent(j.b.id, `scout-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await db.insert(channelAgents).values({ channelId: j.target.id, agentId: agent.id });
  return agent;
}

test("remove_admin card: refused on a joint's participant copy, even for a host-appointed admin; prepared on the host's copy from its appointment (#12)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  const host = j.joint.channel.id;
  const removeAdmin = Object.values(DELEGABLE_CARD_ROUTES).find((route) => route.operation.name === "channel:remove_admin")!;
  const resolve = (serverId: string, channel: { id: string; name: string }, agentId: string) => removeAdmin.operation.resolve(
    { channel: `#${channel.name}`, member: `@${j.peer.name}~human` },
    { serverId: asServerId(serverId), agentId, channelId: channel.id },
  );
  // The peer holds the channel admin appointment on the host's copy.
  await db.insert(channelHumans).values({ channelId: host, userId: j.peer.id, role: "admin" })
    .onConflictDoUpdate({ target: [channelHumans.channelId, channelHumans.userId], set: { role: "admin" } });

  // B's (participant) copy: its roles change only from the host's side, so no card, appointment or not.
  const participant = await resolve(j.b.id, j.target, (await jointAgent(db, j)).id);
  assert.equal(participant.ok, false);
  assert.equal(!participant.ok && "refusal" in participant && participant.refusal.code, "channel_capability_required");

  // A's (host) copy: the appointment is a role to lower.
  const hostAgent = await createAgent(j.a.id, `scout-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await db.insert(channelAgents).values({ channelId: host, agentId: hostAgent.id });
  const admin = await resolve(j.a.id, j.joint.channel, hostAgent.id);
  assert.equal(admin.ok, true, JSON.stringify(admin));
  assert.equal(admin.ok && admin.params.memberId, j.peer.id);
});

test("add_member card result: a J member without a CH row counts as added; a stale CH holder does not (#13)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  const agent = await jointAgent(db, j);
  const room = await createChannel(j.b.id, `room-${randomUUID().slice(0, 6)}`, undefined, "channel");
  await addHuman(room.id, j.owner.id);
  await db.insert(channelAgents).values({ channelId: room.id, agentId: agent.id });
  const commit = async (addedHumanIds: string[]) => {
    const card = await prepareActionCard({
      serverId: j.b.id, requesterAgentId: agent.id, targetChannelId: room.id, agentAuthored: true,
      action: { type: "channel:add_member", channel: j.target.id, humans: [j.outsider.id] },
    });
    return markActionCardExecuted({
      messageId: card.messageId, serverId: asServerId(j.b.id), userId: j.owner.id,
      result: { kind: "channel-members", channelId: j.target.id, channelName: j.target.name, addedHumanIds, addedAgentIds: [] },
    });
  };
  await commit([j.peer.id]);
  await assert.rejects(commit([j.stale.id]), (err: { code?: string }) => err.code === "MEMBERSHIP_RESULT_MISMATCH");
});

test("conversationHuman: on a joint copy, the first J member entering there, never a stale CH holder (#16)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  // Only the stale holder has a row on B's copy.
  await db.delete(channelHumans).where(and(eq(channelHumans.channelId, j.target.id), eq(channelHumans.userId, j.owner.id)));
  const first = [j.owner.id, j.peer.id].sort()[0];
  assert.equal(await __conversationHumanForTests(j.target.id), first);
  assert.equal(await __conversationHumanForTests(j.children[0]!.local.id), first, "a joint thread: its local parent's members");
});

test("Slack bridge: mention candidates of a paired joint copy and typed @names are its J members, not its CH rows (#14, #17)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  // The candidates read only the bindings' channels.
  const binding = { channelId: j.target.id } as typeof externalChannelBindings.$inferSelect;
  const candidates = (await listSlackBridgeHumanMentionCandidates(db, j.b.id, [binding])).map((c) => c.userId);
  assert.ok(candidates.includes(j.peer.id), "the peer, without a row");
  assert.ok(!candidates.includes(j.stale.id), "not the stale holder");

  const typed = await __resolveSlackPlainTextMentionsForTests(db, `hi @${j.peer.name} and @${j.stale.name}`, [j.target.id]);
  assert.deepEqual(typed.map((target) => target.targetId), [j.peer.id]);
});

test("external invite preview on the host's joint copy: a J member without a row there is already in the channel; a stale row holder is not (#17)", async ({ db, seed }) => {
  const j = await seedJoint(db, seed);
  const host = j.joint.channel.id;
  // The peer keeps J without a row on the host's copy; a member of A keeps a row there without J.
  await db.delete(channelHumans).where(and(eq(channelHumans.channelId, host), eq(channelHumans.userId, j.peer.id)));
  const hostStale = await seed.human();
  await db.insert(serverMembers).values({ serverId: j.a.id, userId: hostStale.id, role: "member" });
  await db.insert(channelHumans).values({ channelId: host, userId: hostStale.id });
  const preview = await previewExternalInvites(host, j.owner.id, [j.peer.email, hostStale.email]);
  assert.deepEqual(preview.alreadyInChannel, [j.peer.email]);
  assert.deepEqual(preview.alreadyMembers, [hostStale.email]);
});
