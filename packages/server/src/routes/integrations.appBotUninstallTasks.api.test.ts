import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { channelAgents, oauthClientInstalls, oauthClients, taskEvents, tasks } from "../db/schema";
import { createManagedAppBot } from "../services/appBotIdentityService";
import { addHuman, createChannel } from "../services/channelService";
import { createOAuthClient } from "../services/oauthService";
import * as taskService from "../services/taskService";
import { createServer, headers, installFakeIo, seedUser } from "./channels.api.fixtures";

// Uninstalling an App deletes its Bot's agent without deleteAgent; the Bot's
// task claims are released as a deleted agent's are (status kept, no
// claimant), and every surface showing them hears task:updated after commit.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

test("uninstalling an App releases the tasks its Bot had claimed, keeping their status", async ({ app }) => {
  const owner = await seedUser("bot-uninstall-tasks-owner@slock.test", "bot-uninstall-tasks-owner");
  const publisher = await createServer("Bot Uninstall Publisher", "bot-uninstall-publisher", owner.id);
  const server = await createServer("Bot Uninstall Tasks", "bot-uninstall-tasks", owner.id);
  const { client } = await createOAuthClient({
    serverId: publisher.id,
    createdByUserId: owner.id,
    clientId: `bot-uninstall-${randomUUID().slice(0, 8)}`,
    name: "Bot Uninstall App",
    appType: "third_party_global",
    enableBot: true,
  });
  await getDb().update(oauthClients).set({ publishStatus: "published" }).where(eq(oauthClients.id, client.id));
  const [install] = await getDb().insert(oauthClientInstalls).values({
    serverId: server.id,
    clientId: client.id,
    installedByUserId: owner.id,
    status: "active",
    botGrant: "granted",
  }).returning();
  const bot = await getDb().transaction((tx) => createManagedAppBot(tx, { installId: install!.id, serverId: server.id }));

  const channel = await createChannel(server.id, `bot-uninstall-${randomUUID().slice(0, 8)}`);
  await addHuman(channel.id, owner.id);
  await getDb().insert(channelAgents).values({ channelId: channel.id, agentId: bot.agentId }).onConflictDoNothing();
  const { tasks: [task] } = await taskService.createTasks(channel.id, "user", owner.id, [{ title: "the bot's" }]);
  await taskService.claimTask(task.id, "agent", bot.agentId);
  const [before] = await getDb().select().from(tasks).where(eq(tasks.id, task.id));
  assert.equal(before.claimedById, bot.agentId);

  const events = installFakeIo(app.app);
  const res = await fetch(`${app.baseUrl}/api/integrations/marketplace/${client.id}/install`, {
    method: "DELETE",
    headers: headers(await tokenForHuman(owner.email), server.id),
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal("releasedTaskIds" in (await res.json() as object), false, "the response shape is unchanged");

  const [after] = await getDb().select().from(tasks).where(eq(tasks.id, task.id));
  assert.equal(after.claimedById, null, "claim released");
  assert.equal(after.claimedByType, null);
  assert.equal(after.claimedAt, null);
  assert.equal(after.status, before.status, "status unchanged");
  const released = await getDb().select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
  assert.ok(released.some((event) => event.eventType === "assignee_changed"
    && (event.payload as { reason?: string }).reason === "assignee_agent_deleted"));

  // Sent after the response (not awaited by the route).
  await vi.waitFor(() => assert.ok(events.some((e) => e.event === "task:updated")));
  const sent = events.filter((e) => e.event === "task:updated")
    .map((e) => (e.payload as { task: { id: string; claimedById: string | null } }).task);
  assert.ok(sent.length > 0 && sent.every((t) => t.id === task.id && t.claimedById === null));
});
