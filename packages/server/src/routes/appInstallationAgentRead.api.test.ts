import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import {
  agents,
  oauthAppPermissionRevisions,
  oauthClientInstalls,
  oauthClients,
  serverAgentMembers,
} from "../db/schema";
import { createManagedAppBot, disableManagedAppBot } from "../services/appBotIdentityService";
import { createAgent, deleteAgent } from "../services/agentService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { createOAuthClient } from "../services/oauthService";

const test = createApiTest({ skipAuthRateLimit: true });

// #proj-stamp:#150 (Edgar 286c32ca, Tenny 0b8ddb41 and f36edac3): an
// installation holding only `agent` reads one directory Agent and its live
// Server role; every miss is the same 404.
test("agent-only installation reads one directory Agent with its live Server role; every miss is one 404", async ({ app, db, seed }) => {
  const owner = await seed.human(), assistantOwner = await seed.human();
  const server = await seed.server({ owner, members: [assistantOwner] });
  const foreign = await seed.server({ owner });
  const suffix = randomUUID().slice(0, 8);

  // This Server approved only `agent` (Stamp's installations without `server`).
  const client = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Agent read fixture", clientId: `agent-read-${suffix}` });
  const [revision] = await db.insert(oauthAppPermissionRevisions).values({ clientId: client.client.id, revision: 1, requestedGroups: ["server", "agent"], requestedEvents: [], state: "active", createdByType: "human", createdById: owner.id }).returning();
  await db.update(oauthClients).set({ outboundRequestRevision: 1, outboundCurrentRevisionId: revision!.id, outboundCurrentGroups: ["server", "agent"], outboundCurrentEvents: [] }).where(eq(oauthClients.id, client.client.id));
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["agent"], grantRevision: 1 }).returning();
  const agentOnly = await mintAppInstallationCredential({ clientId: client.client.id, installationId: install!.id, requestedGroups: ["agent"] });
  assert.ok(agentOnly);
  // A second installation of the same App, approved for `server` only.
  const serverOnlyServer = await seed.server({ owner });
  const [serverOnlyInstall] = await db.insert(oauthClientInstalls).values({ serverId: serverOnlyServer.id, clientId: client.client.id, installedByUserId: owner.id, approvedRequestRevisionId: revision!.id, approvedGroups: ["server"], grantRevision: 1 }).returning();
  const serverOnly = await mintAppInstallationCredential({ clientId: client.client.id, installationId: serverOnlyInstall!.id, requestedGroups: ["server"] });
  assert.ok(serverOnly);

  const botClient = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, appType: "third_party_global", name: "Agent read bot", clientId: `agent-read-bot-${suffix}` });
  await db.update(oauthClients).set({ enableBot: true }).where(eq(oauthClients.id, botClient.client.id));
  const [botInstall] = await db.insert(oauthClientInstalls).values({ serverId: server.id, clientId: botClient.client.id, installedByUserId: owner.id, botGrant: "granted" }).returning();

  const ordinary = await createAgent(server.id, `ordinary-${suffix}`, { creatorType: "user", creatorId: owner.id, runtime: "external", model: "sonnet" });
  await db.update(agents).set({ avatarUrl: "pixel:random:agent-read" }).where(eq(agents.id, ordinary.id));
  const leaver = await createAgent(server.id, `leaver-${suffix}`, { creatorType: "user", creatorId: owner.id });
  const deleted = await createAgent(server.id, `deleted-${suffix}`, { creatorType: "user", creatorId: owner.id });
  const foreignAgent = await createAgent(foreign.id, `foreign-${suffix}`, { creatorType: "user", creatorId: owner.id });
  const assistant = await createAgent(server.id, `pa-${suffix}`, { creatorType: "user", creatorId: assistantOwner.id, kind: "personal_assistant" });
  await db.update(agents).set({ assistantOwnerUserId: assistantOwner.id }).where(eq(agents.id, assistant.id));
  const bot = await createManagedAppBot(db, { installId: botInstall!.id, serverId: server.id });
  assert.equal((await db.select().from(serverAgentMembers).where(eq(serverAgentMembers.agentId, bot.agentId))).length, 0, "fixture: managed App Bots carry no server_agent_members row");

  const get = (path: string, token = agentOnly.token) => fetch(`${app.baseUrl}/api/app-installation${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const read = async (agentId: string, token = agentOnly.token) => {
    const res = await get(`/agents/${agentId}`, token);
    return { status: res.status, raw: await res.text(), cache: res.headers.get("cache-control") };
  };
  const readAgent = async (agentId: string) => {
    const res = await read(agentId);
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.cache, "private, no-store");
    const body = JSON.parse(res.raw) as { installation_id: string; agent: Record<string, unknown> & { role: string | null } };
    assert.deepEqual(Object.keys(body).sort(), ["agent", "installation_id"]);
    assert.equal(body.installation_id, install!.id);
    return body.agent;
  };
  const listEntry = async (agentId: string) => {
    const res = await get("/agents");
    assert.equal(res.status, 200);
    const body = await res.json() as { agents: Array<Record<string, unknown>> };
    for (const entry of body.agents) assert.equal("role" in entry, false, "the list carries no role");
    return body.agents.find((entry) => entry.id === agentId);
  };
  const setRole = (agentId: string, role: "member" | "admin") => db.update(serverAgentMembers).set({ role })
    .where(and(eq(serverAgentMembers.serverId, server.id), eq(serverAgentMembers.agentId, agentId)));

  // An ordinary Agent: exactly its list entry (rendered avatar included) plus its live role.
  const member = await readAgent(ordinary.id);
  const { role, ...entry } = member;
  assert.equal(role, "member");
  assert.deepEqual(entry, await listEntry(ordinary.id), "the same fields and values as its list entry");
  assert.match(String(entry.avatar_url), /^https?:\/\/.+\/api\/avatars\/pixel\/.+\.svg$/, "avatar_url rendered like the list");
  await setRole(ordinary.id, "admin");
  assert.equal((await readAgent(ordinary.id)).role, "admin", "the role is reread live");
  assert.equal((await readAgent(ordinary.id.toUpperCase())).role, "admin", "UUID casing does not matter");
  await setRole(ordinary.id, "member");
  assert.equal((await readAgent(ordinary.id)).role, "member");

  // A listed App Bot: in the directory, not a member of this Server, so role null.
  const botAgent = await readAgent(bot.agentId);
  assert.equal(botAgent.role, null);
  assert.equal(botAgent.is_app_bot, true);
  const { role: _botRole, ...botEntry } = botAgent;
  assert.deepEqual(botEntry, await listEntry(bot.agentId));

  // Every miss: the same 404, byte for byte.
  await db.delete(serverAgentMembers).where(and(eq(serverAgentMembers.serverId, server.id), eq(serverAgentMembers.agentId, leaver.id)));
  await deleteAgent(deleted.id);
  const notFound = { status: 404, raw: '{"error":"This Agent isn\'t in this installation\'s Agent directory on its Server.","code":"AGENT_NOT_FOUND","errorCode":"AGENT_NOT_FOUND"}', cache: "private, no-store" };
  for (const [agentId, label] of [
    [assistant.id, "personal assistant"],
    [foreignAgent.id, "Agent on another Server"],
    [deleted.id, "deleted Agent"],
    [leaver.id, "ordinary Agent with no live server_agent_members row"],
    [randomUUID(), "unknown id"],
    ["not-a-uuid", "malformed id"],
    [`${ordinary.id}%20`, "UUID with an encoded trailing space"],
  ] as const) {
    assert.deepEqual(await read(agentId), notFound, label);
  }
  await disableManagedAppBot(db, { installId: botInstall!.id });
  assert.deepEqual(await read(bot.agentId), notFound, "disabled App Bot is not in the directory");
  assert.equal(await listEntry(bot.agentId), undefined);

  // Credential errors keep the router's 401/403, also private and no-store.
  const forbidden = await read(ordinary.id, serverOnly.token);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.cache, "private, no-store");
  const unauthorized = await read(ordinary.id, "raft_installation_invalid");
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.cache, "private, no-store");
});
