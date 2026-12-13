import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { and, eq, like } from "drizzle-orm";

import { getDb } from "../db/index";
import {
  actionCards,
  channelAgents,
  channelHumans,
  channels,
  featureFlags,
  integrationAuditEvents,
  managedMcpCredentials,
  managedMcpAssignments,
  managedMcpPersonalGrants,
  managedMcpServers,
  messages,
  notificationOutbox,
  users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { addMember, createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { encryptManagedMcpSecret } from "../services/managedMcpCredentialService";
import { __setManagedMcpOAuthGatewayForTests } from "../services/managedMcpOAuthService";
import { MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { setMcpConnectionAgents } from "../services/managedMcpAccountsService";
import { MCP_ACCOUNT_REQUEST_AGENT_HOURLY_LIMIT } from "../services/managedMcpAccountRequests";
import { ensureMcpConnectionCard } from "../services/managedMcpConnectionCardService";
import { MCP_ACCOUNT_REQUEST_CARD_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { admittedMcpConnectionId } from "../services/managedMcpService";
import { lockActorMembershipRow } from "../lib/actorMembershipFence";

// #wg-apps-ux:#49 item 4 (design acct-10): a refused call's card asks the person whose message the
// agent was handling for their own account, "Not now" / "Use my account". Tenny's rules (6e1f52a8):
// decided at the press; never weaker than the settings page; the agent learns nothing before a grant
// (Not now, stop asking and the rate limit read the same); server-built wording; personal accounts
// only; the channel sees only "answered"; one addressee, a rate limit, stop asking, an audited grant.
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const ENDPOINT = "https://docs-requests.example.test/mcp";
const LABEL = "member-mailbox@corp.example";
const originalCredentialKey = process.env.SLOCK_MCP_CREDENTIAL_KEY;
beforeAll(() => {
  process.env.SLOCK_MCP_CREDENTIAL_KEY = Buffer.alloc(32, 13).toString("base64");
});
afterAll(() => {
  if (originalCredentialKey === undefined) delete process.env.SLOCK_MCP_CREDENTIAL_KEY;
  else process.env.SLOCK_MCP_CREDENTIAL_KEY = originalCredentialKey;
});
beforeEach(() => {
  __setManagedMcpOAuthGatewayForTests({
    start: async (_endpoint, provider) => {
      provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${encodeURIComponent(await provider.state!())}`));
      return "REDIRECT";
    },
    complete: async (_endpoint, provider, code) => {
      await provider.saveTokens({ access_token: `access-for-${code}`, token_type: "Bearer" });
      // The real gateway reads it from a copy of the raw token answer (the SDK strips it from the tokens).
      return { workspaceName: LABEL };
    },
    listTools: async () => [{ name: "search", inputSchema: { type: "object" } }],
  });
});
afterEach(() => {
  __setManagedMcpOAuthGatewayForTests(null);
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

/** `mcp_personal_accounts` and, unless said otherwise, `mcp_account_request_card` (default off until clients draw the card). */
async function setFlag(on: boolean, card = on): Promise<void> {
  for (const [key, value] of [[MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, on], [MCP_ACCOUNT_REQUEST_CARD_FEATURE_FLAG_KEY, card]] as const) {
    await getDb().insert(featureFlags)
      .values({ key, randomizationUnit: "server", salt: "test", defaultEnabled: value })
      .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: value } });
  }
}

const storage = (token: string) => encryptManagedMcpSecret({ redirectUrl: "https://raft.example.test/api/mcp/oauth/callback", tokens: { access_token: token, token_type: "Bearer" } });

/**
 * An owner, a member and another member; an OAuth App every agent has (vouched), members may
 * connect their own account, and no shared account (so every agent's call is refused). The member's
 * agent and the other member's agent sit in one channel; the member wrote the message they handle.
 */
async function seed() {
  const suffix = randomUUID().slice(0, 6);
  const owner = await seedUser("req-owner");
  const member = await seedUser("req-member");
  const other = await seedUser("req-other");
  const server = await createServer("Requests", `mcp-requests-${suffix}`, owner.id);
  await addMember(server.id, member.id, "member");
  await addMember(server.id, other.id, "member");
  const agent = (label: string, creatorId: string) =>
    createAgent(server.id, `${label}${suffix}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId });
  const membersAgent = await agent("MembersBot", member.id);
  const othersAgent = await agent("OthersBot", other.id);
  const app = await oauthApp(server.id, "Docs");
  const [channel] = await getDb().insert(channels).values({ serverId: server.id, name: `req-${suffix}` }).returning();
  await getDb().insert(channelAgents).values([{ channelId: channel!.id, agentId: membersAgent.id }, { channelId: channel!.id, agentId: othersAgent.id }]);
  const [origin] = await getDb().insert(messages).values({ channelId: channel!.id, senderType: "user", senderId: member.id, content: "please look this up" }).returning();
  const keyOf = async (agentId: string) => (await mintAgentCredential({ agentId, scopes: ["mcp"], name: `mcp-${randomUUID().slice(0, 6)}`, issuedVia: "computer", createdByUserId: null })).apiKey;
  return { owner, member, other, server, app, channel: channel!, origin: origin!, membersAgent, othersAgent, membersKey: await keyOf(membersAgent.id), othersKey: await keyOf(othersAgent.id) };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

async function oauthApp(serverId: string, name: string) {
  const [app] = await getDb().insert(managedMcpServers).values({
    serverId, name, endpointUrl: ENDPOINT, authMode: "oauth", sourceKind: "url", membersCanConnect: true,
    serverVouchedAt: new Date(), oauthStatus: "connected",
    toolCatalog: [
      { name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "write", inputSchema: { type: "object" } },
    ],
  }).returning();
  return app!;
}

/** A ready personal Connection of `ownerId`, as a completed personal sign-in leaves it. */
async function personalConnection(f: Seeded, ownerId: string, name: string, appId = f.app.id) {
  return (await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: appId, isServerDefault: false, name, authKind: "oauth", authStatus: "ready",
    createdByUserId: ownerId, signedInByUserId: ownerId, ownerKind: "personal", ownerUserId: ownerId,
    encryptedOAuth: storage(`${name}-token`), authorizedEndpointUrl: ENDPOINT, accountLabel: LABEL,
  }).returning())[0]!;
}

async function call(baseUrl: string, f: Seeded, method: string, path: string, email: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/mcp${path}`, {
    method,
    headers: { Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json, headers: res.headers };
}

/** The agent's refused tool call, as its runtime makes it, from the member's message. */
async function agentCall(baseUrl: string, apiKey: string, appId: string, originMessageId: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/mcp/call`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ mcpServerId: appId, toolName: "search", arguments: {}, expectedConfigVersion: 1, expectedAssignmentVersion: 1, origin: { sourceMessageId: originMessageId } }),
  });
  return { status: res.status, body: await res.json() as Json };
}

async function openCardOf(agentId: string, appId: string) {
  const rows = await getDb().select().from(actionCards).where(and(eq(actionCards.requesterAgentId, agentId), eq(actionCards.state, "prepared")));
  // An addressed card past its own expiresAt stays `prepared` but is no longer open.
  return rows.find((row) => (row.payload as Json).mcpServerId === appId
    && !((row.payload as Json).expiresAt && Date.parse((row.payload as Json).expiresAt) <= Date.now())) ?? null;
}

async function cardMessage(messageId: string) {
  const [row] = await getDb().select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, messageId));
  return row!.actionMetadata as Json;
}

