import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, test as unitTest } from "vitest";
import { and, asc, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import {
  agents,
  featureFlags,
  integrationAuditEvents,
  managedMcpAppAccounts,
  managedMcpAppExclusions,
  managedMcpAssignments,
  managedMcpCredentials,
  managedMcpPersonalGrants,
  managedMcpServers,
  managedMcpSharedAccountAgents,
  users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { addMember, createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { encryptManagedMcpSecret } from "../services/managedMcpCredentialService";
import { __setManagedMcpOAuthGatewayForTests } from "../services/managedMcpOAuthService";
import { MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { agentManagedMcpFingerprint } from "../services/agentConfigRevision";
import { applyMcpAccountBackfill } from "../services/managedMcpAccountBackfill";
import { adminExclusionAllowsGive, classifyPersonalGrantTarget, classifySharedAccountNameTarget, creatorOffAllowsGive, mcpExclusionPermissions, mcpExclusionSetBy, type McpAccountInUseFacts, type McpExclusionSource } from "../services/managedMcpPersonalGrantRules";

// #wg-apps-ux:#61 PR C: the account model's routes (live only behind the Server flag
// `mcp_account_model`), who sees what on them (Warden faa955ad), and the old model's access writes
// answering 409 `managed_mcp_legacy_write_retired` while the flag is on.
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const ENDPOINT = "https://docs-account-model.example.test/mcp";
const MEMBER_LABEL = "member-mailbox@corp.example";
const OTHER_LABEL = "other-mailbox@corp.example";
const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;
beforeAll(() => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 11).toString("base64");
});
afterAll(() => {
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
});

type Json = Record<string, any>;

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function setFlag(key: string, on: boolean): Promise<void> {
  await getDb().insert(featureFlags)
    .values({ key, randomizationUnit: "server", salt: "test", defaultEnabled: on })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: on } });
}
const setModelFlag = (on: boolean) => setFlag(MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, on);

const storage = (token: string) => encryptManagedMcpSecret({ redirectUrl: "https://raft.example.test/api/mcp/oauth/callback", tokens: { access_token: token, token_type: "Bearer" } });
const TOOLS = [{ name: "search", description: "Search the docs", inputSchema: { type: "object" as const } }];

/**
 * An owner, an admin, two members; an OAuth App with NO tool list of its own, whose shared account is
 * Team (the default) and with a second shared Connection Ops; agents of each member and each member's
 * personal assistant. The member's own account (with its own tool list) is given to the member's agent
 * and to the other member's agent; the other member's own account to the other's assistant.
 */
