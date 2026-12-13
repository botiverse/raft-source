import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { vi } from "vitest";
import { asServerId } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import {
  agents,
  attachments,
  channelAgents,
  channels,
  messageMentions,
  messages,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent, deleteAgent } from "../services/agentService";
import { ForwardPersistenceError, persistForwardBundle, type InternalForwardBundleMetadata } from "../services/attachmentForwardService";
import {
  addAgent,
  addHuman,
  archiveChannel,
  createChannel,
  findHumanAgentDm,
  findOrCreateAgentDM,
  findOrCreateDM,
  getOrCreateThread,
  removeAgent,
} from "../services/channelService";
import { recordInboxNotificationFacts } from "../services/inboxNotificationService";
import { buildForwardedBundleMetadata } from "../services/messageForwardService";
import { createMessage } from "../services/messageService";
import { createServer } from "../services/serverService";
import { createTasks } from "../services/taskService";
import { insertAttachmentsWithObjects } from "../test/attachmentObjectFixture";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import { seedJointChannel } from "../test/integration/jointFixture";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

function agentHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
}

async function seedUser(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`,
    name: `${label}_${suffix}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date("2026-01-01T00:00:00.000Z"),
  }).returning();
  return user!;
}

async function seedForwardFixture(slug: string) {
  const db = getDb();
  const suffix = randomUUID().slice(0, 6);
  const owner = await seedUser(`${slug}_owner`);
  const bob = await seedUser(`${slug}_bob`);
  const carol = await seedUser(`${slug}_carol`);

  const server = await createServer(`Agent Forward ${slug}`, `agent-fwd-${slug}-${suffix}`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values([
    { serverId: server.id, userId: bob.id, role: "member" },
    { serverId: server.id, userId: carol.id, role: "member" },
  ]).onConflictDoNothing();

  const agent = await createAgent(server.id, `FwdBot_${suffix}`, { runtime: "claude", model: "sonnet" });
  const peerAgent = await createAgent(server.id, `PeerBot_${suffix}`, { runtime: "claude", model: "sonnet" });

  const sourcePublic = await createChannel(server.id, `src-pub-${suffix}`, undefined, "channel");
  const destPublic = await createChannel(server.id, `dst-pub-${suffix}`, undefined, "channel");
  const unjoinedPublic = await createChannel(server.id, `unjoined-${suffix}`, undefined, "channel");
  const sourcePrivate = await createChannel(server.id, `src-priv-${suffix}`, undefined, "private");
  const destPrivate = await createChannel(server.id, `dst-priv-${suffix}`, undefined, "private");
  const hiddenPrivate = await createChannel(server.id, `hidden-${suffix}`, undefined, "private");

  await addHuman(sourcePublic.id, owner.id);
  await addHuman(sourcePublic.id, bob.id);
  await addAgent(sourcePublic.id, agent.id);
  await addAgent(sourcePublic.id, peerAgent.id);

  await addHuman(destPublic.id, owner.id);
  await addHuman(destPublic.id, bob.id);
  await addHuman(destPublic.id, carol.id);
  await addAgent(destPublic.id, agent.id);
  await addAgent(destPublic.id, peerAgent.id);

  // sourcePrivate has only owner + agent (bob, carol, and peerAgent cannot see it).
  await addHuman(sourcePrivate.id, owner.id);
  await addAgent(sourcePrivate.id, agent.id);

  // destPrivate has owner + bob + agent + peerAgent (bob & peerAgent cannot see sourcePrivate).
  await addHuman(destPrivate.id, owner.id);
  await addHuman(destPrivate.id, bob.id);
  await addAgent(destPrivate.id, agent.id);
  await addAgent(destPrivate.id, peerAgent.id);

  // hiddenPrivate has only owner (agent cannot read it).
  await addHuman(hiddenPrivate.id, owner.id);


  const minted = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read"],
    name: `agent-fwd-${slug}`,
    issuedVia: "computer",
    createdByUserId: null,
  });

  return {
    server,
    owner,
    bob,
    carol,
    agent,
    peerAgent,
    sourcePublic,
    destPublic,
    unjoinedPublic,
    sourcePrivate,
    destPrivate,
    hiddenPrivate,
    apiKey: minted.apiKey,
  };
}

