// Contract v0.3 §18.5–§18.11 (joint channel limits): a free host's joints
// under the external channel rule (33; the Free hosting limit was retired,
// #wg-rbac:559b3fff), the external channel rules on a joint invite accept,
// and AppSumo's hosted-joint limit.
// Every scenario builds its own servers and plans from scratch.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { APPSUMO_PLAN_LIMITS } from "@botiverse/raft-shared";
import { appSumoLicenseBindings, appSumoLicenses, channels, jointChannels, jointChannelServers, jointMembershipDepartures, servers, users } from "../db/schema";
import { parseAppSumoLicenseKey } from "./appSumoContracts";
import { seedBoundGuest } from "../test/guestFixture";
import { cleanJointMembershipDepartureBatch, type JointMembershipDepartureId } from "./jointMembershipDeparture";
import { createServer, deleteServer } from "./serverService";
import {
  acceptJointChannelInvite,
  acceptJointChannelInvites,
  createChannel,
  archiveChannel,
  createJointChannel,
  disconnectJointChannel,
  getOrCreateThreadForChannel,
  inviteServerToJointChannel,
  unarchiveChannel,
} from "./channelService";
import { createMessage } from "./messageService";
import { startChannelToJointConversion } from "./channelConversionService";
import {
  countHostedJointChannels,
  JointChannelLimitError,
} from "./jointChannelLimitService";
import { ExternalChannelLimitError } from "./externalChannelLimitService";

type Plan = "free" | "founder" | "partner" | "pro";
type Seeded = { owner: typeof users.$inferSelect; server: Awaited<ReturnType<typeof createServer>> };