async function seed() {
  const suffix = randomUUID().slice(0, 6);
  const owner = await seedUser("model-owner");
  const admin = await seedUser("model-admin");
  const member = await seedUser("model-member");
  const other = await seedUser("model-other");
  const server = await createServer("MCP Account Model", `mcp-model-${suffix}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, member.id, "member");
  await addMember(server.id, other.id, "member");
  const agent = (label: string, creatorId: string) =>
    createAgent(server.id, `${label}${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId });
  const ownersAgent = await agent("OwnersBot", owner.id);
  const membersAgent = await agent("MembersBot", member.id);
  const othersAgent = await agent("OthersBot", other.id);
  const membersAssistant = await agent("MembersPA", member.id);
  await getDb().update(agents).set({ assistantOwnerUserId: member.id }).where(eq(agents.id, membersAssistant.id));
  const othersAssistant = await agent("OthersPA", other.id);
  await getDb().update(agents).set({ assistantOwnerUserId: other.id }).where(eq(agents.id, othersAssistant.id));
  const [app] = await getDb().insert(managedMcpServers).values({
    serverId: server.id, name: "Docs", endpointUrl: ENDPOINT, authMode: "oauth", sourceKind: "url",
    serverVouchedAt: new Date(), oauthStatus: "connected", toolCatalog: [],
  }).returning();
  const shared = async (name: string, createdByUserId: string, isServerDefault: boolean) => (await getDb().insert(managedMcpCredentials).values({
    serverId: server.id, mcpServerId: app!.id, isServerDefault, name, authKind: "oauth", authStatus: "ready", createdByUserId,
    signedInByUserId: createdByUserId, encryptedOAuth: storage(`${name}-token`), authorizedEndpointUrl: ENDPOINT, accountLabel: `${name.toLowerCase()}@corp.example`,
  }).returning())[0]!;
  const team = await shared("Team", owner.id, true);
  const ops = await shared("Ops", admin.id, false);
  const personal = async (ownerId: string, name: string, label: string, toolCatalog: typeof TOOLS | null) => (await getDb().insert(managedMcpCredentials).values({
    serverId: server.id, mcpServerId: app!.id, isServerDefault: false, name, authKind: "oauth", authStatus: "ready",
    createdByUserId: ownerId, signedInByUserId: ownerId, ownerKind: "personal", ownerUserId: ownerId,
    encryptedOAuth: storage(`${name}-token`), authorizedEndpointUrl: ENDPOINT, accountLabel: label, toolCatalog,
  }).returning())[0]!;
  const membersAccount = await personal(member.id, "Mine", MEMBER_LABEL, TOOLS);
  const othersAccount = await personal(other.id, "Theirs", OTHER_LABEL, null);
  await getDb().insert(managedMcpAppAccounts).values([
    { serverId: server.id, mcpServerId: app!.id, kind: "shared", connectionId: team.id, createdByUserId: owner.id, isDefault: true },
    { serverId: server.id, mcpServerId: app!.id, kind: "personal", ownerUserId: member.id, connectionId: membersAccount.id, createdByUserId: member.id },
    { serverId: server.id, mcpServerId: app!.id, kind: "personal", ownerUserId: other.id, connectionId: othersAccount.id, createdByUserId: other.id },
  ]);
  await getDb().insert(managedMcpPersonalGrants).values([
    { serverId: server.id, agentId: membersAgent.id, mcpServerId: app!.id, connectionId: membersAccount.id, grantedByUserId: member.id },
    { serverId: server.id, agentId: othersAgent.id, mcpServerId: app!.id, connectionId: membersAccount.id, grantedByUserId: member.id },
    { serverId: server.id, agentId: othersAssistant.id, mcpServerId: app!.id, connectionId: othersAccount.id, grantedByUserId: other.id },
  ]);
  return { suffix, owner, admin, member, other, server, app: app!, team, ops, membersAccount, othersAccount, ownersAgent, membersAgent, othersAgent, membersAssistant, othersAssistant };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

async function call(baseUrl: string, f: Seeded, method: string, path: string, email: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/mcp${path}`, {
    method,
    headers: { Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json };
}

const sorted = (ids: string[]) => [...ids].sort();

test("flag off: every account-model route answers 404 managed_mcp_account_model_off", async ({ app }) => {
  const f = await seed();
  await setModelFlag(false);
  for (const [method, path, body, email] of [
    ["GET", `/apps/${f.app.id}/accounts`],
    ["PUT", `/apps/${f.app.id}/exclusions`, { agentIds: [] }],
    ["DELETE", `/accounts/${f.membersAccount.id}`],
    ["GET", "/me/accounts"],
    ["GET", `/agents/${f.membersAgent.id}/apps`],
    // Warden ec6ff19b: the writes too, each by someone the flag-on route would let through.
    ["POST", `/apps/${f.app.id}/accounts`, { kind: "shared" }],
    ["POST", `/accounts/${f.team.id}/sign-in`, {}],
    ["PUT", `/accounts/${f.membersAccount.id}/agents`, { agentIds: [] }, f.member.email],
    ["DELETE", `/accounts/${f.membersAccount.id}/agents/${f.membersAgent.id}`, undefined, f.member.email],
    ["PUT", `/apps/${f.app.id}/exclusions/${f.membersAgent.id}`],
    ["DELETE", `/apps/${f.app.id}/exclusions/${f.membersAgent.id}`],
  ] as Array<[string, string, unknown?, string?]>) {
    const res = await call(app.baseUrl, f, method, path, email ?? f.owner.email, body);
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(res.body.code, "managed_mcp_account_model_off", `${method} ${path}`);
  }
  assert.equal((await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, f.membersAccount.id))).length, 1, "nothing deleted");
  assert.equal((await getDb().select().from(managedMcpPersonalGrants).where(eq(managedMcpPersonalGrants.connectionId, f.membersAccount.id))).length, 2, "no grant taken back");
  assert.equal((await getDb().select().from(managedMcpAppExclusions).where(eq(managedMcpAppExclusions.mcpServerId, f.app.id))).length, 0, "nothing excluded");
});

test("App accounts view: labels per role, tools only from the viewer's own account, agents the viewer can find", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await setFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, true);
  const view = async (email: string) => {
    const res = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, email);
    assert.equal(res.status, 200, email);
    return res.body;
  };

  // The admin: only a member's account has a tool list, so the admin's tools are unknown.
  const admin = await view(f.admin.email);
  assert.deepEqual(admin.tools, { known: false });
  assert.deepEqual(admin.can, { connectShared: true, connectPersonal: true, manageExclusions: true, addShared: true });
  assert.equal(admin.shared.accountId, f.team.id);
  assert.equal(admin.shared.isDefault, true);
  assert.deepEqual(admin.sharedAccounts.map((row: Json) => row.accountId), [f.team.id], "Ops is no account (the backfill makes it one)");
  assert.equal(admin.shared.label, "team@corp.example");
  assert.equal(admin.shared.status, "ready");
  assert.deepEqual(admin.shared.signedInBy, { userId: f.owner.id, displayName: "model-owner" });
  assert.equal(admin.shared.canRemove, true);
  // manageIntegrations sees every personal account's label, and the agents it can find on each.
  const adminMember = admin.personal.find((row: Json) => row.accountId === f.membersAccount.id);
  assert.equal(adminMember.label, MEMBER_LABEL);
  assert.equal(adminMember.isMine, false);
  assert.deepEqual(sorted(adminMember.agents.map((row: Json) => row.agentId)), sorted([f.membersAgent.id, f.othersAgent.id]));
  assert.ok(adminMember.agents.every((row: Json) => row.canTakeBack === true && row.status === "active"));
  const adminOther = admin.personal.find((row: Json) => row.accountId === f.othersAccount.id);
  assert.equal(adminOther.label, OTHER_LABEL);
  assert.deepEqual(adminOther.agents, [], "given only to an assistant the admin can't find");
  // Agents: never someone else's personal assistant.
  const adminAgents = admin.agents.map((row: Json) => row.agentId);
  assert.deepEqual(sorted(adminAgents), sorted([f.ownersAgent.id, f.membersAgent.id, f.othersAgent.id]));
  const byAgent = new Map(admin.agents.map((row: Json) => [row.agentId, row]));
  assert.deepEqual((byAgent.get(f.ownersAgent.id) as Json).uses, { kind: "shared", accountId: f.team.id, isDefault: true, label: "team@corp.example" });
  assert.equal((byAgent.get(f.ownersAgent.id) as Json).status, "ready");
  assert.deepEqual((byAgent.get(f.membersAgent.id) as Json).uses, { kind: "personal", accountId: f.membersAccount.id, ownerUserId: f.member.id, ownerDisplayName: "model-member" });
  assert.deepEqual(admin.excludedAgentIds, []);
  assert.ok(!JSON.stringify(admin).includes("token"), "no secret");

  // The member: their own account's tool list; their own label; the other's account not shown.
  const member = await view(f.member.email);
  assert.deepEqual(member.tools, { known: true, source: "own_account", items: [{ name: "search", description: "Search the docs" }] });
  assert.equal(member.can.connectShared, false);
  assert.equal(member.can.manageExclusions, false);
  assert.equal(member.can.connectPersonal, false, "membersCanConnect is off");
  assert.equal(member.shared.label, "team@corp.example");
  assert.equal(member.shared.canRemove, false);
  assert.deepEqual(member.personal.map((row: Json) => row.accountId), [f.membersAccount.id]);
  assert.equal(member.personal[0].isMine, true);
  assert.equal(member.personal[0].label, MEMBER_LABEL);
  assert.equal(member.personal[0].canRemove, true);
  assert.deepEqual(sorted(member.agents.map((row: Json) => row.agentId)), sorted([f.ownersAgent.id, f.membersAgent.id, f.othersAgent.id]), "never a personal assistant, not even their own (removed, #proj-assistant:#41)");
  assert.ok(member.agents.every((row: Json) => !("giveNeeds" in row)), "no consent step (cindyz c_e44814ec)");
  assert.ok(member.personal.every((row: Json) => !("pendingConsent" in row)));

  // The other member: the member's account given to their agent shows, label hidden, only their agent.
  const other = await view(f.other.email);
  assert.deepEqual(other.tools, { known: false }, "never someone else's tool list");
  const seen = other.personal.find((row: Json) => row.accountId === f.membersAccount.id);
  assert.equal(seen.label, null);
  assert.equal(seen.isMine, false);
  assert.equal(seen.canRemove, false);
  assert.deepEqual(seen.agents.map((row: Json) => row.agentId), [f.othersAgent.id]);
  assert.equal(seen.agents[0].canTakeBack, true, "the agent's creator");
  const own = other.personal.find((row: Json) => row.accountId === f.othersAccount.id);
  assert.equal(own.label, OTHER_LABEL);
  assert.deepEqual(own.agents, [], "given only to their own personal assistant, which nobody finds now (removed, #proj-assistant:#41)");

  // Members can connect: the member may connect their own.
  await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
  assert.equal((await view(f.member.email)).can.connectPersonal, true);
});

test("exclusions: admin only, ids the admin can't find are not_found, others' exclusions kept; an admin's never stops a personal account (round 2)", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  const path = `/apps/${f.app.id}/exclusions`;
  // An exclusion on an agent the admin can't find (the member's assistant) stays as it is.
  await getDb().insert(managedMcpAppExclusions).values({ serverId: f.server.id, mcpServerId: f.app.id, agentId: f.membersAssistant.id, source: "admin", excludedByUserId: f.owner.id });

  const memberTry = await call(app.baseUrl, f, "PUT", path, f.member.email, { agentIds: [f.membersAgent.id] });
  assert.equal(memberTry.status, 403);
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.admin.email, { agentIds: "x" })).status, 400);

  const elsewhere = await createServer("Elsewhere", `elsewhere-${f.suffix}`, f.owner.id);
  const foreignAgent = await createAgent(elsewhere.id, `Foreign${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.owner.id });
  const unknown = randomUUID();
  const [before] = await getDb().select({ revision: agents.configRevision }).from(agents).where(eq(agents.id, f.membersAgent.id));
  const res = await call(app.baseUrl, f, "PUT", path, f.admin.email, {
    agentIds: [f.membersAgent.id, f.ownersAgent.id, foreignAgent.id, unknown, f.othersAssistant.id],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(sorted(res.body.excludedAgentIds), sorted([f.membersAgent.id, f.ownersAgent.id]));
  assert.deepEqual(sorted(res.body.notGiven.map((row: Json) => row.agentId)), sorted([foreignAgent.id, unknown, f.othersAssistant.id]));
  assert.ok(res.body.notGiven.every((row: Json) => row.reason === "not_found"));
  const stored = await getDb().select().from(managedMcpAppExclusions).where(eq(managedMcpAppExclusions.mcpServerId, f.app.id));
  assert.deepEqual(sorted(stored.map((row) => row.agentId)), sorted([f.membersAgent.id, f.ownersAgent.id, f.membersAssistant.id]));
  assert.ok(stored.filter((row) => row.agentId !== f.membersAssistant.id).every((row) => row.source === "admin" && row.excludedByUserId === f.admin.id));
  const [after] = await getDb().select({ revision: agents.configRevision }).from(agents).where(eq(agents.id, f.membersAgent.id));
  assert.ok(after!.revision > before!.revision, "the changed agent's config moves");

  // Round 2 (cindyz 8999b277): an admin's exclusion stops the default shared account only; the
  // member's own account keeps working on the excluded agent, whatever "members can connect" says.
  const view = async (email: string) => (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, email)).body;
  for (const membersCanConnect of [false, true]) {
    await getDb().update(managedMcpServers).set({ membersCanConnect }).where(eq(managedMcpServers.id, f.app.id));
    const admin = await view(f.admin.email);
    const account = admin.personal.find((row: Json) => row.accountId === f.membersAccount.id);
    const statusOf = (agentId: string) => account.agents.find((row: Json) => row.agentId === agentId).status;
    assert.equal(statusOf(f.membersAgent.id), "active");
    assert.equal(statusOf(f.othersAgent.id), "active");
    assert.deepEqual(sorted(admin.excludedAgentIds), sorted([f.membersAgent.id, f.ownersAgent.id]), "only agents the admin can find");
    const ownersRow = admin.agents.find((row: Json) => row.agentId === f.ownersAgent.id);
    assert.deepEqual(ownersRow.uses, { kind: "none", reason: "excluded", setBy: "admin" });
    assert.deepEqual([ownersRow.excluded, ownersRow.creatorOff, ownersRow.adminExcluded], [true, false, true]);
    const membersRow = admin.agents.find((row: Json) => row.agentId === f.membersAgent.id);
    assert.deepEqual([membersRow.uses.kind, membersRow.status], ["personal", "ready"]);
  }

  // Clearing: the admin's visible exclusions go, the hidden one stays.
  const cleared = await call(app.baseUrl, f, "PUT", path, f.owner.email, { agentIds: [] });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body, { excludedAgentIds: [], notGiven: [] });
  const left = await getDb().select().from(managedMcpAppExclusions).where(eq(managedMcpAppExclusions.mcpServerId, f.app.id));
  assert.deepEqual(left.map((row) => row.agentId), [f.membersAssistant.id]);

  const events = await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, f.server.id), eq(integrationAuditEvents.eventType, "mcp_app.exclusions_changed")))
    .orderBy(asc(integrationAuditEvents.createdAt), asc(integrationAuditEvents.id));
  assert.equal(events.length, 2);
  assert.deepEqual(sorted((events[0]!.metadata as Json).added), sorted([f.membersAgent.id, f.ownersAgent.id]));
  assert.deepEqual(sorted((events[1]!.metadata as Json).removed), sorted([f.membersAgent.id, f.ownersAgent.id]));
  assert.ok(!JSON.stringify(events).includes("@corp.example"), "no account label in the audit");
});

