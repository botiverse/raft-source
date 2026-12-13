import { asc, eq } from "drizzle-orm";
import type { Database } from "../db";
import { channelHumans, messages, serverMembers, tasks } from "../db/schema";
import type { createSeed } from "./integration/seed";
import { jointHumanReadFixture } from "./jointHumanReadFixture";

/** The fixture plus `stale` (a member of B with a CH row on B's copy, not in J) and `outsider` (a member of B in no channel). */
export async function seedJointMemberWithoutChannelRow(db: Database, seed: ReturnType<typeof createSeed>) {
  const x = await jointHumanReadFixture({ db, seed });
  const stale = await seed.human();
  const outsider = await seed.human();
  await db.insert(serverMembers).values([
    { serverId: x.b.id, userId: stale.id, role: "member" },
    { serverId: x.b.id, userId: outsider.id, role: "member" },
  ]);
  await db.insert(channelHumans).values({ channelId: x.target.id, userId: stale.id });
  const [top] = await db.select().from(messages)
    .where(eq(messages.channelId, x.joint.jointChannel.canonicalChannelId)).orderBy(asc(messages.seq)).limit(1);
  // The anchors the send path stamps (getJointThreadProjectionByLocalThread
  // resolves a face only through them): the parent message names its
  // canonical thread, the task its canonical conversation.
  await db.update(messages).set({ threadId: x.children[0]!.storage.id }).where(eq(messages.id, top!.id));
  await db.update(tasks).set({ conversationChannelId: x.children[1]!.storage.id }).where(eq(tasks.id, x.children[1]!.storage.taskId!));
  const firstIn = async (channelId: string) =>
    (await db.select().from(messages).where(eq(messages.channelId, channelId)).limit(1))[0]!;
  const threadMessage = await firstIn(x.children[0]!.storage.id);
  const taskMessage = await firstIn(x.children[1]!.storage.id);
  return { ...x, stale, outsider, top: top!, threadMessage, taskMessage };
}