async function postForward(baseUrl: string, apiKey: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/internal/agent-api/messages/forward`, {
    method: "POST",
    headers: agentHeaders(apiKey),
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

test("ordinary agent forwards messages with attachments and note mentions under its own identity (channel, thread, task, new DM)", async ({ app }) => {
  const f = await seedForwardFixture("basic");
  const db = getDb();

  // Source message mentions @carol in the forwarded snapshot — forwarding must NOT notify @carol from snapshot text!
  const src1 = await createMessage(f.sourcePublic.id, "user", f.owner.id, `First update mentioning @${f.carol.name}`);
  const src2 = await createMessage(f.sourcePublic.id, "user", f.bob.id, "Second update with report");
  await insertAttachmentsWithObjects(db, [{
    id: randomUUID(),
    messageId: src2.id,
    channelId: f.sourcePublic.id,
    uploaderId: f.bob.id,
    uploaderType: "user",
    filename: "perf-report.txt",
    mimeType: "text/plain",
    sizeBytes: 128,
    storageKey: `test/${randomUUID()}/perf-report.txt`,
  }]);

  // Prepare a thread parent in destPublic and a task on destPublic
  const threadRoot = await createMessage(f.destPublic.id, "agent", f.agent.id, "Thread anchor");
  await getOrCreateThread(threadRoot.id, f.agent.id, "agent");
  const { tasks: [createdTask] } = await createTasks(f.destPublic.id, "agent", f.agent.id, [{
    title: "Track perf findings",
    sourceMessageId: threadRoot.id,
  }]);

  const requestId = randomUUID();
  const res = await postForward(app.baseUrl, f.apiKey, {
    messages: [src1.id.slice(0, 8), src2.id],
    targets: [
      `#${f.destPublic.name}`,
      `#${f.destPublic.name}:${threadRoot.id.slice(0, 8)}`,
      `#${f.destPublic.name}:#${createdTask!.taskNumber}`,
      `dm:@${f.bob.name}`,
    ],
    note: `Heads up @${f.bob.name}, here are both updates.`,
    requestId,
  });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.state, "sent");
  const source = res.body.source as Record<string, unknown>;
  assert.equal(source.target, `#${f.sourcePublic.name}`);
  assert.equal(source.visibility, "public");
  assert.equal(source.itemCount, 2);

  const results = res.body.results as Array<Record<string, unknown>>;
  assert.equal(results.length, 4);
  for (const r of results) {
    assert.equal(r.status, "sent");
    assert.equal(typeof r.messageId, "string");
    const audience = r.audience as Record<string, unknown>;
    assert.equal(audience.expandsAudience, false);
    assert.equal(audience.crossServer, false);
  }

  // Verify stored forwarded message in destPublic has senderType="agent", no delegatedByAgentId,
  // agent forwardedBy snapshot, projected attachment with createdByType="agent", and mentions only from note.
  const destMsgId = results[0]!.messageId as string;
  const [stored] = await db.select().from(messages).where(eq(messages.id, destMsgId));
  assert.ok(stored);
  assert.equal(stored.senderType, "agent");
  assert.equal(stored.senderId, f.agent.id);
  assert.equal(stored.delegatedByAgentId, null);
  assert.equal(stored.content, `Heads up @${f.bob.name}, here are both updates.`);

  const meta = stored.actionMetadata as {
    kind: string;
    forwardedBy: { type: string; id: string; uniqueName: string };
    forwardedItems: Array<{ contentSnapshot: string; attachmentSnapshots: Array<{ id: string; filename: string }> }>;
  };
  assert.equal(meta.kind, "forwarded-bundle");
  assert.equal(meta.forwardedBy.type, "agent");
  assert.equal(meta.forwardedBy.id, f.agent.id);
  assert.equal(meta.forwardedItems.length, 2);
  assert.equal(meta.forwardedItems[1]!.attachmentSnapshots.length, 1);

  const projectedId = meta.forwardedItems[1]!.attachmentSnapshots[0]!.id;
  const [projectedAttachment] = await db.select().from(attachments).where(eq(attachments.id, projectedId));
  assert.ok(projectedAttachment);
  assert.equal(projectedAttachment.messageId, destMsgId);
  assert.equal(projectedAttachment.createdByType, "agent");
  assert.equal(projectedAttachment.createdById, f.agent.id);

  // Only @bob (in note) should have a mention row, NOT @carol (inside forwarded snapshot).
  const mentionRows = await db.select().from(messageMentions).where(eq(messageMentions.messageId, destMsgId));
  assert.ok(mentionRows.some((m) => m.targetId === f.bob.id), "note mention should resolve");
  assert.ok(!mentionRows.some((m) => m.targetId === f.carol.id), "forwarded snapshot @mention must not notify");

  // Idempotent retry with same requestId returns replayed: true and same message IDs without duplicating.
  const replay = await postForward(app.baseUrl, f.apiKey, {
    messages: [src1.id.slice(0, 8), src2.id],
    targets: [`#${f.destPublic.name}`],
    note: `Heads up @${f.bob.name}, here are both updates.`,
    requestId,
  });
  assert.equal(replay.status, 200);
  const replayResults = replay.body.results as Array<Record<string, unknown>>;
  assert.equal(replayResults[0]!.messageId, destMsgId);
  assert.equal(replayResults[0]!.replayed, true);

  // Reused requestId with changed note fails on that destination without overwriting.
  const conflict = await postForward(app.baseUrl, f.apiKey, {
    messages: [src1.id.slice(0, 8), src2.id],
    targets: [`#${f.destPublic.name}`],
    note: "Different note",
    requestId,
  });
  assert.equal(conflict.status, 200);
  const conflictResults = conflict.body.results as Array<Record<string, unknown>>;
  assert.equal(conflictResults[0]!.status, "failed");
  assert.equal("code" in conflictResults[0]!, false);
  assert.match(String(conflictResults[0]!.error), /already used/i);
});