test("agent apps: 404 for an agent the viewer can't find; what each App gives the agent", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  const hidden = await call(app.baseUrl, f, "GET", `/agents/${f.othersAssistant.id}/apps`, f.owner.email);
  assert.equal(hidden.status, 404);
  assert.equal((await call(app.baseUrl, f, "GET", `/agents/${randomUUID()}/apps`, f.owner.email)).status, 404);
  const mine = await call(app.baseUrl, f, "GET", `/agents/${f.membersAgent.id}/apps`, f.member.email);
  assert.equal(mine.status, 200);
  const appView = { id: f.app.id, name: "Docs", logoUrl: null };
  const notExcluded = { excluded: false, setBy: null, creatorOff: false, adminExcluded: false, canUnexclude: false };
  assert.deepEqual(mine.body, [{ appId: f.app.id, app: appView, uses: { kind: "personal", accountId: f.membersAccount.id, ownerUserId: f.member.id, ownerDisplayName: "model-member" }, status: "ready", ...notExcluded, canExclude: true }], "its creator may turn it off");
  const assistant = await call(app.baseUrl, f, "GET", `/agents/${f.othersAssistant.id}/apps`, f.other.email);
  assert.equal(assistant.status, 404, "a removed personal assistant: not even its owner finds it (#proj-assistant:#41)");
  const owners = await call(app.baseUrl, f, "GET", `/agents/${f.ownersAgent.id}/apps`, f.member.email);
  assert.deepEqual(owners.body, [{ appId: f.app.id, app: appView, uses: { kind: "shared", accountId: f.team.id, isDefault: true, label: "team@corp.example" }, status: "ready", ...notExcluded, canExclude: false }], "someone else's: a member may not");
  // Warden: `app` only for Apps the viewer sees in the Server's App list (GET /apps; all of them, for
  // anyone who may read this route).
  const listed = new Set(((await call(app.baseUrl, f, "GET", "/apps", f.member.email)).body.apps as Json[]).map((item) => item.id));
  assert.ok(owners.body.every((item: Json) => listed.has(item.app.id)));
});

test("dual-write: an exclusion is the old assignment's enabled = false, taking it back enabled = true; old reads follow", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  const oldView = async () => {
    const res = await call(app.baseUrl, f, "GET", `/agents/${f.ownersAgent.id}`, f.owner.email);
    assert.equal(res.status, 200);
    return (res.body.servers as Json[]).find((server) => server.id === f.app.id)!;
  };
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions`, f.admin.email, { agentIds: [f.ownersAgent.id] })).status, 200);
  assert.equal((await oldView()).assignment.enabled, false, "the old catalogue says off");
  const [row] = await getDb().select().from(managedMcpAssignments)
    .where(and(eq(managedMcpAssignments.agentId, f.ownersAgent.id), eq(managedMcpAssignments.mcpServerId, f.app.id)));
  assert.equal(row!.enabled, false);
  assert.equal(row!.updatedByUserId, f.admin.id);
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions`, f.admin.email, { agentIds: [] })).status, 200);
  assert.equal((await oldView()).assignment.enabled, true, "taken back: on again in the old catalogue");
  const appView = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}`, f.owner.email);
  assert.equal(appView.status, 200);
  assert.ok(!(appView.body.agentAccess?.exceptAgentIds ?? []).includes(f.ownersAgent.id), "the old App view agrees");
});

test("canTakeBack agrees with the take-back write for every viewer and agent", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  for (const viewer of [f.other, f.admin, f.member, f.owner]) {
    const view = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, viewer.email);
    for (const account of view.body.personal as Json[]) {
      for (const agent of account.agents as Json[]) {
        const removed = await call(app.baseUrl, f, "DELETE", `/accounts/${account.accountId}/agents/${agent.agentId}`, viewer.email);
        assert.equal(removed.status, agent.canTakeBack ? 200 : 404, `${viewer.displayName} on ${agent.agentId}: ${JSON.stringify(removed.body)}`);
        if (agent.canTakeBack) {
          assert.deepEqual(removed.body, { removed: [agent.agentId] });
          // Put it back for the next viewer.
          await getDb().insert(managedMcpPersonalGrants).values({ serverId: f.server.id, agentId: agent.agentId, mcpServerId: f.app.id, connectionId: account.accountId, grantedByUserId: f.member.id }).onConflictDoNothing();
        }
      }
    }
  }
  // An agent the viewer can't find, or not on the account: 404; the default shared account has no list (409).
  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${f.membersAccount.id}/agents/${f.othersAssistant.id}`, f.member.email)).status, 404);
  const onDefault = await call(app.baseUrl, f, "DELETE", `/accounts/${f.team.id}/agents/${f.ownersAgent.id}`, f.owner.email);
  assert.deepEqual([onDefault.status, onDefault.body.code], [409, "managed_mcp_default_account_has_no_list"]);
});