async function notices(prefix: string) {
  return getDb()
    .select({ receiverId: notificationOutbox.receiverId, eventKey: notificationOutbox.eventKey, payload: notificationOutbox.payload })
    .from(notificationOutbox)
    .where(like(notificationOutbox.eventKey, `${prefix}%`));
}

test("⭐ a refused call asks the person it was handling; their own agent and one account is one tap; the channel sees only 'answered'", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");

  const refused = await agentCall(app.baseUrl, f.membersKey, f.app.id, f.origin.id);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "managed_mcp_login_required");
  assert.equal(refused.body.connectionRequested, true);
  const card = (await openCardOf(f.membersAgent.id, f.app.id))!;
  const payload = card.payload as Json;
  assert.deepEqual(payload.addressee, { kind: "user", userId: f.member.id });
  assert.ok(Date.parse(payload.expiresAt) > Date.now());
  const shown = await cardMessage(card.messageId);
  assert.equal(shown.presentation.card.title.key, "actionCard.title.mcpAccountRequest");
  assert.equal(shown.presentation.card.title.params.app, "Docs");
  // The agent's answer and the card are the same whether or not the person has an account.
  assert.equal(JSON.stringify(shown).includes(mine.id), false);

  // Only the addressee: anyone else gets the answer a missing card gets (404), on every route.
  const notFound = { status: 404, code: "MCP_ACCOUNT_REQUEST_NOT_FOUND" };
  const missing = await call(app.baseUrl, f, "POST", `/account-requests/${randomUUID()}/use`, f.member.email);
  assert.deepEqual({ status: missing.status, code: missing.body.code }, notFound);
  for (const [method, path, email] of [
    ["POST", "use", f.other.email],
    ["POST", "decline", f.owner.email],
    ["GET", "", f.other.email],
  ] as const) {
    const res = await call(app.baseUrl, f, method, `/account-requests/${card.messageId}${path ? `/${path}` : ""}`, email);
    assert.deepEqual({ status: res.status, code: res.body.code }, notFound, `${method} ${path}`);
  }
  const before = await call(app.baseUrl, f, "GET", `/account-requests/${card.messageId}`, f.member.email);
  assert.equal(before.status, 200);
  assert.equal(before.body.myAnswer, null);
  assert.equal(before.body.agentIsYours, true);

  const used = await call(app.baseUrl, f, "POST", `/account-requests/${card.messageId}/use`, f.member.email);
  assert.equal(used.status, 200, JSON.stringify(used.body));
  assert.equal(used.body.outcome, "granted");
  assert.deepEqual(used.body.app, { id: f.app.id, name: "Docs" });
  assert.equal(used.body.agent.id, f.membersAgent.id);
  assert.deepEqual(used.body.account, { connectionId: mine.id, name: "Mine", label: LABEL });
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.membersAgent.id, f.app.id), mine.id);
  const [audit] = await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, f.server.id), eq(integrationAuditEvents.eventType, "mcp_connection.agents_changed")));
  assert.equal((audit!.metadata as Json).via, "request_card");

  // Everyone reads "answered": the message carries no answer.
  const answered = await cardMessage(card.messageId);
  assert.equal(answered.state, "executed");
  assert.deepEqual(answered.result, { kind: "mcp-connection", mcpServerId: f.app.id, agentId: f.membersAgent.id });
  assert.match(JSON.stringify(answered.presentation), /actionCard\.result\.mcpAccountRequestAnswered/u);
  assert.doesNotMatch(JSON.stringify(answered.presentation), /mcpConnectionGranted/u);
  const after = await call(app.baseUrl, f, "GET", `/account-requests/${card.messageId}`, f.member.email);
  assert.equal(after.body.myAnswer, "granted");
  assert.deepEqual(after.body.account, { connectionId: mine.id, name: "Mine", label: LABEL });
  assert.equal((await call(app.baseUrl, f, "POST", `/account-requests/${card.messageId}/use`, f.member.email)).body.code, "MCP_ACCOUNT_REQUEST_ANSWERED");
  // The person's own agent: nobody else is told.
  assert.equal((await notices("mcp_personal_grant:")).length, 0);
});