test("unread freshness hold on one target blocks ALL targets with zero writes and zero new DMs", async ({ app }) => {
  const f = await seedForwardFixture("unread");
  const db = getDb();

  const src = await createMessage(f.sourcePublic.id, "user", f.owner.id, "Decision to share");
  const unseenInDest = await createMessage(f.destPublic.id, "user", f.owner.id, "Wait before forwarding here");
  await recordInboxNotificationFacts([{
    receiverType: "agent",
    receiverId: f.agent.id,
    serverId: f.server.id,
    kind: "channel",
    sourceChannelId: f.destPublic.id,
    messageId: unseenInDest.id,
    messageSeq: unseenInDest.seq,
    activityAt: unseenInDest.createdAt,
  }]);

  // destPrivate has NO unread messages, dm:@carol doesn't exist yet, destPublic HAS 1 unread message.
  const held = await postForward(app.baseUrl, f.apiKey, {
    messages: [src.id],
    targets: [`#${f.destPrivate.name}`, `#${f.destPublic.name}`, `dm:@${f.carol.name}`],
    requestId: randomUUID(),
  });
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.equal(held.body.state, "held");
  assert.equal(held.body.holdReason, "unread_messages");
  const unreadTargets = held.body.unreadTargets as Array<{ target: string; conversationId: string; hold: { seenUpToSeq?: number; heldMessages?: unknown[] } }>;
  assert.equal(unreadTargets.length, 1);
  assert.equal(unreadTargets[0]!.target, `#${f.destPublic.name}`);
  assert.equal(unreadTargets[0]!.conversationId, f.destPublic.id);
  assert.equal(unreadTargets[0]!.hold.seenUpToSeq, unseenInDest.seq);

  // Verify ZERO messages were posted to destPrivate or destPublic, and NO DM with carol was created!
  const destPrivateMsgs = await db.select().from(messages).where(eq(messages.channelId, f.destPrivate.id));
  assert.equal(destPrivateMsgs.length, 0);
  const destPublicMsgs = await db.select().from(messages).where(eq(messages.channelId, f.destPublic.id));
  assert.equal(destPublicMsgs.length, 1); // only unseenInDest
  const carolDmBefore = await findHumanAgentDm(f.server.id, f.agent.id, f.carol.id);
  assert.equal(carolDmBefore, null);

  // Re-run attesting the held seenUpToSeq -> succeeds across all 3 targets!
  const sent = await postForward(app.baseUrl, f.apiKey, {
    messages: [src.id],
    targets: [`#${f.destPrivate.name}`, `#${f.destPublic.name}`, `dm:@${f.carol.name}`],
    seenByTarget: {
      [`#${f.destPublic.name}`]: { seenUpToSeq: unseenInDest.seq },
    },
    requestId: randomUUID(),
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.state, "sent");
  assert.equal((sent.body.results as Array<Record<string, unknown>>).every((r) => r.status === "sent"), true);
});

test("external audience hold (private->public, private->private, same-private no-hold, public->joint crossServer)", async ({ app }) => {
  const f = await seedForwardFixture("audience");
  const db = getDb();

  const privMsg = await createMessage(f.sourcePrivate.id, "user", f.owner.id, "Private roadmap details");
  const privThread = await getOrCreateThread(privMsg.id, f.agent.id, "agent");
  void privThread;

  // 1. Same private root (private -> thread inside same private): holdOnExternalAudience does NOT hold.
  const sameRoot = await postForward(app.baseUrl, f.apiKey, {
    messages: [privMsg.id],
    targets: [`#${f.sourcePrivate.name}:${privMsg.id.slice(0, 8)}`],
    holdOnExternalAudience: true,
    requestId: randomUUID(),
  });
  assert.equal(sameRoot.status, 200, JSON.stringify(sameRoot.body));
  assert.equal(sameRoot.body.state, "sent");
  const sameRootAudience = ((sameRoot.body.results as Array<Record<string, unknown>>)[0]!.audience) as Record<string, unknown>;
  assert.equal(sameRootAudience.expandsAudience, false);
  assert.equal(sameRootAudience.outsideSourceHumanCount, 0);
  assert.equal(sameRootAudience.outsideSourceAgentCount, 0);

  // 2. Private -> Public & Private A -> Private B with holdOnExternalAudience: true -> holds with zero writes.
  const held = await postForward(app.baseUrl, f.apiKey, {
    messages: [privMsg.id],
    targets: [`#${f.destPublic.name}`, `#${f.destPrivate.name}`],
    holdOnExternalAudience: true,
    requestId: randomUUID(),
  });
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.equal(held.body.state, "held");
  assert.equal(held.body.holdReason, "external_audience");
  const extTargets = held.body.externalAudienceTargets as Array<{
    target: string;
    audience: { outsideSourceHumanCount: number; outsideSourceAgentCount: number; crossServer: boolean; expandsAudience: boolean };
  }>;
  assert.equal(extTargets.length, 2);
  // destPublic has owner + bob + carol (bob & carol outside sourcePrivate => 2 humans), peerAgent outside => 1 agent
  assert.deepEqual(extTargets[0]!.audience, {
    outsideSourceHumanCount: 2,
    outsideSourceAgentCount: 1,
    crossServer: false,
    expandsAudience: true,
  });
  // destPrivate has owner + bob (bob outside => 1 human), peerAgent outside => 1 agent
  assert.deepEqual(extTargets[1]!.audience, {
    outsideSourceHumanCount: 1,
    outsideSourceAgentCount: 1,
    crossServer: false,
    expandsAudience: true,
  });
  assert.equal((await db.select().from(messages).where(eq(messages.channelId, f.destPublic.id))).length, 0);

  // 3. Re-run without holdOnExternalAudience -> sends, hides restricted source label, returns audience counts.
  const sent = await postForward(app.baseUrl, f.apiKey, {
    messages: [privMsg.id],
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.state, "sent");
  const sentResult = (sent.body.results as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual(sentResult.audience, {
    outsideSourceHumanCount: 2,
    outsideSourceAgentCount: 1,
    crossServer: false,
    expandsAudience: true,
  });
  const [storedPrivFwd] = await db.select().from(messages).where(eq(messages.id, sentResult.messageId as string));
  const privMeta = storedPrivFwd!.actionMetadata as { forwardedItems: Array<{ sourceTargetSnapshot: { label: string; labelVisibility: string } }> };
  assert.equal(privMeta.forwardedItems[0]!.sourceTargetSnapshot.labelVisibility, "restricted");
  assert.equal(privMeta.forwardedItems[0]!.sourceTargetSnapshot.label, "");

  // 4. Public -> Cross-server Joint channel triggers crossServer: true & expandsAudience: true.
  const remoteOwner = await seedUser("joint_remote");
  const remoteServer = await createServer("Remote Joint Partner", `remote-joint-${randomUUID().slice(0, 6)}`, remoteOwner.id);
  const jointName = `joint-fwd-${randomUUID().slice(0, 6)}`;
  const joint = await seedJointChannel({
    name: jointName,
    serverIds: [f.server.id, remoteServer.id],
    createdByUserId: f.owner.id,
  });
  const hostLocalJoint = joint.projections[0]!;
  await db.insert(channelAgents).values({ channelId: hostLocalJoint.id, agentId: f.agent.id }).onConflictDoNothing();
  const pubMsg = await createMessage(f.sourcePublic.id, "user", f.owner.id, "Public note for partner");
  const jointHeld = await postForward(app.baseUrl, f.apiKey, {
    messages: [pubMsg.id],
    targets: [`#${jointName}`],
    holdOnExternalAudience: true,
    requestId: randomUUID(),
  });
  assert.equal(jointHeld.status, 200, JSON.stringify(jointHeld.body));
  assert.equal(jointHeld.body.state, "held");
  assert.equal(jointHeld.body.holdReason, "external_audience");
  const jointExt = (jointHeld.body.externalAudienceTargets as Array<{ audience: { crossServer: boolean; expandsAudience: boolean } }>)[0]!;
  assert.equal(jointExt.audience.crossServer, true);
  assert.equal(jointExt.audience.expandsAudience, true);

  // 5. DM A (owner <-> agent) -> new DM B (bob <-> agent) triggers external_audience with outsideSourceHumanCount: 1.
  const ownerDm = await findOrCreateDM(f.server.id, f.owner.id, f.agent.id);
  assert.ok(ownerDm);
  const dmMsg = await createMessage(ownerDm.id, "user", f.owner.id, "Direct message note");
  const dmHeld = await postForward(app.baseUrl, f.apiKey, {
    messages: [dmMsg.id],
    targets: [`dm:@${f.bob.name}`],
    holdOnExternalAudience: true,
    requestId: randomUUID(),
  });
  assert.equal(dmHeld.status, 200, JSON.stringify(dmHeld.body));
  assert.equal(dmHeld.body.state, "held");
  assert.equal(dmHeld.body.holdReason, "external_audience");
  const dmExt = (dmHeld.body.externalAudienceTargets as Array<{
    audience: { outsideSourceHumanCount: number; outsideSourceAgentCount: number; crossServer: boolean; expandsAudience: boolean };
  }>)[0]!;
  assert.deepEqual(dmExt.audience, {
    outsideSourceHumanCount: 1,
    outsideSourceAgentCount: 0,
    crossServer: false,
    expandsAudience: true,
  });
  // Verify NO new DM with bob was created while held.
  assert.equal(await findHumanAgentDm(f.server.id, f.agent.id, f.bob.id), null);
});

test("externalAudienceConfirmed: forwards as the rerun does and logs once which agent newly wrote which wider targets, ids and counts only; unconfirmed, narrow, replayed or failed forwards log nothing", async ({ app }) => {
  const f = await seedForwardFixture("confirmed");
  const privMsg = await createMessage(f.sourcePrivate.id, "user", f.owner.id, "Confirmed roadmap details");
  const info = vi.spyOn(console, "info");
  try {
    const confirmedLines = () => info.mock.calls.filter((call) => call[0] === "[agent-forward] external audience confirmed by agent");
    const assertNoNames = (line: string) => {
      assert.ok(!line.includes("Confirmed roadmap details"), "no content in the log");
      assert.ok(!line.includes(f.destPublic.name), "no channel name in the log");
      assert.ok(!line.includes(f.bob.name), "no handle in the log");
      assert.ok(!line.includes("\"target\""), "no target field in the log");
    };

    // Not confirmed (today's rerun): forwarded, nothing logged.
    const plain = await postForward(app.baseUrl, f.apiKey, { messages: [privMsg.id], targets: [`#${f.destPrivate.name}`], requestId: randomUUID() });
    assert.equal(plain.body.state, "sent", JSON.stringify(plain.body));
    assert.equal(confirmedLines().length, 0);

    // Confirmed, a narrow target only (a thread of the source): nothing wider to log.
    const narrow = await postForward(app.baseUrl, f.apiKey, {
      messages: [privMsg.id],
      targets: [`#${f.sourcePrivate.name}:${privMsg.id.slice(0, 8)}`],
      externalAudienceConfirmed: true,
      requestId: randomUUID(),
    });
    assert.equal(narrow.body.state, "sent", JSON.stringify(narrow.body));
    assert.equal(confirmedLines().length, 0);

    // Confirmed, a wider channel and a DM not yet created: forwarded, and the
    // Server logs once who confirmed it, by channel id (the new DM's too).
    const requestId = randomUUID();
    const confirmedBody = {
      messages: [privMsg.id],
      targets: [`#${f.destPublic.name}`, `dm:@${f.bob.name}`],
      externalAudienceConfirmed: true,
      requestId,
    };
    const sent = await postForward(app.baseUrl, f.apiKey, confirmedBody);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.state, "sent");
    const bobDm = await findHumanAgentDm(f.server.id, f.agent.id, f.bob.id);
    assert.ok(bobDm, "the confirmed forward created the DM");
    const lines = confirmedLines();
    assert.equal(lines.length, 1);
    const logged = JSON.parse(String(lines[0]![1])) as Record<string, unknown>;
    assert.deepEqual(logged, {
      serverId: f.server.id,
      agentId: f.agent.id,
      requestId,
      sourceChannelId: f.sourcePrivate.id,
      targets: [
        { channelId: f.destPublic.id, outsideSourceHumanCount: 2, outsideSourceAgentCount: 1, crossServer: false },
        { channelId: bobDm.channelId, outsideSourceHumanCount: 1, outsideSourceAgentCount: 0, crossServer: false },
      ],
    });
    assertNoNames(String(lines[0]![1]));

    // The same request again is an idempotent replay: nothing new written, nothing logged.
    const replay = await postForward(app.baseUrl, f.apiKey, confirmedBody);
    assert.equal(replay.body.state, "sent", JSON.stringify(replay.body));
    assert.ok((replay.body.results as Array<Record<string, unknown>>).every((r) => r.replayed === true), JSON.stringify(replay.body));
    assert.equal(confirmedLines().length, 1, "a replay logs nothing");

    // Every target fails at the write (the request id reused with a different note): nothing logged.
    const failed = await postForward(app.baseUrl, f.apiKey, { ...confirmedBody, note: "Different note" });
    assert.equal(failed.body.state, "sent", JSON.stringify(failed.body));
    assert.ok((failed.body.results as Array<Record<string, unknown>>).every((r) => r.status === "failed"), JSON.stringify(failed.body));
    assert.equal(confirmedLines().length, 1, "failed targets log nothing");

    // Confirmed does not turn off the hold a request asks for, nor any other check.
    const held = await postForward(app.baseUrl, f.apiKey, {
      messages: [privMsg.id],
      targets: [`#${f.destPublic.name}`],
      holdOnExternalAudience: true,
      externalAudienceConfirmed: true,
      requestId: randomUUID(),
    });
    assert.equal(held.body.state, "held");
    assert.equal(held.body.holdReason, "external_audience");
    assert.equal(confirmedLines().length, 1, "a held request logs nothing");
  } finally {
    info.mockRestore();
  }
});

test("source refusals (not found/unreadable, short-id ambiguity visible-only, cross-source, forward-of-forward, caps, archive, unjoined, assistant denied)", async ({ app }) => {
  const f = await seedForwardFixture("refusals");
  const db = getDb();

  // 1. Unreadable private message returns identical 404 wording to missing message.
  const hiddenMsg = await createMessage(f.hiddenPrivate.id, "user", f.owner.id, "Top secret");
  const unreadable = await postForward(app.baseUrl, f.apiKey, {
    messages: [hiddenMsg.id.slice(0, 8)],
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(unreadable.status, 404);
  assert.match(String(unreadable.body.error), /was not found, or you can't read it/i);

  // 2. Short-ID ambiguity: seed 2 readable + 1 unreadable message sharing the exact same 8-hex prefix.
  const prefix = "a1b2c3d4";
  const id1 = `${prefix}-1111-4111-8111-111111111111`;
  const id2 = `${prefix}-2222-4222-8222-222222222222`;
  const idHidden = `${prefix}-3333-4333-8333-333333333333`;
  await db.insert(messages).values([
    { id: id1, channelId: f.sourcePublic.id, senderType: "user", senderId: f.owner.id, content: "Match 1", messageType: "chat" },
    { id: id2, channelId: f.sourcePrivate.id, senderType: "user", senderId: f.owner.id, content: "Match 2", messageType: "chat" },
    { id: idHidden, channelId: f.hiddenPrivate.id, senderType: "user", senderId: f.owner.id, content: "Hidden match", messageType: "chat" },
  ]);
  const ambiguous = await postForward(app.baseUrl, f.apiKey, {
    messages: [prefix],
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(ambiguous.status, 400);
  const ambigErr = String(ambiguous.body.error);
  assert.match(ambigErr, new RegExp(`${prefix} matches 2 messages you can read`));
  assert.ok(ambigErr.includes(id1));
  assert.ok(ambigErr.includes(id2));
  assert.ok(!ambigErr.includes(idHidden), "unreadable message must never leak in ambiguity candidates");
  assert.ok(!ambigErr.includes(f.hiddenPrivate.name), "unreadable channel name must never leak");

  // 3. Cross-source bundle names both conversations.
  const cross = await postForward(app.baseUrl, f.apiKey, {
    messages: [id1, id2],
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(cross.status, 400);
  assert.match(String(cross.body.error), new RegExp(`#${f.sourcePublic.name}.*#${f.sourcePrivate.name}`));

  // 4. Forward-of-forward refused with next hint `raft message resolve <id> --forwarded 1`.
  const firstFwd = await postForward(app.baseUrl, f.apiKey, {
    messages: [id1],
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(firstFwd.status, 200);
  const forwardedId = ((firstFwd.body.results as Array<Record<string, unknown>>)[0]!.messageId) as string;
  const fwdOfFwd = await postForward(app.baseUrl, f.apiKey, {
    messages: [forwardedId.slice(0, 8)],
    targets: [`#${f.destPrivate.name}`],
    requestId: randomUUID(),
  });
  assert.equal(fwdOfFwd.status, 400);
  assert.match(String(fwdOfFwd.body.error), /is a forward/i);
  assert.equal(fwdOfFwd.body.suggestedNextAction, `raft message resolve ${forwardedId.slice(0, 8)} --forwarded 1`);

  // 5. Caps: >20 messages and >10 targets.
  const tooManyMsgs = await postForward(app.baseUrl, f.apiKey, {
    messages: Array.from({ length: 21 }, () => id1),
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(tooManyMsgs.status, 400);
  assert.equal(tooManyMsgs.body.error, "At most 20 messages per forward; you gave 21. Split them into two forwards.");

  const tooManyTargets = await postForward(app.baseUrl, f.apiKey, {
    messages: [id1],
    targets: Array.from({ length: 11 }, () => `#${f.destPublic.name}`),
    requestId: randomUUID(),
  });
  assert.equal(tooManyTargets.status, 400);
  assert.equal(tooManyTargets.body.error, "At most 10 targets per forward; you gave 11. Split them into two forwards.");

  // 6. Unjoined public channel refuses whole multi-target request with zero writes.
  const beforeDestPrivateCount = (await db.select().from(messages).where(eq(messages.channelId, f.destPrivate.id))).length;
  const unjoined = await postForward(app.baseUrl, f.apiKey, {
    messages: [id1],
    targets: [`#${f.destPrivate.name}`, `#${f.unjoinedPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(unjoined.status, 403);
  assert.equal((await db.select().from(messages).where(eq(messages.channelId, f.destPrivate.id))).length, beforeDestPrivateCount);

  // 7. Archived channel refuses with 409.
  await archiveChannel(f.destPrivate.id, f.owner.id);
  const archived = await postForward(app.baseUrl, f.apiKey, {
    messages: [id1],
    targets: [`#${f.destPrivate.name}`],
    requestId: randomUUID(),
  });
  assert.equal(archived.status, 409);

  // 8. Personal assistant is denied on `messages.forward` (must use assistantForwardAsOwner).
  const assistantAgent = await createAgent(f.server.id, `AsstBot_${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  await db.update(agents).set({ assistantOwnerUserId: f.owner.id }).where(eq(agents.id, assistantAgent.id));
  const assistantDm = await findOrCreateDM(f.server.id, f.owner.id, assistantAgent.id);
  assert.ok(assistantDm);
  const assistantMsg = await createMessage(assistantDm.id, "user", f.owner.id, "Owner message");
  const assistantCred = await mintAgentCredential({
    agentId: assistantAgent.id,
    scopes: ["send", "read"],
    name: "assistant-fwd-deny",
    issuedVia: "computer",
    createdByUserId: null,
  });
  const assistantRes = await postForward(app.baseUrl, assistantCred.apiKey, {
    messages: [assistantMsg.id],
    targets: [`dm:@${f.owner.name}`],
    requestId: randomUUID(),
  });
  assert.equal(assistantRes.status, 403);
  assert.match(String(assistantRes.body.error), /personal assistant/i);

  // 9. Deleted (retracted) messages are excluded from short-ID resolution/ambiguity.
  const retractedPrefix = "d3adbeef";
  const liveMatchId = `${retractedPrefix}-1111-4111-8111-111111111111`;
  const deletedMatchId = `${retractedPrefix}-2222-4222-8222-222222222222`;
  await db.insert(messages).values([
    { id: liveMatchId, channelId: f.sourcePublic.id, senderType: "user", senderId: f.owner.id, content: "Live msg", messageType: "chat" },
    { id: deletedMatchId, channelId: f.sourcePublic.id, senderType: "user", senderId: f.owner.id, content: "Retracted msg", messageType: "chat", deletedAt: new Date() },
  ]);
  const singleLive = await postForward(app.baseUrl, f.apiKey, {
    messages: [retractedPrefix],
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(singleLive.status, 200, JSON.stringify(singleLive.body));
  assert.equal(singleLive.body.state, "sent");
});

test("transaction fence & RBAC isolation: mid-flight membership removal, agent deletion, other-agent DM / unjoined joint 404, and guest DM forbidden", async ({ app }) => {
  const f = await seedForwardFixture("fence");
  const db = getDb();

  const privSrcMsg = await createMessage(f.sourcePrivate.id, "user", f.owner.id, "Secret note");
  const pubSrcMsg = await createMessage(f.sourcePublic.id, "user", f.owner.id, "Public note");

  // 1. Source in another agent's DM and in a joint channel this agent is NOT a member of -> same 404 wording as missing.
  const otherAgentDm = await findOrCreateDM(f.server.id, f.owner.id, f.peerAgent.id);
  assert.ok(otherAgentDm);
  const otherDmMsg = await createMessage(otherAgentDm.id, "user", f.owner.id, "Private with peerAgent");
  const otherDmRes = await postForward(app.baseUrl, f.apiKey, {
    messages: [otherDmMsg.id],
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(otherDmRes.status, 404);
  assert.match(String(otherDmRes.body.error), /was not found, or you can't read it/i);

  const remoteOwner = await seedUser("unjoined_joint_remote");
  const remoteServer = await createServer("Unjoined Joint Partner", `unjoined-joint-${randomUUID().slice(0, 6)}`, remoteOwner.id);
  const unjoinedJoint = await seedJointChannel({
    name: `unjoined-joint-${randomUUID().slice(0, 6)}`,
    serverIds: [f.server.id, remoteServer.id],
    createdByUserId: f.owner.id,
  });
  // Add only peerAgent to the local joint projection; f.agent is NOT a member.
  await addAgent(unjoinedJoint.projections[0]!.id, f.peerAgent.id);
  const jointMsg = await createMessage(unjoinedJoint.canonical.id, "user", f.owner.id, "Joint secret");
  const unjoinedJointRes = await postForward(app.baseUrl, f.apiKey, {
    messages: [jointMsg.id],
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(unjoinedJointRes.status, 404);
  assert.match(String(unjoinedJointRes.body.error), /was not found, or you can't read it/i);

  // Also verify agent-to-agent DM between two OTHER agents is unreadable -> 404.
  const thirdAgent = await createAgent(f.server.id, `ThirdBot_${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const otherAgentToAgentDm = await findOrCreateAgentDM(f.server.id, f.peerAgent.id, thirdAgent.id);
  assert.ok(otherAgentToAgentDm);
  const a2aMsg = await createMessage(otherAgentToAgentDm.id, "agent", f.peerAgent.id, "Between peer and third");
  const a2aRes = await postForward(app.baseUrl, f.apiKey, {
    messages: [a2aMsg.id],
    targets: [`#${f.destPublic.name}`],
    requestId: randomUUID(),
  });
  assert.equal(a2aRes.status, 404);
  assert.match(String(a2aRes.body.error), /was not found, or you can't read it/i);

  // 2. New DM target is a server guest -> 403 forbidden, and zero DM created.
  const guest = await seedUser("fence_guest");
  await db.insert(serverMembers).values({
    serverId: f.server.id,
    userId: guest.id,
    role: "guest",
    guestChannelId: f.sourcePublic.id,
  });
  const guestDmRes = await postForward(app.baseUrl, f.apiKey, {
    messages: [pubSrcMsg.id],
    targets: [`dm:@${guest.name}`],
    requestId: randomUUID(),
  });
  assert.equal(guestDmRes.status, 403);
  assert.equal(await findHumanAgentDm(f.server.id, f.agent.id, guest.id), null);

  // 3. Pre-flight passes, then agent is removed from private SOURCE channel before persistForwardBundle -> authority_changed, zero writes.
  const serverId = asServerId(f.server.id);
  const privSourceMeta = await buildForwardedBundleMetadata({
    serverId,
    forwarderAgentId: f.agent.id,
    sourceMessageIds: [privSrcMsg.id],
  });
  await removeAgent(f.sourcePrivate.id, f.agent.id);
  const destPubBefore = (await db.select().from(messages).where(eq(messages.channelId, f.destPublic.id))).length;
  await assert.rejects(
    () => persistForwardBundle({
      destinationStorageChannelId: f.destPublic.id,
      destinationRequestChannelId: f.destPublic.id,
      senderType: "agent",
      senderId: f.agent.id,
      content: "Should fail source fence",
      randomId: `fence-src-${randomUUID()}`,
      sourceMessageIds: [privSrcMsg.id],
      requestServerId: serverId,
      metadata: { ...privSourceMeta, destinationTargetId: f.destPublic.id } as InternalForwardBundleMetadata,
    }),
    (err: unknown) => err instanceof ForwardPersistenceError && err.code === "authority_changed" && err.reason === "source_not_member",
  );
  assert.equal((await db.select().from(messages).where(eq(messages.channelId, f.destPublic.id))).length, destPubBefore);

  // 4. Pre-flight passes, then agent is removed from private TARGET channel before persistForwardBundle -> authority_changed, zero writes.
  const pubSourceMeta = await buildForwardedBundleMetadata({
    serverId,
    forwarderAgentId: f.agent.id,
    sourceMessageIds: [pubSrcMsg.id],
  });
  await removeAgent(f.destPrivate.id, f.agent.id);
  const destPrivBefore = (await db.select().from(messages).where(eq(messages.channelId, f.destPrivate.id))).length;
  await assert.rejects(
    () => persistForwardBundle({
      destinationStorageChannelId: f.destPrivate.id,
      destinationRequestChannelId: f.destPrivate.id,
      senderType: "agent",
      senderId: f.agent.id,
      content: "Should fail dest fence",
      randomId: `fence-dst-${randomUUID()}`,
      sourceMessageIds: [pubSrcMsg.id],
      requestServerId: serverId,
      metadata: { ...pubSourceMeta, destinationTargetId: f.destPrivate.id } as InternalForwardBundleMetadata,
    }),
    (err: unknown) => err instanceof ForwardPersistenceError && err.code === "authority_changed" && err.reason === "destination_not_member",
  );
  assert.equal((await db.select().from(messages).where(eq(messages.channelId, f.destPrivate.id))).length, destPrivBefore);

  // 5. Pre-flight passes, then agent is soft-deleted before persistForwardBundle -> authority_changed, zero writes.
  await deleteAgent(f.agent.id);
  await assert.rejects(
    () => persistForwardBundle({
      destinationStorageChannelId: f.destPublic.id,
      destinationRequestChannelId: f.destPublic.id,
      senderType: "agent",
      senderId: f.agent.id,
      content: "Should fail deleted-agent fence",
      randomId: `fence-del-${randomUUID()}`,
      sourceMessageIds: [pubSrcMsg.id],
      requestServerId: serverId,
      metadata: { ...pubSourceMeta, destinationTargetId: f.destPublic.id } as InternalForwardBundleMetadata,
    }),
    (err: unknown) => err instanceof ForwardPersistenceError && err.code === "authority_changed" && err.reason === "agent_not_live",
  );
  assert.equal((await db.select().from(messages).where(eq(messages.channelId, f.destPublic.id))).length, destPubBefore);
});