test("account agents: the owner chooses; not_found for others' ids; another member's account is not replaced", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await setFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, true);
  const path = `/accounts/${f.membersAccount.id}/agents`;
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.other.email, { agentIds: [] })).status, 404, "someone else's, a member");
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.admin.email, { agentIds: [] })).status, 403, "someone else's, an admin");
  assert.equal((await call(app.baseUrl, f, "PUT", `/accounts/${f.team.id}/agents`, f.owner.email, { agentIds: [] })).status, 409, "the default shared account has no list");

  const elsewhere = await createServer("Elsewhere", `elsewhere-${f.suffix}`, f.owner.id);
  const foreignAgent = await createAgent(elsewhere.id, `Foreign${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.owner.id });
  // The other member's assistant uses the other member's own account.
  await getDb().update(agents).set({ assistantOwnerUserId: null }).where(eq(agents.id, f.othersAssistant.id));
  const unknown = randomUUID();
  const res = await call(app.baseUrl, f, "PUT", path, f.member.email, {
    agentIds: [f.membersAgent.id, f.membersAssistant.id, foreignAgent.id, unknown, f.othersAssistant.id],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.given, [f.membersAgent.id]);
  assert.deepEqual(res.body.removed, [f.othersAgent.id], "left out of the list: taken off");
  const reasons = new Map((res.body.notGiven as Json[]).map((item) => [item.agentId, item.reason]));
  assert.equal(reasons.get(foreignAgent.id), "not_found");
  assert.equal(reasons.get(unknown), "not_found");
  assert.equal(reasons.get(f.membersAssistant.id), "not_found", "their own personal assistant: removed, nobody finds it (#proj-assistant:#41)");
  assert.equal(reasons.get(f.othersAssistant.id), "uses_another_personal_account");
  assert.deepEqual(Object.keys(res.body).sort(), ["given", "notGiven", "removed"]);
  const grants = await getDb().select().from(managedMcpPersonalGrants).where(eq(managedMcpPersonalGrants.mcpServerId, f.app.id));
  assert.deepEqual(new Map(grants.map((grant) => [grant.agentId, grant.connectionId])), new Map([
    [f.membersAgent.id, f.membersAccount.id],
    [f.othersAssistant.id, f.othersAccount.id],
  ]));
});

unitTest("⭐ round 2 give rules: an admin's exclusion refuses nobody; its creator's \"off\" refuses everyone, the creator too", () => {
  const agent = { creatorType: "user", creatorId: "creator", assistantOwnerUserId: null };
  const adminExcluded: McpAccountInUseFacts = { used: null, explicitlyOff: false, creatorOff: false, adminExcluded: true };
  const creatorOff: McpAccountInUseFacts = { used: null, explicitlyOff: false, creatorOff: true, adminExcluded: false };
  for (const membersCanConnect of [true, false]) {
    assert.deepEqual(classifyPersonalGrantTarget({ giverUserId: "someone", agent, inUse: adminExcluded, membersCanConnect }), { kind: "direct" });
    assert.deepEqual(classifyPersonalGrantTarget({ giverUserId: "creator", agent, inUse: adminExcluded, membersCanConnect }), { kind: "own" });
    for (const giverUserId of ["someone", "creator"]) {
      assert.deepEqual(classifyPersonalGrantTarget({ giverUserId, agent, inUse: creatorOff, membersCanConnect }), { kind: "refused", reason: "app_off_for_agent" });
    }
  }
  for (const ownAgent of [true, false]) {
    assert.equal(adminExclusionAllowsGive({ ownAgent }), true);
    assert.equal(creatorOffAllowsGive({ ownAgent }), false);
  }
  // On another member's own account: that reason first.
  assert.deepEqual(
    classifyPersonalGrantTarget({ giverUserId: "creator", agent, membersCanConnect: true, inUse: { ...creatorOff, used: { connectionId: "c", ownerKind: "personal", ownerUserId: "else" } } }),
    { kind: "refused", reason: "uses_another_personal_account" },
  );
});

unitTest("⭐ naming an agent on a shared account: never a silent move; a personal account or its creator's off refuses; an admin's exclusion doesn't", () => {
  const inUse = (values: Partial<McpAccountInUseFacts>): McpAccountInUseFacts => ({ used: null, explicitlyOff: false, creatorOff: false, adminExcluded: false, namedSharedConnectionId: null, personalGrantOwnerUserId: null, ...values });
  const name = (values: Partial<McpAccountInUseFacts>) => classifySharedAccountNameTarget({ connectionId: "ops", inUse: inUse(values) });
  assert.deepEqual(name({}), { kind: "named" });
  assert.deepEqual(name({ adminExcluded: true }), { kind: "named" });
  assert.deepEqual(name({ namedSharedConnectionId: "ops" }), { kind: "already" });
  assert.deepEqual(name({ namedSharedConnectionId: "other" }), { kind: "refused", reason: "uses_another_shared_account" });
  assert.deepEqual(name({ personalGrantOwnerUserId: "bob" }), { kind: "refused", reason: "uses_another_personal_account" });
  assert.deepEqual(name({ creatorOff: true, namedSharedConnectionId: "other" }), { kind: "refused", reason: "app_off_for_agent" });
});

unitTest("mcpExclusionPermissions: admin any; the creator their own, removing only a creator's; anyone else nothing; never the assistant link", () => {
  const agent = { creatorType: "user", creatorId: "creator", assistantOwnerUserId: "pa-owner" };
  const perms = (actorUserId: string, actorRole: "owner" | "admin" | "member" | "guest" | null, source: McpExclusionSource | null) =>
    mcpExclusionPermissions({ actorUserId, actorRole, agent, exclusion: source ? { source } : null });
  for (const source of [null, "admin", "creator", "migrated_disabled", "migrated_unvouched", "migrated_dead_pin"] as const) {
    assert.deepEqual(perms("admin", "admin", source), { actsAs: "admin", canExclude: true, canUnexclude: source !== null }, `admin, ${source}`);
    assert.deepEqual(perms("creator", "member", source), {
      actsAs: "creator",
      canExclude: true,
      canUnexclude: source === "creator" || source === "migrated_disabled",
    }, `creator, ${source}`);
    assert.deepEqual(perms("someone", "member", source), { actsAs: null, canExclude: false, canUnexclude: false });
    assert.deepEqual(perms("pa-owner", "member", source), { actsAs: null, canExclude: false, canUnexclude: false }, "not the assistant's owner");
    assert.deepEqual(perms("creator", null, source), { actsAs: null, canExclude: false, canUnexclude: false }, "a creator who left");
  }
  assert.equal(mcpExclusionSetBy("migrated_disabled"), "creator");
  assert.equal(mcpExclusionSetBy("migrated_dead_pin"), "admin");
  // Round 2 (Warden 4fe9aa1f): the creator turns their own "off" back on under an admin's exclusion.
  const layered = mcpExclusionPermissions({ actorUserId: "creator", actorRole: "member", agent, exclusion: { source: "admin", creatorExcluded: true } });
  assert.deepEqual(layered, { actsAs: "creator", canExclude: true, canUnexclude: true });
  const adminsOnly = mcpExclusionPermissions({ actorUserId: "creator", actorRole: "member", agent, exclusion: { source: "admin", creatorExcluded: false } });
  assert.equal(adminsOnly.canUnexclude, false);
});

test("⭐ account agents, round 2: anyone may give their own account to an admin-excluded agent; to one its creator turned off, nobody may", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await setFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, true);
  await getDb().update(managedMcpServers).set({ membersCanConnect: false }).where(eq(managedMcpServers.id, f.app.id));
  const path = `/accounts/${f.membersAccount.id}/agents`;
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.member.email, { agentIds: [] })).status, 200);
  const excluded = await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions`, f.admin.email, { agentIds: [f.membersAgent.id, f.ownersAgent.id] });
  assert.equal(excluded.status, 200, JSON.stringify(excluded.body));
  const mirrored = await getDb().select({ agentId: managedMcpAssignments.agentId, enabled: managedMcpAssignments.enabled }).from(managedMcpAssignments)
    .where(eq(managedMcpAssignments.mcpServerId, f.app.id));
  assert.deepEqual(new Set(mirrored.filter((row) => !row.enabled).map((row) => row.agentId)), new Set([f.membersAgent.id, f.ownersAgent.id]), "dual-write");

  // "All agents except these": they just don't use the default shared account (cindyz 8999b277).
  const given = await call(app.baseUrl, f, "PUT", path, f.member.email, { agentIds: [f.membersAgent.id, f.ownersAgent.id] });
  assert.equal(given.status, 200, JSON.stringify(given.body));
  assert.deepEqual(sorted(given.body.given), sorted([f.membersAgent.id, f.ownersAgent.id]));
  assert.deepEqual(given.body.notGiven, []);
  const ownersUses = (await call(app.baseUrl, f, "GET", `/agents/${f.ownersAgent.id}/apps`, f.owner.email)).body[0];
  assert.deepEqual([ownersUses.uses.kind, ownersUses.status, ownersUses.adminExcluded], ["personal", "ready", true]);

  // Its creator turns the App off for the member's agent: nobody may give it anything, the creator
  // included; the grant already there stops working but stays (turning it back on restores it).
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions/${f.membersAgent.id}`, f.member.email)).status, 200);
  const off = await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, f.member.email);
  const membersRow = (off.body.agents as Json[]).find((row) => row.agentId === f.membersAgent.id)!;
  assert.deepEqual([membersRow.status, membersRow.creatorOff, membersRow.adminExcluded], ["none", true, true]);
  const onAccount = (off.body.personal as Json[]).find((row) => row.accountId === f.membersAccount.id)!;
  assert.equal(onAccount.agents.find((row: Json) => row.agentId === f.membersAgent.id).status, "disabled_by_creator");
  const refused = await call(app.baseUrl, f, "PUT", path, f.member.email, { agentIds: [f.ownersAgent.id] });
  assert.equal(refused.status, 200);
  assert.deepEqual(refused.body.removed, [f.membersAgent.id], "left out of the list: taken off as usual");
  await getDb().insert(managedMcpPersonalGrants).values({ serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, connectionId: f.membersAccount.id, grantedByUserId: f.member.id });
  const again = await call(app.baseUrl, f, "PUT", `/accounts/${f.othersAccount.id}/agents`, f.other.email, { agentIds: [f.membersAgent.id] });
  assert.deepEqual(again.body.notGiven, [{ agentId: f.membersAgent.id, reason: "uses_another_personal_account" }]);
  await getDb().delete(managedMcpPersonalGrants).where(eq(managedMcpPersonalGrants.agentId, f.membersAgent.id));
  const creatorGives = await call(app.baseUrl, f, "PUT", path, f.member.email, { agentIds: [f.membersAgent.id, f.ownersAgent.id] });
  assert.deepEqual(creatorGives.body.notGiven, [{ agentId: f.membersAgent.id, reason: "app_off_for_agent" }], "the creator too");
  // The creator turns it back on (the admin's exclusion stays): their own account works again.
  const backOn = await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/exclusions/${f.membersAgent.id}`, f.member.email);
  assert.equal(backOn.status, 200, JSON.stringify(backOn.body));
  assert.deepEqual([backOn.body.excluded, backOn.body.setBy, backOn.body.creatorOff, backOn.body.adminExcluded], [true, "admin", false, true]);
  const back = await call(app.baseUrl, f, "PUT", path, f.member.email, { agentIds: [f.membersAgent.id, f.ownersAgent.id] });
  assert.deepEqual(sorted(back.body.given), sorted([f.membersAgent.id, f.ownersAgent.id]));
});

test("sign-in again: the shared account by an admin, a member's own by its owner", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, provider) => {
      provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await provider.state!())}`));
      return "REDIRECT";
    },
  });
  try {
    const signIn = (accountId: string, email: string) => call(app.baseUrl, f, "POST", `/accounts/${accountId}/sign-in`, email, {});
    const shared = await signIn(f.team.id, f.admin.email);
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    assert.equal(shared.body.accountId, f.team.id);
    assert.match(shared.body.authorizationUrl, /^https:\/\/auth\.example\.test\/authorize/);
    assert.equal((await signIn(f.team.id, f.member.email)).status, 403, "a member, the shared account");
    assert.equal((await signIn(f.ops.id, f.admin.email)).status, 404, "another shared Connection is no account");
    // A member's own: the same rules as any personal sign-in (the App must let members connect).
    assert.equal((await signIn(f.membersAccount.id, f.member.email)).body.code, "managed_mcp_members_cannot_connect");
    await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
    const own = await signIn(f.membersAccount.id, f.member.email);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.accountId, f.membersAccount.id);
    assert.equal((await signIn(f.membersAccount.id, f.other.email)).status, 404, "someone else's, a member");
    assert.equal((await signIn(f.membersAccount.id, f.admin.email)).status, 403, "someone else's, an admin");
  } finally {
    __setManagedMcpOAuthGatewayForTests(null);
  }
});

test("my accounts and removing an account: a personal one by its owner, the shared one by an admin", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  const mine = await call(app.baseUrl, f, "GET", "/me/accounts", f.member.email);
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.map((row: Json) => ({ ...row, agentIds: sorted(row.agentIds) })), [{
    app: { id: f.app.id, name: "Docs", logoUrl: null },
    accountId: f.membersAccount.id,
    label: MEMBER_LABEL,
    status: "ready",
    agentIds: sorted([f.membersAgent.id, f.othersAgent.id]),
  }]);
  assert.deepEqual((await call(app.baseUrl, f, "GET", "/me/accounts", f.owner.email)).body, []);

  const exists = async (id: string) => (await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, id))).length === 1;
  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${f.membersAccount.id}`, f.other.email)).status, 404, "someone else's, a member");
  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${f.membersAccount.id}`, f.admin.email)).status, 403, "someone else's, an admin");
  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${f.team.id}`, f.member.email)).status, 403, "the shared account, a member");
  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${f.ops.id}`, f.admin.email)).status, 404, "not an account");
  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${randomUUID()}`, f.admin.email)).status, 404);
  // Warden ec6ff19b: the old delete routes are no way round that 403 (the old revoke is retired).
  for (const [path, email] of [
    [`/connections/${f.membersAccount.id}`, f.admin.email],
    [`/apps/${f.app.id}/connections/${f.membersAccount.id}`, f.owner.email],
  ] as const) {
    const old = await call(app.baseUrl, f, "DELETE", path, email);
    assert.equal(old.status, 409, `${path}: ${JSON.stringify(old.body)}`);
    assert.equal(old.body.code, "managed_mcp_legacy_write_retired");
  }
  assert.equal((await call(app.baseUrl, f, "DELETE", `/connections/${f.membersAccount.id}`, f.other.email)).status, 403, "another member: refused as before");
  assert.ok(await exists(f.membersAccount.id) && await exists(f.team.id) && await exists(f.ops.id));

  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${f.membersAccount.id}`, f.member.email)).status, 204);
  assert.equal(await exists(f.membersAccount.id), false);
  assert.equal((await getDb().select().from(managedMcpPersonalGrants).where(eq(managedMcpPersonalGrants.connectionId, f.membersAccount.id))).length, 0);
  // The default shared account, by an admin (round 2): a dry run first says who is left with none;
  // the member's assistant (nobody finds it) counts, but its id is not listed.
  const visibleLost = sorted([f.ownersAgent.id, f.membersAgent.id, f.othersAgent.id]);
  const preview = await call(app.baseUrl, f, "DELETE", `/accounts/${f.team.id}?dryRun=1`, f.admin.email);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual({ ...preview.body, impact: { ...preview.body.impact, lostAccessAgentIds: sorted(preview.body.impact.lostAccessAgentIds) } }, {
    accountId: f.team.id, dryRun: true, impact: { changedAccount: 0, changedAccountAgentIds: [], lostAccess: 4, lostAccessAgentIds: visibleLost },
  });
  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${f.team.id}?dryRun=1`, f.member.email)).status, 403, "the dry run takes the same check");
  assert.equal(await exists(f.team.id), true, "a dry run removes nothing");
  const removed = await call(app.baseUrl, f, "DELETE", `/accounts/${f.team.id}`, f.admin.email);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual([removed.body.dryRun, removed.body.impact.lostAccess, sorted(removed.body.impact.lostAccessAgentIds)], [false, 4, visibleLost]);
  assert.equal(await exists(f.team.id), false);
  const [audit] = await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, f.server.id), eq(integrationAuditEvents.eventType, "mcp_app.shared_accounts_changed")));
  assert.equal((audit!.metadata as Json).action, "removed");
  assert.equal(((audit!.metadata as Json).lostAccess as string[]).length, 4, "the audit has every id");
  assert.equal((await getDb().select().from(managedMcpAppAccounts).where(eq(managedMcpAppAccounts.connectionId, f.team.id))).length, 0);
});

