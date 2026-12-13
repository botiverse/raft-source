// The sanitized sidebar-order statement judges channel visibility once, in a
// CTE (sanitizedMemberSidebarOrderSql), instead of inlining the member channel
// predicate into channelOrder, pinnedChannelIds and pinnedOrder. These cases
// run the earlier statement (test/sidebarOrderLegacyStatement.ts) and the
// current one against the same rows and require the same result, field for
// field and in order, across what each array filters on.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db";
import {
  agentLounges,
  agents,
  channelHumans,
  channels,
  jointChannelServers,
  jointMembershipDepartures,
  jointMembershipRemovals,
  serverMembers,
} from "../db/schema";
import { connected } from "../test/jointHumanMembershipScenarios";
import { setJointFlags, sourceExitJoint } from "../test/jointSourceExitScenario";
import { legacySanitizedMemberSidebarOrderSql } from "../test/sidebarOrderLegacyStatement";
import { resolveHumanChannelMemberSql } from "./humanChannelMembership";
import { getSanitizedMemberSidebarOrder, removeMember, sanitizedMemberSidebarOrderSql } from "./serverService";
import { addHuman } from "./channelService";

type SidebarArrays = {
  sidebarChannelOrder?: string[] | null;
  sidebarAgentOrder?: string[] | null;
  sidebarDmOrder?: string[] | null;
  pinnedChannelIds?: string[] | null;
  pinnedAgentIds?: string[] | null;
  pinnedOrder?: string[] | null;
  hiddenDmIds?: string[] | null;
};

/** Every id in every array the statement reads, so each array meets each case. */
function everywhere(ids: string[]): Required<SidebarArrays> {
  return {
    sidebarChannelOrder: ids, sidebarAgentOrder: ids, sidebarDmOrder: ids,
    pinnedChannelIds: ids, pinnedAgentIds: ids, pinnedOrder: ids, hiddenDmIds: ids,
  };
}

async function store(db: Database, serverId: string, userId: string, arrays: SidebarArrays) {
  await db.update(serverMembers).set(arrays)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
}

/** Runs the earlier and the current statement with one predicate snapshot; asserts they agree and returns the row. */
async function parity(db: Database, serverId: string, userId: string) {
  const member = await resolveHumanChannelMemberSql({ serverId }, db);
  const sidebarMember = member({ id: sql`c.id`, type: sql`c.type` }, sql`${userId}::uuid`);
  const legacy = (await db.execute(legacySanitizedMemberSidebarOrderSql(serverId, userId, sidebarMember))).rows;
  const current = (await db.execute(sanitizedMemberSidebarOrderSql(serverId, userId, sidebarMember))).rows;
  assert.deepEqual(current, legacy, "the CTE statement returns exactly the earlier statement's row");
  const served = await getSanitizedMemberSidebarOrder(serverId, userId);
  if (legacy.length === 0) assert.equal(served, null);
  else assert.deepEqual(served?.channelOrder, (legacy[0] as { channelOrder: string[] }).channelOrder);
  return legacy[0] as Record<string, unknown> | undefined;
}