test("someone else's agent, or several accounts: a confirm step naming the owner and the accounts; none: the normal sign-in", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  assert.equal((await agentCall(app.baseUrl, f.othersKey, f.app.id, f.origin.id)).status, 409);
  const card = (await openCardOf(f.othersAgent.id, f.app.id))!;

  const asked = await call(app.baseUrl, f, "POST", `/account-requests/${card.messageId}/use`, f.member.email);
  assert.equal(asked.body.outcome, "confirm");
  assert.equal(asked.body.agentIsYours, false);
  assert.deepEqual(asked.body.agentOwner, { userId: f.other.id, displayName: "req-other" });
  assert.deepEqual(asked.body.accounts, [{ connectionId: mine.id, name: "Mine", label: LABEL }]);
  assert.equal(asked.body.dataAccessSummary, null);
  assert.deepEqual(asked.body.tools, { count: 2, readOnlyCount: 1 });
  assert.equal((await getDb().select().from(managedMcpPersonalGrants)).filter((grant) => grant.agentId === f.othersAgent.id).length, 0, "nothing given before the confirm");

  // Confirmed: the settings page's own write, so its notice to the agent's owner goes too.
  const confirmed = await call(app.baseUrl, f, "POST", `/account-requests/${card.messageId}/use`, f.member.email, { connectionId: mine.id });
  assert.equal(confirmed.body.outcome, "granted");
  assert.deepEqual((await notices(`mcp_personal_grant:${mine.id}:${f.othersAgent.id}`)).map((notice) => notice.receiverId).includes(f.other.id), true);

  // Their own agent with two accounts: choose one (no warning about someone else's agent).
  const second = await personalConnection(f, f.member.id, "Second");
  const app2 = await oauthApp(f.server.id, "Docs Two");
  await personalConnection(f, f.member.id, "Two A", app2.id);
  await personalConnection(f, f.member.id, "Two B", app2.id);
  assert.equal((await agentCall(app.baseUrl, f.membersKey, app2.id, f.origin.id)).status, 409);
  const twoCard = (await openCardOf(f.membersAgent.id, app2.id))!;
  const choose = await call(app.baseUrl, f, "POST", `/account-requests/${twoCard.messageId}/use`, f.member.email);
  assert.equal(choose.body.outcome, "confirm");
  assert.equal(choose.body.agentIsYours, true);
  assert.equal(choose.body.accounts.length, 2);
  // An account of another App, or not theirs, is refused.
  assert.equal((await call(app.baseUrl, f, "POST", `/account-requests/${twoCard.messageId}/use`, f.member.email, { connectionId: second.id })).body.code, "MCP_ACCOUNT_REQUEST_ACCOUNT_UNAVAILABLE");

  // Someone else's agent and no account yet: the confirm step (owner, tools, no accounts) comes
  // before the sign-in, whose callback would grant it (Warden, slock#17647).
  const app4 = await oauthApp(f.server.id, "Docs Four");
  assert.equal((await agentCall(app.baseUrl, f.othersKey, app4.id, f.origin.id)).status, 409);
  const fourCard = (await openCardOf(f.othersAgent.id, app4.id))!;
  const unconfirmed = await call(app.baseUrl, f, "POST", `/account-requests/${fourCard.messageId}/use`, f.member.email);
  assert.equal(unconfirmed.body.outcome, "confirm");
  assert.deepEqual(unconfirmed.body.accounts, []);
  assert.deepEqual(unconfirmed.body.agentOwner, { userId: f.other.id, displayName: "req-other" });
  assert.deepEqual(unconfirmed.body.tools, { count: 2, readOnlyCount: 1 });
  const confirmedSignIn = await call(app.baseUrl, f, "POST", `/account-requests/${fourCard.messageId}/use`, f.member.email, { confirmed: true });
  assert.equal(confirmedSignIn.body.outcome, "sign_in");
  assert.equal(confirmedSignIn.body.agentIsYours, false);

  // A sign-in into another App naming this card records nothing on it.
  const wrongApp = await call(app.baseUrl, f, "POST", `/apps/${app2.id}/connections/oauth/start`, f.member.email, {
    kind: "personal", name: "Elsewhere", intent: { agentIds: [f.othersAgent.id], actionCardMessageId: fourCard.messageId },
  });
  assert.equal(wrongApp.status, 200, JSON.stringify(wrongApp.body));
  const wrongState = new URL(wrongApp.body.authorizationUrl as string).searchParams.get("state")!;
  await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(wrongState)}&code=c-${randomUUID()}`, { headers: { Cookie: wrongApp.headers.getSetCookie()[0]!.split(";")[0]! } });
  assert.equal((await cardMessage(fourCard.messageId)).state, "prepared");
  assert.equal((await call(app.baseUrl, f, "GET", `/account-requests/${fourCard.messageId}`, f.member.email)).body.myAnswer, null);

  // No account at all, their own agent: straight to the normal sign-in, from the card (intent.actionCardMessageId), which records the grant.
  const app3 = await oauthApp(f.server.id, "Docs Three");
  assert.equal((await agentCall(app.baseUrl, f.membersKey, app3.id, f.origin.id)).status, 409);
  const threeCard = (await openCardOf(f.membersAgent.id, app3.id))!;
  const none = await call(app.baseUrl, f, "POST", `/account-requests/${threeCard.messageId}/use`, f.member.email);
  assert.equal(none.body.outcome, "sign_in");
  const started = await call(app.baseUrl, f, "POST", `/apps/${app3.id}/connections/oauth/start`, f.member.email, {
    kind: "personal", name: "Fresh", intent: { agentIds: [f.membersAgent.id], actionCardMessageId: threeCard.messageId },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const state = new URL(started.body.authorizationUrl as string).searchParams.get("state")!;
  const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
  const finished = await fetch(`${app.baseUrl}/api/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=c-${randomUUID()}`, { headers: { Cookie: cookie } });
  assert.ok(finished.status < 500);
  assert.equal((await cardMessage(threeCard.messageId)).state, "executed");
  assert.equal((await call(app.baseUrl, f, "GET", `/account-requests/${threeCard.messageId}`, f.member.email)).body.myAnswer, "granted");
});

test("⭐ the agent can't tell Not now, stop asking and its rate limit apart; its owner hears 'not shared' in one wording", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  assert.equal((await agentCall(app.baseUrl, f.othersKey, f.app.id, f.origin.id)).status, 409);
  const card = (await openCardOf(f.othersAgent.id, f.app.id))!;

  assert.equal((await call(app.baseUrl, f, "POST", `/account-requests/${card.messageId}/decline`, f.member.email)).status, 204);
  const answered = await cardMessage(card.messageId);
  assert.equal(answered.state, "executed");
  assert.deepEqual(answered.result, { kind: "mcp-connection", mcpServerId: f.app.id, agentId: f.othersAgent.id }, "the same result as a grant");
  const declinedNotices = await notices("mcp_account_request_declined:");
  assert.deepEqual(declinedNotices.map((notice) => notice.receiverId), [f.other.id]);
  assert.equal((declinedNotices[0]!.payload as Json).title, "req-member didn’t share their Docs account with " + ((f.othersAgent.displayName || f.othersAgent.name) as string));

  // After "Not now": no new card, the held answer.
  const afterNotNow = await agentCall(app.baseUrl, f.othersKey, f.app.id, f.origin.id);
  assert.equal(afterNotNow.status, 409);
  assert.equal(afterNotNow.body.accountRequestHeld, true);
  assert.equal(afterNotNow.body.connectionRequested, false);
  assert.equal(await openCardOf(f.othersAgent.id, f.app.id), null);

  // "Stop asking" after "Not now": accepted; the agent's answer is the same.
  assert.equal((await call(app.baseUrl, f, "POST", `/account-requests/${card.messageId}/decline`, f.member.email, { stopAsking: true })).status, 204);
  const mine = await call(app.baseUrl, f, "GET", `/account-requests/${card.messageId}`, f.member.email);
  assert.equal(mine.body.myAnswer, "declined");
  assert.equal(mine.body.stopAsking, true);
  const afterStop = await agentCall(app.baseUrl, f.othersKey, f.app.id, f.origin.id);
  assert.deepEqual(afterStop.body, afterNotNow.body);
  assert.equal((await notices("mcp_account_request_declined:")).length, 1, "the owner is told once");
  // "Use my account" after answering: already answered.
  assert.equal((await call(app.baseUrl, f, "POST", `/account-requests/${card.messageId}/use`, f.member.email)).body.code, "MCP_ACCOUNT_REQUEST_ANSWERED");

  // The rate limit: the member's agent asks for MCP_ACCOUNT_REQUEST_AGENT_HOURLY_LIMIT Apps, then the next is held.
  const limited: Array<{ id: string; name: string }> = [];
  for (let i = 0; i <= MCP_ACCOUNT_REQUEST_AGENT_HOURLY_LIMIT; i++) limited.push(await oauthApp(f.server.id, `Limited ${i}`));
  for (const each of limited.slice(0, MCP_ACCOUNT_REQUEST_AGENT_HOURLY_LIMIT)) {
    assert.equal((await agentCall(app.baseUrl, f.membersKey, each.id, f.origin.id)).body.connectionRequested, true);
  }
  const last = limited[MCP_ACCOUNT_REQUEST_AGENT_HOURLY_LIMIT]!;
  const overLimit = await agentCall(app.baseUrl, f.membersKey, last.id, f.origin.id);
  const named = (body: Json, name: string) => JSON.stringify(body).replaceAll(name, "APP");
  assert.equal(named(overLimit.body, last.name), named(afterNotNow.body, "Docs"), "the rate limit reads exactly as a Not now");
});

test("only a member's own account, only when they could lend one: a guest's or an agent's message, the flag off or a shared account keep today's card", async ({ app }) => {
  const f = await seed();
  // The flag off: today's open card.
  await setFlag(false);
  await agentCall(app.baseUrl, f.membersKey, f.app.id, f.origin.id);
  const open = (await openCardOf(f.membersAgent.id, f.app.id))!;
  assert.equal((open.payload as Json).addressee, undefined);
  assert.equal((await call(app.baseUrl, f, "POST", `/account-requests/${open.messageId}/use`, f.member.email)).status, 404);

  // Personal accounts on but the card flag off (clients not ready): today's open card.
  await setFlag(true, false);
  const appCardOff = await oauthApp(f.server.id, "Docs Card Off");
  await agentCall(app.baseUrl, f.membersKey, appCardOff.id, f.origin.id);
  assert.equal(((await openCardOf(f.membersAgent.id, appCardOff.id))!.payload as Json).addressee, undefined);

  // An agent's message: nobody to ask.
  await setFlag(true);
  const app2 = await oauthApp(f.server.id, "Docs Agent");
  const [fromAgent] = await getDb().insert(messages).values({ channelId: f.channel.id, senderType: "agent", senderId: f.othersAgent.id, content: "turn" }).returning();
  await agentCall(app.baseUrl, f.membersKey, app2.id, fromAgent!.id);
  assert.equal(((await openCardOf(f.membersAgent.id, app2.id))!.payload as Json).addressee, undefined);

  // Members may not connect their own account (and the sender is not an admin): today's card.
  const app3 = await oauthApp(f.server.id, "Docs Closed");
  await getDb().update(managedMcpServers).set({ membersCanConnect: false }).where(eq(managedMcpServers.id, app3.id));
  await agentCall(app.baseUrl, f.membersKey, app3.id, f.origin.id);
  assert.equal(((await openCardOf(f.membersAgent.id, app3.id))!.payload as Json).addressee, undefined);

  // A team account is never lent through a request card.
  const [shared] = await getDb().insert(managedMcpCredentials).values({
    serverId: f.server.id, mcpServerId: f.app.id, isServerDefault: false, name: "Team", authKind: "oauth", authStatus: "ready",
    createdByUserId: f.owner.id, signedInByUserId: f.owner.id, encryptedOAuth: storage("team"), authorizedEndpointUrl: ENDPOINT,
  }).returning();
  await assert.rejects(getDb().transaction(async (tx) => setMcpConnectionAgents(tx, {
    serverId: f.server.id, connectionId: shared!.id, actorUserId: f.owner.id, actorRole: await lockActorMembershipRow(tx, f.server.id, f.owner.id, "share"),
    agentIds: [f.membersAgent.id], mode: "add", via: "request_card",
  })), { code: "managed_mcp_connection_request_invalid" });
});

test("an unanswered card asking one person ends after a day; a DM --target card is held by that person's answers too; an old message asks nobody", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  assert.equal((await agentCall(app.baseUrl, f.othersKey, f.app.id, f.origin.id)).status, 409);
  const first = (await openCardOf(f.othersAgent.id, f.app.id))!;
  // Past its own expiresAt: not reused, not answerable; the next refusal asks again.
  await getDb().update(actionCards).set({ payload: { ...(first.payload as Json), expiresAt: new Date(Date.now() - 1_000).toISOString() } }).where(eq(actionCards.id, first.id));
  assert.equal((await call(app.baseUrl, f, "POST", `/account-requests/${first.messageId}/decline`, f.member.email)).body.code, "MCP_ACCOUNT_REQUEST_EXPIRED");
  assert.equal((await agentCall(app.baseUrl, f.othersKey, f.app.id, f.origin.id)).body.connectionRequested, true);
  const second = (await openCardOf(f.othersAgent.id, f.app.id))!;
  assert.notEqual(second.id, first.id);

  // "Stop asking", then the agent tries `raft integration login --target` into its DM with the member: held.
  assert.equal((await call(app.baseUrl, f, "POST", `/account-requests/${second.messageId}/decline`, f.member.email, { stopAsking: true })).status, 204);
  const [dm] = await getDb().insert(channels).values({ serverId: f.server.id, name: `dm-${randomUUID().slice(0, 8)}`, type: "dm" }).returning();
  await getDb().insert(channelHumans).values({ channelId: dm!.id, userId: f.member.id });
  await getDb().insert(channelAgents).values({ channelId: dm!.id, agentId: f.othersAgent.id });
  assert.deepEqual(
    await ensureMcpConnectionCard({ serverId: f.server.id, agentId: f.othersAgent.id, mcpServerId: f.app.id, revision: 1, targetChannelId: dm!.id }),
    { cardMessageId: null, reused: false, held: true },
  );

  // A message older than a few hours names nobody: today's open card.
  const app2 = await oauthApp(f.server.id, "Docs Old");
  const [old] = await getDb().insert(messages).values({ channelId: f.channel.id, senderType: "user", senderId: f.member.id, content: "long ago", createdAt: new Date(Date.now() - 7 * 60 * 60_000) }).returning();
  await agentCall(app.baseUrl, f.membersKey, app2.id, old!.id);
  assert.equal(((await openCardOf(f.membersAgent.id, app2.id))!.payload as Json).addressee, undefined);
});

test("#wg-apps-ux:#61: 'Use my account' follows the settings page's rule: not_given with why, nothing changes, the card stays open", async ({ app }) => {
  const f = await seed();
  await setFlag(true);
  const mine = await personalConnection(f, f.member.id, "Mine");
  assert.equal((await agentCall(app.baseUrl, f.othersKey, f.app.id, f.origin.id)).status, 409);
  const card = (await openCardOf(f.othersAgent.id, f.app.id))!;
  const use = () => call(app.baseUrl, f, "POST", `/account-requests/${card.messageId}/use`, f.member.email, { connectionId: mine.id });

  // Meanwhile the App was turned off for the agent (someone else's: refused whatever the switch).
  await getDb().insert(managedMcpAssignments).values({ serverId: f.server.id, agentId: f.othersAgent.id, mcpServerId: f.app.id, enabled: false });
  const off = await use();
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual([off.body.outcome, off.body.reason], ["not_given", "app_off_for_agent"]);
  assert.equal(off.body.account, undefined);
  await getDb().delete(managedMcpAssignments).where(eq(managedMcpAssignments.agentId, f.othersAgent.id));

  // Meanwhile it was given another member's own account: refused, never moved.
  const owners = await personalConnection(f, f.owner.id, "Owner's");
  await getDb().insert(managedMcpPersonalGrants).values({ serverId: f.server.id, agentId: f.othersAgent.id, mcpServerId: f.app.id, connectionId: owners.id, grantedByUserId: f.owner.id });
  const taken = await use();
  assert.deepEqual([taken.body.outcome, taken.body.reason], ["not_given", "uses_another_personal_account"]);
  assert.equal(await admittedMcpConnectionId(getDb(), f.server.id, f.othersAgent.id, f.app.id), owners.id);
  assert.equal((await cardMessage(card.messageId)).state, "prepared", "the card stays open");
  assert.equal((await notices("mcp_personal_grant:")).length, 0);
  assert.equal((await call(app.baseUrl, f, "GET", `/account-requests/${card.messageId}`, f.member.email)).body.myAnswer, null);
});
