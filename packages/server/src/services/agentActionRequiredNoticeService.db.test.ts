// #proj-notification:#8 (Warden): postAgentActionRequiredNotice skips recipients
// who are no longer current non-Guest members of the agent's server and never
// creates or reopens a DM for them.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { dbTest as test } from "../test/integration/dbTest";
import { agents, channelHumans, channels, messages, serverMembers } from "../db/schema";
import { seedBoundGuest } from "../test/guestFixture";
import { withChannelDelivery } from "../test/orchestratorStub";
import { postAgentActionRequiredNotice } from "./agentActionRequiredNoticeService";

const noopIo = {
  to: () => ({ emit: () => {} }),
  in: () => ({ in: () => ({ socketsJoin: () => {} }), socketsJoin: () => {}, emit: () => {} }),
  emit: () => {},
};
const noopOrchestrator = withChannelDelivery({ deliverMessage: async () => ({ status: "queued" }) });

test("#proj-notification:#8: postAgentActionRequiredNotice skips former members and Guests without creating a DM, and posts for current non-Guest members", async ({ db, seed }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const former = await seed.human();
  const guest = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  await seedBoundGuest({ serverId: server.id, userId: guest.id });

  const createAgent = async (name: string, creatorId: string) => {
    const [row] = await db.insert(agents).values({
      serverId: server.id,
      name,
      runtime: "claude",
      creatorType: "user",
      creatorId,
    }).returning({ id: agents.id });
    return row!.id;
  };

  const memberAgentId = await createAgent("member-agent", member.id);
  const formerAgentId = await createAgent("former-agent", former.id);
  const guestAgentId = await createAgent("guest-agent", guest.id);

  const countDmsForUser = async (userId: string) => {
    const rows = await db
      .select({ id: channels.id })
      .from(channels)
      .innerJoin(channelHumans, eq(channelHumans.channelId, channels.id))
      .where(and(eq(channels.serverId, server.id), eq(channels.type, "dm"), eq(channelHumans.userId, userId)));
    return rows.length;
  };

  // 1. Former member (no server_members row) -> refused, zero DM created.
  const postedFormer = await postAgentActionRequiredNotice(noopIo as never, noopOrchestrator as never, {
    agentId: formerAgentId,
    notice: { kind: "runtime_error", requiredAction: "user_model_access" },
  });
  assert.equal(postedFormer, false);
  assert.equal(await countDmsForUser(former.id), 0);

  // 2. Guest (role = "guest") -> refused, zero DM created.
  const postedGuest = await postAgentActionRequiredNotice(noopIo as never, noopOrchestrator as never, {
    agentId: guestAgentId,
    notice: { kind: "runtime_error", requiredAction: "user_model_access" },
  });
  assert.equal(postedGuest, false);
  assert.equal(await countDmsForUser(guest.id), 0);

  // 3. Explicit ownerUserId pointing to a Guest -> also refused.
  const postedExplicitGuest = await postAgentActionRequiredNotice(noopIo as never, noopOrchestrator as never, {
    agentId: memberAgentId,
    ownerUserId: guest.id,
    notice: { kind: "runtime_error", requiredAction: "user_model_access" },
  });
  assert.equal(postedExplicitGuest, false);
  assert.equal(await countDmsForUser(guest.id), 0);

  // 4. Current non-Guest member -> posts notice in DM.
  const postedMember = await postAgentActionRequiredNotice(noopIo as never, noopOrchestrator as never, {
    agentId: memberAgentId,
    notice: { kind: "runtime_error", requiredAction: "user_model_access" },
  });
  assert.equal(postedMember, true);
  assert.equal(await countDmsForUser(member.id), 1);

  // 5. After that member leaves the server -> subsequent notices are refused and post no further messages.
  const [dmRow] = await db
    .select({ id: channels.id })
    .from(channels)
    .innerJoin(channelHumans, eq(channelHumans.channelId, channels.id))
    .where(and(eq(channels.serverId, server.id), eq(channels.type, "dm"), eq(channelHumans.userId, member.id)));
  const beforeCount = (await db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, dmRow!.id))).length;
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, member.id)));

  const postedAfterLeave = await postAgentActionRequiredNotice(noopIo as never, noopOrchestrator as never, {
    agentId: memberAgentId,
    notice: { kind: "runtime_error", requiredAction: "user_model_access" },
  });
  assert.equal(postedAfterLeave, false);
  const afterCount = (await db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, dmRow!.id))).length;
  assert.equal(afterCount, beforeCount);
});