test("flag on: the old model's access writes answer 409 managed_mcp_legacy_write_retired; allowed_tools stays writable", async ({ app }) => {
  const f = await seed();
  const retired = (res: { status: number; body: Json }, what: string) => {
    assert.equal(res.status, 409, `${what}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, "managed_mcp_legacy_write_retired", what);
  };
  // Flag off first: the old writes still work.
  await setModelFlag(false);
  assert.equal((await call(app.baseUrl, f, "PUT", `/agents/${f.ownersAgent.id}/assignments/${f.app.id}`, f.owner.email, { enabled: true })).status, 200);

  await setModelFlag(true);
  const assignment = `/agents/${f.ownersAgent.id}/assignments/${f.app.id}`;
  retired(await call(app.baseUrl, f, "PUT", assignment, f.owner.email, { enabled: false }), "an assignment's enabled");
  retired(await call(app.baseUrl, f, "PUT", assignment, f.owner.email, { connectionId: f.ops.id }), "a pin");
  retired(await call(app.baseUrl, f, "PUT", `/agents/${f.ownersAgent.id}/assignments`, f.owner.email, { assignments: [{ mcpServerId: f.app.id, enabled: false }] }), "bulk enabled");
  retired(await call(app.baseUrl, f, "PUT", `/agents/${f.ownersAgent.id}/assignments`, f.owner.email, { assignments: [{ mcpServerId: f.app.id, connectionId: f.ops.id }] }), "bulk pin");
  retired(await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/default`, f.owner.email, { connectionId: f.ops.id }), "the default");
  retired(await call(app.baseUrl, f, "PUT", `/connections/${f.ops.id}/agents`, f.owner.email, { agentIds: [f.ownersAgent.id] }), "shared pins");
  retired(await call(app.baseUrl, f, "PUT", `/connections/${f.team.id}/agents`, f.owner.email, { allAgents: false }), "all agents");
  retired(await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/server-vouch`, f.owner.email, { vouched: false }), "the vouch");
  retired(await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections`, f.owner.email, { name: "Keys", headers: { Authorization: "Bearer x" } }), "a new shared API-key Connection");
  retired(await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.owner.email, { name: "Another" }), "a new shared OAuth Connection");
  retired(await call(app.baseUrl, f, "POST", `/apps/${f.app.id}/connections/oauth/start`, f.owner.email, { connectionId: f.ops.id, makeDefault: true }), "a sign-in made the default");

  // Nothing changed.
  const [row] = await getDb().select().from(managedMcpServers).where(eq(managedMcpServers.id, f.app.id));
  assert.notEqual(row!.serverVouchedAt, null);
  const connections = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.mcpServerId, f.app.id));
  assert.equal(connections.length, 4);
  assert.equal(connections.find((connection) => connection.isServerDefault)!.id, f.team.id);

  // allowed_tools only: still written (against the App's catalogue).
  await getDb().update(managedMcpServers).set({ toolCatalog: TOOLS }).where(eq(managedMcpServers.id, f.app.id));
  const tools = await call(app.baseUrl, f, "PUT", assignment, f.owner.email, { allowedTools: ["search"] });
  assert.equal(tools.status, 200, JSON.stringify(tools.body));
  const bulkTools = await call(app.baseUrl, f, "PUT", `/agents/${f.ownersAgent.id}/assignments`, f.owner.email, { assignments: [{ mcpServerId: f.app.id, allowedTools: null }] });
  assert.equal(bulkTools.status, 200, JSON.stringify(bulkTools.body));
});

