/**
 * HTTP API & RBAC tests for Failed Turn Notice & Retry (#proj-runtime:#139):
 * - GET /api/channels/:id/failed-turns (member vs manager vs guest outsider collapse; no rawDetail)
 * - GET /api/agents/:id/failed-turns/:turnId/detail (manager-only scrubbed rawDetail; 403 for member/guest)
 * - POST /api/agents/:id/failed-turns/:turnId/retry (RBAC, guest with post rights, non-member 403, blocker 409, offline 503, 3/5m 429)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  DAEMON_CAPABILITY_FAILED_TURN_NOTICE,
  FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
} from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { agentFailedTurns, agents, featureFlags, machines, serverMembers } from "../db/schema";
import { __resetFailedTurnRetryRateLimiterForTests } from "../services/agentFailedTurnService";
import { AgentOrchestrator } from "../services/agentOrchestrator";
import { FAILED_TURN_NOTICE_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { createServer, seedUser } from "./channels.api.fixtures";
import { seedRunningConnection } from "../test/machineConnectionFixture";

const test = createApiTest();

afterEach(() => {
  __resetFailedTurnRetryRateLimiterForTests();
});

async function enableFlag() {
  const db = getDb();
  await db
    .insert(featureFlags)
    .values({
      key: FAILED_TURN_NOTICE_FEATURE_FLAG_KEY,
      randomizationUnit: "server",
      enabled: true,
      defaultEnabled: true,
      salt: "api-test-ftn",
    })
    .onConflictDoUpdate({
      target: featureFlags.key,
      set: { enabled: true, defaultEnabled: true, killSwitch: false },
    });
}

test("#proj-runtime:#139 HTTP API enforces visibility, outsider collapse, manager-only detail, and Retry RBAC", async ({ app }) => {
  await enableFlag();
  const orchestrator = new AgentOrchestrator();
  app.app.set("agentOrchestrator", orchestrator);
  try {
  const db = getDb();
  const slug = `ftn-api-${randomUUID().slice(0, 6)}`;
  const owner = await seedUser(`${slug}-owner@slock.test`, `${slug}-owner`);
  const member = await seedUser(`${slug}-member@slock.test`, `${slug}-member`);
  const guest = await seedUser(`${slug}-guest@slock.test`, `${slug}-guest`);
  const server = await createServer("FTN API", slug, owner.id);
  const general = await createChannel(server.id, "general");
  const secret = await createChannel(server.id, "secret", undefined, "private");
  await db.insert(serverMembers).values([
    { serverId: server.id, userId: member.id, role: "member" },
    { serverId: server.id, userId: guest.id, role: "guest", guestChannelId: general.id },
  ]);
  const [machine] = await db.insert(machines).values({
    serverId: server.id,
    userId: owner.id,
    name: "api-mac",
    apiKeyHash: `hash-${slug}`,
  }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server.id,
    name: "Niko",
    status: "active",
    runtime: "claude",
    model: "sonnet",
    executionMode: "byoc",
    machineId: machine!.id,
    creatorType: "user",
    creatorId: owner.id,
  }).returning();

  await addHuman(general.id, owner.id);
  await addHuman(general.id, member.id);
  await addHuman(general.id, guest.id);
  await addAgent(general.id, agent!.id);
  await addHuman(secret.id, owner.id);
  await addAgent(secret.id, agent!.id);

  const authTurnId = randomUUID();
  const timeoutTurnId = randomUUID();
  const secretTurnId = randomUUID();
  await db.insert(agentFailedTurns).values([
    {
      agentId: agent!.id,
      turnId: authTurnId,
      serverId: server.id,
      failureClass: "AuthError",
      hasPartialOutput: false,
      rawDetail: "Bearer sk-super-secret-value-99999 failed",
      targets: [{ channelId: general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
      createdAt: new Date(Date.now() - 1_000),
    },
    {
      agentId: agent!.id,
      turnId: secretTurnId,
      serverId: server.id,
      failureClass: "TimeoutError",
      hasPartialOutput: false,
      targets: [{ channelId: secret.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    },
  ]);

  const ownerToken = await tokenForHuman(owner.email);
  const memberToken = await tokenForHuman(member.email);
  const guestToken = await tokenForHuman(guest.email);

  const reqHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    "x-server-id": server.id,
    "Content-Type": "application/json",
  });

  // 1. GET /api/channels/:id/failed-turns: member vs manager vs guest outsider collapse.
  const memberList = await fetch(`${app.baseUrl}/api/channels/${general.id}/failed-turns`, { headers: reqHeaders(memberToken) });
  assert.equal(memberList.status, 200);
  const memberBody = await memberList.json() as { failedTurns: Array<Record<string, unknown>> };
  assert.equal(memberBody.failedTurns.length, 1);
  assert.equal(memberBody.failedTurns[0]!.failureClass, "AuthError");
  assert.equal(memberBody.failedTurns[0]!.canManage, false);
  assert.equal("rawDetail" in memberBody.failedTurns[0]!, false);

  const guestList = await fetch(`${app.baseUrl}/api/channels/${general.id}/failed-turns`, { headers: reqHeaders(guestToken) });
  assert.equal(guestList.status, 200);
  const guestBody = await guestList.json() as { failedTurns: Array<Record<string, unknown>> };
  assert.equal(guestBody.failedTurns.length, 1);
  assert.equal(guestBody.failedTurns[0]!.failureClass, FAILED_TURN_OUTSIDER_COLLAPSED_CLASS);
  assert.equal(guestBody.failedTurns[0]!.managerDisplayName, null);
  assert.equal(guestBody.failedTurns[0]!.canManage, false);
  assert.equal("rawDetail" in guestBody.failedTurns[0]!, false);

  const ownerList = await fetch(`${app.baseUrl}/api/channels/${general.id}/failed-turns`, { headers: reqHeaders(ownerToken) });
  assert.equal(ownerList.status, 200);
  const ownerBody = await ownerList.json() as { failedTurns: Array<Record<string, unknown>> };
  assert.equal(ownerBody.failedTurns[0]!.canManage, true);
  assert.equal("rawDetail" in ownerBody.failedTurns[0]!, false);

  // Non-member cannot inspect private channel failed turns.
  const secretList = await fetch(`${app.baseUrl}/api/channels/${secret.id}/failed-turns`, { headers: reqHeaders(memberToken) });
  assert.equal(secretList.status, 404);

  // 2. GET /api/agents/:id/failed-turns/:turnId/detail: manager gets scrubbed detail; member & guest get 403.
  const ownerDetail = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${authTurnId}/detail`, { headers: reqHeaders(ownerToken) });
  assert.equal(ownerDetail.status, 200);
  const ownerDetailBody = await ownerDetail.json() as { turnId: string; rawDetail: string };
  assert.equal(ownerDetailBody.turnId, authTurnId);
  assert.equal(ownerDetailBody.rawDetail.includes("sk-super-secret-value-99999"), false);

  const memberDetail = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${authTurnId}/detail`, { headers: reqHeaders(memberToken) });
  assert.equal(memberDetail.status, 403);

  const guestDetail = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${authTurnId}/detail`, { headers: reqHeaders(guestToken) });
  assert.equal(guestDetail.status, 403);

  // 3. POST /api/agents/:id/failed-turns/:turnId/retry:
  // Non-retryable AuthError -> 409.
  const authRetry = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${authTurnId}/retry`, {
    method: "POST",
    headers: reqHeaders(memberToken),
    body: JSON.stringify({ channelId: general.id, parentMessageId: null }),
  });
  assert.equal(authRetry.status, 409);

  // Non-member trying to retry private channel -> 403.
  const secretRetry = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${secretTurnId}/retry`, {
    method: "POST",
    headers: reqHeaders(memberToken),
    body: JSON.stringify({ channelId: secret.id, parentMessageId: null }),
  });
  assert.equal(secretRetry.status, 403);

  // Retryable TimeoutError while Computer is offline -> 503.
  await db.insert(agentFailedTurns).values({
    agentId: agent!.id,
    turnId: timeoutTurnId,
    serverId: server.id,
    failureClass: "TimeoutError",
    hasPartialOutput: false,
    targets: [{ channelId: general.id, parentMessageId: null, triggerMessageIds: [] }],
    state: "failed",
  });
  const offlineRetry = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${timeoutTurnId}/retry`, {
    method: "POST",
    headers: reqHeaders(guestToken),
    body: JSON.stringify({ channelId: general.id, parentMessageId: null }),
  });
  assert.equal(offlineRetry.status, 503);

  // Connect capable Computer -> guest who can post in general succeeds with 200 retrying!
  const sentFrames: unknown[] = [];
  seedRunningConnection(orchestrator, machine!.id, server.id, {
    runtimes: ["claude"],
    capabilities: [DAEMON_CAPABILITY_FAILED_TURN_NOTICE],
    replicaGeneration: "gen-1",
    ws: {
      readyState: 1,
      send: (raw: string) => { sentFrames.push(JSON.parse(raw)); },
    },
  });
  const guestRetry = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${timeoutTurnId}/retry`, {
    method: "POST",
    headers: reqHeaders(guestToken),
    body: JSON.stringify({ channelId: general.id, parentMessageId: null }),
  });
  assert.equal(guestRetry.status, 200);
  const guestRetryBody = await guestRetry.json() as { status: string; turnId: string };
  assert.equal(guestRetryBody.status, "retrying");
  assert.equal(guestRetryBody.turnId, timeoutTurnId);
  assert.equal(sentFrames.filter((f: any) => f?.type === "agent:retry_turn").length, 1);

  // Double-click returns 200 already_retrying without sending a second frame.
  const dupRetry = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${timeoutTurnId}/retry`, {
    method: "POST",
    headers: reqHeaders(memberToken),
    body: JSON.stringify({ channelId: general.id, parentMessageId: null }),
  });
  assert.equal(dupRetry.status, 200);
  const dupBody = await dupRetry.json() as { status: string; turnId: string };
  assert.equal(dupBody.status, "already_retrying");
  assert.equal(sentFrames.filter((f: any) => f?.type === "agent:retry_turn").length, 1);

  // 4th press within 5 minutes returns 429 retry_rate_limited with Retry-After.
  const extraIds = [randomUUID(), randomUUID(), randomUUID()];
  await db.insert(agentFailedTurns).values(extraIds.map((id) => ({
    agentId: agent!.id,
    turnId: id,
    serverId: server.id,
    failureClass: "TimeoutError" as const,
    hasPartialOutput: false,
    targets: [{ channelId: general.id, parentMessageId: null, triggerMessageIds: [] }],
    state: "failed" as const,
  })));
  for (const id of extraIds.slice(0, 2)) {
    const ok = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${id}/retry`, {
      method: "POST",
      headers: reqHeaders(memberToken),
      body: JSON.stringify({ channelId: general.id, parentMessageId: null }),
    });
    assert.equal(ok.status, 200);
  }
  const rateLimited = await fetch(`${app.baseUrl}/api/agents/${agent!.id}/failed-turns/${extraIds[2]!}/retry`, {
    method: "POST",
    headers: reqHeaders(memberToken),
    body: JSON.stringify({ channelId: general.id, parentMessageId: null }),
  });
  assert.equal(rateLimited.status, 429);
  assert.ok(Number(rateLimited.headers.get("retry-after")) >= 1);
  } finally {
    await orchestrator.shutdown();
  }
});

test("#proj-runtime:#139 PATCH /api/agents/:id clears AuthError blocker on custom-key edit, custom->shared switch, and shared-runtime switch, but not same-shared-login model edits", async ({ app, db }) => {
  await enableFlag();
  const orchestrator = new AgentOrchestrator();
  app.app.set("agentOrchestrator", orchestrator);
  try {
  const slug = `ftn-patch-${randomUUID().slice(0, 6)}`;
  const owner = await seedUser(`${slug}-owner@example.com`, `${slug}-owner`);
  const server = await createServer("FTN Patch", slug, owner.id);
  const ownerToken = await tokenForHuman(owner.email);
  const reqHeaders = () => ({
    Authorization: `Bearer ${ownerToken}`,
    "Content-Type": "application/json",
    "x-server-id": server.id,
  });

  const [machine] = await db.insert(machines).values({
    serverId: server.id,
    userId: owner.id,
    name: "patch-machine",
    apiKeyHash: `hash-${slug}`,
  }).returning();

  const general = await createChannel(server.id, "general");
  await addHuman(general.id, owner.id);

  const [agent] = await db.insert(agents).values({
    serverId: server.id,
    machineId: machine!.id,
    executionMode: "byoc",
    name: `ftn-patch-${randomUUID().slice(0, 6)}`,
    displayName: "Patch Bot",
    runtime: "claude",
    model: "claude-sonnet-4-6",
    runtimeConfig: {
      version: 1,
      runtime: "claude",
      provider: { kind: "custom", apiUrl: "https://gateway.example.test/v1", apiKey: "sk-bad-1" },
      model: { kind: "custom", name: "claude-sonnet-4-6" },
    } as never,
    creatorType: "user",
    creatorId: owner.id,
    status: "active",
  }).returning();
  await addAgent(general.id, agent!.id);

  const insertAuthFailedTurn = async () => {
    const turnId = randomUUID();
    await db.insert(agentFailedTurns).values({
      agentId: agent!.id,
      turnId,
      serverId: server.id,
      failureClass: "AuthError",
      hasPartialOutput: false,
      targets: [{ channelId: general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    });
    return turnId;
  };
  const readBlockerCleared = async (turnId: string) => {
    const { eq } = await import("drizzle-orm");
    const [row] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, turnId));
    return row?.blockerClearedAt ?? null;
  };
  const waitUntil = async (fn: () => Promise<boolean>) => {
    for (let i = 0; i < 30; i += 1) {
      if (await fn()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };

  // 1. Custom API key edit clears AuthError blocker.
  const t1 = await insertAuthFailedTurn();
  const patch1 = await fetch(`${app.baseUrl}/api/agents/${agent!.id}`, {
    method: "PATCH",
    headers: reqHeaders(),
    body: JSON.stringify({
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "custom", apiUrl: "https://gateway.example.test/v1", apiKey: "sk-fixed-2" },
        model: { kind: "custom", name: "claude-sonnet-4-6" },
      },
    }),
  });
  assert.equal(patch1.status, 200);
  assert.equal(await waitUntil(async () => (await readBlockerCleared(t1)) !== null), true, "custom API key edit must clear AuthError blocker");

  // 2. Switching from custom API key to shared machine login clears AuthError blocker.
  const t2 = await insertAuthFailedTurn();
  const patch2 = await fetch(`${app.baseUrl}/api/agents/${agent!.id}`, {
    method: "PATCH",
    headers: reqHeaders(),
    body: JSON.stringify({
      runtimeConfig: {
        version: 1,
        runtime: "claude",
        provider: { kind: "default" },
        model: { kind: "preset", id: "sonnet" },
      },
    }),
  });
  assert.equal(patch2.status, 200);
  assert.equal(await waitUntil(async () => (await readBlockerCleared(t2)) !== null), true, "switching from custom key to shared login must clear AuthError blocker");

  // 3. Editing model while staying on the SAME shared login does NOT clear AuthError blocker.
  const t3 = await insertAuthFailedTurn();
  const patch3 = await fetch(`${app.baseUrl}/api/agents/${agent!.id}`, {
    method: "PATCH",
    headers: reqHeaders(),
    body: JSON.stringify({ model: "opus" }),
  });
  assert.equal(patch3.status, 200);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await readBlockerCleared(t3), null, "model-only edit on same shared login must NOT clear AuthError blocker");

  // 4. Switching between shared runtimes (claude -> codex) clears AuthError blocker.
  const patch4 = await fetch(`${app.baseUrl}/api/agents/${agent!.id}`, {
    method: "PATCH",
    headers: reqHeaders(),
    body: JSON.stringify({
      runtime: "codex",
      runtimeConfig: {
        version: 1,
        runtime: "codex",
        model: { kind: "preset", id: "gpt-5.4" },
      },
    }),
  });
  assert.equal(patch4.status, 200, `patch4 failed: ${patch4.status} ${await patch4.clone().text()}`);
  assert.equal(await waitUntil(async () => (await readBlockerCleared(t3)) !== null), true, "switching shared runtime (claude -> codex) must clear AuthError blocker");
  } finally {
    await orchestrator.shutdown();
  }
});