async function seedServer(label: string, plan: Plan): Promise<Seeded> {
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`,
    name: `${label}-${suffix}`,
    displayName: label,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const server = await createServer(`${label} ${suffix}`, `${label}-${suffix}`, owner.id);
  await setPlan(server.id, plan);
  return { owner, server };
}

async function setPlan(serverId: string, plan: Plan) {
  await getDb().update(servers).set({ plan }).where(eq(servers.id, serverId));
}

async function createJoint(host: Seeded, targets: Seeded[] = []) {
  return createJointChannel({
    hostServerId: host.server.id,
    createdByUserId: host.owner.id,
    name: `joint-${randomUUID().slice(0, 8)}`,
    jointInvites: targets.map((target) => ({ targetServerSlug: target.server.slug, invitedPeople: [target.owner.email] })),
  });
}

function inviteFor(result: Awaited<ReturnType<typeof createJoint>>, target: Seeded) {
  const invite = result.invites.find((row) => row.toServerId === target.server.id);
  assert.ok(invite, "invite for target");
  return invite;
}

async function accept(inviteId: string, target: Seeded) {
  return acceptJointChannelInvite({ inviteId, targetServerId: target.server.id, acceptedByUserId: target.owner.id });
}

async function invite(localChannelId: string, from: Seeded, target: Seeded) {
  return inviteServerToJointChannel({
    localChannelId,
    fromServerId: from.server.id,
    invitedByUserId: from.owner.id,
    targetServerSlug: target.server.slug,
    invitedPeople: [target.owner.email],
  });
}

function rejectsWith(code: "joint_server_limit" | "joint_channel_plan_limit_reached") {
  return (error: unknown) => error instanceof JointChannelLimitError && error.code === code;
}

// A free host (task #32's slot, now the external channel rule): a free server
// is in at most one external channel, so it hosts at most one joint another
// server has joined. A joint whose host copy is archived is not one (cindyz,
// #wg-rbac:559b3fff), and unarchiving it re-checks the rule.

async function startConversion(host: Seeded) {
  const channel = await createChannel(host.server.id, `convert-${randomUUID().slice(0, 8)}`, "convert me", "channel");
  return startChannelToJointConversion({ serverId: host.server.id, sourceChannelId: channel.id, createdByUserId: host.owner.id, mode: "fenced" });
}

/**
 * A first join of a free host's second connected joint at accept: the host's
 * external channel rule refuses it (assertJointHostCanConnect).
 */
function hostExternalRejection(hostServerId: string) {
  return (error: unknown) => error instanceof ExternalChannelLimitError
    && error.code === "free_external_limit" && error.limitSide === "host" && error.limitServerId === hostServerId;
}

test("33: a free host's joints nobody has joined do not use the slot: create, convert and invite all go through", async ({ db: _db }) => {
  const host = await seedServer("host", "free");
  const x = await seedServer("x", "founder");
  const y = await seedServer("y", "founder");
  const z = await seedServer("z", "founder");
  await createJoint(host, [x]);
  const b = await createJoint(host, [y]);
  assert.equal((await startConversion(host)).status, "pending");
  await invite(b.channel.id, host, z);
  assert.equal(await countHostedJointChannels(getDb(), host.server.id), 0);
});

test("33a: once a server joins A, every first join of another joint is refused by the external channel rule", async ({ db: _db }) => {
  const host = await seedServer("host", "free");
  const x = await seedServer("x", "founder");
  const y = await seedServer("y", "founder");
  const z = await seedServer("z", "founder");
  const a = await createJoint(host, [x]);
  const b = await createJoint(host, [y]);
  await accept(inviteFor(a, x).id, x);
  assert.equal(await countHostedJointChannels(getDb(), host.server.id), 1);

  await assert.rejects(() => accept(inviteFor(b, y).id, y), hostExternalRejection(host.server.id));
  // No hosting-limit preflight any more: an invite or a new joint is only
  // pending, and its accept is refused the same way. Nothing connects.
  const toB = await invite(b.channel.id, host, z);
  await assert.rejects(() => accept(toB.invites[0]!.id, z), hostExternalRejection(host.server.id));
  const c = await createJoint(host, [z]);
  await assert.rejects(() => accept(inviteFor(c, z).id, z), hostExternalRejection(host.server.id));
  assert.deepEqual(await activeServerIds(b.jointChannel.id), [host.server.id]);
  assert.deepEqual(await activeServerIds(c.jointChannel.id), [host.server.id]);

  // A itself keeps working: inviting and adding a third server is not checked.
  const sent = await invite(a.channel.id, host, z);
  await accept(sent.invites[0]!.id, z);
  assert.equal(await countHostedJointChannels(getDb(), host.server.id), 1);
});

test("33a2: archiving A's host copy frees the free host's slot; unarchiving A while B is joined is refused", async ({ db: _db }) => {
  const host = await seedServer("host", "free");
  const x = await seedServer("x", "founder");
  const y = await seedServer("y", "founder");
  const a = await createJoint(host, [x]);
  const b = await createJoint(host, [y]);
  await accept(inviteFor(a, x).id, x);
  await assert.rejects(() => accept(inviteFor(b, y).id, y), hostExternalRejection(host.server.id));

  // Archived, A is no external channel (cindyz: an archived one does not
  // take the slot), so B may connect.
  await archiveChannel(a.channel.id, host.owner.id);
  assert.equal(await countHostedJointChannels(getDb(), host.server.id), 0);
  await accept(inviteFor(b, y).id, y);
  assert.deepEqual(await activeServerIds(b.jointChannel.id), [host.server.id, y.server.id].sort());

  // Unarchiving A would put the free host in a second external channel.
  await assert.rejects(() => unarchiveChannel(a.channel.id), (error: unknown) =>
    error instanceof ExternalChannelLimitError && error.code === "free_external_limit");
  const [stillArchived] = await getDb().select({ archivedAt: channels.archivedAt }).from(channels).where(eq(channels.id, a.channel.id));
  assert.ok(stillArchived?.archivedAt, "A stays archived");
});

test("33b: X disconnecting from A frees the slot for B; X coming back to A while B is joined is rejected", async ({ db: _db }) => {
  const host = await seedServer("host", "free");
  const x = await seedServer("x", "founder");
  const y = await seedServer("y", "founder");
  const a = await createJoint(host, [x]);
  const b = await createJoint(host, [y]);
  const xLocal = await accept(inviteFor(a, x).id, x);
  await assert.rejects(() => accept(inviteFor(b, y).id, y), hostExternalRejection(host.server.id));

  await disconnectJointChannel(xLocal.id, x.owner.id);
  assert.equal(await countHostedJointChannels(getDb(), host.server.id), 0);
  // The disconnect's membership cleanup finishes before X may come back.
  for (const departure of await getDb().select().from(jointMembershipDepartures).where(eq(jointMembershipDepartures.localChannelId, xLocal.id))) {
    while (!await cleanJointMembershipDepartureBatch(departure.id as JointMembershipDepartureId, { revoke: async () => {} }));
  }
  // While A is alone again the host may invite X back...
  const reinvite = await invite(a.channel.id, host, x);
  // ...but B takes the slot first, so X's reconnect is a first join of A.
  const yInvite = await invite(b.channel.id, host, y);
  await accept(yInvite.invites[0]!.id, y);
  await assert.rejects(() => accept(reinvite.invites[0]!.id, x), hostExternalRejection(host.server.id));
});

test("33c: a deleted server does not keep the slot", async ({ db: _db }) => {
  const host = await seedServer("host", "free");
  const x = await seedServer("x", "founder");
  const y = await seedServer("y", "founder");
  const a = await createJoint(host, [x]);
  const b = await createJoint(host, [y]);
  await accept(inviteFor(a, x).id, x);
  await deleteServer(x.server.id);
  assert.equal(await countHostedJointChannels(getDb(), host.server.id), 0);
  await accept(inviteFor(b, y).id, y);
});

test("33d: paid hosts are not capped; after a downgrade existing joints stay and only new first joins are blocked", async ({ db: _db }) => {
  const host = await seedServer("host", "founder");
  const x = await seedServer("x", "founder");
  const y = await seedServer("y", "founder");
  const z = await seedServer("z", "founder");
  const w = await seedServer("w", "founder");
  const a = await createJoint(host, [x]);
  const b = await createJoint(host, [y]);
  const c = await createJoint(host, [w]);
  await accept(inviteFor(a, x).id, x);
  await accept(inviteFor(b, y).id, y);
  assert.equal(await countHostedJointChannels(getDb(), host.server.id), 2);

  await setPlan(host.server.id, "free");
  // Both connected joints keep working, including adding servers to them.
  const sent = await invite(b.channel.id, host, z);
  await accept(sent.invites[0]!.id, z);
  // A first join of a third joint is not, by the external channel rule.
  await assert.rejects(() => accept(inviteFor(c, w).id, w), hostExternalRejection(host.server.id));
});

test("33e: joint sub-threads the free server opens elsewhere never use its slot", async ({ db: _db }) => {
  const free = await seedServer("free", "free");
  const peer = await seedServer("peer", "founder");
  const x = await seedServer("x", "founder");

  // A thread the free server opens in another server's joint records the
  // free server as creator of the sub-thread joint, and the peer has a
  // projection of it; it is still not hosting.
  const other = await createJoint(peer, [free]);
  const accepted = await accept(inviteFor(other, free).id, free);
  const parent = await createMessage(other.jointChannel.canonicalChannelId, "user", free.owner.id, "parent");
  await getOrCreateThreadForChannel(accepted.id, parent.id, free.owner.id, "user");
  const [threadJoint] = await getDb().select({ id: jointChannels.id }).from(jointChannels)
    .where(eq(jointChannels.createdByServerId, free.server.id));
  assert.ok(threadJoint, "the sub-thread joint is recorded as created by the free server");
  assert.equal(await countHostedJointChannels(getDb(), free.server.id), 0);

  const own = await createJoint(free, [x]);
  // A free server already in an external channel hosts no second one (the external channel rule).
  await assert.rejects(() => accept(inviteFor(own, x).id, x), hostExternalRejection(free.server.id));
  await setPlan(free.server.id, "founder");
  await accept(inviteFor(own, x).id, x);
  assert.equal(await countHostedJointChannels(getDb(), free.server.id), 1);
});


// The free-plan rules of external channels (no per-joint free-server cap, no
// grace): a free server is in at most one external channel; existing
// channels over a limit are never frozen, only new connections are blocked.

async function seedServerOwnedBy(owner: typeof users.$inferSelect, label: string, plan: Plan): Promise<Seeded> {
  const suffix = randomUUID().slice(0, 8);
  const server = await createServer(`${label} ${suffix}`, `${label}-${suffix}`, owner.id);
  await setPlan(server.id, plan);
  return { owner, server };
}

function rejectsWithConnectingLimit(serverId: string) {
  return (error: unknown) => error instanceof ExternalChannelLimitError
    && error.code === "free_external_limit" && error.limitSide === "connecting" && error.limitServerId === serverId;
}

async function activeServerIds(jointId: string) {
  const rows = await getDb().select({ serverId: jointChannelServers.serverId }).from(jointChannelServers)
    .where(and(eq(jointChannelServers.jointChannelId, jointId), eq(jointChannelServers.status, "active")));
  return rows.map((row) => row.serverId).sort();
}

/** A free host and two free participants accepted: three free servers. */
async function externalJointWithThreeFree() {
  const host = await seedServer("ext-host", "free");
  const freeA = await seedServer("ext-free-a", "free");
  const freeB = await seedServer("ext-free-b", "free");
  const created = await createJoint(host, [freeA, freeB]);
  await accept(inviteFor(created, freeA).id, freeA);
  await accept(inviteFor(created, freeB).id, freeB);
  return { host, freeA, freeB, created, jointId: created.jointChannel.id, hostLocal: created.channel.id };
}

test("a joint takes a third free server, at create, invite and accept", async ({ db: _db }) => {
  const { host, freeA, freeB, created, jointId } = await externalJointWithThreeFree();
  assert.deepEqual(await activeServerIds(jointId), [host.server.id, freeA.server.id, freeB.server.id].sort());

  // A fourth free server can be invited and accepted too.
  const freeC = await seedServer("ext-free-c", "free");
  const invited = await invite(created.channel.id, host, freeC);
  await accept(invited.invites[0]!.id, freeC);
  assert.equal((await activeServerIds(jointId)).length, 4);
});

test("a free server already in an external channel is refused a second by a joint invite accept; a paid one is not", async ({ db: _db }) => {
  const host1 = await seedServer("ext-host-1", "founder");
  const host2 = await seedServer("ext-host-2", "founder");
  const free = await seedServer("ext-free", "free");
  const paid = await seedServer("ext-paid", "founder");
  const first = await createJoint(host1, [free, paid]);
  const second = await createJoint(host2, [free, paid]);

  await accept(inviteFor(first, free).id, free);
  await assert.rejects(() => accept(inviteFor(second, free).id, free), rejectsWithConnectingLimit(free.server.id));
  assert.deepEqual(await activeServerIds(second.jointChannel.id), [host2.server.id]);

  await accept(inviteFor(first, paid).id, paid);
  await accept(inviteFor(second, paid).id, paid);
  assert.deepEqual(await activeServerIds(second.jointChannel.id), [host2.server.id, paid.server.id].sort());
});

test("a batch accept that would put a free server in a second external channel is refused as a whole", async ({ db: _db }) => {
  const host1 = await seedServer("ext-host-1", "founder");
  const host2 = await seedServer("ext-host-2", "founder");
  const acceptor = (await seedServer("acceptor-home", "founder")).owner;
  const free = await seedServerOwnedBy(acceptor, "ext-free", "free");
  const paid = await seedServerOwnedBy(acceptor, "ext-paid", "founder");
  const first = await createJoint(host1, [free]);
  await accept(inviteFor(first, free).id, free);

  const second = await createJoint(host2, [free, paid]);
  await assert.rejects(
    () => acceptJointChannelInvites({ inviteIds: [inviteFor(second, free).id, inviteFor(second, paid).id], acceptedByUserId: acceptor.id }),
    rejectsWithConnectingLimit(free.server.id),
  );
  assert.deepEqual(await activeServerIds(second.jointChannel.id), [host2.server.id], "nothing connected");
  await acceptJointChannelInvites({ inviteIds: [inviteFor(second, paid).id], acceptedByUserId: acceptor.id });
  assert.deepEqual(await activeServerIds(second.jointChannel.id), [host2.server.id, paid.server.id].sort());
});


// JOINT_HOST (Tenny): the AppSumo plan keeps its own hosted-joint limit
// (joint_channel_plan_limit_reached), counted as the external channel limit
// counts (an archived host copy is not counted), and the external channel
// rule is checked before it.

/** `extraTarget`: one more joint, invited before the limit is reached (creating one at the limit is preflight-refused). */
async function appSumoHostAtLimit(extraTarget: Seeded) {
  const host = await seedServer("appsumo-host", "free");
  const key = parseAppSumoLicenseKey(randomUUID())!;
  await getDb().insert(appSumoLicenses).values({ productId: "fixture", licenseKey: key, tier: 1, status: "active", verifiedAt: new Date() });
  await getDb().insert(appSumoLicenseBindings).values({ serverId: host.server.id, productId: "fixture", originalLicenseKey: key, currentLicenseKey: key, boundByUserId: host.owner.id });
  const limit = APPSUMO_PLAN_LIMITS[1].maxHostedJointChannels;
  const hosted = [];
  for (let n = 0; n < limit; n += 1) {
    const partner = await seedServer(`appsumo-partner-${n}`, "founder");
    hosted.push({ joint: await createJoint(host, [partner]), partner });
  }
  const extra = await createJoint(host, [extraTarget]);
  for (const { joint, partner } of hosted) await accept(inviteFor(joint, partner).id, partner);
  return { host, hosted: hosted.map((row) => row.joint), limit, extra };
}

test("JOINT_HOST: an AppSumo host's hosted-joint limit does not count a joint whose host copy is archived", async ({ db: _db }) => {
  const next = await seedServer("appsumo-next", "founder");
  const { host, hosted, limit, extra } = await appSumoHostAtLimit(next);
  assert.equal(await countHostedJointChannels(getDb(), host.server.id), limit);
  await assert.rejects(() => accept(inviteFor(extra, next).id, next), rejectsWith("joint_channel_plan_limit_reached"));

  // Archived, as the external channel count leaves it out: the slot is free again.
  await getDb().update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, hosted[0]!.channel.id));
  assert.equal(await countHostedJointChannels(getDb(), host.server.id), limit - 1);
  await accept(inviteFor(extra, next).id, next);
  assert.deepEqual(await activeServerIds(extra.jointChannel.id), [host.server.id, next.server.id].sort());
});

test("JOINT_HOST: the external channel rule is checked before an AppSumo host's hosted-joint limit", async ({ db: _db }) => {
  // A free server already in an external channel (a bound Guest).
  const free = await seedServer("appsumo-free-target", "free");
  await seedBoundGuest({ serverId: free.server.id, userId: (await seedServer("appsumo-guest", "free")).owner.id });
  const { host, extra } = await appSumoHostAtLimit(free);
  // Both limits refuse; the external channel rule's refusal is the one met.
  await assert.rejects(() => accept(inviteFor(extra, free).id, free), rejectsWithConnectingLimit(free.server.id));
  assert.deepEqual(await activeServerIds(extra.jointChannel.id), [host.server.id]);
});