test("members can connect (round 2): an admin's exclusion no longer decides for a personal account, so the switch moves no agent's config", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await setFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, true);
  try {
    await getDb().update(managedMcpServers).set({ membersCanConnect: true }).where(eq(managedMcpServers.id, f.app.id));
    await getDb().insert(managedMcpAppExclusions).values({ serverId: f.server.id, mcpServerId: f.app.id, agentId: f.membersAgent.id, source: "admin", excludedByUserId: f.admin.id });
    const revision = async (agentId: string) => (await getDb().select({ revision: agents.configRevision }).from(agents).where(eq(agents.id, agentId)))[0]!.revision;
    const before = { fingerprint: await agentManagedMcpFingerprint(f.server.id, f.membersAgent.id), revision: await revision(f.membersAgent.id), owners: await revision(f.ownersAgent.id) };

    const res = await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/members-can-connect`, f.owner.email, { enabled: false });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(await agentManagedMcpFingerprint(f.server.id, f.membersAgent.id), before.fingerprint, "the excluded agent's own account still works: nothing moves");
    assert.equal(await revision(f.membersAgent.id), before.revision);
    assert.equal(await revision(f.ownersAgent.id), before.owners);
  } finally {
    await setFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, false);
  }
});

const exclusionRow = async (f: Seeded, agentId: string) =>
  (await getDb().select().from(managedMcpAppExclusions).where(and(eq(managedMcpAppExclusions.mcpServerId, f.app.id), eq(managedMcpAppExclusions.agentId, agentId))))[0] ?? null;
const assignmentRow = async (f: Seeded, agentId: string) =>
  (await getDb().select().from(managedMcpAssignments).where(and(eq(managedMcpAssignments.mcpServerId, f.app.id), eq(managedMcpAssignments.agentId, agentId))))[0] ?? null;

test("creator exclusions (Tenny 3d5aedcd, round 2): a creator turns the App off for their own agent; an admin's lies over it, and each takes off only their own", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  const one = (agentId: string) => `/apps/${f.app.id}/exclusions/${agentId}`;
  const revision = async (agentId: string) => (await getDb().select({ revision: agents.configRevision }).from(agents).where(eq(agents.id, agentId)))[0]!.revision;

  // Someone else's agent, or one they can't find: 404 either way, nothing written.
  assert.equal((await call(app.baseUrl, f, "PUT", one(f.membersAgent.id), f.other.email)).status, 404, "another member");
  assert.equal((await call(app.baseUrl, f, "PUT", one(f.othersAssistant.id), f.member.email)).status, 404, "one they can't find");
  assert.equal((await call(app.baseUrl, f, "PUT", one(randomUUID()), f.member.email)).status, 404);
  assert.equal(await exclusionRow(f, f.membersAgent.id), null);
  // Nothing to remove: 404 exclusion_not_found.
  const none = await call(app.baseUrl, f, "DELETE", one(f.membersAgent.id), f.member.email);
  assert.equal(none.status, 404);
  assert.equal(none.body.code, "managed_mcp_exclusion_not_found");

  // The creator turns it off.
  const before = await revision(f.membersAgent.id);
  const off = await call(app.baseUrl, f, "PUT", one(f.membersAgent.id), f.member.email);
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual(off.body, { agentId: f.membersAgent.id, excluded: true, setBy: "creator", creatorOff: true, adminExcluded: false, canExclude: true, canUnexclude: true });
  let row = await exclusionRow(f, f.membersAgent.id);
  assert.equal(row!.source, "creator");
  assert.equal(row!.creatorExcluded, true);
  assert.equal(row!.excludedByUserId, f.member.id);
  assert.equal((await assignmentRow(f, f.membersAgent.id))!.enabled, false, "the old column follows");
  assert.ok(await revision(f.membersAgent.id) > before, "its config moves");
  const view = (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, f.admin.email)).body;
  assert.deepEqual(view.exclusions, [{ agentId: f.membersAgent.id, setBy: "creator", creatorOff: true, adminExcluded: false }]);

  // An admin's over it: theirs now, the creator's "off" kept under it.
  const admins = await call(app.baseUrl, f, "PUT", one(f.membersAgent.id), f.admin.email);
  assert.deepEqual(admins.body, { agentId: f.membersAgent.id, excluded: true, setBy: "admin", creatorOff: true, adminExcluded: true, canExclude: true, canUnexclude: true });
  row = await exclusionRow(f, f.membersAgent.id);
  assert.deepEqual([row!.source, row!.creatorExcluded, row!.excludedByUserId], ["admin", true, f.admin.id]);
  // The creator takes off their own "off" only (round 2): the admin's exclusion from the default stays.
  const ownOff = await call(app.baseUrl, f, "DELETE", one(f.membersAgent.id), f.member.email);
  assert.equal(ownOff.status, 200, JSON.stringify(ownOff.body));
  assert.deepEqual(ownOff.body, { agentId: f.membersAgent.id, excluded: true, setBy: "admin", creatorOff: false, adminExcluded: true, canExclude: true, canUnexclude: false });
  row = await exclusionRow(f, f.membersAgent.id);
  assert.deepEqual([row!.source, row!.creatorExcluded], ["admin", false]);
  const refused = await call(app.baseUrl, f, "DELETE", one(f.membersAgent.id), f.member.email);
  assert.equal(refused.status, 403, "the admin's is not theirs to remove");
  assert.equal(refused.body.code, "managed_mcp_exclusion_forbidden");
  assert.equal((await call(app.baseUrl, f, "PUT", one(f.membersAgent.id), f.member.email)).status, 200, "and off again");
  assert.equal((await exclusionRow(f, f.membersAgent.id))!.creatorExcluded, true);
  const apps = (await call(app.baseUrl, f, "GET", `/agents/${f.membersAgent.id}/apps`, f.member.email)).body as Json[];
  assert.deepEqual([apps[0]!.excluded, apps[0]!.setBy, apps[0]!.canExclude, apps[0]!.canUnexclude], [true, "admin", true, true]);
  assert.deepEqual(apps[0]!.uses, { kind: "none", reason: "excluded", setBy: "admin" });

  // The admin takes theirs off: the creator's is back, the App stays off (never a blanket on).
  const back = await call(app.baseUrl, f, "DELETE", one(f.membersAgent.id), f.admin.email);
  assert.deepEqual(back.body, { agentId: f.membersAgent.id, excluded: true, setBy: "creator", creatorOff: true, adminExcluded: false, canExclude: true, canUnexclude: true });
  row = await exclusionRow(f, f.membersAgent.id);
  assert.deepEqual([row!.source, row!.creatorExcluded, row!.excludedByUserId], ["creator", true, f.member.id]);
  assert.equal((await assignmentRow(f, f.membersAgent.id))!.enabled, false, "still off in the old column");

  // The creator takes theirs off: on again.
  const on = await call(app.baseUrl, f, "DELETE", one(f.membersAgent.id), f.member.email);
  assert.deepEqual(on.body, { agentId: f.membersAgent.id, excluded: false, setBy: null, creatorOff: false, adminExcluded: false, canExclude: true, canUnexclude: false });
  assert.equal(await exclusionRow(f, f.membersAgent.id), null);
  assert.equal((await assignmentRow(f, f.membersAgent.id))!.enabled, true);

  // The admin's list never takes a creator's over, and leaving one out of it as an admin removes it.
  await call(app.baseUrl, f, "PUT", one(f.membersAgent.id), f.member.email);
  const listed = await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions`, f.admin.email, { agentIds: [f.membersAgent.id, f.ownersAgent.id] });
  assert.equal(listed.status, 200);
  assert.equal((await exclusionRow(f, f.membersAgent.id))!.source, "creator", "saving the list keeps the creator's");
  assert.equal((await exclusionRow(f, f.ownersAgent.id))!.source, "admin");
  const events = await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, f.server.id), eq(integrationAuditEvents.eventType, "mcp_app.exclusions_changed")))
    .orderBy(asc(integrationAuditEvents.createdAt), asc(integrationAuditEvents.id));
  assert.deepEqual(events.map((event) => (event.metadata as Json).setBy), ["creator", "admin", "creator", "creator", "admin", "creator", "creator", "admin"]);
  assert.deepEqual((events[1]!.metadata as Json).layered, [f.membersAgent.id]);
});

test("canExclude / canUnexclude agree with the exclusion write (Warden b551d339): creator, creator on an admin's, admin, member", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  const states = [null, "creator", "migrated_disabled", "admin", "admin_over_creator", "migrated_unvouched"] as const;
  const setState = async (agentId: string, source: (typeof states)[number]) => {
    await getDb().delete(managedMcpAppExclusions).where(and(eq(managedMcpAppExclusions.mcpServerId, f.app.id), eq(managedMcpAppExclusions.agentId, agentId)));
    if (source) await getDb().insert(managedMcpAppExclusions).values({ serverId: f.server.id, mcpServerId: f.app.id, agentId, source: source === "admin_over_creator" ? "admin" : source, creatorExcluded: source !== "admin" && source !== "migrated_unvouched" });
  };
  let checked = 0;
  for (const viewer of [f.member, f.other, f.admin, f.owner]) {
    for (const agentId of [f.membersAgent.id, f.ownersAgent.id]) {
      for (const state of states) {
        await setState(agentId, state);
        const read = await call(app.baseUrl, f, "GET", `/agents/${agentId}/apps`, viewer.email);
        assert.equal(read.status, 200);
        const flags = (read.body as Json[]).find((item) => item.appId === f.app.id)!;
        const what = `${viewer.displayName} on ${agentId === f.membersAgent.id ? "member's" : "owner's"} agent, ${state}`;
        const removed = await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/exclusions/${agentId}`, viewer.email);
        assert.equal(removed.status === 200, flags.canUnexclude, `${what}: DELETE ${removed.status} ${JSON.stringify(removed.body)}`);
        await setState(agentId, state);
        const set = await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions/${agentId}`, viewer.email);
        assert.equal(set.status === 200, flags.canExclude, `${what}: PUT ${set.status}`);
        if (!flags.canExclude) assert.equal(set.status, 404, what);
        checked += 1;
      }
    }
  }
  assert.equal(checked, 48);
  // The cases Warden named, spelled out.
  await setState(f.membersAgent.id, "admin");
  const creatorOnAdmins = ((await call(app.baseUrl, f, "GET", `/agents/${f.membersAgent.id}/apps`, f.member.email)).body as Json[])[0]!;
  assert.deepEqual([creatorOnAdmins.canExclude, creatorOnAdmins.canUnexclude], [true, false]);
  const memberOnOthers = ((await call(app.baseUrl, f, "GET", `/agents/${f.membersAgent.id}/apps`, f.other.email)).body as Json[])[0]!;
  assert.deepEqual([memberOnOthers.canExclude, memberOnOthers.canUnexclude], [false, false]);
});

test("a creator's exclusion refuses a give as app_off_for_agent; an admin's refuses none (Warden ab88a004, round 2)", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await setFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, true);
  await getDb().update(managedMcpServers).set({ membersCanConnect: false }).where(eq(managedMcpServers.id, f.app.id));
  const second = await createAgent(f.server.id, `OthersSecond${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.other.id });
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions/${f.othersAgent.id}`, f.other.email)).status, 200);
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions/${second.id}`, f.admin.email)).status, 200);
  // othersAgent holds the member's account already: take it back first so only the exclusion decides.
  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${f.membersAccount.id}/agents/${f.othersAgent.id}`, f.member.email)).status, 200);
  const give = await call(app.baseUrl, f, "PUT", `/accounts/${f.membersAccount.id}/agents`, f.member.email, { agentIds: [f.membersAgent.id, f.othersAgent.id, second.id] });
  assert.equal(give.status, 200, JSON.stringify(give.body));
  assert.deepEqual(new Map((give.body.notGiven as Json[]).map((item) => [item.agentId, item.reason])), new Map([
    [f.othersAgent.id, "app_off_for_agent"],
  ]));
  assert.deepEqual(sorted(give.body.given), sorted([f.membersAgent.id, second.id]));
});

