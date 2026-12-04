import assert from "node:assert/strict";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db";
import { channels, serverMembers } from "../db/schema";
import { acceptJointChannelInvite, addHuman, archiveChannel, createJointChannel, unarchiveChannel } from "../services/channelService";
import { transitionMemberRole } from "../services/serverService";
import { withLockedChannelActorCapability } from "../lib/channelActorPermissions";
import { runWithPersonSession } from "../lib/personSessionContext";
import type { createSeed } from "./integration/seed";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function blocked(db: Database) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT count(*)::int n FROM pg_stat_activity
      WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock'`);
    if (Number(r.rows[0]?.n) > 0) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.fail("the competing write did not wait for the first one's lock");
}

/**
 * Real PostgreSQL only (#wg-rbac:#133): a person archiving from another
 * server's copy B on their host H admin role, against the host demoting them,
 * in both orders. Their H member row is locked with B's (lockComputedJointActor,
 * servers then member rows by server id, before the flag and J), so whichever
 * commits first decides, and neither deadlocks. No sleep orders them.
 */
export async function jointHostFollowsPersonConcurrency({ db, seed }: { db: Database; seed: ReturnType<typeof createSeed> }) {
  const hOwner = await seed.human(), bOwner = await seed.human(), p = await seed.human();
  const h = await seed.server({ owner: hOwner, members: [p] });
  const b = await seed.server({ owner: bOwner, members: [p] });
  await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, h.id), eq(serverMembers.userId, p.id)));
  const made = await createJointChannel({ hostServerId: h.id, createdByUserId: hOwner.id, name: "host-follows-race",
    targetServerSlug: b.slug, invitedPeople: [`@${bOwner.name}`] });
  const bCopy = (await acceptJointChannelInvite({ inviteId: made.invites[0]!.id, targetServerId: b.id, acceptedByUserId: bOwner.id })).id;
  await addHuman(bCopy, p.id);
  const archiveFromB = () => runWithPersonSession({ userId: p.id, full: true }, () => withLockedChannelActorCapability(
    { serverId: b.id, channelId: bCopy, actorType: "user", actorId: p.id, capability: "archiveChannels" },
    (tx) => archiveChannel(bCopy, p.id, tx),
  ));
  const archivedAt = async () => (await db.select({ archivedAt: channels.archivedAt }).from(channels).where(eq(channels.id, made.channel.id)))[0]!.archivedAt;

  // 1. The demotion commits first: the archive waits for P's H member row, then is refused.
  {
    const ready = latch(), release = latch();
    const demotion = db.transaction(async () => {
      await transitionMemberRole({ serverId: h.id, actorUserId: hOwner.id, targetUserId: p.id, nextRole: "member" });
      ready.resolve();
      await release.promise;
    });
    await Promise.race([ready.promise, demotion]);
    const archive = archiveFromB().then(() => null, (error: unknown) => error);
    try {
      await blocked(db);
    } finally {
      release.resolve();
      await demotion;
    }
    assert.match(String(await archive), /Channel capability required/);
    assert.equal(await archivedAt(), null, "a demoted host admin cannot finish an archive from another copy");
  }
  await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, h.id), eq(serverMembers.userId, p.id)));
  // 2. The archive holds P's H member row: the demotion waits, the archive commits.
  {
    const ready = latch(), release = latch();
    const archive = runWithPersonSession({ userId: p.id, full: true }, () => withLockedChannelActorCapability(
      { serverId: b.id, channelId: bCopy, actorType: "user", actorId: p.id, capability: "archiveChannels" },
      async (tx) => {
        const archived = await archiveChannel(bCopy, p.id, tx);
        ready.resolve();
        await release.promise;
        return archived;
      },
    ));
    await Promise.race([ready.promise, archive]);
    const demotion = transitionMemberRole({ serverId: h.id, actorUserId: hOwner.id, targetUserId: p.id, nextRole: "member" });
    try {
      await blocked(db);
    } finally {
      release.resolve();
      await archive;
    }
    await demotion;
    assert.ok(await archivedAt(), "the archive under the held host standing committed");
  }
  await unarchiveChannel(made.channel.id);
}
