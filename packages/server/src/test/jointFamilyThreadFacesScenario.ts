import assert from "node:assert/strict";
import { eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../db";
import { channels, jointChannelServers, jointChannels } from "../db/schema";
import { acceptJointChannelInvite, createJointChannel, getOrCreateThreadForChannel, removeHuman } from "../services/channelService";
import { jointConversationFamilySql } from "../services/jointHumanMembershipAccess";
import { createMessage } from "../services/messageService";
import { deleteServer, removeMember } from "../services/serverService";
import { ensureTaskConversation } from "../services/taskConversationService";
import { createTasks } from "../services/taskService";
import type { createSeed } from "./integration/seed";

type Fixture = { db: Database; seed: ReturnType<typeof createSeed> };

/** The family before joint thread faces were in it: roots plus parent_channel_id descendants. */
function parentOnlyFamilySql(jointId: string) {
  return sql`WITH RECURSIVE joint_family(id) AS (
    SELECT local_channel_id FROM joint_channel_servers WHERE joint_channel_id=${jointId}::uuid
    UNION SELECT canonical_channel_id FROM joint_channels WHERE id=${jointId}::uuid
    UNION SELECT child.id FROM joint_family f CROSS JOIN LATERAL (
      SELECT c.id FROM channels c WHERE c.parent_channel_id=f.id OFFSET 0
    ) child
  ) SELECT id FROM joint_family`;
}

async function ids(db: Database, query: ReturnType<typeof sql>) {
  return new Set((await db.execute<{ id: string }>(query)).rows.map((row) => row.id));
}

/** Host H and participant B, a joint task conversation and, optionally, a
 * joint thread opened through B (which gives B a message-less thread face). */
async function facesFixture({ db, seed }: Fixture, withThread: boolean) {
  const hostOwner = await seed.human(), peerOwner = await seed.human(), survivor = await seed.human();
  const h = await seed.server({ owner: hostOwner, members: [survivor] });
  const b = await seed.server({ owner: peerOwner, members: [survivor] });
  const created = await createJointChannel({ hostServerId: h.id, createdByUserId: hostOwner.id, name: "family-faces",
    targetServerSlug: b.slug, invitedPeople: [`@${peerOwner.name}`], userIds: [survivor.id] });
  const target = await acceptJointChannelInvite({ inviteId: created.invites[0]!.id, targetServerId: b.id, acceptedByUserId: peerOwner.id });
  const jointId = created.jointChannel.id;
  const canonicalId = created.jointChannel.canonicalChannelId;

  const tasks = await createTasks(canonicalId, "user", hostOwner.id, [{ title: "family task" }], { initiatingServerId: h.id });
  const discussion = await ensureTaskConversation(tasks.tasks[0]!.id, { initiatingServerId: h.id, createdByUserId: hostOwner.id });
  assert.ok(discussion);
  const bTask = discussion.conversation.localByServer.get(b.id)?.localChannelId;
  assert.ok(bTask, "B has a local task face");

  let thread: { jointId: string; canonicalId: string; bFace: string } | null = null;
  if (withThread) {
    const root = await createMessage(canonicalId, "user", hostOwner.id, "family thread root");
    const opened = await getOrCreateThreadForChannel(target.id, root.id, peerOwner.id, "user");
    const [bFace] = await db.select().from(channels).where(eq(channels.id, opened.id));
    assert.equal(bFace?.serverId, b.id);
    assert.equal(bFace?.type, "thread");
    assert.equal(bFace?.parentMessageId, null, "B's thread face has no parent message");
    assert.equal(bFace?.parentChannelId, null, "so no parent pointer reaches it");
    const [threadJoint] = await db.select().from(jointChannels).where(eq(jointChannels.canonicalChannelId, opened.canonicalThreadChannelId));
    assert.ok(threadJoint);
    thread = { jointId: threadJoint.id, canonicalId: opened.canonicalThreadChannelId, bFace: opened.id };
  }
  const projections = async (serverId: string) => {
    const jointIds = [jointId, discussion.conversation.jointChannelId!, ...(thread ? [thread.jointId] : [])];
    const rows = await db.select().from(jointChannelServers).where(inArray(jointChannelServers.jointChannelId, jointIds));
    return new Map(rows.filter((row) => row.serverId === serverId).map((row) => [row.localChannelId, row.status]));
  };
  return { hostOwner, peerOwner, survivor, h, b, target, jointId, canonicalId, bTask, thread, projections };
}

/** The family holds a joint thread's local faces; without threads it is the
 * parent-pointer family it always was. */
export async function jointFamilyMembershipScenario(f: Fixture) {
  const { db } = f;
  const plain = await facesFixture(f, false);
  const plainFamily = await ids(db, jointConversationFamilySql(plain.jointId));
  assert.deepEqual(plainFamily, await ids(db, parentOnlyFamilySql(plain.jointId)), "a joint without threads keeps its family");
  assert.ok(plainFamily.has(plain.bTask), "task faces carry a parent pointer");

  const x = await facesFixture(f, true);
  const thread = x.thread!;
  const before = await ids(db, parentOnlyFamilySql(x.jointId));
  const after = await ids(db, jointConversationFamilySql(x.jointId));
  assert.ok(before.has(thread.canonicalId), "the canonical thread was already in");
  assert.equal(before.has(thread.bFace), false, "the parent-only family missed B's thread face");
  const faces = (await db.select().from(jointChannelServers).where(eq(jointChannelServers.jointChannelId, thread.jointId)))
    .map((row) => row.localChannelId);
  assert.ok(faces.includes(thread.bFace));
  assert.deepEqual(after, new Set([...before, ...faces]), "the family gains exactly the thread joint's faces");
}

/** Closing (soft-deleting) the participant server disconnects its thread face
 * with the rest of its family, and touches no other server's faces. */
export async function jointFamilyRetireScenario(f: Fixture) {
  const x = await facesFixture(f, true);
  const hostBefore = await x.projections(x.h.id);
  assert.equal((await x.projections(x.b.id)).get(x.thread!.bFace), "active");
  await deleteServer(x.b.id);
  const b = await x.projections(x.b.id);
  assert.equal(b.get(x.target.id), "disconnected");
  assert.equal(b.get(x.bTask), "disconnected");
  assert.equal(b.get(x.thread!.bFace), "disconnected", "the thread face is retired with its server");
  assert.deepEqual(await x.projections(x.h.id), hostBefore, "the host's faces are untouched");
}

/** The mirror's automatic disconnect of an emptied participant disconnects
 * its thread face too, and touches no other server's faces. */
export async function jointFamilyAutoDisconnectScenario(f: Fixture) {
  const x = await facesFixture(f, true);
  const hostBefore = await x.projections(x.h.id);
  await removeHuman(x.target.id, x.peerOwner.id, { self: true });
  assert.equal((await x.projections(x.b.id)).get(x.thread!.bFace), "active", "B still has a current identity");
  await removeMember(x.b.id, x.survivor.id);
  const b = await x.projections(x.b.id);
  assert.equal(b.get(x.target.id), "disconnected", "zero current B identities auto-disconnects B");
  assert.equal(b.get(x.bTask), "disconnected");
  assert.equal(b.get(x.thread!.bFace), "disconnected", "the thread face is disconnected with it");
  assert.deepEqual(await x.projections(x.h.id), hostBefore, "the host's faces are untouched");
}