test("removing a dead-pin exclusion drops the dead pin too (Tenny 07699945): old and new rules agree, a backfill re-run keeps it", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await getDb().insert(managedMcpAssignments).values({ serverId: f.server.id, agentId: f.ownersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: null });
  await getDb().insert(managedMcpAppExclusions).values({ serverId: f.server.id, mcpServerId: f.app.id, agentId: f.ownersAgent.id, source: "migrated_dead_pin" });
  const removed = await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/exclusions/${f.ownersAgent.id}`, f.admin.email);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.excluded, false);
  const assignment = await assignmentRow(f, f.ownersAgent.id);
  assert.deepEqual([assignment!.enabled, assignment!.connectionMode, assignment!.boundConnectionId], [true, "default", null]);
  await applyMcpAccountBackfill(getDb(), f.server.id);
  assert.equal(await exclusionRow(f, f.ownersAgent.id), null, "a re-run does not exclude it again");
  const apps = ((await call(app.baseUrl, f, "GET", `/agents/${f.ownersAgent.id}/apps`, f.owner.email)).body as Json[])[0]!;
  assert.deepEqual(apps.uses, { kind: "shared", accountId: f.team.id, isDefault: true, label: "team@corp.example" });
});

test("a dead pin under a creator's layered exclusion goes when the admin's side is removed (Warden 93d28e97)", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await getDb().insert(managedMcpAssignments).values({ serverId: f.server.id, agentId: f.membersAgent.id, mcpServerId: f.app.id, enabled: true, connectionMode: "pinned", boundConnectionId: null });
  await getDb().insert(managedMcpAppExclusions).values({ serverId: f.server.id, mcpServerId: f.app.id, agentId: f.membersAgent.id, source: "migrated_dead_pin" });
  // The creator turns it off too, layered under the dead-pin row.
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions/${f.membersAgent.id}`, f.member.email)).status, 200);
  // The admin removes theirs: the creator's stays, and the row no longer says "dead pin", so the pin goes.
  const fellBack = await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/exclusions/${f.membersAgent.id}`, f.admin.email);
  assert.equal(fellBack.status, 200, JSON.stringify(fellBack.body));
  assert.deepEqual([fellBack.body.excluded, fellBack.body.setBy], [true, "creator"]);
  let assignment = await assignmentRow(f, f.membersAgent.id);
  assert.deepEqual([assignment!.enabled, assignment!.connectionMode, assignment!.boundConnectionId], [false, "default", null]);
  // The creator removes theirs: on, no pin, and a backfill re-run leaves it so.
  assert.equal((await call(app.baseUrl, f, "DELETE", `/apps/${f.app.id}/exclusions/${f.membersAgent.id}`, f.member.email)).status, 200);
  assignment = await assignmentRow(f, f.membersAgent.id);
  assert.deepEqual([assignment!.enabled, assignment!.connectionMode, assignment!.boundConnectionId], [true, "default", null]);
  await applyMcpAccountBackfill(getDb(), f.server.id);
  assert.equal(await exclusionRow(f, f.membersAgent.id), null);
});

/** Ops (the seed's second shared Connection) as a named, non-default shared account of the App. */
async function namedOps(f: Seeded) {
  await getDb().insert(managedMcpAppAccounts).values({ serverId: f.server.id, mcpServerId: f.app.id, kind: "shared", connectionId: f.ops.id, createdByUserId: f.admin.id });
}
const usesOf = async (baseUrl: string, f: Seeded, agentId: string, email: string) =>
  ((await call(baseUrl, f, "GET", `/agents/${agentId}/apps`, email)).body as Json[]).find((item) => item.appId === f.app.id)!;

test("⭐ named shared accounts (#61 round 2, Warden 4fe9aa1f): an admin names agents; never a silent move; hidden ids not_found; an admin's exclusion doesn't refuse, a creator's off does", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await namedOps(f);
  const path = `/accounts/${f.ops.id}/agents`;
  // Only an owner or admin; the default has no list.
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.member.email, { agentIds: [f.membersAgent.id] })).status, 403);
  const onDefault = await call(app.baseUrl, f, "PUT", `/accounts/${f.team.id}/agents`, f.admin.email, { agentIds: [f.ownersAgent.id] });
  assert.deepEqual([onDefault.status, onDefault.body.code], [409, "managed_mcp_default_account_has_no_list"]);

  // The owner's agent is excluded from the default by an admin: it may still be named (cindyz 8999b277).
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions/${f.ownersAgent.id}`, f.admin.email)).status, 200);
  assert.deepEqual((await usesOf(app.baseUrl, f, f.ownersAgent.id, f.owner.email)).uses.kind, "none");
  const named = await call(app.baseUrl, f, "PUT", path, f.admin.email, { agentIds: [f.ownersAgent.id, f.membersAgent.id, f.membersAssistant.id, randomUUID()] });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  assert.deepEqual(named.body.given, [f.ownersAgent.id]);
  const reasons = new Map((named.body.notGiven as Json[]).map((item) => [item.agentId, item.reason]));
  assert.equal(reasons.get(f.membersAgent.id), "uses_another_personal_account", "never a silent move off a personal account");
  assert.equal(reasons.get(f.membersAssistant.id), "not_found", "one the admin can't find: as if it didn't exist");
  assert.equal(reasons.size, 3);
  assert.deepEqual((await usesOf(app.baseUrl, f, f.ownersAgent.id, f.owner.email)).uses, { kind: "shared", accountId: f.ops.id, isDefault: false, label: "ops@corp.example" });
  const pin = await assignmentRow(f, f.ownersAgent.id);
  assert.deepEqual([pin!.connectionMode, pin!.boundConnectionId], ["pinned", f.ops.id], "the old model: a pin");
  const [audit] = await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, f.server.id), eq(integrationAuditEvents.eventType, "mcp_app.shared_accounts_changed")));
  assert.deepEqual([(audit!.metadata as Json).action, (audit!.metadata as Json).added], ["agents_changed", [f.ownersAgent.id]]);

  // A third shared account: an agent named on one is refused on another (no silent move).
  const [third] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.app.id, isServerDefault: false, name: "Third", authKind: "oauth", authStatus: "ready", createdByUserId: f.admin.id,
    signedInByUserId: f.admin.id, encryptedOAuth: storage("third-token"), authorizedEndpointUrl: ENDPOINT, accountLabel: "third@corp.example",
  }).returning();
  await getDb().insert(managedMcpAppAccounts).values({ serverId: f.server.id, mcpServerId: f.app.id, kind: "shared", connectionId: third!.id, createdByUserId: f.admin.id });
  const elsewhere = await call(app.baseUrl, f, "PUT", `/accounts/${third!.id}/agents`, f.admin.email, { agentIds: [f.ownersAgent.id] });
  assert.deepEqual(elsewhere.body.notGiven, [{ agentId: f.ownersAgent.id, reason: "uses_another_shared_account" }]);

  // A creator's off refuses naming too (and a named row the off makes unused stays, shown).
  await getDb().delete(managedMcpPersonalGrants).where(eq(managedMcpPersonalGrants.agentId, f.othersAgent.id));
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions/${f.othersAgent.id}`, f.other.email)).status, 200);
  const off = await call(app.baseUrl, f, "PUT", path, f.admin.email, { agentIds: [f.ownersAgent.id, f.othersAgent.id] });
  assert.deepEqual(off.body.notGiven, [{ agentId: f.othersAgent.id, reason: "app_off_for_agent" }]);

  // The view: the named list per viewer, hidden ones counted (Warden 4fe9aa1f 3); a named row a
  // personal grant makes unused is kept and shown uses_personal (Warden 4fe9aa1f 4, deliberate).
  await getDb().insert(managedMcpSharedAccountAgents).values({ serverId: f.server.id, mcpServerId: f.app.id, agentId: f.membersAssistant.id, accountId: (await opsAccountRowId(f)), createdByUserId: f.admin.id });
  await getDb().insert(managedMcpPersonalGrants).values({ serverId: f.server.id, agentId: f.ownersAgent.id, mcpServerId: f.app.id, connectionId: f.membersAccount.id, grantedByUserId: f.member.id });
  const view = (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, f.admin.email)).body;
  assert.equal(view.can.addShared, true);
  assert.deepEqual(view.shared.accountId, f.team.id);
  assert.deepEqual((view.sharedAccounts as Json[]).map((item) => [item.accountId, item.isDefault]), [[f.team.id, true], [f.ops.id, false], [third!.id, false]]);
  const ops = (view.sharedAccounts as Json[]).find((item) => item.accountId === f.ops.id)!;
  assert.deepEqual(ops.agents, [{ agentId: f.ownersAgent.id, canTakeOff: true, status: "uses_personal" }]);
  assert.deepEqual([ops.hiddenAgentCount, ops.canEditAgents, ops.canMakeDefault, ops.canRemove], [1, true, true, true]);
  const asMember = (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, f.member.email)).body;
  const opsForMember = (asMember.sharedAccounts as Json[]).find((item) => item.accountId === f.ops.id)!;
  assert.deepEqual([opsForMember.hiddenAgentCount, opsForMember.canEditAgents, opsForMember.canMakeDefault, asMember.can.addShared], [1, false, false, false]);
  assert.deepEqual(opsForMember.agents, [{ agentId: f.ownersAgent.id, canTakeOff: false, status: "uses_personal" }]);

  // Taking one off: 200, then 404 (nothing to remove); a member not its creator: 404 as well.
  assert.equal((await call(app.baseUrl, f, "DELETE", `${path}/${f.ownersAgent.id}`, f.member.email)).status, 404);
  const takenOff = await call(app.baseUrl, f, "DELETE", `${path}/${f.ownersAgent.id}`, f.admin.email);
  assert.equal(takenOff.status, 200, JSON.stringify(takenOff.body));
  assert.equal((await call(app.baseUrl, f, "DELETE", `${path}/${f.ownersAgent.id}`, f.admin.email)).status, 404);
  const unpinned = await assignmentRow(f, f.ownersAgent.id);
  assert.notEqual(unpinned!.boundConnectionId, f.ops.id, "the old pin goes too");

  // The agent's creator, a plain member, takes their own agent off (mayTakeOffSharedAccount, Warden 31795fc4).
  const membersSecond = await createAgent(f.server.id, `MembersSecond${f.suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.member.id });
  assert.deepEqual((await call(app.baseUrl, f, "PUT", path, f.admin.email, { agentIds: [membersSecond.id] })).body.given, [membersSecond.id]);
  assert.equal((await call(app.baseUrl, f, "DELETE", `${path}/${membersSecond.id}`, f.other.email)).status, 404, "not their agent");
  const byCreator = await call(app.baseUrl, f, "DELETE", `${path}/${membersSecond.id}`, f.member.email);
  assert.equal(byCreator.status, 200, JSON.stringify(byCreator.body));
  assert.deepEqual(byCreator.body.removed, [membersSecond.id]);
  assert.deepEqual((await usesOf(app.baseUrl, f, membersSecond.id, f.member.email)).uses, { kind: "shared", accountId: f.team.id, isDefault: true, label: "team@corp.example" }, "back on the default");
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.member.email, { agentIds: [membersSecond.id] })).status, 403, "but may not name it");
});

