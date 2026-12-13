import { tokenForHuman, fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  AGENT_MIGRATION_CAPABILITY,
  DAEMON_CAPABILITY_CODEX_ACCESS_V1,
  agentMigrationTargetsResponseSchema,
  type AgentMigrationTargetsResponse,
  type RuntimeConfig,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentMigrations, computers, machines, serverMembers, servers, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { __clearAgentMoveAskedForTests } from "../services/agentMoveAsked";
import { runtimeAuthService } from "../services/runtimeAuthService";
import { runtimeAccountUsageCacheService } from "../services/runtimeAccountUsageCacheService";

// #wg-agent-migration:#36: GET /api/agents/:id/migration-targets answers, per
// Computer, the reasons a start to it would refuse, in the start's own order
// (offline → too old → runtime → disk, then the soft sign-in reason), and the
// start answers reasons[0] first.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const GIB = 1024 ** 3;

async function seedUser(email: string, name: string) {
  const [user] = await getDb().insert(users).values({
    email, name, displayName: name, passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

function authHeaders(token: string, serverId: string) {
  return { Authorization: `Bearer ${token}`, "X-Server-Id": serverId, "Content-Type": "application/json" };
}

async function setup(app: { app: { get(name: string): unknown; set(name: string, value: unknown): void }; baseUrl: string }, tag: string) {
  __clearAgentMoveAskedForTests();
  const db = getDb();
  const owner = await seedUser(`${tag}-owner@slock.test`, `${tag}-owner`);
  const member = await seedUser(`${tag}-member@slock.test`, `${tag}-member`);
  const outsider = await seedUser(`${tag}-outsider@slock.test`, `${tag}-outsider`);
  const server = await createServer(`Targets ${tag}`, `${tag}-srv`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values([
    { serverId: server.id, userId: member.id, role: "member" },
    { serverId: server.id, userId: outsider.id, role: "member" },
  ]);
  const now = new Date();
  /** A Computer (a live attach record by `attachedBy`, null: naming no one), or a raw daemon (`attachedBy` undefined). */
  const machine = async (name: string, opts: { attachedBy?: string | null; ownerUserId?: string | null; runtimes?: string[]; lastHeartbeat?: Date } = {}) => {
    const [row] = await db.insert(machines).values({
      id: randomUUID(), serverId: server.id, userId: owner.id, name, apiKeyHash: `${name}-${tag}-hash`,
      runtimes: opts.runtimes ?? ["claude"], daemonVersion: "1.25.14", lastHeartbeat: opts.lastHeartbeat ?? now,
      ownerUserId: opts.ownerUserId ?? null,
    }).returning();
    if (opts.attachedBy !== undefined) {
      await db.insert(computers).values({
        serverId: server.id, name, machineId: row!.id, apiKeyHash: `c-${randomUUID()}`, apiKeyPrefix: `sk_computer_${randomUUID().slice(0, 8)}`, attachedByUserId: opts.attachedBy,
      });
    }
    return row!;
  };

  const offline = new Set<string>();
  const noTransport = new Set<string>();
  const noCodexAccess = new Set<string>();
  const detections = new Map<string, { status: "pending" | "complete" | "incomplete"; unfinishedRuntimes?: string[]; updatedAtMs: number }>();
  const disks = new Map<string, { availableBytes: number; totalBytes: number }>();
  const preflights = new Map<string, unknown>();
  const live = { preflightCalls: 0, rateLimitCalls: 0 };
  const allowProviderRequest = runtimeAuthService.allowProviderRequest.bind(runtimeAuthService);
  runtimeAuthService.allowProviderRequest = async (kind, userId, machineId) => {
    live.rateLimitCalls += 1;
    return allowProviderRequest(kind, userId, machineId);
  };
  const originalOrchestrator = app.app.get("agentOrchestrator") as Record<string, unknown>;
  app.app.set("agentOrchestrator", {
    ...originalOrchestrator,
    getMachineStatus: async (id: string) => offline.has(id) ? "offline" : "online",
    getMachineMigrationTransport: async (id: string) => noTransport.has(id) ? null : { capabilities: [AGENT_MIGRATION_CAPABILITY] },
    getMachineRuntimeDetection: async (id: string) => detections.get(id) ?? null,
    getMachineDiskStatus: async (id: string) => disks.get(id) ?? null,
    machineCapabilityIfKnown: async (id: string, capability: string) => capability === DAEMON_CAPABILITY_CODEX_ACCESS_V1 ? !noCodexAccess.has(id) : null,
    runtimePreflight: async (id: string) => {
      live.preflightCalls += 1;
      return preflights.get(id) ?? null;
    },
    sendAgentMigrationTransportLease: async () => undefined,
  });
  app.app.set("agentMigrationObjectStoreTransferProvisioner", async () => ({
    provider: "object_store" as const, sessionId: `${tag}-session-${randomUUID()}`, leaseMs: 60 * 60 * 1000, maxBytes: 123_456,
  }));
  const tokens = {
    owner: await tokenForHuman(owner.email),
    member: await tokenForHuman(member.email),
    outsider: await tokenForHuman(outsider.email),
  };
  const targets = async (token: string, agentId: string) => {
    const res = await fetch(`${app.baseUrl}/api/agents/${agentId}/migration-targets`, { headers: authHeaders(token, server.id) });
    return res;
  };
  const targetsOk = async (token: string, agentId: string): Promise<AgentMigrationTargetsResponse> => {
    const res = await targets(token, agentId);
    assert.equal(res.status, 200, await res.clone().text());
    return agentMigrationTargetsResponseSchema.parse(await res.json());
  };
  const start = async (token: string, agentId: string, targetId: string) => {
    const res = await fetch(`${app.baseUrl}/api/agents/${agentId}/migrate`, {
      method: "POST", headers: authHeaders(token, server.id), body: JSON.stringify({ targetComputer: targetId, preflight: "v1" }),
    });
    return { status: res.status, code: (await res.json() as { code?: string }).code };
  };
  /** What the server holds about the target's claude login: its last sign-in status and its cached usage. */
  const stored = async (machineId: string, state: "signed_out" | "rejected" | "usage_limit", resetsAt?: string) => {
    if (state === "signed_out") {
      await runtimeAuthService.recordStatus(machineId, { collectedAt: now.toISOString(), runtimes: { claude: { kind: "logged_out" } } });
      return;
    }
    await runtimeAccountUsageCacheService.write(machineId, {
      protocolVersion: 2,
      provider: "claude",
      collectedAt: now.toISOString(),
      staleAfter: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
      collectorVersion: "test",
      accounts: [{
        accountKey: "c".repeat(64),
        health: state === "rejected" ? "reauth_required" : "rate_limited",
        windows: state === "rejected" ? [] : [
          { id: "session", label: "Current session", status: "limit_reached", usedRatio: 1, ...(resetsAt ? { resetsAt } : {}) },
          { id: "week", label: "Current week (all models)", status: "ok", usedRatio: 0.2 },
        ],
      }],
    });
  };
  return { db, owner, member, outsider, server, now, machine, live, stored, offline, noTransport, noCodexAccess, detections, disks, preflights, tokens, targets, targetsOk, start };
}

test("migration-targets: each reason in the start's order, and the start answers reasons[0]", async ({ app }) => {
  const t = await setup(app, "mt-chain");
  const source = await t.machine("chain-source", { attachedBy: t.owner.id });
  const agent = await createAgent(t.server.id, "chain-agent", { runtime: "claude", model: "sonnet", machineId: source.id });

  const fine = await t.machine("chain-fine", { attachedBy: t.owner.id });
  const offlineAndNoRuntime = await t.machine("chain-offline", { attachedBy: t.owner.id, runtimes: ["codex"] });
  t.offline.add(offlineAndNoRuntime.id);
  const staleHeartbeat = await t.machine("chain-stale", { attachedBy: t.owner.id, lastHeartbeat: new Date(t.now.getTime() - 10 * 60 * 1000) });
  const oldAndNoRuntime = await t.machine("chain-old", { attachedBy: t.owner.id, runtimes: ["codex"] });
  t.noTransport.add(oldAndNoRuntime.id);
  const detecting = await t.machine("chain-detecting", { attachedBy: t.owner.id });
  t.detections.set(detecting.id, { status: "pending", updatedAtMs: 1 });
  // #wg-agent-migration:#38: just reconnected, detecting, its ready not yet
  // reconciled (no transport, no runtime row yet): still checking, not too old.
  const detectingNoTransport = await t.machine("chain-detecting-notransport", { attachedBy: t.owner.id, runtimes: ["codex"] });
  t.detections.set(detectingNoTransport.id, { status: "pending", updatedAtMs: 1 });
  t.noTransport.add(detectingNoTransport.id);
  const noRuntimeAndFull = await t.machine("chain-noruntime", { attachedBy: t.owner.id, runtimes: ["codex"] });
  t.disks.set(noRuntimeAndFull.id, { availableBytes: Math.round(1.8 * GIB), totalBytes: 228 * GIB });
  const fullAndSignedOut = await t.machine("chain-full", { attachedBy: t.owner.id });
  t.disks.set(fullAndSignedOut.id, { availableBytes: Math.round(1.8 * GIB), totalBytes: 228 * GIB });
  t.preflights.set(fullAndSignedOut.id, { kind: "needs_login" });
  await t.stored(fullAndSignedOut.id, "signed_out");
  // Low disk (under the web's warning line) but room for the move: not a reason.
  const lowDisk = await t.machine("chain-lowdisk", { attachedBy: t.owner.id });
  t.disks.set(lowDisk.id, { availableBytes: 6 * GIB, totalBytes: 100 * GIB });
  const signedOutOnly = await t.machine("chain-signedout", { attachedBy: t.owner.id });
  t.preflights.set(signedOutOnly.id, { kind: "usage_limit", untilMs: Date.parse("2026-12-01T00:00:00.000Z") });
  await t.stored(signedOutOnly.id, "usage_limit", "2026-12-01T00:00:00.000Z");
  const rejected = await t.machine("chain-rejected", { attachedBy: t.owner.id });
  t.preflights.set(rejected.id, { kind: "credential_invalid" });
  await t.stored(rejected.id, "rejected");
  // The Computer would say so live, but nothing stored says it: the picker does not know.
  const liveOnly = await t.machine("chain-liveonly", { attachedBy: t.owner.id });
  t.preflights.set(liveOnly.id, { kind: "needs_login" });
  // Not a Computer (a raw daemon, no attach record): never listed.
  const rawDaemon = await t.machine("chain-raw");

  const before = { ...t.live };
  const body = await t.targetsOk(t.tokens.owner, agent.id);
  assert.deepEqual(t.live, before, "the picker asks no Computer its live preflight and spends no rate limit");
  const byId = new Map(body.targets.map((target) => [target.machineId, target.eligibility]));
  assert.equal(byId.has(source.id), false, "the source is not a target");
  assert.equal(byId.has(rawDaemon.id), false, "a raw daemon is not a target");
  assert.deepEqual(body.targets.map((target) => target.machineId), [
    fine.id, offlineAndNoRuntime.id, staleHeartbeat.id, oldAndNoRuntime.id, detecting.id, detectingNoTransport.id, noRuntimeAndFull.id, fullAndSignedOut.id, lowDisk.id, signedOutOnly.id, rejected.id, liveOnly.id,
  ], "every other Computer, in the machine list's order");

  const self = { kind: "self" } as const;
  const codes = (id: string) => byId.get(id)!.reasons.map((reason) => reason.code);
  assert.deepEqual(byId.get(fine.id), { ok: true, reasons: [] });
  // Offline first, also when the runtime is missing; an offline target is not asked about its transport.
  assert.deepEqual(byId.get(offlineAndNoRuntime.id), {
    ok: false,
    reasons: [
      { code: "TARGET_COMPUTER_OFFLINE", blocking: true, owner: self },
      { code: "COMPUTER_CAPABILITY_INSUFFICIENT", detail: "runtime_missing", blocking: true, owner: self },
    ],
  });
  assert.deepEqual(codes(staleHeartbeat.id), ["TARGET_COMPUTER_OFFLINE"], "a heartbeat older than two minutes is offline");
  assert.deepEqual(codes(oldAndNoRuntime.id), ["MIGRATION_RESUMABLE_CAPABILITY_REQUIRED", "COMPUTER_CAPABILITY_INSUFFICIENT"]);
  assert.deepEqual(codes(detecting.id), ["TARGET_RUNTIME_DETECTION_PENDING"]);
  assert.deepEqual(codes(detectingNoTransport.id), ["TARGET_RUNTIME_DETECTION_PENDING"], "a target still detecting is not called too old");
  assert.deepEqual(codes(noRuntimeAndFull.id), ["COMPUTER_CAPABILITY_INSUFFICIENT", "MIGRATION_TARGET_DISK_FULL"]);
  // Not signed in + disk full: the blocking disk reason first, not ok.
  assert.deepEqual(byId.get(fullAndSignedOut.id), {
    ok: false,
    reasons: [
      { code: "MIGRATION_TARGET_DISK_FULL", blocking: true, owner: self },
      { code: "TARGET_RUNTIME_NOT_READY", detail: "signed_out", blocking: false, owner: self },
    ],
  });
  assert.deepEqual(byId.get(lowDisk.id), { ok: true, reasons: [] }, "low disk alone is not a reason");
  // Only the soft reason: ok, with its detail and the limit's end.
  assert.deepEqual(byId.get(signedOutOnly.id), {
    ok: true,
    reasons: [{ code: "TARGET_RUNTIME_NOT_READY", detail: "usage_limit", resetAt: "2026-12-01T00:00:00.000Z", blocking: false, owner: self }],
  });
  assert.deepEqual(byId.get(rejected.id)!.reasons, [{ code: "TARGET_RUNTIME_NOT_READY", detail: "rejected", blocking: false, owner: self }]);
  assert.deepEqual(byId.get(liveOnly.id), { ok: true, reasons: [] }, "only stored data is read");

  // The start's first refusal is reasons[0], for every target with a reason.
  for (const target of body.targets) {
    if (target.machineId === liveOnly.id) continue;
    const first = target.eligibility.reasons[0];
    if (!first) continue;
    const started = await t.start(t.tokens.owner, agent.id, target.machineId);
    assert.equal(started.code, first.code, `start to ${target.machineId}`);
  }
  assert.equal((await t.db.select().from(agentMigrations).where(eq(agentMigrations.agentId, agent.id))).length, 0, "every start was refused");
});

test("migration-targets: the sign-in reason is non-blocking for every detail, as \"Move anyway\" moves past each", async ({ app }) => {
  const t = await setup(app, "mt-soft");
  const source = await t.machine("soft-source", { attachedBy: t.owner.id });
  const answers = {
    signed_out: { kind: "needs_login" },
    rejected: { kind: "credential_invalid" },
    usage_limit: { kind: "usage_limit" },
  } as const;
  for (const [detail, answer] of Object.entries(answers)) {
    const agent = await createAgent(t.server.id, `soft-agent-${detail.replace("_", "-")}`, { runtime: "claude", machineId: source.id });
    const target = await t.machine(`soft-${detail}`, { attachedBy: t.owner.id });
    t.preflights.set(target.id, answer);
    await t.stored(target.id, detail as "signed_out" | "rejected" | "usage_limit");
    const body = await t.targetsOk(t.tokens.owner, agent.id);
    assert.deepEqual(body.targets.find((entry) => entry.machineId === target.id)!.eligibility, {
      ok: true,
      reasons: [{ code: "TARGET_RUNTIME_NOT_READY", detail, blocking: false, owner: { kind: "self" } }],
    }, detail);
    // The start refuses it for a preflight-aware client, and moves past it on "Move anyway".
    assert.equal((await t.start(t.tokens.owner, agent.id, target.id)).code, "TARGET_RUNTIME_NOT_READY", detail);
    const moved = await fetch(`${app.baseUrl}/api/agents/${agent.id}/migrate`, {
      method: "POST", headers: authHeaders(t.tokens.owner, t.server.id), body: JSON.stringify({ targetComputer: target.id, preflight: "v1", preflightOverride: true }),
    });
    assert.equal(moved.status, 200, `${detail}: ${await moved.clone().text()}`);
  }
});

test("migration-targets: a target still detecting is not too old; a source without a transport still is (#wg-agent-migration:#38)", async ({ app }) => {
  const t = await setup(app, "mt-detect");
  const source = await t.machine("detect-source", { attachedBy: t.owner.id });
  const agent = await createAgent(t.server.id, "detect-agent", { runtime: "claude", machineId: source.id });
  const incompleteMine = await t.machine("detect-incomplete-mine", { attachedBy: t.owner.id });
  t.noTransport.add(incompleteMine.id);
  t.detections.set(incompleteMine.id, { status: "incomplete", unfinishedRuntimes: ["claude"], updatedAtMs: 1 });
  const incompleteOther = await t.machine("detect-incomplete-other", { attachedBy: t.owner.id });
  t.noTransport.add(incompleteOther.id);
  t.detections.set(incompleteOther.id, { status: "incomplete", unfinishedRuntimes: ["codex"], updatedAtMs: 1 });
  const body = await t.targetsOk(t.tokens.owner, agent.id);
  const codes = (id: string) => body.targets.find((entry) => entry.machineId === id)!.eligibility.reasons.map((reason) => reason.code);
  assert.deepEqual(codes(incompleteMine.id), ["TARGET_RUNTIME_DETECTION_PENDING"], "this runtime unfinished: still checking");
  assert.deepEqual(codes(incompleteOther.id), ["MIGRATION_RESUMABLE_CAPABILITY_REQUIRED"], "another runtime unfinished: too old as before");

  // The source has no transport: the start still answers that first, for the source.
  t.noTransport.add(source.id);
  const res = await fetch(`${app.baseUrl}/api/agents/${agent.id}/migrate`, {
    method: "POST", headers: authHeaders(t.tokens.owner, t.server.id), body: JSON.stringify({ targetComputer: incompleteMine.id, preflight: "v1" }),
  });
  const refused = await res.json() as { code?: string; details?: { side?: string } };
  assert.equal(res.status, 422);
  assert.equal(refused.code, "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED");
  assert.equal(refused.details?.side, "source");
});

test("migration-targets: a Codex access choice on a Computer too old for it is computer_too_old, before the runtime", async ({ app }) => {
  const t = await setup(app, "mt-codex");
  const source = await t.machine("codex-source", { attachedBy: t.owner.id, runtimes: ["codex"] });
  const agent = await createAgent(t.server.id, "codex-agent", { runtime: "codex", runtimeConfig: { version: 1, runtime: "codex", model: { kind: "preset", id: "gpt-5.5" }, mode: { kind: "default" }, reasoningEffort: null, envVars: null, codexAccess: "auto" } as RuntimeConfig, machineId: source.id });
  const tooOld = await t.machine("codex-old", { attachedBy: t.owner.id, runtimes: ["claude"] });
  t.noCodexAccess.add(tooOld.id);
  const body = await t.targetsOk(t.tokens.owner, agent.id);
  const target = body.targets.find((entry) => entry.machineId === tooOld.id)!;
  assert.deepEqual(target.eligibility.reasons.map((reason) => "detail" in reason ? `${reason.code}:${reason.detail}` : reason.code), [
    "COMPUTER_CAPABILITY_INSUFFICIENT:computer_too_old",
    "COMPUTER_CAPABILITY_INSUFFICIENT:runtime_missing",
  ]);
  const started = await t.start(t.tokens.owner, agent.id, tooOld.id);
  assert.deepEqual(started, { status: 422, code: "COMPUTER_CAPABILITY_INSUFFICIENT" });

  // #wg-agent-migration:#38: still detecting, its Codex capability not reported yet: still checking.
  const detecting = await t.machine("codex-detecting", { attachedBy: t.owner.id, runtimes: ["codex"] });
  t.noCodexAccess.add(detecting.id);
  t.detections.set(detecting.id, { status: "pending", updatedAtMs: 1 });
  const again = await t.targetsOk(t.tokens.owner, agent.id);
  assert.deepEqual(again.targets.find((entry) => entry.machineId === detecting.id)!.eligibility.reasons.map((reason) => reason.code), [
    "TARGET_RUNTIME_DETECTION_PENDING",
  ]);
  assert.deepEqual(await t.start(t.tokens.owner, agent.id, detecting.id), { status: 409, code: "TARGET_RUNTIME_DETECTION_PENDING" });
});

// #wg-agent-migration:#46: the picker showed no usage on Antigravity Computers
// (its rows picked windows by name). Each target now carries the agent's
// windows of the Computer's account, picked here, for a viewer who may see
// that Computer's accounts; a used-up model group of the agent's is its usage
// limit.
test("migration-targets: each target's usage, the agent's model group's windows, only for who may see the accounts", async ({ app }) => {
  const t = await setup(app, "mt-usage");
  const source = await t.machine("usage-source", { attachedBy: t.member.id, runtimes: ["antigravity"] });
  const gemini = await createAgent(t.server.id, "usage-gemini", { runtime: "antigravity", model: "gemini-3.8-pro", machineId: source.id, creatorType: "user", creatorId: t.member.id });
  const claudeOnAgy = await createAgent(t.server.id, "usage-claude", { runtime: "antigravity", model: "claude-sonnet-4", machineId: source.id, creatorType: "user", creatorId: t.member.id });
  const reset = new Date(t.now.getTime() + 3 * 3_600_000).toISOString();
  const geminiWindows = [
    { id: "g5", label: "Gemini Models · 5h", status: "limit_reached" as const, usedRatio: 1, resetsAt: reset, scope: { kind: "models" as const, name: "Gemini Models" } },
    { id: "gw", label: "Gemini Models · Weekly", status: "ok" as const, usedRatio: 0.3, scope: { kind: "models" as const, name: "Gemini Models" } },
  ];
  const claudeWindows = [
    { id: "c5", label: "Claude and GPT models · 5h", status: "ok" as const, usedRatio: 0.1, scope: { kind: "models" as const, name: "Claude and GPT models" } },
    { id: "cw", label: "Claude and GPT models · Weekly", status: "ok" as const, usedRatio: 0.2, scope: { kind: "models" as const, name: "Claude and GPT models" } },
  ];
  const report = async (machineId: string) => runtimeAccountUsageCacheService.write(machineId, {
    protocolVersion: 2,
    provider: "antigravity",
    collectedAt: t.now.toISOString(),
    staleAfter: new Date(t.now.getTime() + 30 * 60 * 1000).toISOString(),
    collectorVersion: "test",
    accounts: [{ accountKey: "a".repeat(64), planLabel: "Pro", health: "ok", windows: [...geminiWindows, ...claudeWindows] }],
  });
  // The member's own Computer, and one only the server's owner may see the accounts of.
  const mine = await t.machine("usage-mine", { attachedBy: t.member.id, runtimes: ["antigravity"] });
  const others = await t.machine("usage-others", { attachedBy: t.owner.id, runtimes: ["antigravity"] });
  await report(mine.id);
  await report(others.id);

  const asMember = await t.targetsOk(t.tokens.member, gemini.id);
  const mineTarget = asMember.targets.find((target) => target.machineId === mine.id)!;
  assert.deepEqual(mineTarget.usage, {
    collectedAt: t.now.toISOString(),
    stale: false,
    account: { accountKey: "a".repeat(64), planLabel: "Pro", health: "ok", windows: geminiWindows },
  });
  // The agent's group is used up: its usage limit, though the account still runs the other group.
  assert.deepEqual(mineTarget.eligibility.reasons, [
    { code: "TARGET_RUNTIME_NOT_READY", detail: "usage_limit", resetAt: reset, blocking: false, owner: { kind: "self" } },
  ]);
  assert.equal(asMember.targets.find((target) => target.machineId === others.id)!.usage, undefined, "not for a viewer who may not see that Computer's accounts");

  // A report with only an agent's own folder's account: no usage (never another agent's, nor its agent ids).
  const folderOnly = await t.machine("usage-folder", { attachedBy: t.member.id, runtimes: ["antigravity"] });
  await runtimeAccountUsageCacheService.write(folderOnly.id, {
    protocolVersion: 2,
    provider: "antigravity",
    collectedAt: t.now.toISOString(),
    staleAfter: new Date(t.now.getTime() + 30 * 60 * 1000).toISOString(),
    collectorVersion: "test",
    accounts: [{ accountKey: "b".repeat(64), planLabel: "Pro", health: "ok", agentIds: [claudeOnAgy.id], windows: geminiWindows }],
  });
  const withFolder = await t.targetsOk(t.tokens.member, gemini.id);
  assert.equal(withFolder.targets.find((target) => target.machineId === folderOnly.id)!.usage, undefined);

  // Another model, another group: its windows, and no usage limit.
  const asOwner = await t.targetsOk(t.tokens.owner, claudeOnAgy.id);
  for (const id of [mine.id, others.id]) {
    const target = asOwner.targets.find((entry) => entry.machineId === id)!;
    assert.deepEqual(target.usage?.account.windows, claudeWindows);
    assert.deepEqual(target.eligibility.reasons, []);
  }
});

test("migration-targets: who can fix it, and what a viewer who may not see the runtime accounts is told", async ({ app }) => {
  const t = await setup(app, "mt-owner");
  const source = await t.machine("own-source", { attachedBy: t.member.id });
  // The member created the agent, so may move it.
  const agent = await createAgent(t.server.id, "own-agent", { runtime: "claude", machineId: source.id, creatorType: "user", creatorId: t.member.id });
  // Owned by the outsider, attached by the owner: an old Computer goes to its owner, the sign-in to whoever attached it.
  const owned = await t.machine("own-owned", { attachedBy: t.owner.id, ownerUserId: t.outsider.id });
  t.noTransport.add(owned.id);
  await t.stored(owned.id, "signed_out");
  // Public, attached by the outsider: its controller.
  const publicComputer = await t.machine("own-public", { attachedBy: t.outsider.id });
  t.noTransport.add(publicComputer.id);
  // Public, its attach record names no one: only an owner or admin (the server's owner, named).
  const nobody = await t.machine("own-nobody", { attachedBy: null });
  t.offline.add(nobody.id);
  // Attached by the member themself.
  const mine = await t.machine("own-mine", { attachedBy: t.member.id });
  await t.stored(mine.id, "rejected");

  const asMember = await t.targetsOk(t.tokens.member, agent.id);
  const memberById = new Map(asMember.targets.map((target) => [target.machineId, target.eligibility.reasons]));
  assert.deepEqual(memberById.get(owned.id), [
    { code: "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED", blocking: true, owner: { kind: "machineOwner", userId: t.outsider.id, name: t.outsider.name } },
    // The member may not see this Computer's runtime accounts: no detail.
    { code: "TARGET_NEEDS_OWNER_ACTION", blocking: false, owner: { kind: "machineOwner", userId: t.owner.id, name: t.owner.name } },
  ]);
  assert.deepEqual(memberById.get(publicComputer.id), [
    { code: "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED", blocking: true, owner: { kind: "machineOwner", userId: t.outsider.id, name: t.outsider.name } },
  ]);
  assert.deepEqual(memberById.get(nobody.id), [
    { code: "TARGET_COMPUTER_OFFLINE", blocking: true, owner: { kind: "admin", userId: t.owner.id, name: t.owner.name } },
  ]);
  // Their own Computer: they see the detail, and fix it themselves.
  assert.deepEqual(memberById.get(mine.id), [
    { code: "TARGET_RUNTIME_NOT_READY", detail: "rejected", blocking: false, owner: { kind: "self" } },
  ]);

  // The server's owner (editMachines) sees the detail everywhere, and is `self` where only an admin can fix it.
  const asOwner = await t.targetsOk(t.tokens.owner, agent.id);
  const ownerById = new Map(asOwner.targets.map((target) => [target.machineId, target.eligibility.reasons]));
  assert.deepEqual(ownerById.get(owned.id)![1], { code: "TARGET_RUNTIME_NOT_READY", detail: "signed_out", blocking: false, owner: { kind: "self" } });
  assert.deepEqual(ownerById.get(nobody.id)![0]!.owner, { kind: "self" });
});

test("migration-targets: the start's gate", async ({ app }) => {
  const t = await setup(app, "mt-auth");
  const source = await t.machine("auth-source", { attachedBy: t.owner.id });
  const target = await t.machine("auth-target", { attachedBy: t.owner.id });
  const agent = await createAgent(t.server.id, "auth-agent", { runtime: "claude", machineId: source.id });

  // A member who neither created the agent nor holds migrateAgents: refused like the start.
  const denied = await t.targets(t.tokens.member, agent.id);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as { code?: string }).code, "not_supported");
  const startDenied = await t.start(t.tokens.member, agent.id, target.id);
  assert.equal(startDenied.status, 403);

  const missing = await t.targets(t.tokens.owner, randomUUID());
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { code?: string }).code, "AGENT_NOT_FOUND");

});