test("non-joint ids: public, private in and out, dm in and out, closed lounge, deleted, archived, agents, other server, junk, repeats", async ({ db, seed }) => {
  const owner = await seed.human(), reader = await seed.human(), other = await seed.human();
  const server = await seed.server({ owner, members: [reader, other] });
  const elsewhere = await seed.server({ owner, members: [reader] });
  const pub = await seed.channel({ server, members: [] });
  const privateIn = await seed.channel({ server, members: [reader], visibility: "private" });
  const privateOut = await seed.channel({ server, members: [other], visibility: "private" });
  const archived = await seed.channel({ server, members: [reader], archivedAt: new Date() });
  const deleted = await seed.channel({ server, members: [reader] });
  await db.update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, deleted.id));
  const otherServerPublic = await seed.channel({ server: elsewhere, members: [reader] });
  const [dmIn, dmOut] = await db.insert(channels).values([
    { serverId: server.id, name: `dm-in-${randomUUID().slice(0, 8)}`, type: "dm" },
    { serverId: server.id, name: `dm-out-${randomUUID().slice(0, 8)}`, type: "dm" },
  ]).returning();
  await db.insert(channelHumans).values([
    { channelId: dmIn!.id, userId: reader.id }, { channelId: dmOut!.id, userId: other.id },
  ]);
  const [agent, goneAgent, loungeAgent] = await db.insert(agents).values([
    { serverId: server.id, name: `live-${randomUUID().slice(0, 6)}`, creatorType: "user", creatorId: owner.id },
    { serverId: server.id, name: `gone-${randomUUID().slice(0, 6)}`, creatorType: "user", creatorId: owner.id, deletedAt: new Date() },
    { serverId: server.id, name: `lounge-${randomUUID().slice(0, 6)}`, creatorType: "user", creatorId: owner.id },
  ]).returning();
  // A lounge the reader closed (no channel_humans row for them).
  const [lounge] = await db.insert(channels).values({ serverId: server.id, name: `_lounge-${randomUUID().slice(0, 8)}`, type: "channel" }).returning();
  await db.insert(agentLounges).values({ channelId: lounge!.id, serverId: server.id, agentId: loungeAgent!.id });

  const ids = [
    pub.id, privateIn.id, privateOut.id, archived.id, deleted.id, otherServerPublic.id,
    dmIn!.id, dmOut!.id, lounge!.id, agent!.id, goneAgent!.id, loungeAgent!.id,
    randomUUID(), "not-a-uuid", pub.id.toUpperCase(), privateIn.id, pub.id,
  ];
  await store(db, server.id, reader.id, everywhere(ids));
  const row = await parity(db, server.id, reader.id);
  // The fixture reaches each branch: kept and dropped channels, dm, agent, lounge.
  assert.deepEqual(row?.channelOrder, [pub.id, privateIn.id, lounge!.id, pub.id.toUpperCase(), privateIn.id, pub.id]);
  assert.deepEqual(row?.pinnedOrder, [pub.id, privateIn.id, dmIn!.id, lounge!.id, agent!.id, loungeAgent!.id, pub.id.toUpperCase(), privateIn.id, pub.id]);
  assert.deepEqual(row?.hiddenDmIds, [dmIn!.id, lounge!.id]);

  // Different ids per array, overlapping between them.
  await store(db, server.id, reader.id, {
    sidebarChannelOrder: [privateOut.id, pub.id],
    pinnedChannelIds: [dmIn!.id, privateIn.id, archived.id],
    pinnedOrder: [agent!.id, pub.id, dmOut!.id, privateIn.id],
    sidebarAgentOrder: [goneAgent!.id, agent!.id], pinnedAgentIds: [agent!.id], sidebarDmOrder: [dmIn!.id, pub.id], hiddenDmIds: [lounge!.id],
  });
  await parity(db, server.id, reader.id);
  // The other member, who is in privateOut and not privateIn or dmIn.
  await store(db, server.id, other.id, everywhere(ids));
  await parity(db, server.id, other.id);
});

test("empty and unset arrays, and a member row that does not exist", async ({ db, seed }) => {
  const owner = await seed.human(), reader = await seed.human(), stranger = await seed.human();
  const server = await seed.server({ owner, members: [reader] });
  const pub = await seed.channel({ server, members: [] });
  await store(db, server.id, reader.id, everywhere([]));
  assert.deepEqual((await parity(db, server.id, reader.id))?.channelOrder, []);
  await store(db, server.id, reader.id, everywhere(null as unknown as string[]));
  await parity(db, server.id, reader.id);
  await store(db, server.id, reader.id, { sidebarChannelOrder: [], pinnedChannelIds: null, pinnedOrder: [pub.id] });
  assert.deepEqual((await parity(db, server.id, reader.id))?.pinnedOrder, [pub.id]);
  assert.equal(await parity(db, server.id, stranger.id), undefined);
});

