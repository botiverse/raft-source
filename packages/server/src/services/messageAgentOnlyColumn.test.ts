// Notifications noise cut, step 1d: messages.agent_only is written once at
// insert from the registry (SYSTEM_MESSAGE_AUDIENCE `agents`,
// systemMessageAgentOnly): true for an agents-only system kind, false for an
// `everyone` kind and for an ordinary message.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { agents, channelAgents, channelHumans, channels, messages, serverMembers, servers, users } from "../db/schema";
import { withChannelDelivery } from "../test/orchestratorStub";
import {
  broadcastSystemMessage,
  createMessage,
  persistPreparedSystemMessage,
  prepareSystemMessageForOrderedDelivery,
} from "./messageService";

function createIoStub() {
  const roomChain = { in() { return roomChain; }, socketsJoin() {} };
  return { to() { return { emit() {} }; }, in() { return roomChain; } } as any;
}

async function seed() {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: "agent-only-owner@slock.test", name: "ao-owner", passwordHash: "x", emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({ name: "Agent Only", slug: "agent-only-column", ownerId: owner!.id }).returning();
  await db.insert(serverMembers).values({ serverId: server!.id, userId: owner!.id, role: "owner" });
  const [agent] = await db.insert(agents).values({ serverId: server!.id, name: "ao-agent", runtime: "codex" }).returning();
  const [channel] = await db.insert(channels).values({ serverId: server!.id, name: "ao-channel", type: "channel" }).returning();
  await db.insert(channelHumans).values({ channelId: channel!.id, userId: owner!.id });
  await db.insert(channelAgents).values({ channelId: channel!.id, agentId: agent!.id });
  return { owner: owner!, agent: agent!, channel: channel! };
}

async function storedAgentOnly(messageId: string): Promise<boolean> {
  const [row] = await getDb().select({ agentOnly: messages.agentOnly }).from(messages).where(eq(messages.id, messageId));
  assert.ok(row);
  return row.agentOnly;
}

test("an agents-only system message is written agent_only=true; everyone kinds and ordinary messages false", async ({ db: _db }) => {
  const f = await seed();
  const orchestrator = withChannelDelivery({ deliverMessage: async () => ({ status: "queued" }) }) as any;

  // The real broadcast path of both agents-only kinds.
  const unfollow = await broadcastSystemMessage(createIoStub(), orchestrator, f.channel.id, "@ao-agent stopped following this thread.", {
    inboxFactPolicy: { mode: "skip", producer: "channel.self_unfollow_thread", reason: "test" },
  });
  const hint = await broadcastSystemMessage(createIoStub(), orchestrator, f.channel.id, "Your server role is now admin.", {
    inboxFactPolicy: {
      mode: "record",
      producer: "agent.server_role_hint",
      reason: "test",
      causalActor: { type: "user", id: f.owner.id },
    },
    targetAgentIds: [f.agent.id],
  });
  assert.equal(await storedAgentOnly(unfollow.id), true);
  assert.equal(await storedAgentOnly(hint.id), true);

  const everyone = await broadcastSystemMessage(createIoStub(), orchestrator, f.channel.id, "Channel renamed.", {
    inboxFactPolicy: {
      mode: "record",
      producer: "channel.rename",
      reason: "test",
      causalActor: { type: "user", id: f.owner.id },
    },
  });
  assert.equal(await storedAgentOnly(everyone.id), false);

  // Ordinary chat, even if a caller passes an agents-only subtype on it.
  const chat = await createMessage(f.channel.id, "user", f.owner.id, "hello");
  assert.equal(await storedAgentOnly(chat.id), false);
  const chatWithSubtype = await createMessage(f.channel.id, "user", f.owner.id, "hi", "chat", undefined, {
    systemSubtype: "channel.self_unfollow_thread",
  });
  assert.equal(await storedAgentOnly(chatWithSubtype.id), false);

  // The prepared (ordered-delivery) path.
  const prepared = await prepareSystemMessageForOrderedDelivery(f.channel.id, "prepared hint", "agent-only-prepared-event", {
    systemSubtype: "agent.server_role_hint",
  });
  assert.equal(prepared.agentOnly, true);
  const persisted = await persistPreparedSystemMessage(prepared);
  assert.equal(await storedAgentOnly(persisted.message.id), true);
});