test("uses names which shared account, with the label the accounts list shows the same viewer (Kirby 25b5c143)", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await namedOps(f);
  assert.deepEqual((await call(app.baseUrl, f, "PUT", `/accounts/${f.ops.id}/agents`, f.admin.email, { agentIds: [f.ownersAgent.id] })).body.given, [f.ownersAgent.id]);
  // A plain member who didn't create the agent: a shared account's label is every viewer's.
  for (const viewer of [f.admin, f.other]) {
    const view = (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, viewer.email)).body;
    const labelOf = (accountId: string) => (view.sharedAccounts as Json[]).find((item) => item.accountId === accountId)!.label;
    const row = (view.agents as Json[]).find((item) => item.agentId === f.ownersAgent.id)!;
    assert.deepEqual(row.uses, { kind: "shared", accountId: f.ops.id, isDefault: false, label: labelOf(f.ops.id) }, viewer.displayName ?? viewer.id);
    assert.equal(row.uses.label, "ops@corp.example");
    assert.deepEqual((await usesOf(app.baseUrl, f, f.ownersAgent.id, viewer.email)).uses, row.uses, `${viewer.id}: the agent's Apps say the same`);
  }
  // An account without a label: null, never another account's.
  await getDb().update(managedMcpCredentials).set({ accountLabel: null }).where(eq(managedMcpCredentials.id, f.ops.id));
  assert.equal((await usesOf(app.baseUrl, f, f.ownersAgent.id, f.owner.email)).uses.label, null);
});

async function opsAccountRowId(f: Seeded): Promise<string> {
  return (await getDb().select({ id: managedMcpAppAccounts.id }).from(managedMcpAppAccounts).where(eq(managedMcpAppAccounts.connectionId, f.ops.id)))[0]!.id;
}

test("⭐ PUT default (#61 round 2, Tenny 7e3ad05e 5, Kirby 36df8533, Warden 4fe9aa1f / b52e125c): a dry run first; named list cleared; admin-excluded named agents reported as excludedNamedDropped and audited", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  await namedOps(f);
  assert.equal((await call(app.baseUrl, f, "PUT", `/accounts/${f.ops.id}/agents`, f.admin.email, { agentIds: [f.ownersAgent.id] })).status, 200);
  assert.equal((await call(app.baseUrl, f, "PUT", `/apps/${f.app.id}/exclusions/${f.ownersAgent.id}`, f.admin.email)).status, 200);
  assert.deepEqual((await usesOf(app.baseUrl, f, f.ownersAgent.id, f.owner.email)).uses, { kind: "shared", accountId: f.ops.id, isDefault: false, label: "ops@corp.example" }, "named beats the exclusion");

  const path = `/accounts/${f.ops.id}/default`;
  const expected = {
    accountId: f.ops.id,
    previousDefaultAccountId: f.team.id,
    // The member's assistant moves from Team to Ops (hidden from the admin: counted, not listed);
    // the owner's agent loses its named row and is excluded from the default: no account.
    impact: { changedAccount: 1, changedAccountAgentIds: [], lostAccess: 1, lostAccessAgentIds: [f.ownersAgent.id] },
    excludedNamedDropped: { count: 1, agentIds: [f.ownersAgent.id] },
  };
  assert.equal((await call(app.baseUrl, f, "PUT", `${path}?dryRun=1`, f.member.email)).status, 403, "a dry run takes the same check");
  assert.equal((await call(app.baseUrl, f, "PUT", path, f.member.email)).status, 403);
  const preview = await call(app.baseUrl, f, "PUT", `${path}?dryRun=1`, f.admin.email);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body, { ...expected, dryRun: true });
  const isDefault = async (connectionId: string) => (await getDb().select({ isDefault: managedMcpAppAccounts.isDefault }).from(managedMcpAppAccounts).where(eq(managedMcpAppAccounts.connectionId, connectionId)))[0]!.isDefault;
  assert.deepEqual([await isDefault(f.team.id), await isDefault(f.ops.id)], [true, false], "a dry run writes nothing");

  const revision = async (agentId: string) => (await getDb().select({ revision: agents.configRevision }).from(agents).where(eq(agents.id, agentId)))[0]!.revision;
  const before = { owners: await revision(f.ownersAgent.id), assistant: await revision(f.membersAssistant.id), members: await revision(f.membersAgent.id) };
  const done = await call(app.baseUrl, f, "PUT", path, f.admin.email);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body, { ...expected, dryRun: false });
  assert.deepEqual([await isDefault(f.team.id), await isDefault(f.ops.id)], [false, true]);
  assert.equal((await getDb().select().from(managedMcpSharedAccountAgents).where(eq(managedMcpSharedAccountAgents.mcpServerId, f.app.id))).length, 0, "the named list went");
  const defaults = await getDb().select({ id: managedMcpCredentials.id, isServerDefault: managedMcpCredentials.isServerDefault }).from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.mcpServerId, f.app.id), eq(managedMcpCredentials.ownerKind, "shared")));
  assert.deepEqual(defaults.filter((row) => row.isServerDefault).map((row) => row.id), [f.ops.id], "the old model follows");
  assert.ok(await revision(f.ownersAgent.id) > before.owners);
  assert.ok(await revision(f.membersAssistant.id) > before.assistant);
  assert.equal(await revision(f.membersAgent.id), before.members, "its own account: unmoved");
  assert.equal((await usesOf(app.baseUrl, f, f.ownersAgent.id, f.owner.email)).uses.kind, "none");
  const events = await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, f.server.id), eq(integrationAuditEvents.eventType, "mcp_app.shared_accounts_changed"), eq(integrationAuditEvents.targetId, f.ops.id)));
  const metadata = events.map((event) => event.metadata as Json).find((item) => item.action === "default_changed")!;
  assert.deepEqual([metadata.action, metadata.previousDefaultAccountId, metadata.changedAccount, metadata.lostAccess, metadata.excludedNamedDropped],
    ["default_changed", f.team.id, [f.membersAssistant.id], [f.ownersAgent.id], [f.ownersAgent.id]], "the audit lists every id, hidden ones too");

  // Team is a named account now, with no Agents: naming the owner's agent there works again.
  const renamed = await call(app.baseUrl, f, "PUT", `/accounts/${f.team.id}/agents`, f.admin.email, { agentIds: [f.ownersAgent.id] });
  assert.deepEqual(renamed.body.given, [f.ownersAgent.id]);

  // Removing the default (cindyz, AppFather decision 1a): no default until an admin picks one; the
  // named account keeps its Agents.
  const removal = await call(app.baseUrl, f, "DELETE", `/accounts/${f.ops.id}?dryRun=1`, f.admin.email);
  assert.equal(removal.status, 200, JSON.stringify(removal.body));
  assert.deepEqual([removal.body.impact.changedAccount, removal.body.impact.lostAccess, removal.body.impact.lostAccessAgentIds], [0, 1, []], "the member's assistant (hidden): the others use their own or Team");
  const view = (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, f.admin.email)).body;
  const opsView = (view.sharedAccounts as Json[]).find((item) => item.accountId === f.ops.id)!;
  assert.equal(opsView.isDefault, true);
  assert.equal((await call(app.baseUrl, f, "DELETE", `/accounts/${f.ops.id}`, f.admin.email)).status, 200);
  const after = (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, f.admin.email)).body;
  assert.equal(after.shared, null, "no default");
  assert.deepEqual((after.sharedAccounts as Json[]).map((item) => [item.accountId, item.isDefault, item.canMakeDefault]), [[f.team.id, false, true]]);
  assert.deepEqual((await usesOf(app.baseUrl, f, f.ownersAgent.id, f.owner.email)).uses, { kind: "shared", accountId: f.team.id, isDefault: false, label: "team@corp.example" });
});

test("add: true starts a sign-in on a new, non-default shared account; without it the default is signed in again", async ({ app }) => {
  const f = await seed();
  await setModelFlag(true);
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, provider) => {
      provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await provider.state!())}`));
      return "REDIRECT";
    },
  });
  try {
    const start = (input: Json, email = f.admin.email) => call(app.baseUrl, f, "POST", `/apps/${f.app.id}/accounts`, email, { kind: "shared", ...input });
    assert.equal((await start({ add: "yes" })).status, 400);
    assert.equal((await start({ add: true }, f.member.email)).status, 403);
    const added = await start({ add: true });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.notEqual(added.body.accountId, f.team.id);
    const [row] = await getDb().select().from(managedMcpAppAccounts).where(eq(managedMcpAppAccounts.connectionId, added.body.accountId));
    assert.deepEqual([row!.kind, row!.isDefault], ["shared", false]);
    const [connection] = await getDb().select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, added.body.accountId));
    assert.equal(connection!.isServerDefault, false, "the old model's default stays");
    const view = (await call(app.baseUrl, f, "GET", `/apps/${f.app.id}/accounts`, f.admin.email)).body;
    const pending = (view.sharedAccounts as Json[]).find((item) => item.accountId === added.body.accountId)!;
    assert.deepEqual([pending.isDefault, pending.status, pending.agents], [false, "needs_sign_in", []]);
    const again = await start({});
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.accountId, f.team.id, "no add: the default");
  } finally {
    __setManagedMcpOAuthGatewayForTests(null);
  }
});
