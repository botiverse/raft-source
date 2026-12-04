import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { getDb } from "../db/index";
import { users } from "../db/schema";
import { formatAgentHistoryMessageLine } from "@botiverse/raft-shared";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel, getOrCreateThread } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { mintAgentCredential } from "../services/agentCredentialService";

const test = createApiTest();

// A message with thread replies says so in the agent's read of the main
// timeline (`replyCount=N` in its header), so an agent reading a DM or channel
// sees that a thread was opened under it (the agent API read never sent the
// count, only the legacy history route did).
test("an agent's history read gives each message its thread reply count", async ({ app }) => {
  const db = getDb();
  const suffix = randomUUID();
  const [owner] = await db.insert(users).values({
    email: `reply-count-${suffix}@slock.test`,
    name: `reply-count-${suffix}`,
    displayName: "Reply Count Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Reply Count", `reply-count-${suffix.slice(0, 8)}`, owner!.id);
  const agent = await createAgent(server.id, "ReplyCountBot", { runtime: "claude", model: "sonnet" });
  const channel = await createChannel(server.id, "reply-count");
  await addHuman(channel.id, owner!.id);
  await addAgent(channel.id, agent.id);

  const withThread = await createMessage(channel.id, "user", owner!.id, "a message with a thread", "chat");
  await createMessage(channel.id, "user", owner!.id, "a message without one", "chat");
  const thread = await getOrCreateThread(withThread.id, owner!.id, "user");
  await createMessage(thread.id, "user", owner!.id, "first reply", "chat");
  await createMessage(thread.id, "user", owner!.id, "second reply", "chat");

  const credential = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read"],
    name: "reply-count",
    issuedVia: "computer",
    createdByUserId: null,
  });
  const query = new URLSearchParams({ channel: "#reply-count", consume: "false" });
  const res = await fetch(`${app.baseUrl}/internal/agent-api/history?${query}`, {
    headers: { Authorization: `Bearer ${credential.apiKey}` },
  });
  const body = await res.json() as { messages?: Array<{ content?: string; replyCount?: number | null }> };
  assert.equal(res.status, 200, JSON.stringify(body));
  const byContent = new Map((body.messages ?? []).map((message) => [message.content, message]));
  assert.equal(byContent.get("a message with a thread")?.replyCount, 2);
  assert.equal(byContent.get("a message without one")?.replyCount, 0);

  const rows = body.messages ?? [];
  const header = formatAgentHistoryMessageLine("#reply-count", rows.find((m) => m.content === "a message with a thread") as never, 0, rows.length);
  assert.match(header, /replyCount=2 replyTarget=#reply-count:/);
});