test("joint copy: a J member without a channel row, a stale channel row, pending removal, disconnected projection, deleted copy", async ({ db, seed }) => {
  const x = await connected({ db, seed });
  const stale = await seed.human();
  await db.insert(serverMembers).values({ serverId: x.b.id, userId: stale.id, role: "member" });
  await db.insert(channelHumans).values({ channelId: x.target.id, userId: stale.id });
  const pub = await seed.channel({ server: x.b, members: [] });
  const ids = [x.target.id, pub.id, x.target.id];
  for (const userId of [x.peer.id, stale.id, x.owner.id]) await store(db, x.b.id, userId, everywhere(ids));

  const peerRow = await parity(db, x.b.id, x.peer.id);
  assert.deepEqual(peerRow?.channelOrder, ids, "the J member sees the joint copy");
  const staleRow = await parity(db, x.b.id, stale.id);
  assert.deepEqual(staleRow?.channelOrder, [pub.id], "a channel row on the copy without J counts for nothing");
  await parity(db, x.b.id, x.owner.id);

  // A pending removal of the peer.
  const [departure] = await db.insert(jointMembershipDepartures).values({
    jointChannelId: x.joint.jointChannel.id, serverId: x.b.id, localChannelId: x.target.id, actorUserId: x.owner.id,
  }).returning();
  await db.insert(jointMembershipRemovals).values({ departureId: departure!.id, userId: x.peer.id });
  assert.deepEqual((await parity(db, x.b.id, x.peer.id))?.channelOrder, [pub.id], "pending removal hides the copy");
  await parity(db, x.b.id, x.owner.id);
  await db.update(jointMembershipDepartures).set({ completedAt: new Date() }).where(eq(jointMembershipDepartures.id, departure!.id));
  assert.deepEqual((await parity(db, x.b.id, x.peer.id))?.channelOrder, ids);

  // The projection disconnected, then the local copy deleted.
  await db.update(jointChannelServers).set({ status: "disconnected" }).where(eq(jointChannelServers.localChannelId, x.target.id));
  assert.deepEqual((await parity(db, x.b.id, x.peer.id))?.channelOrder, [pub.id]);
  await parity(db, x.b.id, x.owner.id);
  await db.update(jointChannelServers).set({ status: "active" }).where(eq(jointChannelServers.localChannelId, x.target.id));
  await db.update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, x.target.id));
  assert.deepEqual((await parity(db, x.b.id, x.peer.id))?.channelOrder, [pub.id]);
  await parity(db, x.b.id, x.owner.id);
});

test("joint copy with the source-exit gate off and on", async ({ db, seed }) => {
  await setJointFlags(db, false);
  const x = await sourceExitJoint({ db, seed }, `sidebar-cte-${randomUUID().slice(0, 6)}`);
  // `kept`: joined J through B, then left B: no live source, still a member of H.
  const kept = await x.viaB();
  const sourced = await x.viaB();
  await removeMember(x.b.id, kept.id, { reason: "left" });
  const pub = await seed.channel({ server: x.h, members: [] });
  const privateIn = await seed.channel({ server: x.h, members: [], visibility: "private" });
  await addHuman(privateIn.id, kept.id);
  const ids = [x.hLocal, privateIn.id, pub.id, x.hLocal];
  for (const userId of [kept.id, sourced.id, x.hostOwner.id]) await store(db, x.h.id, userId, everywhere(ids));

  assert.deepEqual((await parity(db, x.h.id, kept.id))?.channelOrder, ids, "gate off: identity on H keeps the joint");
  await parity(db, x.h.id, sourced.id);
  await parity(db, x.h.id, x.hostOwner.id);

  await setJointFlags(db, true);
  assert.deepEqual((await parity(db, x.h.id, kept.id))?.channelOrder, [privateIn.id, pub.id], "gate on: no live source, no joint");
  assert.deepEqual((await parity(db, x.h.id, sourced.id))?.channelOrder, [x.hLocal, pub.id, x.hLocal]);
  await parity(db, x.h.id, x.hostOwner.id);
  // From B, the other copy.
  for (const userId of [sourced.id, x.peerOwner.id]) {
    await store(db, x.b.id, userId, everywhere([x.bLocal, x.hLocal]));
    await parity(db, x.b.id, userId);
  }
});
